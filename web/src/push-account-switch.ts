import { getAuthKey } from './biometric-auth.js';
import { getSavedAccountCredentialsStatus } from './biometric-auth-v3.js';
import {
  clearNativePushReplyAuth,
  performLiveActivityUnregisterWithFence,
  stopAndroidBackgroundPushOnLogout,
} from './push-notifications.js';
import {
  clearPendingPushUnregister,
  clearRegisteredLiveActivityTarget,
  clearRegisteredPushTarget,
  getRegisteredLiveActivityTargetsWithStatus,
  getRegisteredPushTargetsWithStatus,
  isHistoryTargetSuperseded,
  markPendingKeyRevoked,
  markPendingPushUnregistered,
  recordPendingPushUnregister,
  runWithPushTargetLock,
  waitForInFlightPushRegistrations,
} from './push-token-registry.js';
import { raceWithTimeout } from './util/async-timeout.js';

const SWITCH_UNREGISTER_FETCH_TIMEOUT_MS = 5_000;
const BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS = 2_500;
const PUSH_PREP_DEADLINE_MS = 2_500;
const HISTORY_RETRY_DELAY_MS = 1_500;
const HISTORY_RETRY_MAX_DELAY_MS = 15_000;

export interface PushSwitchTeardownOptions {
  serverUrl?: string | null;
  fromUserId?: string | null;
  fromApiKey?: string | null;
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

const historyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
}): Promise<Response | null> {
  const { serverUrl, token, unregisterToken, candidateBearers, timeoutMs } = params;
  const endpoint = `${serverUrl}/api/push/unregister`;
  const primaryBearer = candidateBearers[0] ?? null;
  let lastRes: Response | null = null;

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
    if (lastRes && lastRes.ok) return lastRes;
    // Server /api/push/unregister prioritizes unregisterToken in body and rejects stale token
    // with 401/403 before inspecting Bearer. Fall back to Bearer-only for every same-owner key!
    if (!lastRes || (lastRes.status !== 401 && lastRes.status !== 403 && lastRes.status !== 404)) {
      return lastRes;
    }
  }

  // 2. Bearer-only attempts (skipping unregisterToken so server authenticates Authorization: Bearer)
  for (const bearer of candidateBearers) {
    const res = await fetchWithTimeout(endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token }),
    }, timeoutMs);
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

function scheduleBackgroundHistoryRetry(serverUrl: string, attempt = 0): void {
  if (!serverUrl || historyRetryTimers.has(serverUrl)) return;
  const delay = Math.min(HISTORY_RETRY_DELAY_MS * Math.max(1, attempt + 1), HISTORY_RETRY_MAX_DELAY_MS);
  const timer = setTimeout(() => {
    historyRetryTimers.delete(serverUrl);
    void drainPendingHistoryTargets(serverUrl, attempt);
  }, delay);
  historyRetryTimers.set(serverUrl, timer);
}

