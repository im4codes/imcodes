/**
 * Single unified `memory_manage` MCP tool for 3-tier Important Memory.
 *
 * Replaces `save_observation` and `save_preference` on the default MCP surface
 * with one compact tool (`save | update | delete | restore | list | compact`).
 * Updates the local SQLite read cache, queues a one-shot `<memory-delta>` for
 * mid-session KV-prefix-cache-safe updates, and emits a `memory.receipt`
 * timeline event so chat renders clickable receipt capsules.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  IMPORTANT_MEMORY_ACTIONS,
  IMPORTANT_MEMORY_ACTION_LIST,
  IMPORTANT_MEMORY_API_PATH,
  IMPORTANT_MEMORY_AUTHORITIES,
  IMPORTANT_MEMORY_MCP_TOOL,
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_SCOPE_TYPE_LIST,
  IMPORTANT_MEMORY_STATUSES,
  IMPORTANT_MEMORY_TIERS,
  IMPORTANT_MEMORY_TIER_LIST,
  type ImportantMemoryAction,
  type ImportantMemoryReceiptPayload,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemoryTier,
} from '../../shared/important-memory.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  getCachedImportantMemoryById,
  removeCachedImportantMemories,
  removeCachedImportantMemory,
  upsertCachedImportantMemories,
} from '../context/important-memory-cache.js';
import { recordImportantMemoryMutationDelta } from '../context/important-memory-injection.js';
import {
  IMPORTANT_MEMORY_MUTATION_HOOK_PATH,
  type ImportantMemoryMutationHookPayload,
} from './important-memory-sync.js';
import {
  runImportantMemoryCompactionNow,
  type RunCompactionResult,
} from '../context/important-memory-consolidator.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

type ToolResult = Record<string, unknown>;

export interface ImportantMemoryEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface ImportantMemoryCallContext {
  sharedSession: boolean;
  userId?: string;
  defaultProjectKey?: string | null;
  defaultOrgUnitId?: string | null;
  orgUnitAncestorIds?: string[];
}

export interface ImportantMemoryMcpClientOptions {
  endpoint?: ImportantMemoryEndpoint | null;
  fetchImpl?: typeof fetch;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  callerSessionName?: string;
  defaultProjectKey?: string | null;
  defaultOrgUnitId?: string | null;
  sharedSession?: boolean;
  /** Resolved live per tool call (never latched at tool-registration time). */
  resolveCallContext?: () => Promise<ImportantMemoryCallContext>;
  /** Cross-process callback notifying the live daemon process of a mutation. */
  notifyDaemonMutation?: (payload: ImportantMemoryMutationHookPayload) => Promise<void> | void;
  /** Optional override for triggering async/manual compaction (used in tests). */
  runCompaction?: (
    scopeType: ImportantMemoryScopeType,
    scopeId: string,
    options?: { sharedSession?: boolean },
  ) => Promise<RunCompactionResult>;
  dbPath?: string;
  emitReceiptEvent?: (sessionName: string, payload: ImportantMemoryReceiptPayload) => void;
}

export interface ImportantMemoryMcpToolDeps {
  importantMemoryClientOptions?: ImportantMemoryMcpClientOptions;
}

const memoryManageSchema = z.object({
  action: z.enum(IMPORTANT_MEMORY_ACTION_LIST as [string, ...string[]]),
  id: z.string().optional(),
  scope: z.enum(IMPORTANT_MEMORY_SCOPE_TYPE_LIST as [string, ...string[]]).optional(),
  scopeId: z.string().optional(),
  title: z.string().optional(),
  content: z.string().optional(),
  category: z.string().optional(),
  topicKey: z.string().optional(),
  tier: z.enum(IMPORTANT_MEMORY_TIER_LIST as [string, ...string[]]).optional(),
  locked: z.boolean().optional(),
  expiresAt: z.union([z.number(), z.string(), z.null()]).optional(),
  sourceDocId: z.string().nullable().optional(),
  replacesIds: z.array(z.string()).optional(),
  status: z.string().optional(),
  q: z.string().optional(),
  includeInherited: z.boolean().optional(),
  limit: z.number().optional(),
});

async function loadBoundEndpoint(): Promise<ImportantMemoryEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function resolveEndpoint(options: ImportantMemoryMcpClientOptions): Promise<ImportantMemoryEndpoint | null> {
  if (options.endpoint !== undefined) return options.endpoint;
  return loadBoundEndpoint();
}

