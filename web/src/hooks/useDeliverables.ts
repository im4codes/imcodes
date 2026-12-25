import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  DELIVERABLE_FILTER_CATEGORIES,
  DELIVERABLE_ITEM_KINDS,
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
  /** Increment or change key when AI events settle (including in-place tool.result updates). */
  refreshSignal?: number | string;
}

export interface UseDeliverablesResult {
  items: DeliverableRecord[];
  sessionDeliverables: DeliverableRecord[];
  savedItemKeys: ReadonlySet<string>;
  savedLocalPaths: ReadonlySet<string>;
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
const SESSION_FETCH_CONCURRENCY = 3;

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

export function localDeliverablePathLookupKey(
  serverId: string | null | undefined,
  targetPath: string,
): string {
  return `${serverId ?? ''}\0${targetPath.trim()}`;
}

export function useDeliverables({
  serverId,
  sessionName,
  projectDir,
  enabled = true,
  refreshSignal = 0,
}: UseDeliverablesOptions): UseDeliverablesResult {
  const defaultScope: DeliverableScope = sessionName ? DELIVERABLE_SCOPES.SESSION : DELIVERABLE_SCOPES.ALL;
  const windowKey = `${serverId ?? ''}\0${sessionName ?? ''}`;
  const [scopeState, setScopeState] = useState<{ windowKey: string; scope: DeliverableScope }>(() => ({
    windowKey,
    scope: defaultScope,
  }));
  const scope: DeliverableScope = scopeState.windowKey === windowKey ? scopeState.scope : defaultScope;
  const [category, setCategoryState] = useState<DeliverableFilterCategory>(DELIVERABLE_FILTER_CATEGORIES.ALL);
  const [pinnedOnly, setPinnedOnlyState] = useState(false);
  const [query, setQueryState] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [pageState, setPageStateRaw] = useState<{ windowKey: string; page: number }>(() => ({
    windowKey,
    page: 1,
  }));
  const page = pageState.windowKey === windowKey ? pageState.page : 1;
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

  const identityKey = `${enabled ? 1 : 0}|${serverId ?? ''}|${sessionName ?? ''}|${projectDir ?? ''}`;
  const identityRef = useRef(identityKey);
  const prevIdentityRef = useRef(identityKey);
  const windowKeyRef = useRef(windowKey);
  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);
  const signalTimerRef = useRef<number | null>(null);
  const prevSignalRef = useRef<number | string>(refreshSignal);

