import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_API_PREFIX,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
} from '../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_GEOFENCE_API_PATH,
  MOBILE_ASSISTANT_GEOFENCE_CLUSTER_MAX_ENVELOPE_BYTES,
  MOBILE_ASSISTANT_GEOFENCE_DAEMON_SEND_TYPE,
  MOBILE_ASSISTANT_GEOFENCE_EVENT,
  MOBILE_ASSISTANT_GEOFENCE_LIMITS,
  MOBILE_ASSISTANT_GEOFENCE_SKIP_INLINE_ROUTING_FIELD,
  MOBILE_ASSISTANT_GEOFENCE_SOURCE,
  MOBILE_ASSISTANT_GEOFENCE_STATE,
  MOBILE_ASSISTANT_GEOFENCE_STATUS,
  buildBoundedGeofenceDaemonPayload,
  computeGeofenceDistanceMeters,
  computeGeofenceExitRadiusMeters,
  evaluateGeofenceTransition,
} from '../../shared/mobile-assistant-geofences.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import { signJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';

const JWT_SECRET = 'test-geofences-jwt-secret-0123456789';

// Approximate home coordinate (Shanghai).
const HOME_LAT = 31.2304;
const HOME_LNG = 121.4737;

function offsetLat(lat: number, meters: number): number {
  return lat + meters / 111_195;
}

interface DeviceRecord {
  user_id: string;
  device_id: string;
  platform: string;
  device_name: string;
  os_version: string | null;
  capabilities_json: string;
  push_token: string | null;
  push_bundle_id: string | null;
  cached_location_json: string | null;
  cached_location_at: number | null;
  last_seen_at: number;
  created_at: number;
  updated_at: number;
}

interface CommandRecord {
  id: string;
  user_id: string;
  device_id: string;
  command: string;
  payload_json: string;
  status: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  expires_at: number;
  completed_at: number | null;
}

interface GeofenceRecord {
  id: string;
  user_id: string;
  name: string;
  device_id: string | null;
  latitude: number;
  longitude: number;
  radius_meters: number;
  event_type: string;
  target_server_id: string;
  target_session_name: string;
  prompt: string;
  cooldown_seconds: number;
  enabled: boolean;
  config_version: number;
  geometry_version: number;
  last_state: string;
  last_triggered_at: number | null;
  last_status: string | null;
  trigger_count: number;
  created_at: number;
  updated_at: number;
}

interface GeofenceDeviceStateRecord {
  geofence_id: string;
  user_id: string;
  device_id: string;
  last_state: string;
  last_location_at: number | null;
  geometry_version: number;
  updated_at: number;
}

