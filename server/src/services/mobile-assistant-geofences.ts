import crypto from 'node:crypto';
import {
  MOBILE_ASSISTANT_ERROR,
  normalizeCachedLocation,
  normalizeDeviceId,
  type MobileAssistantCachedLocation,
  type MobileAssistantErrorCode,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_GEOFENCE_EVENT,
  MOBILE_ASSISTANT_GEOFENCE_LIMITS,
  MOBILE_ASSISTANT_GEOFENCE_STATE,
  MOBILE_ASSISTANT_GEOFENCE_STATUS,
  buildBoundedGeofenceDaemonPayload,
  evaluateGeofenceTransition,
  normalizeGeofenceCooldownSeconds,
  normalizeGeofenceEventType,
  normalizeGeofenceLatitude,
  normalizeGeofenceLongitude,
  normalizeGeofenceName,
  normalizeGeofencePrompt,
  normalizeGeofenceRadiusMeters,
  normalizeGeofenceServerId,
  normalizeGeofenceSessionName,
  normalizeGeofenceState,
  type MobileAssistantGeofenceEvent,
  type MobileAssistantGeofenceRule,
  type MobileAssistantGeofenceState,
  type MobileAssistantGeofenceStatus,
} from '../../../shared/mobile-assistant-geofences.js';
import type { Database } from '../db/client.js';
import { isUnsupportedRawExecutorTarget } from '../security/target-session.js';
import logger from '../util/logger.js';
import { WsBridge } from '../ws/bridge.js';

export interface MobileAssistantGeofenceRow {
  id: string;
  user_id: string;
  name: string;
  device_id: string | null;
  latitude: number | string;
  longitude: number | string;
  radius_meters: number | string;
  event_type: string;
  target_server_id: string;
  target_session_name: string;
  prompt: string;
  cooldown_seconds: number | string;
  enabled: boolean;
  config_version?: number | string;
  geometry_version?: number | string;
  last_state: string;
  last_triggered_at: number | string | null;
  last_status: string | null;
  trigger_count: number | string;
  created_at: number | string;
  updated_at: number | string;
}

interface DeviceStateRow {
  geofence_id: string;
  user_id: string;
  device_id: string;
  last_state: string;
  last_location_at: number | string | null;
  geometry_version: number | string;
  updated_at: number | string;
}

interface PendingDispatchJob {
  ruleId: string;
  userId: string;
  targetServerId: string;
  daemonPayload: string;
  now: number;
}

export type GeofenceServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 403 | 404 | 429; errorCode: MobileAssistantErrorCode; error: string };

export interface GeofenceEvaluationSummary {
  evaluated: number;
  initialized: number;
  triggered: number;
  dispatched: number;
  ignoredAccuracy: number;
  ignoredStale: number;
}

const MAX_CLAIM_RETRIES = 3;

const GEOFENCE_SELECT_COLUMNS = `
  id, user_id, name, device_id, latitude, longitude, radius_meters,
  event_type, target_server_id, target_session_name, prompt,
  cooldown_seconds, enabled, config_version, geometry_version,
  last_state, last_triggered_at, last_status, trigger_count,
  created_at, updated_at
`;

