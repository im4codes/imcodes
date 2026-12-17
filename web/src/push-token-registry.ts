import {
  LIVE_ACTIVITY_MAX_FENCED_OP_IDS,
  type LiveActivityTokenKind,
  type PushPlatform,
} from '@shared/push-notifications.js';
import {
  normalizeCredentialServerUrl,
  readStoredValueWithStatus,
  removeStoredValue,
  scopedAccountCredentialKey,
  scopedCredentialKey,
  writeStoredValue,
} from './biometric-auth-storage.js';
import { raceWithTimeout } from './util/async-timeout.js';

export interface RegisteredPushTarget {
  token: string;
  platform: PushPlatform;
  apiKey?: string | null;
  serverUrl: string;
  userId?: string | null;
  generation: number;
  confirmed?: boolean;
  lastConfirmedSeq?: number;
  lastConfirmedGeneration?: number;
  lastConfirmedAt?: number;
  lastConfirmedBootId?: string;
  unregisterToken?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered?: boolean;
  keyRevoked?: boolean;
  cleanupKind?: 'logout_revoke' | 'history';
  registrationGeneration?: number;
  registrationConfirmedSeq?: number;
  registrationBootId?: string;
  supersedeHistory?: boolean;
  updatedAt?: number;
}

export interface PendingHistoryBucketRescan {
  serverUrl: string;
  userId: string | null;
  excludeUserId: string | null;
  capturedBeforeAt: number;
  maxGeneration?: number;
  includePush: boolean;
  includeLiveActivity: boolean;
  updatedAt: number;
}

export interface PendingPushUnregister {
  targetKind?: 'push' | 'live_activity';
  cleanupKind?: 'logout_revoke' | 'history';
  registrationGeneration?: number;
  registrationConfirmedSeq?: number;
  registrationBootId?: string;
  liveActivityTokenKind?: LiveActivityTokenKind;
  bundleId?: string | null;
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  unregisterToken?: string | null;
  apiKey?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered: boolean;
  keyRevoked: boolean;
  updatedAt: number;
}

interface PersistedPushTarget {
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  generation?: number;
  updatedAt: number;
  confirmed?: boolean;
  lastConfirmedSeq?: number;
  lastConfirmedGeneration?: number;
  lastConfirmedAt?: number;
  lastConfirmedBootId?: string;
  unregisterToken?: string | null;
}

export interface RegisteredLiveActivityTarget {
  token: string;
  tokenKind: LiveActivityTokenKind;
  bundleId?: string | null;
  apiKey?: string | null;
  serverUrl: string;
  userId?: string | null;
  generation: number;
  confirmed?: boolean;
  lastConfirmedSeq?: number;
  lastConfirmedGeneration?: number;
  lastConfirmedAt?: number;
  lastConfirmedBootId?: string;
  registerUnsettled?: boolean;
  unsettledRegisterOpIds?: string[];
  cleanupKind?: 'logout_revoke' | 'history';
  registrationGeneration?: number;
  registrationConfirmedSeq?: number;
  registrationBootId?: string;
  supersedeHistory?: boolean;
  updatedAt?: number;
}

const PUSH_TARGET_STORAGE_PREFIX = 'deck_push_target_v1:';
const LIVE_ACTIVITY_TARGET_STORAGE_PREFIX = 'deck_live_activity_target_v1:';
const PUSH_USERS_INDEX_PREFIX = 'deck_push_users_v1:';
const PENDING_PUSH_UNREGISTER_PREFIX = 'deck_push_pending_unregister_v1:';
const PENDING_HISTORY_RESCAN_PREFIX = 'deck_push_history_rescan_v1:';
const PUSH_CONFIRM_SEQ_V1_PREFIX = 'deck_push_confirm_seq_v1:';
const UNKNOWN_USER_BUCKET = '__active__';