function buildUrl(
  endpoint: ImportantMemoryEndpoint,
  method: DaemonHttpMethod,
  subPath: string,
  query?: Record<string, string | undefined>,
): string {
  const params = new URLSearchParams();
  params.set('serverId', endpoint.serverId);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') params.set(k, v);
    }
  }
  const fullPath = `${IMPORTANT_MEMORY_API_PATH}${subPath}?${params.toString()}`;
  return daemonApiUrl(endpoint.workerUrl.replace(/\/+$/, ''), method, fullPath);
}

async function httpRequest(
  method: DaemonHttpMethod,
  subPath: string,
  options: ImportantMemoryMcpClientOptions,
  init?: { body?: Record<string, unknown>; query?: Record<string, string | undefined> },
): Promise<ToolResult> {
  const endpoint = await resolveEndpoint(options);
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return { status: 'error', reason: 'not_bound', message: 'memory_manage requires a bound daemon credential' };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const url = buildUrl(endpoint, method, subPath, init?.query);
  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(options, async (authority) => {
      const authHeaders = await resolveDaemonServerAuthHeaders(
        authority !== null || options.loadSharedMachineAuthority
          ? { ...endpoint, sharedMachineAuthority: authority }
          : endpoint,
      );
      const headers: Record<string, string> = {
        ...authHeaders,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      };
      const resp = await fetchFn(url, {
        method,
        headers,
        ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await resp.text();
      let parsed: ToolResult | null = null;
      try {
        parsed = text ? JSON.parse(text) as ToolResult : null;
      } catch {
        parsed = null;
      }
      if (!resp.ok) {
        return {
          result: {
            status: 'error',
            httpStatus: resp.status,
            error: typeof parsed?.error === 'string' ? parsed.error : `http_${resp.status}`,
            message: sanitizeMcpErrorMessage(typeof parsed?.message === 'string' ? parsed.message : `Request failed (${resp.status})`),
          },
          authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(resp, parsed),
        };
      }
      return {
        result: { status: 'ok', ...(parsed ?? {}) },
        authorityInvalidated: false,
      };
    });
  } catch (err) {
    return {
      status: 'error',
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  }
}

function defaultEmitReceipt(sessionName: string, payload: ImportantMemoryReceiptPayload): void {
  void import('./timeline-emitter.js')
    .then(({ timelineEmitter }) => {
      timelineEmitter.emit(
        sessionName,
        IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
        payload as unknown as Record<string, unknown>,
      );
    })
    .catch(() => {
      // Non-fatal; timeline receipt is a UI affordance.
    });
}

function resolveDefaultScope(
  rawScope: string | undefined,
  rawScopeId: string | undefined,
  options: ImportantMemoryMcpClientOptions,
): { scopeType: ImportantMemoryScopeType; scopeId: string } {
  const scopeType = (rawScope ?? (options.defaultProjectKey ? IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT : IMPORTANT_MEMORY_SCOPE_TYPES.USER)) as ImportantMemoryScopeType;
  if (scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
    return { scopeType, scopeId: '' };
  }
  if (scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT) {
    return { scopeType, scopeId: rawScopeId?.trim() || options.defaultOrgUnitId?.trim() || '' };
  }
  return { scopeType, scopeId: rawScopeId?.trim() || options.defaultProjectKey?.trim() || '' };
}

export async function executeImportantMemoryManage(
  rawArgs: Record<string, unknown>,
  options: ImportantMemoryMcpClientOptions = {},
): Promise<ToolResult> {
  const action = String(rawArgs.action ?? '').trim() as ImportantMemoryAction;
  const emitReceipt = options.emitReceiptEvent ?? defaultEmitReceipt;
  const sessionName = options.callerSessionName?.trim() || '';

  // Resolve live authority per call; fail closed to sharedSession=true on error.
  let liveCtx: ImportantMemoryCallContext | null = null;
  if (options.resolveCallContext) {
    try {
      liveCtx = await options.resolveCallContext();
    } catch {
      liveCtx = { sharedSession: true };
    }
  }
  const sharedSession = liveCtx ? liveCtx.sharedSession === true : options.sharedSession === true;
  const effectiveProjectKey = liveCtx?.defaultProjectKey ?? options.defaultProjectKey ?? null;
  const effectiveOrgUnitId = liveCtx?.defaultOrgUnitId ?? options.defaultOrgUnitId ?? null;
  const effectiveOrgUnitAncestorIds = liveCtx?.orgUnitAncestorIds ?? (effectiveOrgUnitId ? [effectiveOrgUnitId] : []);
  const effectiveOwnerUserId = liveCtx?.userId;
  const resolvedOpts: ImportantMemoryMcpClientOptions = {
    ...options,
    defaultProjectKey: effectiveProjectKey,
    defaultOrgUnitId: effectiveOrgUnitId,
  };

  const notifyMutation = (payload: ImportantMemoryMutationHookPayload) => {
    if (options.notifyDaemonMutation) {
      void Promise.resolve(options.notifyDaemonMutation(payload)).catch(() => {});
      return;
    }
    if (payload.delta && payload.ownerUserId) {
      recordImportantMemoryMutationDelta(payload.delta, { ownerUserId: payload.ownerUserId });
    }
    if (payload.receipt && sessionName) {
      emitReceipt(sessionName, payload.receipt);
    }
  };

  if (action === IMPORTANT_MEMORY_ACTIONS.COMPACT) {
    const rawScope = typeof rawArgs.scopeType === 'string'
      ? rawArgs.scopeType
      : (typeof rawArgs.scope === 'string' ? rawArgs.scope : undefined);
    const { scopeType, scopeId } = resolveDefaultScope(
      rawScope,
      typeof rawArgs.scopeId === 'string' ? rawArgs.scopeId : undefined,
      resolvedOpts,
    );
    if (sharedSession && scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      return { status: 'error', error: 'important_memory_forbidden', message: 'Cannot compact user-private scope from a shared session' };
    }
    if (scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER && !scopeId) {
      return { status: 'error', error: 'important_memory_invalid_scope', message: `scopeId is required for scope=${scopeType}` };
    }
    const runner = options.runCompaction ?? ((st, sid, opts) => runImportantMemoryCompactionNow(st, sid, 'manual', opts));
    const compactResult = await runner(scopeType, scopeId, { sharedSession });
    const { status: compactStatus, ...restCompact } = compactResult;
    return {
      status: compactStatus === 'failed' ? 'error' : 'ok',
      action: IMPORTANT_MEMORY_ACTIONS.COMPACT,
      queued: false,
      compactStatus,
      ...restCompact,
    };
  }

  if (action === IMPORTANT_MEMORY_ACTIONS.LIST) {
    const scope = typeof rawArgs.scope === 'string' ? rawArgs.scope.trim() : undefined;
    const scopeId = typeof rawArgs.scopeId === 'string' ? rawArgs.scopeId.trim() : undefined;
    const query: Record<string, string | undefined> = {
      scopeType: scope,
      scopeId,
      includeInherited: rawArgs.includeInherited === false ? '0' : '1',
      ...(effectiveOrgUnitAncestorIds.length > 0 ? { orgUnitIds: effectiveOrgUnitAncestorIds.join(',') } : {}),
      ...(effectiveProjectKey ? { projectKey: effectiveProjectKey } : {}),
      status: typeof rawArgs.status === 'string' ? rawArgs.status : IMPORTANT_MEMORY_STATUSES.ACTIVE,
      tier: typeof rawArgs.tier === 'string' ? rawArgs.tier : undefined,
      category: typeof rawArgs.category === 'string' ? rawArgs.category : undefined,
      q: typeof rawArgs.q === 'string' ? rawArgs.q : undefined,
      limit: typeof rawArgs.limit === 'number' ? String(rawArgs.limit) : undefined,
      ...(sharedSession ? { sharedSession: '1' } : {}),
    };
    const result = await httpRequest('GET', '', resolvedOpts, { query });
    if (result.status === 'ok' && Array.isArray(result.memories)) {
      upsertCachedImportantMemories(result.memories as ImportantMemoryRecord[], { dbPath: options.dbPath });
    }
    return result;
  }

  if (action === IMPORTANT_MEMORY_ACTIONS.SAVE) {
    const { scopeType, scopeId } = resolveDefaultScope(
      typeof rawArgs.scope === 'string' ? rawArgs.scope : undefined,
      typeof rawArgs.scopeId === 'string' ? rawArgs.scopeId : undefined,
      resolvedOpts,
    );
    if (sharedSession && scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      return { status: 'error', error: 'important_memory_forbidden', message: 'Cannot write user-private memory from a shared session' };
    }
    if (scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER && !scopeId) {
      return { status: 'error', error: 'important_memory_invalid_scope', message: `scopeId is required for scope=${scopeType}` };
    }
    const body: Record<string, unknown> = {
      scopeType,
      scopeId,
      title: rawArgs.title,
      content: rawArgs.content,
      category: rawArgs.category,
      topicKey: rawArgs.topicKey,
      tier: (rawArgs.tier ?? IMPORTANT_MEMORY_TIERS.ALWAYS) as ImportantMemoryTier,
      locked: rawArgs.locked === true,
      authority: rawArgs.locked === true ? IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED : IMPORTANT_MEMORY_AUTHORITIES.AGENT_INFERRED,
      expiresAt: rawArgs.expiresAt,
      sourceDocId: rawArgs.sourceDocId,
      replacesIds: rawArgs.replacesIds,
      ...(Array.isArray(rawArgs.replacesLegacySourceIds) && rawArgs.replacesLegacySourceIds.length > 0
        ? { replacesLegacySourceIds: rawArgs.replacesLegacySourceIds }
        : {}),
      ...(typeof rawArgs.legacySourceId === 'string' && rawArgs.legacySourceId.trim()
        ? { legacySourceId: rawArgs.legacySourceId.trim() }
        : {}),
      ...(sharedSession ? { sharedSession: true } : {}),
    };
    const result = await httpRequest('POST', '', resolvedOpts, { body });
    const memory = result.memory as ImportantMemoryRecord | undefined;
    if (result.status === 'ok' && memory) {
      if (Array.isArray(result.supersededIds) && result.supersededIds.length > 0) {
        removeCachedImportantMemories(result.supersededIds as string[], { dbPath: options.dbPath });
      }
      upsertCachedImportantMemories([memory], { dbPath: options.dbPath });
      const delta = {
        change: 'added' as const,
        id: memory.id,
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        tier: memory.tier,
        title: memory.title,
        content: memory.content,
        locked: memory.locked,
        updatedAt: memory.updatedAt,
      };
      const receipt: ImportantMemoryReceiptPayload | undefined = sessionName ? {
        memoryId: memory.id,
        operation: 'save',
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        tier: memory.tier,
        title: memory.title,
        locked: memory.locked,
        category: memory.category,
        content: memory.content,
        topicKey: memory.topicKey,
        ts: Date.now(),
      } : undefined;
      notifyMutation({ sessionName, ownerUserId: effectiveOwnerUserId, delta, receipt });
    }
    return result;
  }

  if (action === IMPORTANT_MEMORY_ACTIONS.UPDATE) {
    const id = typeof rawArgs.id === 'string' ? rawArgs.id.trim() : '';
    if (!id) return { status: 'error', message: 'id is required for action=update' };
    const body: Record<string, unknown> = {
      ...(rawArgs.title !== undefined ? { title: rawArgs.title } : {}),
      ...(rawArgs.content !== undefined ? { content: rawArgs.content } : {}),
      ...(rawArgs.category !== undefined ? { category: rawArgs.category } : {}),
      ...(rawArgs.topicKey !== undefined ? { topicKey: rawArgs.topicKey } : {}),
      ...(rawArgs.tier !== undefined ? { tier: rawArgs.tier } : {}),
      ...(rawArgs.locked !== undefined ? { locked: rawArgs.locked } : {}),
      ...(rawArgs.expiresAt !== undefined ? { expiresAt: rawArgs.expiresAt } : {}),
      ...(rawArgs.scope !== undefined ? { scopeType: rawArgs.scope } : {}),
      ...(rawArgs.scopeId !== undefined ? { scopeId: rawArgs.scopeId } : {}),
      ...(rawArgs.sourceDocId !== undefined ? { sourceDocId: rawArgs.sourceDocId } : {}),
      ...(sharedSession ? { sharedSession: true } : {}),
    };
    const priorCached = getCachedImportantMemoryById(id, { dbPath: options.dbPath });
    const result = await httpRequest('PATCH', `/${encodeURIComponent(id)}`, resolvedOpts, { body });
    const memory = result.memory as ImportantMemoryRecord | undefined;
    if (result.status === 'ok' && memory) {
      if (Array.isArray(result.supersededIds) && result.supersededIds.length > 0) {
        removeCachedImportantMemories(result.supersededIds as string[], { dbPath: options.dbPath });
      }
      upsertCachedImportantMemories([memory], { dbPath: options.dbPath });
      const prevScopeRecord = (result.previousMemory as { scopeType?: ImportantMemoryScopeType; scopeId?: string; title?: string } | undefined)
        ?? (priorCached ? { scopeType: priorCached.scopeType, scopeId: priorCached.scopeId, title: priorCached.title } : undefined);
      const scopeMoved = Boolean(
        prevScopeRecord?.scopeType
        && (prevScopeRecord.scopeType !== memory.scopeType || (prevScopeRecord.scopeId ?? '') !== memory.scopeId),
      );
      const delta = {
        change: 'updated' as const,
        id: memory.id,
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        ...(scopeMoved && prevScopeRecord?.scopeType
          ? {
              previousScopeType: prevScopeRecord.scopeType,
              previousScopeId: prevScopeRecord.scopeId ?? '',
              ...(prevScopeRecord.title ? { previousTitle: prevScopeRecord.title } : {}),
            }
          : {}),
        tier: memory.tier,
        title: memory.title,
        content: memory.content,
        locked: memory.locked,
        updatedAt: memory.updatedAt,
      };
      const receipt: ImportantMemoryReceiptPayload | undefined = sessionName ? {
        memoryId: memory.id,
        operation: 'update',
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        tier: memory.tier,
        title: memory.title,
        locked: memory.locked,
        category: memory.category,
        content: memory.content,
        topicKey: memory.topicKey,
        ts: Date.now(),
      } : undefined;
      notifyMutation({ sessionName, ownerUserId: effectiveOwnerUserId, delta, receipt });
    }
    return result;
  }

  if (action === IMPORTANT_MEMORY_ACTIONS.DELETE) {
    const id = typeof rawArgs.id === 'string' ? rawArgs.id.trim() : '';
    if (!id) return { status: 'error', message: 'id is required for action=delete' };
    const result = await httpRequest('DELETE', `/${encodeURIComponent(id)}`, resolvedOpts, {
      query: sharedSession ? { sharedSession: '1' } : undefined,
    });
    if (result.status === 'ok') {
      const memory = result.memory as ImportantMemoryRecord | undefined;
      removeCachedImportantMemory(id, { dbPath: options.dbPath });
      if (memory) {
        const delta = {
          change: 'removed' as const,
          id: memory.id,
          scopeType: memory.scopeType,
          scopeId: memory.scopeId,
          tier: memory.tier,
          title: memory.title,
          locked: memory.locked,
          updatedAt: memory.updatedAt,
        };
        const receipt: ImportantMemoryReceiptPayload | undefined = sessionName ? {
          memoryId: memory.id,
          operation: 'delete',
          scopeType: memory.scopeType,
          scopeId: memory.scopeId,
          tier: memory.tier,
          title: memory.title,
          locked: memory.locked,
          category: memory.category,
          ts: Date.now(),
        } : undefined;
        notifyMutation({ sessionName, ownerUserId: effectiveOwnerUserId, delta, receipt });
      }
    }
    return result;
  }

  if (action === IMPORTANT_MEMORY_ACTIONS.RESTORE) {
    const id = typeof rawArgs.id === 'string' ? rawArgs.id.trim() : '';
    if (!id) return { status: 'error', message: 'id is required for action=restore' };
    const result = await httpRequest('POST', `/${encodeURIComponent(id)}/restore`, resolvedOpts, {
      query: sharedSession ? { sharedSession: '1' } : undefined,
    });
    const memory = result.memory as ImportantMemoryRecord | undefined;
    if (result.status === 'ok' && memory) {
      upsertCachedImportantMemories([memory], { dbPath: options.dbPath });
      const delta = {
        change: 'added' as const,
        id: memory.id,
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        tier: memory.tier,
        title: memory.title,
        content: memory.content,
        locked: memory.locked,
        updatedAt: memory.updatedAt,
      };
      const receipt: ImportantMemoryReceiptPayload | undefined = sessionName ? {
        memoryId: memory.id,
        operation: 'restore',
        scopeType: memory.scopeType,
        scopeId: memory.scopeId,
        tier: memory.tier,
        title: memory.title,
        locked: memory.locked,
        category: memory.category,
        content: memory.content,
        topicKey: memory.topicKey,
        ts: Date.now(),
      } : undefined;
      notifyMutation({ sessionName, ownerUserId: effectiveOwnerUserId, delta, receipt });
    }
    return result;
  }

  return { status: 'error', message: `Unsupported action: ${action}` };
}

function asCallToolResult(payload: ToolResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(payload.status === 'error' ? { isError: true } : {}),
  };
}

export function registerImportantMemoryMcpTool(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: ImportantMemoryMcpToolDeps = {},
): Array<[string, RegisteredTool]> {
  const clientOpts: ImportantMemoryMcpClientOptions = {
    ...(deps.importantMemoryClientOptions ?? {}),
    callerSessionName: deps.importantMemoryClientOptions?.callerSessionName ?? caller.sessionName ?? undefined,
    defaultProjectKey: deps.importantMemoryClientOptions?.defaultProjectKey
      ?? (caller.namespace?.projectId || caller.projectName || null),
  };
  const tool = server.registerTool(
    IMPORTANT_MEMORY_MCP_TOOL,
    {
      description: '3-tier memory CRUD.',
      inputSchema: memoryManageSchema,
    },
    async (args: Record<string, unknown>) => asCallToolResult(await executeImportantMemoryManage(args, clientOpts)),
  );
  return [[IMPORTANT_MEMORY_MCP_TOOL, tool]];
}

export { IMPORTANT_MEMORY_MUTATION_HOOK_PATH };
