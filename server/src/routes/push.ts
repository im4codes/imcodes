/**
 * Push notification device token management and dispatch.
 * POST /api/push/register — register device token
 * Dispatch: send push on session events (idle, notification, ask, error)
 *
 * iOS:                              APNs HTTP/2 with JWT auth
 * Android (International edition):  FCM HTTP v1 API
 * Android (Mainland China edition): JPush v3 REST API (aggregates the Huawei /
 *                                   Xiaomi / OPPO / vivo / Honor vendor channels)
 *
 * Push credentials live ONLY on the central server (app.im.codes). Self-hosted
 * servers detect "I have no push credentials configured" and relay everything
 * via POST /api/push/relay back to the central server.
 */
import { USER_STATUS, isUserStatusActive, userStatusDenialCode } from '../../../shared/user-status.js';
import { createHmac, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { timingSafeEqual, sha256Hex, signJwt, verifyJwt } from '../security/crypto.js';
import { requireAuth } from '../security/authorization.js';
import { loadUserAccess } from '../security/user-status.js';
import { MemoryRateLimiter } from '../ws/rate-limiter.js';
import { SignJWT, importPKCS8 } from 'jose';
import logger from '../util/logger.js';
import { mapWithConcurrency } from '../util/concurrency.js';
import { encodeAskQuestionEventIdFields } from '../util/ask-question-event-id.js';
import {
  PUSH_RELAY_ATTEMPT_TIMEOUT_MS,
  PUSH_RELAY_DEFAULT_BACKOFF_MS,
  PUSH_RELAY_LIVE_ACTIVITY_MAX_ATTEMPTS,
  PUSH_RELAY_MAX_ATTEMPTS,
  PUSH_TOKEN_DISPATCH_CONCURRENCY,
} from '../util/push-relay-config.js';
import {
  ASK_ANSWER_RESOLVED_MSG,
  resolveAskQuestionKey,
} from '../../../shared/ask-answer.js';
import {
  APNS_CATEGORY_ASK_QUESTION,
  APNS_CATEGORY_ASK_QUESTION_REPLY,
  APNS_MAX_PAYLOAD_BYTES,
  APNS_PUSH_TYPE_ALERT,
  APNS_PUSH_TYPE_BACKGROUND,
  APNS_PUSH_TYPE_LIVE_ACTIVITY,
  LIVE_ACTIVITY_APNS_TOPIC_SUFFIX,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  PUSH_DATA_QUESTION_EVENT_ID_FIELD,
  PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_PLATFORM_IOS,
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
  PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
  PUSH_RELAY_KIND_LIVE_ACTIVITY,
  PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
  PUSH_REPLY_ACTION_JWT_TYPE,
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  isLiveActivityTokenKind,
  isMandatorySecurityPush,
  isPushPlatform,
  isPushNotificationType,
  isPushTypeAllowedForPayload,
  isValidLiveActivityToken,
  LIVE_ACTIVITY_FENCE_TTL_MS,
  normalizeAndValidateLiveActivityBundleId,
  normalizeLiveActivityFencedOpIds,
  normalizeLiveActivityOpId,
  resolveEffectiveUserPushTypes,
  sanitizePushEnabledServerIds,
  isPushEnabledForServer,
  resolvePushPayloadServerId,
  shouldBypassServerPushMute,
  type LiveActivityApnsPayload,
  type PushPlatform,
  type PushNotificationType,
} from '../../../shared/push-notifications.js';
import {
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_PLATFORM,
  MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
  isMobileAssistantCommand,
  normalizeCommandId,
  normalizeDeviceId,
  type MobileAssistantCommand,
  type MobileAssistantPlatform,
} from '../../../shared/mobile-assistant.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '../../../shared/remote-desktop.js';
import {
  MAX_LIVE_ACTIVITY_ACTIVE_ITEMS,
  MAX_LIVE_ACTIVITY_LABEL_LENGTH,
  MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH,
  normalizeLiveActivityCount,
  sanitizeLiveActivityItem,
  sanitizeLiveActivityPendingAsk,
  type LiveActivityContentState,
} from '../../../shared/live-activity.js';
import {
  clearLiveActivityPendingStartForUser,
  dispatchLiveActivityForPushEvent,
  onLiveActivityUpdateTokenRegistered,
} from '../services/live-activity-push.js';
import { listAccessibleControlledMachines } from '../share/machine-access.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { PUSH_STREAM_KEEPALIVE_MS, PUSH_STREAM_MAX_BUFFERED_CHUNKS, pushStreamHub, type PushStreamCredential } from '../services/push-stream-hub.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
} from '../security/effective-team-membership.js';

export const pushRoutes = new Hono<{
  Bindings: Env;
  Variables: {
    userId: string;
    role: string;
    keyId?: string;
  };
}>();

const APNS_DEVICE_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const ASK_QUESTION_EVENT_ID_HASH_RE = /^qevt_[0-9a-f]{32}$/;
const PUSH_UNREGISTER_JWT_TYPE = 'push-unregister';
const PUSH_TOKEN_LATEST_ORDER_SQL = 'created_at DESC NULLS LAST, token ASC';
const PUSH_UNREGISTER_TOKEN_TTL_SECS = 365 * 24 * 3600;
const PUSH_REPLY_BINDING_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_TRACKED_REPLY_INVALIDATIONS = 10_000;
const pushReplyInvalidatedBeforeMs = new Map<string, number>();

export function normalizeOriginUrl(rawUrl: string | null | undefined): string | undefined {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).origin;
  } catch {
    return undefined;
  }
}

function parseValidRelayServerOrigin(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false };
    if (!parsed.origin || parsed.origin === 'null') return { ok: false };
    return { ok: true, value: parsed.origin };
  } catch {
    return { ok: false };
  }
}

export function invalidatePushReplyBindingsForUser(userId: string | null | undefined, nowMs = Date.now()): void {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return;
  const prev = pushReplyInvalidatedBeforeMs.get(trimmed) ?? 0;
  pushReplyInvalidatedBeforeMs.set(trimmed, Math.max(prev, nowMs));
  while (pushReplyInvalidatedBeforeMs.size > MAX_TRACKED_REPLY_INVALIDATIONS) {
    const oldest = pushReplyInvalidatedBeforeMs.keys().next().value;
    if (oldest === undefined) break;
    pushReplyInvalidatedBeforeMs.delete(oldest);
  }
}

function computePushReplyMac(
  signingKey: string,
  input: {
    userId: string;
    serverId: string;
    session: string;
    toolUseId: string;
    serverOrigin: string;
    iatMs: number;
  },
): string {
  const canonical = [
    PUSH_REPLY_ACTION_JWT_TYPE,
    input.userId,
    input.serverId,
    input.session,
    input.toolUseId,
    input.serverOrigin,
    String(input.iatMs),
  ].join('\0');
  return createHmac('sha256', signingKey).update(canonical).digest('hex').slice(0, 32);
}

export function signPushReplyBinding(
  signingKey: string,
  input: {
    userId: string;
    serverId: string;
    session: string;
    toolUseId: string;
    serverOrigin?: string;
    iatMs?: number;
  },
): string {
  const iatMs = typeof input.iatMs === 'number' && Number.isFinite(input.iatMs) ? Math.floor(input.iatMs) : Date.now();
  const serverOrigin = normalizeOriginUrl(input.serverOrigin) ?? '';
  const mac = computePushReplyMac(signingKey, {
    userId: input.userId,
    serverId: input.serverId,
    session: input.session,
    toolUseId: input.toolUseId,
    serverOrigin,
    iatMs,
  });
  return `${iatMs}.${mac}`;
}

export function verifyPushReplyBinding(
  token: string,
  signingKey: string,
  expected: {
    userId: string;
    serverId: string;
    session: string;
    toolUseId: string;
    serverOrigin?: string;
    apiKeyCreatedAtMs?: number | null;
    sessionsValidAfterMs?: number | null;
    nowMs?: number;
  },
): { ok: true; iatMs: number } | { ok: false; error: string } {
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return { ok: false, error: 'invalid_reply_binding' };
  const iatRaw = token.slice(0, dotIdx);
  const mac = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(iatRaw) || !/^[a-f0-9]{32}$/i.test(mac)) {
    return { ok: false, error: 'invalid_reply_binding' };
  }
  const iatMs = Number(iatRaw);
  const nowMs = expected.nowMs ?? Date.now();
  if (!Number.isFinite(iatMs) || iatMs > nowMs + 60_000 || nowMs - iatMs > PUSH_REPLY_BINDING_TTL_MS) {
    return { ok: false, error: 'notification_binding_expired' };
  }
  const serverOrigin = normalizeOriginUrl(expected.serverOrigin) ?? '';
  const expectedMac = computePushReplyMac(signingKey, {
    userId: expected.userId,
    serverId: expected.serverId,
    session: expected.session,
    toolUseId: expected.toolUseId,
    serverOrigin,
    iatMs,
  });
  if (!timingSafeEqual(mac.toLowerCase(), expectedMac)) {
    return { ok: false, error: 'invalid_reply_binding' };
  }
  const invalidatedBefore = pushReplyInvalidatedBeforeMs.get(expected.userId);
  if (invalidatedBefore !== undefined && iatMs <= invalidatedBefore) {
    return { ok: false, error: 'notification_binding_expired' };
  }
  if (typeof expected.apiKeyCreatedAtMs === 'number' && Number.isFinite(expected.apiKeyCreatedAtMs) && expected.apiKeyCreatedAtMs > iatMs) {
    return { ok: false, error: 'notification_binding_expired' };
  }
  if (typeof expected.sessionsValidAfterMs === 'number' && Number.isFinite(expected.sessionsValidAfterMs) && expected.sessionsValidAfterMs > iatMs) {
    return { ok: false, error: 'notification_binding_expired' };
  }
  return { ok: true, iatMs };
}
const pushRelayRateLimiter = new MemoryRateLimiter();
const PUSH_RELAY_RATE_LIMIT = 60;
const PUSH_RELAY_RATE_WINDOW_MS = 60_000;

export function isValidApnsDeviceToken(token: string): boolean {
  return APNS_DEVICE_TOKEN_RE.test(token);
}

async function checkPushStreamApiKeyState(
  db: Database,
  userId: string,
  keyId: string,
): Promise<{ ok: true; sessionEpoch: number } | { ok: false; status: 401 | 403; error: string }> {
  const access = await loadUserAccess(db, userId);
  if (!access) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  if (!isUserStatusActive(access.status)) {
    return { ok: false, status: 403, error: userStatusDenialCode(access.status) };
  }
  const row = await db.queryOne<{ id: string; scope?: string | null }>(
    `SELECT id, scope FROM api_keys
      WHERE id = $1 AND user_id = $2
        AND revoked_at IS NULL
        AND (grace_expires_at IS NULL OR grace_expires_at > $3)`,
    [keyId, userId, Date.now()],
  );
  if (!row || row.scope === 'bind_only') {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true, sessionEpoch: access.sessionsValidAfter };
}

// Auth required for register/preferences/stream; /unregister verifies either active auth,
// a scoped push-unregister credential issued at registration, or proof of an owned revoked/disabled key.
pushRoutes.use('/register', requireAuth());
pushRoutes.use('/preferences', requireAuth());
pushRoutes.use('/stream', requireAuth({ refuseDaemonCredential: true }));
pushRoutes.use('/live-activity/*', requireAuth({ refuseDaemonCredential: true }));

// GET /api/push/stream — lightweight SSE push stream for native clients without FCM (e.g. Android withoutFcm)
pushRoutes.get('/stream', async (c) => {
  const userId = c.get('userId' as never) as string;
  const keyId = c.get('keyId' as never) as string | undefined;
  if (!keyId) {
    // Restrict background SSE push stream to native API key Bearer credentials with a real keyId.
    return c.json({ error: 'unauthorized' }, 401);
  }
  let state: Awaited<ReturnType<typeof checkPushStreamApiKeyState>>;
  try {
    state = await checkPushStreamApiKeyState(c.env.DB, userId, keyId);
  } catch (err) {
    logger.warn({ err, userId, keyId }, 'Push stream API key verification failed');
    return c.json({ error: 'service_unavailable' }, 503);
  }
  if (!state.ok) {
    return c.json({ error: state.error }, state.status);
  }
  const credential: PushStreamCredential = { kind: 'api_key', keyId };
  const rawDeviceId = c.req.query('deviceId') ?? c.req.header('x-imcodes-device-id');
  let boundDeviceId: string | undefined;
  if (rawDeviceId !== undefined && rawDeviceId.trim() !== '') {
    const normalized = normalizeDeviceId(rawDeviceId);
    if (!normalized) {
      return c.json({ error: 'invalid deviceId' }, 400);
    }
    const owned = await c.env.DB.queryOne<{ device_id: string }>(
      'SELECT device_id FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
      [userId, normalized],
    );
    if (!owned) {
      return c.json({ error: 'device not registered' }, 404);
    }
    boundDeviceId = normalized;
  }

  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
  let cleanupFn: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let cleaned = false;
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const sendChunk = (chunk: string): boolean => {
        if (cleaned) return false;
        const desired = controller.desiredSize;
        if (desired !== null && desired <= -PUSH_STREAM_MAX_BUFFERED_CHUNKS) {
          logger.warn({ userId, desiredSize: desired }, 'Closing slow SSE push stream consumer');
          cleanup();
          return false;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const onAbort = (): void => {
        cleanup();
      };

      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          fn();
        }
        try {
          controller.close();
        } catch {
          // ignore already-closed controller
        }
      };

      cleanupFn = cleanup;

      if (signal.aborted) {
        cleanup();
        return;
      }

      unsubscribe = pushStreamHub.subscribe(userId, {
        send: sendChunk,
        close: cleanup,
        credential,
        sessionEpoch: state.sessionEpoch,
        ...(boundDeviceId ? { deviceId: boundDeviceId } : {}),
      });

      signal.addEventListener('abort', onAbort, { once: true });

      if (!sendChunk(': connected\n\n')) {
        cleanup();
        return;
      }

      keepaliveTimer = setInterval(() => {
        if (cleaned) return;
        void checkPushStreamApiKeyState(c.env.DB, userId, keyId)
          .then((nextState) => {
            if (cleaned) return;
            if (!nextState.ok) {
              cleanup();
              return;
            }
            if (!sendChunk(': keepalive\n\n')) {
              cleanup();
            }
          })
          .catch((err) => {
            // Transient DB hiccup must not revoke/abort an active SSE session prematurely;
            // keepalive continues and next tick re-checks DB state.
            logger.warn({ err, userId, keyId }, 'Push stream API key revalidation failed (transient)');
            if (!cleaned && !sendChunk(': keepalive\n\n')) {
              cleanup();
            }
          });
      }, PUSH_STREAM_KEEPALIVE_MS);
      if (typeof (keepaliveTimer as { unref?: () => void }).unref === 'function') {
        (keepaliveTimer as { unref: () => void }).unref();
      }
    },
    cancel() {
      cleanupFn?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
});

// POST /api/push/register — store device token for user
pushRoutes.post('/register', async (c) => {
  const userId = c.get('userId' as never) as string;
  const body = await c.req.json<{ token: string; platform: PushPlatform; notificationTypes?: string[] }>().catch(() => null);
  if (!body?.token || !body?.platform) return c.json({ error: 'token and platform required' }, 400);
  if (!isPushPlatform(body.platform)) {
    return c.json({ error: `unsupported platform: ${body.platform}` }, 400);
  }

  const rawTypes = body.notificationTypes;
  const hasExplicitTypes = Array.isArray(rawTypes);
  const notificationTypes = hasExplicitTypes
    ? rawTypes.filter(isPushNotificationType)
    : undefined;

  let registeredOk = false;
  try {
    if (hasExplicitTypes) {
      await c.env.DB.execute(
        `INSERT INTO push_tokens (user_id, token, platform, notification_types, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, token) DO UPDATE SET platform = excluded.platform, notification_types = excluded.notification_types`,
        [userId, body.token, body.platform, notificationTypes, Date.now()],
      );
      try {
        await c.env.DB.execute(
          'UPDATE users SET push_notification_types = $1 WHERE id = $2',
          [notificationTypes, userId],
        );
      } catch {
        // best-effort sync
      }
    } else {
      const userRow = await c.env.DB.queryOne<{ push_notification_types?: string[] | null }>(
        'SELECT push_notification_types FROM users WHERE id = $1 LIMIT 1',
        [userId],
      );
      const newestTokenRow = !Array.isArray(userRow?.push_notification_types)
        ? await c.env.DB.queryOne<{ notification_types?: string[] | null }>(
            `SELECT notification_types FROM push_tokens WHERE user_id = $1 ORDER BY ${PUSH_TOKEN_LATEST_ORDER_SQL} LIMIT 1`,
            [userId],
          )
        : null;
      const seededTypes = resolveEffectiveUserPushTypes(
        userRow?.push_notification_types,
        newestTokenRow?.notification_types,
      ).filter(isPushNotificationType);
      await c.env.DB.execute(
        `INSERT INTO push_tokens (user_id, token, platform, notification_types, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, token) DO UPDATE SET platform = excluded.platform, notification_types = excluded.notification_types`,
        [userId, body.token, body.platform, seededTypes, Date.now()],
      );
    }
    registeredOk = true;
  } catch (err) {
    logger.warn({ err }, 'push_tokens insert failed');
  }

  const unregisterToken = registeredOk && c.env.JWT_SIGNING_KEY
    ? signJwt(
        {
          type: PUSH_UNREGISTER_JWT_TYPE,
          sub: userId,
          tok: sha256Hex(body.token),
        },
        c.env.JWT_SIGNING_KEY,
        PUSH_UNREGISTER_TOKEN_TTL_SECS,
      )
    : undefined;

  return c.json({ ok: true, ...(unregisterToken ? { unregisterToken } : {}) });
});

