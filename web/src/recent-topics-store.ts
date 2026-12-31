import {
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_SCOPES,
  isRecentTopicScope,
  type RecentTopicCounts,
  type RecentTopicRecord,
  type RecentTopicScope,
} from '@shared/recent-topics.js';
import {
  deleteRecentTopic,
  fetchRecentTopics,
  updateRecentTopic,
} from './api/recent-topics.js';
import { registerAuthScopedCleanup } from './stores/auth-scope.js';

export interface RecentTopicsState {
  items: RecentTopicRecord[];
  counts: RecentTopicCounts;
  scope: RecentTopicScope;
  query: string;
  page: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
  loadingMore: boolean;
  panelOpen: boolean;
  collapsed: boolean;
  showSummary: boolean;
  height: number;
  loading: boolean;
  error: string | null;
  lastSyncedAt: number | null;
  revision: number;
}

export interface RecentTopicsAuthScope {
  userId?: string | null;
  baseUrl?: string | null;
}

export interface RefreshRecentTopicsArgs {
  serverId?: string | null;
  sessionName?: string | null;
  force?: boolean;
}

type Listener = (state: RecentTopicsState) => void;

const STORAGE_KEY_SCOPE = 'imcodes_recent_topics_scope';
const STORAGE_KEY_OPEN = 'imcodes_recent_topics_open';
const STORAGE_KEY_COLLAPSED = 'imcodes_recent_topics_collapsed';
const STORAGE_KEY_SHOW_SUMMARY = 'imcodes_recent_topics_show_summary';
const STORAGE_KEY_HEIGHT = 'imcodes_recent_topics_height';

const DEFAULT_PANEL_HEIGHT = 240;
const MIN_PANEL_HEIGHT = 120;
const MAX_PANEL_HEIGHT = 600;
const RECENT_TOPICS_TTL_MS = 30_000;
const MAX_REFRESH_PAGES = 4;

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // ignore storage quota errors
  }
}

function loadInitialScope(): RecentTopicScope {
  const raw = readStorage(STORAGE_KEY_SCOPE);
  return isRecentTopicScope(raw) ? raw : RECENT_TOPIC_SCOPES.ALL;
}

function loadInitialBool(key: string, fallback: boolean): boolean {
  const raw = readStorage(key);
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

function loadInitialHeight(): number {
  const raw = Number(readStorage(STORAGE_KEY_HEIGHT));
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PANEL_HEIGHT;
  return Math.min(MAX_PANEL_HEIGHT, Math.max(MIN_PANEL_HEIGHT, Math.round(raw)));
}

function emptyState(): RecentTopicsState {
  return {
    items: [],
    counts: { total: 0, pinned: 0, active: 0 },
    scope: loadInitialScope(),
    query: '',
    page: 1,
    total: 0,
    totalPages: 0,
    hasMore: false,
    loadingMore: false,
    panelOpen: loadInitialBool(STORAGE_KEY_OPEN, true),
    collapsed: loadInitialBool(STORAGE_KEY_COLLAPSED, false),
    showSummary: loadInitialBool(STORAGE_KEY_SHOW_SUMMARY, false),
    height: loadInitialHeight(),
    loading: false,
    error: null,
    lastSyncedAt: null,
    revision: 0,
  };
}

let state: RecentTopicsState = emptyState();
let authScopeKey: string | null = null;
let epoch = 0;
let invalidationEpoch = 0;
let activeRequestId = 0;
let activeQueryKey: string | null = null;
let lastQueryKey: string | null = null;
let lastFetchAt = 0;
let inflight: { key: string; requestId: number; promise: Promise<void> } | null = null;
let lastContext: { serverId?: string | null; sessionName?: string | null } = {};
let visiblePanelCount = 0;
let dirty = false;
let paginationStale = false;
const listeners = new Set<Listener>();
let cleanupRegistered = false;

function buildScopeKey(scope: RecentTopicsAuthScope | null | undefined): string | null {
  const userId = typeof scope?.userId === 'string' ? scope.userId.trim() : '';
  if (!userId) return null;
  const base = typeof scope?.baseUrl === 'string' ? scope.baseUrl.trim().replace(/\/+$/, '') : '';
  return `${base}|${userId}`;
}

function normalizeQuery(raw: string): string {
  return raw.trim().slice(0, RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS);
}

function buildQueryKey(
  scope: RecentTopicScope,
  serverId?: string | null,
  sessionName?: string | null,
  query?: string,
): string {
  const q = query ?? '';
  if (scope === RECENT_TOPIC_SCOPES.SERVER) return `${scope}|${serverId ?? ''}|q:${q}`;
  if (scope === RECENT_TOPIC_SCOPES.SESSION) return `${scope}|${serverId ?? ''}|${sessionName ?? ''}|q:${q}`;
  return `${scope}|q:${q}`;
}

function mergeUniqueTopics(
  base: RecentTopicRecord[],
  incoming: RecentTopicRecord[],
): RecentTopicRecord[] {
  const seen = new Set<string>();
  const out: RecentTopicRecord[] = [];
  for (const item of base) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function itemsEqual(a: RecentTopicRecord[], b: RecentTopicRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id
      || x.title !== y.title
      || x.summary !== y.summary
      || x.status !== y.status
      || x.pinned !== y.pinned
      || x.archived !== y.archived
      || x.turnCount !== y.turnCount
      || x.updatedAt !== y.updatedAt
      || x.startEventId !== y.startEventId
      || x.endEventId !== y.endEventId
      || x.serverId !== y.serverId
      || x.serverName !== y.serverName
      || x.sessionName !== y.sessionName
      || (x.subSessionLabel ?? null) !== (y.subSessionLabel ?? null)
      || x.mainSessionName !== y.mainSessionName
      || x.mainSessionLabel !== y.mainSessionLabel
    ) {
      return false;
    }
  }
  return true;
}