const inMemoryTargets = new Map<string, RegisteredPushTarget>();
const inMemoryLiveActivityTargets = new Map<string, RegisteredLiveActivityTarget>();
const inMemoryPendingUnregisters = new Map<string, PendingPushUnregister[]>();
const inMemoryPendingHistoryRescans = new Map<string, PendingHistoryBucketRescan[]>();
const lastPushConfirmCursorByServer = new Map<string, { seq: number; ts: number }>();
const inFlightPushRegisters = new Set<Promise<void>>();
const storageQueues = new Map<string, Promise<unknown>>();
const targetOperationQueues = new Map<string, Promise<unknown>>();
let lastMonotonicRegistryAt = 0;
let currentRegistryBootId = `boot_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

function pushConfirmCursorKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PUSH_CONFIRM_SEQ_V1_PREFIX, normalized);
}

async function readPushConfirmCursor(normalized: string): Promise<{ seq: number; ts: number }> {
  const mem = lastPushConfirmCursorByServer.get(normalized) ?? { seq: 0, ts: 0 };
  const key = pushConfirmCursorKey(normalized);
  if (!key) return mem;
  try {
    const rawRes = await readStoredValueWithStatus(key);
    if (rawRes.status === 'ok' && rawRes.value) {
      const parsed = JSON.parse(rawRes.value) as Partial<{ seq: number; ts: number }> | null;
      const storedSeq = typeof parsed?.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0;
      const storedTs = typeof parsed?.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : 0;
      const merged = {
        seq: Math.max(mem.seq, storedSeq),
        ts: Math.max(mem.ts, storedTs),
      };
      lastPushConfirmCursorByServer.set(normalized, merged);
      return merged;
    }
  } catch {
    // Ignore storage read failure
  }
  return mem;
}

async function allocatePushConfirmCursor(
  normalized: string,
  extraSeqFloor = 0,
  extraTsFloor = 0,
): Promise<{ seq: number; ts: number }> {
  return enqueueStorageOp(`confirm-cursor:${normalized}`, async () => {
    const cur = await readPushConfirmCursor(normalized);
    const nextCursor = {
      seq: Math.max(cur.seq, extraSeqFloor) + 1,
      ts: nextPushRegistryTimestamp(Math.max(cur.ts, extraTsFloor)),
    };
    lastPushConfirmCursorByServer.set(normalized, nextCursor);
    const key = pushConfirmCursorKey(normalized);
    if (key) {
      await writeStoredValue(key, JSON.stringify(nextCursor)).catch(() => {});
    }
    return nextCursor;
  });
}

async function advancePushRegistryEventCursor(
  normalized: string,
  extraTsFloor = 0,
): Promise<{ seq: number; ts: number }> {
  return enqueueStorageOp(`confirm-cursor:${normalized}`, async () => {
    const cur = await readPushConfirmCursor(normalized);
    const nextCursor = {
      seq: cur.seq,
      ts: nextPushRegistryTimestamp(Math.max(cur.ts, extraTsFloor)),
    };
    lastPushConfirmCursorByServer.set(normalized, nextCursor);
    const key = pushConfirmCursorKey(normalized);
    if (key) {
      await writeStoredValue(key, JSON.stringify(nextCursor)).catch(() => {});
    }
    return nextCursor;
  });
}

export function reservePushRegistryCutoffTimestamp(): number {
  lastMonotonicRegistryAt = Math.max(Date.now(), lastMonotonicRegistryAt + 1);
  return lastMonotonicRegistryAt;
}

function nextPushRegistryTimestamp(prevUpdatedAt = 0): number {
  lastMonotonicRegistryAt = Math.max(Date.now(), prevUpdatedAt + 1, lastMonotonicRegistryAt + 1);
  return lastMonotonicRegistryAt;
}

export function runWithPushTargetLock<T>(
  serverUrl: string,
  token: string,
  fn: () => Promise<T>,
): Promise<T> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const lockKey = `${normalized}|${token}`;
  const prev = targetOperationQueues.get(lockKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.finally(() => {
    if (targetOperationQueues.get(lockKey) === cleanup) {
      targetOperationQueues.delete(lockKey);
    }
  });
  targetOperationQueues.set(lockKey, cleanup);
  return next;
}

const PUSH_LOCK_TIMEOUT_SENTINEL = Symbol('push_lock_timeout');

/**
 * Wait boundedly for an existing target operation lock without enqueueing a stale
 * fallback behind an expired wait.
 */
export async function runWithPushTargetLockWithTimeout<T>(
  serverUrl: string,
  token: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<{ acquired: true; result: T } | { acquired: false }> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const lockKey = `${normalized}|${token}`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const prev = targetOperationQueues.get(lockKey);
    if (!prev) {
      return {
        acquired: true,
        result: await runWithPushTargetLock(serverUrl, token, fn),
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { acquired: false };
    }
    const outcome = await raceWithTimeout(
      prev.catch(() => undefined),
      remaining,
      () => PUSH_LOCK_TIMEOUT_SENTINEL,
    );
    if (outcome === PUSH_LOCK_TIMEOUT_SENTINEL && targetOperationQueues.get(lockKey)) {
      return { acquired: false };
    }
  }
}

function enqueueStorageOp<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = storageQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.finally(() => {
    if (storageQueues.get(queueKey) === cleanup) {
      storageQueues.delete(queueKey);
    }
  });
  storageQueues.set(queueKey, cleanup);
  return next;
}

function pushUsersIndexKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PUSH_USERS_INDEX_PREFIX, normalized);
}

function pendingUnregisterKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PENDING_PUSH_UNREGISTER_PREFIX, normalized);
}

function pendingHistoryRescanKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PENDING_HISTORY_RESCAN_PREFIX, normalized);
}

async function readKnownPushUsersStatus(
  serverUrl: string,
): Promise<{ status: 'ok'; users: string[] } | { status: 'unavailable' }> {
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return { status: 'ok', users: [] };
  try {
    const res = await readStoredValueWithStatus(key);
    if (res.status === 'unavailable') return { status: 'unavailable' };
    if (!res.value) return { status: 'ok', users: [] };
    const parsed = JSON.parse(res.value) as unknown;
    return {
      status: 'ok',
      users: Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [],
    };
  } catch {
    return { status: 'ok', users: [] };
  }
}

async function addKnownPushUser(serverUrl: string, userId: string | null): Promise<void> {
  if (!userId) return;
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return;
  await enqueueStorageOp(`known:${key}`, async () => {
    const currentRes = await readKnownPushUsersStatus(serverUrl);
    if (currentRes.status === 'unavailable' || currentRes.users.includes(userId)) return;
    try {
      await writeStoredValue(key, JSON.stringify([...currentRes.users, userId]));
    } catch {
      // Best-effort durable persistence
    }
  });
}

async function removeKnownPushUser(serverUrl: string, userId: string | null): Promise<void> {
  if (!userId) return;
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return;
  await enqueueStorageOp(`known:${key}`, async () => {
    // Keep user in index if either push or live-activity bucket still holds entries.
    const pushBucket = targetBucketKey(serverUrl, userId);
    const laBucket = liveActivityBucketKey(serverUrl, userId);
    const [pushRes, laRes] = await Promise.all([
      pushBucket ? readStoredValueWithStatus(pushBucket).catch(() => ({ status: 'unavailable' as const })) : Promise.resolve({ status: 'ok' as const, value: null }),
      laBucket ? readStoredValueWithStatus(laBucket).catch(() => ({ status: 'unavailable' as const })) : Promise.resolve({ status: 'ok' as const, value: null }),
    ]);
    if (pushRes.status === 'unavailable' || laRes.status === 'unavailable' || pushRes.value || laRes.value) return;
    const currentRes = await readKnownPushUsersStatus(serverUrl);
    if (currentRes.status === 'unavailable' || !currentRes.users.includes(userId)) return;
    const next = currentRes.users.filter((id) => id !== userId);
    try {
      if (next.length === 0) {
        await removeStoredValue(key);
      } else {
        await writeStoredValue(key, JSON.stringify(next));
      }
    } catch {
      // Best-effort durable persistence
    }
  });
}

function normalizePendingUnregisterList(items: PendingPushUnregister[]): PendingPushUnregister[] {
  const deduped = new Map<string, PendingPushUnregister>();
  for (const item of items) {
    if (item.pushUnregistered && item.keyRevoked) continue;
    deduped.set(pendingEntryIdentity(item), item);
  }
  const activeLogoutTargets = new Set<string>();
  for (const item of deduped.values()) {
    if (item.cleanupKind !== 'history') {
      activeLogoutTargets.add(pendingLogicalTargetKey(item));
    }
  }
  return [...deduped.values()].filter((item) => (
    item.cleanupKind !== 'history' || !activeLogoutTargets.has(pendingLogicalTargetKey(item))
  ));
}

async function writePendingPushUnregisters(normalized: string, items: PendingPushUnregister[]): Promise<void> {
  const cleaned = normalizePendingUnregisterList(items);
  if (cleaned.length === 0) {
    inMemoryPendingUnregisters.delete(normalized);
  } else {
    inMemoryPendingUnregisters.set(normalized, cleaned);
  }
  const key = pendingUnregisterKey(normalized);
  if (key) {
    try {
      if (cleaned.length === 0) {
        await removeStoredValue(key);
      } else {
        // Never persist plaintext apiKey inside history retry records.
        const serialized = cleaned.map((item) => (
          item.cleanupKind === 'history' && item.apiKey
            ? { ...item, apiKey: null }
            : item
        ));
        await writeStoredValue(key, JSON.stringify(serialized));
      }
    } catch {
      // Best-effort durable persistence
    }
  }
}

function historyRescanIdentity(item: Pick<PendingHistoryBucketRescan, 'userId' | 'excludeUserId'>): string {
  return `${item.userId ?? ''}|${item.excludeUserId ?? ''}`;
}

export async function getPendingHistoryBucketRescansStatus(
  serverUrl: string,
): Promise<{ status: 'ok'; items: PendingHistoryBucketRescan[] } | { status: 'unavailable' }> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  if (!normalized) return { status: 'ok', items: [] };
  const key = pendingHistoryRescanKey(normalized);
  const fromStorage: PendingHistoryBucketRescan[] = [];
  if (key) {
    try {
      const rawRes = await readStoredValueWithStatus(key);
      if (rawRes.status === 'unavailable') {
        return { status: 'unavailable' };
      }
      if (rawRes.value) {
        const parsed = JSON.parse(rawRes.value) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Partial<PendingHistoryBucketRescan>;
            if (typeof rec.serverUrl !== 'string' || typeof rec.capturedBeforeAt !== 'number') continue;
            fromStorage.push({
              serverUrl: rec.serverUrl,
              userId: typeof rec.userId === 'string' && rec.userId.trim() ? rec.userId.trim() : null,
              excludeUserId: typeof rec.excludeUserId === 'string' && rec.excludeUserId.trim() ? rec.excludeUserId.trim() : null,
              capturedBeforeAt: rec.capturedBeforeAt,
              ...(typeof rec.maxGeneration === 'number' ? { maxGeneration: rec.maxGeneration } : {}),
              includePush: rec.includePush !== false,
              includeLiveActivity: rec.includeLiveActivity !== false,
              updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : rec.capturedBeforeAt,
            });
          }
        }
      }
    } catch {
      // Ignore malformed storage entry
    }
  }
  const merged = new Map<string, PendingHistoryBucketRescan>();
  for (const item of [...fromStorage, ...(inMemoryPendingHistoryRescans.get(normalized) ?? [])]) {
    const id = historyRescanIdentity(item);
    const prev = merged.get(id);
    if (!prev) {
      merged.set(id, item);
    } else {
      merged.set(id, {
        serverUrl: item.serverUrl,
        userId: item.userId,
        excludeUserId: item.excludeUserId,
        capturedBeforeAt: Math.max(prev.capturedBeforeAt, item.capturedBeforeAt),
        ...(typeof prev.maxGeneration === 'number' || typeof item.maxGeneration === 'number'
          ? { maxGeneration: Math.max(prev.maxGeneration ?? 0, item.maxGeneration ?? 0) }
          : {}),
        includePush: prev.includePush || item.includePush,
        includeLiveActivity: prev.includeLiveActivity || item.includeLiveActivity,
        updatedAt: Math.max(prev.updatedAt, item.updatedAt),
      });
    }
  }
  return { status: 'ok', items: [...merged.values()] };
}

async function writePendingHistoryBucketRescans(normalized: string, items: PendingHistoryBucketRescan[]): Promise<void> {
  if (items.length === 0) {
    inMemoryPendingHistoryRescans.delete(normalized);
  } else {
    inMemoryPendingHistoryRescans.set(normalized, items);
  }
  const key = pendingHistoryRescanKey(normalized);
  if (key) {
    try {
      if (items.length === 0) {
        await removeStoredValue(key);
      } else {
        await writeStoredValue(key, JSON.stringify(items));
      }
    } catch {
      // Best-effort durable persistence
    }
  }
}

export async function recordPendingHistoryBucketRescan(input: {
  serverUrl: string;
  userId?: string | null;
  excludeUserId?: string | null;
  capturedBeforeAt?: number;
  maxGeneration?: number;
  includePush?: boolean;
  includeLiveActivity?: boolean;
}): Promise<void> {
  const normalized = normalizeCredentialServerUrl(input.serverUrl) ?? input.serverUrl.replace(/\/+$/, '');
  if (!normalized) return;
  const cleanUserId = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;
  const cleanExclude = typeof input.excludeUserId === 'string' && input.excludeUserId.trim() ? input.excludeUserId.trim() : null;
  const now = nextPushRegistryTimestamp();
  const entry: PendingHistoryBucketRescan = {
    serverUrl: normalized,
    userId: cleanUserId,
    excludeUserId: cleanExclude,
    capturedBeforeAt: input.capturedBeforeAt ?? now,
    ...(typeof input.maxGeneration === 'number' ? { maxGeneration: input.maxGeneration } : {}),
    includePush: input.includePush !== false,
    includeLiveActivity: input.includeLiveActivity !== false,
    updatedAt: now,
  };
  await enqueueStorageOp(`history-rescan:${normalized}`, async () => {
    const existingRes = await getPendingHistoryBucketRescansStatus(normalized);
    const id = historyRescanIdentity(entry);
    const mergeItems = (items: PendingHistoryBucketRescan[]): PendingHistoryBucketRescan[] => {
      const prev = items.find((it) => historyRescanIdentity(it) === id);
      const merged: PendingHistoryBucketRescan = prev
        ? {
            serverUrl: normalized,
            userId: cleanUserId,
            excludeUserId: cleanExclude,
            capturedBeforeAt: Math.max(prev.capturedBeforeAt, entry.capturedBeforeAt),
            ...(typeof prev.maxGeneration === 'number' || typeof entry.maxGeneration === 'number'
              ? { maxGeneration: Math.max(prev.maxGeneration ?? 0, entry.maxGeneration ?? 0) }
              : {}),
            includePush: prev.includePush || entry.includePush,
            includeLiveActivity: prev.includeLiveActivity || entry.includeLiveActivity,
            updatedAt: now,
          }
        : entry;
      return [merged, ...items.filter((it) => historyRescanIdentity(it) !== id)];
    };
    if (existingRes.status === 'unavailable') {
      inMemoryPendingHistoryRescans.set(normalized, mergeItems(inMemoryPendingHistoryRescans.get(normalized) ?? []));
      return;
    }
    await writePendingHistoryBucketRescans(normalized, mergeItems(existingRes.items));
  });
}

export async function clearPendingHistoryBucketRescan(
  serverUrl: string,
  matcher?: { userId?: string | null; excludeUserId?: string | null; capturedBeforeAt?: number },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  if (!normalized) return;
  await enqueueStorageOp(`history-rescan:${normalized}`, async () => {
    const existingRes = await getPendingHistoryBucketRescansStatus(normalized);
    const keepFilter = (item: PendingHistoryBucketRescan): boolean => {
      if (!matcher) return false;
      const userMatch = matcher.userId === undefined || item.userId === (matcher.userId ?? null);
      const excludeMatch = matcher.excludeUserId === undefined || item.excludeUserId === (matcher.excludeUserId ?? null);
      const beforeMatch = matcher.capturedBeforeAt === undefined || item.capturedBeforeAt <= matcher.capturedBeforeAt;
      return !(userMatch && excludeMatch && beforeMatch);
    };
    if (existingRes.status === 'unavailable') {
      const next = (inMemoryPendingHistoryRescans.get(normalized) ?? []).filter(keepFilter);
      if (next.length === 0) inMemoryPendingHistoryRescans.delete(normalized);
      else inMemoryPendingHistoryRescans.set(normalized, next);
      return;
    }
    await writePendingHistoryBucketRescans(normalized, existingRes.items.filter(keepFilter));
  });
}

function pendingLogicalTargetKey(item: Pick<PendingPushUnregister, 'targetKind' | 'userId' | 'token'>): string {
  return `${item.targetKind ?? 'push'}|${item.userId ?? ''}|${item.token}`;
}

function pendingEntryIdentity(item: Pick<PendingPushUnregister, 'targetKind' | 'cleanupKind' | 'userId' | 'token' | 'revokeKeyId'>): string {
  return `${item.targetKind ?? 'push'}|${item.cleanupKind ?? 'logout_revoke'}|${item.userId ?? ''}|${item.token}|${item.revokeKeyId ?? ''}`;
}

export async function recordPendingPushUnregister(input: {
  targetKind?: 'push' | 'live_activity';
  cleanupKind?: 'logout_revoke' | 'history';
  registrationGeneration?: number;
  registrationConfirmedSeq?: number;
  registrationBootId?: string;
  liveActivityTokenKind?: LiveActivityTokenKind;
  bundleId?: string | null;
  serverUrl: string;
  userId?: string | null;
  token: string;
  platform: PushPlatform;
  unregisterToken?: string | null;
  apiKey?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered?: boolean;
  keyRevoked?: boolean;
}): Promise<void> {
  const normalized = normalizeCredentialServerUrl(input.serverUrl) ?? input.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;
  const cleanUnregToken = typeof input.unregisterToken === 'string' && input.unregisterToken.trim() ? input.unregisterToken.trim() : null;
  const cleanApiKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : null;
  const cleanKeyId = typeof input.revokeKeyId === 'string' && input.revokeKeyId.trim() ? input.revokeKeyId.trim() : null;
  if (!normalized) return;
  const resolvedCleanupKind: 'logout_revoke' | 'history' =
    input.cleanupKind === 'history' && !cleanKeyId ? 'history' : 'logout_revoke';
  if (resolvedCleanupKind === 'history') {
    if (!input.token) return;
  } else {
    if (!cleanUnregToken && !cleanApiKey) return;
    if (!input.token && (!cleanKeyId || input.keyRevoked === true)) return;
  }

  const eventCursor = await advancePushRegistryEventCursor(normalized);
  const entry: PendingPushUnregister = {
    ...(input.targetKind ? { targetKind: input.targetKind } : {}),
    cleanupKind: resolvedCleanupKind,
    ...(typeof input.registrationGeneration === 'number' ? { registrationGeneration: input.registrationGeneration } : {}),
    ...(typeof input.registrationConfirmedSeq === 'number' ? { registrationConfirmedSeq: input.registrationConfirmedSeq } : {}),
    registrationBootId: typeof input.registrationBootId === 'string' && input.registrationBootId ? input.registrationBootId : currentRegistryBootId,
    ...(input.liveActivityTokenKind ? { liveActivityTokenKind: input.liveActivityTokenKind } : {}),
    ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
    token: input.token,
    platform: input.platform,
    serverUrl: normalized,
    userId: cleanUserId,
    unregisterToken: cleanUnregToken,
    apiKey: cleanApiKey,
    revokeKeyId: cleanKeyId,
    pushUnregistered: input.pushUnregistered === true || !input.token,
    keyRevoked: typeof input.keyRevoked === 'boolean' ? input.keyRevoked : !cleanKeyId,
    updatedAt: eventCursor.ts,
  };
  if (entry.pushUnregistered && entry.keyRevoked) return;

  await enqueueStorageOp(`pending:${normalized}`, async () => {
    const existingRes = await getPendingPushUnregistersStatus(normalized);
    const entryIdentity = pendingEntryIdentity(entry);
    const entryLogicalKey = pendingLogicalTargetKey(entry);
    const currentItems = existingRes.status === 'unavailable'
      ? (inMemoryPendingUnregisters.get(normalized) ?? [])
      : existingRes.items;
    if (
      entry.cleanupKind === 'history'
      && currentItems.some((item) => (
        !(item.pushUnregistered && item.keyRevoked)
        && item.cleanupKind !== 'history'
        && pendingLogicalTargetKey(item) === entryLogicalKey
      ))
    ) {
      // An active logout_revoke for this (targetKind, userId, token) already exists
      // (even with revokeKeyId === null); never let a history retry overwrite or shadow it.
      return;
    }
    const next = normalizePendingUnregisterList([
      entry,
      ...currentItems.filter((item) => (
        pendingEntryIdentity(item) !== entryIdentity
        && !(entry.cleanupKind !== 'history' && item.cleanupKind === 'history' && pendingLogicalTargetKey(item) === entryLogicalKey)
      )),
    ]);
    if (existingRes.status === 'unavailable') {
      if (next.length === 0) inMemoryPendingUnregisters.delete(normalized);
      else inMemoryPendingUnregisters.set(normalized, next);
      return;
    }
    await writePendingPushUnregisters(normalized, next);
  });
}

async function getPendingPushUnregistersStatus(
  serverUrl: string,
): Promise<{ status: 'ok'; items: PendingPushUnregister[] } | { status: 'unavailable' }> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return { status: 'ok', items: [] };
  const key = pendingUnregisterKey(normalized);
  const fromStorage: PendingPushUnregister[] = [];
  if (key) {
    try {
      const rawRes = await readStoredValueWithStatus(key);
      if (rawRes.status === 'unavailable') {
        return { status: 'unavailable' };
      }
      const raw = rawRes.value;
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Partial<PendingPushUnregister>;
            const hasTokenStr = typeof rec.token === 'string';
            const revokeKeyId = typeof rec.revokeKeyId === 'string' && rec.revokeKeyId.trim() ? rec.revokeKeyId.trim() : null;
            const isHistoryWithoutCred = rec.cleanupKind === 'history' && !revokeKeyId && rec.token && rec.token.length > 0;
            const hasCred = (typeof rec.apiKey === 'string' && rec.apiKey.length > 0)
              || (typeof rec.unregisterToken === 'string' && rec.unregisterToken.length > 0);
            if (!hasTokenStr || (!hasCred && !isHistoryWithoutCred) || typeof rec.serverUrl !== 'string') continue;
            fromStorage.push({
              ...(rec.targetKind === 'live_activity' ? { targetKind: 'live_activity' as const } : {}),
              cleanupKind: rec.cleanupKind === 'history' && !revokeKeyId ? 'history' : 'logout_revoke',
              ...(typeof rec.registrationGeneration === 'number' ? { registrationGeneration: rec.registrationGeneration } : {}),
              ...(typeof rec.registrationConfirmedSeq === 'number' ? { registrationConfirmedSeq: rec.registrationConfirmedSeq } : {}),
              ...(typeof rec.registrationBootId === 'string' && rec.registrationBootId ? { registrationBootId: rec.registrationBootId } : {}),
              ...(rec.liveActivityTokenKind === 'update' || rec.liveActivityTokenKind === 'push_to_start'
                ? { liveActivityTokenKind: rec.liveActivityTokenKind }
                : {}),
              ...(typeof rec.bundleId === 'string' || rec.bundleId === null ? { bundleId: rec.bundleId } : {}),
              token: rec.token!,
              platform: (rec.platform ?? 'android') as PushPlatform,
              serverUrl: rec.serverUrl,
              userId: typeof rec.userId === 'string' ? rec.userId : null,
              unregisterToken: typeof rec.unregisterToken === 'string' ? rec.unregisterToken : null,
              apiKey: typeof rec.apiKey === 'string' ? rec.apiKey : null,
              revokeKeyId,
              pushUnregistered: rec.pushUnregistered === true || !rec.token,
              keyRevoked: typeof rec.keyRevoked === 'boolean' ? rec.keyRevoked : !revokeKeyId,
              updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
            });
          }
        }
      }
    } catch {
      // Ignore malformed storage entry
    }
  }
  const items = normalizePendingUnregisterList([
    ...fromStorage,
    ...(inMemoryPendingUnregisters.get(normalized) ?? []),
  ]);
  return {
    status: 'ok',
    items,
  };
}

export async function getPendingPushUnregisters(serverUrl: string): Promise<PendingPushUnregister[]> {
  const res = await getPendingPushUnregistersStatus(serverUrl);
  if (res.status === 'ok') return res.items;
  const normalized = normalizeCredentialServerUrl(serverUrl);
  return normalized
    ? [...(inMemoryPendingUnregisters.get(normalized) ?? [])].filter((item) => !(item.pushUnregistered && item.keyRevoked))
    : [];
}

export async function markPendingPushUnregistered(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  options?: { maxGeneration?: number; maxConfirmedSeq?: number; recordedBeforeAt?: number; targetKind?: 'push' | 'live_activity' },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  if (options?.targetKind === 'live_activity') {
    await clearRegisteredLiveActivityTarget(normalized, cleanUserId, token, options);
  } else {
    await removeRegisteredTargetBuckets(normalized, cleanUserId, token, options);
  }
  await enqueueStorageOp(`pending:${normalized}`, async () => {
    const existingRes = await getPendingPushUnregistersStatus(normalized);
    const updateList = (items: PendingPushUnregister[]): PendingPushUnregister[] => {
      const remaining: PendingPushUnregister[] = [];
      for (const item of items) {
        const itemKind = item.targetKind ?? 'push';
        const targetKindMatch = options?.targetKind ? itemKind === options.targetKind : itemKind === 'push';
        if (!targetKindMatch) {
          remaining.push(item);
          continue;
        }
        const userMatch = !cleanUserId || item.userId === cleanUserId;
        const tokenMatch = token === undefined || item.token === token;
        if (!userMatch || !tokenMatch) {
          remaining.push(item);
          continue;
        }
        const nextItem: PendingPushUnregister = {
          ...item,
          pushUnregistered: true,
          updatedAt: Date.now(),
        };
        if (!nextItem.keyRevoked) {
          remaining.push(nextItem);
        }
      }
      return remaining;
    };
    if (existingRes.status === 'unavailable') {
      const nextMem = updateList(inMemoryPendingUnregisters.get(normalized) ?? []);
      if (nextMem.length === 0) inMemoryPendingUnregisters.delete(normalized);
      else inMemoryPendingUnregisters.set(normalized, nextMem);
      return;
    }
    await writePendingPushUnregisters(normalized, updateList(existingRes.items));
  });
}

export async function markPendingKeyRevoked(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  keyId?: string | null,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const cleanKeyId = typeof keyId === 'string' && keyId.trim() ? keyId.trim() : null;
  await enqueueStorageOp(`pending:${normalized}`, async () => {
    const existingRes = await getPendingPushUnregistersStatus(normalized);
    const updateList = (items: PendingPushUnregister[]): PendingPushUnregister[] => {
      const remaining: PendingPushUnregister[] = [];
      for (const item of items) {
        const userMatch = !cleanUserId || item.userId === cleanUserId;
        const tokenMatch = token === undefined || item.token === token;
        const keyMatch = !cleanKeyId || item.revokeKeyId === cleanKeyId;
        if (!userMatch || !tokenMatch || !keyMatch) {
          remaining.push(item);
          continue;
        }
        const nextItem: PendingPushUnregister = {
          ...item,
          keyRevoked: true,
          updatedAt: Date.now(),
        };
        if (!nextItem.pushUnregistered) {
          remaining.push(nextItem);
        }
      }
      return remaining;
    };
    if (existingRes.status === 'unavailable') {
      const nextMem = updateList(inMemoryPendingUnregisters.get(normalized) ?? []);
      if (nextMem.length === 0) inMemoryPendingUnregisters.delete(normalized);
      else inMemoryPendingUnregisters.set(normalized, nextMem);
      return;
    }
    await writePendingPushUnregisters(normalized, updateList(existingRes.items));
  });
}

export async function clearPendingPushUnregister(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  targetKind: 'push' | 'live_activity' = 'push',
  options?: { cleanupKind?: 'history' | 'logout_revoke'; maxGeneration?: number; maxConfirmedSeq?: number; recordedBeforeAt?: number },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  await enqueueStorageOp(`pending:${normalized}`, async () => {
    const existingRes = await getPendingPushUnregistersStatus(normalized);
    const filterList = (items: PendingPushUnregister[]): PendingPushUnregister[] =>
      items.filter((item) => {
        const itemKind = item.targetKind ?? 'push';
        if (itemKind !== targetKind) return true;
        if (options?.cleanupKind && (item.cleanupKind ?? 'logout_revoke') !== options.cleanupKind) return true;
        const userMatch = !cleanUserId || item.userId === cleanUserId;
        const tokenMatch = !token || item.token === token;
        if (!(userMatch && tokenMatch)) return true;
        const hasComparableSeq = options?.maxConfirmedSeq !== undefined
          && typeof item.registrationConfirmedSeq === 'number';
        if (hasComparableSeq) {
          if (item.registrationConfirmedSeq! > options!.maxConfirmedSeq!) {
            return true;
          }
        } else if (
          options?.maxGeneration !== undefined
          && typeof item.registrationGeneration === 'number'
          && item.registrationGeneration > options.maxGeneration
        ) {
          return true;
        }
        if (options?.recordedBeforeAt !== undefined && item.updatedAt > options.recordedBeforeAt) {
          return true;
        }
        return false;
      });
    if (existingRes.status === 'unavailable') {
      const nextMem = filterList(inMemoryPendingUnregisters.get(normalized) ?? []);
      if (nextMem.length === 0) inMemoryPendingUnregisters.delete(normalized);
      else inMemoryPendingUnregisters.set(normalized, nextMem);
      return;
    }
    await writePendingPushUnregisters(normalized, filterList(existingRes.items));
  });
}

function targetBucketKey(serverUrl: string, userId?: string | null): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const uid = typeof userId === 'string' && userId.trim() ? userId.trim() : UNKNOWN_USER_BUCKET;
  return scopedAccountCredentialKey(PUSH_TARGET_STORAGE_PREFIX, normalized, uid)
    ?? scopedCredentialKey(PUSH_TARGET_STORAGE_PREFIX, normalized);
}

export function trackInFlightPushRegistration(promise: Promise<void>): Promise<void> {
  inFlightPushRegisters.add(promise);
  const release = () => { inFlightPushRegisters.delete(promise); };
  // Observe both outcomes without creating an unhandled rejected finally()
  // promise; callers still receive the original task and its rejection.
  void promise.then(release, release);
  return promise;
}

export async function waitForInFlightPushRegistrations(timeoutMs = 2_500): Promise<void> {
  if (inFlightPushRegisters.size === 0) return;
  const drain = async () => {
    while (inFlightPushRegisters.size > 0) {
      await Promise.allSettled([...inFlightPushRegisters]);
    }
  };
  await raceWithTimeout(drain(), timeoutMs, () => undefined);
}

interface ResolvedConfirmedProgress {
  seq?: number;
  gen?: number;
  at?: number;
  bootId?: string;
}

function resolveConfirmedProgress(prev: {
  generation?: number;
  updatedAt?: number;
  confirmed?: boolean;
  lastConfirmedSeq?: number;
  lastConfirmedGeneration?: number;
  lastConfirmedAt?: number;
  lastConfirmedBootId?: string;
} | undefined): ResolvedConfirmedProgress {
  if (!prev) return {};
  const explicitSeq = typeof prev.lastConfirmedSeq === 'number' ? prev.lastConfirmedSeq : undefined;
  // Legacy confirmed buckets written before PUSH_CONFIRM_SEQ_V1_PREFIX lack lastConfirmedSeq;
  // bind them to baseline seq 0 so any post-upgrade real confirmation (>= 1) cleanly supersedes
  // while failed attempts / restarts without a newer real confirmation never trigger suppression.
  const baselineSeq = explicitSeq !== undefined ? explicitSeq : (prev.confirmed === true ? 0 : undefined);
  const gen = typeof prev.lastConfirmedGeneration === 'number'
    ? prev.lastConfirmedGeneration
    : (prev.confirmed === true && typeof prev.generation === 'number' ? prev.generation : undefined);
  const at = typeof prev.lastConfirmedAt === 'number'
    ? prev.lastConfirmedAt
    : (prev.confirmed === true && typeof prev.updatedAt === 'number' ? prev.updatedAt : undefined);
  const bootId = typeof prev.lastConfirmedBootId === 'string' && prev.lastConfirmedBootId
    ? prev.lastConfirmedBootId
    : undefined;
  return {
    ...(baselineSeq !== undefined ? { seq: baselineSeq } : {}),
    ...(gen !== undefined ? { gen } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
  };
}

function isTargetClearBlockedByGuard(
  rec: {
    confirmed?: boolean;
    generation?: number;
    updatedAt?: number;
    lastConfirmedSeq?: number;
    lastConfirmedGeneration?: number;
    lastConfirmedAt?: number;
  },
  guard?: {
    maxGeneration?: number;
    maxConfirmedSeq?: number;
    recordedBeforeAt?: number;
    requireUnconfirmed?: boolean;
  },
): boolean {
  if (!guard) return false;
  if (guard.requireUnconfirmed && rec.confirmed === true) return true;
  const recSeq = resolveConfirmedProgress(rec).seq;
  if (guard.maxConfirmedSeq !== undefined && recSeq !== undefined) {
    if (recSeq > guard.maxConfirmedSeq) return true;
  } else if (
    guard.maxGeneration !== undefined
    && typeof rec.generation === 'number'
    && rec.generation > guard.maxGeneration
  ) {
    return true;
  }
  if (guard.recordedBeforeAt !== undefined && typeof rec.updatedAt === 'number' && rec.updatedAt > guard.recordedBeforeAt) {
    return true;
  }
  return false;
}

function pickNewerConfirmedProgress(
  a: ResolvedConfirmedProgress,
  b: ResolvedConfirmedProgress,
): ResolvedConfirmedProgress {
  if (a.seq !== undefined || b.seq !== undefined) {
    if ((a.seq ?? -1) !== (b.seq ?? -1)) {
      return (a.seq ?? -1) > (b.seq ?? -1) ? a : b;
    }
  }
  if (a.at !== undefined || b.at !== undefined) {
    if ((a.at ?? -1) !== (b.at ?? -1)) {
      return (a.at ?? -1) > (b.at ?? -1) ? a : b;
    }
  }
  return (a.gen ?? -1) >= (b.gen ?? -1) ? a : b;
}

function isHistorySupersededByConfirmedBucket(
  bucketConf: ResolvedConfirmedProgress,
  pending: { registrationConfirmedSeq?: number; registrationGeneration?: number; registrationBootId?: string; updatedAt?: number },
): boolean {
  if (bucketConf.seq !== undefined && pending.registrationConfirmedSeq !== undefined) {
    return bucketConf.seq > pending.registrationConfirmedSeq;
  }
  // In-process generation is only comparable when both confirmation and history item belong to the same runtime boot.
  if (
    bucketConf.bootId !== undefined
    && pending.registrationBootId !== undefined
    && bucketConf.bootId === pending.registrationBootId
    && bucketConf.gen !== undefined
    && pending.registrationGeneration !== undefined
    && bucketConf.gen > pending.registrationGeneration
  ) {
    return true;
  }
  return bucketConf.at !== undefined
    && pending.updatedAt !== undefined
    && bucketConf.at > pending.updatedAt;
}

export async function recordRegisteredPushTarget(target: RegisteredPushTarget): Promise<void> {
  const normalized = normalizeCredentialServerUrl(target.serverUrl) ?? target.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof target.userId === 'string' && target.userId.trim() ? target.userId.trim() : null;
  const bucketKey = targetBucketKey(normalized, cleanUserId);
  const isNowConfirmed = target.confirmed !== false;
  let confirmed = isNowConfirmed;
  let prevUpdatedAt = 0;
  let prevConf: ResolvedConfirmedProgress = {};
  let preservedUnregisterToken = typeof target.unregisterToken === 'string' && target.unregisterToken.trim()
    ? target.unregisterToken.trim()
    : null;
  if (bucketKey) {
    const existingMem = inMemoryTargets.get(bucketKey);
    if (existingMem && existingMem.token === target.token) {
      prevUpdatedAt = Math.max(prevUpdatedAt, existingMem.updatedAt ?? 0);
      prevConf = resolveConfirmedProgress({
        ...existingMem,
        confirmed: existingMem.confirmed !== false,
      });
      if (!isNowConfirmed && existingMem.confirmed !== false) {
        confirmed = true;
      }
      if (!preservedUnregisterToken && existingMem.unregisterToken) {
        preservedUnregisterToken = existingMem.unregisterToken;
      }
    } else if (!existingMem) {
      try {
        const rawRes = await readStoredValueWithStatus(bucketKey);
        if (rawRes.status === 'ok' && rawRes.value) {
          const parsed = JSON.parse(rawRes.value) as Partial<PersistedPushTarget> | null;
          if (parsed?.token === target.token) {
            prevUpdatedAt = Math.max(prevUpdatedAt, typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0);
            prevConf = resolveConfirmedProgress({
              ...parsed,
              confirmed: parsed.confirmed !== false,
            });
            if (!isNowConfirmed && parsed.confirmed !== false) {
              confirmed = true;
            }
            if (!preservedUnregisterToken && typeof parsed.unregisterToken === 'string' && parsed.unregisterToken) {
              preservedUnregisterToken = parsed.unregisterToken;
            }
          }
        }
      } catch {
        // Ignore storage read failure
      }
    }
  }
  const confirmCursor = isNowConfirmed
    ? await allocatePushConfirmCursor(normalized, prevConf.seq ?? 0, prevUpdatedAt)
    : null;
  const monotonicUpdatedAt = confirmCursor?.ts ?? nextPushRegistryTimestamp(prevUpdatedAt);
  const lastConfirmedSeq = isNowConfirmed ? confirmCursor!.seq : prevConf.seq;
  const lastConfirmedGeneration = isNowConfirmed ? target.generation : prevConf.gen;
  const lastConfirmedAt = isNowConfirmed ? confirmCursor!.ts : prevConf.at;
  const lastConfirmedBootId = isNowConfirmed ? currentRegistryBootId : prevConf.bootId;
  const entry: RegisteredPushTarget = {
    ...target,
    serverUrl: normalized,
    userId: cleanUserId,
    confirmed,
    ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
    ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
    ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
    ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
    unregisterToken: preservedUnregisterToken,
    updatedAt: monotonicUpdatedAt,
  };
  if (bucketKey) {
    inMemoryTargets.set(bucketKey, entry);
    const persisted: PersistedPushTarget = {
      token: entry.token,
      platform: entry.platform,
      serverUrl: normalized,
      userId: cleanUserId,
      generation: entry.generation,
      updatedAt: monotonicUpdatedAt,
      confirmed,
      ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
      ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
      ...(preservedUnregisterToken ? { unregisterToken: preservedUnregisterToken } : {}),
    };
    try {
      await writeStoredValue(bucketKey, JSON.stringify(persisted));
    } catch {
      // Best-effort durable persistence
    }
    await addKnownPushUser(normalized, cleanUserId);
  }
  if (entry.pushUnregistered !== true && target.confirmed === true && target.supersedeHistory !== false) {
    // Active confirmed re-registration supersedes any earlier retryable history cleanup for the exact same (server, user, token).
    await clearPendingPushUnregister(normalized, cleanUserId, entry.token, 'push', {
      cleanupKind: 'history',
    }).catch(() => {});
  }
}

export async function getRegisteredPushTargetsWithStatus(
  serverUrl?: string | null,
  userId?: string | null,
  options?: { includePending?: boolean },
): Promise<{ targets: RegisteredPushTarget[]; storageUnavailable: boolean }> {
  const normalized = serverUrl ? normalizeCredentialServerUrl(serverUrl) : null;
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const results = new Map<string, RegisteredPushTarget>();
  let storageUnavailable = false;

  for (const [key, item] of inMemoryTargets.entries()) {
    if (normalized && item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    results.set(`${item.serverUrl}|${item.userId ?? ''}|${item.token}|`, item);
    void key;
  }

  if (normalized) {
    const candidateKeys = new Set<string>();
    if (cleanUserId) {
      const k = targetBucketKey(normalized, cleanUserId);
      if (k) candidateKeys.add(k);
    } else {
      // Logged-out / cold-restart path: include every persisted user bucket on this server
      // so a previous account's uncleaned token is never skipped when another account signs in.
      const knownUsersRes = await readKnownPushUsersStatus(normalized);
      if (knownUsersRes.status === 'unavailable') {
        storageUnavailable = true;
      } else {
        for (const uid of knownUsersRes.users) {
          const k = targetBucketKey(normalized, uid);
          if (k) candidateKeys.add(k);
        }
      }
    }
    const fallbackKey = targetBucketKey(normalized, UNKNOWN_USER_BUCKET);
    if (fallbackKey) candidateKeys.add(fallbackKey);

    for (const storageKey of candidateKeys) {
      try {
        const rawRes = await readStoredValueWithStatus(storageKey);
        if (rawRes.status === 'unavailable') {
          storageUnavailable = true;
          continue;
        }
        const raw = rawRes.value;
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Partial<PersistedPushTarget> | null;
        if (!parsed || typeof parsed.token !== 'string' || !parsed.token || typeof parsed.serverUrl !== 'string') {
          continue;
        }
        const parsedUserId = typeof parsed.userId === 'string' && parsed.userId.trim() ? parsed.userId.trim() : null;
        if (cleanUserId && parsedUserId && parsedUserId !== cleanUserId) {
          continue;
        }
        const entry: RegisteredPushTarget = {
          token: parsed.token,
          platform: (parsed.platform ?? 'android') as PushPlatform,
          serverUrl: parsed.serverUrl,
          userId: parsedUserId ?? cleanUserId,
          generation: typeof parsed.generation === 'number' ? parsed.generation : 0,
          confirmed: parsed.confirmed !== false,
          ...(typeof parsed.lastConfirmedSeq === 'number' ? { lastConfirmedSeq: parsed.lastConfirmedSeq } : {}),
          ...(typeof parsed.lastConfirmedGeneration === 'number' ? { lastConfirmedGeneration: parsed.lastConfirmedGeneration } : {}),
          ...(typeof parsed.lastConfirmedAt === 'number' ? { lastConfirmedAt: parsed.lastConfirmedAt } : {}),
          ...(typeof parsed.lastConfirmedBootId === 'string' && parsed.lastConfirmedBootId ? { lastConfirmedBootId: parsed.lastConfirmedBootId } : {}),
          unregisterToken: typeof parsed.unregisterToken === 'string' ? parsed.unregisterToken : null,
          ...(typeof parsed.updatedAt === 'number' ? { updatedAt: parsed.updatedAt } : {}),
        };
        const dedup = `${entry.serverUrl}|${entry.userId ?? ''}|${entry.token}|`;
        if (!results.has(dedup)) {
          results.set(dedup, entry);
        }
      } catch {
        // Ignore malformed storage entry
      }
    }

    if (options?.includePending !== false) {
      const pendingRes = await getPendingPushUnregistersStatus(normalized);
      if (pendingRes.status === 'unavailable') storageUnavailable = true;
      const pendingList = pendingRes.status === 'ok'
        ? pendingRes.items
        : (inMemoryPendingUnregisters.get(normalized) ?? []);
      for (const pending of pendingList) {
        if (pending.targetKind === 'live_activity') continue;
        if (cleanUserId && pending.userId && pending.userId !== cleanUserId) continue;
        const bucketDedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}|`;
        const bucketEntry = results.get(bucketDedup);
        const bucketConf = resolveConfirmedProgress(bucketEntry);
        if (
          pending.cleanupKind === 'history'
          && bucketEntry
          && bucketEntry.cleanupKind !== 'history'
          && bucketEntry.pushUnregistered !== true
          && bucketEntry.confirmed === true
          && isHistorySupersededByConfirmedBucket(bucketConf, pending)
        ) {
          // A newer confirmed registration on this same (server, user, token) superseded the stale history retry.
          continue;
        }
        // Preserve in-memory credentials/unregisterToken when a matching bucket record also exists.
        if (bucketEntry) results.delete(bucketDedup);
        const pendingDedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}|${pending.revokeKeyId ?? ''}`;
        results.set(pendingDedup, {
          token: pending.token,
          platform: pending.platform,
          apiKey: pending.apiKey ?? bucketEntry?.apiKey ?? null,
          serverUrl: pending.serverUrl,
          userId: pending.userId,
          generation: 0,
          confirmed: true,
          unregisterToken: pending.unregisterToken ?? bucketEntry?.unregisterToken ?? null,
          revokeKeyId: pending.revokeKeyId ?? null,
          pushUnregistered: pending.pushUnregistered,
          keyRevoked: pending.keyRevoked,
          ...(pending.cleanupKind ? { cleanupKind: pending.cleanupKind } : {}),
          ...(typeof pending.registrationGeneration === 'number' ? { registrationGeneration: pending.registrationGeneration } : {}),
          ...(typeof pending.registrationConfirmedSeq === 'number' ? { registrationConfirmedSeq: pending.registrationConfirmedSeq } : {}),
          ...(typeof pending.registrationBootId === 'string' && pending.registrationBootId ? { registrationBootId: pending.registrationBootId } : {}),
          updatedAt: pending.updatedAt,
        });
      }
    }
  }

  return { targets: [...results.values()], storageUnavailable };
}

export async function getRegisteredPushTargets(
  serverUrl?: string | null,
  userId?: string | null,
  options?: { includePending?: boolean },
): Promise<RegisteredPushTarget[]> {
  return (await getRegisteredPushTargetsWithStatus(serverUrl, userId, options)).targets;
}

async function removeRegisteredTargetBuckets(
  normalized: string,
  cleanUserId: string | null,
  token?: string,
  guard?: { maxGeneration?: number; maxConfirmedSeq?: number; recordedBeforeAt?: number; requireUnconfirmed?: boolean },
): Promise<void> {
  for (const [key, item] of [...inMemoryTargets.entries()]) {
    if (item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    if (token && item.token !== token) continue;
    if (isTargetClearBlockedByGuard(item, guard)) continue;
    inMemoryTargets.delete(key);
  }

  const keysToClear = new Set<string>();
  let sawUnavailable = false;
  const specific = targetBucketKey(normalized, cleanUserId);
  if (specific) {
    if (
      guard?.recordedBeforeAt !== undefined
      || guard?.maxGeneration !== undefined
      || guard?.maxConfirmedSeq !== undefined
      || guard?.requireUnconfirmed
      || token
    ) {
      try {
        const rawRes = await readStoredValueWithStatus(specific);
        if (rawRes.status === 'unavailable') {
          sawUnavailable = true;
        } else if (rawRes.value) {
          const parsed = JSON.parse(rawRes.value) as Partial<PersistedPushTarget> | null;
          const tokenMatches = !token || parsed?.token === token;
          if (tokenMatches && parsed && !isTargetClearBlockedByGuard(parsed, guard)) keysToClear.add(specific);
        }
      } catch {
        // Ignore parse error; do not remove unreadable storage blindly
      }
    } else {
      keysToClear.add(specific);
    }
  }
  const unknownBucket = targetBucketKey(normalized, UNKNOWN_USER_BUCKET);
  if (unknownBucket) {
    try {
      const rawRes = await readStoredValueWithStatus(unknownBucket);
      if (rawRes.status === 'unavailable') {
        sawUnavailable = true;
      } else if (rawRes.value) {
        const parsed = JSON.parse(rawRes.value) as Partial<PersistedPushTarget> | null;
        const matchesUser = !cleanUserId || !parsed?.userId || parsed.userId === cleanUserId;
        if (matchesUser && (!token || parsed?.token === token) && parsed && !isTargetClearBlockedByGuard(parsed, guard)) {
          keysToClear.add(unknownBucket);
        }
      }
    } catch {
      // Ignore parse error
    }
  }
  for (const key of keysToClear) {
    try {
      await removeStoredValue(key);
    } catch {
      // Ignore storage cleanup error
    }
  }
  if (cleanUserId && !sawUnavailable) {
    await removeKnownPushUser(normalized, cleanUserId);
  }
}

export async function clearRegisteredPushTarget(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  guard?: {
    maxGeneration?: number;
    maxConfirmedSeq?: number;
    recordedBeforeAt?: number;
    clearPending?: boolean;
    requireUnconfirmed?: boolean;
  },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  await removeRegisteredTargetBuckets(normalized, cleanUserId, token, guard);
  if (guard?.clearPending !== false) {
    await clearPendingPushUnregister(normalized, cleanUserId, token, 'push', guard);
  }
}

function liveActivityBucketKey(serverUrl: string, userId?: string | null): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const bucketUser = typeof userId === 'string' && userId.trim() ? userId.trim() : UNKNOWN_USER_BUCKET;
  return scopedAccountCredentialKey(LIVE_ACTIVITY_TARGET_STORAGE_PREFIX, normalized, bucketUser);
}

function mergeUnsettledOpIds(
  base: readonly string[] | undefined,
  extra?: readonly string[],
  addOpId?: string,
  removeOpIds?: readonly string[],
): string[] {
  const removeSet = removeOpIds && removeOpIds.length > 0 ? new Set(removeOpIds) : null;
  const result: string[] = [];
  const seen = new Set<string>();
  const append = (id: unknown) => {
    if (typeof id !== 'string' || !id || seen.has(id) || removeSet?.has(id)) return;
    seen.add(id);
    result.push(id);
  };
  for (const id of base ?? []) append(id);
  for (const id of extra ?? []) append(id);
  if (addOpId) append(addOpId);
  return result;
}

async function mutateLiveActivityTarget(
  target: RegisteredLiveActivityTarget,
  mutation?: { addOpId?: string; removeOpId?: string; includeTargetOpIds?: boolean },
): Promise<{ started: boolean; atCapacity: boolean; remainingUnsettled: number }> {
  const normalized = normalizeCredentialServerUrl(target.serverUrl) ?? target.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof target.userId === 'string' && target.userId.trim() ? target.userId.trim() : null;
  const memKey = `${normalized}|${cleanUserId ?? ''}|${target.token}`;
  await addKnownPushUser(normalized, cleanUserId);
  const storageKey = liveActivityBucketKey(normalized, cleanUserId);
  const queueKey = storageKey ? `la:${storageKey}` : `la:mem:${memKey}`;

  let resultState = { started: true, atCapacity: false, remainingUnsettled: 0 };
  await enqueueStorageOp(queueKey, async () => {
    const prevMem = inMemoryLiveActivityTargets.get(memKey);
    let prevStored: Partial<RegisteredLiveActivityTarget> | undefined;
    let otherStored: RegisteredLiveActivityTarget[] = [];

    let storageUnavailableOnRead = false;
    if (storageKey) {
      try {
        const existingRes = await readStoredValueWithStatus(storageKey);
        if (existingRes.status === 'unavailable') {
          storageUnavailableOnRead = true;
        } else if (existingRes.value) {
          const parsed = JSON.parse(existingRes.value) as unknown;
          if (Array.isArray(parsed)) {
            otherStored = parsed.filter((item): item is RegisteredLiveActivityTarget => {
              if (!item || typeof item !== 'object') return false;
              const rec = item as Partial<RegisteredLiveActivityTarget>;
              if (rec.token === target.token) {
                prevStored = rec;
                return false;
              }
              return true;
            });
          }
        }
      } catch {
        // Best-effort storage read; preserve prevMem in merged union below
      }
    }

    const baseOpIds = mergeUnsettledOpIds(
      prevStored?.unsettledRegisterOpIds,
      mergeUnsettledOpIds(
        prevMem?.unsettledRegisterOpIds,
        mutation?.includeTargetOpIds ? target.unsettledRegisterOpIds : undefined,
      ),
    );

    if (
      mutation?.addOpId
      && !baseOpIds.includes(mutation.addOpId)
      && baseOpIds.length >= LIVE_ACTIVITY_MAX_FENCED_OP_IDS
    ) {
      // At capacity: keep all existing unsettled opIds intact (never silently drop older ones)
      // and pause registering a new untracked operation.
      const resolvedConfirmed = prevStored?.confirmed ?? prevMem?.confirmed ?? target.confirmed;
      const resolvedApiKey = target.apiKey !== undefined ? target.apiKey : prevMem?.apiKey;
      inMemoryLiveActivityTargets.set(memKey, {
        ...(prevMem ?? target),
        serverUrl: normalized,
        userId: cleanUserId,
        ...(resolvedApiKey !== undefined ? { apiKey: resolvedApiKey } : {}),
        ...(resolvedConfirmed !== undefined ? { confirmed: resolvedConfirmed } : {}),
        registerUnsettled: true,
        unsettledRegisterOpIds: baseOpIds,
      });
      resultState = { started: false, atCapacity: true, remainingUnsettled: baseOpIds.length };
      return;
    }

    const removeList = mutation?.removeOpId ? [mutation.removeOpId] : undefined;
    const mergedOpIds = mergeUnsettledOpIds(baseOpIds, undefined, mutation?.addOpId, removeList);
    const prevConfirmed = prevStored?.confirmed === true || prevMem?.confirmed === true;
    const isNowConfirmed = !mutation?.addOpId && target.confirmed === true;
    const resolvedConfirmed = isNowConfirmed
      ? true
      : (prevConfirmed ? true : (target.confirmed ?? prevStored?.confirmed ?? prevMem?.confirmed));
    const prevConf = pickNewerConfirmedProgress(
      resolveConfirmedProgress(prevMem),
      resolveConfirmedProgress(prevStored),
    );
    const legacyUnsettled = (prevStored?.registerUnsettled === true || prevMem?.registerUnsettled === true)
      && baseOpIds.length === 0
      && !mutation?.removeOpId;
    const resolvedUnsettled = mergedOpIds.length > 0
      || (mutation?.addOpId ? true : (target.registerUnsettled === true || legacyUnsettled));
    const resolvedApiKey = target.apiKey !== undefined ? target.apiKey : prevMem?.apiKey;

    const prevMaxTs = Math.max(prevMem?.updatedAt ?? 0, prevStored?.updatedAt ?? 0);
    const confirmCursor = isNowConfirmed
      ? await allocatePushConfirmCursor(normalized, prevConf.seq ?? 0, prevMaxTs)
      : null;
    const monotonicUpdatedAt = confirmCursor?.ts ?? nextPushRegistryTimestamp(prevMaxTs);
    const lastConfirmedSeq = isNowConfirmed ? confirmCursor!.seq : prevConf.seq;
    const lastConfirmedGeneration = isNowConfirmed ? target.generation : prevConf.gen;
    const lastConfirmedAt = isNowConfirmed ? confirmCursor!.ts : prevConf.at;
    const lastConfirmedBootId = isNowConfirmed ? currentRegistryBootId : prevConf.bootId;
    const mergedMem: RegisteredLiveActivityTarget = {
      ...target,
      serverUrl: normalized,
      userId: cleanUserId,
      updatedAt: monotonicUpdatedAt,
      ...(resolvedApiKey !== undefined ? { apiKey: resolvedApiKey } : {}),
      ...(resolvedConfirmed !== undefined ? { confirmed: resolvedConfirmed } : {}),
      ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
      ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
      ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
      ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
      ...(resolvedUnsettled ? { registerUnsettled: true } : { registerUnsettled: false }),
      ...(mergedOpIds.length > 0 ? { unsettledRegisterOpIds: mergedOpIds } : { unsettledRegisterOpIds: undefined }),
    };
    inMemoryLiveActivityTargets.set(memKey, mergedMem);

    if (storageKey && !storageUnavailableOnRead) {
      try {
        otherStored.push({
          token: target.token,
          tokenKind: target.tokenKind,
          bundleId: target.bundleId ?? null,
          serverUrl: normalized,
          userId: cleanUserId,
          generation: target.generation,
          updatedAt: monotonicUpdatedAt,
          ...(resolvedConfirmed !== undefined ? { confirmed: resolvedConfirmed } : {}),
          ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
          ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
          ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
          ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
          ...(resolvedUnsettled ? { registerUnsettled: true } : {}),
          ...(mergedOpIds.length > 0 ? { unsettledRegisterOpIds: mergedOpIds } : {}),
        });
        await writeStoredValue(storageKey, JSON.stringify(otherStored));
      } catch {
        // Best-effort durable persistence
      }
    }

    resultState = { started: true, atCapacity: false, remainingUnsettled: mergedOpIds.length };
  });
  if (resultState.started && !mutation?.addOpId && target.confirmed === true && target.supersedeHistory !== false) {
    await clearPendingPushUnregister(normalized, cleanUserId, target.token, 'live_activity', {
      cleanupKind: 'history',
    }).catch(() => {});
  }
  return resultState;
}

export async function recordRegisteredLiveActivityTarget(target: RegisteredLiveActivityTarget): Promise<void> {
  await mutateLiveActivityTarget(target, { includeTargetOpIds: true });
}

export async function markLiveActivityRegisterAttemptStarted(
  target: RegisteredLiveActivityTarget,
  opId: string,
): Promise<{ started: boolean; atCapacity: boolean; remainingUnsettled: number }> {
  return mutateLiveActivityTarget(target, { addOpId: opId });
}

export async function markLiveActivityRegisterAttemptSettled(options: {
  serverUrl: string;
  userId?: string | null;
  token: string;
  opId: string;
  confirmed?: boolean;
  supersedeHistory?: boolean;
}): Promise<{ remainingUnsettled: number }> {
  const normalized = normalizeCredentialServerUrl(options.serverUrl) ?? options.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof options.userId === 'string' && options.userId.trim() ? options.userId.trim() : null;
  const memKey = `${normalized}|${cleanUserId ?? ''}|${options.token}`;
  const storageKey = liveActivityBucketKey(normalized, cleanUserId);
  const queueKey = storageKey ? `la:${storageKey}` : `la:mem:${memKey}`;

  let remainingUnsettled = 0;
  await enqueueStorageOp(queueKey, async () => {
    const prevMem = inMemoryLiveActivityTargets.get(memKey);
    let prevStored: Partial<RegisteredLiveActivityTarget> | undefined;
    let otherStored: RegisteredLiveActivityTarget[] = [];

    let storageUnavailable = false;
    if (storageKey) {
      try {
        const existingRes = await readStoredValueWithStatus(storageKey);
        if (existingRes.status === 'unavailable') {
          storageUnavailable = true;
        } else if (existingRes.value) {
          const parsed = JSON.parse(existingRes.value) as unknown;
          if (Array.isArray(parsed)) {
            otherStored = parsed.filter((item): item is RegisteredLiveActivityTarget => {
              if (!item || typeof item !== 'object') return false;
              const rec = item as Partial<RegisteredLiveActivityTarget>;
              if (rec.token === options.token) {
                prevStored = rec;
                return false;
              }
              return true;
            });
          }
        }
      } catch {
        // Best-effort storage read
      }
    }

    if (!prevMem && !prevStored) {
      remainingUnsettled = 0;
      return;
    }

    const baseOpIds = mergeUnsettledOpIds(
      prevStored?.unsettledRegisterOpIds,
      prevMem?.unsettledRegisterOpIds,
    );
    const nextOpIds = mergeUnsettledOpIds(baseOpIds, undefined, undefined, [options.opId]);
    remainingUnsettled = nextOpIds.length;
    const prevConfirmed = prevStored?.confirmed === true || prevMem?.confirmed === true;
    const nextConfirmed = options.confirmed === true
      ? true
      : (prevConfirmed ? true : (prevStored?.confirmed ?? prevMem?.confirmed ?? options.confirmed));
    const prevConf = pickNewerConfirmedProgress(
      resolveConfirmedProgress(prevMem),
      resolveConfirmedProgress(prevStored),
    );
    const nextUnsettled = nextOpIds.length > 0;
    const baseRec = prevMem ?? (prevStored as RegisteredLiveActivityTarget);

    const prevMaxTs = Math.max(prevMem?.updatedAt ?? 0, prevStored?.updatedAt ?? 0);
    const confirmCursor = options.confirmed === true
      ? await allocatePushConfirmCursor(normalized, prevConf.seq ?? 0, prevMaxTs)
      : null;
    const monotonicUpdatedAt = confirmCursor?.ts ?? nextPushRegistryTimestamp(prevMaxTs);
    const lastConfirmedSeq = options.confirmed === true ? confirmCursor!.seq : prevConf.seq;
    const lastConfirmedGeneration = options.confirmed === true ? (baseRec.generation ?? 0) : prevConf.gen;
    const lastConfirmedAt = options.confirmed === true ? confirmCursor!.ts : prevConf.at;
    const lastConfirmedBootId = options.confirmed === true ? currentRegistryBootId : prevConf.bootId;
    if (prevMem || baseRec) {
      inMemoryLiveActivityTargets.set(memKey, {
        token: options.token,
        tokenKind: baseRec.tokenKind ?? 'update',
        bundleId: baseRec.bundleId ?? null,
        ...(prevMem?.apiKey !== undefined ? { apiKey: prevMem.apiKey } : {}),
        serverUrl: normalized,
        userId: cleanUserId,
        generation: baseRec.generation ?? 0,
        updatedAt: monotonicUpdatedAt,
        ...(nextConfirmed !== undefined ? { confirmed: nextConfirmed } : {}),
        ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
        ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
        ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
        ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
        ...(nextUnsettled ? { registerUnsettled: true } : { registerUnsettled: false }),
        ...(nextOpIds.length > 0 ? { unsettledRegisterOpIds: nextOpIds } : { unsettledRegisterOpIds: undefined }),
      });
    }

    if (storageKey && !storageUnavailable) {
      try {
        otherStored.push({
          token: options.token,
          tokenKind: prevStored?.tokenKind ?? prevMem?.tokenKind ?? 'update',
          bundleId: prevStored?.bundleId ?? prevMem?.bundleId ?? null,
          serverUrl: normalized,
          userId: cleanUserId,
          generation: prevStored?.generation ?? prevMem?.generation ?? 0,
          updatedAt: monotonicUpdatedAt,
          ...(nextConfirmed !== undefined ? { confirmed: nextConfirmed } : {}),
          ...(lastConfirmedSeq !== undefined ? { lastConfirmedSeq } : {}),
          ...(lastConfirmedGeneration !== undefined ? { lastConfirmedGeneration } : {}),
          ...(lastConfirmedAt !== undefined ? { lastConfirmedAt } : {}),
          ...(lastConfirmedBootId !== undefined ? { lastConfirmedBootId } : {}),
          ...(nextUnsettled ? { registerUnsettled: true } : {}),
          ...(nextOpIds.length > 0 ? { unsettledRegisterOpIds: nextOpIds } : {}),
        });
        await writeStoredValue(storageKey, JSON.stringify(otherStored));
      } catch {
        // Ignore storage write failure
      }
    }
  });
  if (options.confirmed === true && options.supersedeHistory !== false) {
    await clearPendingPushUnregister(normalized, cleanUserId, options.token, 'live_activity', {
      cleanupKind: 'history',
    }).catch(() => {});
  }
  return { remainingUnsettled };
}

export async function clearLiveActivityFencedTargets(options: {
  serverUrl: string;
  userId?: string | null;
  token: string;
  fencedOpIds: readonly string[];
}): Promise<boolean> {
  const normalized = normalizeCredentialServerUrl(options.serverUrl) ?? options.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof options.userId === 'string' && options.userId.trim() ? options.userId.trim() : null;
  const fencedSet = new Set(options.fencedOpIds);
  let hasRemainingUnsettled = false;

  for (const [key, item] of [...inMemoryLiveActivityTargets.entries()]) {
    if (item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    if (item.token !== options.token) continue;
    const nextOpIds = mergeUnsettledOpIds(item.unsettledRegisterOpIds, undefined, undefined, options.fencedOpIds);
    const legacyUnsettled = item.registerUnsettled === true && (item.unsettledRegisterOpIds?.length ?? 0) === 0 && fencedSet.size === 0;
    if (nextOpIds.length > 0 || legacyUnsettled) {
      hasRemainingUnsettled = true;
      inMemoryLiveActivityTargets.set(key, {
        ...item,
        registerUnsettled: true,
        ...(nextOpIds.length > 0 ? { unsettledRegisterOpIds: nextOpIds } : {}),
      });
    } else {
      inMemoryLiveActivityTargets.delete(key);
    }
  }

  const keysToCheck = [
    liveActivityBucketKey(normalized, cleanUserId),
    liveActivityBucketKey(normalized, UNKNOWN_USER_BUCKET),
  ].filter((k): k is string => Boolean(k));
  for (const storageKey of keysToCheck) {
    await enqueueStorageOp(`la:${storageKey}`, async () => {
      try {
        const rawRes = await readStoredValueWithStatus(storageKey);
        if (rawRes.status === 'unavailable' || !rawRes.value) return;
        const parsed = JSON.parse(rawRes.value) as unknown;
        if (!Array.isArray(parsed)) {
          await removeStoredValue(storageKey);
          return;
        }
        const remaining: RegisteredLiveActivityTarget[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Partial<RegisteredLiveActivityTarget>;
          const matchesUser = !cleanUserId || !rec.userId || rec.userId === cleanUserId;
          if (!(matchesUser && rec.token === options.token)) {
            remaining.push(item as RegisteredLiveActivityTarget);
            continue;
          }
          const memRec = inMemoryLiveActivityTargets.get(`${normalized}|${rec.userId ?? ''}|${options.token}`);
          const mergedIds = mergeUnsettledOpIds(rec.unsettledRegisterOpIds, memRec?.unsettledRegisterOpIds, undefined, options.fencedOpIds);
          const legacyUnsettled = rec.registerUnsettled === true && (rec.unsettledRegisterOpIds?.length ?? 0) === 0 && fencedSet.size === 0;
          if (mergedIds.length > 0 || legacyUnsettled) {
            hasRemainingUnsettled = true;
            const nextEntry: RegisteredLiveActivityTarget = {
              ...(item as RegisteredLiveActivityTarget),
              registerUnsettled: true,
              ...(mergedIds.length > 0 ? { unsettledRegisterOpIds: mergedIds } : {}),
            };
            remaining.push(nextEntry);
            inMemoryLiveActivityTargets.set(`${normalized}|${rec.userId ?? ''}|${options.token}`, {
              ...nextEntry,
              ...(memRec?.apiKey !== undefined ? { apiKey: memRec.apiKey } : {}),
            });
          }
        }
        if (remaining.length === 0) {
          await removeStoredValue(storageKey);
        } else {
          await writeStoredValue(storageKey, JSON.stringify(remaining));
        }
      } catch {
        // Ignore storage error
      }
    });
  }

  if (!hasRemainingUnsettled) {
    await clearPendingPushUnregister(normalized, cleanUserId, options.token, 'live_activity');
    if (cleanUserId) {
      await removeKnownPushUser(normalized, cleanUserId);
    }
  }
  return !hasRemainingUnsettled;
}

export async function getRegisteredLiveActivityTargetsWithStatus(
  serverUrl?: string | null,
  userId?: string | null,
  options?: { includePending?: boolean },
): Promise<{ targets: RegisteredLiveActivityTarget[]; storageUnavailable: boolean }> {
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const normalizedFilter = serverUrl ? (normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '')) : null;
  const results = new Map<string, RegisteredLiveActivityTarget>();
  const serversToCheck = new Set<string>();
  let storageUnavailable = false;
  if (normalizedFilter) serversToCheck.add(normalizedFilter);

  for (const item of inMemoryLiveActivityTargets.values()) {
    serversToCheck.add(item.serverUrl);
    if (normalizedFilter && item.serverUrl !== normalizedFilter) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    results.set(`${item.serverUrl}|${item.userId ?? ''}|${item.token}`, item);
  }

  for (const srv of serversToCheck) {
    const candidateKeys = new Set<string>();
    if (cleanUserId) {
      const k = liveActivityBucketKey(srv, cleanUserId);
      if (k) candidateKeys.add(k);
    } else {
      const knownUsersRes = await readKnownPushUsersStatus(srv);
      if (knownUsersRes.status === 'unavailable') {
        storageUnavailable = true;
      } else {
        for (const uid of knownUsersRes.users) {
          const k = liveActivityBucketKey(srv, uid);
          if (k) candidateKeys.add(k);
        }
      }
    }
    const fallbackKey = liveActivityBucketKey(srv, UNKNOWN_USER_BUCKET);
    if (fallbackKey) candidateKeys.add(fallbackKey);

    for (const storageKey of candidateKeys) {
      try {
        const rawRes = await readStoredValueWithStatus(storageKey);
        if (rawRes.status === 'unavailable') {
          storageUnavailable = true;
          continue;
        }
        const raw = rawRes.value;
        if (!raw) continue;
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Partial<RegisteredLiveActivityTarget>;
          if (typeof rec.token !== 'string' || !rec.token || (rec.tokenKind !== 'update' && rec.tokenKind !== 'push_to_start')) continue;
          const entryUserId = typeof rec.userId === 'string' ? rec.userId : null;
          if (cleanUserId && entryUserId && entryUserId !== cleanUserId) continue;
          const dedup = `${srv}|${entryUserId ?? ''}|${rec.token}`;
          const restoredOpIds = Array.isArray(rec.unsettledRegisterOpIds)
            ? rec.unsettledRegisterOpIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
          const existing = results.get(dedup);
          const mergedOpIds = mergeUnsettledOpIds(restoredOpIds, existing?.unsettledRegisterOpIds);
          const mergedConfirmed = existing?.confirmed ?? (typeof rec.confirmed === 'boolean' ? rec.confirmed : undefined);
          const mergedUnsettled = mergedOpIds.length > 0 || existing?.registerUnsettled === true || rec.registerUnsettled === true;
          const mergedUpdatedAt = Math.max(
            existing?.updatedAt ?? 0,
            typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
          );
          const mergedConf = pickNewerConfirmedProgress(
            resolveConfirmedProgress(existing),
            resolveConfirmedProgress(rec),
          );
          results.set(dedup, {
            token: rec.token,
            tokenKind: existing?.tokenKind ?? rec.tokenKind,
            bundleId: existing?.bundleId ?? (typeof rec.bundleId === 'string' ? rec.bundleId : null),
            ...(existing?.apiKey !== undefined ? { apiKey: existing.apiKey } : {}),
            serverUrl: srv,
            userId: entryUserId,
            generation: existing?.generation ?? (typeof rec.generation === 'number' ? rec.generation : 0),
            ...(mergedUpdatedAt > 0 ? { updatedAt: mergedUpdatedAt } : {}),
            ...(mergedConfirmed !== undefined ? { confirmed: mergedConfirmed } : {}),
            ...(mergedConf.seq !== undefined ? { lastConfirmedSeq: mergedConf.seq } : {}),
            ...(mergedConf.gen !== undefined ? { lastConfirmedGeneration: mergedConf.gen } : {}),
            ...(mergedConf.at !== undefined ? { lastConfirmedAt: mergedConf.at } : {}),
            ...(mergedConf.bootId !== undefined ? { lastConfirmedBootId: mergedConf.bootId } : {}),
            ...(mergedUnsettled ? { registerUnsettled: true } : {}),
            ...(mergedOpIds.length > 0 ? { unsettledRegisterOpIds: mergedOpIds } : {}),
          });
        }
      } catch {
        // Ignore malformed storage
      }
    }

    if (options?.includePending !== false) {
      const pendingRes = await getPendingPushUnregistersStatus(srv);
      if (pendingRes.status === 'unavailable') storageUnavailable = true;
      const pendingList = pendingRes.status === 'ok'
        ? pendingRes.items
        : (inMemoryPendingUnregisters.get(srv) ?? []);
      for (const pending of pendingList) {
        if (pending.targetKind !== 'live_activity' || pending.pushUnregistered) continue;
        if (cleanUserId && pending.userId && pending.userId !== cleanUserId) continue;
        const dedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}`;
        const existing = results.get(dedup);
        if (existing?.cleanupKind === 'logout_revoke' && pending.cleanupKind === 'history') {
          continue;
        }
        const existingConf = resolveConfirmedProgress(existing);
        if (
          pending.cleanupKind === 'history'
          && existing
          && existing.cleanupKind !== 'history'
          && existing.confirmed === true
          && isHistorySupersededByConfirmedBucket(existingConf, pending)
        ) {
          continue;
        }
        results.set(dedup, {
          token: pending.token,
          tokenKind: pending.liveActivityTokenKind ?? existing?.tokenKind ?? 'update',
          bundleId: pending.bundleId ?? existing?.bundleId ?? null,
          apiKey: pending.apiKey ?? existing?.apiKey ?? null,
          serverUrl: pending.serverUrl,
          userId: pending.userId,
          generation: existing?.generation ?? pending.registrationGeneration ?? 0,
          ...(pending.cleanupKind ? { cleanupKind: pending.cleanupKind } : {}),
          ...(typeof pending.registrationGeneration === 'number' ? { registrationGeneration: pending.registrationGeneration } : {}),
          ...(typeof pending.registrationConfirmedSeq === 'number' ? { registrationConfirmedSeq: pending.registrationConfirmedSeq } : {}),
          ...(typeof pending.registrationBootId === 'string' && pending.registrationBootId ? { registrationBootId: pending.registrationBootId } : {}),
          updatedAt: pending.updatedAt,
          ...(existing?.confirmed !== undefined ? { confirmed: existing.confirmed } : {}),
          ...(existingConf.seq !== undefined ? { lastConfirmedSeq: existingConf.seq } : {}),
          ...(existingConf.gen !== undefined ? { lastConfirmedGeneration: existingConf.gen } : {}),
          ...(existingConf.at !== undefined ? { lastConfirmedAt: existingConf.at } : {}),
          ...(existingConf.bootId !== undefined ? { lastConfirmedBootId: existingConf.bootId } : {}),
          ...(existing?.registerUnsettled ? { registerUnsettled: true } : {}),
          ...(existing?.unsettledRegisterOpIds?.length ? { unsettledRegisterOpIds: existing.unsettledRegisterOpIds } : {}),
        });
      }
    }
  }

  return { targets: [...results.values()], storageUnavailable };
}