function toFiniteNumber(value: number | string | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toRuleVersion(value: number | string | null | undefined): number {
  const n = Math.trunc(toFiniteNumber(value, 1));
  return n >= 1 ? n : 1;
}

function toGeofenceRule(row: MobileAssistantGeofenceRow): MobileAssistantGeofenceRule {
  const eventType: MobileAssistantGeofenceEvent =
    normalizeGeofenceEventType(row.event_type) ?? MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH;
  return {
    id: row.id,
    name: row.name,
    deviceId: row.device_id ?? null,
    latitude: toFiniteNumber(row.latitude),
    longitude: toFiniteNumber(row.longitude),
    radiusMeters: Math.round(toFiniteNumber(row.radius_meters, MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_RADIUS_METERS)),
    eventType,
    targetServerId: row.target_server_id,
    targetSessionName: row.target_session_name,
    prompt: row.prompt,
    cooldownSeconds: Math.round(toFiniteNumber(row.cooldown_seconds, MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_COOLDOWN_SECONDS)),
    enabled: Boolean(row.enabled),
    lastState: normalizeGeofenceState(row.last_state),
    lastTriggeredAt: toNullableNumber(row.last_triggered_at),
    lastStatus: row.last_status ?? null,
    triggerCount: Math.round(toFiniteNumber(row.trigger_count, 0)),
    createdAt: Math.round(toFiniteNumber(row.created_at, 0)),
    updatedAt: Math.round(toFiniteNumber(row.updated_at, 0)),
  };
}

function parseOptionalDeviceIdField(
  raw: unknown,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { ok: true, value: null };
  const deviceId = normalizeDeviceId(raw);
  if (!deviceId) return { ok: false };
  return { ok: true, value: deviceId };
}

async function isOwnedServer(db: Database, userId: string, serverId: string): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    'SELECT id FROM servers WHERE id = $1 AND user_id = $2',
    [serverId, userId],
  );
  return Boolean(row);
}

async function isOwnedDevice(db: Database, userId: string, deviceId: string): Promise<boolean> {
  const row = await db.queryOne<{ device_id: string }>(
    'SELECT device_id FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
    [userId, deviceId],
  );
  return Boolean(row);
}

async function validateTargetSession(
  db: Database,
  userId: string,
  targetServerId: string,
  targetSessionName: string,
): Promise<GeofenceServiceResult<true>> {
  if (!(await isOwnedServer(db, userId, targetServerId))) {
    return {
      ok: false,
      status: 403,
      errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN,
      error: 'target server not owned by user',
    };
  }
  if (await isUnsupportedRawExecutorTarget(db, targetServerId, targetSessionName)) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: 'unsupported_target_session',
    };
  }
  return { ok: true, value: true };
}

async function upsertMonotonicDeviceState(
  db: Database,
  input: {
    geofenceId: string;
    userId: string;
    deviceId: string;
    nextState: MobileAssistantGeofenceState;
    locationAt: number;
    geometryVersion: number;
    now: number;
  },
): Promise<boolean> {
  const row = await db.queryOne<{ geofence_id: string }>(
    `INSERT INTO mobile_assistant_geofence_device_states (
       geofence_id, user_id, device_id, last_state, last_location_at, geometry_version, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (geofence_id, device_id) DO UPDATE
       SET last_state = EXCLUDED.last_state,
           last_location_at = EXCLUDED.last_location_at,
           geometry_version = EXCLUDED.geometry_version,
           updated_at = EXCLUDED.updated_at
     WHERE mobile_assistant_geofence_device_states.geometry_version < EXCLUDED.geometry_version
        OR (
          mobile_assistant_geofence_device_states.geometry_version = EXCLUDED.geometry_version
          AND (
            mobile_assistant_geofence_device_states.last_location_at IS NULL
            OR mobile_assistant_geofence_device_states.last_location_at < EXCLUDED.last_location_at
          )
        )
     RETURNING geofence_id`,
    [
      input.geofenceId,
      input.userId,
      input.deviceId,
      input.nextState,
      input.locationAt,
      input.geometryVersion,
      input.now,
    ],
  );
  return Boolean(row);
}