function createFakeGeofenceDb() {
  const servers = new Map<string, { id: string; user_id: string }>();
  const sessions = new Map<string, { server_id: string; name: string; agent_type: string }>();
  const subSessions = new Map<string, { server_id: string; id: string; type: string }>();
  const devices = new Map<string, DeviceRecord>();
  const commands = new Map<string, CommandRecord>();
  const geofences = new Map<string, GeofenceRecord>();
  const deviceStates = new Map<string, GeofenceDeviceStateRecord>();

  let onSessionLookup: ((srvId: string, name: string) => Promise<void> | void) | null = null;

  const deviceKey = (userId: string, deviceId: string) => `${userId}\0${deviceId}`;
  const stateKey = (geofenceId: string, deviceId: string) => `${geofenceId}\0${deviceId}`;

  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.includes('FROM users')) {
      return [{ id: String(params[0] ?? 'u1'), status: 'active', role: 'member' }] as unknown as T[];
    }

    if (s === 'SELECT id FROM servers WHERE id = $1 AND user_id = $2') {
      const [id, userId] = params as [string, string];
      const srv = servers.get(id);
      return srv && srv.user_id === userId ? ([{ id: srv.id }] as unknown as T[]) : [];
    }

    if (s === 'SELECT type FROM sub_sessions WHERE server_id = $1 AND id = $2') {
      const [srvId, subId] = params as [string, string];
      const row = subSessions.get(`${srvId}\0${subId}`);
      return row ? ([{ type: row.type }] as unknown as T[]) : [];
    }

    if (s === 'SELECT agent_type FROM sessions WHERE server_id = $1 AND name = $2') {
      const [srvId, name] = params as [string, string];
      if (onSessionLookup) await onSessionLookup(srvId, name);
      const row = sessions.get(`${srvId}\0${name}`);
      return row ? ([{ agent_type: row.agent_type }] as unknown as T[]) : [];
    }

    if (s.startsWith('SELECT COUNT(*) AS cnt FROM mobile_assistant_geofences WHERE user_id = $1')) {
      const userId = String(params[0]);
      const cnt = [...geofences.values()].filter((g) => g.user_id === userId).length;
      return [{ cnt }] as unknown as T[];
    }

    if (s.startsWith('DELETE FROM mobile_assistant_geofences WHERE id = $1 AND user_id = $2 RETURNING id')) {
      const [id, userId] = params as [string, string];
      const rec = geofences.get(id);
      if (!rec || rec.user_id !== userId) return [];
      geofences.delete(id);
      return [{ id }] as unknown as T[];
    }

    if (s.startsWith('INSERT INTO mobile_assistant_geofence_device_states')) {
      const [geofence_id, user_id, device_id, last_state, last_location_at, geometry_version, updated_at] = params as [
        string, string, string, string, number, number, number,
      ];
      const key = stateKey(geofence_id, device_id);
      const existing = deviceStates.get(key);
      if (existing) {
        const canUpdate = existing.geometry_version < geometry_version
          || (
            existing.geometry_version === geometry_version
            && (existing.last_location_at === null || existing.last_location_at < last_location_at)
          );
        if (!canUpdate) return [];
      }
      deviceStates.set(key, {
        geofence_id,
        user_id,
        device_id,
        last_state,
        last_location_at,
        geometry_version,
        updated_at,
      });
      return [{ geofence_id }] as unknown as T[];
    }

    if (s.includes('FROM mobile_assistant_geofence_device_states')) {
      const [geofenceId, deviceId] = params as [string, string];
      const rec = deviceStates.get(stateKey(geofenceId, deviceId));
      return rec ? ([{ ...rec }] as unknown as T[]) : [];
    }

    if (s.includes('FROM mobile_assistant_geofences')) {
      if (s.includes('WHERE id = $1 AND user_id = $2')) {
        const rec = geofences.get(String(params[0]));
        return rec && rec.user_id === String(params[1]) ? ([{ ...rec }] as unknown as T[]) : [];
      }
      if (s.includes('AND enabled = TRUE') && s.includes('(device_id IS NULL OR device_id = $2)')) {
        const [userId, deviceId] = params as [string, string];
        return [...geofences.values()]
          .filter((g) => g.user_id === userId && g.enabled && (g.device_id === null || g.device_id === deviceId))
          .map((g) => ({ ...g })) as unknown as T[];
      }
      const userId = String(params[0]);
      return [...geofences.values()]
        .filter((g) => g.user_id === userId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .map((g) => ({ ...g })) as unknown as T[];
    }

    if (s.includes('UPDATE mobile_assistant_geofences') && s.includes('RETURNING id')) {
      if (s.includes('last_triggered_at = $4')) {
        const [id, userId, nextState, now, configVer, geomVer, cooldownThreshold] = params as [
          string, string, string, number, number, number, number,
        ];
        const rec = geofences.get(id);
        if (
          !rec
          || rec.user_id !== userId
          || !rec.enabled
          || rec.config_version !== configVer
          || rec.geometry_version !== geomVer
          || (rec.last_triggered_at !== null && rec.last_triggered_at > cooldownThreshold)
        ) {
          return [];
        }
        rec.last_state = nextState;
        rec.last_triggered_at = now;
        rec.updated_at = now;
        return [{ id }] as unknown as T[];
      }
      if (s.includes('config_version = 1 AND geometry_version = 1')) {
        const [id, userId, nextState, now, expectedState] = params as [string, string, string, number, string];
        const rec = geofences.get(id);
        if (
          !rec
          || rec.user_id !== userId
          || rec.config_version !== 1
          || rec.geometry_version !== 1
          || rec.last_state !== expectedState
        ) {
          return [];
        }
        rec.last_state = nextState;
        rec.updated_at = now;
        return [{ id }] as unknown as T[];
      }
      if (s.includes('config_version = $5 AND geometry_version = $6')) {
        const [id, userId, nextState, now, configVer, geomVer] = params as [
          string, string, string, number, number, number,
        ];
        const rec = geofences.get(id);
        if (!rec || rec.user_id !== userId || rec.config_version !== configVer || rec.geometry_version !== geomVer) {
          return [];
        }
        rec.last_state = nextState;
        rec.updated_at = now;
        return [{ id }] as unknown as T[];
      }
    }

    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = ') && s.includes('RETURNING device_id')) {
      const [userId, deviceId, locJson, locAt, now] = params as [string, string, string, number, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (!rec) return [];
      if (rec.cached_location_at === null || rec.cached_location_at <= locAt) {
        rec.cached_location_json = locJson;
        rec.cached_location_at = locAt;
      }
      rec.last_seen_at = Math.max(rec.last_seen_at, now);
      rec.updated_at = Math.max(rec.updated_at, now);
      return [{
        device_id: rec.device_id,
        device_name: rec.device_name,
        cached_location_json: rec.cached_location_json,
        cached_location_at: rec.cached_location_at,
      }] as unknown as T[];
    }

    if (s.includes('FROM mobile_assistant_devices')) {
      const userId = String(params[0]);
      if (s.includes('AND device_id = $2')) {
        const rec = devices.get(deviceKey(userId, String(params[1])));
        return rec ? ([{ ...rec }] as unknown as T[]) : [];
      }
      if (s.includes('cached_location_json IS NOT NULL')) {
        return [...devices.values()]
          .filter((d) => d.user_id === userId && d.cached_location_json !== null)
          .sort((a, b) => (b.cached_location_at ?? 0) - (a.cached_location_at ?? 0) || b.last_seen_at - a.last_seen_at)
          .map((d) => ({ ...d })) as unknown as T[];
      }
      return [...devices.values()]
        .filter((d) => d.user_id === userId)
        .map((d) => ({ ...d })) as unknown as T[];
    }

    if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3')) {
      const [id, userId, status, resultJson, errorCode, errorMessage, now, expectedStatus] = params as [
        string, string, string, string | null, string | null, string | null, number, string,
      ];
      const rec = commands.get(id);
      if (!rec || rec.user_id !== userId || rec.status !== expectedStatus || rec.expires_at <= now) return [];
      rec.status = status;
      rec.result_json = resultJson;
      rec.error_code = errorCode;
      rec.error_message = errorMessage;
      rec.completed_at = now;
      return [{ device_id: rec.device_id, command: rec.command }] as unknown as T[];
    }

    if (s.includes('FROM mobile_assistant_commands WHERE id = $1 AND user_id = $2')) {
      const rec = commands.get(String(params[0]));
      return rec && rec.user_id === String(params[1]) ? ([{ ...rec }] as unknown as T[]) : [];
    }

    return [];
  };

  const queryOne = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
    const rows = await query<T>(sql, params);
    return rows[0] ?? null;
  };

  const execute = async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO mobile_assistant_geofences')) {
      const [
        id, user_id, name, device_id, latitude, longitude, radius_meters,
        event_type, target_server_id, target_session_name, prompt,
        cooldown_seconds, enabled, last_state, now,
      ] = params as [
        string, string, string, string | null, number, number, number,
        string, string, string, string, number, boolean, string, number,
      ];
      geofences.set(id, {
        id,
        user_id,
        name,
        device_id,
        latitude,
        longitude,
        radius_meters,
        event_type,
        target_server_id,
        target_session_name,
        prompt,
        cooldown_seconds,
        enabled,
        config_version: 1,
        geometry_version: 1,
        last_state,
        last_triggered_at: null,
        last_status: null,
        trigger_count: 0,
        created_at: now,
        updated_at: now,
      });
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE mobile_assistant_geofences SET name = $3, device_id = $4')) {
      const [
        id, userId, name, device_id, latitude, longitude, radius_meters,
        event_type, target_server_id, target_session_name, prompt,
        cooldown_seconds, enabled, last_state, updated_at,
      ] = params as [
        string, string, string, string | null, number, number, number,
        string, string, string, string, number, boolean, string, number,
      ];
      const rec = geofences.get(id);
      if (!rec || rec.user_id !== userId) return { changes: 0 };
      Object.assign(rec, {
        name, device_id, latitude, longitude, radius_meters,
        event_type, target_server_id, target_session_name, prompt,
        cooldown_seconds, enabled,
        config_version: rec.config_version + 1,
        geometry_version: rec.geometry_version + 1,
        last_state,
        updated_at,
      });
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE mobile_assistant_geofences SET name = $3, event_type = $4')) {
      const [
        id, userId, name, event_type, target_server_id, target_session_name,
        prompt, cooldown_seconds, enabled, updated_at,
      ] = params as [
        string, string, string, string, string, string, string, number, boolean, number,
      ];
      const rec = geofences.get(id);
      if (!rec || rec.user_id !== userId) return { changes: 0 };
      // Intentionally preserve rec.last_state to match SQL omitting last_state.
      Object.assign(rec, {
        name, event_type, target_server_id, target_session_name,
        prompt, cooldown_seconds, enabled,
        config_version: rec.config_version + 1,
        updated_at,
      });
      return { changes: 1 };
    }
    if (s.startsWith('DELETE FROM mobile_assistant_geofence_device_states WHERE geofence_id = $1 AND user_id = $2')) {
      const [geofenceId, userId] = params as [string, string];
      let removed = 0;
      for (const [k, v] of deviceStates.entries()) {
        if (v.geofence_id === geofenceId && v.user_id === userId) {
          deviceStates.delete(k);
          removed += 1;
        }
      }
      return { changes: removed };
    }
    if (s.startsWith('UPDATE mobile_assistant_geofences SET trigger_count = trigger_count + 1')) {
      const [id, userId, last_status, updated_at] = params as [string, string, string, number];
      const rec = geofences.get(id);
      if (!rec || rec.user_id !== userId) return { changes: 0 };
      rec.trigger_count += 1;
      rec.last_status = last_status;
      rec.updated_at = updated_at;
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = ')) {
      const [userId, deviceId, locJson, locAt, now] = params as [string, string, string, number, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (!rec) return { changes: 0 };
      if (rec.cached_location_at === null || rec.cached_location_at <= locAt) {
        rec.cached_location_json = locJson;
        rec.cached_location_at = locAt;
      }
      rec.last_seen_at = Math.max(rec.last_seen_at, now);
      rec.updated_at = Math.max(rec.updated_at, now);
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE mobile_assistant_devices SET last_seen_at = $3')) {
      const [userId, deviceId, now] = params as [string, string, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (!rec) return { changes: 0 };
      rec.last_seen_at = now;
      rec.updated_at = now;
      return { changes: 1 };
    }
    return { changes: 0 };
  };

  return {
    db: { query, queryOne, execute } as unknown as Database,
    servers,
    sessions,
    subSessions,
    devices,
    commands,
    geofences,
    deviceStates,
    setOnSessionLookup: (fn: ((srvId: string, name: string) => Promise<void> | void) | null) => {
      onSessionLookup = fn;
    },
  };
}

function createApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; authServerId?: string } }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_SECRET,
    } as Env;
    await next();
  });
  app.route(MOBILE_ASSISTANT_API_PREFIX, mobileAssistantRoutes);
  return app;
}

describe('shared geofence transition evaluator', () => {
  it('computes Haversine distance and hysteresis exit buffer accurately', () => {
    const d = computeGeofenceDistanceMeters(HOME_LAT, HOME_LNG, offsetLat(HOME_LAT, 300), HOME_LNG);
    expect(d).toBeGreaterThan(295);
    expect(d).toBeLessThan(305);

    expect(computeGeofenceExitRadiusMeters(200)).toBe(250);
    expect(computeGeofenceExitRadiusMeters(1000)).toBe(1150);
  });

  it('initializes unknown state silently without firing', () => {
    const insideInit = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
      lastTriggeredAt: null,
      fixLatitude: HOME_LAT,
      fixLongitude: HOME_LNG,
      accuracyMeters: 20,
      now: 1000,
    });
    expect(insideInit).toMatchObject({ action: 'init', nextState: 'inside', transition: null });

    const outsideInit = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
      lastTriggeredAt: null,
      fixLatitude: offsetLat(HOME_LAT, 1000),
      fixLongitude: HOME_LNG,
      accuracyMeters: 20,
      now: 1000,
    });
    expect(outsideInit).toMatchObject({ action: 'init', nextState: 'outside', transition: null });
  });

  it('prevents boundary flapping within hysteresis band and ignores poor accuracy fixes', () => {
    const flap = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
      lastTriggeredAt: null,
      fixLatitude: offsetLat(HOME_LAT, 320),
      fixLongitude: HOME_LNG,
      accuracyMeters: 25,
      now: 10_000,
    });
    expect(flap).toMatchObject({ action: 'noop', nextState: 'inside', transition: null });

    const noisy = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
      lastTriggeredAt: null,
      fixLatitude: offsetLat(HOME_LAT, 2000),
      fixLongitude: HOME_LNG,
      accuracyMeters: 650,
      now: 10_000,
    });
    expect(noisy).toMatchObject({ action: 'ignore_accuracy', nextState: 'inside', transition: null });

    const realExit = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
      lastTriggeredAt: null,
      fixLatitude: offsetLat(HOME_LAT, 360),
      fixLongitude: HOME_LNG,
      accuracyMeters: 25,
      now: 10_000,
    });
    expect(realExit).toMatchObject({ action: 'trigger', nextState: 'outside', transition: 'exit' });
  });

  it('respects event direction and cooldown window', () => {
    const wrongDir = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
      lastTriggeredAt: null,
      fixLatitude: offsetLat(HOME_LAT, 800),
      fixLongitude: HOME_LNG,
      now: 500_000,
    });
    expect(wrongDir).toMatchObject({ action: 'state_only', nextState: 'outside', transition: 'exit' });

    const inCooldown = evaluateGeofenceTransition({
      fenceLatitude: HOME_LAT,
      fenceLongitude: HOME_LNG,
      radiusMeters: 300,
      eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER,
      cooldownSeconds: 900,
      lastState: MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE,
      lastTriggeredAt: 1_000_000,
      fixLatitude: HOME_LAT,
      fixLongitude: HOME_LNG,
      now: 1_000_000 + 300_000,
    });
    expect(inCooldown).toMatchObject({ action: 'state_only', nextState: 'inside', transition: 'enter' });
  });

  it('keeps bounded CJK daemon payloads inside the cluster NOTIFY budget', () => {
    const { payload, envelopeBytes } = buildBoundedGeofenceDaemonPayload({
      serverId: 'srv-1',
      sessionName: 'deck_home_brain',
      commandId: 'mgf_test_1',
      message: {
        ruleName: '家',
        transition: 'exit',
        deviceName: '主力手机',
        distanceMeters: 420,
        radiusMeters: 300,
        timestampMs: Date.now(),
        prompt: '离开家了帮我关灯锁门'.repeat(800),
      },
    });
    expect(envelopeBytes).toBeLessThanOrEqual(MOBILE_ASSISTANT_GEOFENCE_CLUSTER_MAX_ENVELOPE_BYTES);
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    expect(parsed.type).toBe(MOBILE_ASSISTANT_GEOFENCE_DAEMON_SEND_TYPE);
    expect(parsed[MOBILE_ASSISTANT_GEOFENCE_SKIP_INLINE_ROUTING_FIELD]).toBe(true);
    expect(parsed.externalEventSource).toBe(MOBILE_ASSISTANT_GEOFENCE_SOURCE);
  });
});