  identityRef.current = identityKey;
  windowKeyRef.current = windowKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      sessionSeqRef.current += 1;
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
      if (signalTimerRef.current !== null) window.clearTimeout(signalTimerRef.current);
    };
  }, []);

  // Invalidate any in-flight reads immediately whenever identity/enabled changes.
  if (prevIdentityRef.current !== identityKey) {
    prevIdentityRef.current = identityKey;
    listSeqRef.current += 1;
    sessionSeqRef.current += 1;
  }

  const setScope = useCallback((next: DeliverableScope) => {
    const key = windowKeyRef.current;
    setScopeState({ windowKey: key, scope: next });
    setPageStateRaw({ windowKey: key, page: 1 });
  }, []);
  const setCategory = useCallback((next: DeliverableFilterCategory) => {
    setCategoryState(next);
    setPageStateRaw({ windowKey: windowKeyRef.current, page: 1 });
  }, []);
  const setPinnedOnly = useCallback((next: boolean) => {
    setPinnedOnlyState(next);
    setPageStateRaw({ windowKey: windowKeyRef.current, page: 1 });
  }, []);
  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      setDebouncedQuery(next.trim());
      setPageStateRaw({ windowKey: windowKeyRef.current, page: 1 });
    }, SEARCH_DEBOUNCE_MS);
  }, []);
  const setPage = useCallback((next: number) => {
    setPageStateRaw({ windowKey: windowKeyRef.current, page: Math.max(1, Math.floor(next)) });
  }, []);

  const fetchPanelList = useCallback(async () => {
    if (!enabled) return;
    const capturedIdentity = identityRef.current;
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
      if (!mountedRef.current || listSeqRef.current !== seq || identityRef.current !== capturedIdentity) return;
      const nextTotal = typeof res.total === 'number' ? res.total : 0;
      const nextTotalPages = Math.max(1, typeof res.totalPages === 'number' ? res.totalPages : 1);
      setTotal(nextTotal);
      setTotalPages(nextTotalPages);
      setCounts((prev) => ({
        total: typeof res.counts?.total === 'number' ? res.counts.total : prev.total,
        pinned: typeof res.counts?.pinned === 'number' ? res.counts.pinned : prev.pinned,
        currentSession: typeof res.counts?.currentSession === 'number'
          ? res.counts.currentSession
          : prev.currentSession,
      }));
      if (page > nextTotalPages) {
        // Clamp out-of-range page (e.g. after deleting the last row on the last page)
        // and let the resulting effect re-fetch the new valid last page.
        const capturedWindowKey = windowKeyRef.current;
        setPageStateRaw((curr) => (curr.windowKey === capturedWindowKey ? { windowKey: capturedWindowKey, page: nextTotalPages } : curr));
        setError(null);
        return;
      }
      setItems(sortPinnedFirst(Array.isArray(res.items) ? res.items : []));
      setError(null);
    } catch (err) {
      if (!mountedRef.current || listSeqRef.current !== seq || identityRef.current !== capturedIdentity) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && listSeqRef.current === seq && identityRef.current === capturedIdentity) {
        setLoading(false);
      }
    }
  }, [category, debouncedQuery, enabled, page, pageSize, pinnedOnly, projectDir, scope, serverId, sessionName]);

  const fetchSessionList = useCallback(async () => {
    if (!enabled || !serverId || !sessionName) {
      sessionSeqRef.current += 1;
      setSessionDeliverables((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const capturedIdentity = identityRef.current;
    const seq = ++sessionSeqRef.current;
    try {
      const first = await listDeliverables({
        scope: DELIVERABLE_SCOPES.SESSION,
        serverId,
        sessionName,
        page: 1,
        pageSize: DELIVERABLE_LIMITS.MAX_PAGE_SIZE,
      });
      if (!mountedRef.current || sessionSeqRef.current !== seq || identityRef.current !== capturedIdentity) return;
      const collected: DeliverableRecord[] = Array.isArray(first.items) ? [...first.items] : [];
      const totalSessionPages = Math.max(1, typeof first.totalPages === 'number' ? first.totalPages : 1);
      // Load ALL remaining pages in bounded concurrent batches so item #201+ is never dropped.
      if (totalSessionPages > 1) {
        for (let nextPage = 2; nextPage <= totalSessionPages; nextPage += SESSION_FETCH_CONCURRENCY) {
          const batch: number[] = [];
          for (let p = nextPage; p < nextPage + SESSION_FETCH_CONCURRENCY && p <= totalSessionPages; p += 1) {
            batch.push(p);
          }
          const rest = await Promise.all(
            batch.map((p) => listDeliverables({
              scope: DELIVERABLE_SCOPES.SESSION,
              serverId,
              sessionName,
              page: p,
              pageSize: DELIVERABLE_LIMITS.MAX_PAGE_SIZE,
            })),
          );
          if (!mountedRef.current || sessionSeqRef.current !== seq || identityRef.current !== capturedIdentity) return;
          for (const pageRes of rest) {
            if (Array.isArray(pageRes.items)) collected.push(...pageRes.items);
          }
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
      listSeqRef.current += 1;
      sessionSeqRef.current += 1;
      if (signalTimerRef.current !== null) {
        window.clearTimeout(signalTimerRef.current);
        signalTimerRef.current = null;
      }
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

  // Clear pending debounce timers when switching sessions/servers.
  useEffect(() => {
    if (signalTimerRef.current !== null) {
      window.clearTimeout(signalTimerRef.current);
      signalTimerRef.current = null;
    }
    prevSignalRef.current = refreshSignal;
    setMutating(false);
    // Reset stale session capsules immediately so the previous session's capsules
    // never flash under the new session's messages.
    setSessionDeliverables((prev) => (prev.length === 0 ? prev : []));
  }, [serverId, sessionName]);

  // Cross-window live sync when any window records, edits, pins, or deletes a deliverable.
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeDeliverablesChanged(() => {
      setReloadTick((t) => t + 1);
    });
  }, [enabled]);

  // Debounced refresh when AI turns/tools finish (including in-place tool.result updates).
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
      if (mountedRef.current) setReloadTick((t) => t + 1);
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

  const savedLocalPaths = useMemo(() => {
    const keys = new Set<string>();
    for (const rec of sessionDeliverables) {
      for (const item of rec.items) {
        // Use the item's own persisted serverId so deleting a bundle sub-item's
        // server never mis-credits the parent deliverable's server with that path.
        if (
          (item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR)
          && item.targetPath
          && item.serverId
        ) {
          keys.add(localDeliverablePathLookupKey(item.serverId, item.targetPath));
        }
      }
    }
    return keys;
  }, [sessionDeliverables]);

  const refresh = useCallback(async () => {
    await Promise.all([fetchPanelList(), fetchSessionList()]);
  }, [fetchPanelList, fetchSessionList]);

  const record = useCallback(async (input: RecordDeliverableInput): Promise<DeliverableRecord | null> => {
    const capturedIdentity = identityRef.current;
    setMutating(true);
    setError(null);
    try {
      const res = await recordDeliverable(input);
      const saved = res.deliverable;
      const matchesCurrentSession = (!serverId || saved.serverId === serverId)
        && (!sessionName || saved.sessionName === sessionName);
      if (mountedRef.current && identityRef.current === capturedIdentity && matchesCurrentSession) {
        setSessionDeliverables((prev) => sortPinnedFirst([saved, ...prev.filter((d) => d.id !== saved.id)]));
      }
      broadcastDeliverablesChanged({ action: 'record', deliverable: saved, id: saved.id });
      return saved;
    } catch (err) {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setMutating(false);
      }
    }
  }, [serverId, sessionName]);

  const update = useCallback(async (id: string, patch: UpdateDeliverableInput): Promise<DeliverableRecord | null> => {
    const capturedIdentity = identityRef.current;
    setMutating(true);
    setError(null);
    try {
      const updated = await updateDeliverable(id, patch);
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setItems((prev) => sortPinnedFirst(prev.map((d) => (d.id === updated.id ? updated : d))));
        setSessionDeliverables((prev) => sortPinnedFirst(prev.map((d) => (d.id === updated.id ? updated : d))));
      }
      broadcastDeliverablesChanged({ action: 'update', deliverable: updated, id: updated.id });
      return updated;
    } catch (err) {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setMutating(false);
      }
    }
  }, []);

  const togglePin = useCallback(async (rec: DeliverableRecord): Promise<DeliverableRecord | null> => (
    update(rec.id, { pinned: !rec.pinned })
  ), [update]);

  const remove = useCallback(async (id: string): Promise<boolean> => {
    const capturedIdentity = identityRef.current;
    const capturedWindowKey = windowKeyRef.current;
    setMutating(true);
    setError(null);
    try {
      const deleted = await deleteDeliverable(id);
      if (deleted) {
        if (mountedRef.current && identityRef.current === capturedIdentity) {
          setItems((prev) => {
            const next = prev.filter((d) => d.id !== id);
            if (prev.length > 0 && next.length === 0 && page > 1) {
              setPageStateRaw((curr) => (
                curr.windowKey === capturedWindowKey
                  ? { windowKey: capturedWindowKey, page: Math.max(1, curr.page - 1) }
                  : curr
              ));
            }
            return next;
          });
          setSessionDeliverables((prev) => prev.filter((d) => d.id !== id));
          setTotal((prev) => {
            const nextTotal = Math.max(0, prev - 1);
            const nextTotalPages = Math.max(1, Math.ceil(nextTotal / pageSize));
            setTotalPages(nextTotalPages);
            setPageStateRaw((curr) => (
              curr.windowKey === capturedWindowKey
                ? { windowKey: capturedWindowKey, page: Math.min(curr.page, nextTotalPages) }
                : curr
            ));
            return nextTotal;
          });
        }
        broadcastDeliverablesChanged({ action: 'delete', id });
      }
      return deleted;
    } catch (err) {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (mountedRef.current && identityRef.current === capturedIdentity) {
        setMutating(false);
      }
    }
  }, [page, pageSize]);

  return {
    items,
    sessionDeliverables,
    savedItemKeys,
    savedLocalPaths,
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
