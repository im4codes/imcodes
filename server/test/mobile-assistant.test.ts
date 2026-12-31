import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_API_PREFIX,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_PUBSUB_CHANNEL,
  MOBILE_ASSISTANT_WS_MSG,
} from '../../shared/mobile-assistant.js';
import { SHARED_MACHINE_AUTHORITY_HEADER, SHARED_MACHINE_AUTHORITY_TYPE } from '../../shared/shared-machine-authority.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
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
  const deviceKey = (userId: string, deviceId: string) => `${userId}\0${deviceId}`;

  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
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
    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = $3')) {
      const [userId, deviceId, locJson, locAt, now] = params as [string, string, string, number, number];
      const rec = devices.get(deviceKey(userId, deviceId));
      if (!rec) return null;
      rec.cached_location_json = locJson;
      rec.cached_location_at = locAt;
      rec.last_seen_at = now;
      rec.updated_at = now;
      return { device_id: deviceId } as unknown as T;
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
      const [id, userId, nextStatus, resultJson, errorCode, errorMessage, completedAt, expectedStatus] = params as [
        string, string, string, string | null, string | null, string | null, number, string,
      ];
      const rec = commands.get(id);
      if (!rec || rec.user_id !== userId || rec.status !== expectedStatus) return null;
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
          existing.cached_location_json = cachedLocationJson;
          existing.cached_location_at = cachedLocationAt;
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
    if (s.startsWith('UPDATE mobile_assistant_devices SET cached_location_json = $3')) {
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

  return {
    devices,
    commands,
    db: { query, queryOne, execute } as unknown as Database,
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
    vi.restoreAllMocks();
    resetMobileAssistantHubForTests();
    await stopMobileAssistantCluster();
  });

  it('ships an idempotent 181_mobile_assistant.sql migration with concurrent index guard', () => {
    const sql = readFileSync(resolve('src/db/migrations/181_mobile_assistant.sql'), 'utf8');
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
});
