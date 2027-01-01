import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_CAPABILITY,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_SUBPATH,
  clampMobileAssistantListLimit,
  clampMobileAssistantTimeoutMs,
  emptyMobileAssistantCapabilities,
  exceedsJsonByteLimit,
  isMobileAssistantCommand,
  normalizeCachedLocation,
  normalizeCapabilities,
  normalizeCommandId,
  normalizeDeviceId,
  normalizeDeviceName,
  normalizeOptionalOsVersion,
  normalizePlatform,
  sanitizeMobileAssistantErrorText,
  validateMobileAssistantCommandPayload,
  type MobileAssistantCachedLocation,
  type MobileAssistantCapabilities,
  type MobileAssistantDeviceSummary,
  type MobileAssistantPendingCommand,
  type MobileAssistantPlatform,
} from '../../../shared/mobile-assistant.js';
import { APNS_BUNDLE_ID_RE } from '../../../shared/push-notifications.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import {
  publishMobileAssistantCommandResult,
  publishMobileAssistantWake,
  registerMobileAssistantWaiter,
} from '../services/mobile-assistant-hub.js';
import { evaluateMobileAssistantGeofences } from '../services/mobile-assistant-geofences.js';
import { mobileAssistantGeofenceRoutes } from './mobile-assistant-geofences.js';
import logger from '../util/logger.js';
import { dispatchMobileAssistantWakePush, isValidApnsDeviceToken } from './push.js';

export const mobileAssistantRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

mobileAssistantRoutes.route('/', mobileAssistantGeofenceRoutes);

interface DeviceRow {
  user_id: string;
  device_id: string;
  platform: string;
  device_name: string;
  os_version: string | null;
  capabilities_json: string;
  push_token: string | null;
  push_bundle_id: string | null;
  cached_location_json: string | null;
  cached_location_at: number | string | null;
  last_seen_at: number | string;
  created_at: number | string;
  updated_at: number | string;
}

interface CommandRow {
  id: string;
  user_id: string;
  device_id: string;
  command: string;
  payload_json: string;
  status: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number | string;
  expires_at: number | string;
  completed_at: number | string | null;
}

function toNumberOrNull(val: number | string | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function parseCapabilitiesJson(raw: string | null | undefined): MobileAssistantCapabilities {
  if (!raw) return emptyMobileAssistantCapabilities();
  try {
    return normalizeCapabilities(JSON.parse(raw)) ?? emptyMobileAssistantCapabilities();
  } catch {
    return emptyMobileAssistantCapabilities();
  }
}

function parseCachedLocationJson(raw: string | null | undefined, fallbackAt: number | null): MobileAssistantCachedLocation | null {
  if (!raw) return null;
  try {
    return normalizeCachedLocation(JSON.parse(raw), fallbackAt ?? Date.now());
  } catch {
    return null;
  }
}

function parseObjectJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseAnyJson(raw: string | null | undefined): unknown {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function toDeviceSummary(row: DeviceRow): MobileAssistantDeviceSummary {
  const cachedLocationAt = toNumberOrNull(row.cached_location_at);
  const platform: MobileAssistantPlatform = normalizePlatform(row.platform) ?? 'other';
  return {
    deviceId: row.device_id,
    platform,
    deviceName: row.device_name,
    osVersion: row.os_version ?? null,
    capabilities: parseCapabilitiesJson(row.capabilities_json),
    // Never leak raw APNs/FCM push tokens in list responses.
    hasPushToken: Boolean(row.push_token && row.push_token.trim().length > 0),
    pushBundleId: row.push_bundle_id ?? null,
    cachedLocation: parseCachedLocationJson(row.cached_location_json, cachedLocationAt),
    cachedLocationAt,
    lastSeenAt: toNumberOrNull(row.last_seen_at) ?? 0,
    updatedAt: toNumberOrNull(row.updated_at) ?? 0,
  };
}

function toPendingCommand(row: CommandRow): MobileAssistantPendingCommand | null {
  if (!isMobileAssistantCommand(row.command)) return null;
  return {
    commandId: row.id,
    deviceId: row.device_id,
    command: row.command,
    payload: parseObjectJson(row.payload_json),
    createdAt: toNumberOrNull(row.created_at) ?? 0,
    expiresAt: toNumberOrNull(row.expires_at) ?? 0,
  };
}

type MobileAssistantRouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveOwnerOnlyAuthority(c: MobileAssistantRouteContext, allowOwnerDaemon: boolean) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (!allowOwnerDaemon && authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' }, 403),
    };
  }
  return { ok: true as const, actorUserId: authority.actorUserId };
}