async function seedInitialDeviceStates(
  db: Database,
  input: {
    geofenceId: string;
    userId: string;
    deviceId: string | null;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    eventType: MobileAssistantGeofenceEvent;
    cooldownSeconds: number;
    geometryVersion: number;
    now: number;
  },
): Promise<MobileAssistantGeofenceState> {
  const rows = input.deviceId
    ? await db.query<{ device_id: string; cached_location_json: string | null; cached_location_at: number | string | null }>(
        `SELECT device_id, cached_location_json, cached_location_at
           FROM mobile_assistant_devices
          WHERE user_id = $1 AND device_id = $2`,
        [input.userId, input.deviceId],
      )
    : await db.query<{ device_id: string; cached_location_json: string | null; cached_location_at: number | string | null }>(
        `SELECT device_id, cached_location_json, cached_location_at
           FROM mobile_assistant_devices
          WHERE user_id = $1 AND cached_location_json IS NOT NULL
          ORDER BY cached_location_at DESC NULLS LAST, last_seen_at DESC`,
        [input.userId],
      );

  let latestState: MobileAssistantGeofenceState = MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN;
  let latestTimestamp = -1;

  for (const row of rows) {
    if (!row.cached_location_json) continue;
    let parsed: MobileAssistantCachedLocation | null = null;
    try {
      parsed = normalizeCachedLocation(
        JSON.parse(row.cached_location_json),
        toNullableNumber(row.cached_location_at) ?? input.now,
      );
    } catch {
      parsed = null;
    }
    if (!parsed) continue;
    const evalResult = evaluateGeofenceTransition({
      fenceLatitude: input.latitude,
      fenceLongitude: input.longitude,
      radiusMeters: input.radiusMeters,
      eventType: input.eventType,
      cooldownSeconds: input.cooldownSeconds,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
      lastTriggeredAt: null,
      fixLatitude: parsed.latitude,
      fixLongitude: parsed.longitude,
      accuracyMeters: parsed.accuracyMeters,
      now: input.now,
    });
    if (evalResult.action !== 'init') continue;

    await upsertMonotonicDeviceState(db, {
      geofenceId: input.geofenceId,
      userId: input.userId,
      deviceId: row.device_id,
      nextState: evalResult.nextState,
      locationAt: parsed.timestampMs,
      geometryVersion: input.geometryVersion,
      now: input.now,
    });
    if (parsed.timestampMs >= latestTimestamp) {
      latestTimestamp = parsed.timestampMs;
      latestState = evalResult.nextState;
    }
  }

  return latestState;
}