async function drainPendingHistoryTargets(serverUrl: string, attempt: number): Promise<void> {
  const timeoutMs = BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS;
  let hasRemainingTransient = false;

  const laStatus = await getRegisteredLiveActivityTargetsWithStatus(serverUrl).catch(() => ({
    targets: [],
    storageUnavailable: true,
  }));
  if (laStatus.storageUnavailable) hasRemainingTransient = true;
  const laTargets = laStatus.targets.filter((t) => t.cleanupKind === 'history');
  for (const laTarget of laTargets) {
    await runWithPushTargetLock(laTarget.serverUrl, laTarget.token, async () => {
      if (await isHistoryTargetSuperseded('live_activity', laTarget)) {
        await clearPendingPushUnregister(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token, 'live_activity', {
          cleanupKind: 'history',
          maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
          recordedBeforeAt: laTarget.updatedAt,
        }).catch(() => {});
        return;
      }
      const scopeUserId = laTarget.userId ?? null;
      const { candidateBearers, storageUnavailable } = await resolveCandidateBearersWithStatus(
        laTarget.serverUrl,
        scopeUserId,
        [laTarget.apiKey],
      );
      if (candidateBearers.length === 0) {
        if (storageUnavailable) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, scopeUserId, laTarget.token, {
          maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
          recordedBeforeAt: laTarget.updatedAt,
        }).catch(() => {});
        return;
      }
      let settled = false;
      let unrecoverable = false;
      for (const bearerKey of candidateBearers) {
        const outcome = await performLiveActivityUnregisterWithFence({
          serverUrl: laTarget.serverUrl,
          userId: scopeUserId,
          token: laTarget.token,
          tokenKind: laTarget.tokenKind,
          bearerKey,
        });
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
      if (settled || unrecoverable) {
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, scopeUserId, laTarget.token, {
          maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
          recordedBeforeAt: laTarget.updatedAt,
        }).catch(() => {});
      } else {
        hasRemainingTransient = true;
      }
    });
  }

  const pushStatus = await getRegisteredPushTargetsWithStatus(serverUrl).catch(() => ({
    targets: [],
    storageUnavailable: true,
  }));
  if (pushStatus.storageUnavailable) hasRemainingTransient = true;
  const pushTargets = pushStatus.targets.filter((t) => t.cleanupKind === 'history' && !t.pushUnregistered && t.token);
  for (const target of pushTargets) {
    await runWithPushTargetLock(target.serverUrl, target.token, async () => {
      if (await isHistoryTargetSuperseded('push', target)) {
        await clearPendingPushUnregister(target.serverUrl, target.userId ?? null, target.token, 'push', {
          cleanupKind: 'history',
          maxGeneration: target.registrationGeneration ?? target.generation,
          recordedBeforeAt: target.updatedAt,
        }).catch(() => {});
        return;
      }
      const scopeUserId = target.userId ?? null;
      const { candidateBearers, storageUnavailable } = await resolveCandidateBearersWithStatus(
        target.serverUrl,
        scopeUserId,
        [target.apiKey],
      );
      const unregisterToken = target.unregisterToken?.trim() || null;
      if (!unregisterToken && candidateBearers.length === 0) {
        if (storageUnavailable) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredPushTarget(target.serverUrl, scopeUserId, target.token, {
          maxGeneration: target.registrationGeneration ?? target.generation,
          recordedBeforeAt: target.updatedAt,
        }).catch(() => {});
        return;
      }
      const res = await performPushUnregisterWithCredentials({
        serverUrl: target.serverUrl,
        token: target.token,
        unregisterToken,
        candidateBearers,
        timeoutMs,
      });
      if (res && res.ok) {
        await markPendingPushUnregistered(target.serverUrl, scopeUserId, target.token, {
          maxGeneration: target.registrationGeneration ?? target.generation,
          recordedBeforeAt: target.updatedAt,
        }).catch(() => {});
      } else if (res && (res.status === 401 || res.status === 403 || res.status === 404)) {
        if (storageUnavailable && candidateBearers.length === 0) {
          hasRemainingTransient = true;
          return;
        }
        await clearRegisteredPushTarget(target.serverUrl, scopeUserId, target.token, {
          maxGeneration: target.registrationGeneration ?? target.generation,
          recordedBeforeAt: target.updatedAt,
        }).catch(() => {});
      } else {
        hasRemainingTransient = true;
      }
    });
  }

  if (hasRemainingTransient && attempt < 4) {
    scheduleBackgroundHistoryRetry(serverUrl, attempt + 1);
  }
}

export function resetHistoryPushRetryTimersForTests(): void {
  for (const timer of historyRetryTimers.values()) {
    clearTimeout(timer);
  }
  historyRetryTimers.clear();
}

