import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  RECENT_TOPIC_ERRORS,
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_MCP_TOOLS,
  RECENT_TOPIC_MCP_TOOL_NAME_LIST,
  RECENT_TOPIC_SCOPES,
  RECENT_TOPIC_SCOPE_LIST,
  RECENT_TOPIC_STATUS_LIST,
  type RecentTopicMcpToolName,
  type RecentTopicScope,
  type RecentTopicStatus,
} from '../../shared/recent-topics.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import type { TimelineEvent } from './timeline-event.js';
import { timelineStore } from './timeline-store.js';
import {
  recentTopicMcpDelete,
  recentTopicMcpList,
  recentTopicMcpRecord,
  type RecentTopicMcpClientOptions,
} from './recent-topic-mcp-client.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

export interface RecentTopicMcpToolDeps {
  recentTopicClientOptions?: RecentTopicMcpClientOptions;
  recordRecentTopic?: typeof recentTopicMcpRecord;
  listRecentTopics?: typeof recentTopicMcpList;
  deleteRecentTopic?: typeof recentTopicMcpDelete;
  readTimelineTail?: (sessionName: string, limit: number) => TimelineEvent[];
}

const descriptions: Readonly<Record<RecentTopicMcpToolName, string>> = {
  [RECENT_TOPIC_MCP_TOOLS.RECORD]:
    'Upsert recent topic (done/decided summary, not verbatim). Reuse topicId/topicKey for same thread; omit to create. Anchors auto-fill.',
  [RECENT_TOPIC_MCP_TOOLS.LIST]:
    'List recent topics.',
  [RECENT_TOPIC_MCP_TOOLS.DELETE]:
    'Delete recent topic by id.',
};

const schemas: Record<RecentTopicMcpToolName, z.ZodTypeAny> = {
  [RECENT_TOPIC_MCP_TOOLS.RECORD]: z.strictObject({
    topicId: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_ID_CHARS).optional(),
    topicKey: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_TOPIC_KEY_CHARS).optional(),
    title: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_TITLE_CHARS).optional(),
    summary: z.string().max(RECENT_TOPIC_LIMITS.MAX_SUMMARY_CHARS).optional(),
    status: z.enum(RECENT_TOPIC_STATUS_LIST as [RecentTopicStatus, ...RecentTopicStatus[]]).optional(),
    startEventId: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS).optional(),
    startEventTs: z.number().int().safe().nonnegative().optional(),
    endEventId: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_EVENT_ID_CHARS).optional(),
    endEventTs: z.number().int().safe().nonnegative().optional(),
  }),
  [RECENT_TOPIC_MCP_TOOLS.LIST]: z.strictObject({
    scope: z.enum(RECENT_TOPIC_SCOPE_LIST as [RecentTopicScope, ...RecentTopicScope[]]).optional(),
    q: z.string().max(RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS).optional(),
    includeArchived: z.boolean().optional(),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).max(RECENT_TOPIC_LIMITS.MAX_PAGE_SIZE).optional(),
  }),
  [RECENT_TOPIC_MCP_TOOLS.DELETE]: z.strictObject({
    id: z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_ID_CHARS),
  }),
};

function validation(message: string): ToolResult {
  return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message };
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function textArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function tsArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function resolveTimelineAnchors(
  sessionName: string | null,
  readTail: (sessionName: string, limit: number) => TimelineEvent[],
): {
  latestUserEvent: TimelineEvent | null;
  latestVisibleEvent: TimelineEvent | null;
} {
  if (!sessionName) return { latestUserEvent: null, latestVisibleEvent: null };
  let events: TimelineEvent[];
  try {
    events = readTail(sessionName, 40);
  } catch {
    return { latestUserEvent: null, latestVisibleEvent: null };
  }
  let latestUserEvent: TimelineEvent | null = null;
  let latestVisibleEvent: TimelineEvent | null = null;
  let latestAnyEvent: TimelineEvent | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.hidden) continue;
    const id = typeof ev.eventId === 'string' ? ev.eventId.trim() : '';
    if (!id) continue;
    if (!latestAnyEvent) latestAnyEvent = ev;
    if (ev.type === 'user.message' || ev.type === 'assistant.text') {
      if (!latestVisibleEvent) latestVisibleEvent = ev;
      if (ev.type === 'user.message' && !latestUserEvent) latestUserEvent = ev;
      if (latestVisibleEvent && latestUserEvent) break;
    }
  }
  return {
    latestUserEvent: latestUserEvent ?? latestVisibleEvent ?? latestAnyEvent,
    latestVisibleEvent: latestVisibleEvent ?? latestAnyEvent,
  };
}