describe('mobile assistant geofences API & evaluation', () => {
  let fake: ReturnType<typeof createFakeGeofenceDb>;
  let app: ReturnType<typeof createApp>;
  let userToken: string;
  let otherToken: string;
  let dispatchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fake = createFakeGeofenceDb();
    app = createApp(fake.db);
    userToken = signJwt({ sub: 'u1', role: 'member', type: 'web' }, JWT_SECRET, 3600);
    otherToken = signJwt({ sub: 'u2', role: 'member', type: 'web' }, JWT_SECRET, 3600);
    fake.servers.set('srv-u1', { id: 'srv-u1', user_id: 'u1' });
    fake.servers.set('srv-u2', { id: 'srv-u2', user_id: 'u2' });
    fake.sessions.set('srv-u1\0deck_home_brain', { server_id: 'srv-u1', name: 'deck_home_brain', agent_type: 'codex-sdk' });
    fake.sessions.set('srv-u1\0deck_alt_brain', { server_id: 'srv-u1', name: 'deck_alt_brain', agent_type: 'codex-sdk' });
    fake.sessions.set('srv-u1\0deck_shell_raw', { server_id: 'srv-u1', name: 'deck_shell_raw', agent_type: 'shell' });
    fake.devices.set('u1\0iphone-1', {
      user_id: 'u1',
      device_id: 'iphone-1',
      platform: 'ios',
      device_name: 'iPhone 主力',
      os_version: '18.2',
      capabilities_json: '{}',
      push_token: null,
      push_bundle_id: null,
      cached_location_json: null,
      cached_location_at: null,
      last_seen_at: Date.now(),
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    fake.devices.set('u1\0iphone-2', {
      user_id: 'u1',
      device_id: 'iphone-2',
      platform: 'ios',
      device_name: 'iPhone 备用',
      os_version: '18.2',
      capabilities_json: '{}',
      push_token: null,
      push_bundle_id: null,
      cached_location_json: null,
      cached_location_at: null,
      last_seen_at: Date.now(),
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteClusterWithAck').mockResolvedValue(true);
  });

  afterEach(() => {
    fake.setOnSessionLookup(null);
    dispatchSpy.mockRestore();
  });

  it('enforces owner-only CRUD, server ownership, raw executor rejection, and rule limit', async () => {
    const crossUserRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Home',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
        targetServerId: 'srv-u2',
        targetSessionName: 'deck_home_brain',
        prompt: 'Turn off lights',
      }),
    });
    expect(crossUserRes.status).toBe(403);

    const shellRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Home',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_shell_raw',
        prompt: 'rm -rf /',
      }),
    });
    expect(shellRes.status).toBe(400);

    const createRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '家',
        deviceId: 'iphone-1',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: '我离家了，请关灯锁屏',
        cooldownSeconds: 900,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json() as { ok: boolean; geofence: { id: string; lastState: string } };
    expect(createdJson.ok).toBe(true);
    expect(createdJson.geofence.lastState).toBe(MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN);

    const otherPatch = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(createdJson.geofence.id), {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(otherPatch.status).toBe(404);

    const otherDel = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(createdJson.geofence.id), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(otherDel.status).toBe(404);

    // Owner updates geometry -> lastState resets to unknown and clears device states.
    fake.geofences.get(createdJson.geofence.id)!.last_state = MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE;
    fake.deviceStates.set(`${createdJson.geofence.id}\0iphone-1`, {
      geofence_id: createdJson.geofence.id,
      user_id: 'u1',
      device_id: 'iphone-1',
      last_state: 'inside',
      last_location_at: 1000,
      geometry_version: 1,
      updated_at: 1000,
    });
    const patchRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(createdJson.geofence.id), {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ radiusMeters: 500 }),
    });
    expect(patchRes.status).toBe(200);
    const patchedJson = await patchRes.json() as { geofence: { lastState: string; radiusMeters: number } };
    expect(patchedJson.geofence.radiusMeters).toBe(500);
    expect(patchedJson.geofence.lastState).toBe(MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN);
    expect(fake.deviceStates.size).toBe(0);

    const delRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(createdJson.geofence.id), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(delRes.status).toBe(200);
    expect(fake.geofences.size).toBe(0);

    for (let i = 0; i < MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RULES_PER_USER; i += 1) {
      fake.geofences.set(`mgf_seed_${i}`, {
        id: `mgf_seed_${i}`,
        user_id: 'u1',
        name: `Place ${i}`,
        device_id: null,
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radius_meters: 300,
        event_type: 'both',
        target_server_id: 'srv-u1',
        target_session_name: 'deck_home_brain',
        prompt: 'Hi',
        cooldown_seconds: 900,
        enabled: true,
        config_version: 1,
        geometry_version: 1,
        last_state: 'unknown',
        last_triggered_at: null,
        last_status: null,
        trigger_count: 0,
        created_at: i,
        updated_at: i,
      });
    }
    const overLimit = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Overflow',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: 'enter',
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Overflow',
      }),
    });
    expect(overLimit.status).toBe(429);
    expect((await overLimit.json() as { errorCode: string }).errorCode).toBe(MOBILE_ASSISTANT_ERROR.LIMIT_REACHED);
  });

  it('tracks state per device independently and rejects stale out-of-order location fixes', async () => {
    const createRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Home',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Left home',
      }),
    });
    const { geofence } = await createRes.json() as { geofence: { id: string } };
    const t0 = Date.now() - 10_000;

    // Phone A stationary inside initializes inside silently.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 2_000 },
      }),
    });
    // Phone B stationary 800m outside initializes outside silently — must NOT fire EXIT.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-2',
        location: { latitude: offsetLat(HOME_LAT, 800), longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 2_500 },
      }),
    });
    // Phone A receives a STALE older outside fix (t0 + 1_000 < t0 + 2_000) — must NOT fire EXIT or roll back cache.
    const staleRes = await (await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: offsetLat(HOME_LAT, 850), longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 1_000 },
      }),
    })).json() as { cachedLocationAt: number };
    expect(staleRes.cachedLocationAt).toBe(t0 + 2_000);

    // Wait a tick for detached evaluations to settle.
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Now Phone A genuinely leaves with a newer timestamp -> EXIT fires once.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: offsetLat(HOME_LAT, 800), longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 5_000 },
      }),
    });
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1));
    expect(fake.deviceStates.get(`${geofence.id}\0iphone-1`)?.last_state).toBe('outside');
    expect(fake.deviceStates.get(`${geofence.id}\0iphone-2`)?.last_state).toBe('outside');
  });

  it('triggers exactly once on concurrent POST /devices/location transitions and records daemon_offline', async () => {
    const createRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Home',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Check home state',
        cooldownSeconds: 900,
      }),
    });
    const { geofence } = await createRes.json() as { geofence: { id: string } };
    const t0 = Date.now() - 10_000;

    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 },
      }),
    });
    await vi.waitFor(() => {
      expect(fake.deviceStates.get(`${geofence.id}\0iphone-1`)?.last_state).toBe(MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE);
    });
    expect(dispatchSpy).not.toHaveBeenCalled();

    await Promise.all([
      app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'iphone-1',
          location: { latitude: offsetLat(HOME_LAT, 800), longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 + 1000 },
        }),
      }),
      app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'iphone-1',
          location: { latitude: offsetLat(HOME_LAT, 820), longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 + 1001 },
        }),
      }),
    ]);

    await vi.waitFor(() => {
      expect(fake.geofences.get(geofence.id)!.last_status).toBe(MOBILE_ASSISTANT_GEOFENCE_STATUS.DISPATCHED);
    });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const [targetServerId, payloadStr] = dispatchSpy.mock.calls[0]!;
    expect(targetServerId).toBe('srv-u1');
    const payload = JSON.parse(payloadStr) as { type: string; sessionName: string; text: string };
    expect(payload.type).toBe(MOBILE_ASSISTANT_GEOFENCE_DAEMON_SEND_TYPE);
    expect(payload.sessionName).toBe('deck_home_brain');
    expect(payload.text).toContain('[Geofence Trigger: EXIT]');
    expect(payload.text).toContain('iPhone 主力');
    expect(payload.text).toContain('Check home state');
    expect(fake.geofences.get(geofence.id)!.trigger_count).toBe(1);

    dispatchSpy.mockResolvedValueOnce(false);
    fake.geofences.get(geofence.id)!.last_triggered_at = Date.now() - 1_000_000;
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 2000 },
      }),
    });
    await vi.waitFor(() => {
      expect(fake.geofences.get(geofence.id)!.last_status).toBe(MOBILE_ASSISTANT_GEOFENCE_STATUS.DAEMON_OFFLINE);
    });
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    expect(fake.geofences.get(geofence.id)!.trigger_count).toBe(2);
  });

  it('prevents stale target dispatch and state rollback during concurrent PATCH edits', async () => {
    const createRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Home',
        deviceId: 'iphone-1',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Exit check',
      }),
    });
    const { geofence } = await createRes.json() as { geofence: { id: string } };
    const t0 = Date.now() - 10_000;

    // Seed inside state.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 },
      }),
    });
    await vi.waitFor(() => {
      expect(fake.deviceStates.get(`${geofence.id}\0iphone-1`)?.last_state).toBe('inside');
    });

    // Interleave a target-change PATCH while location evaluation validates the old target.
    let patchedOnce = false;
    fake.setOnSessionLookup(async (_srvId, name) => {
      if (name === 'deck_home_brain' && !patchedOnce) {
        patchedOnce = true;
        await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(geofence.id), {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetSessionName: 'deck_alt_brain' }),
        });
      }
    });

    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: offsetLat(HOME_LAT, 800), longitude: HOME_LNG, accuracyMeters: 15, timestampMs: t0 + 3000 },
      }),
    });

    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1));
    const [, payloadStr] = dispatchSpy.mock.calls[0]!;
    expect((JSON.parse(payloadStr) as { sessionName: string }).sessionName).toBe('deck_alt_brain');
    expect(fake.geofences.get(geofence.id)!.last_state).toBe('outside');

    // Non-geometry PATCH must NOT roll back last_state.
    fake.setOnSessionLookup(null);
    await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.byId(geofence.id), {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Home Renamed' }),
    });
    expect(fake.geofences.get(geofence.id)!.last_state).toBe('outside');
  });

  it('does not block POST /devices/location or location.get_current result when dispatch hangs', async () => {
    const t0 = Date.now() - 5_000;
    const dev = fake.devices.get('u1\0iphone-1')!;
    dev.cached_location_json = JSON.stringify({ latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 });
    dev.cached_location_at = t0;

    const createRes = await app.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Office',
        latitude: HOME_LAT,
        longitude: HOME_LNG,
        radiusMeters: 300,
        eventType: MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH,
        targetServerId: 'srv-u1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Blocking test',
        cooldownSeconds: 60,
      }),
    });
    const { geofence } = await createRes.json() as { geofence: { id: string; lastState: string } };
    expect(geofence.lastState).toBe(MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE);

    let releaseDispatch!: () => void;
    dispatchSpy.mockImplementation(() => new Promise<boolean>((resolve) => {
      releaseDispatch = () => resolve(true);
    }));

    // 1. POST /devices/location returns promptly while dispatch is blocked.
    const locRes = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'iphone-1',
        location: { latitude: offsetLat(HOME_LAT, 900), longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 + 10_000 },
      }),
    });
    expect(locRes.status).toBe(200);
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1));

    // 2. location.get_current writeback also returns promptly while dispatch is blocked.
    fake.geofences.get(geofence.id)!.last_triggered_at = Date.now() - 120_000;
    const cmdId = 'cmd-loc-1';
    fake.commands.set(cmdId, {
      id: cmdId,
      user_id: 'u1',
      device_id: 'iphone-1',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      payload_json: '{}',
      status: MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
      result_json: null,
      error_code: null,
      error_message: null,
      created_at: Date.now(),
      expires_at: Date.now() + 30_000,
      completed_at: null,
    });
    const resultRes = await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(cmdId), {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ok: true,
        data: { latitude: HOME_LAT, longitude: HOME_LNG, accuracyMeters: 20, timestampMs: t0 + 20_000 },
      }),
    });
    expect(resultRes.status).toBe(200);

    releaseDispatch();
    await vi.waitFor(() => {
      expect(fake.geofences.get(geofence.id)!.trigger_count).toBeGreaterThanOrEqual(1);
    });
    expect(fake.geofences.get(geofence.id)!.last_state).toBe(MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE);
  });

  it('rejects daemon-authenticated callers on owner-only geofence CRUD', async () => {
    const daemonApp = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; authServerId?: string } }>();
    daemonApp.use('*', async (c, next) => {
      c.env = { DB: fake.db, JWT_SIGNING_KEY: JWT_SECRET } as Env;
      c.set('authServerId', 'srv-u1');
      await next();
    });
    daemonApp.route(MOBILE_ASSISTANT_API_PREFIX, mobileAssistantRoutes);

    const res = await daemonApp.request(MOBILE_ASSISTANT_GEOFENCE_API_PATH.ROOT, {
      method: 'GET',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(res.status).toBe(403);
  });
});