export async function listMobileAssistantGeofences(
  db: Database,
  userId: string,
): Promise<MobileAssistantGeofenceRule[]> {
  const rows = await db.query<MobileAssistantGeofenceRow>(
    `SELECT ${GEOFENCE_SELECT_COLUMNS}
       FROM mobile_assistant_geofences
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return rows.map(toGeofenceRule);
}

export async function createMobileAssistantGeofence(
  db: Database,
  userId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<GeofenceServiceResult<MobileAssistantGeofenceRule>> {
  const name = normalizeGeofenceName(body.name);
  const latitude = normalizeGeofenceLatitude(body.latitude);
  const longitude = normalizeGeofenceLongitude(body.longitude);
  const radiusMeters = body.radiusMeters === undefined
    ? MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_RADIUS_METERS
    : normalizeGeofenceRadiusMeters(body.radiusMeters);
  const eventType = normalizeGeofenceEventType(body.eventType);
  const targetServerId = normalizeGeofenceServerId(body.targetServerId);
  const targetSessionName = normalizeGeofenceSessionName(body.targetSessionName);
  const prompt = normalizeGeofencePrompt(body.prompt);
  const cooldownSeconds = body.cooldownSeconds === undefined
    ? MOBILE_ASSISTANT_GEOFENCE_LIMITS.DEFAULT_COOLDOWN_SECONDS
    : normalizeGeofenceCooldownSeconds(body.cooldownSeconds);
  const enabled = body.enabled === undefined ? true : body.enabled;
  const deviceField = parseOptionalDeviceIdField(body.deviceId);

  if (!name) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid name is required' };
  }
  if (latitude === null || longitude === null) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid latitude and longitude are required' };
  }
  if (radiusMeters === null) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid radiusMeters' };
  }
  if (!eventType) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid eventType' };
  }
  if (!targetServerId || !targetSessionName) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid targetServerId and targetSessionName are required' };
  }
  if (!prompt) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'valid prompt is required' };
  }
  if (cooldownSeconds === null) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid cooldownSeconds' };
  }
  if (typeof enabled !== 'boolean') {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
  }
  if (!deviceField.ok) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
  }

  const deviceId = deviceField.value ?? null;
  if (deviceId && !(await isOwnedDevice(db, userId, deviceId))) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
  }

  const targetCheck = await validateTargetSession(db, userId, targetServerId, targetSessionName);
  if (!targetCheck.ok) return targetCheck;

  const countRow = await db.queryOne<{ cnt: number | string }>(
    'SELECT COUNT(*) AS cnt FROM mobile_assistant_geofences WHERE user_id = $1',
    [userId],
  );
  if (toFiniteNumber(countRow?.cnt, 0) >= MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RULES_PER_USER) {
    return {
      ok: false,
      status: 429,
      errorCode: MOBILE_ASSISTANT_ERROR.LIMIT_REACHED,
      error: `maximum ${MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RULES_PER_USER} geofence rules reached`,
    };
  }

  const id = `mgf_${crypto.randomBytes(12).toString('hex')}`;
  await db.execute(
    `INSERT INTO mobile_assistant_geofences (
       id, user_id, name, device_id, latitude, longitude, radius_meters,
       event_type, target_server_id, target_session_name, prompt,
       cooldown_seconds, enabled, config_version, geometry_version,
       last_state, last_triggered_at, last_status, trigger_count,
       created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, 1, $14, NULL, NULL, 0, $15, $15)`,
    [
      id,
      userId,
      name,
      deviceId,
      latitude,
      longitude,
      radiusMeters,
      eventType,
      targetServerId,
      targetSessionName,
      prompt,
      cooldownSeconds,
      enabled,
      MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
      now,
    ],
  );

  // Seed per-device states independently from each matching device's cached location.
  const initialSummaryState = await seedInitialDeviceStates(db, {
    geofenceId: id,
    userId,
    deviceId,
    latitude,
    longitude,
    radiusMeters,
    eventType,
    cooldownSeconds,
    geometryVersion: 1,
    now,
  }).catch(() => MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN);

  if (initialSummaryState !== MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN) {
    await db.queryOne<{ id: string }>(
      `UPDATE mobile_assistant_geofences
          SET last_state = $3,
              updated_at = $4
        WHERE id = $1
          AND user_id = $2
          AND config_version = 1
          AND geometry_version = 1
          AND last_state = $5
        RETURNING id`,
      [id, userId, initialSummaryState, now, MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN],
    ).catch(() => undefined);
  }

  const row = await db.queryOne<MobileAssistantGeofenceRow>(
    `SELECT ${GEOFENCE_SELECT_COLUMNS}
       FROM mobile_assistant_geofences
      WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  if (!row) {
    return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED, error: 'failed to load created geofence' };
  }
  return { ok: true, value: toGeofenceRule(row) };
}