export function createRecentTopicMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: RecentTopicMcpToolDeps = {},
): Record<RecentTopicMcpToolName, ToolHandler> {
  const options = deps.recentTopicClientOptions ?? {};
  const recordFn = deps.recordRecentTopic ?? recentTopicMcpRecord;
  const listFn = deps.listRecentTopics ?? recentTopicMcpList;
  const deleteFn = deps.deleteRecentTopic ?? recentTopicMcpDelete;
  const readTail = deps.readTimelineTail ?? ((sessionName: string, limit: number) => (
    timelineStore.read(sessionName, { limit, maxRawLines: 200 })
  ));

  const handlers: Record<RecentTopicMcpToolName, ToolHandler> = {
    [RECENT_TOPIC_MCP_TOOLS.RECORD]: async (input) => {
      const args = asRecord(input);
      const topicId = textArg(args, 'topicId');
      const topicKey = textArg(args, 'topicKey');
      const hasExistingTarget = Boolean(topicId || topicKey);
      const title = textArg(args, 'title');
      if (args.title !== undefined && !title) return validation('title must be non-empty');
      if (!title && !hasExistingTarget) {
        return validation('title is required when creating a topic');
      }

      const explicitStartId = textArg(args, 'startEventId');
      const explicitStartTs = tsArg(args, 'startEventTs');
      const explicitEndId = textArg(args, 'endEventId');
      const explicitEndTs = tsArg(args, 'endEventTs');

      const needsAutoAnchors = (!hasExistingTarget && (!explicitStartId || !explicitEndId))
        || (hasExistingTarget && !explicitEndId);
      const anchors = needsAutoAnchors
        ? resolveTimelineAnchors(caller.sessionName, readTail)
        : { latestUserEvent: null, latestVisibleEvent: null };

      const now = Date.now();
      const startEventId = hasExistingTarget
        ? explicitStartId
        : (explicitStartId ?? anchors.latestUserEvent?.eventId ?? undefined);
      const startEventTs = hasExistingTarget
        ? explicitStartTs
        : (explicitStartTs ?? anchors.latestUserEvent?.ts ?? (startEventId ? now : undefined));
      const endEventId = explicitEndId ?? anchors.latestVisibleEvent?.eventId ?? (hasExistingTarget ? undefined : startEventId);
      const endEventTs = explicitEndTs ?? anchors.latestVisibleEvent?.ts ?? now;

      return await recordFn({
        ...(topicId ? { topicId } : {}),
        ...(topicKey ? { topicKey } : {}),
        ...(title ? { title } : {}),
        ...(typeof args.summary === 'string' ? { summary: args.summary.trim() } : {}),
        ...(textArg(args, 'status') ? { status: textArg(args, 'status') as RecentTopicStatus } : {}),
        ...(caller.serverId ? { serverId: caller.serverId } : {}),
        ...(caller.sessionName ? { sessionName: caller.sessionName } : {}),
        ...(caller.projectName ? { projectName: caller.projectName } : {}),
        ...(caller.projectRoot ? { projectDir: caller.projectRoot } : {}),
        ...(startEventId !== undefined ? { startEventId } : {}),
        ...(startEventTs !== undefined ? { startEventTs } : {}),
        ...(endEventId !== undefined ? { endEventId } : {}),
        ...(endEventTs !== undefined ? { endEventTs } : {}),
      }, options) as unknown as ToolResult;
    },
    [RECENT_TOPIC_MCP_TOOLS.LIST]: async (input) => {
      const args = asRecord(input);
      const scope = (textArg(args, 'scope') as RecentTopicScope | undefined) ?? RECENT_TOPIC_SCOPES.ALL;
      if (scope === RECENT_TOPIC_SCOPES.SERVER && !caller.serverId) {
        return validation(`${RECENT_TOPIC_ERRORS.SCOPE_REQUIRED}: serverId unavailable`);
      }
      if (scope === RECENT_TOPIC_SCOPES.SESSION && !caller.sessionName) {
        return validation(`${RECENT_TOPIC_ERRORS.SCOPE_REQUIRED}: sessionName unavailable`);
      }
      return await listFn({
        scope,
        ...(caller.sessionName ? { sessionName: caller.sessionName } : {}),
        ...(textArg(args, 'q') ? { query: textArg(args, 'q') } : {}),
        ...(typeof args.includeArchived === 'boolean' ? { includeArchived: args.includeArchived } : {}),
        ...(typeof args.page === 'number' ? { page: args.page } : {}),
        ...(typeof args.pageSize === 'number' ? { pageSize: args.pageSize } : {}),
      }, options) as unknown as ToolResult;
    },
    [RECENT_TOPIC_MCP_TOOLS.DELETE]: async (input) => {
      const id = textArg(asRecord(input), 'id');
      if (!id) return validation('id is required');
      return await deleteFn(id, options) as unknown as ToolResult;
    },
  };

  const wrapped = {} as Record<RecentTopicMcpToolName, ToolHandler>;
  for (const name of RECENT_TOPIC_MCP_TOOL_NAME_LIST) {
    wrapped[name] = async (input) => {
      try {
        return await handlers[name](input);
      } catch (err) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
          message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
        };
      }
    };
  }
  return wrapped;
}

function toolResult(result: ToolResult): CallToolResult {
  return {
    structuredContent: result,
    content: [{ type: 'text', text: JSON.stringify(result) }],
    isError: result.status === 'error',
  };
}

export function registerRecentTopicMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: RecentTopicMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createRecentTopicMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of RECENT_TOPIC_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: descriptions[name],
      inputSchema: schemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