// GET /api/push/preferences — get notification types and allowed servers preferences
pushRoutes.get('/preferences', async (c) => {
  const userId = c.get('userId' as never) as string;
  const row = await c.env.DB.queryOne<{ notification_types?: string[] | null }>(
    `SELECT notification_types FROM push_tokens WHERE user_id = $1 ORDER BY ${PUSH_TOKEN_LATEST_ORDER_SQL} LIMIT 1`,
    [userId],
  );
  const userRow = await c.env.DB.queryOne<{
    push_enabled_server_ids?: string[] | null;
    push_notification_types?: string[] | null;
  }>(
    'SELECT push_enabled_server_ids, push_notification_types FROM users WHERE id = $1 LIMIT 1',
    [userId],
  );
  const types = resolveEffectiveUserPushTypes(userRow?.push_notification_types, row?.notification_types);
  const enabledServerIds = Array.isArray(userRow?.push_enabled_server_ids)
    ? sanitizePushEnabledServerIds(userRow.push_enabled_server_ids)
    : null;
  return c.json({
    ok: true,
    types,
    defaultTypes: DEFAULT_PUSH_NOTIFICATION_TYPES,
    enabledServerIds,
  });
});

// POST /api/push/preferences — update notification types and/or allowed servers preferences
pushRoutes.post('/preferences', async (c) => {
  const userId = c.get('userId' as never) as string;
  const body = await c.req.json<{ types?: unknown; enabledServerIds?: unknown; token?: string }>().catch(() => null);
  if (!body) {
    return c.json({ error: 'types or enabledServerIds array required' }, 400);
  }
  if (body.types !== undefined && !Array.isArray(body.types)) {
    return c.json({ error: 'types must be an array' }, 400);
  }
  if (body.enabledServerIds !== undefined && body.enabledServerIds !== null && !Array.isArray(body.enabledServerIds)) {
    return c.json({ error: 'enabledServerIds must be an array or null' }, 400);
  }
  const hasTypes = Array.isArray(body.types);
  const hasEnabledServerIds = body.enabledServerIds === null || Array.isArray(body.enabledServerIds);
  if (!hasTypes && !hasEnabledServerIds) {
    return c.json({ error: 'types or enabledServerIds array required' }, 400);
  }

  const sanitizedTypes = hasTypes ? (body.types as unknown[]).filter(isPushNotificationType) : undefined;
  const sanitizedServerIds = body.enabledServerIds === null
    ? null
    : Array.isArray(body.enabledServerIds)
      ? sanitizePushEnabledServerIds(body.enabledServerIds)
      : undefined;

  let shouldRefreshLiveActivity = sanitizedTypes !== undefined;
  if (sanitizedTypes !== undefined) {
    try {
      const prevRow = await c.env.DB.queryOne<{
        push_notification_types?: string[] | null;
        newest_token_notification_types?: string[] | null;
        has_la_tokens?: boolean | number | null;
      }>(
        `SELECT u.push_notification_types,
                (
                  SELECT pt.notification_types
                    FROM push_tokens pt
                   WHERE pt.user_id = u.id
                   ORDER BY pt.created_at DESC NULLS LAST, pt.token ASC
                   LIMIT 1
                ) AS newest_token_notification_types,
                EXISTS(SELECT 1 FROM live_activity_tokens la WHERE la.user_id = u.id) AS has_la_tokens
           FROM users u
          WHERE u.id = $1
          LIMIT 1`,
        [userId],
      );
      if (prevRow && typeof prevRow === 'object') {
        const hasLaTokens = prevRow.has_la_tokens === true || prevRow.has_la_tokens === 1;
        if (!hasLaTokens && prevRow.has_la_tokens !== undefined) {
          shouldRefreshLiveActivity = false;
        } else {
          const effectivePrevTypes = resolveEffectiveUserPushTypes(
            prevRow.push_notification_types,
            prevRow.newest_token_notification_types,
          );
          const nextLaSub = sanitizedTypes.includes(PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION);
          const nextSub = sanitizedTypes.includes(PUSH_NOTIFICATION_TYPE_SUBSESSION);
          const prevLaSub = effectivePrevTypes.includes(PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION);
          const prevSub = effectivePrevTypes.includes(PUSH_NOTIFICATION_TYPE_SUBSESSION);
          if (prevLaSub === nextLaSub && prevSub === nextSub) {
            shouldRefreshLiveActivity = false;
          }
        }
      }
    } catch {
      // Fail-open: still refresh if previous preference lookup errors.
    }
  }

  try {
    if (sanitizedTypes !== undefined && sanitizedServerIds !== undefined) {
      await c.env.DB.execute(
        'UPDATE push_tokens SET notification_types = $1 WHERE user_id = $2',
        [sanitizedTypes, userId],
      );
      await c.env.DB.execute(
        'UPDATE users SET push_notification_types = $1, push_enabled_server_ids = $2 WHERE id = $3',
        [sanitizedTypes, sanitizedServerIds, userId],
      );
    } else if (sanitizedTypes !== undefined) {
      await c.env.DB.execute(
        'UPDATE push_tokens SET notification_types = $1 WHERE user_id = $2',
        [sanitizedTypes, userId],
      );
      await c.env.DB.execute(
        'UPDATE users SET push_notification_types = $1 WHERE id = $2',
        [sanitizedTypes, userId],
      );
    } else if (sanitizedServerIds !== undefined) {
      await c.env.DB.execute(
        'UPDATE users SET push_enabled_server_ids = $1 WHERE id = $2',
        [sanitizedServerIds, userId],
      );
    }
  } catch (err) {
    logger.error({ err, userId }, 'Failed to update push preferences');
    return c.json({ error: 'failed to update push preferences' }, 500);
  }

  if (sanitizedTypes !== undefined && shouldRefreshLiveActivity) {
    void globalTaskHub.notifyLiveActivityPreferencesChanged(c.env.DB, userId, c.env).catch(() => {});
  }

  return c.json({
    ok: true,
    ...(sanitizedTypes !== undefined ? { types: sanitizedTypes } : {}),
    ...(sanitizedServerIds !== undefined ? { enabledServerIds: sanitizedServerIds } : {}),
  });
});

// DELETE /api/push/unregister — remove device token
pushRoutes.delete('/unregister', async (c) => {
  const body = await c.req.json<{ token?: unknown; unregisterToken?: unknown }>().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token : '';
  if (!token) return c.json({ error: 'token required' }, 400);

  let targetUserId: string | null = null;
  if (typeof body?.unregisterToken === 'string' && body.unregisterToken.length > 0) {
    const signingKey = c.env.JWT_SIGNING_KEY;
    if (!signingKey) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    const payload = verifyJwt(body.unregisterToken, signingKey);
    if (
      !payload
      || payload.type !== PUSH_UNREGISTER_JWT_TYPE
      || typeof payload.sub !== 'string'
      || !payload.sub
      || typeof payload.tok !== 'string'
      || !timingSafeEqual(payload.tok, sha256Hex(token))
    ) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    targetUserId = payload.sub;
  } else {
    let authed = false;
    const authResponse = await requireAuth()(c as never, async () => {
      authed = true;
    });
    if (authed) {
      const resolvedUserId = c.get('userId' as never) as string | undefined;
      const resolvedServerId = c.get('serverId' as never) as string | undefined;
      if (resolvedServerId || !resolvedUserId) {
        return c.json({ error: 'unauthorized' }, 401);
      }
      targetUserId = resolvedUserId;
    } else {
      // Recovery branch for devices whose login API key was revoked or owner disabled
      // before an upgrade that persisted unregisterToken: cryptographic proof of the
      // departing user's raw key authorizes deleting ONLY this device token for that owner.
      const authHeader = c.req.header('Authorization');
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (bearer) {
        let row: {
          user_id: string;
          revoked_at: number | null;
          grace_expires_at: number | null;
          user_status: string;
        } | null = null;
        try {
          row = await c.env.DB.queryOne<{
            user_id: string;
            revoked_at: number | null;
            grace_expires_at: number | null;
            user_status: string;
          }>(
            `SELECT ak.user_id, ak.revoked_at, ak.grace_expires_at, u.status AS user_status
               FROM api_keys ak
               JOIN users u ON u.id = ak.user_id
              WHERE ak.key_hash = $1
              LIMIT 1`,
            [sha256Hex(bearer)],
          );
        } catch (err) {
          logger.error({ err }, 'Failed to verify recovery key during push unregister');
          return c.json({ error: 'failed to unregister push token' }, 500);
        }
        if (row) {
          const now = Date.now();
          const keyRevoked = row.revoked_at !== null || (row.grace_expires_at !== null && row.grace_expires_at <= now);
          const userInactive = !isUserStatusActive(row.user_status);
          if (keyRevoked || userInactive) {
            targetUserId = row.user_id;
          }
        }
      }
      if (!targetUserId) {
        return authResponse instanceof Response ? authResponse : c.json({ error: 'unauthorized' }, 401);
      }
    }
  }

  try {
    await c.env.DB.execute('DELETE FROM push_tokens WHERE user_id = $1 AND token = $2',
      [targetUserId, token]);
    invalidatePushReplyBindingsForUser(targetUserId);
  } catch (err) {
    logger.error({ err, userId: targetUserId }, 'Failed to unregister push token');
    return c.json({ error: 'failed to unregister push token' }, 500);
  }

  return c.json({ ok: true });
});

async function runInLiveActivityTx<T extends Record<string, unknown>>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  if (typeof db.transaction === 'function') {
    const result = await db.transaction((tx) => fn(tx));
    if (result !== undefined) return result;
  }
  return fn(db);
}

// POST /api/push/live-activity/register — store ActivityKit update or push-to-start token
pushRoutes.post('/live-activity/register', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.get('serverId' as never) as string | undefined;
  if (!userId || serverId) return c.json({ error: 'unauthorized' }, 401);

  const body = await c.req.json<{
    token?: unknown;
    tokenKind?: unknown;
    bundleId?: unknown;
    locale?: unknown;
    opId?: unknown;
  }>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';
  if (!isValidLiveActivityToken(rawToken)) {
    return c.json({ error: 'invalid_live_activity_token' }, 400);
  }
  if (!isLiveActivityTokenKind(body?.tokenKind)) {
    return c.json({ error: 'invalid_token_kind' }, 400);
  }
  const hasOpId = body?.opId !== undefined && body?.opId !== null;
  const opId = hasOpId ? normalizeLiveActivityOpId(body.opId) : null;
  if (hasOpId && !opId) {
    return c.json({ error: 'invalid_op_id' }, 400);
  }
  const bundleId = normalizeAndValidateLiveActivityBundleId(body?.bundleId, c.env.APNS_BUNDLE_ID);
  if (!bundleId) {
    return c.json({ error: 'invalid_bundle_id' }, 400);
  }
  const locale = typeof body?.locale === 'string' && body.locale.trim()
    ? body.locale.trim().slice(0, 32)
    : null;
  const normalizedToken = rawToken.toLowerCase();
  const now = Date.now();
  const tokenKind = body.tokenKind;

  let fenced = false;
  try {
    if (!opId) {
      await c.env.DB.execute(
        `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (user_id, token) DO UPDATE
           SET token_kind = excluded.token_kind,
               bundle_id = excluded.bundle_id,
               locale = COALESCE(excluded.locale, live_activity_tokens.locale),
               updated_at = excluded.updated_at`,
        [userId, normalizedToken, tokenKind, bundleId, locale, now],
      );
    } else {
      const txRes = await runInLiveActivityTx(c.env.DB, async (tx) => {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtext('live_activity_token'), hashtext($1))`,
          [`${userId}:${normalizedToken}`],
        );
        const fenceRow = await tx.queryOne<{ fenced?: unknown }>(
          `SELECT 1 AS fenced FROM live_activity_token_fences WHERE user_id = $1 AND token = $2 AND op_id = $3`,
          [userId, normalizedToken, opId],
        );
        if (fenceRow) {
          return { fenced: true };
        }
        await tx.execute(
          `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $6)
           ON CONFLICT (user_id, token) DO UPDATE
             SET token_kind = excluded.token_kind,
                 bundle_id = excluded.bundle_id,
                 locale = COALESCE(excluded.locale, live_activity_tokens.locale),
                 updated_at = excluded.updated_at`,
          [userId, normalizedToken, tokenKind, bundleId, locale, now],
        );
        return { fenced: false };
      });
      fenced = txRes.fenced;
    }
  } catch (err) {
    logger.warn({ err, userId }, 'live_activity_tokens upsert failed');
    return c.json({ error: 'failed to register live activity token' }, 500);
  }

  if (fenced) {
    return c.json({ error: 'operation_fenced', fenced: true }, 409);
  }

  if (tokenKind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE) {
    onLiveActivityUpdateTokenRegistered(c.env.DB, c.env, userId);
  }

  return c.json({ ok: true });
});

// DELETE /api/push/live-activity/unregister — remove ActivityKit token(s) for user
pushRoutes.delete('/live-activity/unregister', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.get('serverId' as never) as string | undefined;
  if (!userId || serverId) return c.json({ error: 'unauthorized' }, 401);

  const rawBody = await c.req.text().catch(() => '');
  let body: { token?: unknown; tokenKind?: unknown; fencedOpIds?: unknown } = {};
  if (rawBody.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ error: 'invalid_json' }, 400);
    }
    body = parsed as { token?: unknown; tokenKind?: unknown; fencedOpIds?: unknown };
  }

  const hasToken = body.token !== undefined && body.token !== null;
  const token = typeof body.token === 'string' ? body.token.trim().toLowerCase() : '';
  if (hasToken && (!token || !isValidLiveActivityToken(token))) {
    return c.json({ error: 'invalid_live_activity_token' }, 400);
  }
  const hasKind = body.tokenKind !== undefined && body.tokenKind !== null;
  if (hasKind && !isLiveActivityTokenKind(body.tokenKind)) {
    return c.json({ error: 'invalid_token_kind' }, 400);
  }
  const hasFencedOps = body.fencedOpIds !== undefined && body.fencedOpIds !== null;
  let fencedOpIds: string[] = [];
  if (hasFencedOps) {
    const parsedOpIds = normalizeLiveActivityFencedOpIds(body.fencedOpIds);
    if (!parsedOpIds || !token) {
      return c.json({ error: !token ? 'token_required_for_fencing' : 'invalid_fenced_op_ids' }, 400);
    }
    fencedOpIds = parsedOpIds;
  }

  const conditions = ['user_id = $1'];
  const params: unknown[] = [userId];
  if (token) {
    params.push(token);
    conditions.push(`token = $${params.length}`);
  }
  if (hasKind && isLiveActivityTokenKind(body.tokenKind)) {
    params.push(body.tokenKind);
    conditions.push(`token_kind = $${params.length}`);
  }

  try {
    await runInLiveActivityTx(c.env.DB, async (tx) => {
      if (token) {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtext('live_activity_token'), hashtext($1))`,
          [`${userId}:${token}`],
        );
      }
      await tx.execute(`DELETE FROM live_activity_tokens WHERE ${conditions.join(' AND ')}`, params);
      if (fencedOpIds.length > 0 && token) {
        const now = Date.now();
        await tx.execute(
          `DELETE FROM live_activity_token_fences WHERE fenced_at < $1`,
          [now - LIVE_ACTIVITY_FENCE_TTL_MS],
        );
        const valueClauses = fencedOpIds
          .map((_, idx) => `($1, $2, $${idx + 3}, $${fencedOpIds.length + 3})`)
          .join(', ');
        await tx.execute(
          `INSERT INTO live_activity_token_fences (user_id, token, op_id, fenced_at)
           VALUES ${valueClauses}
           ON CONFLICT (user_id, token, op_id) DO UPDATE SET fenced_at = excluded.fenced_at`,
          [userId, token, ...fencedOpIds, now],
        );
      }
      return { ok: true };
    });
  } catch (err) {
    logger.warn({ err, userId }, 'live_activity_tokens delete failed');
    return c.json({ error: 'failed to unregister live activity token' }, 500);
  }

  clearLiveActivityPendingStartForUser(userId);

  return c.json({ ok: true, ...(fencedOpIds.length > 0 ? { fencedOpIds } : {}) });
});

