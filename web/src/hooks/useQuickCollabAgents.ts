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

const EMPTY_AGENTS: QuickCollabAgentDto[] = [];
const windowAgentsCache = new Map<string, QuickCollabAgentDto[]>();

function makeWindowKey(hostServerId: string | undefined, hostSessionKey: string | undefined): string | null {
  const sid = hostServerId?.trim() ?? '';
  const skey = hostSessionKey?.trim() ?? '';
  if (!sid || !skey) return null;
  return `${sid}\0${skey}`;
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
): UseQuickCollabAgentsResult {
  const windowKey = makeWindowKey(hostServerId, hostSessionKey);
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

  const fetchLatest = useCallback(async (): Promise<QuickCollabAgentDto[]> => {
    const sid = hostServerId?.trim() ?? '';
    const skey = hostSessionKey?.trim() ?? '';
    const key = makeWindowKey(sid, skey);
    if (!key) {
      setState({ key: null, agents: EMPTY_AGENTS, loading: false, error: null });
      return EMPTY_AGENTS;
    }
    const seq = ++seqRef.current;
    setState((prev) => (
      prev.key === key
        ? (prev.loading ? prev : { ...prev, loading: true, error: null })
        : { key, agents: windowAgentsCache.get(key) ?? EMPTY_AGENTS, loading: true, error: null }
    ));
    try {
      const next = await listQuickCollabAgents(sid, skey);
      windowAgentsCache.set(key, next);
      if (seqRef.current === seq && windowKeyRef.current === key) {
        setState({ key, agents: next, loading: false, error: null });
      }
      return next;
    } catch (err) {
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
  }, [hostServerId, hostSessionKey]);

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
    const key = makeWindowKey(sid, skey);
    if (!key) return null;
    const res = await addQuickCollabAgent({
      hostServerId: sid,
      hostSessionKey: skey,
      ...input,
    });
    if (res?.agent) {
      setState((prev) => {
        const current = prev.key === key ? prev.agents : (windowAgentsCache.get(key) ?? EMPTY_AGENTS);
        const idx = current.findIndex((a) => a.id === res.agent.id);
        const next = idx >= 0
          ? current.map((a, i) => (i === idx ? res.agent : a))
          : [...current, res.agent];
        windowAgentsCache.set(key, next);
        return { key, agents: next, loading: false, error: null };
      });
      return res.agent;
    }
    return null;
  }, [hostServerId, hostSessionKey]);

  const updateAgent = useCallback(async (
    id: string,
    patch: UpdateQuickCollabAgentInput,
  ): Promise<QuickCollabAgentDto | null> => {
    const key = windowKeyRef.current;
    if (!key) return null;
    const res = await updateQuickCollabAgent(id, patch);
    if (res?.agent) {
      const cached = windowAgentsCache.get(key) ?? EMPTY_AGENTS;
      const nextCached = cached.map((a) => (a.id === res.agent.id ? res.agent : a));
      if (cached.length > 0) windowAgentsCache.set(key, nextCached);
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
  }, []);

  const removeAgent = useCallback(async (id: string): Promise<boolean> => {
    const key = windowKeyRef.current;
    if (!key) return false;
    await removeQuickCollabAgent(id);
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
  }, []);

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

/** Test-only helper to clear the per-window cache between test cases. */
export function __resetQuickCollabAgentsCacheForTests(): void {
  windowAgentsCache.clear();
}
