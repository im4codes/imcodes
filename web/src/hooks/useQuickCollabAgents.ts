/**
 * Per-window hook for Quick-Collab `@Agent` roster.
 *
 * - Keeps state strictly scoped to the active window (NEVER in App() root).
 * - Caches per `(hostServerId, hostSessionKey)` so switching tabs/windows is instant.
 * - Subscribes to `QUICK_COLLAB_WS_MSG.AGENTS_UPDATED` on the WS client so MCP
 *   `quick_collab_add` / `quick_collab_remove` (or edits on another device) update
 *   the `👥` badge, `AtPicker` horizontal strip, and manager modal in real time.
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  QUICK_COLLAB_WS_MSG,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import {
  addQuickCollabAgent,
  listQuickCollabAgents,
  removeQuickCollabAgent,
  updateQuickCollabAgent,
  type AddQuickCollabAgentInput,
  type UpdateQuickCollabAgentInput,
} from '../api/quick-collab.js';
import { getPrimaryRelayOrigin, normalizeRelayOrigin } from '../multi-relay.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from '../stores/auth-scope.js';

const EMPTY_AGENTS: QuickCollabAgentDto[] = [];
const windowAgentsCache = new Map<string, QuickCollabAgentDto[]>();
let quickCollabCacheGeneration = 0;
let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    clearQuickCollabAgentsCache();
  });
}

function resolveRelayCacheKey(
  relayCacheScope: string | null | undefined,
  relayOrigin: string | null | undefined,
): string | null {
  const rawExternal = relayOrigin?.trim() ?? '';
  if (rawExternal) {
    return normalizeRelayOrigin(rawExternal); // invalid explicit relay origin fails closed
  }
  const rawScope = relayCacheScope?.trim() ?? '';
  if (rawScope) {
    return normalizeRelayOrigin(rawScope) ?? rawScope;
  }
  const baseUrl = getPrimaryRelayOrigin();
  if (baseUrl) {
    return baseUrl;
  }
  return '__primary__';
}

function makeWindowKey(
  accountScope: string | null | undefined,
  relayCacheScope: string | null | undefined,
  relayOrigin: string | null | undefined,
  hostServerId: string | undefined,
  hostSessionKey: string | undefined,
): string | null {
  const sid = hostServerId?.trim() ?? '';
  const skey = hostSessionKey?.trim() ?? '';
  if (!sid || !skey) return null;
  const relayKey = resolveRelayCacheKey(relayCacheScope, relayOrigin);
  if (!relayKey) return null;
  const accountKey = accountScope?.trim() || '__default__';
  return `${relayKey}\0${accountKey}\0${sid}\0${skey}`;
}

/** Case-insensitive live filter over a window's pinned quick-collab agents. */
export function filterQuickCollabAgents(
  agents: readonly QuickCollabAgentDto[],
  query?: string,
): QuickCollabAgentDto[] {
  const trimmed = (query ?? '').trim().toLowerCase();
  if (!trimmed) return [...agents];
  return agents.filter((a) => (
    a.effectiveAlias.toLowerCase().includes(trimmed)
    || a.defaultName.toLowerCase().includes(trimmed)
    || a.serverName.toLowerCase().includes(trimmed)
    || a.targetSessionKey.toLowerCase().includes(trimmed)
    || (a.customAlias?.toLowerCase().includes(trimmed) ?? false)
    || (a.projectName?.toLowerCase().includes(trimmed) ?? false)
    || (a.subLabel?.toLowerCase().includes(trimmed) ?? false)
    || (a.sessionLabel?.toLowerCase().includes(trimmed) ?? false)
  ));
}

export interface QuickCollabWsLike {
  onMessage?: (handler: (msg: unknown) => void) => () => void;
}

