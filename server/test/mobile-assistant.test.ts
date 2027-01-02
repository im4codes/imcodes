import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { http2ConnectMock } = vi.hoisted(() => ({
  http2ConnectMock: vi.fn(),
}));

vi.mock('node:http2', () => ({
  connect: (...args: unknown[]) => http2ConnectMock(...args),
}));

import { CLIENT_TIMEZONE_PREF_KEY } from '../../shared/client-timezone.js';
import { CLIENT_TIMEZONE_HEADER, DEVICE_TIMEZONE_HEADER } from '../../shared/http-header-names.js';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_API_PREFIX,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_PUBSUB_CHANNEL,
  MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL,
  MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
  MOBILE_ASSISTANT_WS_MSG,
  mergeCachedLocationSameFix,
  mobileAssistantDeviceTimezonePrefKey,
  normalizeCachedLocation,
} from '../../shared/mobile-assistant.js';
import {
  APNS_PUSH_TYPE_BACKGROUND,
  PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
} from '../../shared/push-notifications.js';
import { SHARED_MACHINE_AUTHORITY_HEADER, SHARED_MACHINE_AUTHORITY_TYPE } from '../../shared/shared-machine-authority.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import { dispatchMobileAssistantWakePush, pushRoutes, setPushRelayConfigForTesting } from '../src/routes/push.js';
import {
  publishMobileAssistantCommandResult,
  resetMobileAssistantHubForTests,
  startMobileAssistantCluster,
  stopMobileAssistantCluster,
} from '../src/services/mobile-assistant-hub.js';
import { signJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import type { ClusterPubSubBus } from '../src/enterprise-contract.js';

const JWT_SECRET = 'test-mobile-assistant-jwt-secret-0123456789';
const VALID_APNS_TOKEN = 'a'.repeat(64);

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

function createFakeDb() {
  const devices = new Map<string, DeviceRecord>();
  const commands = new Map<string, CommandRecord>();
  const userPrefs = new Map<string, string>();
  const deviceKey = (userId: string, deviceId: string) => `${userId}\0${deviceId}`;
  const prefKey = (userId: string, key: string) => `${userId}\0${key}`;

  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM user_preferences')) {
      const value = userPrefs.get(prefKey(String(params[0]), String(params[1])));
      return value !== undefined ? ([{ value }] as unknown as T[]) : [];
    }
    if (s.includes('FROM mobile_assistant_devices')) {
      const userId = String(params[0]);
      if (s.includes('AND device_id = $2')) {
        const rec = devices.get(deviceKey(userId, String(params[1])));
        return rec ? ([{ ...rec }] as unknown as T[]) : [];
      }
      return [...devices.values()]
        .filter((r) => r.user_id === userId)
        .sort((a, b) => b.last_seen_at - a.last_seen_at)
        .map((r) => ({ ...r })) as unknown as T[];
    }
    if (s.includes('FROM mobile_assistant_commands')) {
      if (s.includes('WHERE id = $1 AND user_id = $2 AND status = $3 AND expires_at > $4')) {
        const [id, userId, status, now] = params as [string, string, string, number];
        const rec = commands.get(id);
        return rec && rec.user_id === userId && rec.status === status && rec.expires_at > now
          ? ([{ ...rec }] as unknown as T[])
          : [];
      }
      if (s.includes('WHERE id = $1 AND user_id = $2')) {
        const rec = commands.get(String(params[0]));
        return rec && rec.user_id === String(params[1]) ? ([{ ...rec }] as unknown as T[]) : [];
      }
      if (s.includes('AND device_id = $2 AND status = $3 AND expires_at > $4')) {
        const [userId, deviceId, status, now, limit] = params as [string, string, string, number, number];
        return [...commands.values()]
          .filter((r) => r.user_id === userId && r.device_id === deviceId && r.status === status && r.expires_at > now)
          .sort((a, b) => a.created_at - b.created_at)
          .slice(0, limit)
          .map((r) => ({ ...r })) as unknown as T[];
      }
      if (s.includes('WHERE user_id = $1 AND status = $2 AND expires_at > $3')) {
        const [userId, status, now, limit] = params as [string, string, number, number];
        return [...commands.values()]
          .filter((r) => r.user_id === userId && r.status === status && r.expires_at > now)
          .sort((a, b) => a.created_at - b.created_at)
          .slice(0, limit)
          .map((r) => ({ ...r })) as unknown as T[];
      }
    }
    if (s.includes('FROM push_tokens')) {
      return [];
    }
    if (s.includes('FROM users')) {
      return [{ id: String(params[0] ?? 'u-alice'), status: 'active', role: 'member' }] as unknown as T[];
    }
    if (s.includes('FROM servers') || s.includes('FROM server_shares') || s.includes('FROM machine_group_members')) {
      return [];
    }
    return [];
  };

  const queryOne = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = ')) {
      const [userId, deviceId, locJson, locAt, now] = params as [string, string, string, number, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (!rec) return null;
      if (rec.cached_location_at === null || rec.cached_location_at <= locAt) {
        const existingParsed = rec.cached_location_json
          ? normalizeCachedLocation(JSON.parse(rec.cached_location_json), rec.cached_location_at ?? locAt)
          : null;
        const incomingParsed = normalizeCachedLocation(JSON.parse(locJson), locAt);
        rec.cached_location_json = incomingParsed
          ? JSON.stringify(mergeCachedLocationSameFix(existingParsed, incomingParsed))
          : locJson;
        rec.cached_location_at = locAt;
      }
      rec.last_seen_at = Math.max(rec.last_seen_at ?? 0, now);
      rec.updated_at = Math.max(rec.updated_at ?? 0, now);
      return {
        device_id: deviceId,
        device_name: rec.device_name,
        cached_location_json: rec.cached_location_json,
        cached_location_at: rec.cached_location_at,
      } as unknown as T;
    }
    if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3, completed_at = $4 WHERE id = $1 AND user_id = $2 AND status = $5 AND expires_at <= $4')) {
      const [id, userId, nextStatus, now, expectedStatus] = params as [string, string, string, number, string];
      const rec = commands.get(id);
      if (!rec || rec.user_id !== userId || rec.status !== expectedStatus || rec.expires_at > now) return null;
      rec.status = nextStatus;
      rec.completed_at = now;
      return { id } as unknown as T;
    }
    if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3, completed_at = $4 WHERE id = $1 AND user_id = $2 AND status = $5')) {
      const [id, userId, nextStatus, completedAt, expectedStatus] = params as [string, string, string, number, string];
      const rec = commands.get(id);
      if (!rec || rec.user_id !== userId || rec.status !== expectedStatus) return null;
      rec.status = nextStatus;
      rec.completed_at = completedAt;
      return { id } as unknown as T;
    }
    if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3, result_json = $4')) {
      const [id, userId, nextStatus, resultJson, errorCode, errorMessage, completedAt, expectedStatus, now] = params as [
        string, string, string, string | null, string | null, string | null, number, string, number,
      ];
      const rec = commands.get(id);
      if (!rec || rec.user_id !== userId || rec.status !== expectedStatus || rec.expires_at <= now) return null;
      rec.status = nextStatus;
      rec.result_json = resultJson;
      rec.error_code = errorCode;
      rec.error_message = errorMessage;
      rec.completed_at = completedAt;
      return { id: rec.id, device_id: rec.device_id, command: rec.command } as unknown as T;
    }
    const rows = await query<T>(sql, params);
    return rows[0] ?? null;
  };

  const execute = async (sql: string, params: unknown[] = []): Promise<void> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO user_preferences')) {
      const [userId, key, value] = params as [string, string, string];
      userPrefs.set(prefKey(userId, key), value);
      return;
    }
    if (s.startsWith('INSERT INTO mobile_assistant_devices')) {
      const [
        userId, deviceId, platform, deviceName, osVersion, capabilitiesJson,
        pushToken, pushBundleId, cachedLocationJson, cachedLocationAt, now,
        hasPushToken, hasPushBundleId, hasCachedLocation,
      ] = params as [
        string, string, string, string, string | null, string,
        string | null, string | null, string | null, number | null, number,
        boolean, boolean, boolean,
      ];
      const key = deviceKey(userId, deviceId);
      const existing = devices.get(key);
      if (existing) {
        existing.platform = platform;
        existing.device_name = deviceName;
        if (osVersion !== null) existing.os_version = osVersion;
        existing.capabilities_json = capabilitiesJson;
        if (hasPushToken) existing.push_token = pushToken;
        if (hasPushBundleId) existing.push_bundle_id = pushBundleId;
        if (hasCachedLocation) {
          if (cachedLocationJson === null || cachedLocationAt === null) {
            existing.cached_location_json = null;
            existing.cached_location_at = null;
          } else if (existing.cached_location_at === null || existing.cached_location_at <= cachedLocationAt) {
            const existingParsed = existing.cached_location_json
              ? normalizeCachedLocation(JSON.parse(existing.cached_location_json), existing.cached_location_at ?? cachedLocationAt)
              : null;
            const incomingParsed = normalizeCachedLocation(JSON.parse(cachedLocationJson), cachedLocationAt);
            existing.cached_location_json = incomingParsed
              ? JSON.stringify(mergeCachedLocationSameFix(existingParsed, incomingParsed))
              : cachedLocationJson;
            existing.cached_location_at = cachedLocationAt;
          }
        }
        existing.last_seen_at = now;
        existing.updated_at = now;
      } else {
        devices.set(key, {
          user_id: userId,
          device_id: deviceId,
          platform,
          device_name: deviceName,
          os_version: osVersion,
          capabilities_json: capabilitiesJson,
          push_token: pushToken,
          push_bundle_id: pushBundleId,
          cached_location_json: cachedLocationJson,
          cached_location_at: cachedLocationAt,
          last_seen_at: now,
          created_at: now,
          updated_at: now,
        });
      }
      return;
    }
    if (s.startsWith('INSERT INTO mobile_assistant_commands')) {
      const [id, userId, deviceId, command, payloadJson, status, createdAt, expiresAt] = params as [
        string, string, string, string, string, string, number, number,
      ];
      commands.set(id, {
        id,
        user_id: userId,
        device_id: deviceId,
        command,
        payload_json: payloadJson,
        status,
        result_json: null,
        error_code: null,
        error_message: null,
        created_at: createdAt,
        expires_at: expiresAt,
        completed_at: null,
      });
      return;
    }
    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = ')) {
      await queryOne(sql, params);
      return;
    }
    if (s.startsWith('UPDATE mobile_assistant_devices SET last_seen_at = $3')) {
      const [userId, deviceId, now] = params as [string, string, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (rec) {
        rec.last_seen_at = now;
        rec.updated_at = now;
      }
    }
  };

  const transaction = async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
    const stagedCommands = new Map([...commands.entries()].map(([k, v]) => [k, { ...v }]));
    const stagedPrefs = new Map(userPrefs);
    const txDb = {
      query: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM user_preferences')) {
          const value = stagedPrefs.get(prefKey(String(params[0]), String(params[1])));
          return value !== undefined ? ([{ value }] as unknown as R[]) : [];
        }
        if (s.includes('FROM mobile_assistant_commands')) {
          const orig = commands;
          // Read against stagedCommands without exposing uncommitted writes on outer db.
          const row = [...stagedCommands.values()].find((r) => r.id === String(params[0]) && r.user_id === String(params[1]));
          void orig;
          return row ? ([{ ...row }] as unknown as R[]) : [];
        }
        return query<R>(sql, params);
      },
      queryOne: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R | null> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('UPDATE mobile_assistant_commands SET status = $3, result_json = $4')) {
          const [id, userId, nextStatus, resultJson, errorCode, errorMessage, completedAt, expectedStatus, now] = params as [
            string, string, string, string | null, string | null, string | null, number, string, number,
          ];
          const rec = stagedCommands.get(id);
          if (!rec || rec.user_id !== userId || rec.status !== expectedStatus || rec.expires_at <= now) return null;
          rec.status = nextStatus;
          rec.result_json = resultJson;
          rec.error_code = errorCode;
          rec.error_message = errorMessage;
          rec.completed_at = completedAt;
          return { id: rec.id, device_id: rec.device_id, command: rec.command } as unknown as R;
        }
        const rows = await txDb.query<R>(sql, params);
        return rows[0] ?? null;
      },
      execute: async (sql: string, params: unknown[] = []): Promise<void> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO user_preferences')) {
          const [userId, key, value] = params as [string, string, string];
          stagedPrefs.set(prefKey(userId, key), value);
          return;
        }
        await execute(sql, params);
      },
      transaction: async <R>(nested: (inner: Database) => Promise<R>): Promise<R> => nested(txDb as unknown as Database),
    };
    const result = await fn(txDb as unknown as Database);
    // Commit staged command and preference writes atomically.
    commands.clear();
    for (const [k, v] of stagedCommands.entries()) commands.set(k, v);
    userPrefs.clear();
    for (const [k, v] of stagedPrefs.entries()) userPrefs.set(k, v);
    return result;
  };

  return {
    devices,
    commands,
    userPrefs,
    db: { query, queryOne, execute, transaction } as unknown as Database,
  };
}

