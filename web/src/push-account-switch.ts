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

/**
 * Unified push teardown before switching or signing out of a native account:
 * 1. Bumps generation, removes APNs/FCM listeners, stops Android BackgroundPush,
 *    and awaits any in-flight POST /api/push/register request for the departing account.
 * 2. Reads both in-memory and durable storage targets (surviving WebView restarts).
 * 3. Unregisters each token with the departing account's Bearer key.
 * 4. Retains the persisted target when HTTP unregister fails so a retry still cleans it;
 *    when requireConfirmed=true, returns { ok: false } instead of silently continuing.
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
  const liveActivityTargets = await getRegisteredLiveActivityTargets(options?.serverUrl, options?.fromUserId);
  for (const laTarget of liveActivityTargets) {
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
      if (options?.requireConfirmed && !deferredConfirmedFailure) {
        deferredConfirmedFailure = { ok: false, error: 'missing_credentials' };
      }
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
    if (res && (res.ok || res.status === 404)) {
      await clearRegisteredLiveActivityTarget(
        laTarget.serverUrl,
        laTarget.userId ?? options?.fromUserId ?? null,
        laTarget.token,
      );
      continue;
    }
    if (options?.requireConfirmed && !deferredConfirmedFailure) {
      deferredConfirmedFailure = {
        ok: false,
        status: res?.status ?? 0,
        error: 'live_activity_unregister_failed',
      };
    }
  }

  const targets = await getRegisteredPushTargets(options?.serverUrl, options?.fromUserId);
  if (targets.length === 0) {
    return deferredConfirmedFailure ?? { ok: true };
  }

  for (const target of targets) {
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

    const unregisterToken = target.unregisterToken?.trim() || null;

    if (!target.pushUnregistered && target.token) {
      if (!unregisterToken && !bearerKey) {
        if (options?.requireConfirmed) {
          return { ok: false, error: 'missing_credentials' };
        }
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
        if (options?.requireConfirmed) {
          return {
            ok: false,
            status: res?.status ?? 0,
            error: 'push_unregister_failed',
          };
        }
        continue;
      }

      await markPendingPushUnregistered(target.serverUrl, target.userId ?? options?.fromUserId ?? null, target.token);
    }

    if (target.revokeKeyId && !target.keyRevoked) {
      if (!bearerKey) {
        if (options?.requireConfirmed) {
          return { ok: false, error: 'missing_credentials' };
        }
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
        if (options?.requireConfirmed) {
          return {
            ok: false,
            status: revokeRes?.status ?? 0,
            error: 'key_revoke_failed',
          };
        }
        continue;
      }

      await markPendingKeyRevoked(
        target.serverUrl,
        target.userId ?? options?.fromUserId ?? null,
        target.token,
        target.revokeKeyId,
      );
    }
  }

  return deferredConfirmedFailure ?? { ok: true };
}
