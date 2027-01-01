/**
 * User-visible push notification dispatcher for reverse mobile actions (`push_tap`).
 * Reuses existing APNs, FCM, JPush, and SSE push-stream primitives from `push.ts`
 * and `global-task-hub.ts` without duplicating credential or transport logic.
 */

import {
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_PLATFORM,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
  type MobileAssistantAction,
} from '../../../shared/mobile-assistant-actions.js';
import {
  APNS_MAX_PAYLOAD_BYTES,
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
  PUSH_PLATFORM_IOS,
} from '../../../shared/push-notifications.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import {
  PushError,
  isValidApnsDeviceToken,
  normalizeOriginUrl,
  sendApnsAlertPayload,
  sendFcmDataOnly,
  sendJpush,
  type PushPayload,
} from '../routes/push.js';
import logger from '../util/logger.js';
import { globalTaskHub } from './global-task-hub.js';

export interface MobileAssistantActionPushParams {
  db: Database;
  env: Env;
  userId: string;
  action: MobileAssistantAction;
}

export interface MobileAssistantActionPushSummary {
  sseSent: boolean;
  apnsSent: number;
  fcmSent: number;
  jpushSent: number;
  errors: number;
  targetedDeviceMissingToken?: boolean;
}

function buildActionPushData(
  action: MobileAssistantAction,
  serverOrigin?: string,
): Record<string, string> {
  return {
    type: MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
    actionId: action.id,
    actionType: action.actionType,
    title: action.title,
    body: action.body,
    expiresAt: String(Math.trunc(action.expiresAt)),
    ...(action.deviceId ? { deviceId: action.deviceId } : {}),
    ...(action.tag ? { tag: action.tag } : {}),
    ...(serverOrigin ? { serverOrigin } : {}),
  };
}

export function buildMobileAssistantActionApnsBody(
  action: MobileAssistantAction,
  serverOrigin?: string,
): string {
  const data = buildActionPushData(action, serverOrigin);
  const body = JSON.stringify({
    aps: {
      alert: {
        title: action.title,
        ...(action.body ? { body: action.body } : {}),
      },
      sound: 'default',
      category: MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
      ...(action.tag ? { 'thread-id': action.tag } : {}),
    },
    ...data,
  });
  if (Buffer.byteLength(body, 'utf8') <= APNS_MAX_PAYLOAD_BYTES) {
    return body;
  }
  return JSON.stringify({
    aps: {
      alert: {
        title: action.title.slice(0, 64),
      },
      sound: 'default',
      category: MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
    },
    type: MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
    actionId: action.id,
    actionType: action.actionType,
    expiresAt: String(Math.trunc(action.expiresAt)),
    ...(action.deviceId ? { deviceId: action.deviceId } : {}),
    ...(serverOrigin ? { serverOrigin } : {}),
  });
}