export async function updateMobileAssistantGeofence(
  db: Database,
  userId: string,
  ruleId: string,
  body: Record<string, unknown>,
  now = Date.now(),
): Promise<GeofenceServiceResult<MobileAssistantGeofenceRule>> {
  const existing = await db.queryOne<MobileAssistantGeofenceRow>(
    `SELECT ${GEOFENCE_SELECT_COLUMNS}
       FROM mobile_assistant_geofences
      WHERE id = $1 AND user_id = $2`,
    [ruleId, userId],
  );
  if (!existing) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'geofence not found' };
  }

  let nextName = existing.name;
  let nextDeviceId = existing.device_id ?? null;
  let nextLat = toFiniteNumber(existing.latitude);
  let nextLng = toFiniteNumber(existing.longitude);
  let nextRadius = Math.round(toFiniteNumber(existing.radius_meters));
  let nextEventType = normalizeGeofenceEventType(existing.event_type) ?? MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH;
  let nextServerId = existing.target_server_id;
  let nextSessionName = existing.target_session_name;
  let nextPrompt = existing.prompt;
  let nextCooldown = Math.round(toFiniteNumber(existing.cooldown_seconds));
  let nextEnabled = Boolean(existing.enabled);
  let resetState = false;
  let targetChanged = false;

  if (body.name !== undefined) {
    const val = normalizeGeofenceName(body.name);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid name' };
    nextName = val;
  }
  if (body.deviceId !== undefined) {
    const parsed = parseOptionalDeviceIdField(body.deviceId);
    if (!parsed.ok) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' };
    const candidate = parsed.value ?? null;
    if (candidate !== nextDeviceId) {
      if (candidate && !(await isOwnedDevice(db, userId, candidate))) {
        return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'device not registered' };
      }
      nextDeviceId = candidate;
      resetState = true;
    }
  }
  if (body.latitude !== undefined) {
    const val = normalizeGeofenceLatitude(body.latitude);
    if (val === null) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid latitude' };
    if (val !== nextLat) {
      nextLat = val;
      resetState = true;
    }
  }
  if (body.longitude !== undefined) {
    const val = normalizeGeofenceLongitude(body.longitude);
    if (val === null) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid longitude' };
    if (val !== nextLng) {
      nextLng = val;
      resetState = true;
    }
  }
  if (body.radiusMeters !== undefined) {
    const val = normalizeGeofenceRadiusMeters(body.radiusMeters);
    if (val === null) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid radiusMeters' };
    if (val !== nextRadius) {
      nextRadius = val;
      resetState = true;
    }
  }
  if (body.eventType !== undefined) {
    const val = normalizeGeofenceEventType(body.eventType);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid eventType' };
    nextEventType = val;
  }
  if (body.targetServerId !== undefined) {
    const val = normalizeGeofenceServerId(body.targetServerId);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid targetServerId' };
    if (val !== nextServerId) {
      nextServerId = val;
      targetChanged = true;
    }
  }
  if (body.targetSessionName !== undefined) {
    const val = normalizeGeofenceSessionName(body.targetSessionName);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid targetSessionName' };
    if (val !== nextSessionName) {
      nextSessionName = val;
      targetChanged = true;
    }
  }
  if (body.prompt !== undefined) {
    const val = normalizeGeofencePrompt(body.prompt);
    if (!val) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid prompt' };
    nextPrompt = val;
  }
  if (body.cooldownSeconds !== undefined) {
    const val = normalizeGeofenceCooldownSeconds(body.cooldownSeconds);
    if (val === null) return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid cooldownSeconds' };
    nextCooldown = val;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      return { ok: false, status: 400, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'enabled must be a boolean' };
    }
    nextEnabled = body.enabled;
  }

  if (targetChanged) {
    const targetCheck = await validateTargetSession(db, userId, nextServerId, nextSessionName);
    if (!targetCheck.ok) return targetCheck;
  }

  if (resetState) {
    await db.execute(
      `UPDATE mobile_assistant_geofences
          SET name = $3,
              device_id = $4,
              latitude = $5,
              longitude = $6,
              radius_meters = $7,
              event_type = $8,
              target_server_id = $9,
              target_session_name = $10,
              prompt = $11,
              cooldown_seconds = $12,
              enabled = $13,
              config_version = config_version + 1,
              geometry_version = geometry_version + 1,
              last_state = $14,
              updated_at = $15
        WHERE id = $1 AND user_id = $2`,
      [
        ruleId,
        userId,
        nextName,
        nextDeviceId,
        nextLat,
        nextLng,
        nextRadius,
        nextEventType,
        nextServerId,
        nextSessionName,
        nextPrompt,
        nextCooldown,
        nextEnabled,
        MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
        now,
      ],
    );
    await db.execute(
      'DELETE FROM mobile_assistant_geofence_device_states WHERE geofence_id = $1 AND user_id = $2',
      [ruleId, userId],
    );
  } else {
    // Non-geometry PATCH intentionally omits `last_state` so concurrent location
    // transitions committed during this request are never rolled back.
    await db.execute(
      `UPDATE mobile_assistant_geofences
          SET name = $3,
              event_type = $4,
              target_server_id = $5,
              target_session_name = $6,
              prompt = $7,
              cooldown_seconds = $8,
              enabled = $9,
              config_version = config_version + 1,
              updated_at = $10
        WHERE id = $1 AND user_id = $2`,
      [
        ruleId,
        userId,
        nextName,
        nextEventType,
        nextServerId,
        nextSessionName,
        nextPrompt,
        nextCooldown,
        nextEnabled,
        now,
      ],
    );
  }

  const updated = await db.queryOne<MobileAssistantGeofenceRow>(
    `SELECT ${GEOFENCE_SELECT_COLUMNS}
       FROM mobile_assistant_geofences
      WHERE id = $1 AND user_id = $2`,
    [ruleId, userId],
  );
  if (!updated) {
    return { ok: false, status: 404, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'geofence not found' };
  }
  return { ok: true, value: toGeofenceRule(updated) };
}

