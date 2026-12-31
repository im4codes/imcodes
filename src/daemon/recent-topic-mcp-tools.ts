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
import { isHumanUserMessage } from '../../shared/chat-message-origin.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import type { TimelineEvent } from './timeline-event.js';
import { withProjectionBusyRetry } from './timeline-projection-retry.js';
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
  readTimelineTail?: (sessionName: string, limit: number) => TimelineEvent[] | Promise<TimelineEvent[]>;
  isUserTriggeredTurn?: () => boolean | null | Promise<boolean | null>;
}

const descriptions: Readonly<Record<RecentTopicMcpToolName, string>> = {
  [RECENT_TOPIC_MCP_TOOLS.RECORD]:
    'Human-only topic upsert; shift/merge.',
  [RECENT_TOPIC_MCP_TOOLS.LIST]:
    'List recent topics.',
  [RECENT_TOPIC_MCP_TOOLS.DELETE]:
    'Delete topic (human).',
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
    closePreviousActive: z.boolean().optional(),
    mergeTopicIds: z.array(z.string().min(1).max(RECENT_TOPIC_LIMITS.MAX_ID_CHARS)).max(RECENT_TOPIC_LIMITS.MAX_MERGE_IDS).optional(),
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

function userTriggerRequiredError(): ToolResult {
  return {
    status: 'error',
    reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    code: RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED,
    message: `${RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED}: recent topics may only be recorded or deleted during turns directly triggered by a human user message`,
  };
}

function findLatestVisibleUserMessage(events: readonly TimelineEvent[]): TimelineEvent | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.hidden || ev.type !== 'user.message') continue;
    return ev;
  }
  return null;
}

async function resolveTimelineAnchors(
  sessionName: string | null,
  readTail: (sessionName: string, limit: number) => TimelineEvent[] | Promise<TimelineEvent[]>,
  preloadedEvents?: TimelineEvent[],
): Promise<{
  events: TimelineEvent[];
  latestUserEvent: TimelineEvent | null;
  latestVisibleEvent: TimelineEvent | null;
}> {
  if (!sessionName) return { events: [], latestUserEvent: null, latestVisibleEvent: null };
  let events: TimelineEvent[];
  if (preloadedEvents) {
    events = preloadedEvents;
  } else {
    try {
      events = await readTail(sessionName, 40);
    } catch {
      return { events: [], latestUserEvent: null, latestVisibleEvent: null };
    }
  }
  let latestUserEvent: TimelineEvent | null = null;
  let latestVisibleEvent: TimelineEvent | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.hidden) continue;
    const id = typeof ev.eventId === 'string' ? ev.eventId.trim() : '';
    if (!id) continue;
    if (ev.type === 'user.message') {
      if (!isHumanUserMessage(ev)) continue;
      if (!latestUserEvent) latestUserEvent = ev;
      if (!latestVisibleEvent) latestVisibleEvent = ev;
    } else if (ev.type === 'assistant.text') {
      if (!latestVisibleEvent) latestVisibleEvent = ev;
    }
    if (latestVisibleEvent && latestUserEvent) break;
  }
  return {
    events,
    latestUserEvent,
    latestVisibleEvent: latestVisibleEvent ?? latestUserEvent,
  };
}

function lookupEventTs(events: readonly TimelineEvent[], eventId: string): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev && ev.eventId === eventId && typeof ev.ts === 'number' && Number.isSafeInteger(ev.ts) && ev.ts >= 0) {
      return ev.ts;
    }
  }
  return undefined;
}