export async function dispatchMobileAssistantActionPush(
  params: MobileAssistantActionPushParams,
): Promise<MobileAssistantActionPushSummary> {
  const { db, env, userId, action } = params;
  const summary: MobileAssistantActionPushSummary = {
    sseSent: false,
    apnsSent: 0,
    fcmSent: 0,
    jpushSent: 0,
    errors: 0,
  };

  const serverOrigin = normalizeOriginUrl(env.SERVER_URL);
  const data = buildActionPushData(action, serverOrigin);

  // Channel 1: cluster-wide SSE push stream. Targeted actions only deliver to
  // matching device-bound SSE subscriptions (never broadcast to the account).
  if (!action.deviceId || globalTaskHub.hasPushStreamTargetForDevice(userId, action.deviceId)) {
    try {
      await globalTaskHub.notifyPushStream(db, {
        userId,
        eventId: `maact_${action.id}`,
        title: action.title,
        body: action.body,
        data,
        ts: Date.now(),
      });
      summary.sseSent = true;
    } catch (err) {
      logger.debug(
        { userId, actionId: action.id, err: err instanceof Error ? err.message : err },
        'Mobile assistant action SSE push failed',
      );
    }
  }

  // Resolve target device push token if a specific deviceId was targeted.
  let targetedPlatform: string | null = null;
  let targetedToken: string | null = null;
  let targetedBundleId: string | undefined;
  if (action.deviceId) {
    const dev = await db.queryOne<{
      platform: string;
      push_token: string | null;
      push_bundle_id: string | null;
    }>(
      `SELECT platform, push_token, push_bundle_id
         FROM mobile_assistant_devices
        WHERE user_id = $1 AND device_id = $2`,
      [userId, action.deviceId],
    );
    if (dev) {
      targetedPlatform = dev.platform;
      const trimmed = dev.push_token?.trim() ?? '';
      if (trimmed && trimmed.length <= MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) {
        targetedToken = trimmed;
      }
      targetedBundleId = dev.push_bundle_id?.trim() || undefined;
    }
  }

  const hasApns = Boolean(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
  const hasFcm = Boolean(env.FCM_SERVICE_ACCOUNT_JSON?.trim());
  const hasJpush = Boolean(env.JPUSH_APP_KEY?.trim() && env.JPUSH_MASTER_SECRET?.trim());

  const tokenRows = await db.query<{ token: string; platform: string }>(
    `SELECT token, platform
       FROM push_tokens
      WHERE user_id = $1 AND platform IN ($2, $3, $4)`,
    [userId, PUSH_PLATFORM_IOS, PUSH_PLATFORM_ANDROID_FCM, PUSH_PLATFORM_ANDROID_JPUSH],
  );

  const iosTokens = new Set<string>();
  const fcmTokens = new Set<string>();
  const jpushTokens = new Set<string>();

  if (action.deviceId) {
    // Strictly target only the specified device; never fall back to account-wide broadcast.
    if (targetedToken && targetedPlatform === PUSH_PLATFORM_IOS && isValidApnsDeviceToken(targetedToken)) {
      iosTokens.add(targetedToken);
    } else if (targetedToken && targetedPlatform === MOBILE_ASSISTANT_PLATFORM.ANDROID) {
      const matchingRow = tokenRows.find((r) => r.token.trim() === targetedToken);
      if (matchingRow?.platform === PUSH_PLATFORM_ANDROID_JPUSH) {
        jpushTokens.add(targetedToken);
      } else if (matchingRow?.platform === PUSH_PLATFORM_ANDROID_FCM) {
        fcmTokens.add(targetedToken);
      } else if (!hasFcm && hasJpush) {
        jpushTokens.add(targetedToken);
      } else {
        fcmTokens.add(targetedToken);
      }
    } else {
      summary.targetedDeviceMissingToken = true;
    }
  } else {
    for (const row of tokenRows) {
      const token = row.token.trim();
      if (!token || token.length > MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) continue;
      if (row.platform === PUSH_PLATFORM_IOS) {
        if (isValidApnsDeviceToken(token)) iosTokens.add(token);
      } else if (row.platform === PUSH_PLATFORM_ANDROID_FCM) {
        fcmTokens.add(token);
      } else if (row.platform === PUSH_PLATFORM_ANDROID_JPUSH) {
        jpushTokens.add(token);
      }
    }
  }

  const pushPayload: PushPayload = {
    userId,
    title: action.title,
    body: action.body,
    data,
    ...(action.tag ? { tag: action.tag } : {}),
  };

  if (hasApns && iosTokens.size > 0) {
    const apnsBody = buildMobileAssistantActionApnsBody(action, serverOrigin);
    for (const token of iosTokens) {
      try {
        await sendApnsAlertPayload(token, apnsBody, env, targetedBundleId);
        summary.apnsSent += 1;
      } catch (err) {
        summary.errors += 1;
        if (err instanceof PushError && err.unregistered) {
          await db.execute('DELETE FROM push_tokens WHERE token = $1', [token]).catch(() => undefined);
        }
        logger.debug(
          { userId, actionId: action.id, err: err instanceof Error ? err.message : err },
          'Mobile assistant action APNs push failed',
        );
      }
    }
  }

  if (hasFcm && fcmTokens.size > 0) {
    const remainingSec = Math.ceil((action.expiresAt - Date.now()) / 1000);
    for (const token of fcmTokens) {
      try {
        await sendFcmDataOnly(token, data, remainingSec, env.FCM_SERVICE_ACCOUNT_JSON!, env.FCM_PROJECT_ID);
        summary.fcmSent += 1;
      } catch (err) {
        summary.errors += 1;
        if (err instanceof PushError && err.unregistered) {
          await db.execute('DELETE FROM push_tokens WHERE token = $1', [token]).catch(() => undefined);
        }
        logger.debug(
          { userId, actionId: action.id, err: err instanceof Error ? err.message : err },
          'Mobile assistant action FCM push failed',
        );
      }
    }
  }

  if (hasJpush && jpushTokens.size > 0) {
    for (const token of jpushTokens) {
      try {
        await sendJpush(token, pushPayload, env.JPUSH_APP_KEY!, env.JPUSH_MASTER_SECRET!);
        summary.jpushSent += 1;
      } catch (err) {
        summary.errors += 1;
        if (err instanceof PushError && err.unregistered) {
          await db.execute('DELETE FROM push_tokens WHERE token = $1', [token]).catch(() => undefined);
        }
        logger.debug(
          { userId, actionId: action.id, err: err instanceof Error ? err.message : err },
          'Mobile assistant action JPush push failed',
        );
      }
    }
  }

  return summary;
}
