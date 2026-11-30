import { stopAndroidBackgroundPushOnLogout } from './push-notifications.js';
import { takeRegisteredPushTarget } from './push-token-registry.js';

/**
 * Unregisters any previously bound device push token for the departing account,
 * cancels active APNs/FCM listeners, and stops Android BackgroundPush before switching.
 */
export async function preparePushNotificationsForAccountSwitch(): Promise<void> {
  const target = takeRegisteredPushTarget();
  await stopAndroidBackgroundPushOnLogout().catch(() => {});
  if (!target) return;
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2000) : null;
    try {
      await fetch(`${target.serverUrl}/api/push/unregister`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${target.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: target.token }),
        ...(controller ? { signal: controller.signal } : {}),
      }).catch(() => {});
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    // Unregister is best-effort and must not block account switching offline
  }
}