function buildMergedCachedLocationExpr(
  existingJsonCol: string,
  existingAtCol: string,
  incomingJsonParam: string,
  incomingAtParam: string,
): string {
  // Cast incoming parameters explicitly to text/bigint before converting to jsonb so
  // PostgreSQL never infers $3 as jsonb inside the CASE expression.
  const incomingText = `${incomingJsonParam}::text`;
  const incomingJsonb = `(${incomingText})::jsonb`;
  const incomingAt = `${incomingAtParam}::bigint`;
  return `CASE
    WHEN ${existingAtCol} IS NULL OR ${existingAtCol} < ${incomingAt} THEN ${incomingText}
    WHEN ${existingAtCol} = ${incomingAt}
         AND ${existingJsonCol} IS NOT NULL
         AND ${existingJsonCol} ~ '^\\s*\\{'
         AND (${existingJsonCol}::jsonb -> 'latitude') = (${incomingJsonb} -> 'latitude')
         AND (${existingJsonCol}::jsonb -> 'longitude') = (${incomingJsonb} -> 'longitude')
      THEN (
        jsonb_strip_nulls(jsonb_build_object(
          'address', CASE WHEN jsonb_typeof(${existingJsonCol}::jsonb -> 'address') = 'string'
            THEN NULLIF(BTRIM(${existingJsonCol}::jsonb ->> 'address'), '') END,
          'locality', CASE WHEN jsonb_typeof(${existingJsonCol}::jsonb -> 'locality') = 'string'
            THEN NULLIF(BTRIM(${existingJsonCol}::jsonb ->> 'locality'), '') END
        )) || ${incomingJsonb}
      )::text
    WHEN ${existingAtCol} = ${incomingAt} THEN ${incomingText}
    ELSE ${existingJsonCol}
  END`;
}

const REGISTER_CACHED_LOCATION_JSON_EXPR = `CASE
         WHEN $14 AND EXCLUDED.cached_location_json IS NULL THEN NULL
         WHEN $14 THEN ${buildMergedCachedLocationExpr(
           'mobile_assistant_devices.cached_location_json',
           'mobile_assistant_devices.cached_location_at',
           'EXCLUDED.cached_location_json',
           'EXCLUDED.cached_location_at',
         )}
         ELSE mobile_assistant_devices.cached_location_json
       END`;

const UPDATE_CACHED_LOCATION_JSON_EXPR = buildMergedCachedLocationExpr(
  'cached_location_json',
  'cached_location_at',
  '$3',
  '$4',
);

