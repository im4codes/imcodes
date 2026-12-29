import { getAuthKey } from './biometric-auth.js';
import { registerTestCacheReset } from './test-cache-reset-registry.js';
import { getSavedAccountCredentialsStatus } from './biometric-auth-v3.js';
import {
  clearNativePushReplyAuth,
  performLiveActivityUnregisterWithFence,
  stopAndroidBackgroundPushOnLogout,
} from './push-notifications.js';
import {
  clearPendingHistoryBucketRescan,
  clearPendingPushUnregister,
  clearRegisteredLiveActivityTarget,
  clearRegisteredPushTarget,
  getPendingHistoryBucketRescansStatus,
  getRegisteredLiveActivityTargetsWithStatus,
  getRegisteredPushTargetsWithStatus,
  isHistoryTargetSuperseded,
  markPendingKeyRevoked,
  markPendingPushUnregistered,
  recordPendingHistoryBucketRescan,
  recordPendingPushUnregister,
  reservePushRegistryCutoffTimestamp,
  runWithPushTargetLockWithTimeout,
  waitForInFlightPushRegistrations,
} from './push-token-registry.js';
import { raceWithTimeout } from './util/async-timeout.js';

const SWITCH_UNREGISTER_FETCH_TIMEOUT_MS = 5_000;
const BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS = 2_500;
const BEST_EFFORT_LOCK_WAIT_MS = 250;
const PUSH_PREP_DEADLINE_MS = 2_500;
const HISTORY_RETRY_DELAY_MS = 1_500;
const HISTORY_RETRY_MAX_DELAY_MS = 15_000;

export interface PushSwitchTeardownOptions {
  serverUrl?: string | null;
  fromUserId?: string | null;
  fromApiKey?: string | null;
  toUserId?: string | null;
  requireConfirmed?: boolean;
  /** Prune unrecoverable zombies (no credentials or 401/403/404) without blocking login when confirmed cleanup checks recoverable pending actions. */
  pruneUnrecoverable?: boolean;
  /** Ordinary login / session restore cleans non-mandatory historical push targets best-effort with bounded background retry while keeping mandatory logout_revoke entries confirmed. */
  historyCleanupMode?: 'confirmed' | 'best_effort';
}

export interface PushSwitchTeardownResult {
  ok: boolean;
  status?: number;
  error?: string;
}

const HISTORY_RETRY_REGISTRY_KEY = Symbol.for('imcodes.pushAccountSwitch.historyRetryRegistry');

interface HistoryRetryRegistry {
  epoch: number;
  timers: Set<ReturnType<typeof setTimeout>>;
}

function getHistoryRetryRegistry(): HistoryRetryRegistry {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[HISTORY_RETRY_REGISTRY_KEY] as HistoryRetryRegistry | undefined;
  if (existing && typeof existing.epoch === 'number' && existing.timers instanceof Set) {
    return existing;
  }
  const created: HistoryRetryRegistry = {
    epoch: 0,
    timers: new Set<ReturnType<typeof setTimeout>>(),
  };
  host[HISTORY_RETRY_REGISTRY_KEY] = created;
  return created;
}

function isHistoryEpochStale(expectedEpoch: number): boolean {
  return getHistoryRetryRegistry().epoch !== expectedEpoch;
}

function safeClearTimeout(timer: ReturnType<typeof setTimeout>): void {
  try {
    clearTimeout(timer);
  } catch {
    // ignore mismatches across fake/real timer regimes in tests
  }
}

const historyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activeHistoryDrainPromises = new Set<Promise<void>>();

function userFailureKey(serverUrl: string, userId?: string | null): string {
  return `${serverUrl}|${userId ?? ''}`;
}