// POST /api/push/badge-reset — clear badge count when app opens
pushRoutes.use('/badge-reset', requireAuth());
pushRoutes.post('/badge-reset', async (c) => {
  const userId = c.get('userId' as never) as string;
  try {
    await c.env.DB.execute('UPDATE users SET badge_count = 0 WHERE id = $1', [userId]);
  } catch { /* ignore */ }
  return c.json({ ok: true });
});

// ── Push relay for self-hosted servers ─────────────────────────────────────────
// Self-hosted servers don't have APNs keys. They call this endpoint to relay
// push notifications through app.im.codes which owns the APNs credentials.
// No auth required — validation is implicit: if the device token is invalid,
// APNs rejects it and we return the error.

pushRoutes.post('/relay', async (c) => {
  const relaySecret = c.env.PUSH_RELAY_SECRET?.trim();
  if (relaySecret) {
    const authHeader = c.req.header('Authorization');
    const suppliedSecret = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!suppliedSecret || !timingSafeEqual(suppliedSecret, relaySecret)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
  }

  const clientIp = (c.get('clientIp' as never) as string | undefined) || 'unknown';
  if (!pushRelayRateLimiter.check(`relay:${clientIp}`, PUSH_RELAY_RATE_LIMIT, PUSH_RELAY_RATE_WINDOW_MS)) {
    return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
  }

  const body = await c.req.json<{
    kind?: string;
    token?: string;
    platform?: string;
    eventId?: string;
    title?: string;
    body?: string;
    badge?: number;
    data?: Record<string, string>;
    type?: string;
    mandatory?: boolean;
    bundleId?: string;
    liveActivityPayload?: LiveActivityApnsPayload;
    serverId?: string;
    session?: string;
    toolUseId?: string;
    questionEventId?: string;
    questionEventIdHash?: string;
    commandId?: unknown;
    deviceId?: unknown;
    command?: unknown;
    expiresAt?: unknown;
    resolvedAt?: number;
    userId?: string;
    serverOrigin?: string;
  }>().catch(() => null);

  // This server can serve relay if it has any push credential configured.
  // (Used to require APNs only; relaxed when JPush was added so a relay
  // server that holds only China credentials could still serve android-jpush.)
  const hasApns = !!(c.env.APNS_KEY && c.env.APNS_KEY_ID && c.env.APNS_TEAM_ID);
  const hasFcm = !!c.env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  const hasJpush = !!(c.env.JPUSH_APP_KEY && c.env.JPUSH_MASTER_SECRET);

  if (body?.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
    const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
    if (!isValidLiveActivityToken(rawToken)) {
      return c.json({ error: 'invalid_live_activity_token' }, 400);
    }
    const validBundleId = normalizeAndValidateLiveActivityBundleId(body.bundleId, c.env.APNS_BUNDLE_ID);
    if (!validBundleId) {
      return c.json({ error: 'invalid_bundle_id' }, 400);
    }
    const aps = body.liveActivityPayload?.aps;
    const hasStartAlert = aps?.event !== 'start'
      || Boolean(
        aps.alert
        && typeof aps.alert === 'object'
        && (
          (typeof aps.alert.title === 'string' && aps.alert.title.trim().length > 0)
          || (typeof aps.alert.body === 'string' && aps.alert.body.trim().length > 0)
        ),
      );
    if (
      !aps
      || typeof aps !== 'object'
      || (aps.event !== 'start' && aps.event !== 'update' && aps.event !== 'end')
      || !aps['content-state']
      || typeof aps['content-state'] !== 'object'
      || !hasStartAlert
    ) {
      return c.json({ error: 'invalid_live_activity_payload' }, 400);
    }
    if (!hasApns && !hasFcm && !hasJpush) {
      return c.json({ error: 'push relay not available on this server' }, 503);
    }
    if (!hasApns) {
      return c.json({ error: `unsupported platform or credential missing: ${PUSH_RELAY_KIND_LIVE_ACTIVITY}` }, 400);
    }
    try {
      await sendApnsLiveActivity(rawToken.toLowerCase(), validBundleId, body.liveActivityPayload!, c.env);
      return c.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unregistered = err instanceof PushError && err.unregistered;
      logger.warn(
        { err, kind: PUSH_RELAY_KIND_LIVE_ACTIVITY, token: rawToken.slice(0, 10) + '...', unregistered },
        'Live Activity push relay failed',
      );
      return c.json({ error: msg, unregistered }, unregistered ? 410 : 502);
    }
  }

  if (body?.kind === PUSH_RELAY_KIND_ASK_RESOLVED_SILENT) {
    const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
    if (!isValidApnsDeviceToken(rawToken)) {
      return c.json({ error: 'invalid_apns_device_token' }, 400);
    }
    const serverId = typeof body.serverId === 'string' ? body.serverId.trim() : '';
    const session = typeof body.session === 'string' ? body.session.trim() : '';
    if (!serverId || !session) {
      return c.json({ error: 'invalid_ask_resolved_payload' }, 400);
    }
    if (
      (body.toolUseId !== undefined && body.toolUseId !== null && typeof body.toolUseId !== 'string')
      || (body.eventId !== undefined && body.eventId !== null && typeof body.eventId !== 'string')
      || (body.questionEventId !== undefined && body.questionEventId !== null && typeof body.questionEventId !== 'string')
      || (body.questionEventIdHash !== undefined && body.questionEventIdHash !== null && typeof body.questionEventIdHash !== 'string')
      || (body.userId !== undefined && body.userId !== null && typeof body.userId !== 'string')
    ) {
      return c.json({ error: 'invalid_ask_resolved_payload' }, 400);
    }
    const toolUseId = typeof body.toolUseId === 'string' && body.toolUseId.trim()
      ? body.toolUseId.trim()
      : undefined;
    const rawEventIdField = typeof body.eventId === 'string' && body.eventId.trim()
      ? body.eventId.trim()
      : undefined;
    const rawQuestionEventIdField = typeof body.questionEventId === 'string' && body.questionEventId.trim()
      ? body.questionEventId.trim()
      : undefined;
    if (rawEventIdField && rawQuestionEventIdField && rawEventIdField !== rawQuestionEventIdField) {
      return c.json({ error: 'conflicting_ask_question_event_id' }, 400);
    }
    const rawEventId = rawQuestionEventIdField ?? rawEventIdField;
    const explicitHash = typeof body.questionEventIdHash === 'string' && body.questionEventIdHash.trim()
      ? body.questionEventIdHash.trim()
      : undefined;
    if (explicitHash && !ASK_QUESTION_EVENT_ID_HASH_RE.test(explicitHash)) {
      return c.json({ error: 'invalid_question_event_id_hash' }, 400);
    }
    const encodedEventId = encodeAskQuestionEventIdFields(rawEventId);
    if (encodedEventId.questionEventIdHash && explicitHash && encodedEventId.questionEventIdHash !== explicitHash) {
      return c.json({ error: 'conflicting_question_event_id_hash' }, 400);
    }
    const questionEventIdHash = explicitHash ?? encodedEventId.questionEventIdHash;
    if (!resolveAskQuestionKey(toolUseId, encodedEventId.questionEventId ?? questionEventIdHash)) {
      return c.json({ error: 'missing_ask_question_identifier' }, 400);
    }
    if (typeof body.resolvedAt !== 'number' || !Number.isFinite(body.resolvedAt) || body.resolvedAt < 0) {
      return c.json({ error: 'invalid_resolved_at' }, 400);
    }
    const parsedServerOrigin = parseValidRelayServerOrigin(body.serverOrigin);
    if (!parsedServerOrigin.ok) {
      return c.json({ error: 'invalid_server_origin' }, 400);
    }
    const userId = typeof body.userId === 'string' && body.userId.trim()
      ? body.userId.trim()
      : undefined;
    const apnsPayload: AskResolvedSilentApnsPayload = {
      serverId,
      session,
      ...(toolUseId ? { toolUseId } : {}),
      ...(rawEventId ? { eventId: rawEventId } : {}),
      ...(questionEventIdHash ? { questionEventIdHash } : {}),
      resolvedAt: body.resolvedAt,
      ...(userId ? { userId } : {}),
      ...(parsedServerOrigin.value ? { serverOrigin: parsedServerOrigin.value } : {}),
    };
    if (Buffer.byteLength(buildAskResolvedSilentApnsBody(apnsPayload), 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
      return c.json({ error: 'payload_too_large' }, 400);
    }
    if (!hasApns && !hasFcm && !hasJpush) {
      return c.json({ error: 'push relay not available on this server' }, 503);
    }
    if (!hasApns) {
      return c.json({ error: `unsupported platform or credential missing: ${PUSH_RELAY_KIND_ASK_RESOLVED_SILENT}` }, 400);
    }
    try {
      await sendApnsAskResolvedSilentPush(rawToken.toLowerCase(), apnsPayload, c.env);
      return c.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unregistered = err instanceof PushError && err.unregistered;
      logger.warn(
        { err, kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT, token: rawToken.slice(0, 10) + '...', unregistered },
        'Ask-resolved silent push relay failed',
      );
      return c.json({ error: msg, unregistered }, unregistered ? 410 : 502);
    }
  }

  if (body?.kind === PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE) {
    // Default omitted `platform` to iOS APNs for backward compatibility with older self-hosted callers.
    const rawPlatform = typeof body.platform === 'string' && body.platform.trim()
      ? body.platform.trim()
      : PUSH_PLATFORM_IOS;
    if (!isPushPlatform(rawPlatform)) {
      return c.json({ error: 'invalid_platform' }, 400);
    }
    const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
    if (rawPlatform === PUSH_PLATFORM_IOS) {
      if (!isValidApnsDeviceToken(rawToken)) {
        return c.json({ error: 'invalid_apns_device_token' }, 400);
      }
    } else if (!rawToken || rawToken.length > MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) {
      return c.json({ error: 'invalid_android_push_token' }, 400);
    }
    const commandId = normalizeCommandId(body.commandId);
    const deviceId = normalizeDeviceId(body.deviceId);
    if (!commandId || !deviceId || !isMobileAssistantCommand(body.command)) {
      return c.json({ error: 'invalid_mobile_assistant_payload' }, 400);
    }
    if (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt) || body.expiresAt < 0) {
      return c.json({ error: 'invalid_expires_at' }, 400);
    }
    const parsedServerOrigin = parseValidRelayServerOrigin(body.serverOrigin);
    if (!parsedServerOrigin.ok) {
      return c.json({ error: 'invalid_server_origin' }, 400);
    }
    const userId = typeof body.userId === 'string' && body.userId.trim()
      ? body.userId.trim()
      : undefined;
    const bundleId = typeof body.bundleId === 'string' && body.bundleId.trim()
      ? body.bundleId.trim()
      : undefined;
    const wakePayload: MobileAssistantWakeApnsPayload = {
      commandId,
      deviceId,
      command: body.command,
      expiresAt: Math.trunc(body.expiresAt),
      ...(userId ? { userId } : {}),
      ...(parsedServerOrigin.value ? { serverOrigin: parsedServerOrigin.value } : {}),
    };
    if (rawPlatform === PUSH_PLATFORM_IOS && Buffer.byteLength(buildMobileAssistantWakeApnsBody(wakePayload), 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
      return c.json({ error: 'payload_too_large' }, 400);
    }
    if (!hasApns && !hasFcm && !hasJpush) {
      return c.json({ error: 'push relay not available on this server' }, 503);
    }
    try {
      if (rawPlatform === PUSH_PLATFORM_IOS) {
        if (!hasApns) {
          return c.json({ error: `unsupported platform or credential missing: ${PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE}` }, 400);
        }
        await sendApnsMobileAssistantWakePush(rawToken.toLowerCase(), wakePayload, c.env, bundleId);
      } else if (rawPlatform === PUSH_PLATFORM_ANDROID_FCM) {
        if (!hasFcm) {
          return c.json({ error: `unsupported platform or credential missing: ${PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE}` }, 400);
        }
        await sendFcmMobileAssistantWakePush(rawToken, wakePayload, c.env.FCM_SERVICE_ACCOUNT_JSON!, c.env.FCM_PROJECT_ID);
      } else if (rawPlatform === PUSH_PLATFORM_ANDROID_JPUSH) {
        if (!hasJpush) {
          return c.json({ error: `unsupported platform or credential missing: ${PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE}` }, 400);
        }
        await sendJpushMobileAssistantWakePush(rawToken, wakePayload, c.env.JPUSH_APP_KEY!, c.env.JPUSH_MASTER_SECRET!);
      }
      return c.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unregistered = err instanceof PushError && err.unregistered;
      logger.warn(
        { err, kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE, platform: rawPlatform, token: rawToken.slice(0, 10) + '...', unregistered },
        'Mobile assistant wake silent push relay failed',
      );
      return c.json({ error: msg, unregistered }, unregistered ? 410 : 502);
    }
  }

  if (!body?.token || !body?.platform || !body?.title) {
    return c.json({ error: 'token, platform, title, body required' }, 400);
  }
  if (body.platform === PUSH_PLATFORM_IOS && !isValidApnsDeviceToken(body.token)) {
    return c.json({ error: 'invalid_apns_device_token' }, 400);
  }

  if (!hasApns && !hasFcm && !hasJpush) {
    return c.json({ error: 'push relay not available on this server' }, 503);
  }

  try {
    const relayType = isPushNotificationType(body.type)
      ? body.type
      : (body.type === PUSH_NOTIFICATION_TYPE_DEVICE_BIND ? PUSH_NOTIFICATION_TYPE_DEVICE_BIND : undefined);
    const relayEventId = typeof body.eventId === 'string' && body.eventId.trim()
      ? body.eventId.trim()
      : (typeof body.data?.eventId === 'string' && body.data.eventId.trim() ? body.data.eventId.trim() : undefined);
    const relayData = relayEventId && !body.data?.eventId
      ? { ...(body.data ?? {}), eventId: relayEventId }
      : body.data;
    const relayPayload: PushPayload = {
      userId: '',
      ...(relayEventId ? { eventId: relayEventId } : {}),
      title: body.title,
      body: body.body ?? '',
      badge: body.badge,
      data: relayData,
      type: relayType,
      mandatory: body.mandatory === true || relayType === PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
    };
    if (body.platform === PUSH_PLATFORM_IOS && hasApns) {
      await sendApns(body.token, relayPayload, c.env);
      return c.json({ ok: true });
    } else if (body.platform === PUSH_PLATFORM_ANDROID_FCM && hasFcm) {
      await sendFcm(body.token, relayPayload, c.env.FCM_SERVICE_ACCOUNT_JSON!, c.env.FCM_PROJECT_ID);
      return c.json({ ok: true });
    } else if (body.platform === PUSH_PLATFORM_ANDROID_JPUSH && hasJpush) {
      await sendJpush(body.token, relayPayload, c.env.JPUSH_APP_KEY!, c.env.JPUSH_MASTER_SECRET!);
      return c.json({ ok: true });
    }
    return c.json({ error: `unsupported platform or credential missing: ${body.platform}` }, 400);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const unregistered = err instanceof PushError && err.unregistered;
    logger.warn(
      { err, platform: body.platform, token: body.token.slice(0, 10) + '...', unregistered },
      'Push relay failed',
    );
    return c.json({ error: msg, unregistered }, unregistered ? 410 : 502);
  }
});

// ── Push dispatch ─────────────────────────────────────────────────────────────

export interface PushPayload {
  userId: string;
  title: string;
  body: string;
  badge?: number;
  data?: Record<string, string>;
  type?: PushNotificationType;
  /** Mandatory security alerts bypass all user notification type and server-mute preferences. */
  mandatory?: boolean;
  serverId?: string;
  eventId?: string;
  suppressMobilePush?: boolean;
  suppressTokenPush?: boolean;
  suppressStreamPush?: boolean;
  suppressDesktopPush?: boolean;
  preserveIosTokenPushOnMobileForeground?: boolean;
  /** True when dispatched by an in-process WsBridge timeline ask.question handler. */
  liveActivityBridgeOrigin?: boolean;
  /** Per-question identity token used to verify the prompt is still active on the bridge before persisting a wait. */
  liveActivityWaitToken?: string;
}

export async function getAccessiblePushServerIds(db: Database, userId: string): Promise<string[]> {
  // Only needed when user.push_enabled_server_ids is null (auto-default enables
  // push iff the user has exactly one accessible server). Fetch at most 2 distinct
  // IDs per side instead of loading full server rows and 5,000+ controlled hosts.
  const fullServersQuery = isEffectiveTeamMembershipPluginActive()
    ? (async () => {
        const { allTeamIds } = await resolveEffectiveTeamIds(db, userId);
        return db.query<{ id: string }>(
          `SELECT id FROM (
             SELECT s.id
               FROM servers s
              WHERE s.user_id = $1 AND s.node_role IS DISTINCT FROM $2
             UNION
             SELECT s.id
               FROM servers s
               JOIN machine_groups mg ON mg.server_id = s.id
              WHERE mg.team_id = ANY($3::text[]) AND s.user_id != $1 AND s.node_role IS DISTINCT FROM $2
           ) AS accessible_full
           LIMIT 2`,
          [userId, NODE_ROLE.CONTROLLED, allTeamIds],
        );
      })()
    : db.query<{ id: string }>(
        `SELECT id FROM (
           SELECT s.id
             FROM servers s
            WHERE s.user_id = $1 AND s.node_role IS DISTINCT FROM $2
           UNION
           SELECT s.id
             FROM servers s
             JOIN machine_groups mg ON mg.server_id = s.id
             JOIN team_members tm ON tm.team_id = mg.team_id
            WHERE tm.user_id = $1 AND s.user_id != $1 AND s.node_role IS DISTINCT FROM $2
         ) AS accessible_full
         LIMIT 2`,
        [userId, NODE_ROLE.CONTROLLED],
      );
  const [fullServerRows, controlledMachines] = await Promise.all([
    fullServersQuery,
    listAccessibleControlledMachines(db, userId, Date.now(), 2),
  ]);
  const ids = new Set<string>();
  for (const s of fullServerRows) ids.add(s.id);
  for (const m of controlledMachines) ids.add(m.id);
  return [...ids];
}

function resolvePushEventId(payload: PushPayload, targetServerId: string | null): string {
  const explicit = typeof payload.eventId === 'string' && payload.eventId.trim()
    ? payload.eventId.trim()
    : (typeof payload.data?.eventId === 'string' && payload.data.eventId.trim() ? payload.data.eventId.trim() : '');
  if (explicit) {
    return Buffer.byteLength(explicit, 'utf8') <= 128
      ? explicit
      : `evt_${sha256Hex(explicit).slice(0, 32)}`;
  }
  const isSecurityEvent = shouldBypassServerPushMute(payload.type, payload.mandatory)
    || payload.data?.type === REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED
    || payload.data?.type === PUSH_DATA_TYPE_DEVICE_BIND;
  if (isSecurityEvent) {
    // Each real security alert gets a unique eventId so repeated identical unlocks
    // are never collapsed by Hub or banner deduplication.
    return `evt_${randomUUID()}`;
  }
  const scope = payload.data?.session ?? payload.data?.taskId ?? '';
  const eventType = payload.data?.type ?? payload.type ?? 'push';
  const raw = `${eventType}:${targetServerId ?? ''}:${scope}:${payload.title}:${payload.body}`;
  return Buffer.byteLength(raw, 'utf8') <= 128
    ? raw
    : `evt_${sha256Hex(raw).slice(0, 32)}`;
}

/**
 * Dispatch push to all devices for a user.
 * Routes iOS to APNs, Android to FCM/JPush, and live desktop/pc-app clients via GlobalTaskHub.
 */
export async function dispatchPush(payload: PushPayload, env: Env): Promise<void>;
export async function dispatchPush(payload: PushPayload, db: Database, env?: Env): Promise<void>;
export async function dispatchPush(
  payload: PushPayload,
  envOrDb: Env | Database,
  maybeEnv?: Env,
  hubOverrides?: {
    globalHub?: typeof globalTaskHub;
  },
): Promise<void> {
  let db: Database;
  let env: Env;

  if ('DB' in envOrDb) {
    db = (envOrDb as Env).DB;
    env = envOrDb as Env;
  } else {
    db = envOrDb as Database;
    env = maybeEnv!;
  }
  const taskHub = hubOverrides?.globalHub ?? globalTaskHub;

  const targetServerId = resolvePushPayloadServerId(payload);

  let rows: Array<{
    user_status?: string | null;
    push_enabled_server_ids?: string[] | null;
    push_notification_types?: string[] | null;
    has_live_activity_tokens?: boolean | null;
    token: string | null;
    platform: string | null;
    notification_types?: string[] | null;
  }> = [];
  try {
    rows = await db.query<{
      user_status?: string | null;
      push_enabled_server_ids?: string[] | null;
      push_notification_types?: string[] | null;
      has_live_activity_tokens?: boolean | null;
      token: string | null;
      platform: string | null;
      notification_types?: string[] | null;
    }>(
      // A disabled user's devices receive nothing (security/user-status.ts); their registrations stay, so enabling the account resumes it.
      `SELECT usr.status AS user_status,
              usr.push_enabled_server_ids,
              usr.push_notification_types,
              EXISTS (SELECT 1 FROM live_activity_tokens la WHERE la.user_id = usr.id) AS has_live_activity_tokens,
              t.token,
              t.platform,
              t.notification_types
         FROM users usr
         LEFT JOIN push_tokens t ON t.user_id = usr.id
        WHERE usr.id = $1 AND usr.status = '${USER_STATUS.ACTIVE}'
        ORDER BY t.created_at DESC NULLS LAST, t.token ASC`,
      [payload.userId],
    );
  } catch (err) {
    logger.warn({ err }, 'Failed to fetch push tokens');
    return;
  }

  if (rows.length === 0) return;
  if (rows[0].user_status !== undefined && !isUserStatusActive(rows[0].user_status)) return;

  const tokens = rows.filter(
    (r): r is {
      user_status?: string | null;
      push_enabled_server_ids?: string[] | null;
      push_notification_types?: string[] | null;
      has_live_activity_tokens?: boolean | null;
      token: string;
      platform: string;
      notification_types?: string[] | null;
    } => typeof r.token === 'string' && typeof r.platform === 'string',
  );

  const rawEnabledServerIds = rows[0].push_enabled_server_ids;
  const effectiveGlobalTypes = resolveEffectiveUserPushTypes(
    rows[0].push_notification_types,
    tokens[0]?.notification_types,
  );

  const mandatory = isMandatorySecurityPush(payload);
  const globalAllowed = mandatory || isPushTypeAllowedForPayload(effectiveGlobalTypes, payload);
  const matchingTokens = globalAllowed ? tokens : [];
  const desktopAllowed = globalAllowed;
  const streamAllowed = globalAllowed;

  const hasLiveActivityTokens = Boolean(rows[0].has_live_activity_tokens);
  const wantsDesktop = desktopAllowed && !payload.suppressDesktopPush;
  const wantsTokenMobile = matchingTokens.length > 0 && !payload.suppressMobilePush && !payload.suppressTokenPush;
  const wantsStreamMobile = streamAllowed && (
    payload.suppressStreamPush === false
      ? true
      : (!payload.suppressMobilePush && !payload.suppressStreamPush)
  );
  const wantsLiveActivity = hasLiveActivityTokens && !payload.suppressMobilePush && !payload.suppressTokenPush;

  if (!wantsDesktop && !wantsTokenMobile && !wantsStreamMobile && !wantsLiveActivity) return;

  if (!mandatory && targetServerId && !shouldBypassServerPushMute(payload.type, payload.mandatory)) {
    if (Array.isArray(rawEnabledServerIds)) {
      if (!isPushEnabledForServer(rawEnabledServerIds, targetServerId, [])) return;
    } else {
      const accessibleServerIds = await getAccessiblePushServerIds(db, payload.userId);
      if (!isPushEnabledForServer(null, targetServerId, accessibleServerIds)) return;
    }
  }

  const eventId = resolvePushEventId(payload, targetServerId);
  const isAskQuestionPush = payload.data?.type === PUSH_DATA_TYPE_ASK_QUESTION;
  const explicitQuestionEventId = isAskQuestionPush && typeof payload.data?.[PUSH_DATA_QUESTION_EVENT_ID_FIELD] === 'string'
    ? payload.data[PUSH_DATA_QUESTION_EVENT_ID_FIELD].trim()
    : '';
  const explicitQuestionEventIdHash = isAskQuestionPush && typeof payload.data?.[PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD] === 'string'
    ? payload.data[PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD].trim()
    : '';
  const legacyDataEventId = isAskQuestionPush && typeof payload.data?.eventId === 'string'
    ? payload.data.eventId.trim()
    : '';
  const encodedQuestionId = isAskQuestionPush
    ? (explicitQuestionEventId
      ? encodeAskQuestionEventIdFields(explicitQuestionEventId)
      : (explicitQuestionEventIdHash
        ? { questionEventIdHash: explicitQuestionEventIdHash }
        : encodeAskQuestionEventIdFields(legacyDataEventId || undefined)))
    : {};

  if (wantsDesktop) {
    await taskHub.notifyPushNotification(db, {
      userId: payload.userId,
      eventId,
      ...(encodedQuestionId.questionEventId ? { questionEventId: encodedQuestionId.questionEventId } : {}),
      ...(encodedQuestionId.questionEventIdHash ? { questionEventIdHash: encodedQuestionId.questionEventIdHash } : {}),
      title: payload.title,
      body: payload.body,
      ...(payload.type ? { notificationType: payload.type } : {}),
      ...(targetServerId ? { serverId: targetServerId } : {}),
      ...(payload.data?.session ? { session: payload.data.session } : {}),
      ...(payload.data?.toolUseId ? { toolUseId: payload.data.toolUseId } : {}),
      ...(payload.data?.taskId ? { taskId: payload.data.taskId } : {}),
      ...(payload.data?.type ? { eventType: payload.data.type } : {}),
      ts: Date.now(),
    }).catch((err) => {
      logger.warn({ err, userId: payload.userId }, 'Desktop globalTaskHub notification emit failed');
    });
  }

  if (!wantsTokenMobile && !wantsStreamMobile && !wantsLiveActivity) return;

  let effectivePayload: PushPayload = {
    ...payload,
    eventId,
    data: {
      ...(payload.data ?? {}),
      ...(payload.data?.eventId ? {} : { eventId }),
      ...(encodedQuestionId.questionEventId ? { [PUSH_DATA_QUESTION_EVENT_ID_FIELD]: encodedQuestionId.questionEventId } : {}),
      ...(encodedQuestionId.questionEventIdHash ? { [PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD]: encodedQuestionId.questionEventIdHash } : {}),
    },
  };
  if (effectivePayload.data?.type === PUSH_DATA_TYPE_ASK_QUESTION) {
    const nextData: Record<string, string> = { ...effectivePayload.data, userId: payload.userId };
    const serverOrigin = nextData.serverOrigin || normalizeOriginUrl(env.SERVER_URL) || '';
    if (serverOrigin) {
      nextData.serverOrigin = serverOrigin;
    }
    const signingKey = typeof env.JWT_SIGNING_KEY === 'string' ? env.JWT_SIGNING_KEY.trim() : '';
    const sid = targetServerId ?? nextData.serverId ?? '';
    const ses = nextData.session ?? '';
    const tid = nextData.toolUseId ?? '';
    if (signingKey && sid && ses && tid && serverOrigin && !nextData.replyAuth) {
      nextData.replyAuth = signPushReplyBinding(signingKey, {
        userId: payload.userId,
        serverId: sid,
        session: ses,
        toolUseId: tid,
        serverOrigin,
      });
    }
    if (!nextData.userId || !nextData.serverOrigin || !nextData.toolUseId || !nextData.replyAuth) {
      delete nextData.interactive;
      delete nextData.recommendedAnswer;
      delete nextData.recommendedLabel;
    }
    effectivePayload = { ...effectivePayload, data: nextData };
  }

  const hasApns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
  const hasFcm = !!env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  const hasJpush = !!(env.JPUSH_APP_KEY && env.JPUSH_MASTER_SECRET);
  // Self-hosted server detection: no push credentials of any kind configured
  // → this is a self-hosted instance, relay everything through the central
  // server (app.im.codes by default) which holds all credentials.
  const isSelfHosted = !hasApns && !hasFcm && !hasJpush;
  const configuredRelayUrl = env.PUSH_RELAY_URL?.trim();
  const relayUrl = isSelfHosted ? (configuredRelayUrl || 'https://app.im.codes') : null;
  const relayClientSecret = configuredRelayUrl ? (env.PUSH_RELAY_CLIENT_SECRET?.trim() || undefined) : undefined;
  // When APNs credentials are absent locally (even if Android FCM/JPush credentials are
  // configured locally), relay every eligible ordinary iOS token through the configured
  // or default iOS relay so security alerts, interactive ask.question, and opted-in
  // notifications are never dropped now that Live Activity refreshes are always silent.
  const iosRelayUrl = !hasApns ? (configuredRelayUrl || 'https://app.im.codes') : null;
  // Live Activity pushes always refresh silently (`attachAlert: false`,
  // `suppressPushToStart: true`) and never pop a dropdown banner or suppress
  // regular APNs notifications (including ask.question, security alerts, and any
  // notification types the user manually opted back in).
  let liveActivityPromise: Promise<{ dispatched: number; alertDelivered: boolean }> | null = null;
  if (wantsLiveActivity) {
    const tokenNotificationTypeLists = [effectiveGlobalTypes];
    liveActivityPromise = dispatchLiveActivityForPushEvent(
      db,
      env,
      {
        userId: effectivePayload.userId,
        serverId: targetServerId ?? undefined,
        type: effectivePayload.type,
        title: effectivePayload.title,
        body: effectivePayload.body,
        data: effectivePayload.data,
        tokenNotificationTypeLists,
        attachAlert: false,
        suppressPushToStart: true,
        ...(effectivePayload.liveActivityBridgeOrigin ? { liveActivityBridgeOrigin: true } : {}),
        ...(effectivePayload.liveActivityWaitToken ? { liveActivityWaitToken: effectivePayload.liveActivityWaitToken } : {}),
      },
      { sendApnsLiveActivity, relayLiveActivityPush },
    ).catch((err) => {
      logger.warn({ err, userId: effectivePayload.userId }, 'Live Activity push dispatch failed');
      return { dispatched: 0, alertDelivered: false };
    });
  }

  try {
    // Atomically increment shared user badge_count ONLY for matching mobile push tokens (APNs/FCM/JPush)
    // that will actually be dispatched. SSE-only clients must not inflate badge_count or trigger spurious DB writes.
    let badgeCount: number | undefined;
    if (wantsTokenMobile && matchingTokens.length > 0) {
      badgeCount = 1;
      try {
        const badgeRows = await db.query<{ badge_count: number }>(
          'UPDATE users SET badge_count = badge_count + 1 WHERE id = $1 RETURNING badge_count',
          [payload.userId],
        );
        if (badgeRows.length > 0) badgeCount = badgeRows[0].badge_count;
      } catch (err) {
        logger.warn({ err, userId: payload.userId }, 'Failed to increment badge_count — falling back to 1');
      }
      payload.badge = badgeCount;
      effectivePayload = { ...effectivePayload, badge: badgeCount };
    }

    if (wantsStreamMobile) {
      await taskHub.notifyPushStream(db, {
        userId: effectivePayload.userId,
        eventId,
        title: effectivePayload.title,
        body: effectivePayload.body,
        ...(effectivePayload.type ? { notificationType: effectivePayload.type } : {}),
        ...(badgeCount != null ? { badge: badgeCount } : {}),
        ...(effectivePayload.data ? { data: effectivePayload.data } : {}),
        ts: Date.now(),
      }).catch((err) => {
        logger.warn({ err, userId: effectivePayload.userId }, 'SSE pushStream notification emit failed');
      });
    }

    if (!wantsTokenMobile || matchingTokens.length === 0) return;

    await mapWithConcurrency(
      matchingTokens,
      PUSH_TOKEN_DISPATCH_CONCURRENCY,
      async ({ token, platform }) => {
        try {
          if (relayUrl) {
            // Self-hosted: relay through central server
            await relayPush(relayUrl, token, platform, effectivePayload, relayClientSecret);
          } else if (platform === PUSH_PLATFORM_IOS && hasApns) {
            await sendApns(token, effectivePayload, env);
          } else if (platform === PUSH_PLATFORM_IOS && iosRelayUrl) {
            // No local APNs credentials (e.g. Android-only FCM/JPush deployment): relay
            // all eligible ordinary iOS pushes (ask.question, security alerts, and opted-in
            // types) through the same relay Live Activity uses while keeping Android local.
            await relayPush(iosRelayUrl, token, platform, effectivePayload, relayClientSecret);
          } else if (platform === PUSH_PLATFORM_ANDROID_FCM && hasFcm) {
            await sendFcm(token, effectivePayload, env.FCM_SERVICE_ACCOUNT_JSON!, env.FCM_PROJECT_ID);
          } else if (platform === PUSH_PLATFORM_ANDROID_JPUSH && hasJpush) {
            await sendJpush(token, effectivePayload, env.JPUSH_APP_KEY!, env.JPUSH_MASTER_SECRET!);
          }
        } catch (err) {
          logger.warn({ token: token.slice(0, 10) + '...', platform, err: err instanceof Error ? err.message : err }, 'Push dispatch failed');
          if (err instanceof PushError && err.unregistered) {
            await db.execute('DELETE FROM push_tokens WHERE token = $1', [token]).catch(() => {});
          }
        }
      },
    );
  } finally {
    if (liveActivityPromise) {
      await Promise.allSettled([liveActivityPromise]);
    }
  }
}

const PUSH_RELAY_RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const PUSH_RELAY_RETRYABLE_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

let pushRelayAttemptTimeoutMsOverride: number | null = null;
let pushRelayBackoffMsOverride: readonly number[] | null = null;

export function setPushRelayConfigForTesting(
  opts: { attemptTimeoutMs?: number; backoffMs?: readonly number[] } | null,
): void {
  pushRelayAttemptTimeoutMsOverride = opts?.attemptTimeoutMs ?? null;
  pushRelayBackoffMsOverride = opts?.backoffMs ?? null;
}

function isRetryablePushRelayError(err: unknown): boolean {
  if (err instanceof PushError) return false;
  if (!err || typeof err !== 'object') return false;
  const record = err as { name?: unknown; code?: unknown; cause?: unknown };
  if (record.name === 'AbortError' || record.name === 'TimeoutError') return true;
  if (typeof record.code === 'string' && PUSH_RELAY_RETRYABLE_ERROR_CODES.has(record.code)) return true;
  if (record.cause && typeof record.cause === 'object') {
    const cause = record.cause as { name?: unknown; code?: unknown };
    if (cause.name === 'AbortError' || cause.name === 'TimeoutError') return true;
    if (typeof cause.code === 'string' && PUSH_RELAY_RETRYABLE_ERROR_CODES.has(cause.code)) return true;
  }
  return err instanceof TypeError;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error('Push relay aborted');
}

async function waitPushRelayBackoff(retryIndex: number, outerSignal?: AbortSignal): Promise<void> {
  throwIfAborted(outerSignal);
  const schedule = pushRelayBackoffMsOverride ?? PUSH_RELAY_DEFAULT_BACKOFF_MS;
  const delayMs = schedule[Math.min(retryIndex, schedule.length - 1)] ?? 0;
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(outerSignal?.reason instanceof Error ? outerSignal.reason : new Error('Push relay aborted'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      outerSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    outerSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readResponseTextBounded(res: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    void res.body?.cancel().catch(() => {});
    return '';
  }
  return new Promise<string>((resolve) => {
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      void res.body?.cancel().catch(() => {});
      finish('');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    res.text().then(finish, () => finish(''));
  });
}

async function postToPushRelay(
  relayBaseUrl: string,
  body: Record<string, unknown>,
  relaySecret?: string,
  options?: { maxAttempts?: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? PUSH_RELAY_MAX_ATTEMPTS);
  const attemptTimeoutMs = pushRelayAttemptTimeoutMsOverride ?? PUSH_RELAY_ATTEMPT_TIMEOUT_MS;
  const outerSignal = options?.signal;
  const overallDeadline = options?.timeoutMs !== undefined && options.timeoutMs > 0
    ? Date.now() + options.timeoutMs
    : undefined;
  const normalizedBase = relayBaseUrl.replace(/\/+$/, '');
  const serializedBody = JSON.stringify(body);
  const url = `${normalizedBase}/api/push/relay`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(outerSignal);
    const remainingBudgetMs = overallDeadline !== undefined ? overallDeadline - Date.now() : attemptTimeoutMs;
    if (remainingBudgetMs <= 0) {
      throw new Error(`Push relay deadline exceeded after ${options?.timeoutMs}ms`);
    }
    const perAttemptTimeoutMs = Math.max(1, Math.min(attemptTimeoutMs, remainingBudgetMs));
    const attemptController = new AbortController();
    const attemptTimer = setTimeout(() => {
      attemptController.abort(Object.assign(
        new Error(`The operation was aborted due to timeout (${perAttemptTimeoutMs}ms)`),
        { name: 'TimeoutError' },
      ));
    }, perAttemptTimeoutMs);
    attemptTimer.unref?.();
    const combinedSignal = outerSignal
      ? AbortSignal.any([attemptController.signal, outerSignal])
      : attemptController.signal;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const init: RequestInit = {
      method: 'POST',
      headers,
      body: serializedBody,
      signal: combinedSignal,
    };
    if (relaySecret) {
      headers.Authorization = `Bearer ${relaySecret}`;
      init.redirect = 'error';
    }
    let shouldBackoff = false;
    try {
      const res = await fetch(url, init);
      throwIfAborted(outerSignal);
      if (!res.ok) {
        // Keep attemptTimer active while reading error body; on timeout drop
        // body detail and continue handling the already-received HTTP status.
        const text = await readResponseTextBounded(res, combinedSignal);
        throwIfAborted(outerSignal);
        const unregistered = res.status === 410;
        if (PUSH_RELAY_RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts) {
          shouldBackoff = true;
        } else {
          throw new PushError(`Relay ${res.status}: ${text}`, unregistered);
        }
      } else {
        void res.body?.cancel().catch(() => {});
        return;
      }
    } catch (err) {
      if (outerSignal?.aborted) throwIfAborted(outerSignal);
      if (err instanceof PushError) throw err;
      if (isRetryablePushRelayError(err) && attempt < maxAttempts) {
        shouldBackoff = true;
      } else {
        throw err;
      }
    } finally {
      clearTimeout(attemptTimer);
    }
    if (shouldBackoff) {
      await waitPushRelayBackoff(attempt - 1, outerSignal);
    }
  }
}

/** Relay push through a central server (for self-hosted instances without APNs keys). */
async function relayPush(
  relayBaseUrl: string,
  token: string,
  platform: string,
  payload: PushPayload,
  relaySecret?: string,
): Promise<void> {
  await postToPushRelay(
    relayBaseUrl,
    {
      token,
      platform,
      ...(payload.eventId ? { eventId: payload.eventId } : {}),
      title: payload.title,
      body: payload.body,
      badge: payload.badge,
      data: payload.data,
      type: payload.type,
      ...(payload.mandatory ? { mandatory: true } : {}),
    },
    relaySecret,
    { maxAttempts: PUSH_RELAY_MAX_ATTEMPTS },
  );
}

/** Relay ActivityKit Live Activity APNs payload through a central server. */
export async function relayLiveActivityPush(
  relayBaseUrl: string,
  token: string,
  bundleId: string,
  liveActivityPayload: LiveActivityApnsPayload,
  relaySecret?: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  await postToPushRelay(
    relayBaseUrl,
    {
      kind: PUSH_RELAY_KIND_LIVE_ACTIVITY,
      token,
      bundleId,
      liveActivityPayload,
    },
    relaySecret,
    {
      maxAttempts: PUSH_RELAY_LIVE_ACTIVITY_MAX_ATTEMPTS,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    },
  );
}

export class PushError extends Error {
  constructor(message: string, public unregistered = false) {
    super(message);
  }
}

// ── APNs HTTP/2 ───────────────────────────────────────────────────────────────

let apnsJwtCache: { jwt: string; expiresAt: number } | null = null;

async function getApnsJwt(env: Env): Promise<string> {
  // JWT valid for up to 1 hour, cache for 50 minutes
  if (apnsJwtCache && Date.now() < apnsJwtCache.expiresAt) return apnsJwtCache.jwt;

  if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) {
    throw new Error('APNs not configured (APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID)');
  }

  // APNS_KEY can be either raw PEM text or base64-encoded PEM
  const keyPem = env.APNS_KEY.startsWith('-----')
    ? env.APNS_KEY
    : Buffer.from(env.APNS_KEY, 'base64').toString('utf8');
  const key = await importPKCS8(keyPem, 'ES256');

  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: env.APNS_KEY_ID })
    .setIssuer(env.APNS_TEAM_ID)
    .setIssuedAt()
    .sign(key);

  apnsJwtCache = { jwt, expiresAt: Date.now() + 50 * 60 * 1000 };
  return jwt;
}