mobileAssistantRoutes.post(MOBILE_ASSISTANT_SUBPATH.DEVICES_REGISTER, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const deviceId = normalizeDeviceId(body.deviceId);
  const platform = normalizePlatform(body.platform);
  const deviceName = normalizeDeviceName(body.deviceName);
  const osVersion = normalizeOptionalOsVersion(body.osVersion);
  const capabilities = body.capabilities === undefined
    ? emptyMobileAssistantCapabilities()
    : normalizeCapabilities(body.capabilities);
  if (!deviceId || !platform || !deviceName || osVersion === null || !capabilities) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid device registration fields' }, 400);
  }

  let pushToken: string | null | undefined;
  if (body.pushToken !== undefined) {
    if (body.pushToken === null || body.pushToken === '') {
      pushToken = null;
    } else if (typeof body.pushToken === 'string') {
      const trimmed = body.pushToken.trim();
      if (trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_PUSH_TOKEN_CHARS) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'pushToken too long' }, 400);
      }
      if (platform === 'ios' && !isValidApnsDeviceToken(trimmed)) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid iOS pushToken' }, 400);
      }
      pushToken = trimmed;
    } else {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid pushToken' }, 400);
    }
  }

  let pushBundleId: string | null | undefined;
  if (body.pushBundleId !== undefined) {
    if (body.pushBundleId === null || body.pushBundleId === '') {
      pushBundleId = null;
    } else if (typeof body.pushBundleId === 'string') {
      const trimmed = body.pushBundleId.trim();
      if (trimmed.length > MOBILE_ASSISTANT_LIMITS.MAX_BUNDLE_ID_CHARS || !APNS_BUNDLE_ID_RE.test(trimmed)) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid pushBundleId' }, 400);
      }
      pushBundleId = trimmed;
    } else {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid pushBundleId' }, 400);
    }
  }

  const now = Date.now();
  let cachedLocationJson: string | null | undefined;
  let cachedLocationAt: number | null | undefined;
  if (body.cachedLocation !== undefined) {
    if (body.cachedLocation === null) {
      cachedLocationJson = null;
      cachedLocationAt = null;
    } else {
      const loc = normalizeCachedLocation(body.cachedLocation, now);
      if (!loc) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid cachedLocation' }, 400);
      }
      cachedLocationJson = JSON.stringify(loc);
      cachedLocationAt = loc.timestampMs;
    }
  }

  await c.env.DB.execute(
    `INSERT INTO mobile_assistant_devices (
       user_id, device_id, platform, device_name, os_version, capabilities_json,
       push_token, push_bundle_id, cached_location_json, cached_location_at,
       last_seen_at, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $11)
     ON CONFLICT (user_id, device_id) DO UPDATE SET
       platform = EXCLUDED.platform,
       device_name = EXCLUDED.device_name,
       os_version = COALESCE(EXCLUDED.os_version, mobile_assistant_devices.os_version),
       capabilities_json = EXCLUDED.capabilities_json,
       push_token = CASE WHEN $12 THEN EXCLUDED.push_token ELSE mobile_assistant_devices.push_token END,
       push_bundle_id = CASE WHEN $13 THEN EXCLUDED.push_bundle_id ELSE mobile_assistant_devices.push_bundle_id END,
       cached_location_json = ${REGISTER_CACHED_LOCATION_JSON_EXPR},
       cached_location_at = CASE
         WHEN $14 AND EXCLUDED.cached_location_json IS NULL THEN NULL
         WHEN $14 AND (mobile_assistant_devices.cached_location_at IS NULL OR mobile_assistant_devices.cached_location_at <= EXCLUDED.cached_location_at)
           THEN EXCLUDED.cached_location_at
         ELSE mobile_assistant_devices.cached_location_at
       END,
       last_seen_at = EXCLUDED.last_seen_at,
       updated_at = EXCLUDED.updated_at`,
    [
      auth.actorUserId,
      deviceId,
      platform,
      deviceName,
      osVersion ?? null,
      JSON.stringify(capabilities),
      pushToken ?? null,
      pushBundleId ?? null,
      cachedLocationJson ?? null,
      cachedLocationAt ?? null,
      now,
      pushToken !== undefined,
      pushBundleId !== undefined,
      cachedLocationJson !== undefined,
    ],
  );

  const row = await c.env.DB.queryOne<DeviceRow>(
    `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
            push_token, push_bundle_id, cached_location_json, cached_location_at,
            last_seen_at, created_at, updated_at
       FROM mobile_assistant_devices
      WHERE user_id = $1 AND device_id = $2`,
    [auth.actorUserId, deviceId],
  );

  return c.json({
    ok: true,
    device: row ? toDeviceSummary(row) : null,
  });
});