export async function getRegisteredLiveActivityTargets(
  serverUrl?: string | null,
  userId?: string | null,
  options?: { includePending?: boolean },
): Promise<RegisteredLiveActivityTarget[]> {
  return (await getRegisteredLiveActivityTargetsWithStatus(serverUrl, userId, options)).targets;
}

export async function isHistoryTargetSuperseded(
  targetKind: 'push' | 'live_activity',
  snapshot: {
    serverUrl: string;
    userId?: string | null;
    token: string;
    registrationGeneration?: number;
    registrationConfirmedSeq?: number;
    registrationBootId?: string;
    generation?: number;
    updatedAt?: number;
  },
): Promise<boolean> {
  const normalized = normalizeCredentialServerUrl(snapshot.serverUrl) ?? snapshot.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof snapshot.userId === 'string' && snapshot.userId.trim() ? snapshot.userId.trim() : null;
  const snapPending = {
    ...(typeof snapshot.registrationConfirmedSeq === 'number' ? { registrationConfirmedSeq: snapshot.registrationConfirmedSeq } : {}),
    ...(typeof snapshot.registrationBootId === 'string' && snapshot.registrationBootId ? { registrationBootId: snapshot.registrationBootId } : {}),
    registrationGeneration: snapshot.registrationGeneration ?? snapshot.generation ?? 0,
    updatedAt: snapshot.updatedAt ?? 0,
  };

  if (targetKind === 'push') {
    const { targets } = await getRegisteredPushTargetsWithStatus(normalized, cleanUserId, { includePending: false });
    return targets.some((t) => {
      if (
        t.token !== snapshot.token
        || t.userId !== cleanUserId
        || t.cleanupKind === 'history'
        || t.cleanupKind === 'logout_revoke'
        || t.pushUnregistered === true
        || t.confirmed !== true
      ) {
        return false;
      }
      return isHistorySupersededByConfirmedBucket(resolveConfirmedProgress(t), snapPending);
    });
  }
  const { targets } = await getRegisteredLiveActivityTargetsWithStatus(normalized, cleanUserId, { includePending: false });
  return targets.some((t) => {
    if (
      t.token !== snapshot.token
      || (t.userId ?? null) !== cleanUserId
      || t.cleanupKind === 'history'
      || t.cleanupKind === 'logout_revoke'
      || t.confirmed !== true
    ) {
      return false;
    }
    return isHistorySupersededByConfirmedBucket(resolveConfirmedProgress(t), snapPending);
  });
}