export function createRecentTopicMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: RecentTopicMcpToolDeps = {},
): Record<RecentTopicMcpToolName, ToolHandler> {
  const options = deps.recentTopicClientOptions ?? {};
  const recordFn = deps.recordRecentTopic ?? recentTopicMcpRecord;
  const listFn = deps.listRecentTopics ?? recentTopicMcpList;
  const deleteFn = deps.deleteRecentTopic ?? recentTopicMcpDelete;
  const readTail = deps.readTimelineTail ?? (async (sessionName: string, limit: number) => (
    withProjectionBusyRetry(() => timelineStore.readByTypesPreferred(sessionName, ['user.message', 'assistant.text'], { limit }))
  ));
  const readUserMessages = deps.readTimelineTail ?? (async (sessionName: string, limit: number) => (
    withProjectionBusyRetry(() => timelineStore.readByTypesPreferred(sessionName, ['user.message'], { limit }))
  ));

  const verifyExplicitStartAnchor = async (
    sessionName: string,
    tailEvents: readonly TimelineEvent[],
    explicitStartId?: string,
    explicitStartTs?: number,
  ): Promise<{ ok: true; eventId?: string; eventTs?: number } | { ok: false; message: string }> => {
    const findMatch = (events: readonly TimelineEvent[]): { found: boolean; event?: TimelineEvent } => {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (!ev) continue;
        if (explicitStartId) {
          if (ev.eventId === explicitStartId) return { found: true, event: ev };
        } else if (explicitStartTs !== undefined && ev.ts === explicitStartTs) {
          if (!ev.hidden && ev.type === 'user.message' && isHumanUserMessage(ev)) {
            return { found: true, event: ev };
          }
        }
      }
      return { found: false };
    };

    let matched = findMatch(tailEvents);
    if (!matched.found) {
      try {
        const wider = await readUserMessages(sessionName, 500);
        matched = findMatch(wider);
      } catch {
        return { ok: false, message: 'startEventId/startEventTs could not be verified as a human user.message' };
      }
    }
    if (!matched.found || !matched.event) {
      return {
        ok: false,
        message: explicitStartId
          ? 'startEventId could not be verified as a human user.message'
          : 'startEventTs must match a human user.message',
      };
    }
    const ev = matched.event;
    if (ev.hidden || ev.type !== 'user.message' || !isHumanUserMessage(ev)) {
      return { ok: false, message: 'startEventId must refer to a human user.message' };
    }
    const verifiedTs = typeof ev.ts === 'number' && Number.isSafeInteger(ev.ts) && ev.ts >= 0 ? ev.ts : undefined;
    return {
      ok: true,
      ...(explicitStartId ? { eventId: explicitStartId } : {}),
      ...(explicitStartId ? { eventTs: verifiedTs ?? explicitStartTs } : { eventTs: explicitStartTs }),
    };
  };

  const requireHumanUserTriggeredTurn = async (): Promise<{ allowed: true; preloadedEvents?: TimelineEvent[] } | { allowed: false; error: ToolResult }> => {
    const sessionName = caller.sessionName?.trim() || '';
    if (!sessionName) {
      return { allowed: false, error: userTriggerRequiredError() };
    }
    if (deps.isUserTriggeredTurn) {
      try {
        const live = await deps.isUserTriggeredTurn();
        if (live === false) return { allowed: false, error: userTriggerRequiredError() };
        if (live === true) return { allowed: true };
      } catch {
        // Fall through to SQLite timeline fallback on transient hook unavailability.
      }
    }
    let events: TimelineEvent[];
    try {
      events = await readTail(sessionName, 40);
    } catch {
      return { allowed: false, error: userTriggerRequiredError() };
    }
    const latestUser = findLatestVisibleUserMessage(events);
    if (!latestUser || !isHumanUserMessage(latestUser)) {
      return { allowed: false, error: userTriggerRequiredError() };
    }
    return { allowed: true, preloadedEvents: events };
  };

  const handlers: Record<RecentTopicMcpToolName, ToolHandler> = {
    [RECENT_TOPIC_MCP_TOOLS.RECORD]: async (input) => {
      const gate = await requireHumanUserTriggeredTurn();
      if (!gate.allowed) return gate.error;

      const args = asRecord(input);
      const topicId = textArg(args, 'topicId');
      const topicKey = textArg(args, 'topicKey');
      const hasExistingTarget = Boolean(topicId || topicKey);
      const title = textArg(args, 'title');
      if (args.title !== undefined && !title) return validation('title must be non-empty');
      if (!title && !hasExistingTarget) {
        return validation('title is required when creating a topic');
      }

      const closePreviousActive = args.closePreviousActive === true ? true : undefined;
      let mergeTopicIds: string[] | undefined;
      if (args.mergeTopicIds !== undefined) {
        if (!Array.isArray(args.mergeTopicIds) || args.mergeTopicIds.length > RECENT_TOPIC_LIMITS.MAX_MERGE_IDS) {
          return validation(`mergeTopicIds must be an array of at most ${RECENT_TOPIC_LIMITS.MAX_MERGE_IDS} ids`);
        }
        const cleaned: string[] = [];
        const seen = new Set<string>();
        for (const item of args.mergeTopicIds) {
          const id = typeof item === 'string' ? item.trim() : '';
          if (!id || id.length > RECENT_TOPIC_LIMITS.MAX_ID_CHARS) {
            return validation('mergeTopicIds entries must be non-empty strings');
          }
          if (seen.has(id)) continue;
          seen.add(id);
          cleaned.push(id);
        }
        if (cleaned.length > 0) mergeTopicIds = cleaned;
      }

      const explicitStartId = textArg(args, 'startEventId');
      const explicitStartTs = tsArg(args, 'startEventTs');
      const explicitEndId = textArg(args, 'endEventId');
      const explicitEndTs = tsArg(args, 'endEventTs');

      const needsTail = Boolean(
        !explicitStartId
        || !explicitEndId
        || explicitStartTs !== undefined
        || (explicitStartId && explicitStartTs === undefined)
        || (explicitEndId && explicitEndTs === undefined),
      );
      const anchors = needsTail
        ? await resolveTimelineAnchors(caller.sessionName, readTail, gate.preloadedEvents)
        : { events: [], latestUserEvent: null, latestVisibleEvent: null };

      let verifiedStartId = explicitStartId;
      let verifiedStartTs = explicitStartTs;
      if (explicitStartId || explicitStartTs !== undefined) {
        const check = await verifyExplicitStartAnchor(
          caller.sessionName!,
          anchors.events,
          explicitStartId,
          explicitStartTs,
        );
        if (!check.ok) return validation(check.message);
        verifiedStartId = check.eventId;
        verifiedStartTs = check.eventTs;
      }

      const now = Date.now();
      // Only pair timestamps with the exact same eventId; never borrow a different event's timestamp.
      const resolvedExplicitStartTs = verifiedStartTs;
      const resolvedExplicitEndTs = explicitEndId
        ? (explicitEndTs ?? lookupEventTs(anchors.events, explicitEndId))
        : explicitEndTs;

      const candidateStartId = anchors.latestUserEvent?.eventId;
      const candidateStartTs = anchors.latestUserEvent?.ts ?? (candidateStartId ? now : undefined);
      const candidateEndId = anchors.latestVisibleEvent?.eventId ?? candidateStartId;
      const candidateEndTs = anchors.latestVisibleEvent?.ts ?? candidateStartTs;

      // Distinguish explicit anchors from auto-filled candidates so atomic topicKey upserts
      // populate start_event_id on INSERT (or when missing) without overwriting an existing start,
      // and updates never synthesize a timestamp without a matching eventId or overwrite with foreign events.
      const startEventId = !hasExistingTarget
        ? (verifiedStartId ?? (verifiedStartTs === undefined ? candidateStartId : undefined))
        : verifiedStartId;
      const startEventTs = !hasExistingTarget
        ? (verifiedStartId ? resolvedExplicitStartTs : (verifiedStartTs ?? candidateStartTs))
        : (verifiedStartId ? resolvedExplicitStartTs : verifiedStartTs);
      const endEventId = !hasExistingTarget
        ? (explicitEndId ?? (explicitEndTs === undefined ? candidateEndId : undefined))
        : explicitEndId;
      const endEventTs = !hasExistingTarget
        ? (explicitEndId ? resolvedExplicitEndTs : (explicitEndTs ?? candidateEndTs ?? now))
        : (explicitEndId ? resolvedExplicitEndTs : explicitEndTs);

      const defaultStartEventId = topicKey && !topicId && !explicitStartId && explicitStartTs === undefined
        ? candidateStartId
        : undefined;
      const defaultStartEventTs = topicKey && !topicId && !explicitStartId && explicitStartTs === undefined && candidateStartId
        ? candidateStartTs
        : undefined;
      const defaultEndEventId = hasExistingTarget && !explicitEndId && explicitEndTs === undefined
        ? candidateEndId
        : undefined;
      const defaultEndEventTs = hasExistingTarget && !explicitEndId && explicitEndTs === undefined && candidateEndId
        ? candidateEndTs
        : undefined;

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
        ...(defaultStartEventId !== undefined ? { defaultStartEventId } : {}),
        ...(defaultStartEventTs !== undefined ? { defaultStartEventTs } : {}),
        ...(defaultEndEventId !== undefined ? { defaultEndEventId } : {}),
        ...(defaultEndEventTs !== undefined ? { defaultEndEventTs } : {}),
        ...(closePreviousActive ? { closePreviousActive } : {}),
        ...(mergeTopicIds ? { mergeTopicIds } : {}),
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
      const gate = await requireHumanUserTriggeredTurn();
      if (!gate.allowed) return gate.error;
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