function apnsPayloadSize(obj: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function truncateUtf8ByPrefix(value: string, maxChars: number, suffix = '…'): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  if (maxChars <= 0) return '';
  if (maxChars <= suffix.length) return chars.slice(0, maxChars).join('');
  return chars.slice(0, maxChars - suffix.length).join('') + suffix;
}

function fitStringFieldToApnsBudget(
  buildCandidate: (str: string) => Record<string, unknown>,
  raw: string,
  maxBytes: number,
  suffix = '…',
): string {
  const chars = Array.from(raw);
  let lo = 0;
  let hi = chars.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidateStr = mid === chars.length ? raw : truncateUtf8ByPrefix(raw, mid, suffix);
    if (apnsPayloadSize(buildCandidate(candidateStr)) <= maxBytes) {
      best = candidateStr;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Build APNs JSON payload guaranteed <= 4096 UTF-8 bytes; exported for unit tests. */
export function buildApnsPayload(payload: PushPayload): Record<string, unknown> {
  const isAskQuestion =
    payload.type === PUSH_NOTIFICATION_TYPE_WAITING_INPUT
    || payload.data?.type === PUSH_DATA_TYPE_ASK_QUESTION;
  const isTimeSensitive = isAskQuestion
    || shouldBypassServerPushMute(payload.type, payload.mandatory)
    || payload.data?.type === REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED
    || payload.data?.type === PUSH_DATA_TYPE_DEVICE_BIND;
  const rawData: Record<string, string> = { ...(payload.data ?? {}) };
  const hasToolUseId = typeof rawData.toolUseId === 'string' && rawData.toolUseId.trim().length > 0;

  const assemble = (
    title: string,
    body: string,
    data: Record<string, string>,
    category?: string,
  ): Record<string, unknown> => ({
    aps: {
      alert: { title, body },
      sound: 'default',
      badge: payload.badge ?? 1,
      'mutable-content': 1,
      ...(category ? { category } : {}),
      ...(isTimeSensitive ? { 'interruption-level': 'time-sensitive' } : {}),
    },
    ...data,
  });

  const currentCategory = (data: Record<string, string>): string | undefined => {
    if (!isAskQuestion || !hasToolUseId || data.interactive !== '1') return undefined;
    const hasRec = typeof data.recommendedAnswer === 'string' && data.recommendedAnswer.trim().length > 0;
    return hasRec ? APNS_CATEGORY_ASK_QUESTION : APNS_CATEGORY_ASK_QUESTION_REPLY;
  };

  let title = payload.title;
  let body = payload.body;
  let candidate = assemble(title, body, rawData, currentCategory(rawData));
  if (apnsPayloadSize(candidate) <= APNS_MAX_PAYLOAD_BYTES) {
    return candidate;
  }

  // Step 1: Drop recommendedLabel and its "\n推荐: ..." body suffix before shrinking recommendedAnswer or identity fields.
  const recLabel = rawData.recommendedLabel;
  if (recLabel) {
    delete rawData.recommendedLabel;
    const suffix = `\n推荐: ${recLabel}`;
    if (body.endsWith(suffix)) {
      body = body.slice(0, body.length - suffix.length);
    }
    candidate = assemble(title, body, rawData, currentCategory(rawData));
    if (apnsPayloadSize(candidate) <= APNS_MAX_PAYLOAD_BYTES) {
      return candidate;
    }
  }

  // Step 2: Shrink alert body while preserving full interactive identity & recommendedAnswer (if at least 40 chars of body still fit).
  const bodyMinChars = Math.min(Array.from(body).length, 40);
  const fittedBodyWithRec = fitStringFieldToApnsBudget(
    (b) => assemble(title, b, rawData, currentCategory(rawData)),
    body,
    APNS_MAX_PAYLOAD_BYTES,
  );
  if (Array.from(fittedBodyWithRec).length >= bodyMinChars && apnsPayloadSize(assemble(title, fittedBodyWithRec, rawData, currentCategory(rawData))) <= APNS_MAX_PAYLOAD_BYTES) {
    return assemble(title, fittedBodyWithRec, rawData, currentCategory(rawData));
  }

  // Step 3: Drop recommendedAnswer & downgrade category to reply-only.
  if (rawData.recommendedAnswer) {
    delete rawData.recommendedAnswer;
    candidate = assemble(title, body, rawData, currentCategory(rawData));
    if (apnsPayloadSize(candidate) <= APNS_MAX_PAYLOAD_BYTES) {
      return candidate;
    }
  }

  // Step 4: Shrink alert body, then title, preserving full identity fields (toolUseId, userId, serverId, session, replyAuth).
  body = fitStringFieldToApnsBudget(
    (b) => assemble(title, b, rawData, currentCategory(rawData)),
    body,
    APNS_MAX_PAYLOAD_BYTES,
  );
  candidate = assemble(title, body, rawData, currentCategory(rawData));
  if (apnsPayloadSize(candidate) <= APNS_MAX_PAYLOAD_BYTES) {
    return candidate;
  }

  title = fitStringFieldToApnsBudget(
    (t) => assemble(t, body, rawData, currentCategory(rawData)),
    title,
    APNS_MAX_PAYLOAD_BYTES,
  );
  candidate = assemble(title, body, rawData, currentCategory(rawData));
  if (apnsPayloadSize(candidate) <= APNS_MAX_PAYLOAD_BYTES) {
    return candidate;
  }

  // Step 5: Identity or extra metadata alone exceeded 4096 bytes — rebuild a fresh minimal
  // tap-to-open notification preserving only intact routing fields that still fit whole.
  const fallbackData: Record<string, string> = {};
  for (const key of ['type', 'serverId', 'session', 'serverName'] as const) {
    const val = rawData[key];
    if (typeof val === 'string' && val.length > 0) {
      const next = { ...fallbackData, [key]: val };
      if (apnsPayloadSize(assemble('', '', next)) <= APNS_MAX_PAYLOAD_BYTES) {
        fallbackData[key] = val;
      }
    }
  }
  const fallbackTitle = fitStringFieldToApnsBudget(
    (t) => assemble(t, '', fallbackData),
    payload.title,
    APNS_MAX_PAYLOAD_BYTES,
  );
  const fallbackBody = fitStringFieldToApnsBudget(
    (b) => assemble(fallbackTitle, b, fallbackData),
    payload.body,
    APNS_MAX_PAYLOAD_BYTES,
  );
  const finalPayload = assemble(fallbackTitle, fallbackBody, fallbackData);
  if (apnsPayloadSize(finalPayload) <= APNS_MAX_PAYLOAD_BYTES) {
    return finalPayload;
  }
  const minimal = assemble('', '', {});
  if (apnsPayloadSize(minimal) <= APNS_MAX_PAYLOAD_BYTES) {
    return minimal;
  }
  return { aps: { alert: { title: '', body: '' }, sound: 'default' } };
}

function sanitizeLiveActivityContentState(state: LiveActivityContentState): LiveActivityContentState {
  const runningCount = Math.max(0, Math.floor(Number(state.runningCount) || 0));
  const waitingCount = Math.max(0, Math.floor(Number(state.waitingCount) || 0));
  const rawTotal = state.totalCount !== undefined ? Math.max(0, Math.floor(Number(state.totalCount) || 0)) : undefined;
  const completedCount = normalizeLiveActivityCount(state.completedCount);
  const activeLabel = typeof state.activeLabel === 'string' && state.activeLabel.trim()
    ? state.activeLabel.trim().slice(0, MAX_LIVE_ACTIVITY_LABEL_LENGTH)
    : undefined;
  const urgentPrompt = typeof state.urgentPrompt === 'string' && state.urgentPrompt.trim()
    ? state.urgentPrompt.replace(/\s+/g, ' ').trim().slice(0, MAX_LIVE_ACTIVITY_URGENT_PROMPT_LENGTH)
    : undefined;
  const pendingAsk = sanitizeLiveActivityPendingAsk(state.pendingAsk);
  const locale = typeof state.locale === 'string' && state.locale.trim()
    ? state.locale.trim().slice(0, 32)
    : undefined;
  const activeItems = Array.isArray(state.activeItems)
    ? state.activeItems.slice(0, MAX_LIVE_ACTIVITY_ACTIVE_ITEMS).map(sanitizeLiveActivityItem)
    : undefined;
  const rawFeaturedIndex =
    typeof state.featuredIndex === 'number'
    && Number.isFinite(state.featuredIndex)
    && state.featuredIndex >= 0
      ? Math.floor(state.featuredIndex)
      : undefined;
  const featuredIndex = rawFeaturedIndex !== undefined
    ? (activeItems && activeItems.length > 0 ? rawFeaturedIndex % activeItems.length : rawFeaturedIndex)
    : undefined;
  const updatedAt = typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt) && state.updatedAt > 0
    ? Math.floor(state.updatedAt)
    : Date.now();
  return {
    runningCount,
    ...(rawTotal !== undefined ? { totalCount: Math.max(rawTotal, runningCount) } : {}),
    waitingCount,
    ...(completedCount !== undefined ? { completedCount } : {}),
    ...(activeLabel ? { activeLabel } : {}),
    ...(urgentPrompt ? { urgentPrompt } : {}),
    ...(pendingAsk ? { pendingAsk } : {}),
    ...(locale ? { locale } : {}),
    ...(featuredIndex !== undefined ? { featuredIndex } : {}),
    ...(activeItems ? { activeItems } : {}),
    ...(state.suppressCompletionAlert === true ? { suppressCompletionAlert: true } : {}),
    updatedAt,
  };
}

/** Build ActivityKit APNs JSON payload guaranteed <= 4096 UTF-8 bytes; exported for unit tests. */
export function buildLiveActivityApnsPayload(payload: LiveActivityApnsPayload): LiveActivityApnsPayload {
  const rawAps = payload.aps;
  const state = sanitizeLiveActivityContentState(rawAps['content-state']);
  const timestamp = typeof rawAps.timestamp === 'number' && Number.isFinite(rawAps.timestamp)
    ? Math.floor(rawAps.timestamp)
    : Math.floor(Date.now() / 1000);
  const staleDate = typeof rawAps['stale-date'] === 'number' && Number.isFinite(rawAps['stale-date'])
    ? Math.floor(rawAps['stale-date'])
    : undefined;
  const dismissalDate = typeof rawAps['dismissal-date'] === 'number' && Number.isFinite(rawAps['dismissal-date'])
    ? Math.floor(rawAps['dismissal-date'])
    : undefined;
  const rawAlert = rawAps.alert && typeof rawAps.alert === 'object' && typeof rawAps.alert.title === 'string'
    ? {
        title: rawAps.alert.title,
        body: typeof rawAps.alert.body === 'string' ? rawAps.alert.body : '',
        ...(typeof rawAps.alert.sound === 'string' && rawAps.alert.sound ? { sound: rawAps.alert.sound } : {}),
      }
    : undefined;
  const alert = rawAps.event === 'start'
    ? (rawAlert && (rawAlert.title.trim() || rawAlert.body.trim())
        ? rawAlert
        : {
            title: state.activeLabel || 'IM.codes',
            body: state.urgentPrompt || 'Session active',
          })
    : rawAlert;

  const assemble = (
    nextState: LiveActivityContentState,
    nextAlert?: LiveActivityApnsPayload['aps']['alert'],
    includeAttributes = true,
    includeOptionalDates = true,
  ): LiveActivityApnsPayload => ({
    aps: {
      timestamp,
      event: rawAps.event,
      'content-state': nextState,
      ...(includeOptionalDates && staleDate !== undefined ? { 'stale-date': staleDate } : {}),
      ...(includeOptionalDates && dismissalDate !== undefined ? { 'dismissal-date': dismissalDate } : {}),
      ...(includeAttributes && rawAps.event === 'start'
        ? {
            'attributes-type': rawAps['attributes-type'] || LIVE_ACTIVITY_ATTRIBUTES_TYPE,
            attributes: rawAps.attributes ?? { startedAt: state.updatedAt },
          }
        : {}),
      ...(nextAlert ? { alert: nextAlert } : {}),
    },
  });

  const hasVisibleStartAlert = (cand: LiveActivityApnsPayload): boolean => {
    if (cand.aps.event !== 'start') return true;
    const al = cand.aps.alert;
    return Boolean(al && (al.title.trim().length > 0 || al.body.trim().length > 0));
  };
  const fits = (cand: LiveActivityApnsPayload) => apnsPayloadSize(cand as unknown as Record<string, unknown>) <= APNS_MAX_PAYLOAD_BYTES;
  const isSendable = (cand: LiveActivityApnsPayload) => fits(cand) && hasVisibleStartAlert(cand);

  const originalAlertTitle = alert?.title.trim() ?? '';
  const originalAlertBody = alert?.body.trim() ?? '';
  let workingState: LiveActivityContentState = {
    ...state,
    ...(state.pendingAsk ? { pendingAsk: { ...state.pendingAsk } } : {}),
    ...(state.activeItems ? { activeItems: state.activeItems.map((item) => ({ ...item })) } : {}),
  };
  if (rawAps.event === 'end' && workingState.pendingAsk) {
    delete workingState.pendingAsk;
  }
  let workingAlert = alert ? { ...alert } : undefined;
  let candidate = assemble(workingState, workingAlert);
  if (isSendable(candidate)) return candidate;

  // Step 0: When pendingAsk pushes the payload over 4096 bytes, shrink/drop its
  // optional display fields first (never truncating recommendedAnswer):
  // question -> recommendedLabel -> title.
  if (workingState.pendingAsk) {
    for (const field of ['question', 'recommendedLabel', 'title'] as const) {
      const value = workingState.pendingAsk[field];
      if (!value) continue;
      const fitted = fitStringFieldToApnsBudget(
        (v) => {
          const nextAsk = { ...workingState.pendingAsk!, ...(v ? { [field]: v } : {}) };
          if (!v) delete nextAsk[field];
          return assemble({ ...workingState, pendingAsk: nextAsk }, workingAlert) as unknown as Record<string, unknown>;
        },
        value,
        APNS_MAX_PAYLOAD_BYTES,
      );
      if (fitted) {
        workingState.pendingAsk[field] = fitted;
      } else {
        delete workingState.pendingAsk[field];
      }
      candidate = assemble(workingState, workingAlert);
      if (isSendable(candidate)) return candidate;
    }
  }

  // Step 1a: Drop or shrink detail strings across non-pinned activeItems (tail first).
  const pinnedIndex = workingState.featuredIndex ?? 0;
  if (workingState.activeItems) {
    for (let i = workingState.activeItems.length - 1; i >= 0; i -= 1) {
      if (workingState.pendingAsk && i === pinnedIndex) continue;
      const item = workingState.activeItems[i]!;
      if (item.detail) {
        const fittedDetail = fitStringFieldToApnsBudget(
          (d) => {
            const copyItems = workingState.activeItems!.map((entry, idx) => (idx === i ? { ...entry, ...(d ? { detail: d } : {}) } : entry));
            if (!d) delete copyItems[i]!.detail;
            return assemble({ ...workingState, activeItems: copyItems }, workingAlert) as unknown as Record<string, unknown>;
          },
          item.detail,
          APNS_MAX_PAYLOAD_BYTES,
        );
        if (fittedDetail) {
          item.detail = fittedDetail;
        } else {
          delete item.detail;
        }
        candidate = assemble(workingState, workingAlert);
        if (isSendable(candidate)) return candidate;
      }
    }
  }

  // Step 1b: If still over 4096 bytes with pendingAsk attached, drop pendingAsk cleanly
  // before shrinking the pinned item's detail, urgentPrompt, serverName, or activeItems.
  if (workingState.pendingAsk) {
    delete workingState.pendingAsk;
    candidate = assemble(workingState, workingAlert);
    if (isSendable(candidate)) return candidate;
  }

  // Step 1c: Shrink/drop any remaining detail string (e.g. pinned item).
  if (workingState.activeItems && workingState.activeItems[pinnedIndex]?.detail) {
    const item = workingState.activeItems[pinnedIndex]!;
    const fittedDetail = fitStringFieldToApnsBudget(
      (d) => {
        const copyItems = workingState.activeItems!.map((entry, idx) => (idx === pinnedIndex ? { ...entry, ...(d ? { detail: d } : {}) } : entry));
        if (!d) delete copyItems[pinnedIndex]!.detail;
        return assemble({ ...workingState, activeItems: copyItems }, workingAlert) as unknown as Record<string, unknown>;
      },
      item.detail!,
      APNS_MAX_PAYLOAD_BYTES,
    );
    if (fittedDetail) {
      item.detail = fittedDetail;
    } else {
      delete item.detail;
    }
    candidate = assemble(workingState, workingAlert);
    if (isSendable(candidate)) return candidate;
  }

  // Step 2: Shrink or drop urgentPrompt.
  if (workingState.urgentPrompt) {
    const fittedPrompt = fitStringFieldToApnsBudget(
      (p) => {
        const next = { ...workingState, ...(p ? { urgentPrompt: p } : {}) };
        if (!p) delete next.urgentPrompt;
        return assemble(next, workingAlert) as unknown as Record<string, unknown>;
      },
      workingState.urgentPrompt,
      APNS_MAX_PAYLOAD_BYTES,
    );
    if (fittedPrompt) {
      workingState.urgentPrompt = fittedPrompt;
    } else {
      delete workingState.urgentPrompt;
    }
    candidate = assemble(workingState, workingAlert);
    if (isSendable(candidate)) return candidate;
  }

  // Step 3: Truncate serverName strings across activeItems (tail first) without ever deleting them;
  // if shrinking to the minimum floor still overflows 4096 bytes, Step 4 pops tail items so every
  // retained item preserves a non-empty (truncated) serverName.
  const MIN_SERVER_NAME_CHARS = 6;
  if (workingState.activeItems) {
    for (let i = workingState.activeItems.length - 1; i >= 0; i -= 1) {
      const item = workingState.activeItems[i]!;
      if (item.serverName) {
        const chars = Array.from(item.serverName);
        const minChars = Math.min(chars.length, MIN_SERVER_NAME_CHARS);
        const minServerName = chars.length <= minChars
          ? item.serverName
          : truncateUtf8ByPrefix(item.serverName, minChars);
        const fittedServerName = fitStringFieldToApnsBudget(
          (s) => {
            const copyItems = workingState.activeItems!.map((entry, idx) => (idx === i ? { ...entry, serverName: s } : entry));
            return assemble({ ...workingState, activeItems: copyItems }, workingAlert) as unknown as Record<string, unknown>;
          },
          item.serverName,
          APNS_MAX_PAYLOAD_BYTES,
        );
        if (fittedServerName && Array.from(fittedServerName).length >= minChars) {
          item.serverName = fittedServerName;
          candidate = assemble(workingState, workingAlert);
          if (isSendable(candidate)) return candidate;
        } else {
          item.serverName = minServerName;
          candidate = assemble(workingState, workingAlert);
          if (isSendable(candidate)) return candidate;
        }
      }
    }
  }

  // Step 4: Trim tail activeItems (keeping highest-priority items at the front).
  if (workingState.activeItems) {
    while (workingState.activeItems.length > 0 && !fits(assemble(workingState, workingAlert))) {
      workingState.activeItems.pop();
    }
    if (workingState.activeItems.length === 0) {
      delete workingState.activeItems;
      delete workingState.featuredIndex;
    } else if (workingState.featuredIndex !== undefined) {
      workingState.featuredIndex = workingState.featuredIndex % workingState.activeItems.length;
    }
    candidate = assemble(workingState, workingAlert);
    if (isSendable(candidate)) return candidate;
  }

  // Step 5: Shrink activeLabel, then alert.body, then alert.title.
  if (workingState.activeLabel) {
    const fittedLabel = fitStringFieldToApnsBudget(
      (l) => {
        const next = { ...workingState, ...(l ? { activeLabel: l } : {}) };
        if (!l) delete next.activeLabel;
        return assemble(next, workingAlert) as unknown as Record<string, unknown>;
      },
      workingState.activeLabel,
      APNS_MAX_PAYLOAD_BYTES,
    );
    if (fittedLabel) {
      workingState.activeLabel = fittedLabel;
    } else {
      delete workingState.activeLabel;
    }
    candidate = assemble(workingState, workingAlert);
    if (isSendable(candidate)) return candidate;
  }

  if (workingAlert) {
    if (workingAlert.body) {
      workingAlert.body = fitStringFieldToApnsBudget(
        (b) => assemble(workingState, { ...workingAlert!, body: b }) as unknown as Record<string, unknown>,
        workingAlert.body,
        APNS_MAX_PAYLOAD_BYTES,
      );
      candidate = assemble(workingState, workingAlert);
      if (isSendable(candidate)) return candidate;
    }
    if (workingAlert.title) {
      workingAlert.title = fitStringFieldToApnsBudget(
        (t) => assemble(workingState, { ...workingAlert!, title: t }) as unknown as Record<string, unknown>,
        workingAlert.title,
        APNS_MAX_PAYLOAD_BYTES,
      );
      candidate = assemble(workingState, workingAlert);
      if (isSendable(candidate)) return candidate;
    }
  }

  // Step 6: Minimal guaranteed-budget fallback.
  // Shed optional counters (completedCount, then totalCount) and optional dates before ever
  // touching required fields. Push-to-Start requires attributes-type, attributes, visible
  // alert text (non-empty title or body), base counts/updatedAt, and suppressCompletionAlert when true.
  const baseState: LiveActivityContentState = {
    runningCount: workingState.runningCount,
    waitingCount: workingState.waitingCount,
    ...(workingState.suppressCompletionAlert === true ? { suppressCompletionAlert: true } : {}),
    updatedAt: workingState.updatedAt,
  };
  const stateVariants: LiveActivityContentState[] = [
    {
      ...baseState,
      ...(workingState.totalCount !== undefined ? { totalCount: workingState.totalCount } : {}),
      ...(workingState.completedCount !== undefined ? { completedCount: workingState.completedCount } : {}),
    },
    ...(workingState.totalCount !== undefined
      ? [{ ...baseState, totalCount: workingState.totalCount }]
      : []),
    ...(workingState.completedCount !== undefined
      ? [{ ...baseState, completedCount: workingState.completedCount }]
      : []),
    baseState,
  ];
  const alertVariants: Array<LiveActivityApnsPayload['aps']['alert'] | undefined> = [];
  if (workingAlert) {
    alertVariants.push(workingAlert);
    if (workingAlert.sound) {
      alertVariants.push({ title: workingAlert.title, body: workingAlert.body });
    }
    if (workingAlert.body) {
      alertVariants.push({ title: workingAlert.title || 'IM.codes', body: '' });
    }
  }
  if (rawAps.event === 'start') {
    if (originalAlertBody && !originalAlertTitle) {
      alertVariants.push({ title: '', body: originalAlertBody });
    }
    alertVariants.push({ title: originalAlertTitle || 'IM.codes', body: '' });
    alertVariants.push({ title: 'IM.codes', body: '' });
  } else {
    alertVariants.push(undefined);
  }

  for (const includeOptionalDates of [true, false]) {
    for (const st of stateVariants) {
      for (const al of alertVariants) {
        const nextCand = assemble(st, al, true, includeOptionalDates);
        if (isSendable(nextCand)) return nextCand;
      }
      if (rawAps.event === 'start') {
        if (originalAlertBody && !originalAlertTitle) {
          const fittedBody = fitStringFieldToApnsBudget(
            (b) => assemble(st, { title: '', body: b }, true, includeOptionalDates) as unknown as Record<string, unknown>,
            originalAlertBody,
            APNS_MAX_PAYLOAD_BYTES,
          );
          const nextCand = assemble(st, { title: '', body: fittedBody }, true, includeOptionalDates);
          if (isSendable(nextCand)) return nextCand;
        }
        const fittedTitle = fitStringFieldToApnsBudget(
          (t) => assemble(st, { title: t, body: '' }, true, includeOptionalDates) as unknown as Record<string, unknown>,
          originalAlertTitle || 'IM.codes',
          APNS_MAX_PAYLOAD_BYTES,
        );
        const nextCand = assemble(st, { title: fittedTitle, body: '' }, true, includeOptionalDates);
        if (isSendable(nextCand)) return nextCand;
      }
    }
  }

  throw new PushError(
    rawAps.event === 'start'
      ? 'APNs Live Activity start payload exceeds 4096-byte budget with required attributes and alert'
      : 'APNs Live Activity payload exceeds 4096-byte budget',
    false,
  );
}

const DEFAULT_APNS_HTTP2_TIMEOUT_MS = 10_000;
let apnsHttp2TimeoutMs = DEFAULT_APNS_HTTP2_TIMEOUT_MS;

export function setApnsHttp2TimeoutMsForTesting(ms: number): void {
  apnsHttp2TimeoutMs = Math.max(5, ms);
}

let http2ModulePromise: Promise<typeof import('node:http2')> | null = null;
function loadHttp2(): Promise<typeof import('node:http2')> {
  if (!http2ModulePromise) {
    http2ModulePromise = import('node:http2');
  }
  return http2ModulePromise;
}

/** Send APNs HTTP/2 request to a single host with caller-supplied headers and JSON body. */
async function sendApnsRawToHost(
  host: string,
  deviceToken: string,
  jwt: string,
  headers: {
    topic: string;
    pushType: string;
    priority: '5' | '10';
  },
  jsonBody: string,
): Promise<{ status: number; body: string }> {
  if (Buffer.byteLength(jsonBody, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    throw new PushError('APNs payload exceeds 4096-byte budget', false);
  }
  const { connect } = await loadHttp2();

  return new Promise((resolve, reject) => {
    const client = connect(`https://${host}`);
    let req: ReturnType<typeof client.request> | null = null;
    let settled = false;
    let status = 0;
    let data = '';

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.close?.(); } catch { /* ignore */ }
      try { client.close(); } catch { /* ignore */ }
      try { (client as { destroy?: () => void }).destroy?.(); } catch { /* ignore */ }
      cb();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new PushError(`APNs request timed out after ${apnsHttp2TimeoutMs}ms`, false)));
    }, apnsHttp2TimeoutMs);

    client.on('error', (err) => {
      finish(() => reject(err));
    });

    req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${deviceToken}`,
      'authorization': `bearer ${jwt}`,
      'apns-topic': headers.topic,
      'apns-push-type': headers.pushType,
      'apns-priority': headers.priority,
      'content-type': 'application/json',
    });

    req.setEncoding('utf8');
    req.on('response', (resHeaders) => { status = (resHeaders[':status'] as number) ?? 0; });
    req.on('data', (chunk: string) => { data += chunk; });
    req.on('end', () => { finish(() => resolve({ status, body: data })); });
    req.on('close', () => { finish(() => resolve({ status, body: data })); });
    req.on('error', (err) => { finish(() => reject(err)); });

    req.end(jsonBody);
  });
}

export async function sendApnsWithSandboxFallback(
  token: string,
  sendToHost: (host: string) => Promise<{ status: number; body: string }>,
): Promise<void> {
  // Try production first, fallback to sandbox for development tokens (Xcode builds).
  // APNs returns 400 BadDeviceToken on environment mismatch, or 410 Unregistered
  // when a dev device previously registered a Production/TestFlight token on the same bundle.
  const hosts = ['api.push.apple.com', 'api.sandbox.push.apple.com'];
  let prodUnregistered = false;

  for (let i = 0; i < hosts.length; i++) {
    const res = await sendToHost(hosts[i]!);
    if (res.status === 200) return;

    const isUnregistered = res.status === 410 || res.body.includes('Unregistered');
    const isBadDeviceToken = res.status === 400 && res.body.includes('BadDeviceToken');

    if (i === 0 && isBadDeviceToken) {
      logger.info({ token: token.slice(0, 10) }, 'APNs production rejected token, trying sandbox');
      continue;
    }

    if (i === 0 && isUnregistered) {
      prodUnregistered = true;
      logger.info({ token: token.slice(0, 10) }, 'APNs production returned Unregistered, trying sandbox');
      continue;
    }

    const unregistered = isUnregistered || (i === 1 && prodUnregistered && isBadDeviceToken);
    throw new PushError(`APNs ${res.status}: ${res.body}`, unregistered);
  }
}

/** Send APNs push via HTTP/2 (required by Apple). Returns { status, body }. */
async function sendApnsToHost(
  host: string, deviceToken: string, payload: PushPayload, jwt: string, bundleId: string,
): Promise<{ status: number; body: string }> {
  if (!isValidApnsDeviceToken(deviceToken)) {
    throw new PushError('Invalid APNs device token', false);
  }
  const jsonBody = JSON.stringify(buildApnsPayload(payload));
  return sendApnsRawToHost(
    host,
    deviceToken,
    jwt,
    { topic: bundleId, pushType: APNS_PUSH_TYPE_ALERT, priority: '10' },
    jsonBody,
  );
}

async function sendApns(deviceToken: string, payload: PushPayload, env: Env): Promise<void> {
  if (!isValidApnsDeviceToken(deviceToken)) {
    throw new PushError('Invalid APNs device token', false);
  }
  const jwt = await getApnsJwt(env);
  const bundleId = env.APNS_BUNDLE_ID ?? 'app.imcodes';
  await sendApnsWithSandboxFallback(deviceToken, (host) => sendApnsToHost(host, deviceToken, payload, jwt, bundleId));
}

export async function sendApnsLiveActivityToHost(
  host: string,
  token: string,
  bundleId: string,
  livePayload: LiveActivityApnsPayload,
  jwt: string,
): Promise<{ status: number; body: string }> {
  if (!isValidLiveActivityToken(token)) {
    throw new PushError('Invalid APNs Live Activity token', false);
  }
  const bounded = buildLiveActivityApnsPayload(livePayload);
  const jsonBody = JSON.stringify(bounded);
  return sendApnsRawToHost(
    host,
    token,
    jwt,
    {
      topic: `${bundleId}${LIVE_ACTIVITY_APNS_TOPIC_SUFFIX}`,
      pushType: APNS_PUSH_TYPE_LIVE_ACTIVITY,
      priority: bounded.aps.alert ? '10' : '5',
    },
    jsonBody,
  );
}

export async function sendApnsLiveActivity(
  token: string,
  bundleId: string,
  livePayload: LiveActivityApnsPayload,
  env: Env,
): Promise<void> {
  if (!isValidLiveActivityToken(token)) {
    throw new PushError('Invalid APNs Live Activity token', false);
  }
  const validBundleId = normalizeAndValidateLiveActivityBundleId(bundleId, env.APNS_BUNDLE_ID);
  if (!validBundleId) {
    throw new PushError('Invalid APNs bundleId for Live Activity', false);
  }
  const jwt = await getApnsJwt(env);
  const normalizedToken = token.trim().toLowerCase();
  await sendApnsWithSandboxFallback(normalizedToken, (host) =>
    sendApnsLiveActivityToHost(host, normalizedToken, validBundleId, livePayload, jwt),
  );
}

export interface AskResolvedSilentApnsPayload {
  serverId: string;
  session: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  resolvedAt: number;
  userId?: string;
  serverOrigin?: string;
}

function buildAskResolvedSilentApnsBody(payload: AskResolvedSilentApnsPayload): string {
  const encodedEventId = encodeAskQuestionEventIdFields(payload.eventId);
  const questionEventIdHash = payload.questionEventIdHash?.trim() || encodedEventId.questionEventIdHash;
  return JSON.stringify({
    aps: { 'content-available': 1 },
    type: ASK_ANSWER_RESOLVED_MSG,
    serverId: payload.serverId,
    session: payload.session,
    ...(payload.toolUseId ? { toolUseId: payload.toolUseId } : {}),
    ...(encodedEventId.questionEventId ? {
      eventId: encodedEventId.questionEventId,
      [PUSH_DATA_QUESTION_EVENT_ID_FIELD]: encodedEventId.questionEventId,
    } : {}),
    ...(questionEventIdHash ? { [PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD]: questionEventIdHash } : {}),
    resolvedAt: payload.resolvedAt,
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.serverOrigin ? { serverOrigin: payload.serverOrigin } : {}),
  });
}

export async function sendApnsAskResolvedSilentPush(
  deviceToken: string,
  payload: AskResolvedSilentApnsPayload,
  env: Env,
): Promise<void> {
  if (!isValidApnsDeviceToken(deviceToken)) {
    throw new PushError('Invalid APNs device token', false);
  }
  const jsonBody = buildAskResolvedSilentApnsBody(payload);
  if (Buffer.byteLength(jsonBody, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    throw new PushError('Ask-resolved silent APNs payload exceeds maximum size', false);
  }
  const jwt = await getApnsJwt(env);
  const bundleId = env.APNS_BUNDLE_ID ?? 'app.imcodes';
  await sendApnsWithSandboxFallback(deviceToken, (host) =>
    sendApnsRawToHost(
      host,
      deviceToken,
      jwt,
      {
        topic: bundleId,
        pushType: APNS_PUSH_TYPE_BACKGROUND,
        priority: '5',
      },
      jsonBody,
    ),
  );
}

export interface AskResolvedSilentPushParams {
  userId: string;
  serverId: string;
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  resolvedAt: number;
}

export async function dispatchAskResolvedSilentPush(
  params: AskResolvedSilentPushParams,
  env: Env,
): Promise<void> {
  try {
    const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
    const serverId = typeof params.serverId === 'string' ? params.serverId.trim() : '';
    const sessionName = typeof params.sessionName === 'string' ? params.sessionName.trim() : '';
    const toolUseId = typeof params.toolUseId === 'string' && params.toolUseId.trim()
      ? params.toolUseId.trim()
      : undefined;
    const eventId = typeof params.eventId === 'string' && params.eventId.trim()
      ? params.eventId.trim()
      : undefined;
    const encodedEventId = encodeAskQuestionEventIdFields(eventId);
    const questionEventIdHash = typeof params.questionEventIdHash === 'string' && params.questionEventIdHash.trim()
      ? params.questionEventIdHash.trim()
      : encodedEventId.questionEventIdHash;
    if (!userId || !serverId || !sessionName || !resolveAskQuestionKey(toolUseId, eventId ?? questionEventIdHash)) return;
    if (!env.DB) return;

    const hasApns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
    const configuredRelayUrl = env.PUSH_RELAY_URL?.trim();
    const iosRelayUrl = !hasApns ? (configuredRelayUrl || 'https://app.im.codes') : null;
    const relayClientSecret = configuredRelayUrl ? (env.PUSH_RELAY_CLIENT_SECRET?.trim() || undefined) : undefined;

    const rows = await env.DB.query<{ token: string }>(
      'SELECT token FROM push_tokens WHERE user_id = $1 AND platform = $2',
      [userId, PUSH_PLATFORM_IOS],
    );
    const validTokens = [...new Set(
      rows
        .map((r) => (typeof r.token === 'string' ? r.token.trim() : ''))
        .filter((t) => isValidApnsDeviceToken(t)),
    )];
    if (validTokens.length === 0) return;

    const serverOrigin = normalizeOriginUrl(env.SERVER_URL);
    const resolvedAt = typeof params.resolvedAt === 'number' && Number.isFinite(params.resolvedAt)
      ? params.resolvedAt
      : Date.now();
    const apnsPayload: AskResolvedSilentApnsPayload = {
      serverId,
      session: sessionName,
      ...(toolUseId ? { toolUseId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(questionEventIdHash ? { questionEventIdHash } : {}),
      resolvedAt,
      userId,
      ...(serverOrigin ? { serverOrigin } : {}),
    };

    await mapWithConcurrency(
      validTokens,
      PUSH_TOKEN_DISPATCH_CONCURRENCY,
      async (deviceToken) => {
        try {
          if (hasApns) {
            await sendApnsAskResolvedSilentPush(deviceToken, apnsPayload, env);
          } else if (iosRelayUrl) {
            await postToPushRelay(
              iosRelayUrl,
              {
                kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
                token: deviceToken,
                serverId,
                session: sessionName,
                ...(toolUseId ? { toolUseId } : {}),
                ...(encodedEventId.questionEventId
                  ? { [PUSH_DATA_QUESTION_EVENT_ID_FIELD]: encodedEventId.questionEventId }
                  : {}),
                ...(questionEventIdHash
                  ? { [PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD]: questionEventIdHash }
                  : {}),
                resolvedAt,
                userId,
                ...(serverOrigin ? { serverOrigin } : {}),
              },
              relayClientSecret,
              { maxAttempts: PUSH_RELAY_MAX_ATTEMPTS },
            );
          }
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          const isBadRequest = err instanceof PushError && errMessage.startsWith('Relay 400:');
          const logFn = isBadRequest ? logger.warn.bind(logger) : logger.debug.bind(logger);
          logFn(
            { token: deviceToken.slice(0, 10) + '...', err: errMessage, relayed: !hasApns },
            isBadRequest
              ? 'Ask-resolved silent push relay rejected request (400)'
              : 'Ask-resolved silent APNs push failed',
          );
          if (err instanceof PushError && err.unregistered) {
            await env.DB.execute('DELETE FROM push_tokens WHERE token = $1', [deviceToken]).catch(() => {});
          }
        }
      },
    );
  } catch (err) {
    logger.warn(
      { userId: params.userId, serverId: params.serverId, err: err instanceof Error ? err.message : err },
      'Ask-resolved silent push dispatch failed',
    );
  }
}

export interface MobileAssistantWakeApnsPayload {
  commandId: string;
  deviceId: string;
  command: MobileAssistantCommand;
  expiresAt: number;
  userId?: string;
  serverOrigin?: string;
}

export function buildMobileAssistantWakeApnsBody(payload: MobileAssistantWakeApnsPayload): string {
  return JSON.stringify({
    aps: {
      'content-available': 1,
    },
    type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
    commandId: payload.commandId,
    deviceId: payload.deviceId,
    command: payload.command,
    expiresAt: payload.expiresAt,
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.serverOrigin ? { serverOrigin: payload.serverOrigin } : {}),
  });
}

export async function sendApnsAlertPayload(
  deviceToken: string,
  jsonBody: string,
  env: Env,
  bundleIdOverride?: string,
): Promise<void> {
  if (!isValidApnsDeviceToken(deviceToken)) {
    throw new PushError('Invalid APNs device token', false);
  }
  if (Buffer.byteLength(jsonBody, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    throw new PushError('APNs alert payload exceeds maximum size', false);
  }
  const jwt = await getApnsJwt(env);
  const validOverride = bundleIdOverride
    ? normalizeAndValidateLiveActivityBundleId(bundleIdOverride, env.APNS_BUNDLE_ID)
    : null;
  const bundleId = validOverride ?? env.APNS_BUNDLE_ID ?? 'app.imcodes';
  await sendApnsWithSandboxFallback(deviceToken, (host) =>
    sendApnsRawToHost(
      host,
      deviceToken,
      jwt,
      {
        topic: bundleId,
        pushType: APNS_PUSH_TYPE_ALERT,
        priority: '10',
      },
      jsonBody,
    ),
  );
}

export async function sendApnsMobileAssistantWakePush(
  deviceToken: string,
  payload: MobileAssistantWakeApnsPayload,
  env: Env,
  bundleIdOverride?: string,
): Promise<void> {
  if (!isValidApnsDeviceToken(deviceToken)) {
    throw new PushError('Invalid APNs device token', false);
  }
  const jsonBody = buildMobileAssistantWakeApnsBody(payload);
  if (Buffer.byteLength(jsonBody, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    throw new PushError('Mobile assistant wake APNs payload exceeds maximum size', false);
  }
  const jwt = await getApnsJwt(env);
  const validOverride = bundleIdOverride
    ? normalizeAndValidateLiveActivityBundleId(bundleIdOverride, env.APNS_BUNDLE_ID)
    : null;
  const bundleId = validOverride ?? env.APNS_BUNDLE_ID ?? 'app.imcodes';
  await sendApnsWithSandboxFallback(deviceToken, (host) =>
    sendApnsRawToHost(
      host,
      deviceToken,
      jwt,
      {
        topic: bundleId,
        pushType: APNS_PUSH_TYPE_BACKGROUND,
        priority: '5',
      },
      jsonBody,
    ),
  );
}

export interface MobileAssistantWakePushParams {
  userId: string;
  deviceId: string;
  platform?: MobileAssistantPlatform;
  commandId: string;
  command: MobileAssistantCommand;
  pushToken?: string | null;
  pushBundleId?: string | null;
  expiresAt: number;
}

function buildMobileAssistantWakeData(payload: MobileAssistantWakeApnsPayload): Record<string, string> {
  return {
    type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
    commandId: payload.commandId,
    deviceId: payload.deviceId,
    command: payload.command,
    expiresAt: String(Math.trunc(payload.expiresAt)),
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.serverOrigin ? { serverOrigin: payload.serverOrigin } : {}),
  };
}

export async function dispatchMobileAssistantWakePush(
  params: MobileAssistantWakePushParams,
  env: Env,
): Promise<void> {
  try {
    const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
    if (!userId || !env.DB) return;

    const targetPlatform: MobileAssistantPlatform = params.platform ?? MOBILE_ASSISTANT_PLATFORM.IOS;
    const serverOrigin = normalizeOriginUrl(env.SERVER_URL);
    const wakePayload: MobileAssistantWakeApnsPayload = {
      commandId: params.commandId,
      deviceId: params.deviceId,
      command: params.command,
      expiresAt: params.expiresAt,
      userId,
      ...(serverOrigin ? { serverOrigin } : {}),
    };

    const configuredRelayUrl = env.PUSH_RELAY_URL?.trim();
    const relayClientSecret = configuredRelayUrl ? (env.PUSH_RELAY_CLIENT_SECRET?.trim() || undefined) : undefined;

    if (targetPlatform === MOBILE_ASSISTANT_PLATFORM.ANDROID) {
      const wakeData = buildMobileAssistantWakeData(wakePayload);

      // Channel 1: cluster-wide SSE push_stream silent wake (reaches withoutFcm Android builds immediately).
      await globalTaskHub.notifyPushStream(env.DB, {
        userId,
        eventId: `ma_${params.commandId}`,
        title: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
        body: '',
        data: wakeData,
      }).catch((err: unknown) => {
        logger.debug(
          { userId, commandId: params.commandId, err: err instanceof Error ? err.message : err },
          'Mobile assistant SSE silent wake publish failed',
        );
      });

      const hasFcm = !!env.FCM_SERVICE_ACCOUNT_JSON?.trim();
      const hasJpush = !!(env.JPUSH_APP_KEY?.trim() && env.JPUSH_MASTER_SECRET?.trim());
      const androidRelayUrl = configuredRelayUrl || 'https://app.im.codes';

      const rows = await env.DB.query<{ token: string; platform: string }>(
        'SELECT token, platform FROM push_tokens WHERE user_id = $1 AND platform IN ($2, $3)',
        [userId, PUSH_PLATFORM_ANDROID_FCM, PUSH_PLATFORM_ANDROID_JPUSH],
      );

      const fcmTokens = new Set<string>();
      const jpushTokens = new Set<string>();
      for (const r of rows) {
        const token = typeof r.token === 'string' ? r.token.trim() : '';
        if (!token || token.length > MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) continue;
        if (r.platform === PUSH_PLATFORM_ANDROID_JPUSH) {
          jpushTokens.add(token);
        } else if (r.platform === PUSH_PLATFORM_ANDROID_FCM) {
          fcmTokens.add(token);
        }
      }
      const explicitToken = typeof params.pushToken === 'string' ? params.pushToken.trim() : '';
      if (explicitToken && explicitToken.length <= MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) {
        if (jpushTokens.has(explicitToken)) {
          // Already categorized as JPush.
        } else if (fcmTokens.has(explicitToken)) {
          // Already categorized as FCM.
        } else if (!hasFcm && hasJpush && fcmTokens.size === 0) {
          jpushTokens.add(explicitToken);
        } else {
          fcmTokens.add(explicitToken);
        }
      }

      const targets: Array<{ platform: typeof PUSH_PLATFORM_ANDROID_FCM | typeof PUSH_PLATFORM_ANDROID_JPUSH; token: string }> = [];
      for (const token of fcmTokens) {
        targets.push({ platform: PUSH_PLATFORM_ANDROID_FCM, token });
      }
      for (const token of jpushTokens) {
        targets.push({ platform: PUSH_PLATFORM_ANDROID_JPUSH, token });
      }
      if (targets.length === 0) return;

      await mapWithConcurrency(
        targets,
        PUSH_TOKEN_DISPATCH_CONCURRENCY,
        async ({ platform: pushPlatform, token: deviceToken }) => {
          try {
            if (pushPlatform === PUSH_PLATFORM_ANDROID_FCM) {
              if (hasFcm) {
                await sendFcmMobileAssistantWakePush(
                  deviceToken,
                  wakePayload,
                  env.FCM_SERVICE_ACCOUNT_JSON!,
                  env.FCM_PROJECT_ID,
                );
              } else {
                await postToPushRelay(
                  androidRelayUrl,
                  {
                    kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
                    platform: PUSH_PLATFORM_ANDROID_FCM,
                    token: deviceToken,
                    commandId: params.commandId,
                    deviceId: params.deviceId,
                    command: params.command,
                    expiresAt: params.expiresAt,
                    userId,
                    ...(serverOrigin ? { serverOrigin } : {}),
                  },
                  relayClientSecret,
                  { maxAttempts: PUSH_RELAY_MAX_ATTEMPTS },
                );
              }
            } else if (hasJpush) {
              await sendJpushMobileAssistantWakePush(
                deviceToken,
                wakePayload,
                env.JPUSH_APP_KEY!,
                env.JPUSH_MASTER_SECRET!,
              );
            } else {
              await postToPushRelay(
                androidRelayUrl,
                {
                  kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
                  platform: PUSH_PLATFORM_ANDROID_JPUSH,
                  token: deviceToken,
                  commandId: params.commandId,
                  deviceId: params.deviceId,
                  command: params.command,
                  expiresAt: params.expiresAt,
                  userId,
                  ...(serverOrigin ? { serverOrigin } : {}),
                },
                relayClientSecret,
                { maxAttempts: PUSH_RELAY_MAX_ATTEMPTS },
              );
            }
          } catch (err) {
            const errMessage = err instanceof Error ? err.message : String(err);
            logger.debug(
              { platform: pushPlatform, token: deviceToken.slice(0, 10) + '...', err: errMessage },
              'Mobile assistant Android wake silent push failed',
            );
            if (err instanceof PushError && err.unregistered) {
              await env.DB.execute('DELETE FROM push_tokens WHERE token = $1', [deviceToken]).catch(() => {});
            }
          }
        },
      );
      return;
    }

    if (targetPlatform !== MOBILE_ASSISTANT_PLATFORM.IOS) return;

    const hasApns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
    const iosRelayUrl = !hasApns ? (configuredRelayUrl || 'https://app.im.codes') : null;

    const tokenSet = new Set<string>();
    const explicitToken = typeof params.pushToken === 'string' ? params.pushToken.trim() : '';
    if (explicitToken && isValidApnsDeviceToken(explicitToken)) {
      tokenSet.add(explicitToken);
    } else {
      const rows = await env.DB.query<{ token: string }>(
        'SELECT token FROM push_tokens WHERE user_id = $1 AND platform = $2',
        [userId, PUSH_PLATFORM_IOS],
      );
      for (const r of rows) {
        const token = typeof r.token === 'string' ? r.token.trim() : '';
        if (isValidApnsDeviceToken(token)) tokenSet.add(token);
      }
    }
    const validTokens = [...tokenSet];
    if (validTokens.length === 0) return;

    const bundleId = typeof params.pushBundleId === 'string' && params.pushBundleId.trim()
      ? params.pushBundleId.trim()
      : undefined;

    await mapWithConcurrency(
      validTokens,
      PUSH_TOKEN_DISPATCH_CONCURRENCY,
      async (deviceToken) => {
        try {
          if (hasApns) {
            await sendApnsMobileAssistantWakePush(deviceToken, wakePayload, env, bundleId);
          } else if (iosRelayUrl) {
            await postToPushRelay(
              iosRelayUrl,
              {
                kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
                token: deviceToken,
                commandId: params.commandId,
                deviceId: params.deviceId,
                command: params.command,
                expiresAt: params.expiresAt,
                userId,
                ...(bundleId ? { bundleId } : {}),
                ...(serverOrigin ? { serverOrigin } : {}),
              },
              relayClientSecret,
              { maxAttempts: PUSH_RELAY_MAX_ATTEMPTS },
            );
          }
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          logger.debug(
            { token: deviceToken.slice(0, 10) + '...', err: errMessage, relayed: !hasApns },
            'Mobile assistant wake silent push failed',
          );
          if (err instanceof PushError && err.unregistered) {
            await env.DB.execute('DELETE FROM push_tokens WHERE token = $1', [deviceToken]).catch(() => {});
          }
        }
      },
    );
  } catch (err) {
    logger.warn(
      { userId: params.userId, commandId: params.commandId, err: err instanceof Error ? err.message : err },
      'Mobile assistant wake push dispatch failed',
    );
  }
}

// ── FCM HTTP v1 (Android) ────────────────────────────────────────────────────

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_FCM_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_TOKEN_REFRESH_LEEWAY_MS = 5 * 60 * 1000;

interface FcmServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface FcmTokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

const fcmTokenCache = new Map<string, FcmTokenCacheEntry>();
const fcmTokenFlights = new Map<string, Promise<string>>();

/** Clear FCM OAuth state between tests and after credential rotation. */
export function resetFcmAuthCacheForTesting(): void {
  fcmTokenCache.clear();
  fcmTokenFlights.clear();
}

function parseFcmServiceAccount(raw: string): FcmServiceAccount {
  const source = raw.trim();
  if (!source) throw new Error('FCM_SERVICE_ACCOUNT_JSON is empty');

  let json = source;
  if (!source.startsWith('{')) {
    try {
      json = Buffer.from(source, 'base64').toString('utf8');
    } catch {
      throw new Error('FCM_SERVICE_ACCOUNT_JSON is not valid JSON or base64 JSON');
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('FCM_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('FCM service account must be a JSON object');
  const value = parsed as Record<string, unknown>;
  const projectId = typeof value.project_id === 'string' ? value.project_id.trim() : '';
  const clientEmail = typeof value.client_email === 'string' ? value.client_email.trim() : '';
  const privateKey = typeof value.private_key === 'string' ? value.private_key.replace(/\\n/g, '\n') : '';
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('FCM service account requires project_id, client_email, and private_key');
  }
  const tokenUri = typeof value.token_uri === 'string' && value.token_uri.trim()
    ? value.token_uri.trim()
    : DEFAULT_FCM_TOKEN_URI;
  let parsedUri: URL;
  try {
    parsedUri = new URL(tokenUri);
  } catch {
    throw new Error('FCM service account token_uri must be a valid HTTPS URL');
  }
  if (parsedUri.protocol !== 'https:') throw new Error('FCM service account token_uri must use HTTPS');
  return { project_id: projectId, client_email: clientEmail, private_key: privateKey, token_uri: parsedUri.toString() };
}

const DEFAULT_FCM_HTTP_TIMEOUT_MS = 10_000;

async function fetchFcmAccessToken(account: FcmServiceAccount): Promise<FcmTokenCacheEntry> {
  const tokenUri = account.token_uri ?? DEFAULT_FCM_TOKEN_URI;
  const key = await importPKCS8(account.private_key, 'RS256');
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(account.client_email)
    .setSubject(account.client_email)
    .setAudience(tokenUri)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);

  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(DEFAULT_FCM_HTTP_TIMEOUT_MS),
  });
  const text = await response.text().catch(() => '');
  let body: { access_token?: unknown; expires_in?: unknown; error?: unknown } = {};
  try { body = JSON.parse(text) as typeof body; } catch { /* handled below */ }
  if (!response.ok || typeof body.access_token !== 'string') {
    throw new Error(`FCM OAuth token request failed (${response.status}): ${text}`);
  }
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
    ? body.expires_in
    : 3600;
  return {
    accessToken: body.access_token,
    expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
  };
}

async function getFcmAccessToken(account: FcmServiceAccount): Promise<string> {
  const cacheKey = `${account.project_id}:${account.client_email}`;
  const cached = fcmTokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - FCM_TOKEN_REFRESH_LEEWAY_MS) return cached.accessToken;

  const existingFlight = fcmTokenFlights.get(cacheKey);
  if (existingFlight) return existingFlight;

  const flight = (async () => {
    const entry = await fetchFcmAccessToken(account);
    fcmTokenCache.set(cacheKey, entry);
    return entry.accessToken;
  })();
  fcmTokenFlights.set(cacheKey, flight);
  try {
    return await flight;
  } finally {
    if (fcmTokenFlights.get(cacheKey) === flight) fcmTokenFlights.delete(cacheKey);
  }
}

function fcmData(payload: PushPayload): Record<string, string> {
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload.data ?? {})) {
    if (value !== undefined && value !== null) data[key] = String(value);
  }
  return data;
}

function fcmErrorIsUnregistered(status: number, text: string): boolean {
  let body: { error?: { status?: string; details?: Array<{ errorCode?: string }> } } = {};
  try { body = JSON.parse(text) as typeof body; } catch { /* non-JSON error */ }
  const details = body.error?.details ?? [];
  const hasUnregisteredDetail = details.some((detail) => detail?.errorCode === 'UNREGISTERED');
  return status === 410 || hasUnregisteredDetail;
}

export async function sendFcm(
  deviceToken: string,
  payload: PushPayload,
  serviceAccountRaw: string,
  projectIdOverride?: string,
): Promise<void> {
  const account = parseFcmServiceAccount(serviceAccountRaw);
  const projectId = projectIdOverride?.trim() || account.project_id;
  if (!projectId) throw new Error('FCM project_id is required');
  const cacheKey = `${projectId}:${account.client_email}`;
  const data = fcmData(payload);
  const message: Record<string, unknown> = {
    token: deviceToken,
    notification: { title: payload.title, body: payload.body },
    android: {
      priority: 'HIGH',
      notification: { sound: 'default' },
    },
  };
  if (Object.keys(data).length > 0) message.data = data;

  let retriedAuth = false;
  while (true) {
    const accessToken = await getFcmAccessToken({ ...account, project_id: projectId });
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(DEFAULT_FCM_HTTP_TIMEOUT_MS),
      },
    );
    const text = await response.text().catch(() => '');
    if (response.ok) return;
    if (response.status === 401 && !retriedAuth) {
      fcmTokenCache.delete(cacheKey);
      retriedAuth = true;
      continue;
    }
    throw new PushError(`FCM ${response.status}: ${text}`, fcmErrorIsUnregistered(response.status, text));
  }
}

/**
 * Send a silent, high-priority data-only FCM message to wake an Android device
 * for a pending mobile assistant command (no visible notification block).
 */
export async function sendFcmMobileAssistantWakePush(
  deviceToken: string,
  payload: MobileAssistantWakeApnsPayload,
  serviceAccountRaw: string,
  projectIdOverride?: string,
): Promise<void> {
  const account = parseFcmServiceAccount(serviceAccountRaw);
  const projectId = projectIdOverride?.trim() || account.project_id;
  if (!projectId) throw new Error('FCM project_id is required');
  const cacheKey = `${projectId}:${account.client_email}`;
  const remainingSec = Math.max(10, Math.min(300, Math.ceil((payload.expiresAt - Date.now()) / 1000)));
  const message: Record<string, unknown> = {
    token: deviceToken,
    data: buildMobileAssistantWakeData(payload),
    android: {
      priority: 'HIGH',
      ttl: `${remainingSec}s`,
    },
  };

  let retriedAuth = false;
  while (true) {
    const accessToken = await getFcmAccessToken({ ...account, project_id: projectId });
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(DEFAULT_FCM_HTTP_TIMEOUT_MS),
      },
    );
    const text = await response.text().catch(() => '');
    if (response.ok) return;
    if (response.status === 401 && !retriedAuth) {
      fcmTokenCache.delete(cacheKey);
      retriedAuth = true;
      continue;
    }
    throw new PushError(`FCM ${response.status}: ${text}`, fcmErrorIsUnregistered(response.status, text));
  }
}

// ── JPush (极光推送, China Android) ───────────────────────────────────────────
//
// API doc: https://docs.jiguang.cn/jpush/server/push/rest_api_v3_push
//
// `registrationId` is the JPush RegistrationID returned by the JPush SDK on
// device init — opaque to us, just stored as push_tokens.token.
//
// Error codes that indicate the device is gone (we should delete the token):
//   1003  invalid registration_id format
//   1011  no valid users / registration_id targets
//   1020  registration_id does not exist
// See: https://docs.jiguang.cn/jpush/server/push/server_error_code

export const JPUSH_API_URL = 'https://api.jpush.cn/v3/push';

/** JPush error codes that mean the token is dead and should be unregistered. */
const JPUSH_UNREGISTERED_CODES: ReadonlySet<number> = new Set([1003, 1011, 1020]);

export async function sendJpush(
  registrationId: string,
  payload: PushPayload,
  appKey: string,
  masterSecret: string,
): Promise<void> {
  const auth = Buffer.from(`${appKey}:${masterSecret}`).toString('base64');
  const requestBody = {
    platform: ['android'],
    audience: { registration_id: [registrationId] },
    notification: {
      android: {
        alert: payload.body,
        title: payload.title,
        extras: payload.data ?? {},
        // priority 1 (high) — developer-tool notifications should arrive
        // promptly but are not life-critical. Value 2 (max) is reserved by
        // most vendors for IM-class and triggers stricter quota checks.
        // Highest-level security warning (remote desktop auto unlock) uses max priority 2.
        priority: (payload.type === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP || isMandatorySecurityPush(payload)) ? 2 : 1,
        // Maps to Android Notification.CATEGORY_SERVICE — matches what this
        // app actually emits ("AI agent finished a task", "session needs
        // your attention"). NOT 'msg' / CATEGORY_MESSAGE: that's the IM
        // chat category, which requires IM-class qualification at every
        // vendor (Huawei / Xiaomi / OPPO / vivo) and would be rejected on
        // review for a developer tool.
        category: 'service',
        ...(payload.badge != null
          ? { badge_set_num: payload.badge, badge_class: 'com.im.codes.MainActivity' }
          : {}),
      },
    },
    options: {
      // 24h retention if device offline; matches FCM / APNs defaults
      time_to_live: 86400,
    },
  };

  const res = await fetch(JPUSH_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    // JPush returns `{"error":{"code":1011,"message":"..."}}` on failure.
    let code: number | null = null;
    try {
      const parsed = JSON.parse(errBody) as { error?: { code?: number } };
      if (typeof parsed?.error?.code === 'number') code = parsed.error.code;
    } catch { /* not JSON */ }
    const unregistered = code !== null && JPUSH_UNREGISTERED_CODES.has(code);
    throw new PushError(`JPush ${res.status} (code=${code ?? '?'}): ${errBody}`, unregistered);
  }
}

/**
 * Send a silent JPush custom message (`message` only, no visible `notification`)
 * to wake a China Android device for a pending mobile assistant command.
 */
export async function sendJpushMobileAssistantWakePush(
  registrationId: string,
  payload: MobileAssistantWakeApnsPayload,
  appKey: string,
  masterSecret: string,
): Promise<void> {
  const auth = Buffer.from(`${appKey}:${masterSecret}`).toString('base64');
  const remainingSec = Math.max(10, Math.min(300, Math.ceil((payload.expiresAt - Date.now()) / 1000)));
  const requestBody = {
    platform: ['android'],
    audience: { registration_id: [registrationId] },
    message: {
      msg_content: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
      content_type: 'application/json',
      extras: buildMobileAssistantWakeData(payload),
    },
    options: {
      time_to_live: remainingSec,
    },
  };

  const res = await fetch(JPUSH_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    let code: number | null = null;
    try {
      const parsed = JSON.parse(errBody) as { error?: { code?: number } };
      if (typeof parsed?.error?.code === 'number') code = parsed.error.code;
    } catch { /* not JSON */ }
    const unregistered = code !== null && JPUSH_UNREGISTERED_CODES.has(code);
    throw new PushError(`JPush ${res.status} (code=${code ?? '?'}): ${errBody}`, unregistered);
  }
}
