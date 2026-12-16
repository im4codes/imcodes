import { getAuthKey } from './biometric-auth.js';
import { getSavedAccountCredentials } from './biometric-auth-v3.js';
import {
  clearNativePushReplyAuth,
  performLiveActivityUnregisterWithFence,
  stopAndroidBackgroundPushOnLogout,
} from './push-notifications.js';
import {
  clearRegisteredLiveActivityTarget,
  clearRegisteredPushTarget,
  getRegisteredLiveActivityTargets,
  getRegisteredPushTargets,
  markPendingKeyRevoked,
  markPendingPushUnregistered,
  recordPendingPushUnregister,
  waitForInFlightPushRegistrations,
} from './push-token-registry.js';

const SWITCH_UNREGISTER_FETCH_TIMEOUT_MS = 5_000;
const BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS = 2_500;

export interface PushSwitchTeardownOptions {
  serverUrl?: string | null;
  fromUserId?: string | null;
  fromApiKey?: string | null;
  requireConfirmed?: boolean;
  /** Prune unrecoverable zombies (no credentials or 401/403/404) without blocking login when confirmed cleanup checks recoverable pending actions. */
  pruneUnrecoverable?: boolean;
}

export interface PushSwitchTeardownResult {
  ok: boolean;
  status?: number;
  error?: string;
}

function userFailureKey(serverUrl: string, userId?: string | null): string {
  return `${serverUrl}|${userId ?? ''}`;
}

/**
 * Unified push teardown before switching or signing out of a native account:
 * 1. Bumps generation, removes APNs/FCM listeners, stops Android BackgroundPush,
 *    and awaits any in-flight registration requests (bounded) for the departing account.
 * 2. Reads both in-memory and durable storage targets (surviving WebView restarts).
 * 3. Unregisters ALL push + Live Activity tokens BEFORE revoking any account keys,
 *    preserving credentials whenever any unregister fails or has an uncertain register outcome.
 */