export async function deleteMobileAssistantGeofence(
  db: Database,
  userId: string,
  ruleId: string,
): Promise<boolean> {
  const deleted = await db.queryOne<{ id: string }>(
    `DELETE FROM mobile_assistant_geofences
      WHERE id = $1 AND user_id = $2
      RETURNING id`,
    [ruleId, userId],
  );
  if (!deleted) return false;
  await db.execute(
    'DELETE FROM mobile_assistant_geofence_device_states WHERE geofence_id = $1 AND user_id = $2',
    [ruleId, userId],
  ).catch(() => undefined);
  return true;
}

async function dispatchClaimedGeofenceJob(db: Database, job: PendingDispatchJob): Promise<boolean> {
  let dispatched = false;
  try {
    dispatched = await WsBridge.dispatchInboundRouteClusterWithAck(job.targetServerId, job.daemonPayload);
  } catch (err) {
    logger.error(
      { geofenceId: job.ruleId, serverId: job.targetServerId, err },
      'Failed to dispatch mobile assistant geofence trigger',
    );
    dispatched = false;
  }

  const status: MobileAssistantGeofenceStatus = dispatched
    ? MOBILE_ASSISTANT_GEOFENCE_STATUS.DISPATCHED
    : MOBILE_ASSISTANT_GEOFENCE_STATUS.DAEMON_OFFLINE;

  await db.execute(
    `UPDATE mobile_assistant_geofences
        SET trigger_count = trigger_count + 1,
            last_status = $3,
            updated_at = $4
      WHERE id = $1 AND user_id = $2`,
    [job.ruleId, job.userId, status, job.now],
  ).catch((err) => {
    logger.warn({ geofenceId: job.ruleId, err }, 'Failed to update geofence trigger status');
  });

  return dispatched;
}

async function updateRuleSummaryState(
  db: Database,
  input: {
    ruleId: string;
    userId: string;
    nextState: MobileAssistantGeofenceState;
    configVersion: number;
    geometryVersion: number;
    now: number;
  },
): Promise<void> {
  await db.queryOne<{ id: string }>(
    `UPDATE mobile_assistant_geofences
        SET last_state = $3,
            updated_at = $4
      WHERE id = $1
        AND user_id = $2
        AND config_version = $5
        AND geometry_version = $6
      RETURNING id`,
    [input.ruleId, input.userId, input.nextState, input.now, input.configVersion, input.geometryVersion],
  ).catch(() => undefined);
}

/**
 * Evaluate enabled geofence rules for an incoming device location update.
 * Uses per-device monotonic state rows, rule config/geometry version guards,
 * and atomic conditional SQL claims so:
 * - multiple phones never trigger phantom transitions against each other,
 * - out-of-order/duplicate GPS samples are rejected,
 * - concurrent PATCH edits never roll back state or redirect claims to stale targets,
 * - claimed triggers dispatch concurrently in a bounded batch.
 */
