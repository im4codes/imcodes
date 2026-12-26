import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  DELIVERABLE_FILTER_CATEGORIES,
  DELIVERABLE_FILTER_CATEGORY_LIST,
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_LIMITS,
  DELIVERABLE_SCOPES,
  deliverableItemIdentityKey,
  type DeliverableCategoryCounts,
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
  byCategory?: DeliverableCategoryCounts;
}

function normalizeByCategory(raw: unknown): DeliverableCategoryCounts | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: DeliverableCategoryCounts = {};
  let hasAny = false;
  for (const cat of DELIVERABLE_FILTER_CATEGORY_LIST) {
    const val = src[cat];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[cat] = Math.trunc(val);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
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
const EMPTY_DELIVERABLES: DeliverableRecord[] = [];
const EMPTY_COUNTS: DeliverableCountsState = { total: 0, pinned: 0, currentSession: 0 };

interface WindowPanelState {
  gen: number;
  items: DeliverableRecord[];
  total: number;
  totalPages: number;
  counts: DeliverableCountsState;
  byCategoryKey: string | null;
  loading: boolean;
  error: string | null;
}

function createEmptyPanelState(gen: number, loading = false): WindowPanelState {
  return {
    gen,
    items: EMPTY_DELIVERABLES,
    total: 0,
    totalPages: 1,
    counts: EMPTY_COUNTS,
    byCategoryKey: null,
    loading,
    error: null,
  };
}

function isEmptyIdlePanelState(prev: WindowPanelState, gen: number): boolean {
  return (
    prev.gen === gen
    && prev.items.length === 0
    && prev.total === 0
    && prev.totalPages === 1
    && prev.counts.total === 0
    && prev.counts.pinned === 0
    && prev.counts.currentSession === 0
    && prev.counts.byCategory === undefined
    && prev.byCategoryKey === null
    && prev.loading === false
    && prev.error === null
  );
}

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
  const windowGenRef = useRef(0);
  const prevWindowKeyRef = useRef(windowKey);
  if (prevWindowKeyRef.current !== windowKey) {
    prevWindowKeyRef.current = windowKey;
    // Monotonic generation ensures A -> B -> A never resurrects A's old filters, page, items, or counts.
    windowGenRef.current += 1;
  }
  const windowGen = windowGenRef.current;

  const [scopeState, setScopeState] = useState<{ gen: number; scope: DeliverableScope }>(() => ({
    gen: windowGen,
    scope: defaultScope,
  }));
  const [categoryState, setCategoryState] = useState<{ gen: number; category: DeliverableFilterCategory }>(() => ({
    gen: windowGen,
    category: DELIVERABLE_FILTER_CATEGORIES.ALL,
  }));
  const [pinnedOnlyState, setPinnedOnlyState] = useState<{ gen: number; pinnedOnly: boolean }>(() => ({
    gen: windowGen,
    pinnedOnly: false,
  }));
  const [queryState, setQueryState] = useState<{ gen: number; query: string }>(() => ({
    gen: windowGen,
    query: '',
  }));
  const [debouncedQueryState, setDebouncedQueryState] = useState<{ gen: number; query: string }>(() => ({
    gen: windowGen,
    query: '',
  }));
  const [pageState, setPageState] = useState<{ gen: number; page: number }>(() => ({
    gen: windowGen,
    page: 1,
  }));

  const scope: DeliverableScope = scopeState.gen === windowGen ? scopeState.scope : defaultScope;
  const category: DeliverableFilterCategory = categoryState.gen === windowGen
    ? categoryState.category
    : DELIVERABLE_FILTER_CATEGORIES.ALL;
  const pinnedOnly = pinnedOnlyState.gen === windowGen ? pinnedOnlyState.pinnedOnly : false;
  const query = queryState.gen === windowGen ? queryState.query : '';
  const debouncedQuery = debouncedQueryState.gen === windowGen ? debouncedQueryState.query : '';
  const page = pageState.gen === windowGen ? pageState.page : 1;
  const pageSize = DELIVERABLE_LIMITS.DEFAULT_PAGE_SIZE;

  const [panelState, setPanelState] = useState<WindowPanelState>(() => createEmptyPanelState(windowGen, false));
  const [sessionState, setSessionState] = useState<{ gen: number; items: DeliverableRecord[] }>(() => ({
    gen: windowGen,
    items: EMPTY_DELIVERABLES,
  }));
  const [mutating, setMutating] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const effectivePanel = panelState.gen === windowGen
    ? panelState
    : createEmptyPanelState(windowGen, enabled);
  const sessionDeliverables = sessionState.gen === windowGen ? sessionState.items : EMPTY_DELIVERABLES;

  const identityKey = `${enabled ? 1 : 0}|${serverId ?? ''}|${sessionName ?? ''}|${projectDir ?? ''}`;
  const identityRef = useRef(identityKey);
  const prevIdentityRef = useRef(identityKey);
  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);
  const signalTimerRef = useRef<number | null>(null);
  const prevSignalRef = useRef<number | string>(refreshSignal);

  identityRef.current = identityKey;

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
    const gen = windowGenRef.current;
    setScopeState({ gen, scope: next });
    setPageState({ gen, page: 1 });
  }, []);
  const setCategory = useCallback((next: DeliverableFilterCategory) => {
    const gen = windowGenRef.current;
    setCategoryState({ gen, category: next });
    setPageState({ gen, page: 1 });
  }, []);
  const setPinnedOnly = useCallback((next: boolean) => {
    const gen = windowGenRef.current;
    setPinnedOnlyState({ gen, pinnedOnly: next });
    setPageState({ gen, page: 1 });
  }, []);
  const setQuery = useCallback((next: string) => {
    const gen = windowGenRef.current;
    setQueryState({ gen, query: next });
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      if (windowGenRef.current !== gen) return;
      setDebouncedQueryState({ gen, query: next.trim() });
      setPageState({ gen, page: 1 });
    }, SEARCH_DEBOUNCE_MS);
  }, []);
  const setPage = useCallback((next: number) => {
    setPageState({ gen: windowGenRef.current, page: Math.max(1, Math.floor(next)) });
  }, []);

  const effectiveScope: DeliverableScope = (
    (scope === DELIVERABLE_SCOPES.SERVER && !serverId)
    || (scope === DELIVERABLE_SCOPES.PROJECT && !projectDir)
    || (scope === DELIVERABLE_SCOPES.SESSION && !sessionName)
  ) ? DELIVERABLE_SCOPES.ALL : scope;
  const categoryCountsKey = JSON.stringify([
    windowGen,
    effectiveScope,
    serverId ?? '',
    projectDir ?? '',
    sessionName ?? '',
    pinnedOnly ? 1 : 0,
    debouncedQuery,
  ]);

  const fetchPanelList = useCallback(async () => {
    if (!enabled) return;
    const capturedIdentity = identityRef.current;
    const capturedGen = windowGenRef.current;
    const capturedCountsKey = categoryCountsKey;

    const seq = ++listSeqRef.current;
    setPanelState((prev) => (
      prev.gen === capturedGen
        ? { ...prev, loading: true }
        : createEmptyPanelState(capturedGen, true)
    ));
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
      if (
        !mountedRef.current
        || listSeqRef.current !== seq
        || windowGenRef.current !== capturedGen
        || identityRef.current !== capturedIdentity
      ) return;
      const nextTotal = typeof res.total === 'number' ? res.total : 0;
      const nextTotalPages = Math.max(1, typeof res.totalPages === 'number' ? res.totalPages : 1);
      const nextByCategory = normalizeByCategory(res.counts?.byCategory);
      const nextByCategoryKey = nextByCategory ? capturedCountsKey : null;
      if (page > nextTotalPages) {
        setPanelState((prev) => {
          const base = prev.gen === capturedGen ? prev : createEmptyPanelState(capturedGen, false);
          return {
            ...base,
            total: nextTotal,
            totalPages: nextTotalPages,
            byCategoryKey: nextByCategoryKey,
            counts: {
              total: typeof res.counts?.total === 'number' ? res.counts.total : base.counts.total,
              pinned: typeof res.counts?.pinned === 'number' ? res.counts.pinned : base.counts.pinned,
              currentSession: typeof res.counts?.currentSession === 'number'
                ? res.counts.currentSession
                : base.counts.currentSession,
              byCategory: nextByCategory,
            },
            error: null,
          };
        });
        // Clamp out-of-range page (e.g. after deleting the last row on the last page)
        // and let the resulting effect re-fetch the new valid last page.
        setPageState((curr) => (curr.gen === capturedGen ? { gen: capturedGen, page: nextTotalPages } : curr));
        return;
      }
      const nextItems = sortPinnedFirst(Array.isArray(res.items) ? res.items : []);
      setPanelState((prev) => {
        const base = prev.gen === capturedGen ? prev : createEmptyPanelState(capturedGen, false);
        return {
          gen: capturedGen,
          items: nextItems,
          total: nextTotal,
          totalPages: nextTotalPages,
          byCategoryKey: nextByCategoryKey,
          counts: {
            total: typeof res.counts?.total === 'number' ? res.counts.total : base.counts.total,
            pinned: typeof res.counts?.pinned === 'number' ? res.counts.pinned : base.counts.pinned,
            currentSession: typeof res.counts?.currentSession === 'number'
              ? res.counts.currentSession
              : base.counts.currentSession,
            byCategory: nextByCategory,
          },
          loading: false,
          error: null,
        };
      });
    } catch (err) {
      if (
        !mountedRef.current
        || listSeqRef.current !== seq
        || windowGenRef.current !== capturedGen
        || identityRef.current !== capturedIdentity
      ) return;
      setPanelState((prev) => {
        const base = prev.gen === capturedGen ? prev : createEmptyPanelState(capturedGen, false);
        return {
          ...base,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        };
      });
    }
  }, [category, categoryCountsKey, debouncedQuery, effectiveScope, enabled, page, pageSize, pinnedOnly, projectDir, serverId, sessionName]);

  const fetchSessionList = useCallback(async () => {
    const capturedGen = windowGenRef.current;
    if (!enabled || !serverId || !sessionName) {
      sessionSeqRef.current += 1;
      setSessionState((prev) => (
        prev.gen === capturedGen && prev.items.length === 0
          ? prev
          : { gen: capturedGen, items: EMPTY_DELIVERABLES }
      ));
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
      if (
        !mountedRef.current
        || sessionSeqRef.current !== seq
        || windowGenRef.current !== capturedGen
        || identityRef.current !== capturedIdentity
      ) return;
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
          if (
            !mountedRef.current
            || sessionSeqRef.current !== seq
            || windowGenRef.current !== capturedGen
            || identityRef.current !== capturedIdentity
          ) return;
          for (const pageRes of rest) {
            if (Array.isArray(pageRes.items)) collected.push(...pageRes.items);
          }
        }
      }
      const dedup = new Map<string, DeliverableRecord>();
      for (const rec of collected) dedup.set(rec.id, rec);
      setSessionState({ gen: capturedGen, items: sortPinnedFirst(Array.from(dedup.values())) });
      if (typeof first.counts?.currentSession === 'number' || typeof first.counts?.total === 'number') {
        setPanelState((prev) => {
          const base = prev.gen === capturedGen ? prev : createEmptyPanelState(capturedGen, prev.loading);
          return {
            ...base,
            counts: {
              ...base.counts,
              total: typeof first.counts?.total === 'number' ? first.counts.total : base.counts.total,
              pinned: typeof first.counts?.pinned === 'number' ? first.counts.pinned : base.counts.pinned,
              currentSession: typeof first.counts?.currentSession === 'number'
                ? first.counts.currentSession
                : base.counts.currentSession,
            },
          };
        });
      }
    } catch {
      // Keep last known inline capsules for the current window on transient refresh error.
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
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
      const gen = windowGenRef.current;
      setPanelState((prev) => (isEmptyIdlePanelState(prev, gen) ? prev : createEmptyPanelState(gen, false)));
      setSessionState((prev) => (
        prev.gen === gen && prev.items.length === 0
          ? prev
          : { gen, items: EMPTY_DELIVERABLES }
      ));
      return;
    }
    void fetchPanelList();
  }, [enabled, fetchPanelList, reloadTick]);

  useEffect(() => {
    if (!enabled) return;
    void fetchSessionList();
  }, [enabled, fetchSessionList, reloadTick]);

  // Clear pending debounce timers and stale window state when switching sessions/servers.
  useEffect(() => {
    if (signalTimerRef.current !== null) {
      window.clearTimeout(signalTimerRef.current);
      signalTimerRef.current = null;
    }
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    prevSignalRef.current = refreshSignal;
    setMutating(false);
    const gen = windowGenRef.current;
    // Reset stale session capsules & panel state immediately on window switch.
    setSessionState((prev) => (prev.gen === gen ? prev : { gen, items: EMPTY_DELIVERABLES }));
    setPanelState((prev) => (prev.gen === gen ? prev : createEmptyPanelState(gen, enabled)));
  }, [enabled, serverId, sessionName]);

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
    const capturedGen = windowGenRef.current;
    setMutating(true);
    setPanelState((prev) => (prev.gen === capturedGen ? { ...prev, error: null } : prev));
    try {
      const res = await recordDeliverable(input);
      const saved = res.deliverable;
      const matchesCurrentSession = (!serverId || saved.serverId === serverId)
        && (!sessionName || saved.sessionName === sessionName);
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
        && matchesCurrentSession
      ) {
        setSessionState((prev) => (
          prev.gen === capturedGen
            ? { gen: capturedGen, items: sortPinnedFirst([saved, ...prev.items.filter((d) => d.id !== saved.id)]) }
            : prev
        ));
      }
      broadcastDeliverablesChanged({ action: 'record', deliverable: saved, id: saved.id });
      return saved;
    } catch (err) {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setPanelState((prev) => (
          prev.gen === capturedGen
            ? { ...prev, error: err instanceof Error ? err.message : String(err) }
            : prev
        ));
      }
      return null;
    } finally {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setMutating(false);
      }
    }
  }, [serverId, sessionName]);

  const update = useCallback(async (id: string, patch: UpdateDeliverableInput): Promise<DeliverableRecord | null> => {
    const capturedIdentity = identityRef.current;
    const capturedGen = windowGenRef.current;
    setMutating(true);
    setPanelState((prev) => (prev.gen === capturedGen ? { ...prev, error: null } : prev));
    try {
      const updated = await updateDeliverable(id, patch);
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setPanelState((prev) => (
          prev.gen === capturedGen
            ? { ...prev, items: sortPinnedFirst(prev.items.map((d) => (d.id === updated.id ? updated : d))) }
            : prev
        ));
        setSessionState((prev) => (
          prev.gen === capturedGen
            ? { gen: capturedGen, items: sortPinnedFirst(prev.items.map((d) => (d.id === updated.id ? updated : d))) }
            : prev
        ));
      }
      broadcastDeliverablesChanged({ action: 'update', deliverable: updated, id: updated.id });
      return updated;
    } catch (err) {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setPanelState((prev) => (
          prev.gen === capturedGen
            ? { ...prev, error: err instanceof Error ? err.message : String(err) }
            : prev
        ));
      }
      return null;
    } finally {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setMutating(false);
      }
    }
  }, []);

  const togglePin = useCallback(async (rec: DeliverableRecord): Promise<DeliverableRecord | null> => (
    update(rec.id, { pinned: !rec.pinned })
  ), [update]);

  const remove = useCallback(async (id: string): Promise<boolean> => {
    const capturedIdentity = identityRef.current;
    const capturedGen = windowGenRef.current;
    setMutating(true);
    setPanelState((prev) => (prev.gen === capturedGen ? { ...prev, error: null } : prev));
    try {
      const deleted = await deleteDeliverable(id);
      if (deleted) {
        if (
          mountedRef.current
          && windowGenRef.current === capturedGen
          && identityRef.current === capturedIdentity
        ) {
          setPanelState((prev) => {
            if (prev.gen !== capturedGen) return prev;
            const nextItems = prev.items.filter((d) => d.id !== id);
            const nextTotal = Math.max(0, prev.total - 1);
            const nextTotalPages = Math.max(1, Math.ceil(nextTotal / pageSize));
            if (prev.items.length > 0 && nextItems.length === 0 && page > 1) {
              setPageState((curr) => (
                curr.gen === capturedGen
                  ? { gen: capturedGen, page: Math.max(1, Math.min(curr.page - 1, nextTotalPages)) }
                  : curr
              ));
            } else {
              setPageState((curr) => (
                curr.gen === capturedGen
                  ? { gen: capturedGen, page: Math.min(curr.page, nextTotalPages) }
                  : curr
              ));
            }
            return {
              ...prev,
              items: nextItems,
              total: nextTotal,
              totalPages: nextTotalPages,
            };
          });
          setSessionState((prev) => (
            prev.gen === capturedGen
              ? { gen: capturedGen, items: prev.items.filter((d) => d.id !== id) }
              : prev
          ));
        }
        broadcastDeliverablesChanged({ action: 'delete', id });
      }
      return deleted;
    } catch (err) {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setPanelState((prev) => (
          prev.gen === capturedGen
            ? { ...prev, error: err instanceof Error ? err.message : String(err) }
            : prev
        ));
      }
      return false;
    } finally {
      if (
        mountedRef.current
        && windowGenRef.current === capturedGen
        && identityRef.current === capturedIdentity
      ) {
        setMutating(false);
      }
    }
  }, [page, pageSize]);

  const clearError = useCallback(() => {
    const gen = windowGenRef.current;
    setPanelState((prev) => (prev.gen === gen ? { ...prev, error: null } : prev));
  }, []);

  const exposedCounts = useMemo<DeliverableCountsState>(() => {
    const baseCounts = effectivePanel.counts;
    if (baseCounts.byCategory === undefined || effectivePanel.byCategoryKey === categoryCountsKey) {
      return baseCounts;
    }
    return {
      total: baseCounts.total,
      pinned: baseCounts.pinned,
      currentSession: baseCounts.currentSession,
    };
  }, [categoryCountsKey, effectivePanel.byCategoryKey, effectivePanel.counts]);

  return {
    items: effectivePanel.items,
    sessionDeliverables,
    savedItemKeys,
    savedLocalPaths,
    total: effectivePanel.total,
    page,
    pageSize,
    totalPages: effectivePanel.totalPages,
    counts: exposedCounts,
    scope,
    category,
    pinnedOnly,
    query,
    loading: effectivePanel.loading,
    mutating,
    error: effectivePanel.error,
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
    clearError,
  };
}
