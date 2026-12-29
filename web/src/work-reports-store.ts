import type { WorkReportCounts } from '@shared/work-reports.js';
import { listWorkReports } from './api/work-reports.js';
import { registerAuthScopedCleanup } from './stores/auth-scope.js';

export interface WorkReportsBadgeState {
  unread: number;
  needsDecision: number;
  failedOrAttention: number;
  todayDone: number;
  total: number;
  loading: boolean;
  lastSyncedAt: number | null;
}

export interface WorkReportsAuthScope {
  userId?: string | null;
  baseUrl?: string | null;
}

type Listener = (state: WorkReportsBadgeState) => void;

const MIN_REFRESH_INTERVAL_MS = 10_000;

function emptyState(): WorkReportsBadgeState {
  return {
    unread: 0,
    needsDecision: 0,
    failedOrAttention: 0,
    todayDone: 0,
    total: 0,
    loading: false,
    lastSyncedAt: null,
  };
}

let state: WorkReportsBadgeState = emptyState();
let authScopeKey: string | null = null;
let epoch = 0;
let lastFetchAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<Listener>();
let cleanupRegistered = false;

function buildScopeKey(scope: WorkReportsAuthScope | null | undefined): string | null {
  const userId = typeof scope?.userId === 'string' ? scope.userId.trim() : '';
  if (!userId) return null;
  const base = typeof scope?.baseUrl === 'string' ? scope.baseUrl.trim().replace(/\/+$/, '') : '';
  return `${base}|${userId}`;
}

function emit(): void {
  for (const listener of listeners) {
    listener(state);
  }
}

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(clearWorkReportsStore);
}

export function getWorkReportsBadgeState(): WorkReportsBadgeState {
  return state;
}

export function getWorkReportsStoreEpoch(): number {
  return epoch;
}

export function subscribeWorkReportsStore(listener: Listener): () => void {
  ensureCleanupRegistered();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearWorkReportsStore(): void {
  epoch += 1;
  authScopeKey = null;
  lastFetchAt = 0;
  inflight = null;
  const next = emptyState();
  if (
    state.unread === next.unread
    && state.needsDecision === next.needsDecision
    && state.failedOrAttention === next.failedOrAttention
    && state.todayDone === next.todayDone
    && state.total === next.total
    && state.loading === next.loading
    && state.lastSyncedAt === next.lastSyncedAt
  ) {
    return;
  }
  state = next;
  emit();
}

export function setWorkReportsAuthScope(scope: WorkReportsAuthScope | null | undefined): void {
  ensureCleanupRegistered();
  const nextKey = buildScopeKey(scope);
  if (nextKey === authScopeKey) return;
  clearWorkReportsStore();
  authScopeKey = nextKey;
}

export function applyWorkReportCounts(counts: WorkReportCounts, expectedEpoch?: number): void {
  if (expectedEpoch !== undefined && expectedEpoch !== epoch) return;
  const unread = Math.max(0, counts.unread | 0);
  const needsDecision = Math.max(0, counts.needsDecision | 0);
  const failedOrAttention = Math.max(0, counts.failedOrAttention | 0);
  const todayDone = Math.max(0, counts.todayDone | 0);
  const total = Math.max(0, counts.total | 0);
  const now = Date.now();
  lastFetchAt = now;
  if (
    state.unread === unread
    && state.needsDecision === needsDecision
    && state.failedOrAttention === failedOrAttention
    && state.todayDone === todayDone
    && state.total === total
    && !state.loading
  ) {
    return;
  }
  state = {
    unread,
    needsDecision,
    failedOrAttention,
    todayDone,
    total,
    loading: false,
    lastSyncedAt: now,
  };
  emit();
}

export function refreshWorkReportCounts(options?: { force?: boolean }): Promise<void> {
  ensureCleanupRegistered();
  const force = options?.force === true;
  const now = Date.now();
  if (!force && inflight) return inflight;
  if (!force && lastFetchAt > 0 && now - lastFetchAt < MIN_REFRESH_INTERVAL_MS) {
    return Promise.resolve();
  }
  const reqEpoch = epoch;
  lastFetchAt = now;
  if (!state.loading) {
    state = { ...state, loading: true };
    emit();
  }
  const p = listWorkReports({ page: 1, pageSize: 1 })
    .then((res) => {
      if (epoch !== reqEpoch) return;
      applyWorkReportCounts(res.counts);
    })
    .catch(() => {
      if (epoch !== reqEpoch) return;
      if (state.loading) {
        state = { ...state, loading: false };
        emit();
      }
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

export function notifyWorkReportsChanged(): void {
  void refreshWorkReportCounts({ force: true });
}