export async function evaluateMobileAssistantGeofences(input: {
  db: Database;
  userId: string;
  deviceId: string;
  deviceName?: string | null;
  location: MobileAssistantCachedLocation;
  now?: number;
}): Promise<GeofenceEvaluationSummary> {
  const now = input.now ?? Date.now();
  const summary: GeofenceEvaluationSummary = {
    evaluated: 0,
    initialized: 0,
    triggered: 0,
    dispatched: 0,
    ignoredAccuracy: 0,
    ignoredStale: 0,
  };

  const rows = await input.db.query<MobileAssistantGeofenceRow>(
    `SELECT ${GEOFENCE_SELECT_COLUMNS}
       FROM mobile_assistant_geofences
      WHERE user_id = $1
        AND enabled = TRUE
        AND (device_id IS NULL OR device_id = $2)`,
    [input.userId, input.deviceId],
  );
  if (rows.length === 0) return summary;

  let cachedDeviceName: string | null = input.deviceName?.trim() || null;
  const jobs: PendingDispatchJob[] = [];

  for (const initialRow of rows) {
    summary.evaluated += 1;
    let currentRow: MobileAssistantGeofenceRow | null = initialRow;

    for (let attempt = 0; attempt < MAX_CLAIM_RETRIES; attempt += 1) {
      if (!currentRow || !currentRow.enabled) break;
      if (currentRow.device_id && currentRow.device_id !== input.deviceId) break;

      const rule = toGeofenceRule(currentRow);
      const configVersion = toRuleVersion(currentRow.config_version);
      const geometryVersion = toRuleVersion(currentRow.geometry_version);

      const devStateRow = await input.db.queryOne<DeviceStateRow>(
        `SELECT geofence_id, user_id, device_id, last_state, last_location_at, geometry_version, updated_at
           FROM mobile_assistant_geofence_device_states
          WHERE geofence_id = $1 AND device_id = $2`,
        [rule.id, input.deviceId],
      );

      let deviceLastState: MobileAssistantGeofenceState = MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN;
      if (devStateRow && toRuleVersion(devStateRow.geometry_version) === geometryVersion) {
        const lastLocationAt = toNullableNumber(devStateRow.last_location_at);
        if (lastLocationAt !== null && input.location.timestampMs <= lastLocationAt) {
          summary.ignoredStale += 1;
          break;
        }
        deviceLastState = normalizeGeofenceState(devStateRow.last_state);
      }

      const evaluation = evaluateGeofenceTransition({
        fenceLatitude: rule.latitude,
        fenceLongitude: rule.longitude,
        radiusMeters: rule.radiusMeters,
        eventType: rule.eventType,
        cooldownSeconds: rule.cooldownSeconds,
        lastState: deviceLastState,
        lastTriggeredAt: rule.lastTriggeredAt,
        fixLatitude: input.location.latitude,
        fixLongitude: input.location.longitude,
        accuracyMeters: input.location.accuracyMeters,
        now,
      });

      if (evaluation.action === 'ignore_accuracy') {
        summary.ignoredAccuracy += 1;
        break;
      }
      if (evaluation.action === 'noop') break;

      if (evaluation.action === 'init' || evaluation.action === 'state_only') {
        const advanced = await upsertMonotonicDeviceState(input.db, {
          geofenceId: rule.id,
          userId: input.userId,
          deviceId: input.deviceId,
          nextState: evaluation.nextState,
          locationAt: input.location.timestampMs,
          geometryVersion,
          now,
        });
        if (!advanced) {
          summary.ignoredStale += 1;
          break;
        }
        if (evaluation.action === 'init') summary.initialized += 1;
        await updateRuleSummaryState(input.db, {
          ruleId: rule.id,
          userId: input.userId,
          nextState: evaluation.nextState,
          configVersion,
          geometryVersion,
          now,
        });
        break;
      }

      // Re-verify server ownership and executor type before claiming/dispatching.
      const targetCheck = await validateTargetSession(
        input.db,
        input.userId,
        rule.targetServerId,
        rule.targetSessionName,
      );
      if (!targetCheck.ok) {
        logger.warn(
          { geofenceId: rule.id, serverId: rule.targetServerId, reason: targetCheck.error },
          'Skipping mobile assistant geofence dispatch due to invalid target',
        );
        break;
      }

      // Claim the rule-level version + cooldown slot FIRST so a concurrent PATCH
      // changing the target or geometry fails this claim and retries cleanly.
      const cooldownThreshold = now - rule.cooldownSeconds * 1_000;
      const claimed = await input.db.queryOne<{ id: string }>(
        `UPDATE mobile_assistant_geofences
            SET last_state = $3,
                last_triggered_at = $4,
                updated_at = $4
          WHERE id = $1
            AND user_id = $2
            AND enabled = TRUE
            AND config_version = $5
            AND geometry_version = $6
            AND (last_triggered_at IS NULL OR last_triggered_at <= $7)
          RETURNING id`,
        [rule.id, input.userId, evaluation.nextState, now, configVersion, geometryVersion, cooldownThreshold],
      );

      if (!claimed) {
        const refreshed = await input.db.queryOne<MobileAssistantGeofenceRow>(
          `SELECT ${GEOFENCE_SELECT_COLUMNS}
             FROM mobile_assistant_geofences
            WHERE id = $1 AND user_id = $2`,
          [rule.id, input.userId],
        );
        if (!refreshed || !refreshed.enabled) break;
        const nextConfigVer = toRuleVersion(refreshed.config_version);
        const nextGeomVer = toRuleVersion(refreshed.geometry_version);
        if (nextConfigVer !== configVersion || nextGeomVer !== geometryVersion) {
          currentRow = refreshed;
          continue;
        }
        // Same config/geometry version: cooldown was already claimed concurrently.
        // Still advance this device's monotonic state so it won't re-fire later.
        await upsertMonotonicDeviceState(input.db, {
          geofenceId: rule.id,
          userId: input.userId,
          deviceId: input.deviceId,
          nextState: evaluation.nextState,
          locationAt: input.location.timestampMs,
          geometryVersion,
          now,
        });
        break;
      }

      // Guard against a newer sample for this device winning while we awaited validation.
      const advanced = await upsertMonotonicDeviceState(input.db, {
        geofenceId: rule.id,
        userId: input.userId,
        deviceId: input.deviceId,
        nextState: evaluation.nextState,
        locationAt: input.location.timestampMs,
        geometryVersion,
        now,
      });
      if (!advanced) {
        summary.ignoredStale += 1;
        break;
      }

      summary.triggered += 1;

      if (!cachedDeviceName) {
        const devRow = await input.db.queryOne<{ device_name: string }>(
          'SELECT device_name FROM mobile_assistant_devices WHERE user_id = $1 AND device_id = $2',
          [input.userId, input.deviceId],
        ).catch(() => null);
        cachedDeviceName = devRow?.device_name?.trim() || input.deviceId;
      }

      const commandId = `mgf_${rule.id}_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const { payload: daemonPayload } = buildBoundedGeofenceDaemonPayload({
        serverId: rule.targetServerId,
        sessionName: rule.targetSessionName,
        commandId,
        message: {
          ruleName: rule.name,
          transition: evaluation.transition ?? 'enter',
          deviceName: cachedDeviceName,
          distanceMeters: evaluation.distanceMeters,
          radiusMeters: rule.radiusMeters,
          timestampMs: input.location.timestampMs,
          prompt: rule.prompt,
        },
      });

      jobs.push({
        ruleId: rule.id,
        userId: input.userId,
        targetServerId: rule.targetServerId,
        daemonPayload,
        now,
      });
      break;
    }
  }

  if (jobs.length > 0) {
    const results = await Promise.allSettled(
      jobs.map((job) => dispatchClaimedGeofenceJob(input.db, job)),
    );
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) summary.dispatched += 1;
    }
  }

  return summary;
}