export interface UseQuickCollabAgentsOptions {
  /** Active account identifier (prevents cross-account cache bleed on the same server/session). */
  accountScope?: string | null;
  /** Explicit account userId forwarded on primary-relay HTTP requests (e.g. companion account window). */
  accountUserId?: string | null;
  /** External relay origin used as the HTTP routing target (omitted/null = primary relay). */
  relayOrigin?: string | null;
  /** Normalized relay origin used ONLY for cache isolation (separates switchable primary relays). */
  relayCacheScope?: string | null;
  /** When false, suppresses network requests and WS refetches and returns an empty roster. */
  enabled?: boolean;
}

export interface UseQuickCollabAgentsResult {
  agents: QuickCollabAgentDto[];
  loading: boolean;
  error: unknown | null;
  refetch: () => Promise<QuickCollabAgentDto[]>;
  addAgent: (input: Omit<AddQuickCollabAgentInput, 'hostServerId' | 'hostSessionKey'>) => Promise<QuickCollabAgentDto | null>;
  updateAgent: (id: string, patch: UpdateQuickCollabAgentInput) => Promise<QuickCollabAgentDto | null>;
  removeAgent: (id: string) => Promise<boolean>;
}

export function useQuickCollabAgents(
  ws: QuickCollabWsLike | null | undefined,
  hostServerId: string | undefined,
  hostSessionKey: string | undefined,
  options?: UseQuickCollabAgentsOptions,
): UseQuickCollabAgentsResult {
  const enabled = options?.enabled !== false;
  const accountScope = options?.accountScope ?? null;
  const accountUserId = options?.accountUserId;
  const relayOrigin = options?.relayOrigin ?? null;
  const relayCacheScope = options?.relayCacheScope ?? null;
  const windowKey = enabled ? makeWindowKey(accountScope, relayCacheScope, relayOrigin, hostServerId, hostSessionKey) : null;
  ensureAuthCleanup();
  const [state, setState] = useState<{
    key: string | null;
    agents: QuickCollabAgentDto[];
    loading: boolean;
    error: unknown | null;
  }>(() => ({
    key: windowKey,
    agents: (windowKey ? windowAgentsCache.get(windowKey) : undefined) ?? EMPTY_AGENTS,
    loading: false,
    error: null,
  }));

  const seqRef = useRef(0);
  const windowKeyRef = useRef(windowKey);
  windowKeyRef.current = windowKey;

  const requestOpts = useCallback(() => ({
    relayOrigin,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  }), [relayOrigin, accountUserId]);

  const fetchLatest = useCallback(async (): Promise<QuickCollabAgentDto[]> => {
    const sid = hostServerId?.trim() ?? '';
    const skey = hostSessionKey?.trim() ?? '';
    const key = enabled ? makeWindowKey(accountScope, relayCacheScope, relayOrigin, sid, skey) : null;
    if (!key) {
      setState({ key: null, agents: EMPTY_AGENTS, loading: false, error: null });
      return EMPTY_AGENTS;
    }
    const seq = ++seqRef.current;
    const startGen = quickCollabCacheGeneration;
    setState((prev) => (
      prev.key === key
        ? (prev.loading ? prev : { ...prev, loading: true, error: null })
        : { key, agents: windowAgentsCache.get(key) ?? EMPTY_AGENTS, loading: true, error: null }
    ));
    try {
      const next = await listQuickCollabAgents(sid, skey, requestOpts());
      if (quickCollabCacheGeneration !== startGen) return EMPTY_AGENTS;
      windowAgentsCache.set(key, next);
      if (seqRef.current === seq && windowKeyRef.current === key) {
        setState({ key, agents: next, loading: false, error: null });
      }
      return next;
    } catch (err) {
      if (quickCollabCacheGeneration !== startGen) return EMPTY_AGENTS;
      if (seqRef.current === seq && windowKeyRef.current === key) {
        setState((prev) => ({
          key,
          agents: prev.key === key ? prev.agents : (windowAgentsCache.get(key) ?? EMPTY_AGENTS),
          loading: false,
          error: err,
        }));
      }
      return windowAgentsCache.get(key) ?? EMPTY_AGENTS;
    }
  }, [enabled, accountScope, relayCacheScope, relayOrigin, hostServerId, hostSessionKey, requestOpts]);

  useEffect(() => {
    if (!windowKey) {
      setState({ key: null, agents: EMPTY_AGENTS, loading: false, error: null });
      return;
    }
    void fetchLatest();
  }, [fetchLatest, windowKey]);

  // Real-time sync when MCP quick_collab_add / quick_collab_remove (or another device) updates this window's roster.
  useEffect(() => {
    if (!ws?.onMessage || !windowKey) return;
    const sid = hostServerId?.trim() ?? '';
    const skey = hostSessionKey?.trim() ?? '';
    return ws.onMessage((rawMsg: unknown) => {
      if (!rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as {
        type?: unknown;
        hostServerId?: unknown;
        hostSessionKey?: unknown;
      };
      if (msg.type !== QUICK_COLLAB_WS_MSG.AGENTS_UPDATED) return;
      if (msg.hostServerId !== sid || msg.hostSessionKey !== skey) return;
      void fetchLatest();
    });
  }, [ws, hostServerId, hostSessionKey, windowKey, fetchLatest]);

  const addAgent = useCallback(async (
    input: Omit<AddQuickCollabAgentInput, 'hostServerId' | 'hostSessionKey'>,
  ): Promise<QuickCollabAgentDto | null> => {
    const sid = hostServerId?.trim() ?? '';
    const skey = hostSessionKey?.trim() ?? '';
    const key = enabled ? makeWindowKey(accountScope, relayCacheScope, relayOrigin, sid, skey) : null;
    if (!key) return null;
    const startGen = quickCollabCacheGeneration;
    const res = await addQuickCollabAgent(
      {
        hostServerId: sid,
        hostSessionKey: skey,
        ...input,
      },
      requestOpts(),
    );
    if (quickCollabCacheGeneration !== startGen) return null;
    if (res?.agent) {
      const cached = windowAgentsCache.get(key) ?? EMPTY_AGENTS;
      const idx = cached.findIndex((a) => a.id === res.agent.id);
      const nextCached = idx >= 0
        ? cached.map((a, i) => (i === idx ? res.agent : a))
        : [...cached, res.agent];
      windowAgentsCache.set(key, nextCached);
      if (windowKeyRef.current === key) {
        setState((prev) => {
          const current = prev.key === key ? prev.agents : (windowAgentsCache.get(key) ?? EMPTY_AGENTS);
          const curIdx = current.findIndex((a) => a.id === res.agent.id);
          const next = curIdx >= 0
            ? current.map((a, i) => (i === curIdx ? res.agent : a))
            : [...current, res.agent];
          windowAgentsCache.set(key, next);
          return { key, agents: next, loading: false, error: null };
        });
      }
      return res.agent;
    }
    return null;
  }, [enabled, accountScope, relayCacheScope, relayOrigin, hostServerId, hostSessionKey, requestOpts]);

  const updateAgent = useCallback(async (
    id: string,
    patch: UpdateQuickCollabAgentInput,
  ): Promise<QuickCollabAgentDto | null> => {
    const key = windowKeyRef.current;
    if (!key) return null;
    const startGen = quickCollabCacheGeneration;
    const res = await updateQuickCollabAgent(id, patch, requestOpts());
    if (quickCollabCacheGeneration !== startGen) return null;
    if (res?.agent) {
      const cached = windowAgentsCache.get(key) ?? EMPTY_AGENTS;
      if (cached.length > 0) {
        windowAgentsCache.set(key, cached.map((a) => (a.id === res.agent.id ? res.agent : a)));
      }
      if (windowKeyRef.current === key) {
        setState((prev) => {
          const current = prev.key === key ? prev.agents : (windowAgentsCache.get(key) ?? EMPTY_AGENTS);
          const next = current.map((a) => (a.id === res.agent.id ? res.agent : a));
          windowAgentsCache.set(key, next);
          return { key, agents: next, loading: false, error: null };
        });
      }
      return res.agent;
    }
    return null;
  }, [requestOpts]);

  const removeAgent = useCallback(async (id: string): Promise<boolean> => {
    const key = windowKeyRef.current;
    if (!key) return false;
    const startGen = quickCollabCacheGeneration;
    await removeQuickCollabAgent(id, requestOpts());
    if (quickCollabCacheGeneration !== startGen) return false;
    const cached = windowAgentsCache.get(key) ?? EMPTY_AGENTS;
    if (cached.length > 0) windowAgentsCache.set(key, cached.filter((a) => a.id !== id));
    if (windowKeyRef.current === key) {
      setState((prev) => {
        const current = prev.key === key ? prev.agents : (windowAgentsCache.get(key) ?? EMPTY_AGENTS);
        const next = current.filter((a) => a.id !== id);
        windowAgentsCache.set(key, next);
        return { key, agents: next, loading: false, error: null };
      });
    }
    return true;
  }, [requestOpts]);

  const agents = state.key === windowKey ? state.agents : (windowKey ? (windowAgentsCache.get(windowKey) ?? EMPTY_AGENTS) : EMPTY_AGENTS);
  return {
    agents,
    loading: state.key === windowKey ? state.loading : false,
    error: state.key === windowKey ? state.error : null,
    refetch: fetchLatest,
    addAgent,
    updateAgent,
    removeAgent,
  };
}

/** Lightweight event fired when clicking an `@all` capsule to open QuickCollabAgentsModal without App() root state. */
export const QUICK_COLLAB_OPEN_MANAGER_EVENT = 'imcodes:open-quick-collab-manager' as const;

export interface QuickCollabOpenManagerDetail {
  serverId?: string;
  sessionName?: string;
  externalRelayOrigin?: string | null;
}

export function dispatchOpenQuickCollabManager(detail?: QuickCollabOpenManagerDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(QUICK_COLLAB_OPEN_MANAGER_EVENT, detail ? { detail } : undefined));
}