function sortTopics(items: RecentTopicRecord[]): RecentTopicRecord[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return b.id.localeCompare(a.id);
  });
}

function emit(): void {
  for (const listener of listeners) {
    listener(state);
  }
}

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(clearRecentTopicsStore);
}

export function getRecentTopicsState(): RecentTopicsState {
  return state;
}

export function subscribeRecentTopicsStore(listener: Listener): () => void {
  ensureCleanupRegistered();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearRecentTopicsStore(): void {
  epoch += 1;
  invalidationEpoch += 1;
  activeRequestId += 1;
  activeQueryKey = null;
  authScopeKey = null;
  lastQueryKey = null;
  lastFetchAt = 0;
  inflight = null;
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  lastContext = {};
  dirty = false;
  paginationStale = false;
  state = emptyState();
  emit();
}

export function registerRecentTopicsPanelVisibility(): () => void {
  visiblePanelCount += 1;
  return () => {
    visiblePanelCount = Math.max(0, visiblePanelCount - 1);
  };
}

export function setRecentTopicsAuthScope(scope: RecentTopicsAuthScope | null | undefined): boolean {
  ensureCleanupRegistered();
  const nextKey = buildScopeKey(scope);
  if (nextKey === authScopeKey) return false;
  clearRecentTopicsStore();
  authScopeKey = nextKey;
  return true;
}

export function setRecentTopicsScope(scope: RecentTopicScope): void {
  if (!isRecentTopicScope(scope) || state.scope === scope) return;
  writeStorage(STORAGE_KEY_SCOPE, scope);
  activeRequestId += 1;
  activeQueryKey = null;
  lastQueryKey = null;
  lastFetchAt = 0;
  inflight = null;
  paginationStale = false;
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  state = {
    ...state,
    scope,
    items: [],
    counts: { total: 0, pinned: 0, active: 0 },
    page: 1,
    total: 0,
    totalPages: 0,
    hasMore: false,
    loading: false,
    loadingMore: false,
    error: null,
  };
  emit();
}

export function setRecentTopicsQuery(rawQuery: string): void {
  const query = normalizeQuery(rawQuery);
  if (state.query === query) return;
  activeRequestId += 1;
  activeQueryKey = null;
  lastQueryKey = null;
  lastFetchAt = 0;
  inflight = null;
  paginationStale = false;
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  state = {
    ...state,
    query,
    items: [],
    page: 1,
    total: 0,
    totalPages: 0,
    hasMore: false,
    loading: false,
    loadingMore: false,
    error: null,
  };
  emit();
  if (visiblePanelCount > 0 && authScopeKey) {
    void refreshRecentTopics({
      serverId: lastContext.serverId,
      sessionName: lastContext.sessionName,
      force: true,
    });
  }
}

export function setRecentTopicsPanelOpen(open: boolean): void {
  if (state.panelOpen === open) return;
  writeStorage(STORAGE_KEY_OPEN, open ? '1' : '0');
  state = { ...state, panelOpen: open };
  emit();
}

export function setRecentTopicsCollapsed(collapsed: boolean): void {
  if (state.collapsed === collapsed) return;
  writeStorage(STORAGE_KEY_COLLAPSED, collapsed ? '1' : '0');
  state = { ...state, collapsed };
  emit();
}

export function setRecentTopicsShowSummary(showSummary: boolean): void {
  if (state.showSummary === showSummary) return;
  writeStorage(STORAGE_KEY_SHOW_SUMMARY, showSummary ? '1' : '0');
  state = { ...state, showSummary };
  emit();
}

export function setRecentTopicsHeight(height: number): void {
  const clamped = Math.min(MAX_PANEL_HEIGHT, Math.max(MIN_PANEL_HEIGHT, Math.round(height)));
  if (state.height === clamped) return;
  writeStorage(STORAGE_KEY_HEIGHT, String(clamped));
  state = { ...state, height: clamped };
  emit();
}

export function toggleRecentTopicsPanel(): void {
  if (!state.panelOpen) {
    writeStorage(STORAGE_KEY_OPEN, '1');
    writeStorage(STORAGE_KEY_COLLAPSED, '0');
    state = { ...state, panelOpen: true, collapsed: false };
    emit();
    return;
  }
  if (state.collapsed) {
    writeStorage(STORAGE_KEY_COLLAPSED, '0');
    state = { ...state, collapsed: false };
    emit();
    return;
  }
  writeStorage(STORAGE_KEY_OPEN, '0');
  state = { ...state, panelOpen: false };
  emit();
}

let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
const INVALIDATE_COALESCE_MS = 40;

function flushCoalescedInvalidation(): void {
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  if (!authScopeKey || visiblePanelCount === 0) return;
  if (inflight) {
    // Let the active request finish; its invalidationEpoch mismatch check will
    // trigger exactly one follow-up refresh without concurrent duplicate fetches.
    return;
  }
  void refreshRecentTopics({
    serverId: lastContext.serverId,
    sessionName: lastContext.sessionName,
    force: true,
  });
}

export function invalidateRecentTopics(): void {
  invalidationEpoch += 1;
  lastFetchAt = 0;
  dirty = true;
  if (!authScopeKey || visiblePanelCount === 0) {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    state = { ...state, revision: state.revision + 1 };
    emit();
    return;
  }
  if (inflight) {
    // In-flight fetch will detect invalidationEpoch drift and run one follow-up fetch.
    return;
  }
  if (coalesceTimer) return;
  coalesceTimer = setTimeout(flushCoalescedInvalidation, INVALIDATE_COALESCE_MS);
}

export function notifyRecentTopicsReconnect(opts?: { isReconnect?: boolean }): void {
  if (opts?.isReconnect === false) return;
  invalidateRecentTopics();
}

export async function refreshRecentTopics(args: RefreshRecentTopicsArgs = {}): Promise<void> {
  if (!authScopeKey) return;
  lastContext = {
    serverId: args.serverId ?? null,
    sessionName: args.sessionName ?? null,
  };
  const scope = state.scope;
  const query = state.query;
  if (scope === RECENT_TOPIC_SCOPES.SERVER && !lastContext.serverId) {
    return;
  }
  if (scope === RECENT_TOPIC_SCOPES.SESSION && (!lastContext.serverId || !lastContext.sessionName)) {
    return;
  }
  const queryKey = buildQueryKey(scope, lastContext.serverId, lastContext.sessionName, query);
  const now = Date.now();
  if (!args.force && !dirty && lastQueryKey === queryKey && now - lastFetchAt < RECENT_TOPICS_TTL_MS) {
    return;
  }
  if (!args.force && !dirty && inflight && inflight.key === queryKey) {
    return inflight.promise;
  }

  const pageSize = RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE;
  const isSameQuery = lastQueryKey === queryKey;
  const pagesToLoad = isSameQuery && state.page > 1
    ? Math.min(state.page, MAX_REFRESH_PAGES)
    : 1;

  const reqEpoch = epoch;
  const reqInvalidationEpoch = invalidationEpoch;
  const reqId = ++activeRequestId;
  activeQueryKey = queryKey;
  if (!state.loading || state.loadingMore || state.error !== null) {
    state = { ...state, loading: true, loadingMore: false, error: null };
    emit();
  }

  const reqServerId = scope === RECENT_TOPIC_SCOPES.ALL ? undefined : lastContext.serverId;
  const reqSessionName = scope === RECENT_TOPIC_SCOPES.SESSION ? lastContext.sessionName : undefined;
  const reqQuery = query || undefined;

  let promise!: Promise<void>;
  promise = (async () => {
    let shouldFollowUp = false;
    try {
      let mergedItems: RecentTopicRecord[] = [];
      let lastRes: Awaited<ReturnType<typeof fetchRecentTopics>> | null = null;
      let fetchedPage = 1;

      for (let p = 1; p <= pagesToLoad; p += 1) {
        const res = await fetchRecentTopics({
          scope,
          serverId: reqServerId,
          sessionName: reqSessionName,
          q: reqQuery,
          page: p,
          pageSize,
        });
        if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
        if (reqInvalidationEpoch !== invalidationEpoch) {
          shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
          state = { ...state, loading: false, loadingMore: false };
          emit();
          return;
        }
        lastRes = res;
        fetchedPage = p;
        const pageItems = Array.isArray(res.items) ? res.items : [];
        mergedItems = p === 1 ? mergeUniqueTopics([], pageItems) : mergeUniqueTopics(mergedItems, pageItems);
        const resTotalPages = typeof res.totalPages === 'number'
          ? res.totalPages
          : (typeof res.total === 'number' && res.total > 0 ? Math.ceil(res.total / pageSize) : 1);
        if (pageItems.length === 0 || p >= resTotalPages) {
          break;
        }
      }

      const nextTotal = typeof lastRes?.total === 'number' ? lastRes.total : mergedItems.length;
      const nextTotalPages = typeof lastRes?.totalPages === 'number'
        ? lastRes.totalPages
        : (nextTotal === 0 ? 0 : Math.ceil(nextTotal / pageSize));
      const nextHasMore = mergedItems.length < nextTotal && fetchedPage < nextTotalPages;
      const sameItems = isSameQuery && itemsEqual(state.items, mergedItems);
      const nextCounts = lastRes?.counts ?? {
        total: nextTotal,
        pinned: mergedItems.filter((it) => it.pinned).length,
        active: mergedItems.filter((it) => it.status === 'active').length,
      };
      lastQueryKey = queryKey;
      lastFetchAt = Date.now();
      dirty = false;
      paginationStale = false;
      state = {
        ...state,
        items: sameItems ? state.items : mergedItems,
        counts: nextCounts,
        page: fetchedPage,
        total: nextTotal,
        totalPages: nextTotalPages,
        hasMore: nextHasMore,
        loading: false,
        loadingMore: false,
        error: null,
        lastSyncedAt: lastFetchAt,
      };
      emit();
    } catch (err) {
      if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
      if (reqInvalidationEpoch !== invalidationEpoch) {
        shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
        state = { ...state, loading: false, loadingMore: false };
        emit();
        return;
      }
      state = {
        ...state,
        loading: false,
        loadingMore: false,
        error: err instanceof Error ? err.message : String(err),
      };
      emit();
    } finally {
      if (inflight?.requestId === reqId) {
        inflight = null;
      }
      if (
        shouldFollowUp
        && reqEpoch === epoch
        && reqId === activeRequestId
        && queryKey === activeQueryKey
        && visiblePanelCount > 0
        && authScopeKey
      ) {
        void refreshRecentTopics({
          serverId: lastContext.serverId,
          sessionName: lastContext.sessionName,
          force: true,
        });
      }
    }
  })();

  inflight = { key: queryKey, requestId: reqId, promise };
  return promise;
}

export async function loadMoreRecentTopics(args: RefreshRecentTopicsArgs = {}): Promise<void> {
  if (!authScopeKey || state.loading || state.loadingMore || paginationStale || !state.hasMore) return;
  const serverId = args.serverId !== undefined ? (args.serverId ?? null) : (lastContext.serverId ?? null);
  const sessionName = args.sessionName !== undefined ? (args.sessionName ?? null) : (lastContext.sessionName ?? null);
  const scope = state.scope;
  const query = state.query;
  if (scope === RECENT_TOPIC_SCOPES.SERVER && !serverId) return;
  if (scope === RECENT_TOPIC_SCOPES.SESSION && (!serverId || !sessionName)) return;

  const queryKey = buildQueryKey(scope, serverId, sessionName, query);
  if (lastQueryKey !== queryKey) return;

  lastContext = { serverId, sessionName };
  const pageSize = RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE;
  const nextPage = state.page + 1;
  const reqEpoch = epoch;
  const reqInvalidationEpoch = invalidationEpoch;
  const reqId = ++activeRequestId;
  activeQueryKey = queryKey;

  state = { ...state, loadingMore: true, error: null };
  emit();

  let promise!: Promise<void>;
  promise = (async () => {
    let shouldFollowUp = false;
    try {
      const res = await fetchRecentTopics({
        scope,
        serverId: scope === RECENT_TOPIC_SCOPES.ALL ? undefined : serverId,
        sessionName: scope === RECENT_TOPIC_SCOPES.SESSION ? sessionName : undefined,
        q: query || undefined,
        page: nextPage,
        pageSize,
      });
      if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
      if (reqInvalidationEpoch !== invalidationEpoch) {
        shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
        state = { ...state, loadingMore: false };
        emit();
        return;
      }
      const incoming = Array.isArray(res.items) ? res.items : [];
      const merged = mergeUniqueTopics(state.items, incoming);
      const nextTotal = typeof res.total === 'number' ? res.total : Math.max(state.total, merged.length);
      const nextTotalPages = typeof res.totalPages === 'number'
        ? res.totalPages
        : (nextTotal === 0 ? 0 : Math.ceil(nextTotal / pageSize));
      const nextHasMore = merged.length < nextTotal && nextPage < nextTotalPages;
      state = {
        ...state,
        items: merged,
        counts: res.counts ?? state.counts,
        page: nextPage,
        total: nextTotal,
        totalPages: nextTotalPages,
        hasMore: nextHasMore,
        loadingMore: false,
        error: null,
        lastSyncedAt: Date.now(),
      };
      emit();
    } catch (err) {
      if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
      if (reqInvalidationEpoch !== invalidationEpoch) {
        shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
        state = { ...state, loadingMore: false };
        emit();
        return;
      }
      state = {
        ...state,
        loadingMore: false,
        error: err instanceof Error ? err.message : String(err),
      };
      emit();
    } finally {
      if (inflight?.requestId === reqId) {
        inflight = null;
      }
      if (
        shouldFollowUp
        && reqEpoch === epoch
        && reqId === activeRequestId
        && queryKey === activeQueryKey
        && visiblePanelCount > 0
        && authScopeKey
      ) {
        void refreshRecentTopics({
          serverId: lastContext.serverId,
          sessionName: lastContext.sessionName,
          force: true,
        });
      }
    }
  })();

  inflight = { key: queryKey, requestId: reqId, promise };
  return promise;
}

export async function togglePinRecentTopic(topic: RecentTopicRecord): Promise<boolean> {
  const reqEpoch = epoch;
  const reqQueryKey = buildQueryKey(state.scope, lastContext.serverId, lastContext.sessionName, state.query);
  try {
    const updated = await updateRecentTopic(topic.id, { pinned: !topic.pinned });
    if (reqEpoch !== epoch) return false;
    const currentQueryKey = buildQueryKey(state.scope, lastContext.serverId, lastContext.sessionName, state.query);
    if (currentQueryKey !== reqQueryKey) return true;
    if (!state.items.some((it) => it.id === updated.id)) return true;
    const nextItems = sortTopics(state.items.map((it) => (it.id === updated.id ? updated : it)));
    state = {
      ...state,
      items: nextItems,
      counts: {
        ...state.counts,
        pinned: nextItems.filter((it) => it.pinned).length,
      },
      error: null,
    };
    emit();
    return true;
  } catch (err) {
    if (reqEpoch !== epoch) return false;
    state = { ...state, error: err instanceof Error ? err.message : String(err) };
    emit();
    return false;
  }
}

export async function removeRecentTopic(id: string): Promise<boolean> {
  const reqEpoch = epoch;
  const reqQueryKey = buildQueryKey(state.scope, lastContext.serverId, lastContext.sessionName, state.query);
  try {
    const deleted = await deleteRecentTopic(id);
    if (reqEpoch !== epoch) return false;
    if (!deleted) return false;

    const currentQueryKey = buildQueryKey(state.scope, lastContext.serverId, lastContext.sessionName, state.query);
    const hadItem = state.items.some((it) => it.id === id);
    if (currentQueryKey !== reqQueryKey) {
      // Query/scope changed while DELETE was in flight. Never decrement counts of the new query.
      // Only refresh if the new query still happens to display the deleted row.
      if (hadItem) {
        invalidationEpoch += 1;
        dirty = true;
        paginationStale = state.hasMore || state.items.length < state.total;
        lastFetchAt = 0;
        if (visiblePanelCount > 0 && authScopeKey) {
          if (coalesceTimer) {
            clearTimeout(coalesceTimer);
            coalesceTimer = null;
          }
          if (!inflight || inflight.key !== currentQueryKey) {
            void refreshRecentTopics({
              serverId: lastContext.serverId,
              sessionName: lastContext.sessionName,
              force: true,
            });
          }
        }
      }
      return true;
    }

    if (!hadItem) {
      // A push/refresh already removed this item from the current query view; avoid double-decrementing.
      return true;
    }

    const hadMoreBeyondLoaded = state.hasMore || state.items.length < state.total;
    const nextItems = state.items.filter((it) => it.id !== id);
    const nextTotal = Math.max(0, state.total - 1);
    const nextTotalPages = nextTotal === 0
      ? 0
      : Math.ceil(nextTotal / RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE);
    const nextHasMore = hadMoreBeyondLoaded
      ? true
      : (nextItems.length < nextTotal && state.page < nextTotalPages);

    if (hadMoreBeyondLoaded) {
      invalidationEpoch += 1;
      dirty = true;
      paginationStale = true;
      lastFetchAt = 0;
    }

    state = {
      ...state,
      items: nextItems,
      total: nextTotal,
      totalPages: nextTotalPages,
      hasMore: nextHasMore,
      counts: {
        total: Math.max(0, state.counts.total - 1),
        pinned: nextItems.filter((it) => it.pinned).length,
        active: nextItems.filter((it) => it.status === 'active').length,
      },
      error: null,
    };
    emit();

    if (hadMoreBeyondLoaded && visiblePanelCount > 0 && authScopeKey) {
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      if (!inflight || inflight.key !== currentQueryKey) {
        void refreshRecentTopics({
          serverId: lastContext.serverId,
          sessionName: lastContext.sessionName,
          force: true,
        });
      }
    }
    return true;
  } catch (err) {
    if (reqEpoch !== epoch) return false;
    state = { ...state, error: err instanceof Error ? err.message : String(err) };
    emit();
    return false;
  }
}