function collectCandidateBearers(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const val of values) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    list.push(trimmed);
  }
  return list;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const fetchPromise = fetch(url, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      });
      return await raceWithTimeout<Response | null>(fetchPromise, timeoutMs, () => null);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function performPushUnregisterWithCredentials(params: {
  serverUrl: string;
  token: string;
  unregisterToken: string | null;
  candidateBearers: string[];
  timeoutMs: number;
  shouldAbort?: () => boolean;
}): Promise<Response | null> {
  const { serverUrl, token, unregisterToken, candidateBearers, timeoutMs, shouldAbort } = params;
  const endpoint = `${serverUrl}/api/push/unregister`;
  const primaryBearer = candidateBearers[0] ?? null;
  let lastRes: Response | null = null;

  if (shouldAbort?.()) return null;

  // 1. Primary attempt: preserve historical wire shape ({ token, unregisterToken } + optional primary bearer)
  if (unregisterToken) {
    lastRes = await fetchWithTimeout(endpoint, {
      method: 'DELETE',
      headers: {
        ...(primaryBearer ? { Authorization: `Bearer ${primaryBearer}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token, unregisterToken }),
    }, timeoutMs);
    if (shouldAbort?.()) return null;
    if (lastRes && lastRes.ok) return lastRes;
    // Server /api/push/unregister prioritizes unregisterToken in body and rejects stale token
    // with 401/403 before inspecting Bearer. Fall back to Bearer-only for every same-owner key!
    if (!lastRes || (lastRes.status !== 401 && lastRes.status !== 403 && lastRes.status !== 404)) {
      return lastRes;
    }
  }

  // 2. Bearer-only attempts (skipping unregisterToken so server authenticates Authorization: Bearer)
  for (const bearer of candidateBearers) {
    if (shouldAbort?.()) return null;
    const res = await fetchWithTimeout(endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token }),
    }, timeoutMs);
    if (shouldAbort?.()) return null;
    lastRes = res;
    if (res && res.ok) return res;
    if (!res || (res.status !== 401 && res.status !== 403 && res.status !== 404)) {
      return res;
    }
  }

  return lastRes;
}

async function resolveCandidateBearersWithStatus(
  serverUrl: string,
  userId: string | null | undefined,
  extraBearers: Array<string | null | undefined>,
): Promise<{ candidateBearers: string[]; storageUnavailable: boolean }> {
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  let savedApiKey: string | null = null;
  let storageUnavailable = false;
  if (cleanUserId) {
    try {
      const savedRes = await getSavedAccountCredentialsStatus(serverUrl, cleanUserId);
      if (savedRes.status === 'unavailable') {
        storageUnavailable = true;
      } else {
        savedApiKey = savedRes.credentials?.apiKey ?? null;
      }
    } catch {
      storageUnavailable = true;
    }
  }
  const unknownKey = !cleanUserId ? (await getAuthKey(serverUrl).catch(() => null)) : null;
  return {
    candidateBearers: collectCandidateBearers([...extraBearers, savedApiKey, unknownKey]),
    storageUnavailable,
  };
}

function scheduleBackgroundHistoryRetry(
  serverUrl: string,
  attempt = 0,
  expectedEpoch = getHistoryRetryRegistry().epoch,
): void {
  if (!serverUrl || isHistoryEpochStale(expectedEpoch) || historyRetryTimers.has(serverUrl)) return;
  const registry = getHistoryRetryRegistry();
  const delay = Math.min(HISTORY_RETRY_DELAY_MS * Math.max(1, attempt + 1), HISTORY_RETRY_MAX_DELAY_MS);
  const timer = setTimeout(() => {
    historyRetryTimers.delete(serverUrl);
    registry.timers.delete(timer);
    if (isHistoryEpochStale(expectedEpoch)) return;
    const p = drainPendingHistoryTargets(serverUrl, attempt, expectedEpoch);
    activeHistoryDrainPromises.add(p);
    void p.finally(() => {
      activeHistoryDrainPromises.delete(p);
    });
  }, delay);
  historyRetryTimers.set(serverUrl, timer);
  registry.timers.add(timer);
}

async function resolvePendingHistoryBucketRescans(
  serverUrl: string,
  expectedEpoch: number,
): Promise<{ hasUnavailable: boolean }> {
  if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
  let hasUnavailable = false;
  const rescanRes = await getPendingHistoryBucketRescansStatus(serverUrl).catch(() => ({
    status: 'unavailable' as const,
  }));
  if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
  if (rescanRes.status === 'unavailable') {
    return { hasUnavailable: true };
  }
  for (const rescan of rescanRes.items) {
    if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
    let pushResolved = !rescan.includePush;
    let laResolved = !rescan.includeLiveActivity;
    if (rescan.includeLiveActivity) {
      const laStatus = await getRegisteredLiveActivityTargetsWithStatus(
        rescan.serverUrl,
        rescan.userId,
        { includePending: false },
      ).catch(() => ({
        targets: [],
        storageUnavailable: true,
      }));
      if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
      if (laStatus.storageUnavailable) {
        hasUnavailable = true;
      } else {
        for (const t of laStatus.targets) {
          if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
          if (t.cleanupKind === 'history' || t.cleanupKind === 'logout_revoke' || !t.token) continue;
          const effectiveAt = t.lastConfirmedAt ?? (t.updatedAt ?? 0);
          const effectiveGen = t.lastConfirmedGeneration ?? t.generation;
          if (effectiveAt <= rescan.capturedBeforeAt && (!rescan.excludeUserId || t.userId !== rescan.excludeUserId)) {
            await recordPendingPushUnregister({
              targetKind: 'live_activity',
              cleanupKind: 'history',
              registrationGeneration: effectiveGen,
              ...(t.lastConfirmedSeq !== undefined ? { registrationConfirmedSeq: t.lastConfirmedSeq } : {}),
              liveActivityTokenKind: t.tokenKind,
              bundleId: t.bundleId ?? null,
              serverUrl: t.serverUrl,
              userId: t.userId ?? null,
              token: t.token,
              platform: 'ios',
              apiKey: null,
              revokeKeyId: null,
              pushUnregistered: false,
              keyRevoked: true,
            }).catch(() => {});
          }
        }
        laResolved = true;
      }
    }
    if (rescan.includePush) {
      const pushStatus = await getRegisteredPushTargetsWithStatus(
        rescan.serverUrl,
        rescan.userId,
        { includePending: false },
      ).catch(() => ({
        targets: [],
        storageUnavailable: true,
      }));
      if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
      if (pushStatus.storageUnavailable) {
        hasUnavailable = true;
      } else {
        for (const t of pushStatus.targets) {
          if (isHistoryEpochStale(expectedEpoch)) return { hasUnavailable: false };
          if (t.cleanupKind === 'history' || t.cleanupKind === 'logout_revoke' || Boolean(t.revokeKeyId) || t.pushUnregistered || !t.token) continue;
          const effectiveAt = t.lastConfirmedAt ?? (t.updatedAt ?? 0);
          const effectiveGen = t.lastConfirmedGeneration ?? t.generation;
          if (effectiveAt <= rescan.capturedBeforeAt && (!rescan.excludeUserId || t.userId !== rescan.excludeUserId)) {
            await recordPendingPushUnregister({
              cleanupKind: 'history',
              registrationGeneration: effectiveGen,
              ...(t.lastConfirmedSeq !== undefined ? { registrationConfirmedSeq: t.lastConfirmedSeq } : {}),
              serverUrl: t.serverUrl,
              userId: t.userId ?? null,
              token: t.token,
              platform: t.platform,
              unregisterToken: t.unregisterToken ?? null,
              apiKey: null,
              revokeKeyId: null,
              pushUnregistered: false,
              keyRevoked: true,
            }).catch(() => {});
          }
        }
        pushResolved = true;
      }
    }
    if (pushResolved && laResolved && !isHistoryEpochStale(expectedEpoch)) {
      await clearPendingHistoryBucketRescan(rescan.serverUrl, {
        userId: rescan.userId,
        excludeUserId: rescan.excludeUserId,
        capturedBeforeAt: rescan.capturedBeforeAt,
      }).catch(() => {});
    }
  }
  return { hasUnavailable };
}

async function drainPendingHistoryTargets(
  serverUrl: string,
  attempt: number,
  expectedEpoch = getHistoryRetryRegistry().epoch,
): Promise<void> {
  if (isHistoryEpochStale(expectedEpoch)) return;
  const shouldAbort = () => isHistoryEpochStale(expectedEpoch);
  const timeoutMs = BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS;
  let hasRemainingTransient = false;

  const rescanState = await resolvePendingHistoryBucketRescans(serverUrl, expectedEpoch);
  if (shouldAbort()) return;
  if (rescanState.hasUnavailable) hasRemainingTransient = true;

  const laStatus = await getRegisteredLiveActivityTargetsWithStatus(serverUrl).catch(() => ({
    targets: [],
    storageUnavailable: true,
  }));
  if (shouldAbort()) return;
  if (laStatus.storageUnavailable) hasRemainingTransient = true;
  const laTargets = laStatus.targets.filter((t) => t.cleanupKind === 'history');
  for (const laTarget of laTargets) {
    if (shouldAbort()) return;
    const lockRes = await runWithPushTargetLockWithTimeout(laTarget.serverUrl, laTarget.token, BEST_EFFORT_LOCK_WAIT_MS, async () => {
      if (shouldAbort()) return;
      const laGuard = {
        maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
        ...(laTarget.registrationConfirmedSeq !== undefined || laTarget.lastConfirmedSeq !== undefined
          ? { maxConfirmedSeq: laTarget.registrationConfirmedSeq ?? laTarget.lastConfirmedSeq }
          : {}),
        recordedBeforeAt: laTarget.updatedAt,
      };
      if (await isHistoryTargetSuperseded('live_activity', laTarget)) {
        if (shouldAbort()) return;
        await clearPendingPushUnregister(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token, 'live_activity', {
          cleanupKind: 'history',
          ...laGuard,
        }).catch(() => {});
        return;
      }
      if (shouldAbort()) return;
      const scopeUserId = laTarget.userId ?? null;
      const { candidateBearers, storageUnavailable } = await resolveCandidateBearersWithStatus(
        laTarget.serverUrl,
        scopeUserId,
        [laTarget.apiKey],
      );
      if (shouldAbort()) return;
      if (candidateBearers.length === 0) {
        if (storageUnavailable) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, scopeUserId, laTarget.token, laGuard).catch(() => {});
        return;
      }
      let settled = false;
      let unrecoverable = false;
      for (const bearerKey of candidateBearers) {
        if (shouldAbort()) return;
        const outcome = await performLiveActivityUnregisterWithFence({
          serverUrl: laTarget.serverUrl,
          userId: scopeUserId,
          token: laTarget.token,
          tokenKind: laTarget.tokenKind,
          bearerKey,
          shouldAbort,
        });
        if (shouldAbort()) return;
        if (outcome.ok) {
          settled = true;
          break;
        }
        if (outcome.status === 401 || outcome.status === 403 || outcome.status === 404) {
          unrecoverable = true;
          continue;
        }
        unrecoverable = false;
        break;
      }
      if (shouldAbort()) return;
      if (settled || unrecoverable) {
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, scopeUserId, laTarget.token, laGuard).catch(() => {});
      } else {
        hasRemainingTransient = true;
      }
    });
    if (shouldAbort()) return;
    if (!lockRes.acquired) {
      hasRemainingTransient = true;
    }
  }

  const pushStatus = await getRegisteredPushTargetsWithStatus(serverUrl).catch(() => ({
    targets: [],
    storageUnavailable: true,
  }));
  if (shouldAbort()) return;
  if (pushStatus.storageUnavailable) hasRemainingTransient = true;
  const pushTargets = pushStatus.targets.filter((t) => t.cleanupKind === 'history' && !t.pushUnregistered && t.token);
  for (const target of pushTargets) {
    if (shouldAbort()) return;
    const lockRes = await runWithPushTargetLockWithTimeout(target.serverUrl, target.token, BEST_EFFORT_LOCK_WAIT_MS, async () => {
      if (shouldAbort()) return;
      const pushGuard = {
        maxGeneration: target.registrationGeneration ?? target.generation,
        ...(target.registrationConfirmedSeq !== undefined || target.lastConfirmedSeq !== undefined
          ? { maxConfirmedSeq: target.registrationConfirmedSeq ?? target.lastConfirmedSeq }
          : {}),
        recordedBeforeAt: target.updatedAt,
      };
      if (await isHistoryTargetSuperseded('push', target)) {
        if (shouldAbort()) return;
        await clearPendingPushUnregister(target.serverUrl, target.userId ?? null, target.token, 'push', {
          cleanupKind: 'history',
          ...pushGuard,
        }).catch(() => {});
        return;
      }
      if (shouldAbort()) return;
      const scopeUserId = target.userId ?? null;
      const { candidateBearers, storageUnavailable } = await resolveCandidateBearersWithStatus(
        target.serverUrl,
        scopeUserId,
        [target.apiKey],
      );
      if (shouldAbort()) return;
      const unregisterToken = target.unregisterToken?.trim() || null;
      if (!unregisterToken && candidateBearers.length === 0) {
        if (storageUnavailable) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredPushTarget(target.serverUrl, scopeUserId, target.token, pushGuard).catch(() => {});
        return;
      }
      const res = await performPushUnregisterWithCredentials({
        serverUrl: target.serverUrl,
        token: target.token,
        unregisterToken,
        candidateBearers,
        timeoutMs,
        shouldAbort,
      });
      if (shouldAbort()) return;
      if (res && res.ok) {
        await markPendingPushUnregistered(target.serverUrl, scopeUserId, target.token, pushGuard).catch(() => {});
      } else if (res && (res.status === 401 || res.status === 403 || res.status === 404)) {
        if (storageUnavailable && candidateBearers.length === 0) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredPushTarget(target.serverUrl, scopeUserId, target.token, pushGuard).catch(() => {});
      } else {
        hasRemainingTransient = true;
      }
    });
    if (shouldAbort()) return;
    if (!lockRes.acquired) {
      hasRemainingTransient = true;
    }
  }

  if (!shouldAbort() && hasRemainingTransient && attempt < 4) {
    scheduleBackgroundHistoryRetry(serverUrl, attempt + 1, expectedEpoch);
  }
}

export function resetHistoryPushRetryTimersForTests(): void {
  const registry = getHistoryRetryRegistry();
  registry.epoch += 1;
  for (const timer of registry.timers) {
    safeClearTimeout(timer);
  }
  registry.timers.clear();
  for (const timer of historyRetryTimers.values()) {
    safeClearTimeout(timer);
  }
  historyRetryTimers.clear();
}

registerTestCacheReset('push-account-switch', resetHistoryPushRetryTimersForTests);

export async function drainPendingHistoryTargetsForTests(serverUrl: string): Promise<void> {
  await drainPendingHistoryTargets(serverUrl, 0);
}

export async function waitForInFlightHistoryPushRetriesForTests(): Promise<void> {
  while (activeHistoryDrainPromises.size > 0) {
    await Promise.allSettled([...activeHistoryDrainPromises]);
  }
}

export async function schedulePendingHistoryPushRecoveryIfNeeded(serverUrl: string | null | undefined): Promise<void> {
  if (!serverUrl) return;
  const expectedEpoch = getHistoryRetryRegistry().epoch;
  const [rescanRes, laStatus, pushStatus] = await Promise.all([
    getPendingHistoryBucketRescansStatus(serverUrl).catch(() => ({ status: 'unavailable' as const })),
    getRegisteredLiveActivityTargetsWithStatus(serverUrl).catch(() => ({ targets: [], storageUnavailable: true })),
    getRegisteredPushTargetsWithStatus(serverUrl).catch(() => ({ targets: [], storageUnavailable: true })),
  ]);
  if (isHistoryEpochStale(expectedEpoch)) return;
  const hasWork = (rescanRes.status === 'ok' && rescanRes.items.length > 0)
    || rescanRes.status === 'unavailable'
    || laStatus.storageUnavailable
    || pushStatus.storageUnavailable
    || laStatus.targets.some((t) => t.cleanupKind === 'history')
    || pushStatus.targets.some((t) => t.cleanupKind === 'history' && !t.pushUnregistered && Boolean(t.token));
  if (hasWork) {
    scheduleBackgroundHistoryRetry(serverUrl, 0, expectedEpoch);
  }
}

/**
 * Unified push teardown before switching or signing out of a native account:
 * 1. Bumps generation, removes APNs/FCM listeners, stops Android BackgroundPush,
 *    and awaits any in-flight registration requests (bounded) for the departing account.
 * 2. Reads both in-memory and durable storage targets (surviving WebView restarts).
 * 3. Unregisters ALL push + Live Activity tokens BEFORE revoking any account keys,
 *    preserving credentials whenever any mandatory unregister/revoke fails.
 */
export async function preparePushNotificationsForAccountSwitch(
  options?: PushSwitchTeardownOptions,
): Promise<PushSwitchTeardownResult> {
  const expectedEpoch = getHistoryRetryRegistry().epoch;
  const shouldAbort = () => isHistoryEpochStale(expectedEpoch);
  const abortedResult: PushSwitchTeardownResult = {
    ok: false,
    error: 'aborted_generation_change',
  };
  const bestEffortCleanup = !options?.requireConfirmed;
  const allowBestEffortHistory = bestEffortCleanup || options?.historyCleanupMode === 'best_effort';
  const pruneUnrecoverable = bestEffortCleanup || Boolean(options?.pruneUnrecoverable);
  const fetchTimeoutMs = bestEffortCleanup
    ? BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS
    : SWITCH_UNREGISTER_FETCH_TIMEOUT_MS;
  const strictLockDeadline = Date.now() + fetchTimeoutMs;
  const rescanCutoffAt = reservePushRegistryCutoffTimestamp();
  const rescanExcludeUserId = options?.fromUserId && options?.toUserId && options.fromUserId !== options.toUserId
    ? options.toUserId
    : null;

  if (shouldAbort()) return abortedResult;
  const prepCompleted = await raceWithTimeout(
    Promise.allSettled([
      stopAndroidBackgroundPushOnLogout(),
      clearNativePushReplyAuth(),
    ]).then(() => waitForInFlightPushRegistrations(PUSH_PREP_DEADLINE_MS)).then(() => true),
    PUSH_PREP_DEADLINE_MS,
    () => false,
  );
  if (shouldAbort()) return abortedResult;
  if (!prepCompleted && options?.requireConfirmed && options?.historyCleanupMode !== 'best_effort') {
    return {
      ok: false,
      status: 504,
      error: 'push_cleanup_timeout',
    };
  }

  let deferredConfirmedFailure: PushSwitchTeardownResult | null = null;
  const failedUserKeys = new Set<string>();
  const failedServersAnyUser = new Set<string>();
  const serversNeedingHistoryRetry = new Set<string>();
  const markFailedForScope = (serverUrl: string, userId: string | null | undefined, failure: PushSwitchTeardownResult) => {
    failedUserKeys.add(userFailureKey(serverUrl, userId));
    if (!userId) failedServersAnyUser.add(serverUrl);
    if (!deferredConfirmedFailure) deferredConfirmedFailure = failure;
  };
  const hasScopeFailure = (serverUrl: string, userId: string | null | undefined): boolean => {
    return failedServersAnyUser.has(serverUrl)
      || failedUserKeys.has(userFailureKey(serverUrl, userId))
      || failedUserKeys.has(userFailureKey(serverUrl, null));
  };

  // Pass 1: Unregister all Live Activity tokens first.
  const laStatus = await getRegisteredLiveActivityTargetsWithStatus(options?.serverUrl, options?.fromUserId);
  if (shouldAbort()) return abortedResult;
  if (laStatus.storageUnavailable) {
    if (allowBestEffortHistory && options?.serverUrl) {
      await recordPendingHistoryBucketRescan({
        serverUrl: options.serverUrl,
        userId: options?.fromUserId ?? null,
        excludeUserId: rescanExcludeUserId,
        capturedBeforeAt: rescanCutoffAt,
        includePush: false,
        includeLiveActivity: true,
      }).catch(() => {});
      if (shouldAbort()) return abortedResult;
      serversNeedingHistoryRetry.add(options.serverUrl);
    } else if (!bestEffortCleanup) {
      markFailedForScope(options?.serverUrl ?? '', options?.fromUserId, {
        ok: false,
        status: 503,
        error: 'account_storage_unavailable',
      });
    }
  }
  for (const laTarget of laStatus.targets) {
    if (shouldAbort()) return abortedResult;
    const scopeUserId = laTarget.userId ?? options?.fromUserId ?? null;
    const isMandatoryLogoutPending = laTarget.cleanupKind === 'logout_revoke';
    const targetBestEffort = bestEffortCleanup || (allowBestEffortHistory && !isMandatoryLogoutPending);
    const guard = {
      maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
      ...(laTarget.registrationConfirmedSeq !== undefined || laTarget.lastConfirmedSeq !== undefined
        ? { maxConfirmedSeq: laTarget.registrationConfirmedSeq ?? laTarget.lastConfirmedSeq }
        : {}),
      recordedBeforeAt: laTarget.updatedAt,
    };

    const sameUserFromKey = (!laTarget.userId || laTarget.userId === options?.fromUserId)
      ? options?.fromApiKey
      : null;
    const { candidateBearers, storageUnavailable: credsUnavailable } = await resolveCandidateBearersWithStatus(
      laTarget.serverUrl,
      laTarget.userId,
      [sameUserFromKey, laTarget.apiKey],
    );
    if (shouldAbort()) return abortedResult;
    const bearerKey = candidateBearers[0] ?? null;

    if (!bearerKey) {
      if (credsUnavailable) {
        if (targetBestEffort && allowBestEffortHistory && !isMandatoryLogoutPending) {
          await recordPendingPushUnregister({
            targetKind: 'live_activity',
            cleanupKind: 'history',
            registrationGeneration: guard.maxGeneration,
            ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
            liveActivityTokenKind: laTarget.tokenKind,
            bundleId: laTarget.bundleId ?? null,
            serverUrl: laTarget.serverUrl,
            userId: scopeUserId,
            token: laTarget.token,
            platform: 'ios',
            apiKey: null,
            revokeKeyId: null,
            pushUnregistered: false,
            keyRevoked: true,
          }).catch(() => {});
          serversNeedingHistoryRetry.add(laTarget.serverUrl);
          continue;
        }
        markFailedForScope(laTarget.serverUrl, scopeUserId, {
          ok: false,
          status: 503,
          error: 'account_storage_unavailable',
        });
        continue;
      }
      if (pruneUnrecoverable || targetBestEffort) {
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token, guard).catch(() => {});
        continue;
      }
      markFailedForScope(laTarget.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
      continue;
    }

    const useFastLockWait = targetBestEffort && allowBestEffortHistory && !isMandatoryLogoutPending;
    const lockWaitMs = useFastLockWait
      ? BEST_EFFORT_LOCK_WAIT_MS
      : Math.max(50, strictLockDeadline - Date.now());
    const lockRes = await runWithPushTargetLockWithTimeout(laTarget.serverUrl, laTarget.token, lockWaitMs, async () => {
      if (shouldAbort()) return;
      let lastOutcome: { ok: boolean; status?: number; error?: string } = { ok: false };
      for (const candidateBearer of candidateBearers) {
        if (shouldAbort()) return;
        lastOutcome = await performLiveActivityUnregisterWithFence({
          serverUrl: laTarget.serverUrl,
          userId: scopeUserId,
          token: laTarget.token,
          tokenKind: laTarget.tokenKind,
          bearerKey: candidateBearer,
          shouldAbort,
        });
        if (shouldAbort()) return;
        if (lastOutcome.ok) break;
        if (lastOutcome.status !== 401 && lastOutcome.status !== 403 && lastOutcome.status !== 404) {
          break;
        }
      }
      if (shouldAbort()) return;

      if (!lastOutcome.ok) {
        if ((pruneUnrecoverable || targetBestEffort) && (lastOutcome.status === 401 || lastOutcome.status === 403 || lastOutcome.status === 404)) {
          if (credsUnavailable) {
            if (allowBestEffortHistory && !isMandatoryLogoutPending) {
              await recordPendingPushUnregister({
                targetKind: 'live_activity',
                cleanupKind: 'history',
                registrationGeneration: guard.maxGeneration,
                ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
                liveActivityTokenKind: laTarget.tokenKind,
                bundleId: laTarget.bundleId ?? null,
                serverUrl: laTarget.serverUrl,
                userId: scopeUserId,
                token: laTarget.token,
                platform: 'ios',
                apiKey: null,
                revokeKeyId: null,
                pushUnregistered: false,
                keyRevoked: true,
              }).catch(() => {});
              serversNeedingHistoryRetry.add(laTarget.serverUrl);
            } else {
              markFailedForScope(laTarget.serverUrl, scopeUserId, { ok: false, status: 503, error: 'account_storage_unavailable' });
            }
            return;
          }
          await clearRegisteredLiveActivityTarget(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token, guard).catch(() => {});
          return;
        }
        if (targetBestEffort) {
          const recCleanupKind = bestEffortCleanup && !allowBestEffortHistory ? 'logout_revoke' : 'history';
          await recordPendingPushUnregister({
            targetKind: 'live_activity',
            cleanupKind: recCleanupKind,
            registrationGeneration: guard.maxGeneration,
            ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
            liveActivityTokenKind: laTarget.tokenKind,
            bundleId: laTarget.bundleId ?? null,
            serverUrl: laTarget.serverUrl,
            userId: scopeUserId,
            token: laTarget.token,
            platform: 'ios',
            apiKey: recCleanupKind === 'history' ? null : bearerKey,
            revokeKeyId: null,
            pushUnregistered: false,
            keyRevoked: true,
          }).catch(() => {});
          if (allowBestEffortHistory && !isMandatoryLogoutPending) {
            serversNeedingHistoryRetry.add(laTarget.serverUrl);
            return;
          }
        }
        markFailedForScope(laTarget.serverUrl, scopeUserId, lastOutcome);
      } else if (laTarget.cleanupKind === 'history') {
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, scopeUserId, laTarget.token, guard).catch(() => {});
      }
    });
    if (shouldAbort()) return abortedResult;
    if (!lockRes.acquired) {
      if (useFastLockWait) {
        await recordPendingPushUnregister({
          targetKind: 'live_activity',
          cleanupKind: 'history',
          registrationGeneration: guard.maxGeneration,
          ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
          liveActivityTokenKind: laTarget.tokenKind,
          bundleId: laTarget.bundleId ?? null,
          serverUrl: laTarget.serverUrl,
          userId: scopeUserId,
          token: laTarget.token,
          platform: 'ios',
          apiKey: null,
          revokeKeyId: null,
          pushUnregistered: false,
          keyRevoked: true,
        }).catch(() => {});
        serversNeedingHistoryRetry.add(laTarget.serverUrl);
      } else {
        markFailedForScope(laTarget.serverUrl, scopeUserId, {
          ok: false,
          status: 504,
          error: 'push_cleanup_timeout',
        });
      }
    }
  }

  // Pass 2: Unregister all standard APNs/FCM/JPush device tokens before revoking keys.
  const pushStatus = await getRegisteredPushTargetsWithStatus(options?.serverUrl, options?.fromUserId);
  if (shouldAbort()) return abortedResult;
  if (pushStatus.storageUnavailable) {
    if (allowBestEffortHistory && options?.serverUrl) {
      await recordPendingHistoryBucketRescan({
        serverUrl: options.serverUrl,
        userId: options?.fromUserId ?? null,
        excludeUserId: rescanExcludeUserId,
        capturedBeforeAt: rescanCutoffAt,
        includePush: true,
        includeLiveActivity: false,
      }).catch(() => {});
      if (shouldAbort()) return abortedResult;
      serversNeedingHistoryRetry.add(options.serverUrl);
    } else if (!bestEffortCleanup) {
      markFailedForScope(options?.serverUrl ?? '', options?.fromUserId, {
        ok: false,
        status: 503,
        error: 'account_storage_unavailable',
      });
    }
  }
  const targets = pushStatus.targets;
  const resolvedKeysByTarget: Array<{
    target: (typeof targets)[number];
    bearerKey: string | null;
    candidateBearers: string[];
    credentialsUnavailable: boolean;
    pushDone: boolean;
  }> = [];

  for (const target of targets) {
    if (shouldAbort()) return abortedResult;
    const scopeUserId = target.userId ?? options?.fromUserId ?? null;
    const isMandatoryLogoutPending = target.cleanupKind === 'logout_revoke' || Boolean(target.revokeKeyId);
    const targetBestEffort = bestEffortCleanup || (allowBestEffortHistory && !isMandatoryLogoutPending);
    const guard = {
      maxGeneration: target.registrationGeneration ?? target.generation,
      ...(target.registrationConfirmedSeq !== undefined || target.lastConfirmedSeq !== undefined
        ? { maxConfirmedSeq: target.registrationConfirmedSeq ?? target.lastConfirmedSeq }
        : {}),
      recordedBeforeAt: target.updatedAt,
    };

    const sameUserFromKey = (!target.userId || target.userId === options?.fromUserId)
      ? options?.fromApiKey
      : null;
    const { candidateBearers, storageUnavailable: credsUnavailable } = await resolveCandidateBearersWithStatus(
      target.serverUrl,
      target.userId,
      [sameUserFromKey, target.apiKey],
    );
    if (shouldAbort()) return abortedResult;
    const bearerKey = candidateBearers[0] ?? null;

    const keyEntry = {
      target,
      bearerKey,
      candidateBearers,
      credentialsUnavailable: credsUnavailable,
      pushDone: target.pushUnregistered === true || !target.token,
    };
    resolvedKeysByTarget.push(keyEntry);

    const unregisterToken = target.unregisterToken?.trim() || null;
    if (!target.pushUnregistered && target.token) {
      if (!unregisterToken && candidateBearers.length === 0) {
        if (credsUnavailable) {
          if (targetBestEffort && allowBestEffortHistory && !isMandatoryLogoutPending) {
            await recordPendingPushUnregister({
              cleanupKind: 'history',
              registrationGeneration: guard.maxGeneration,
              ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
              serverUrl: target.serverUrl,
              userId: scopeUserId,
              token: target.token,
              platform: target.platform,
              unregisterToken: null,
              apiKey: null,
              revokeKeyId: null,
              pushUnregistered: false,
              keyRevoked: true,
            }).catch(() => {});
            serversNeedingHistoryRetry.add(target.serverUrl);
            continue;
          }
          markFailedForScope(target.serverUrl, scopeUserId, {
            ok: false,
            status: 503,
            error: 'account_storage_unavailable',
          });
          continue;
        }
        if (pruneUnrecoverable || targetBestEffort) {
          await clearRegisteredPushTarget(target.serverUrl, target.userId ?? null, target.token, guard).catch(() => {});
          continue;
        }
        markFailedForScope(target.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
        continue;
      }

      const useFastLockWait = targetBestEffort && allowBestEffortHistory && !isMandatoryLogoutPending;
      const lockWaitMs = useFastLockWait
        ? BEST_EFFORT_LOCK_WAIT_MS
        : Math.max(50, strictLockDeadline - Date.now());
      const lockRes = await runWithPushTargetLockWithTimeout(target.serverUrl, target.token, lockWaitMs, async () => {
        if (shouldAbort()) return;
        const res = await performPushUnregisterWithCredentials({
          serverUrl: target.serverUrl,
          token: target.token,
          unregisterToken,
          candidateBearers,
          timeoutMs: fetchTimeoutMs,
          shouldAbort,
        });
        if (shouldAbort()) return;

        if (!res || !res.ok) {
          if ((pruneUnrecoverable || targetBestEffort) && res && (res.status === 401 || res.status === 403 || res.status === 404)) {
            if (credsUnavailable && candidateBearers.length === 0) {
              if (allowBestEffortHistory && !isMandatoryLogoutPending) {
                await recordPendingPushUnregister({
                  cleanupKind: 'history',
                  registrationGeneration: guard.maxGeneration,
                  ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
                  serverUrl: target.serverUrl,
                  userId: scopeUserId,
                  token: target.token,
                  platform: target.platform,
                  unregisterToken,
                  apiKey: null,
                  revokeKeyId: null,
                  pushUnregistered: false,
                  keyRevoked: true,
                }).catch(() => {});
                serversNeedingHistoryRetry.add(target.serverUrl);
              } else {
                markFailedForScope(target.serverUrl, scopeUserId, {
                  ok: false,
                  status: 503,
                  error: 'account_storage_unavailable',
                });
              }
              return;
            }
            await clearRegisteredPushTarget(target.serverUrl, target.userId ?? null, target.token, guard).catch(() => {});
            return;
          }
          if (targetBestEffort && (bearerKey || unregisterToken || useFastLockWait)) {
            const recCleanupKind = allowBestEffortHistory && !isMandatoryLogoutPending ? 'history' : 'logout_revoke';
            await recordPendingPushUnregister({
              cleanupKind: recCleanupKind,
              registrationGeneration: guard.maxGeneration,
              ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
              serverUrl: target.serverUrl,
              userId: scopeUserId,
              token: target.token,
              platform: target.platform,
              unregisterToken,
              apiKey: recCleanupKind === 'history' ? null : bearerKey,
              revokeKeyId: isMandatoryLogoutPending ? (target.revokeKeyId ?? null) : null,
              pushUnregistered: false,
              keyRevoked: isMandatoryLogoutPending ? (!target.revokeKeyId || target.keyRevoked === true) : true,
            }).catch(() => {});
            if (allowBestEffortHistory && !isMandatoryLogoutPending) {
              serversNeedingHistoryRetry.add(target.serverUrl);
              return;
            }
          }
          markFailedForScope(target.serverUrl, scopeUserId, {
            ok: false,
            status: res?.status ?? 0,
            error: 'push_unregister_failed',
          });
          return;
        }

        await markPendingPushUnregistered(target.serverUrl, scopeUserId, target.token, guard);
        keyEntry.pushDone = true;
      });
      if (shouldAbort()) return abortedResult;
      if (!lockRes.acquired) {
        if (useFastLockWait) {
          await recordPendingPushUnregister({
            cleanupKind: 'history',
            registrationGeneration: guard.maxGeneration,
            ...(guard.maxConfirmedSeq !== undefined ? { registrationConfirmedSeq: guard.maxConfirmedSeq } : {}),
            serverUrl: target.serverUrl,
            userId: scopeUserId,
            token: target.token,
            platform: target.platform,
            unregisterToken,
            apiKey: null,
            revokeKeyId: null,
            pushUnregistered: false,
            keyRevoked: true,
          }).catch(() => {});
          serversNeedingHistoryRetry.add(target.serverUrl);
        } else {
          markFailedForScope(target.serverUrl, scopeUserId, {
            ok: false,
            status: 504,
            error: 'push_cleanup_timeout',
          });
        }
      }
    }
  }

  // Pass 3: Revoke departing API keys ONLY after all token unregisters for that account succeeded.
  if (shouldAbort()) return abortedResult;
  const persistDeferredKeyRevoke = async (
    target: (typeof targets)[number],
    scopeUserId: string | null,
    bearerKey: string | null,
    pushDone: boolean,
  ) => {
    if (shouldAbort()) return;
    if (!pushDone || !target.revokeKeyId || target.keyRevoked) return;
    await recordPendingPushUnregister({
      cleanupKind: 'logout_revoke',
      serverUrl: target.serverUrl,
      userId: scopeUserId,
      token: target.token,
      platform: target.platform,
      unregisterToken: target.unregisterToken,
      apiKey: bearerKey,
      revokeKeyId: target.revokeKeyId,
      pushUnregistered: true,
      keyRevoked: false,
    });
  };
  for (const { target, bearerKey, candidateBearers, credentialsUnavailable, pushDone } of resolvedKeysByTarget) {
    if (shouldAbort()) return abortedResult;
    const scopeUserId = target.userId ?? options?.fromUserId ?? null;
    if (!target.revokeKeyId || target.keyRevoked) continue;
    if (hasScopeFailure(target.serverUrl, scopeUserId)) {
      await persistDeferredKeyRevoke(target, scopeUserId, bearerKey, pushDone);
      continue;
    }
    if (candidateBearers.length === 0) {
      if (credentialsUnavailable) {
        await persistDeferredKeyRevoke(target, scopeUserId, null, pushDone);
        markFailedForScope(target.serverUrl, scopeUserId, { ok: false, status: 503, error: 'account_storage_unavailable' });
        continue;
      }
      if (pruneUnrecoverable) {
        await markPendingKeyRevoked(
          target.serverUrl,
          scopeUserId,
          target.token,
          target.revokeKeyId,
        ).catch(() => {});
        continue;
      }
      await persistDeferredKeyRevoke(target, scopeUserId, null, pushDone);
      markFailedForScope(target.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
      continue;
    }

    let revokeRes: Response | null = null;
    for (const candidateBearer of candidateBearers) {
      if (shouldAbort()) return abortedResult;
      revokeRes = await fetchWithTimeout(
        `${target.serverUrl}/api/auth/user/me/keys/${encodeURIComponent(target.revokeKeyId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${candidateBearer}` },
        },
        fetchTimeoutMs,
      );
      if (shouldAbort()) return abortedResult;
      if (revokeRes && revokeRes.ok) break;
      if (!revokeRes || (revokeRes.status !== 401 && revokeRes.status !== 403 && revokeRes.status !== 404)) {
        break;
      }
    }
    if (shouldAbort()) return abortedResult;

    if (!revokeRes || !revokeRes.ok) {
      if (pruneUnrecoverable && revokeRes && (revokeRes.status === 401 || revokeRes.status === 403 || revokeRes.status === 404)) {
        await markPendingKeyRevoked(
          target.serverUrl,
          scopeUserId,
          target.token,
          target.revokeKeyId,
        );
        continue;
      }
      await persistDeferredKeyRevoke(target, scopeUserId, bearerKey, pushDone);
      markFailedForScope(target.serverUrl, scopeUserId, {
        ok: false,
        status: revokeRes?.status ?? 0,
        error: 'key_revoke_failed',
      });
      continue;
    }

    await markPendingKeyRevoked(
      target.serverUrl,
      scopeUserId,
      target.token,
      target.revokeKeyId,
    );
  }

  if (shouldAbort()) return abortedResult;
  for (const srv of serversNeedingHistoryRetry) {
    scheduleBackgroundHistoryRetry(srv, 0, expectedEpoch);
  }

  if (deferredConfirmedFailure) {
    return deferredConfirmedFailure;
  }
  return { ok: true };
}