export async function drainPendingHistoryTargetsForTests(serverUrl: string): Promise<void> {
  await drainPendingHistoryTargets(serverUrl, 0);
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
  const bestEffortCleanup = !options?.requireConfirmed;
  const allowBestEffortHistory = bestEffortCleanup || options?.historyCleanupMode === 'best_effort';
  const pruneUnrecoverable = bestEffortCleanup || Boolean(options?.pruneUnrecoverable);
  const fetchTimeoutMs = bestEffortCleanup
    ? BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS
    : SWITCH_UNREGISTER_FETCH_TIMEOUT_MS;

  const prepCompleted = await raceWithTimeout(
    Promise.allSettled([
      stopAndroidBackgroundPushOnLogout(),
      clearNativePushReplyAuth(),
    ]).then(() => waitForInFlightPushRegistrations(PUSH_PREP_DEADLINE_MS)).then(() => true),
    PUSH_PREP_DEADLINE_MS,
    () => false,
  );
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
  if (laStatus.storageUnavailable) {
    if (allowBestEffortHistory && options?.serverUrl) {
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
    const scopeUserId = laTarget.userId ?? options?.fromUserId ?? null;
    const isMandatoryLogoutPending = laTarget.cleanupKind === 'logout_revoke';
    const targetBestEffort = bestEffortCleanup || (allowBestEffortHistory && !isMandatoryLogoutPending);
    const guard = {
      maxGeneration: laTarget.registrationGeneration ?? laTarget.generation,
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
    const bearerKey = candidateBearers[0] ?? null;

    if (!bearerKey) {
      if (credsUnavailable) {
        if (targetBestEffort && allowBestEffortHistory && !isMandatoryLogoutPending) {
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

    await runWithPushTargetLock(laTarget.serverUrl, laTarget.token, async () => {
      let lastOutcome: { ok: boolean; status?: number; error?: string } = { ok: false };
      for (const candidateBearer of candidateBearers) {
        lastOutcome = await performLiveActivityUnregisterWithFence({
          serverUrl: laTarget.serverUrl,
          userId: scopeUserId,
          token: laTarget.token,
          tokenKind: laTarget.tokenKind,
          bearerKey: candidateBearer,
        });
        if (lastOutcome.ok) break;
        if (lastOutcome.status !== 401 && lastOutcome.status !== 403 && lastOutcome.status !== 404) {
          break;
        }
      }

      if (!lastOutcome.ok) {
        if ((pruneUnrecoverable || targetBestEffort) && (lastOutcome.status === 401 || lastOutcome.status === 403 || lastOutcome.status === 404)) {
          if (credsUnavailable) {
            if (allowBestEffortHistory && !isMandatoryLogoutPending) serversNeedingHistoryRetry.add(laTarget.serverUrl);
            else markFailedForScope(laTarget.serverUrl, scopeUserId, { ok: false, status: 503, error: 'account_storage_unavailable' });
            return;
          }
          await clearRegisteredLiveActivityTarget(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token, guard).catch(() => {});
          return;
        }
        if (targetBestEffort) {
          await recordPendingPushUnregister({
            targetKind: 'live_activity',
            cleanupKind: bestEffortCleanup && !allowBestEffortHistory ? 'logout_revoke' : 'history',
            registrationGeneration: guard.maxGeneration,
            liveActivityTokenKind: laTarget.tokenKind,
            bundleId: laTarget.bundleId ?? null,
            serverUrl: laTarget.serverUrl,
            userId: scopeUserId,
            token: laTarget.token,
            platform: 'ios',
            apiKey: bearerKey,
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
  }

  // Pass 2: Unregister all standard APNs/FCM/JPush device tokens before revoking keys.
  const pushStatus = await getRegisteredPushTargetsWithStatus(options?.serverUrl, options?.fromUserId);
  if (pushStatus.storageUnavailable) {
    if (allowBestEffortHistory && options?.serverUrl) {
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
    const scopeUserId = target.userId ?? options?.fromUserId ?? null;
    const isMandatoryLogoutPending = target.cleanupKind === 'logout_revoke' || Boolean(target.revokeKeyId);
    const targetBestEffort = bestEffortCleanup || (allowBestEffortHistory && !isMandatoryLogoutPending);
    const guard = {
      maxGeneration: target.registrationGeneration ?? target.generation,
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

      await runWithPushTargetLock(target.serverUrl, target.token, async () => {
        const res = await performPushUnregisterWithCredentials({
          serverUrl: target.serverUrl,
          token: target.token,
          unregisterToken,
          candidateBearers,
          timeoutMs: fetchTimeoutMs,
        });

        if (!res || !res.ok) {
          if ((pruneUnrecoverable || targetBestEffort) && res && (res.status === 401 || res.status === 403 || res.status === 404)) {
            if (credsUnavailable && candidateBearers.length === 0) {
              if (allowBestEffortHistory && !isMandatoryLogoutPending) {
                await recordPendingPushUnregister({
                  cleanupKind: 'history',
                  registrationGeneration: guard.maxGeneration,
                  serverUrl: target.serverUrl,
                  userId: scopeUserId,
                  token: target.token,
                  platform: target.platform,
                  unregisterToken,
                  apiKey: bearerKey,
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
          if (targetBestEffort && (bearerKey || unregisterToken)) {
            await recordPendingPushUnregister({
              cleanupKind: allowBestEffortHistory && !isMandatoryLogoutPending ? 'history' : 'logout_revoke',
              registrationGeneration: guard.maxGeneration,
              serverUrl: target.serverUrl,
              userId: scopeUserId,
              token: target.token,
              platform: target.platform,
              unregisterToken,
              apiKey: bearerKey,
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
    }
  }

  // Pass 3: Revoke departing API keys ONLY after all token unregisters for that account succeeded.
  const persistDeferredKeyRevoke = async (
    target: (typeof targets)[number],
    scopeUserId: string | null,
    bearerKey: string | null,
    pushDone: boolean,
  ) => {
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
      revokeRes = await fetchWithTimeout(
        `${target.serverUrl}/api/auth/user/me/keys/${encodeURIComponent(target.revokeKeyId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${candidateBearer}` },
        },
        fetchTimeoutMs,
      );
      if (revokeRes && revokeRes.ok) break;
      if (!revokeRes || (revokeRes.status !== 401 && revokeRes.status !== 403 && revokeRes.status !== 404)) {
        break;
      }
    }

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

  for (const srv of serversNeedingHistoryRetry) {
    scheduleBackgroundHistoryRetry(srv, 0);
  }

  if (deferredConfirmedFailure) {
    return deferredConfirmedFailure;
  }
  return { ok: true };
}
