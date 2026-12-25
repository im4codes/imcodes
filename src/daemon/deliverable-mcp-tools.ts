import { stat as fsStat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  DELIVERABLE_ERRORS,
  DELIVERABLE_FILTER_CATEGORY_LIST,
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_LIMITS,
  DELIVERABLE_MCP_TOOLS,
  DELIVERABLE_MCP_TOOL_NAME_LIST,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SCOPE_LIST,
  DELIVERABLE_SOURCES,
  classifyDeliverableMediaCategory,
  isSafeDeliverableUrl,
  normalizeDeliverableTags,
  type DeliverableFilterCategory,
  type DeliverableItemInput,
  type DeliverableItemKind,
  type DeliverableMcpToolName,
  type DeliverableScope,
} from '../../shared/deliverables.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import { timelineStore } from './timeline-store.js';
import {
  deliverableMcpDelete,
  deliverableMcpList,
  deliverableMcpRecord,
  type DeliverableMcpClientOptions,
} from './deliverable-mcp-client.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

const LATEST_EVENT_LOOKUP_TIMEOUT_MS = 500;

export interface DeliverableMcpToolDeps {
  clientOptions?: DeliverableMcpClientOptions;
  recordDeliverable?: typeof deliverableMcpRecord;
  listDeliverables?: typeof deliverableMcpList;
  deleteDeliverable?: typeof deliverableMcpDelete;
  statImpl?: (targetPath: string) => Promise<{ isFile(): boolean; isDirectory(): boolean; size: number }>;
  latestEventLookup?: (sessionName: string) => Promise<{ eventId: string; eventTs: number } | null>;
}

const descriptions: Readonly<Record<DeliverableMcpToolName, string>> = {
  [DELIVERABLE_MCP_TOOLS.RECORD]:
    'Save/update a user deliverable (single file/doc/URL or group) with optional message link.',
  [DELIVERABLE_MCP_TOOLS.LIST]:
    'List/search saved deliverables (paginated, pinned first).',
  [DELIVERABLE_MCP_TOOLS.DELETE]:
    'Remove a deliverable record by id (never deletes files on disk).',
};

const rawItemSchema = z.strictObject({
  kind: z.enum([
    DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
    DELIVERABLE_ITEM_KINDS.LOCAL_DIR,
    DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
    DELIVERABLE_ITEM_KINDS.URL,
  ]).optional(),
  path: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_PATH_CHARS).optional(),
  docId: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_CLOUD_DOC_ID_CHARS).optional(),
  url: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_URL_CHARS).optional(),
  name: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS).optional(),
  note: z.string().max(DELIVERABLE_LIMITS.MAX_ITEM_NOTE_CHARS).optional(),
});

