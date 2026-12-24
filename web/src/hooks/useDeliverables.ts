import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  DELIVERABLE_FILTER_CATEGORIES,
  DELIVERABLE_LIMITS,
  DELIVERABLE_SCOPES,
  deliverableItemIdentityKey,
  type DeliverableFilterCategory,
  type DeliverableRecord,
  type DeliverableScope,
  type RecordDeliverableInput,
  type UpdateDeliverableInput,
} from '@shared/deliverables.js';
import {
  deleteDeliverable,
  listDeliverables,
  recordDeliverable,
  updateDeliverable,
} from '../api/deliverables.js';
import {
  broadcastDeliverablesChanged,
  subscribeDeliverablesChanged,
} from '../deliverable-navigation.js';

export interface DeliverableCountsState {
  total: number;
  pinned: number;
  currentSession: number;
}

export interface UseDeliverablesOptions {
  serverId: string | null | undefined;
  sessionName: string | null | undefined;
  projectDir?: string | null;
  enabled?: boolean;
  /** Increment when new AI events settle so inline capsules and counts refresh automatically. */
  refreshSignal?: number;
}

export interface UseDeliverablesResult {
  items: DeliverableRecord[];
  sessionDeliverables: DeliverableRecord[];
  savedItemKeys: ReadonlySet<string>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: DeliverableCountsState;
  scope: DeliverableScope;
  category: DeliverableFilterCategory;
  pinnedOnly: boolean;
  query: string;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  setScope: (scope: DeliverableScope) => void;
  setCategory: (category: DeliverableFilterCategory) => void;
  setPinnedOnly: (pinnedOnly: boolean) => void;
  setQuery: (query: string) => void;
  setPage: (page: number) => void;
  refresh: () => Promise<void>;
  record: (input: RecordDeliverableInput) => Promise<DeliverableRecord | null>;
  update: (id: string, patch: UpdateDeliverableInput) => Promise<DeliverableRecord | null>;
  togglePin: (record: DeliverableRecord) => Promise<DeliverableRecord | null>;
  remove: (id: string) => Promise<boolean>;
  clearError: () => void;
}

const SEARCH_DEBOUNCE_MS = 250;
const SIGNAL_REFRESH_DEBOUNCE_MS = 450;
const MAX_SESSION_PAGES = 4;

function sortPinnedFirst(list: DeliverableRecord[]): DeliverableRecord[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && b.pinned) {
      const pa = a.pinnedAt ?? a.updatedAt;
      const pb = b.pinnedAt ?? b.updatedAt;
      if (pa !== pb) return pb - pa;
    }
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return b.createdAt - a.createdAt;
  });
}

