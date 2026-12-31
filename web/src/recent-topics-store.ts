import {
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
    panelOpen: loadInitialBool(STORAGE_KEY_OPEN, true),
    collapsed: loadInitialBool(STORAGE_KEY_COLLAPSED, true),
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
const listeners = new Set<Listener>();
let cleanupRegistered = false;

function buildScopeKey(scope: RecentTopicsAuthScope | null | undefined): string | null {
  const userId = typeof scope?.userId === 'string' ? scope.userId.trim() : '';
  if (!userId) return null;
  const base = typeof scope?.baseUrl === 'string' ? scope.baseUrl.trim().replace(/\/+$/, '') : '';
  return `${base}|${userId}`;
}

function buildQueryKey(scope: RecentTopicScope, serverId?: string | null, sessionName?: string | null): string {
  if (scope === RECENT_TOPIC_SCOPES.SERVER) return `${scope}|${serverId ?? ''}`;
  if (scope === RECENT_TOPIC_SCOPES.SESSION) return `${scope}|${serverId ?? ''}|${sessionName ?? ''}`;
  return scope;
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
  state = emptyState();
  emit();
}

export function registerRecentTopicsPanelVisibility(): () => void {
  visiblePanelCount += 1;
  return () => {
    visiblePanelCount = Math.max(0, visiblePanelCount - 1);
  };
}

export function setRecentTopicsAuthScope(scope: RecentTopicsAuthScope | null | undefined): void {
  ensureCleanupRegistered();
  const nextKey = buildScopeKey(scope);
  if (nextKey === authScopeKey) return;
  clearRecentTopicsStore();
  authScopeKey = nextKey;
}

export function setRecentTopicsScope(scope: RecentTopicScope): void {
  if (!isRecentTopicScope(scope) || state.scope === scope) return;
  writeStorage(STORAGE_KEY_SCOPE, scope);
  activeRequestId += 1;
  activeQueryKey = null;
  lastQueryKey = null;
  lastFetchAt = 0;
  inflight = null;
  state = {
    ...state,
    scope,
    items: [],
    counts: { total: 0, pinned: 0, active: 0 },
    loading: false,
    error: null,
  };
  emit();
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
  if (scope === RECENT_TOPIC_SCOPES.SERVER && !lastContext.serverId) {
    return;
  }
  if (scope === RECENT_TOPIC_SCOPES.SESSION && (!lastContext.serverId || !lastContext.sessionName)) {
    return;
  }
  const queryKey = buildQueryKey(scope, lastContext.serverId, lastContext.sessionName);
  const now = Date.now();
  if (!args.force && !dirty && lastQueryKey === queryKey && now - lastFetchAt < RECENT_TOPICS_TTL_MS) {
    return;
  }
  if (!args.force && !dirty && inflight && inflight.key === queryKey) {
    return inflight.promise;
  }

  const reqEpoch = epoch;
  const reqInvalidationEpoch = invalidationEpoch;
  const reqId = ++activeRequestId;
  activeQueryKey = queryKey;
  if (!state.loading || state.error !== null) {
    state = { ...state, loading: true, error: null };
    emit();
  }

  let promise!: Promise<void>;
  promise = (async () => {
    let shouldFollowUp = false;
    try {
      const res = await fetchRecentTopics({
        scope,
        serverId: scope === RECENT_TOPIC_SCOPES.ALL ? undefined : lastContext.serverId,
        sessionName: scope === RECENT_TOPIC_SCOPES.SESSION ? lastContext.sessionName : undefined,
      });
      if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
      if (reqInvalidationEpoch !== invalidationEpoch) {
        // An invalidation occurred while this request was in flight (e.g. while the drawer was closed).
        // Never let the stale snapshot clear dirty or refresh the TTL; reopen (or visible refresh) will refetch.
        shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
        state = { ...state, loading: false };
        emit();
        return;
      }
      const nextItems = Array.isArray(res.items) ? res.items : [];
      const sameItems = lastQueryKey === queryKey && itemsEqual(state.items, nextItems);
      const nextCounts = res.counts ?? {
        total: nextItems.length,
        pinned: nextItems.filter((it) => it.pinned).length,
        active: nextItems.filter((it) => it.status === 'active').length,
      };
      lastQueryKey = queryKey;
      lastFetchAt = Date.now();
      dirty = false;
      state = {
        ...state,
        items: sameItems ? state.items : nextItems,
        counts: nextCounts,
        loading: false,
        error: null,
        lastSyncedAt: lastFetchAt,
      };
      emit();
    } catch (err) {
      if (reqEpoch !== epoch || reqId !== activeRequestId || queryKey !== activeQueryKey) return;
      if (reqInvalidationEpoch !== invalidationEpoch) {
        // A push or reconnect arrived while this failing request was in flight;
        // defer to the shared follow-up refresh rather than swallowing the invalidation.
        shouldFollowUp = visiblePanelCount > 0 && Boolean(authScopeKey);
        state = { ...state, loading: false };
        emit();
        return;
      }
      state = {
        ...state,
        loading: false,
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
  try {
    const updated = await updateRecentTopic(topic.id, { pinned: !topic.pinned });
    if (reqEpoch !== epoch) return false;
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
  try {
    const deleted = await deleteRecentTopic(id);
    if (reqEpoch !== epoch) return false;
    if (!deleted) return false;
    const nextItems = state.items.filter((it) => it.id !== id);
    state = {
      ...state,
      items: nextItems,
      counts: {
        total: Math.max(0, state.counts.total - 1),
        pinned: nextItems.filter((it) => it.pinned).length,
        active: nextItems.filter((it) => it.status === 'active').length,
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