function createFakePubSub() {
  const subs = new Map<string, Set<(payload: string) => void>>();
  const bus: ClusterPubSubBus = {
    async publish(channel: string, payload: string) {
      const set = subs.get(channel);
      if (!set) return;
      for (const handler of [...set]) handler(payload);
    },
    async subscribe(channel: string, handler: (payload: string) => void) {
      let set = subs.get(channel);
      if (!set) {
        set = new Set();
        subs.set(channel, set);
      }
      set.add(handler);
      return async () => {
        set?.delete(handler);
      };
    },
  };
  return { bus, subs };
}

function makeApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string; authServerId?: string } }>();
  app.use('*', async (c, next) => {
    const fakeEnv = {
      DB: db,
      JWT_SIGNING_KEY: JWT_SECRET,
    } as unknown as Env;
    c.env = fakeEnv;
    const authServerId = c.req.header('X-Test-Server-Id');
    if (authServerId) c.set('authServerId', authServerId);
    await next();
  });
  app.route(MOBILE_ASSISTANT_API_PREFIX, mobileAssistantRoutes);
  return app;
}

function userBearer(userId: string): Record<string, string> {
  const token = signJwt({ sub: userId, role: 'member', type: 'web' }, JWT_SECRET, 3600);
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

describe('mobile-assistant migration and routes', () => {
  beforeEach(() => {
    resetMobileAssistantHubForTests();
  });

  afterEach(async () => {
    http2ConnectMock.mockReset();
    setPushRelayConfigForTesting(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetMobileAssistantHubForTests();
    await stopMobileAssistantCluster();
  });

  it('ships an idempotent 181_mobile_assistant.sql migration with concurrent index guard', () => {
    const sql = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../src/db/migrations/181_mobile_assistant.sql'),
      'utf8',
    );
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_assistant_devices');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS mobile_assistant_commands');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mobile_assistant_commands_pending');
    expect(sql).toContain('NOT i.indisvalid');
  });

  it('registers devices without leaking push_token, isolates users, and rejects malformed inputs', async () => {
    const { db } = createFakeDb();
    const app = makeApp(db);

    const reg = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        platform: 'ios',
        deviceName: 'Alice iPhone',
        osVersion: '18.2',
        capabilities: { location: true, alarm: true, calendar: true, reminders: true },
        pushToken: VALID_APNS_TOKEN,
        pushBundleId: 'app.imcodes',
        cachedLocation: { latitude: 30.2, longitude: 120.1, timestampMs: 1_700_000_000_000 },
      }),
    });
    expect(reg.status).toBe(200);
    const regBody = (await reg.json()) as { ok: boolean; device: Record<string, unknown> };
    expect(regBody.ok).toBe(true);
    expect(regBody.device.hasPushToken).toBe(true);
    expect('pushToken' in regBody.device).toBe(false);
    expect('push_token' in regBody.device).toBe(false);

    // User B cannot see User A's device.
    const bobList = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES, {
      headers: userBearer('u-bob'),
    });
    expect(bobList.status).toBe(200);
    expect(((await bobList.json()) as { devices: unknown[] }).devices).toEqual([]);

    // User A sees own device without raw pushToken.
    const aliceList = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES, {
      headers: userBearer('u-alice'),
    });
    const aliceDevices = ((await aliceList.json()) as { devices: Array<Record<string, unknown>> }).devices;
    expect(aliceDevices).toHaveLength(1);
    expect(aliceDevices[0]?.hasPushToken).toBe(true);
    expect('pushToken' in aliceDevices[0]!).toBe(false);

    // Invalid location / bad command rejected with 400.
    const badLoc = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ deviceId: 'iphone-alice', location: { latitude: 999, longitude: 0 } }),
    });
    expect(badLoc.status).toBe(400);

    // Valid location with locality and full street address round-trips through upload & device list.
    const locUpload = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        location: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: 1_700_000_005_000,
          locality: 'Hangzhou',
          address: '浙江省杭州市西湖区文一西路969号',
        },
      }),
    });
    expect(locUpload.status).toBe(200);
    const afterUpload = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES, {
      headers: userBearer('u-alice'),
    });
    const afterDevices = ((await afterUpload.json()) as { devices: Array<{ cachedLocation?: Record<string, unknown> }> }).devices;
    expect(afterDevices[0]?.cachedLocation).toMatchObject({
      latitude: 30.2741,
      longitude: 120.1551,
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
    });

    // Re-uploading pure coordinates or city-only metadata for the exact same fix keeps full address.
    const sameFixCoordsOnly = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        location: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: 1_700_000_005_000,
        },
      }),
    });
    expect(sameFixCoordsOnly.status).toBe(200);
    expect(((await sameFixCoordsOnly.json()) as { cachedLocation: Record<string, unknown> }).cachedLocation).toMatchObject({
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
    });

    const sameFixCityOnly = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        location: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: 1_700_000_005_000,
          locality: '杭州市',
        },
      }),
    });
    expect(sameFixCityOnly.status).toBe(200);
    expect(((await sameFixCityOnly.json()) as { cachedLocation: Record<string, unknown> }).cachedLocation).toMatchObject({
      locality: '杭州市',
      address: '浙江省杭州市西湖区文一西路969号',
    });

    // Re-registering with the same fix (coords only) keeps address; clearing with null removes it.
    const reRegSameFix = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        platform: 'ios',
        deviceName: 'Alice iPhone',
        capabilities: { location: true, alarm: true, calendar: true, reminders: true },
        cachedLocation: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: 1_700_000_005_000,
        },
      }),
    });
    expect(reRegSameFix.status).toBe(200);
    expect(((await reRegSameFix.json()) as { device: { cachedLocation: Record<string, unknown> } }).device.cachedLocation).toMatchObject({
      locality: '杭州市',
      address: '浙江省杭州市西湖区文一西路969号',
    });

    const badCmd = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ command: 'location.delete_everything' }),
    });
    expect(badCmd.status).toBe(400);

    // Shared-session collaborator daemon turn is rejected (403).
    const participantToken = signJwt({
      type: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: 'u-bob',
      sourceServerId: 'srv-alice',
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      shareTarget: { kind: 'main', serverId: 'srv-alice', sessionName: 'deck_proj_brain' },
      actionId: 'act-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    }, JWT_SECRET);
    const collabRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: {
        ...userBearer('u-alice'),
        'X-Test-Server-Id': 'srv-alice',
        [SHARED_MACHINE_AUTHORITY_HEADER]: participantToken,
      },
      body: JSON.stringify({ command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT }),
    });
    expect(collabRes.status).toBe(403);
  });

  it('wakes live mobile socket, completes via pubsub atomically and idempotently, and falls back to cached location on timeout', async () => {
    const { db, commands } = createFakeDb();
    const { bus } = createFakePubSub();
    await startMobileAssistantCluster({ bus, podId: 'pod-a' });
    const app = makeApp(db);

    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-alice',
        platform: 'ios',
        deviceName: 'Alice iPhone',
        capabilities: { location: true, alarm: true },
        cachedLocation: { latitude: 31.23, longitude: 121.47, timestampMs: 1_700_000_000_000 },
      }),
    });

    const wakeMessages: Array<Record<string, unknown>> = [];
    vi.spyOn(WsBridge, 'broadcastToUserMobileSockets').mockImplementation((userId, payload) => {
      if (userId === 'u-alice') {
        wakeMessages.push(payload);
        const commandId = String(payload.commandId);
        // Simulate remote pod B completing the command over PG pubsub.
        setTimeout(() => {
          void (async () => {
            const first = await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(commandId), {
              method: 'POST',
              headers: userBearer('u-alice'),
              body: JSON.stringify({ ok: true, data: { latitude: 31.24, longitude: 121.48, timestampMs: 1_700_000_005_000 } }),
            });
            expect(first.status).toBe(200);
            expect(((await first.json()) as { alreadyCompleted: boolean }).alreadyCompleted).toBe(false);

            // Second racing reply (e.g. background push after foreground WS) is idempotent.
            const second = await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(commandId), {
              method: 'POST',
              headers: userBearer('u-alice'),
              body: JSON.stringify({ ok: false, errorCode: 'late_error' }),
            });
            expect(second.status).toBe(200);
            expect(((await second.json()) as { alreadyCompleted: boolean; status: string }).alreadyCompleted).toBe(true);
            expect(commands.get(commandId)?.status).toBe('completed');
          })();
        }, 15);
        return 1;
      }
      return 0;
    });

    const invokeRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT, timeoutMs: 3_000 }),
    });
    expect(invokeRes.status).toBe(200);
    const invokeBody = (await invokeRes.json()) as { ok: boolean; stale?: boolean; data: { latitude: number } };
    expect(invokeBody.ok).toBe(true);
    expect(invokeBody.stale).toBeUndefined();
    expect(invokeBody.data.latitude).toBe(31.24);
    expect(wakeMessages[0]?.type).toBe(MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING);

    // Cross-user result submission cannot settle another user's command.
    vi.spyOn(WsBridge, 'broadcastToUserMobileSockets').mockImplementationOnce((userId, payload) => {
      if (userId === 'u-alice') {
        const commandId = String(payload.commandId);
        // Simulate Bob trying to submit result for Alice's command — must return 404 (not found for Bob).
        void app.request(MOBILE_ASSISTANT_API_PATH.commandResult(commandId), {
          method: 'POST',
          headers: userBearer('u-bob'),
          body: JSON.stringify({ ok: true, data: { alarms: [] } }),
        }).then((res) => {
          expect(res.status).toBe(404);
        });
      }
      return 0;
    });
    const bobInvoke = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST, timeoutMs: 2_000 }),
    });
    expect(bobInvoke.status).toBe(200);
    const timeoutBody = (await bobInvoke.json()) as { ok: boolean; errorCode: string };
    expect(timeoutBody.ok).toBe(false);
    expect(timeoutBody.errorCode).toBe(MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT);

    // Timeout fallback returns stale cached location when allowCached is true.
    vi.spyOn(WsBridge, 'broadcastToUserMobileSockets').mockImplementationOnce(() => 0);
    const cachedRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT, timeoutMs: 2_000, allowCached: true }),
    });
    const cachedBody = (await cachedRes.json()) as { ok: boolean; stale: boolean; data: { latitude: number } };
    expect(cachedBody.ok).toBe(true);
    expect(cachedBody.stale).toBe(true);
    expect(cachedBody.data.latitude).toBe(31.24);

    // Verify pubsub message rejects mismatched userId cleanly and resolves matching userId.
    const pubSpy = vi.spyOn(bus, 'publish');
    await publishMobileAssistantCommandResult({
      commandId: 'macmd_test-pubsub',
      userId: 'u-bob',
      deviceId: 'dev-bob',
      ok: true,
      completedAt: Date.now(),
    });
    expect(pubSpy).toHaveBeenCalledWith(MOBILE_ASSISTANT_PUBSUB_CHANNEL, expect.any(String));

    // Also test cross-pod pubsub completion directly (pod B publishes without touching local waiter).
    const { registerMobileAssistantWaiter } = await import('../src/services/mobile-assistant-hub.js');
    const waiter = registerMobileAssistantWaiter({ commandId: 'macmd_crosspod', userId: 'u-alice', timeoutMs: 2_000 });
    await bus.publish(MOBILE_ASSISTANT_PUBSUB_CHANNEL, JSON.stringify({
      commandId: 'macmd_crosspod',
      userId: 'u-bob',
      deviceId: 'dev-bob',
      ok: true,
      data: { wrong: true },
      completedAt: Date.now(),
    }));
    await bus.publish(MOBILE_ASSISTANT_PUBSUB_CHANNEL, JSON.stringify({
      commandId: 'macmd_crosspod',
      userId: 'u-alice',
      deviceId: 'iphone-alice',
      ok: true,
      data: { alarms: ['07:00'] },
      completedAt: Date.now(),
    }));
    const settled = await waiter.promise;
    expect(settled?.ok).toBe(true);
    expect(settled?.data).toEqual({ alarms: ['07:00'] });
  });

  it('rejects expired and terminal commands on detail and result endpoints (post-restart lost timer)', async () => {
    const { db, commands } = createFakeDb();
    const app = makeApp(db);

    const now = Date.now();
    commands.set('macmd_expired_pending', {
      id: 'macmd_expired_pending',
      user_id: 'u-alice',
      device_id: 'iphone-alice',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
      payload_json: JSON.stringify({ hour: 7, minute: 0 }),
      status: MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
      result_json: null,
      error_code: null,
      error_message: null,
      created_at: now - 30_000,
      expires_at: now - 5_000,
      completed_at: null,
    });
    commands.set('macmd_done', {
      id: 'macmd_done',
      user_id: 'u-alice',
      device_id: 'iphone-alice',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
      payload_json: JSON.stringify({ hour: 8, minute: 0 }),
      status: MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED,
      result_json: JSON.stringify({ ok: true }),
      error_code: null,
      error_message: null,
      created_at: now - 10_000,
      expires_at: now + 30_000,
      completed_at: now - 2_000,
    });

    // Detail endpoint must not return payloads for expired or terminal commands.
    const expiredDetail = await app.request(MOBILE_ASSISTANT_API_PATH.commandById('macmd_expired_pending'), {
      headers: userBearer('u-alice'),
    });
    expect(expiredDetail.status).toBe(410);
    const expiredDetailBody = (await expiredDetail.json()) as Record<string, unknown>;
    expect(expiredDetailBody.errorCode).toBe(MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED);
    expect(expiredDetailBody.command).toBeUndefined();

    const doneDetail = await app.request(MOBILE_ASSISTANT_API_PATH.commandById('macmd_done'), {
      headers: userBearer('u-alice'),
    });
    expect(doneDetail.status).toBe(409);
    const doneDetailBody = (await doneDetail.json()) as Record<string, unknown>;
    expect(doneDetailBody.command).toBeUndefined();

    // Result endpoint must reject expired pending rows (simulating lost timer after pod restart)
    // and transition status to 'expired' instead of 'completed'.
    const lateResult = await app.request(MOBILE_ASSISTANT_API_PATH.commandResult('macmd_expired_pending'), {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({ ok: true, data: { alarmId: 'late-1' } }),
    });
    expect(lateResult.status).toBe(410);
    expect(commands.get('macmd_expired_pending')?.status).toBe(MOBILE_ASSISTANT_COMMAND_STATUS.EXPIRED);
  });

  it('forwards foreground WS wakes across pods without loopback when no push token exists', async () => {
    const { db } = createFakeDb();
    const { bus } = createFakePubSub();
    await startMobileAssistantCluster({ bus, podId: 'pod-a' });
    const app = makeApp(db);

    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-alice'),
      body: JSON.stringify({
        deviceId: 'iphone-pod-b',
        platform: 'ios',
        deviceName: 'Alice iPhone (Pod B)',
        capabilities: { alarm: true },
      }),
    });

    // Pod A has 0 local mobile sockets; subscribe a simulated Pod B consumer on the wake channel.
    vi.spyOn(WsBridge, 'broadcastToUserMobileSockets').mockReturnValue(0);
    const seenOnPodB: Array<Record<string, unknown>> = [];
    const unsubPodB = await bus.subscribe(MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL, (raw) => {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.originPodId === 'pod-b') return;
      seenOnPodB.push(msg);
      const commandId = String(msg.commandId);
      setTimeout(() => {
        void app.request(MOBILE_ASSISTANT_API_PATH.commandResult(commandId), {
          method: 'POST',
          headers: userBearer('u-alice'),
          body: JSON.stringify({ ok: true, data: { alarms: [{ id: 'a1' }] } }),
        });
      }, 10);
    });

    try {
      // Loopback check: a message originating from pod-a must NOT trigger pod-a broadcastToUserMobileSockets.
      const localBroadcastSpy = vi.spyOn(WsBridge, 'broadcastToUserMobileSockets');
      await bus.publish(MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL, JSON.stringify({
        originPodId: 'pod-a',
        userId: 'u-alice',
        commandId: 'macmd_loopback',
        deviceId: 'iphone-pod-b',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        expiresAt: Date.now() + 5_000,
      }));
      expect(localBroadcastSpy).not.toHaveBeenCalled();
      seenOnPodB.length = 0;

      const invokeRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
        method: 'POST',
        headers: userBearer('u-alice'),
        body: JSON.stringify({ command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST, timeoutMs: 3_000 }),
      });
      expect(invokeRes.status).toBe(200);
      const invokeBody = (await invokeRes.json()) as { ok: boolean; data: { alarms: Array<{ id: string }> } };
      expect(invokeBody.ok).toBe(true);
      expect(invokeBody.data.alarms).toEqual([{ id: 'a1' }]);
      expect(seenOnPodB).toHaveLength(1);
      expect(seenOnPodB[0]).toMatchObject({
        originPodId: 'pod-a',
        userId: 'u-alice',
        deviceId: 'iphone-pod-b',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      });
    } finally {
      await unsubPodB();
    }
  });

  it('dispatches silent APNs wake pushes directly and falls back to push relay cleanly', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const requests: Array<{ headers: Record<string, unknown>; body: string; host: string }> = [];

    http2ConnectMock.mockImplementation((authority: string | URL) => {
      const host = String(authority);
      const client = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        destroy: vi.fn(),
        request(headers: Record<string, unknown>) {
          let body = '';
          const req = Object.assign(new EventEmitter(), {
            setEncoding: vi.fn(),
            close: vi.fn(),
            end(chunk?: string) {
              body = chunk ?? '';
              requests.push({ headers, body, host });
              queueMicrotask(() => {
                req.emit('response', { ':status': 200 });
                req.emit('data', '');
                req.emit('end');
              });
            },
          });
          return req;
        },
      });
      return client as never;
    });

    const db = {
      query: vi.fn(async () => [{ token: VALID_APNS_TOKEN }]),
      execute: vi.fn(async () => ({ changes: 1 })),
    };
    const directEnv = {
      DB: db,
      APNS_KEY: pem,
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_BUNDLE_ID: 'app.imcodes',
      SERVER_URL: 'https://im.codes/',
    } as never;

    const expiresAt = Date.now() + 15_000;
    await dispatchMobileAssistantWakePush(
      {
        userId: 'u-alice',
        deviceId: 'iphone-alice',
        commandId: 'macmd_apns_1',
        command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        pushBundleId: 'app.imcodes',
        expiresAt,
      },
      directEnv,
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers[':path']).toBe(`/3/device/${VALID_APNS_TOKEN}`);
    expect(requests[0]?.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_BACKGROUND);
    expect(requests[0]?.headers['apns-priority']).toBe('5');
    expect(requests[0]?.headers['apns-topic']).toBe('app.imcodes');
    expect(JSON.parse(requests[0]!.body)).toEqual({
      aps: { 'content-available': 1 },
      type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
      commandId: 'macmd_apns_1',
      deviceId: 'iphone-alice',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      expiresAt,
      userId: 'u-alice',
      serverOrigin: 'https://im.codes',
    });

    // Relay fallback mode when APNs keys are absent.
    const relayCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      relayCalls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const relayEnv = {
      DB: db,
      PUSH_RELAY_URL: 'https://relay.example.invalid',
      SERVER_URL: 'https://selfhosted.example.invalid/',
    } as never;

    await dispatchMobileAssistantWakePush(
      {
        userId: 'u-alice',
        deviceId: 'iphone-alice',
        commandId: 'macmd_relay_1',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        pushToken: VALID_APNS_TOKEN,
        pushBundleId: 'app.imcodes',
        expiresAt,
      },
      relayEnv,
    );
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]?.body).toEqual({
      kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
      token: VALID_APNS_TOKEN,
      commandId: 'macmd_relay_1',
      deviceId: 'iphone-alice',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
      expiresAt,
      userId: 'u-alice',
      bundleId: 'app.imcodes',
      serverOrigin: 'https://selfhosted.example.invalid',
    });

    // Verify /relay route accepts the mobile_assistant_wake payload and delivers to APNs.
    requests.length = 0;
    const relayApp = new Hono<{ Bindings: Env }>();
    relayApp.use('*', async (c, next) => {
      c.env = directEnv;
      await next();
    });
    relayApp.route('/api/push', pushRoutes);
    const relayRes = await relayApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(relayCalls[0]!.body),
    });
    expect(relayRes.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_BACKGROUND);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
      commandId: 'macmd_relay_1',
      deviceId: 'iphone-alice',
      userId: 'u-alice',
      serverOrigin: 'https://selfhosted.example.invalid',
    });
  });

  it('includes deviceName alongside deviceId in all invoke response branches', async () => {
    const { db, commands } = createFakeDb();
    const { bus } = createFakePubSub();
    await startMobileAssistantCluster(bus);
    const app = makeApp(db);
    const token = await signJwt({ sub: 'u-alice', role: 'member' }, JWT_SECRET);

    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        platform: 'android',
        deviceName: '工作主力机',
        capabilities: { location: true, alarm: true },
      }),
    });

    // 1. Live completion branch.
    const livePromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(1));
    const liveCmdId = [...commands.keys()][0]!;
    await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(liveCmdId), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, data: { alarms: [] } }),
    });
    const liveRes = await (await livePromise).json() as Record<string, unknown>;
    expect(liveRes).toMatchObject({ ok: true, deviceId: 'android-work', deviceName: '工作主力机' });

    // 2. Timeout error branch (no cached location).
    const timeoutRes = await (await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        allowCached: false,
        timeoutMs: 2_000,
      }),
    })).json() as Record<string, unknown>;
    expect(timeoutRes).toMatchObject({
      ok: false,
      deviceId: 'android-work',
      deviceName: '工作主力机',
      errorCode: MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT,
    });

    // 3. Cached location fallback branch.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        location: { latitude: 31.23, longitude: 121.47, timestampMs: Date.now() },
      }),
    });
    const cachedRes = await (await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        allowCached: true,
        timeoutMs: 2_000,
      }),
    })).json() as Record<string, unknown>;
    expect(cachedRes).toMatchObject({
      ok: true,
      stale: true,
      deviceId: 'android-work',
      deviceName: '工作主力机',
    });

    // 4. Settled-after-timeout branch (DB already settled before timeout expired UPDATE runs).
    const settledPromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'android-work',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(4));
    const settledCmdId = [...commands.keys()][3]!;
    const settledRec = commands.get(settledCmdId)!;
    settledRec.status = MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED;
    settledRec.result_json = JSON.stringify({ alarms: [{ id: 'a1' }] });
    settledRec.completed_at = Date.now();
    const settledRes = await (await settledPromise).json() as Record<string, unknown>;
    expect(settledRes).toMatchObject({
      ok: true,
      deviceId: 'android-work',
      deviceName: '工作主力机',
      data: { alarms: [{ id: 'a1' }] },
    });
  }, 15_000);

  it('classifies iOS < 26 alarm unavailability as alarmkit_unavailable while preserving capability_disabled and mixed-device routing', async () => {
    const { db, commands, devices, userPrefs } = createFakeDb();
    const { bus } = createFakePubSub();
    await startMobileAssistantCluster(bus);
    const app = makeApp(db);

    // Account-level browser timezone (UTC) MUST NEVER override or stand in for a phone's timezone.
    userPrefs.set(`u-ios18\0${CLIENT_TIMEZONE_PREF_KEY}`, JSON.stringify('UTC'));
    userPrefs.set(`u-ios26\0${CLIENT_TIMEZONE_PREF_KEY}`, JSON.stringify('UTC'));

    // 1. Single iOS 18.5 device with alarm disabled -> 422 alarmkit_unavailable with device metadata, device timeZone, and iOS 26+ note.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-ios18'),
      body: JSON.stringify({
        deviceId: 'iphone-14pm',
        platform: 'ios',
        deviceName: 'iPhone 14 Pro Max',
        osVersion: '18.5',
        timeZone: 'Asia/Shanghai',
        capabilities: { location: true, alarm: false, reminders: true, calendar: true },
      }),
    });
    const ios18Res = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-ios18'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120, label: 'Test' },
      }),
    });
    expect(ios18Res.status).toBe(422);
    const ios18Body = (await ios18Res.json()) as Record<string, unknown>;
    expect(ios18Body).toMatchObject({
      ok: false,
      deviceId: 'iphone-14pm',
      deviceName: 'iPhone 14 Pro Max',
      timeZone: 'Asia/Shanghai',
      errorCode: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
    });
    expect(String(ios18Body.error)).toContain('iOS 26+');
    expect(String(ios18Body.error)).toContain('18.5');

    // Re-registering without timeZone keeps the previously stored device timezone intact.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-ios18'),
      body: JSON.stringify({
        deviceId: 'iphone-14pm',
        platform: 'ios',
        deviceName: 'iPhone 14 Pro Max',
        osVersion: '18.5',
        capabilities: { location: true, alarm: false, reminders: true, calendar: true },
      }),
    });
    const ios18ResAfter = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-ios18'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120, label: 'Test' },
      }),
    });
    expect(((await ios18ResAfter.json()) as Record<string, unknown>).timeZone).toBe('Asia/Shanghai');

    // 2. iOS 26.0 device with alarm disabled and no device timezone -> 403 capability_disabled and NO browser UTC fallback.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-ios26'),
      body: JSON.stringify({
        deviceId: 'iphone-26',
        platform: 'ios',
        deviceName: 'iPhone 26',
        osVersion: '26.0',
        capabilities: { alarm: false },
      }),
    });
    const ios26Res = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-ios26'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120 },
      }),
    });
    expect(ios26Res.status).toBe(403);
    const ios26Body = (await ios26Res.json()) as Record<string, unknown>;
    expect(ios26Body).toMatchObject({
      ok: false,
      deviceId: 'iphone-26',
      errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
    });
    expect(ios26Body.timeZone).toBeUndefined();

    // 3. Android device with alarm disabled -> still 403 capability_disabled.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-android'),
      body: JSON.stringify({
        deviceId: 'pixel-9',
        platform: 'android',
        deviceName: 'Pixel 9',
        osVersion: '15',
        capabilities: { alarm: false },
      }),
    });
    const androidRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-android'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120 },
      }),
    });
    expect(androidRes.status).toBe(403);
    expect(await androidRes.json()).toMatchObject({
      ok: false,
      deviceId: 'pixel-9',
      errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
    });

    // 4. Mixed account: iOS 18.5 (alarm: false) + Android (alarm: true).
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-mixed'),
      body: JSON.stringify({
        deviceId: 'ios18-mix',
        platform: 'ios',
        deviceName: 'iOS 18 Mix',
        osVersion: '18.5',
        capabilities: { alarm: false, reminders: true },
      }),
    });
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-mixed'),
      body: JSON.stringify({
        deviceId: 'android-mix',
        platform: 'android',
        deviceName: 'Android Mix',
        osVersion: '15',
        capabilities: { alarm: true },
      }),
    });

    // Explicit iOS 18.5 target returns alarmkit_unavailable pinned to ios18-mix.
    const explicitIosRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-mixed'),
      body: JSON.stringify({
        deviceId: 'ios18-mix',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120 },
      }),
    });
    expect(explicitIosRes.status).toBe(422);
    expect(await explicitIosRes.json()).toMatchObject({
      ok: false,
      deviceId: 'ios18-mix',
      errorCode: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
    });

    // Without explicit deviceId, alarm.create routes to Android Mix cleanly.
    const autoRoutePromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-mixed'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { durationSeconds: 120 },
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(1));
    const routedCmd = [...commands.values()][0]!;
    expect(routedCmd.device_id).toBe('android-mix');
    await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(routedCmd.id), {
      method: 'POST',
      headers: userBearer('u-mixed'),
      body: JSON.stringify({ ok: true, data: { alarmId: 'a-ok' } }),
    });
    const autoRouteBody = await (await autoRoutePromise).json() as Record<string, unknown>;
    expect(autoRouteBody).toMatchObject({
      ok: true,
      deviceId: 'android-mix',
      data: { alarmId: 'a-ok' },
    });

    // 5. Device-returned eligible errors (live waiter and racing settled DB row) include that device's timezone.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: {
        ...userBearer('u-dev-deny'),
        [DEVICE_TIMEZONE_HEADER]: 'Asia/Shanghai',
      },
      body: JSON.stringify({
        deviceId: 'phone-cn',
        platform: 'ios',
        deviceName: 'Phone CN',
        osVersion: '26.1',
        capabilities: { alarm: true, reminders: true },
      }),
    });
    const deniedPromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-dev-deny'),
      body: JSON.stringify({
        deviceId: 'phone-cn',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(2));
    const deniedCmdId = [...commands.keys()][1]!;
    await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(deniedCmdId), {
      method: 'POST',
      headers: userBearer('u-dev-deny'),
      body: JSON.stringify({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED, errorMessage: 'denied' }),
    });
    expect(await (await deniedPromise).json()).toMatchObject({
      ok: false,
      deviceId: 'phone-cn',
      timeZone: 'Asia/Shanghai',
      errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED,
    });

    // Racing settled failure after timeout also carries device timeZone.
    const racingPromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-dev-deny'),
      body: JSON.stringify({
        deviceId: 'phone-cn',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(3));
    const racingCmd = commands.get([...commands.keys()][2]!)!;
    racingCmd.status = MOBILE_ASSISTANT_COMMAND_STATUS.FAILED;
    racingCmd.error_code = MOBILE_ASSISTANT_ERROR.UNSUPPORTED_PLATFORM;
    racingCmd.error_message = 'unsupported';
    racingCmd.completed_at = Date.now();
    expect(await (await racingPromise).json()).toMatchObject({
      ok: false,
      deviceId: 'phone-cn',
      timeZone: 'Asia/Shanghai',
      errorCode: MOBILE_ASSISTANT_ERROR.UNSUPPORTED_PLATFORM,
    });

    // 6. Real mobile registration shape (no body.timeZone, only x-client-timezone header sent by api.ts)
    //    and command result header persistence awaited BEFORE waiter wakeup.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: {
        ...userBearer('u-real-shape'),
        [CLIENT_TIMEZONE_HEADER]: 'Asia/Shanghai',
      },
      body: JSON.stringify({
        deviceId: 'iphone-real-18',
        platform: 'ios',
        deviceName: 'Real iPhone 18.5',
        osVersion: '18.5',
        capabilities: { location: true, alarm: false, reminders: true, calendar: true },
      }),
    });
    const realShapeRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-real-shape'),
      body: JSON.stringify({
        deviceId: 'iphone-real-18',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
      }),
    });
    expect(realShapeRes.status).toBe(422);
    expect(await realShapeRes.json()).toMatchObject({
      ok: false,
      deviceId: 'iphone-real-18',
      timeZone: 'Asia/Shanghai',
      errorCode: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
    });

    // Command result reporting x-client-timezone updates device TZ BEFORE resolving the waiter.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: userBearer('u-result-tz'),
      body: JSON.stringify({
        deviceId: 'phone-result-tz',
        platform: 'ios',
        deviceName: 'Result TZ Phone',
        osVersion: '26.1',
        capabilities: { alarm: true, reminders: true },
      }),
    });
    const resultTzPromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-result-tz'),
      body: JSON.stringify({
        deviceId: 'phone-result-tz',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(4));
    const resultTzCmdId = [...commands.keys()][3]!;
    await app.request(MOBILE_ASSISTANT_API_PATH.commandResult(resultTzCmdId), {
      method: 'POST',
      headers: {
        ...userBearer('u-result-tz'),
        [CLIENT_TIMEZONE_HEADER]: 'Asia/Tokyo',
      },
      body: JSON.stringify({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED, errorMessage: 'denied' }),
    });
    expect(await (await resultTzPromise).json()).toMatchObject({
      ok: false,
      deviceId: 'phone-result-tz',
      timeZone: 'Asia/Tokyo',
      errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED,
    });

    // 7. Two old iOS devices both lacking alarm capability (deviceId omitted): selects reminder-first fallback target with its own TZ.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: {
        ...userBearer('u-two-old-ios'),
        [CLIENT_TIMEZONE_HEADER]: 'Asia/Shanghai',
      },
      body: JSON.stringify({
        deviceId: 'ios18-reminders',
        platform: 'ios',
        deviceName: 'iOS 18 Reminders',
        osVersion: '18.5',
        capabilities: { alarm: false, reminders: true, calendar: false },
      }),
    });
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: {
        ...userBearer('u-two-old-ios'),
        [CLIENT_TIMEZONE_HEADER]: 'America/New_York',
      },
      body: JSON.stringify({
        deviceId: 'ios18-calendar-only',
        platform: 'ios',
        deviceName: 'iOS 18 Calendar Only',
        osVersion: '17.6',
        capabilities: { alarm: false, reminders: false, calendar: true },
      }),
    });
    // Make calendar-only device newer so test proves reminder-first priority (not just most recent).
    const calOnlyRow = devices.get('u-two-old-ios\0ios18-calendar-only');
    if (calOnlyRow) calOnlyRow.last_seen_at = Date.now() + 10_000;
    const twoOldRes = await app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-two-old-ios'),
      body: JSON.stringify({
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
      }),
    });
    expect(twoOldRes.status).toBe(422);
    expect(await twoOldRes.json()).toMatchObject({
      ok: false,
      deviceId: 'ios18-reminders',
      deviceName: 'iOS 18 Reminders',
      timeZone: 'Asia/Shanghai',
      fallbackTargets: {
        reminder: {
          deviceId: 'ios18-reminders',
          deviceName: 'iOS 18 Reminders',
          timeZone: 'Asia/Shanghai',
        },
        calendar_event: {
          deviceId: 'ios18-calendar-only',
          deviceName: 'iOS 18 Calendar Only',
          timeZone: 'America/New_York',
        },
      },
      errorCode: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
    });

    // 8. Expiry-race atomicity: uncommitted FAILED inside tx is NOT visible alongside stale TZ;
    //    once tx commits, FAILED + new device TZ (Asia/Tokyo) become visible together.
    await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: {
        ...userBearer('u-race-atomic'),
        [CLIENT_TIMEZONE_HEADER]: 'Asia/Shanghai',
      },
      body: JSON.stringify({
        deviceId: 'phone-race',
        platform: 'ios',
        deviceName: 'Phone Race',
        osVersion: '26.1',
        capabilities: { alarm: true, reminders: true },
      }),
    });
    const origTx = db.transaction.bind(db);
    let releaseTx!: () => void;
    let enteredTx!: () => void;
    const enteredPromise = new Promise<void>((res) => { enteredTx = res; });
    const holdPromise = new Promise<void>((res) => { releaseTx = res; });
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => origTx(async (tx) => {
      const wrappedTx = {
        ...tx,
        execute: async (sql: string, params?: unknown[]) => {
          enteredTx();
          await holdPromise;
          return tx.execute(sql, params);
        },
      } as unknown as Database;
      return fn(wrappedTx);
    }));

    const raceInvokePromise = app.request(MOBILE_ASSISTANT_API_PATH.INVOKE, {
      method: 'POST',
      headers: userBearer('u-race-atomic'),
      body: JSON.stringify({
        deviceId: 'phone-race',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
        payload: { hour: 7, minute: 0 },
        timeoutMs: 2_000,
      }),
    });
    await vi.waitFor(() => expect(commands.size).toBe(5));
    const raceCmdId = [...commands.keys()][4]!;
    const resultPromise = app.request(MOBILE_ASSISTANT_API_PATH.commandResult(raceCmdId), {
      method: 'POST',
      headers: {
        ...userBearer('u-race-atomic'),
        [CLIENT_TIMEZONE_HEADER]: 'Asia/Tokyo',
      },
      body: JSON.stringify({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED, errorMessage: 'denied' }),
    });
    await enteredPromise;
    // While tx is held open, outer DB still sees PENDING + Asia/Shanghai (never FAILED + stale TZ).
    expect(commands.get(raceCmdId)?.status).toBe(MOBILE_ASSISTANT_COMMAND_STATUS.PENDING);
    expect(userPrefs.get(`u-race-atomic\0${mobileAssistantDeviceTimezonePrefKey('phone-race')}`)).toBe(JSON.stringify('Asia/Shanghai'));
    releaseTx();
    await resultPromise;
    expect(await (await raceInvokePromise).json()).toMatchObject({
      ok: false,
      deviceId: 'phone-race',
      timeZone: 'Asia/Tokyo',
      errorCode: MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED,
    });
  }, 15_000);
});