// Fine-grained external store for closed quick-collab thread IDs (avoids App() root state).
const closedThreadIds = new Set<string>();
const closedThreadListeners = new Set<() => void>();

export interface QuickCollabThreadScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
}

function closedThreadKey(threadId: string, scope?: QuickCollabThreadScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${threadId}`;
}

export function markQuickCollabThreadClosed(
  threadId: string | null | undefined,
  scope?: QuickCollabThreadScope,
): void {
  ensureAuthCleanup();
  if (!threadId) return;
  const key = closedThreadKey(threadId, scope);
  if (closedThreadIds.has(key)) return;
  closedThreadIds.add(key);
  for (const listener of closedThreadListeners) listener();
}

export function isQuickCollabThreadClosed(
  threadId: string | null | undefined,
  scope?: QuickCollabThreadScope,
): boolean {
  ensureAuthCleanup();
  return Boolean(threadId && closedThreadIds.has(closedThreadKey(threadId, scope)));
}

export function subscribeQuickCollabClosedThreads(listener: () => void): () => void {
  ensureAuthCleanup();
  closedThreadListeners.add(listener);
  return () => {
    closedThreadListeners.delete(listener);
  };
}

export function useQuickCollabThreadClosed(
  threadId: string | undefined,
  scope?: QuickCollabThreadScope,
): boolean {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [closed, setClosed] = useState(() => isQuickCollabThreadClosed(threadId, { relayOrigin, accountUserId, serverId }));
  useEffect(() => {
    const resolvedScope = { relayOrigin, accountUserId, serverId };
    setClosed(isQuickCollabThreadClosed(threadId, resolvedScope));
    if (!threadId) return;
    return subscribeQuickCollabClosedThreads(() => {
      setClosed(isQuickCollabThreadClosed(threadId, resolvedScope));
    });
  }, [threadId, relayOrigin, accountUserId, serverId]);
  return closed;
}

export function clearQuickCollabAgentsCache(): void {
  quickCollabCacheGeneration += 1;
  windowAgentsCache.clear();
  closedThreadIds.clear();
  for (const listener of closedThreadListeners) listener();
}

/** Test-only helper to clear the per-window cache between test cases. */
export function __resetQuickCollabAgentsCacheForTests(): void {
  clearQuickCollabAgentsCache();
}