mobileAssistantRoutes.get(MOBILE_ASSISTANT_SUBPATH.DEVICES, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, true);
  if (!auth.ok) return auth.response;

  const rows = await c.env.DB.query<DeviceRow>(
    `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
            push_token, push_bundle_id, cached_location_json, cached_location_at,
            last_seen_at, created_at, updated_at
       FROM mobile_assistant_devices
      WHERE user_id = $1
      ORDER BY last_seen_at DESC`,
    [auth.actorUserId],
  );

  return c.json({
    ok: true,
    devices: rows.map(toDeviceSummary),
  });
});

mobileAssistantRoutes.post(MOBILE_ASSISTANT_SUBPATH.DEVICES_LOCATION, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const deviceId = normalizeDeviceId(body.deviceId);
  const now = Date.now();
  const location = normalizeCachedLocation(body.location ?? body.cachedLocation, now);
  if (!deviceId || !location) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid deviceId and location are required' }, 400);
  }

  const updated = await c.env.DB.queryOne<{
    device_id: string;
    device_name?: string;
    cached_location_json?: string | null;
    cached_location_at?: number | string | null;
  }>(
    `UPDATE mobile_assistant_devices
        SET cached_location_json = ${UPDATE_CACHED_LOCATION_JSON_EXPR},
            cached_location_at = CASE
              WHEN cached_location_at IS NULL OR cached_location_at <= $4::bigint THEN $4::bigint
              ELSE cached_location_at
            END,
            last_seen_at = GREATEST(COALESCE(last_seen_at, 0), $5),
            updated_at = GREATEST(COALESCE(updated_at, 0), $5)
      WHERE user_id = $1 AND device_id = $2
      RETURNING device_id, device_name, cached_location_json, cached_location_at`,
    [auth.actorUserId, deviceId, JSON.stringify(location), location.timestampMs, now],
  );
  if (!updated) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' }, 404);
  }

  // Detach geofence evaluation/dispatch so slow or offline remote daemons never block location acks.
  void evaluateMobileAssistantGeofences({
    db: c.env.DB,
    userId: auth.actorUserId,
    deviceId,
    deviceName: updated.device_name ?? null,
    location,
    now,
  }).catch((err) => {
    logger.warn({ userId: auth.actorUserId, deviceId, err }, 'Mobile assistant geofence evaluation failed');
  });

  const persistedLocationAt = toNumberOrNull(updated.cached_location_at) ?? location.timestampMs;
  const persistedLocation = parseCachedLocationJson(updated.cached_location_json, persistedLocationAt) ?? location;

  return c.json({
    ok: true,
    deviceId,
    cachedLocation: persistedLocation,
    cachedLocationAt: persistedLocationAt,
  });
});