export async function preparePushNotificationsForAccountSwitch(
  options?: PushSwitchTeardownOptions,
): Promise<PushSwitchTeardownResult> {
  const bestEffortCleanup = !options?.requireConfirmed;
  const pruneUnrecoverable = bestEffortCleanup || Boolean(options?.pruneUnrecoverable);
  const fetchTimeoutMs = bestEffortCleanup
    ? BEST_EFFORT_UNREGISTER_FETCH_TIMEOUT_MS
    : SWITCH_UNREGISTER_FETCH_TIMEOUT_MS;
  await Promise.allSettled([
    stopAndroidBackgroundPushOnLogout(),
    clearNativePushReplyAuth(),
  ]);
  await waitForInFlightPushRegistrations();

  let deferredConfirmedFailure: PushSwitchTeardownResult | null = null;
  const failedUserKeys = new Set<string>();
  const failedServersAnyUser = new Set<string>();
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
  const liveActivityTargets = await getRegisteredLiveActivityTargets(options?.serverUrl, options?.fromUserId);
  for (const laTarget of liveActivityTargets) {
    const scopeUserId = laTarget.userId ?? options?.fromUserId ?? null;
    const saved = laTarget.userId
      ? await getSavedAccountCredentials(laTarget.serverUrl, laTarget.userId).catch(() => null)
      : null;
    const sameUserFromKey = (!laTarget.userId || laTarget.userId === options?.fromUserId)
      ? options?.fromApiKey?.trim()
      : null;
    const bearerKey = sameUserFromKey
      || laTarget.apiKey?.trim()
      || saved?.apiKey?.trim()
      || (!laTarget.userId ? (await getAuthKey(laTarget.serverUrl).catch(() => null))?.trim() : null)
      || null;
    if (!bearerKey) {
      if (pruneUnrecoverable) {
        // Historical entry lacks any recoverable credential on disk — clear it so it never poisons future logins/switches.
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token).catch(() => {});
        continue;
      }
      markFailedForScope(laTarget.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
      continue;
    }
    const outcome = await performLiveActivityUnregisterWithFence({
      serverUrl: laTarget.serverUrl,
      userId: scopeUserId,
      token: laTarget.token,
      tokenKind: laTarget.tokenKind,
      bearerKey,
    });
    if (!outcome.ok) {
      if (pruneUnrecoverable && (outcome.status === 401 || outcome.status === 403)) {
        await clearRegisteredLiveActivityTarget(laTarget.serverUrl, laTarget.userId ?? null, laTarget.token).catch(() => {});
        continue;
      }
      if (bestEffortCleanup) {
        await recordPendingPushUnregister({
          targetKind: 'live_activity',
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
      }
      markFailedForScope(laTarget.serverUrl, scopeUserId, outcome);
    }
  }

  // Pass 2: Unregister all standard APNs/FCM/JPush device tokens before revoking keys.
  const targets = await getRegisteredPushTargets(options?.serverUrl, options?.fromUserId);
  const resolvedKeysByTarget: Array<{ target: (typeof targets)[number]; bearerKey: string | null; pushDone: boolean }> = [];
  for (const target of targets) {
    const scopeUserId = target.userId ?? options?.fromUserId ?? null;
    const saved = target.userId
      ? await getSavedAccountCredentials(target.serverUrl, target.userId).catch(() => null)
      : null;
    const sameUserFromKey = (!target.userId || target.userId === options?.fromUserId)
      ? options?.fromApiKey?.trim()
      : null;
    const bearerKey = sameUserFromKey
      || target.apiKey?.trim()
      || saved?.apiKey?.trim()
      || (!target.userId ? (await getAuthKey(target.serverUrl).catch(() => null))?.trim() : null)
      || null;
    const keyEntry = { target, bearerKey, pushDone: target.pushUnregistered === true || !target.token };
    resolvedKeysByTarget.push(keyEntry);

    const unregisterToken = target.unregisterToken?.trim() || null;
    if (!target.pushUnregistered && target.token) {
      if (!unregisterToken && !bearerKey) {
        if (pruneUnrecoverable) {
          await clearRegisteredPushTarget(target.serverUrl, target.userId ?? null, target.token).catch(() => {});
          continue;
        }
        markFailedForScope(target.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
        continue;
      }

      let res: Response | null = null;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), fetchTimeoutMs) : null;
        try {
          res = await fetch(`${target.serverUrl}/api/push/unregister`, {
            method: 'DELETE',
            headers: {
              ...(bearerKey ? { Authorization: `Bearer ${bearerKey}` } : {}),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              token: target.token,
              ...(unregisterToken ? { unregisterToken } : {}),
            }),
            ...(controller ? { signal: controller.signal } : {}),
          });
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      } catch {
        res = null;
      }

      if (!res || !res.ok) {
        if (pruneUnrecoverable && res && (res.status === 401 || res.status === 403 || res.status === 404)) {
          await clearRegisteredPushTarget(target.serverUrl, target.userId ?? null, target.token).catch(() => {});
          continue;
        }
        if (bestEffortCleanup && (bearerKey || unregisterToken)) {
          await recordPendingPushUnregister({
            serverUrl: target.serverUrl,
            userId: scopeUserId,
            token: target.token,
            platform: target.platform,
            unregisterToken,
            apiKey: bearerKey,
            revokeKeyId: target.revokeKeyId ?? null,
            pushUnregistered: false,
            keyRevoked: !target.revokeKeyId || target.keyRevoked === true,
          }).catch(() => {});
        }
        markFailedForScope(target.serverUrl, scopeUserId, {
          ok: false,
          status: res?.status ?? 0,
          error: 'push_unregister_failed',
        });
        continue;
      }

      await markPendingPushUnregistered(target.serverUrl, scopeUserId, target.token);
      keyEntry.pushDone = true;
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
  for (const { target, bearerKey, pushDone } of resolvedKeysByTarget) {
    const scopeUserId = target.userId ?? options?.fromUserId ?? null;
    if (!target.revokeKeyId || target.keyRevoked) continue;
    if (hasScopeFailure(target.serverUrl, scopeUserId)) {
      await persistDeferredKeyRevoke(target, scopeUserId, bearerKey, pushDone);
      continue;
    }
    if (!bearerKey) {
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
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), fetchTimeoutMs) : null;
      try {
        revokeRes = await fetch(`${target.serverUrl}/api/auth/user/me/keys/${encodeURIComponent(target.revokeKeyId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${bearerKey}` },
          ...(controller ? { signal: controller.signal } : {}),
        });
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } catch {
      revokeRes = null;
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

  if (options?.requireConfirmed && deferredConfirmedFailure) {
    return deferredConfirmedFailure;
  }
  return { ok: true };
}