export async function clearRegisteredLiveActivityTarget(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  guard?: {
    maxGeneration?: number;
    maxConfirmedSeq?: number;
    recordedBeforeAt?: number;
    clearPending?: boolean;
    requireUnconfirmed?: boolean;
  },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  for (const [key, item] of [...inMemoryLiveActivityTargets.entries()]) {
    if (item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    if (token && item.token !== token) continue;
    if (isTargetClearBlockedByGuard(item, guard)) continue;
    inMemoryLiveActivityTargets.delete(key);
  }

  const keysToCheck = [
    liveActivityBucketKey(normalized, cleanUserId),
    liveActivityBucketKey(normalized, UNKNOWN_USER_BUCKET),
  ].filter((k): k is string => Boolean(k));
  for (const storageKey of keysToCheck) {
    await enqueueStorageOp(`la:${storageKey}`, async () => {
      try {
        const rawRes = await readStoredValueWithStatus(storageKey);
        if (rawRes.status === 'unavailable' || !rawRes.value) return;
        const parsed = JSON.parse(rawRes.value) as unknown;
        if (!Array.isArray(parsed)) {
          await removeStoredValue(storageKey);
          return;
        }
        const remaining = token
          ? parsed.filter((item) => {
              if (!item || typeof item !== 'object') return false;
              const rec = item as Partial<RegisteredLiveActivityTarget>;
              const matchesUser = !cleanUserId || !rec.userId || rec.userId === cleanUserId;
              return !(matchesUser && rec.token === token && !isTargetClearBlockedByGuard(rec, guard));
            })
          : [];
        if (remaining.length === 0) {
          await removeStoredValue(storageKey);
        } else {
          await writeStoredValue(storageKey, JSON.stringify(remaining));
        }
      } catch {
        // Ignore storage error
      }
    });
  }
  if (guard?.clearPending !== false) {
    await clearPendingPushUnregister(normalized, cleanUserId, token, 'live_activity', {
      maxGeneration: guard?.maxGeneration,
      maxConfirmedSeq: guard?.maxConfirmedSeq,
      recordedBeforeAt: guard?.recordedBeforeAt,
    });
  }
  if (cleanUserId) {
    await removeKnownPushUser(normalized, cleanUserId);
  }
}

export function resetPushTokenRegistryForTests(): void {
  inMemoryTargets.clear();
  inMemoryLiveActivityTargets.clear();
  inMemoryPendingUnregisters.clear();
  inMemoryPendingHistoryRescans.clear();
  lastPushConfirmCursorByServer.clear();
  lastMonotonicRegistryAt = 0;
  currentRegistryBootId = `boot_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  storageQueues.clear();
  targetOperationQueues.clear();
}