const schemas: Record<DeliverableMcpToolName, z.ZodTypeAny> = {
  [DELIVERABLE_MCP_TOOLS.RECORD]: z.strictObject({
    title: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_TITLE_CHARS).optional(),
    summary: z.string().max(DELIVERABLE_LIMITS.MAX_SUMMARY_CHARS).optional(),
    tags: z.array(z.string().max(DELIVERABLE_LIMITS.MAX_TAG_CHARS)).max(DELIVERABLE_LIMITS.MAX_TAGS).optional(),
    path: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_PATH_CHARS).optional(),
    docId: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_CLOUD_DOC_ID_CHARS).optional(),
    url: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_URL_CHARS).optional(),
    items: z.array(rawItemSchema).min(1).max(DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE).optional(),
    pinned: z.boolean().optional(),
    deliverableId: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_ID_CHARS).optional(),
    groupKey: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_DEDUP_KEY_CHARS).optional(),
    appendItems: z.boolean().optional(),
    eventId: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_EVENT_ID_CHARS).optional(),
    eventTs: z.number().int().safe().nonnegative().optional(),
  }),
  [DELIVERABLE_MCP_TOOLS.LIST]: z.strictObject({
    q: z.string().max(DELIVERABLE_LIMITS.MAX_QUERY_CHARS).optional(),
    category: z.enum(DELIVERABLE_FILTER_CATEGORY_LIST as [DeliverableFilterCategory, ...DeliverableFilterCategory[]]).optional(),
    pinnedOnly: z.boolean().optional(),
    scope: z.enum(DELIVERABLE_SCOPE_LIST as [DeliverableScope, ...DeliverableScope[]]).optional(),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).max(DELIVERABLE_LIMITS.MAX_PAGE_SIZE).optional(),
  }),
  [DELIVERABLE_MCP_TOOLS.DELETE]: z.strictObject({
    id: z.string().min(1).max(DELIVERABLE_LIMITS.MAX_ID_CHARS),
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

async function defaultLatestEventLookup(sessionName: string): Promise<{ eventId: string; eventTs: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const queryPromise = timelineStore.readCompletedTextTail(sessionName, 1);
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), LATEST_EVENT_LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    });
    const events = await Promise.race([queryPromise, timeoutPromise]);
    if (!Array.isArray(events) || events.length === 0) return null;
    const latest = events[events.length - 1];
    if (
      latest
      && typeof latest.eventId === 'string'
      && latest.eventId.trim()
      && typeof latest.ts === 'number'
      && Number.isSafeInteger(latest.ts)
      && latest.ts >= 0
    ) {
      return { eventId: latest.eventId.trim(), eventTs: latest.ts };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveAndValidateItem(
  raw: Record<string, unknown>,
  caller: McpRuntimeCaller,
  statFn: NonNullable<DeliverableMcpToolDeps['statImpl']>,
): Promise<{ ok: true; item: DeliverableItemInput } | { ok: false; message: string }> {
  const rawPath = textArg(raw, 'path');
  const rawDocId = textArg(raw, 'docId');
  const rawUrl = textArg(raw, 'url');
  const explicitKind = typeof raw.kind === 'string' ? raw.kind as DeliverableItemKind : undefined;
  const note = textArg(raw, 'note') ?? '';
  const explicitName = textArg(raw, 'name');

  const sourceCount = (rawPath ? 1 : 0) + (rawDocId ? 1 : 0) + (rawUrl ? 1 : 0);
  if (sourceCount !== 1) {
    return { ok: false, message: 'each item must provide exactly one of path, docId, or url' };
  }

  if (rawPath) {
    if (explicitKind && explicitKind !== DELIVERABLE_ITEM_KINDS.LOCAL_FILE && explicitKind !== DELIVERABLE_ITEM_KINDS.LOCAL_DIR) {
      return { ok: false, message: `item kind ${explicitKind} does not match path` };
    }
    const baseDir = caller.projectRoot?.trim() || process.cwd();
    const resolvedPath = path.resolve(baseDir, rawPath);
    if (resolvedPath.length > DELIVERABLE_LIMITS.MAX_PATH_CHARS) {
      return { ok: false, message: 'resolved path exceeds maximum length' };
    }
    let st: { isFile(): boolean; isDirectory(): boolean; size: number };
    try {
      st = await statFn(resolvedPath);
    } catch {
      return { ok: false, message: `${DELIVERABLE_ERRORS.FILE_NOT_FOUND}: ${resolvedPath}` };
    }
    const isDir = st.isDirectory();
    const kind: DeliverableItemKind = isDir
      ? DELIVERABLE_ITEM_KINDS.LOCAL_DIR
      : DELIVERABLE_ITEM_KINDS.LOCAL_FILE;
    const name = (explicitName ?? (path.basename(resolvedPath) || resolvedPath))
      .slice(0, DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS);
    return {
      ok: true,
      item: {
        kind,
        name,
        note,
        serverId: caller.serverId ?? null,
        targetPath: resolvedPath,
        mediaCategory: classifyDeliverableMediaCategory(kind, resolvedPath),
        sizeBytes: st.isFile() ? st.size : null,
      },
    };
  }

  if (rawDocId) {
    if (explicitKind && explicitKind !== DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
      return { ok: false, message: `item kind ${explicitKind} does not match docId` };
    }
    return {
      ok: true,
      item: {
        kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
        name: (explicitName ?? rawDocId).slice(0, DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS),
        note,
        serverId: null,
        cloudDocId: rawDocId,
        mediaCategory: classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.CLOUD_DOC, rawDocId),
      },
    };
  }

  if (!rawUrl || !isSafeDeliverableUrl(rawUrl)) {
    return { ok: false, message: 'url must be a valid http:// or https:// URL' };
  }
  if (explicitKind && explicitKind !== DELIVERABLE_ITEM_KINDS.URL) {
    return { ok: false, message: `item kind ${explicitKind} does not match url` };
  }
  let defaultName = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    defaultName = `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    // fallback to rawUrl
  }
  return {
    ok: true,
    item: {
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: (explicitName ?? defaultName).slice(0, DELIVERABLE_LIMITS.MAX_ITEM_NAME_CHARS),
      note,
      serverId: null,
      targetUrl: rawUrl,
      mediaCategory: classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.URL, rawUrl),
    },
  };
}

export function createDeliverableMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: DeliverableMcpToolDeps = {},
): Record<DeliverableMcpToolName, ToolHandler> {
  const options = deps.clientOptions ?? {};
  const recordFn = deps.recordDeliverable ?? deliverableMcpRecord;
  const listFn = deps.listDeliverables ?? deliverableMcpList;
  const deleteFn = deps.deleteDeliverable ?? deliverableMcpDelete;
  const statFn = deps.statImpl ?? (async (targetPath: string) => fsStat(targetPath));
  const latestEventLookup = deps.latestEventLookup ?? defaultLatestEventLookup;

  const handlers: Record<DeliverableMcpToolName, ToolHandler> = {
    [DELIVERABLE_MCP_TOOLS.RECORD]: async (input) => {
      const args = asRecord(input);
      const deliverableId = textArg(args, 'deliverableId');
      const groupKey = textArg(args, 'groupKey');
      const hasExistingTarget = Boolean(deliverableId || groupKey);
      const title = textArg(args, 'title');
      if (args.title !== undefined && !title) {
        return validation('title must be non-empty');
      }
      if (!title && !hasExistingTarget) {
        return validation('title is required when creating a deliverable');
      }
      let tags: string[] | undefined;
      if (args.tags !== undefined) {
        const normalized = normalizeDeliverableTags(args.tags);
        if (!normalized) {
          return validation('tags are invalid');
        }
        tags = normalized;
      }

      const rawItems: Array<Record<string, unknown>> = [];
      if (Array.isArray(args.items)) {
        for (const it of args.items) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) {
            return validation('each item must be an object');
          }
          rawItems.push(it as Record<string, unknown>);
        }
      }
      const shorthandPath = textArg(args, 'path');
      const shorthandDocId = textArg(args, 'docId');
      const shorthandUrl = textArg(args, 'url');
      if (shorthandPath || shorthandDocId || shorthandUrl) {
        if (rawItems.length > 0) {
          return validation('pass either items or shorthand path/docId/url, not both');
        }
        rawItems.push({
          ...(shorthandPath ? { path: shorthandPath } : {}),
          ...(shorthandDocId ? { docId: shorthandDocId } : {}),
          ...(shorthandUrl ? { url: shorthandUrl } : {}),
          ...(title ? { name: title } : {}),
        });
      }

      if (rawItems.length === 0 && !hasExistingTarget) {
        return validation('provide path, docId, url, or items');
      }
      if (rawItems.length > DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE) {
        return validation(`cannot exceed ${DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE} items`);
      }

      const resolvedItems: DeliverableItemInput[] = [];
      for (const rawItem of rawItems) {
        const res = await resolveAndValidateItem(rawItem, caller, statFn);
        if (!res.ok) return validation(res.message);
        resolvedItems.push(res.item);
      }

      const explicitEventId = textArg(args, 'eventId');
      const explicitEventTs = typeof args.eventTs === 'number' && Number.isSafeInteger(args.eventTs) && args.eventTs >= 0
        ? args.eventTs
        : undefined;
      const isMetadataOnlyUpdate = hasExistingTarget && resolvedItems.length === 0 && !explicitEventId;

      let sourceEventId = explicitEventId;
      let sourceEventTs = explicitEventTs;
      if (!isMetadataOnlyUpdate && !sourceEventId && caller.sessionName) {
        const latest = await latestEventLookup(caller.sessionName);
        if (latest) {
          sourceEventId = latest.eventId;
          sourceEventTs = latest.eventTs;
        }
      }

      // Preserve original origin/event coordinates on metadata-only updates (e.g., rename/pin from another session).
      const includeOrigin = !isMetadataOnlyUpdate;

      return await recordFn({
        ...(deliverableId ? { deliverableId } : {}),
        ...(groupKey ? { dedupKey: groupKey } : {}),
        ...(title ? { title } : {}),
        ...(typeof args.summary === 'string' ? { summary: args.summary.trim() } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(typeof args.appendItems === 'boolean' ? { appendItems: args.appendItems } : {}),
        ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
        source: DELIVERABLE_SOURCES.MCP,
        ...(includeOrigin ? {
          serverId: caller.serverId ?? null,
          sessionName: caller.sessionName ?? null,
          projectName: caller.projectName ?? null,
          projectDir: caller.projectRoot ?? null,
        } : {}),
        ...(sourceEventId ? { sourceEventId } : {}),
        ...(sourceEventTs !== undefined ? { sourceEventTs } : {}),
        ...(resolvedItems.length > 0 ? { items: resolvedItems } : {}),
      }, options) as unknown as ToolResult;
    },
    [DELIVERABLE_MCP_TOOLS.LIST]: async (input) => {
      const args = asRecord(input);
      const scope = (textArg(args, 'scope') as DeliverableScope | undefined) ?? DELIVERABLE_SCOPES.ALL;
      if (scope === DELIVERABLE_SCOPES.SERVER && !caller.serverId) {
        return validation(`${DELIVERABLE_ERRORS.SCOPE_REQUIRED}: serverId unavailable`);
      }
      if (scope === DELIVERABLE_SCOPES.PROJECT && !caller.projectRoot) {
        return validation(`${DELIVERABLE_ERRORS.SCOPE_REQUIRED}: projectDir unavailable`);
      }
      if (scope === DELIVERABLE_SCOPES.SESSION && !caller.sessionName) {
        return validation(`${DELIVERABLE_ERRORS.SCOPE_REQUIRED}: sessionName unavailable`);
      }
      return await listFn({
        scope,
        ...(caller.sessionName ? { sessionName: caller.sessionName } : {}),
        ...(caller.projectRoot ? { projectDir: caller.projectRoot } : {}),
        ...(textArg(args, 'category') ? { category: textArg(args, 'category') as DeliverableFilterCategory } : {}),
        ...(typeof args.pinnedOnly === 'boolean' ? { pinnedOnly: args.pinnedOnly } : {}),
        ...(textArg(args, 'q') ? { query: textArg(args, 'q') } : {}),
        ...(typeof args.page === 'number' ? { page: args.page } : {}),
        ...(typeof args.pageSize === 'number' ? { pageSize: args.pageSize } : {}),
      }, options) as unknown as ToolResult;
    },
    [DELIVERABLE_MCP_TOOLS.DELETE]: async (input) => {
      const id = textArg(asRecord(input), 'id');
      if (!id) return validation('id is required');
      return await deleteFn(id, options) as unknown as ToolResult;
    },
  };

  const wrapped = {} as Record<DeliverableMcpToolName, ToolHandler>;
  for (const name of DELIVERABLE_MCP_TOOL_NAME_LIST) {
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

export function registerDeliverableMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: DeliverableMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createDeliverableMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of DELIVERABLE_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: descriptions[name],
      inputSchema: schemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