mobileAssistantRoutes.post(MOBILE_ASSISTANT_SUBPATH.INVOKE, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, true);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  if (!isMobileAssistantCommand(body.command)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid command' }, 400);
  }
  const command = body.command;
  const requiredCapability = MOBILE_ASSISTANT_COMMAND_CAPABILITY[command];

  const payloadCheck = validateMobileAssistantCommandPayload(command, body.payload);
  if (!payloadCheck.ok) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: payloadCheck.error }, 400);
  }
  if (exceedsJsonByteLimit(payloadCheck.payload, MOBILE_ASSISTANT_LIMITS.MAX_PAYLOAD_JSON_BYTES)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 400);
  }

  let requestedDeviceId: string | null = null;
  if (body.deviceId !== undefined && body.deviceId !== null && body.deviceId !== '') {
    requestedDeviceId = normalizeDeviceId(body.deviceId);
    if (!requestedDeviceId) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
    }
  }

  const timeoutMs = clampMobileAssistantTimeoutMs(body.timeoutMs);
  const allowCached = body.allowCached !== false;

  const devices = await c.env.DB.query<DeviceRow>(
    requestedDeviceId
      ? `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
                push_token, push_bundle_id, cached_location_json, cached_location_at,
                last_seen_at, created_at, updated_at
           FROM mobile_assistant_devices
          WHERE user_id = $1 AND device_id = $2`
      : `SELECT user_id, device_id, platform, device_name, os_version, capabilities_json,
                push_token, push_bundle_id, cached_location_json, cached_location_at,
                last_seen_at, created_at, updated_at
           FROM mobile_assistant_devices
          WHERE user_id = $1
          ORDER BY last_seen_at DESC`,
    requestedDeviceId ? [auth.actorUserId, requestedDeviceId] : [auth.actorUserId],
  );

  if (devices.length === 0) {
    return c.json({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.NO_DEVICE_REGISTERED,
      error: 'No personal mobile device registered for this user',
    }, 404);
  }

  const targetDevice = devices.find((row) => parseCapabilitiesJson(row.capabilities_json)[requiredCapability] === true);
  if (!targetDevice) {
    return c.json({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
      error: `Capability "${requiredCapability}" is disabled on the target mobile device`,
    }, 403);
  }

  const commandId = `macmd_${crypto.randomUUID()}`;
  const now = Date.now();
  const expiresAt = now + timeoutMs;

  await c.env.DB.execute(
    `INSERT INTO mobile_assistant_commands (
       id, user_id, device_id, command, payload_json, status, created_at, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      commandId,
      auth.actorUserId,
      targetDevice.device_id,
      command,
      JSON.stringify(payloadCheck.payload),
      MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
      now,
      expiresAt,
    ],
  );

  // Register waiter BEFORE waking the device so a fast foreground reply never races ahead.
  const waiter = registerMobileAssistantWaiter({
    commandId,
    userId: auth.actorUserId,
    timeoutMs,
  });

  // Wake path 1: live mobile WebSockets on this pod and peer pods via pubsub.
  void publishMobileAssistantWake({
    userId: auth.actorUserId,
    commandId,
    deviceId: targetDevice.device_id,
    command,
    expiresAt,
  }).catch((err) => {
    logger.debug({ err, commandId, userId: auth.actorUserId }, 'Mobile assistant wake broadcast error');
  });

  // Wake path 2: silent background push / SSE wake (best-effort, never blocks or fails invoke).
  void dispatchMobileAssistantWakePush(
    {
      userId: auth.actorUserId,
      deviceId: targetDevice.device_id,
      platform: normalizePlatform(targetDevice.platform) ?? 'other',
      commandId,
      command,
      pushToken: targetDevice.push_token,
      pushBundleId: targetDevice.push_bundle_id,
      expiresAt,
    },
    c.env,
  ).catch((err) => {
    logger.debug({ err, commandId, userId: auth.actorUserId }, 'Mobile assistant wake push error');
  });

  const outcome = await waiter.promise;

  if (outcome) {
    // When a cross-pod pubsub message omits oversized result data, fetch the settled row from DB.
    if (outcome.ok && outcome.data === undefined) {
      const settled = await c.env.DB.queryOne<CommandRow>(
        `SELECT id, user_id, device_id, command, payload_json, status, result_json,
                error_code, error_message, created_at, expires_at, completed_at
           FROM mobile_assistant_commands
          WHERE id = $1 AND user_id = $2`,
        [commandId, auth.actorUserId],
      );
      if (settled) {
        return c.json({
          ok: settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED,
          commandId,
          deviceId: targetDevice.device_id,
          deviceName: targetDevice.device_name,
          data: parseAnyJson(settled.result_json),
          ...(settled.error_code ? { errorCode: settled.error_code } : {}),
          ...(settled.error_message ? { error: settled.error_message } : {}),
        });
      }
    }
    return c.json({
      ok: outcome.ok,
      commandId,
      deviceId: targetDevice.device_id,
      deviceName: targetDevice.device_name,
      ...(outcome.data !== undefined ? { data: outcome.data } : {}),
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
      ...(outcome.errorMessage ? { error: outcome.errorMessage } : {}),
    });
  }

  // Timeout: atomically mark expired ONLY if still pending so we never overwrite a racing reply.
  const expiredRow = await c.env.DB.queryOne<{ id: string }>(
    `UPDATE mobile_assistant_commands
        SET status = $3, completed_at = $4
      WHERE id = $1 AND user_id = $2 AND status = $5
      RETURNING id`,
    [
      commandId,
      auth.actorUserId,
      MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED,
      Date.now(),
      MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
    ],
  );
  if (!expiredRow) {
    const settled = await c.env.DB.queryOne<CommandRow>(
      `SELECT id, user_id, device_id, command, payload_json, status, result_json,
              error_code, error_message, created_at, expires_at, completed_at
         FROM mobile_assistant_commands
        WHERE id = $1 AND user_id = $2`,
      [commandId, auth.actorUserId],
    );
    if (settled && (settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED || settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.FAILED)) {
      return c.json({
        ok: settled.status === MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED,
        commandId,
        deviceId: targetDevice.device_id,
        deviceName: targetDevice.device_name,
        ...(settled.result_json !== null ? { data: parseAnyJson(settled.result_json) } : {}),
        ...(settled.error_code ? { errorCode: settled.error_code } : {}),
        ...(settled.error_message ? { error: settled.error_message } : {}),
      });
    }
  }

  // Cached location fallback when requested for location.get_current.
  if (command === MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT && allowCached) {
    const cachedAt = toNumberOrNull(targetDevice.cached_location_at);
    const cachedLocation = parseCachedLocationJson(targetDevice.cached_location_json, cachedAt);
    if (cachedLocation) {
      return c.json({
        ok: true,
        stale: true,
        commandId,
        deviceId: targetDevice.device_id,
        deviceName: targetDevice.device_name,
        data: cachedLocation,
        cachedAt: cachedAt ?? cachedLocation.timestampMs,
      });
    }
  }

  return c.json({
    ok: false,
    commandId,
    deviceId: targetDevice.device_id,
    deviceName: targetDevice.device_name,
    errorCode: MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT,
    error: 'Mobile device did not respond before timeout',
  });
});

mobileAssistantRoutes.get(MOBILE_ASSISTANT_SUBPATH.COMMANDS_PENDING, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, false);
  if (!auth.ok) return auth.response;

  const rawDeviceId = c.req.query('deviceId')?.trim();
  let deviceId: string | null = null;
  if (rawDeviceId) {
    deviceId = normalizeDeviceId(rawDeviceId);
    if (!deviceId) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
    }
  }
  const rawLimit = c.req.query('limit');
  const limit = clampMobileAssistantListLimit(
    rawLimit !== undefined ? Number(rawLimit) : undefined,
    MOBILE_ASSISTANT_LIMITS.MAX_PENDING_LIMIT,
  );
  const now = Date.now();

  const rows = await c.env.DB.query<CommandRow>(
    deviceId
      ? `SELECT id, user_id, device_id, command, payload_json, status, result_json,
                error_code, error_message, created_at, expires_at, completed_at
           FROM mobile_assistant_commands
          WHERE user_id = $1 AND device_id = $2 AND status = $3 AND expires_at > $4
          ORDER BY created_at ASC
          LIMIT $5`
      : `SELECT id, user_id, device_id, command, payload_json, status, result_json,
                error_code, error_message, created_at, expires_at, completed_at
           FROM mobile_assistant_commands
          WHERE user_id = $1 AND status = $2 AND expires_at > $3
          ORDER BY created_at ASC
          LIMIT $4`,
    deviceId
      ? [auth.actorUserId, deviceId, MOBILE_ASSISTANT_COMMAND_STATUS.PENDING, now, limit]
      : [auth.actorUserId, MOBILE_ASSISTANT_COMMAND_STATUS.PENDING, now, limit],
  );

  const commands = rows
    .map(toPendingCommand)
    .filter((entry): entry is MobileAssistantPendingCommand => entry !== null);

  return c.json({ ok: true, commands });
});

mobileAssistantRoutes.get(MOBILE_ASSISTANT_SUBPATH.COMMAND_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, false);
  if (!auth.ok) return auth.response;

  const commandId = normalizeCommandId(c.req.param('commandId'));
  if (!commandId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid commandId' }, 400);
  }

  const now = Date.now();
  // Return command details (and payload) ONLY while pending and unexpired.
  const row = await c.env.DB.queryOne<CommandRow>(
    `SELECT id, user_id, device_id, command, payload_json, status, result_json,
            error_code, error_message, created_at, expires_at, completed_at
       FROM mobile_assistant_commands
      WHERE id = $1 AND user_id = $2 AND status = $3 AND expires_at > $4`,
    [commandId, auth.actorUserId, MOBILE_ASSISTANT_COMMAND_STATUS.PENDING, now],
  );
  if (!row) {
    const existing = await c.env.DB.queryOne<{ id: string; status: string; expires_at: number | string }>(
      `SELECT id, status, expires_at
         FROM mobile_assistant_commands
        WHERE id = $1 AND user_id = $2`,
      [commandId, auth.actorUserId],
    );
    if (!existing) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'command not found' }, 404);
    }
    const expiresAt = toNumberOrNull(existing.expires_at) ?? 0;
    const isExpired = existing.status === MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED
      || (existing.status === MOBILE_ASSISTANT_COMMAND_STATUS.PENDING && expiresAt <= now);
    if (isExpired) {
      return c.json({
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
        status: MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED,
        error: 'command expired',
      }, 410);
    }
    return c.json({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
      status: existing.status,
      error: 'command is no longer pending',
    }, 409);
  }

  return c.json({
    ok: true,
    command: {
      commandId: row.id,
      deviceId: row.device_id,
      command: row.command,
      payload: parseObjectJson(row.payload_json),
      status: row.status,
      createdAt: toNumberOrNull(row.created_at) ?? 0,
      expiresAt: toNumberOrNull(row.expires_at) ?? 0,
      completedAt: toNumberOrNull(row.completed_at),
    },
  });
});

mobileAssistantRoutes.post(MOBILE_ASSISTANT_SUBPATH.COMMAND_RESULT, requireAuth(), async (c) => {
  const auth = await resolveOwnerOnlyAuthority(c, false);
  if (!auth.ok) return auth.response;

  const commandId = normalizeCommandId(c.req.param('commandId'));
  if (!commandId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid commandId' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'ok boolean is required' }, 400);
  }

  const ok = body.ok;
  const resultData = ok ? body.data : undefined;
  if (resultData !== undefined && exceedsJsonByteLimit(resultData, MOBILE_ASSISTANT_LIMITS.MAX_RESULT_JSON_BYTES)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'result data too large' }, 400);
  }

  const errorCode = !ok
    ? (sanitizeMobileAssistantErrorText(body.errorCode, MOBILE_ASSISTANT_LIMITS.MAX_ERROR_CODE_CHARS) ?? MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED)
    : null;
  const errorMessage = !ok
    ? (sanitizeMobileAssistantErrorText(body.errorMessage ?? body.error, MOBILE_ASSISTANT_LIMITS.MAX_ERROR_MESSAGE_CHARS) ?? null)
    : null;

  const now = Date.now();
  const nextStatus = ok ? MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED : MOBILE_ASSISTANT_COMMAND_STATUS.FAILED;
  const resultJson = resultData !== undefined ? JSON.stringify(resultData) : null;

  // Atomic pending+unexpired->terminal update prevents late completion after restart/lost timer.
  const updated = await c.env.DB.queryOne<{ id: string; device_id: string; command: string }>(
    `UPDATE mobile_assistant_commands
        SET status = $3,
            result_json = $4,
            error_code = $5,
            error_message = $6,
            completed_at = $7
      WHERE id = $1 AND user_id = $2 AND status = $8 AND expires_at > $9
      RETURNING id, device_id, command`,
    [
      commandId,
      auth.actorUserId,
      nextStatus,
      resultJson,
      errorCode,
      errorMessage,
      now,
      MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
      now,
    ],
  );

  if (!updated) {
    const existing = await c.env.DB.queryOne<{ id: string; status: string; expires_at: number | string }>(
      `SELECT id, status, expires_at FROM mobile_assistant_commands WHERE id = $1 AND user_id = $2`,
      [commandId, auth.actorUserId],
    );
    if (!existing) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'command not found' }, 404);
    }
    const expiresAt = toNumberOrNull(existing.expires_at) ?? 0;
    if (existing.status === MOBILE_ASSISTANT_COMMAND_STATUS.PENDING && expiresAt <= now) {
      await c.env.DB.queryOne<{ id: string }>(
        `UPDATE mobile_assistant_commands
            SET status = $3, completed_at = $4
          WHERE id = $1 AND user_id = $2 AND status = $5 AND expires_at <= $4
          RETURNING id`,
        [
          commandId,
          auth.actorUserId,
          MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED,
          now,
          MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
        ],
      );
      return c.json({
        ok: false,
        errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
        status: MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED,
        error: 'command expired',
      }, 410);
    }
    return c.json({
      ok: true,
      alreadyCompleted: true,
      status: existing.status,
    });
  }

  // Refresh device liveness and opportunistically update cached location monotonically.
  let geofenceLocation: MobileAssistantCachedLocation | null = null;
  if (ok && updated.command === MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT) {
    const loc = normalizeCachedLocation(resultData, now);
    if (loc) {
      geofenceLocation = loc;
      await c.env.DB.execute(
        `UPDATE mobile_assistant_devices
            SET cached_location_json = ${UPDATE_CACHED_LOCATION_JSON_EXPR},
                cached_location_at = CASE
                  WHEN cached_location_at IS NULL OR cached_location_at <= $4 THEN $4
                  ELSE cached_location_at
                END,
                last_seen_at = GREATEST(COALESCE(last_seen_at, 0), $5),
                updated_at = GREATEST(COALESCE(updated_at, 0), $5)
          WHERE user_id = $1 AND device_id = $2`,
        [auth.actorUserId, updated.device_id, JSON.stringify(loc), loc.timestampMs, now],
      ).catch(() => undefined);
    } else {
      await c.env.DB.execute(
        `UPDATE mobile_assistant_devices SET last_seen_at = $3, updated_at = $3 WHERE user_id = $1 AND device_id = $2`,
        [auth.actorUserId, updated.device_id, now],
      ).catch(() => undefined);
    }
  } else {
    await c.env.DB.execute(
      `UPDATE mobile_assistant_devices SET last_seen_at = $3, updated_at = $3 WHERE user_id = $1 AND device_id = $2`,
      [auth.actorUserId, updated.device_id, now],
    ).catch(() => undefined);
  }

  await publishMobileAssistantCommandResult({
    commandId,
    userId: auth.actorUserId,
    deviceId: updated.device_id,
    ok,
    ...(resultData !== undefined ? { data: resultData } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    completedAt: now,
  });

  // Evaluate geofences after publishing command result so slow remote daemons never block location.get_current.
  if (geofenceLocation) {
    void evaluateMobileAssistantGeofences({
      db: c.env.DB,
      userId: auth.actorUserId,
      deviceId: updated.device_id,
      location: geofenceLocation,
      now,
    }).catch((err) => {
      logger.warn(
        { userId: auth.actorUserId, deviceId: updated.device_id, err },
        'Mobile assistant geofence evaluation failed after location.get_current',
      );
    });
  }

  return c.json({
    ok: true,
    alreadyCompleted: false,
    status: nextStatus,
  });
});
