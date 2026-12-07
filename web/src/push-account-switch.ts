import { LIVE_ACTIVITY_UNREGISTER_PATH } from '@shared/push-notifications.js';
import { getAuthKey } from './biometric-auth.js';
import { getSavedAccountCredentials } from './biometric-auth-v3.js';
import { clearNativePushReplyAuth, stopAndroidBackgroundPushOnLogout } from './push-notifications.js';
import {
  clearRegisteredLiveActivityTarget,
  getRegisteredLiveActivityTargets,
  getRegisteredPushTargets,
  markPendingKeyRevoked,
  markPendingPushUnregistered,
  recordPendingPushUnregister,
  recordRegisteredLiveActivityTarget,
  waitForInFlightPushRegistrations,
} from './push-token-registry.js';

export interface PushSwitchTeardownOptions {
  serverUrl?: string | null;
  fromUserId?: string | null;
  fromApiKey?: string | null;
  requireConfirmed?: boolean;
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
      markFailedForScope(laTarget.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
      continue;
    }
    let res: Response | null = null;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
      try {
        res = await fetch(`${laTarget.serverUrl}${LIVE_ACTIVITY_UNREGISTER_PATH}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${bearerKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            token: laTarget.token,
            tokenKind: laTarget.tokenKind,
          }),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } catch {
      res = null;
    }
    if (!res || (!res.ok && res.status !== 404)) {
      markFailedForScope(laTarget.serverUrl, scopeUserId, {
        ok: false,
        status: res?.status ?? 0,
        error: 'live_activity_unregister_failed',
      });
      continue;
    }
    // If the prior POST /register timed out mid-flight without server ACK, DELETE 200 cannot prove
    // the late POST will not commit on the server afterward; retain for retry on confirmed teardown.
    if (res.ok && laTarget.registerUnsettled === true) {
      await recordRegisteredLiveActivityTarget({
        ...laTarget,
        apiKey: bearerKey,
        userId: scopeUserId,
        registerUnsettled: false,
      });
      markFailedForScope(laTarget.serverUrl, scopeUserId, {
        ok: false,
        error: 'live_activity_register_unconfirmed',
      });
      continue;
    }
    await clearRegisteredLiveActivityTarget(
      laTarget.serverUrl,
      scopeUserId,
      laTarget.token,
    );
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
        markFailedForScope(target.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
        continue;
      }

      let res: Response | null = null;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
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
      await persistDeferredKeyRevoke(target, scopeUserId, null, pushDone);
      markFailedForScope(target.serverUrl, scopeUserId, { ok: false, error: 'missing_credentials' });
      continue;
    }
    let revokeRes: Response | null = null;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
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