export function useDeliverables({
  serverId,
  sessionName,
  projectDir,
  enabled = true,
  refreshSignal = 0,
}: UseDeliverablesOptions): UseDeliverablesResult {
  const [scope, setScopeState] = useState<DeliverableScope>(DELIVERABLE_SCOPES.ALL);
  const [category, setCategoryState] = useState<DeliverableFilterCategory>(DELIVERABLE_FILTER_CATEGORIES.ALL);
  const [pinnedOnly, setPinnedOnlyState] = useState(false);
  const [query, setQueryState] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPageState] = useState(1);
  const pageSize = DELIVERABLE_LIMITS.DEFAULT_PAGE_SIZE;

  const [items, setItems] = useState<DeliverableRecord[]>([]);
  const [sessionDeliverables, setSessionDeliverables] = useState<DeliverableRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [counts, setCounts] = useState<DeliverableCountsState>({ total: 0, pinned: 0, currentSession: 0 });
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const listSeqRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);
  const signalTimerRef = useRef<number | null>(null);
  const prevSignalRef = useRef(refreshSignal);

  const setScope = useCallback((next: DeliverableScope) => {
    setScopeState(next);
    setPageState(1);
  }, []);
  const setCategory = useCallback((next: DeliverableFilterCategory) => {
    setCategoryState(next);
    setPageState(1);
  }, []);
  const setPinnedOnly = useCallback((next: boolean) => {
    setPinnedOnlyState(next);
    setPageState(1);
  }, []);
  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      setDebouncedQuery(next.trim());
      setPageState(1);
    }, SEARCH_DEBOUNCE_MS);
  }, []);
  const setPage = useCallback((next: number) => {
    setPageState(Math.max(1, Math.floor(next)));
  }, []);

  useEffect(() => () => {
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    if (signalTimerRef.current !== null) window.clearTimeout(signalTimerRef.current);
  }, []);

  const fetchPanelList = useCallback(async () => {
    if (!enabled) return;
    // Gracefully fall back if a scope requires missing context.
    const effectiveScope: DeliverableScope = (
      (scope === DELIVERABLE_SCOPES.SERVER && !serverId)
      || (scope === DELIVERABLE_SCOPES.PROJECT && !projectDir)
      || (scope === DELIVERABLE_SCOPES.SESSION && !sessionName)
    ) ? DELIVERABLE_SCOPES.ALL : scope;

    const seq = ++listSeqRef.current;
    setLoading(true);
    try {
      const res = await listDeliverables({
        scope: effectiveScope,
        ...(serverId ? { serverId } : {}),
        ...(projectDir ? { projectDir } : {}),
        ...(sessionName ? { sessionName } : {}),
        category,
        pinnedOnly,
        q: debouncedQuery,
        page,
        pageSize,
      });
      if (listSeqRef.current !== seq) return;
      setItems(sortPinnedFirst(Array.isArray(res.items) ? res.items : []));
      setTotal(typeof res.total === 'number' ? res.total : 0);
      setTotalPages(Math.max(1, typeof res.totalPages === 'number' ? res.totalPages : 1));
      setCounts((prev) => ({
        total: typeof res.counts?.total === 'number' ? res.counts.total : prev.total,
        pinned: typeof res.counts?.pinned === 'number' ? res.counts.pinned : prev.pinned,
        currentSession: typeof res.counts?.currentSession === 'number'
          ? res.counts.currentSession
          : prev.currentSession,
      }));
      setError(null);
    } catch (err) {
      if (listSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (listSeqRef.current === seq) setLoading(false);
    }
  }, [category, debouncedQuery, enabled, page, pageSize, pinnedOnly, projectDir, scope, serverId, sessionName]);

  const fetchSessionList = useCallback(async () => {
    if (!enabled || !serverId || !sessionName) {
      setSessionDeliverables((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const seq = ++sessionSeqRef.current;
    try {
      const first = await listDeliverables({
        scope: DELIVERABLE_SCOPES.SESSION,
        serverId,
        sessionName,
        page: 1,
        pageSize: DELIVERABLE_LIMITS.MAX_PAGE_SIZE,
      });
      if (sessionSeqRef.current !== seq) return;
      const collected: DeliverableRecord[] = Array.isArray(first.items) ? [...first.items] : [];
      const pagesToFetch = Math.min(Math.max(1, first.totalPages ?? 1), MAX_SESSION_PAGES);
      if (pagesToFetch > 1) {
        const rest = await Promise.all(
          Array.from({ length: pagesToFetch - 1 }, (_, i) => listDeliverables({
            scope: DELIVERABLE_SCOPES.SESSION,
            serverId,
            sessionName,
            page: i + 2,
            pageSize: DELIVERABLE_LIMITS.MAX_PAGE_SIZE,
          })),
        );
        if (sessionSeqRef.current !== seq) return;
        for (const pageRes of rest) {
          if (Array.isArray(pageRes.items)) collected.push(...pageRes.items);
        }
      }
      const dedup = new Map<string, DeliverableRecord>();
      for (const rec of collected) dedup.set(rec.id, rec);
      setSessionDeliverables(sortPinnedFirst(Array.from(dedup.values())));
      if (typeof first.counts?.currentSession === 'number' || typeof first.counts?.total === 'number') {
        setCounts((prev) => ({
          total: typeof first.counts?.total === 'number' ? first.counts.total : prev.total,
          pinned: typeof first.counts?.pinned === 'number' ? first.counts.pinned : prev.pinned,
          currentSession: typeof first.counts?.currentSession === 'number'
            ? first.counts.currentSession
            : prev.currentSession,
        }));
      }
    } catch {
      // Keep last known inline capsules on transient refresh error.
    }
  }, [enabled, serverId, sessionName]);

  useEffect(() => {
    if (!enabled) {
      setItems((prev) => (prev.length === 0 ? prev : []));
      setSessionDeliverables((prev) => (prev.length === 0 ? prev : []));
      setTotal((prev) => (prev === 0 ? prev : 0));
      setTotalPages((prev) => (prev === 1 ? prev : 1));
      setCounts((prev) => (
        prev.total === 0 && prev.pinned === 0 && prev.currentSession === 0
          ? prev
          : { total: 0, pinned: 0, currentSession: 0 }
      ));
      setLoading(false);
      return;
    }
    void fetchPanelList();
  }, [enabled, fetchPanelList, reloadTick]);

  useEffect(() => {
    if (!enabled) return;
    void fetchSessionList();
  }, [enabled, fetchSessionList, reloadTick]);

  // Cross-window live sync when any window records, edits, pins, or deletes a deliverable.
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeDeliverablesChanged(() => {
      setReloadTick((t) => t + 1);
    });
  }, [enabled]);

  // Debounced refresh when AI turns/tools finish in the active chat.
  useEffect(() => {
    if (!enabled) {
      prevSignalRef.current = refreshSignal;
      return;
    }
    if (refreshSignal === prevSignalRef.current) return;
    prevSignalRef.current = refreshSignal;
    if (signalTimerRef.current !== null) window.clearTimeout(signalTimerRef.current);
    signalTimerRef.current = window.setTimeout(() => {
      signalTimerRef.current = null;
      setReloadTick((t) => t + 1);
    }, SIGNAL_REFRESH_DEBOUNCE_MS);
  }, [enabled, refreshSignal]);

  const savedItemKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const rec of sessionDeliverables) {
      for (const item of rec.items) {
        keys.add(deliverableItemIdentityKey(item));
      }
    }
    return keys;
  }, [sessionDeliverables]);

  const refresh = useCallback(async () => {
    await Promise.all([fetchPanelList(), fetchSessionList()]);
  }, [fetchPanelList, fetchSessionList]);

  const record = useCallback(async (input: RecordDeliverableInput): Promise<DeliverableRecord | null> => {
    setMutating(true);
    setError(null);
    try {
      const res = await recordDeliverable(input);
      const saved = res.deliverable;
      setSessionDeliverables((prev) => sortPinnedFirst([saved, ...prev.filter((d) => d.id !== saved.id)]));
      broadcastDeliverablesChanged({ action: 'record', deliverable: saved, id: saved.id });
      return saved;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setMutating(false);
    }
  }, []);

  const update = useCallback(async (id: string, patch: UpdateDeliverableInput): Promise<DeliverableRecord | null> => {
    setMutating(true);
    setError(null);
    try {
      const updated = await updateDeliverable(id, patch);
      setItems((prev) => sortPinnedFirst(prev.map((d) => (d.id === updated.id ? updated : d))));
      setSessionDeliverables((prev) => sortPinnedFirst(prev.map((d) => (d.id === updated.id ? updated : d))));
      broadcastDeliverablesChanged({ action: 'update', deliverable: updated, id: updated.id });
      return updated;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setMutating(false);
    }
  }, []);

  const togglePin = useCallback(async (rec: DeliverableRecord): Promise<DeliverableRecord | null> => (
    update(rec.id, { pinned: !rec.pinned })
  ), [update]);

  const remove = useCallback(async (id: string): Promise<boolean> => {
    setMutating(true);
    setError(null);
    try {
      const deleted = await deleteDeliverable(id);
      if (deleted) {
        setItems((prev) => prev.filter((d) => d.id !== id));
        setSessionDeliverables((prev) => prev.filter((d) => d.id !== id));
        broadcastDeliverablesChanged({ action: 'delete', id });
      }
      return deleted;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setMutating(false);
    }
  }, []);

  return {
    items,
    sessionDeliverables,
    savedItemKeys,
    total,
    page,
    pageSize,
    totalPages,
    counts,
    scope,
    category,
    pinnedOnly,
    query,
    loading,
    mutating,
    error,
    setScope,
    setCategory,
    setPinnedOnly,
    setQuery,
    setPage,
    refresh,
    record,
    update,
    togglePin,
    remove,
    clearError: useCallback(() => setError(null), []),
  };
}
