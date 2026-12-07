import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  APNS_MAX_PAYLOAD_BYTES,
  APNS_PUSH_TYPE_LIVE_ACTIVITY,
  LIVE_ACTIVITY_APNS_TOPIC_SUFFIX,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_RELAY_KIND_LIVE_ACTIVITY,
  isValidLiveActivityToken,
  normalizeAndValidateLiveActivityBundleId,
} from '../../shared/push-notifications.js';
import type { Database } from '../src/db/client.js';

const {
  http2ConnectMock,
  mockDb,
  listGlobalTaskSnapshotForUserMock,
  resolveGlobalTaskAccessDetailsForUserMock,
} = vi.hoisted(() => ({
  http2ConnectMock: vi.fn(),
  mockDb: {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    exec: vi.fn(),
    transaction: vi.fn(),
  },
  listGlobalTaskSnapshotForUserMock: vi.fn(),
  resolveGlobalTaskAccessDetailsForUserMock: vi.fn(),
}));

vi.mock('node:http2', () => ({
  connect: (...args: unknown[]) => http2ConnectMock(...args),
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    const authHeader = c.req.header('Authorization');
    if (authHeader === 'Bearer valid-user-token') {
      c.set('userId', 'user-123');
      c.set('role', 'user');
      return next();
    }
    if (authHeader === 'Bearer daemon-token') {
      c.set('userId', 'user-123');
      c.set('serverId', 'srv-daemon');
      return next();
    }
    return c.json({ error: 'unauthorized' }, 401);
  },
}));

vi.mock('../src/db/global-task-summaries.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db/global-task-summaries.js')>('../src/db/global-task-summaries.js');
  return {
    ...actual,
    listGlobalTaskSnapshotForUser: (...args: unknown[]) => listGlobalTaskSnapshotForUserMock(...args),
    resolveGlobalTaskAccessDetailsForUser: (...args: unknown[]) => resolveGlobalTaskAccessDetailsForUserMock(...args),
  };
});

import {
  buildLiveActivityApnsPayload,
  dispatchPush,
  pushRoutes,
  sendApnsLiveActivity,
} from '../src/routes/push.js';
import { dispatchLiveActivityForUser,
  registerLiveActivityBridgeProvider,
  resetLiveActivityPushForTesting,
  scheduleLiveActivityStateUpdate,
  setLiveActivityDebounceMsForTesting,
} from '../src/services/live-activity-push.js';
import { sha256Hex } from '../src/security/crypto.js';
import { generateKeyPairSync } from 'node:crypto';
import { WsBridge } from '../src/ws/bridge.js';

const VALID_TOKEN_64 = 'a1b2c3d4'.repeat(8);
const VALID_TOKEN_160 = '0f1e2d3c4b5a6978'.repeat(10);

function generateTestApnsKey(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function makeFakeHttp2Client(responses: Array<{ status: number; body?: string }>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let idx = 0;

  http2ConnectMock.mockImplementation((url: string) => {
    const client = new EventEmitter() as EventEmitter & {
      close: () => void;
      request: (headers: Record<string, string>) => EventEmitter & {
        setEncoding: () => void;
        end: (data?: string) => void;
      };
    };
    client.close = vi.fn();
    client.request = (headers: Record<string, string>) => {
      const req = new EventEmitter() as EventEmitter & {
        setEncoding: () => void;
        end: (data?: string) => void;
      };
      req.setEncoding = vi.fn();
      req.end = (raw?: string) => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        calls.push({ url, headers, body: parsed });
        const resp = responses[idx++] ?? { status: 200, body: '' };
        queueMicrotask(() => {
          req.emit('response', { ':status': resp.status });
          if (resp.body) req.emit('data', resp.body);
          req.emit('end');
        });
      };
      return req;
    };
    return client;
  });

  return calls;
}

describe('Live Activity remote push & registration', () => {
  const testApp = new Hono();
  let currentEnv: Record<string, unknown> = {};
  testApp.use('/*', async (c, next) => {
    (c as any).set('clientIp', '198.51.100.42');
    (c as any).env = {
      DB: mockDb,
      ...currentEnv,
    };
    return next();
  });
  testApp.route('/api/push', pushRoutes);

  beforeEach(() => {
    vi.clearAllMocks();
    resetLiveActivityPushForTesting();
    registerLiveActivityBridgeProvider(null);
    currentEnv = {};
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: {
        h24: { completedCount: 0, avgDurationMs: null },
        h48: { completedCount: 0, avgDurationMs: null },
        w1: { completedCount: 0, avgDurationMs: null },
        m1: { completedCount: 0, avgDurationMs: null },
      },
      ts: Date.now(),
    });
  });

  afterEach(() => {
    resetLiveActivityPushForTesting();
    WsBridge.disposeAll();
    vi.unstubAllGlobals();
  });

  it('includes valid 141_live_activity_tokens.sql migration and user deletion cleanup', () => {
    const migrationPath = path.resolve(__dirname, '../src/db/migrations/141_live_activity_tokens.sql');
    const sql = fs.readFileSync(migrationPath, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS live_activity_tokens');
    expect(sql).toContain('REFERENCES users(id) ON DELETE CASCADE');
    expect(sql).toContain("CHECK (token_kind IN ('update', 'push_to_start'))");
    expect(sql).toContain('UNIQUE (user_id, token)');
    expect(sql).toContain('idx_live_activity_tokens_user');

    const queriesPath = path.resolve(__dirname, '../src/db/queries.ts');
    const queriesSql = fs.readFileSync(queriesPath, 'utf8');
    expect(queriesSql).toContain('DELETE FROM live_activity_tokens WHERE user_id = $1');
  });

  it('validates ActivityKit tokens and allowed bundleIds strictly', () => {
    expect(isValidLiveActivityToken(VALID_TOKEN_64)).toBe(true);
    expect(isValidLiveActivityToken(VALID_TOKEN_160)).toBe(true);
    expect(isValidLiveActivityToken('a'.repeat(512))).toBe(true);
    expect(isValidLiveActivityToken('a'.repeat(63))).toBe(false);
    expect(isValidLiveActivityToken('a'.repeat(513))).toBe(false);
    expect(isValidLiveActivityToken('z'.repeat(64))).toBe(false);

    expect(normalizeAndValidateLiveActivityBundleId(undefined, undefined)).toBe('com.im.codes');
    expect(normalizeAndValidateLiveActivityBundleId(undefined, 'app.imcodes')).toBe('app.imcodes');
    expect(normalizeAndValidateLiveActivityBundleId('com.im.codes', 'app.imcodes')).toBe('com.im.codes');
    expect(normalizeAndValidateLiveActivityBundleId('com.custom.app', 'com.custom.app')).toBe('com.custom.app');
    expect(normalizeAndValidateLiveActivityBundleId('com.evil.spoof', 'app.imcodes')).toBeNull();
  });

  it('registers and unregisters Live Activity tokens with auth, daemon refusal, and validation', async () => {
    // 1. Unauthenticated / daemon token rejected
    expect((await testApp.request('/api/push/live-activity/register', { method: 'POST', body: '{}' })).status).toBe(401);
    const daemonRes = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer daemon-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update' }),
    });
    expect(daemonRes.status).toBe(401);

    // 2. Rejects invalid token, invalid kind, and disallowed bundleId
    const badTok = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'too-short', tokenKind: 'update' }),
    });
    expect(badTok.status).toBe(400);

    const badKind = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'bogus' }),
    });
    expect(badKind.status).toBe(400);

    const badBundle = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'push_to_start', bundleId: 'com.attacker.app' }),
    });
    expect(badBundle.status).toBe(400);

    // 3. Valid registration upserts normalized token & defaults bundleId
    mockDb.execute.mockResolvedValueOnce({ rowCount: 1 });
    const okReg = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_160.toUpperCase(), tokenKind: 'push_to_start', locale: 'zh-CN' }),
    });
    expect(okReg.status).toBe(200);
    expect(await okReg.json()).toEqual({ ok: true });
    expect(mockDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO live_activity_tokens'),
      ['user-123', VALID_TOKEN_160, 'push_to_start', 'com.im.codes', 'zh-CN', expect.any(Number)],
    );

    // 4. Unregister filters cleanly by userId + optional token / tokenKind
    mockDb.execute.mockResolvedValueOnce({ rowCount: 1 });
    const okUnreg = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update' }),
    });
    expect(okUnreg.status).toBe(200);
    expect(mockDb.execute).toHaveBeenCalledWith(
      'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3',
      ['user-123', VALID_TOKEN_64, 'update'],
    );
  });

  it('caps ActivityKit APNs payloads at <= 4096 UTF-8 bytes even with CJK prompts and 4 rich items', () => {
    const longCjk = '中文长文本详情与上下文说明需要安全裁剪不能超出字节上限'.repeat(30);
    const payload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'start',
        'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
        attributes: { startedAt: 1_700_000_000_000 },
        'stale-date': 1_700_003_600,
        alert: {
          title: `Mac Studio · ${'任务标题'.repeat(30)}`,
          body: `请确认：${longCjk}`,
          sound: 'default',
        },
        'content-state': {
          runningCount: 4,
          totalCount: 10,
          waitingCount: 2,
          activeLabel: '极长标题'.repeat(40),
          urgentPrompt: `紧急提示：${longCjk}`,
          locale: 'zh-CN',
          updatedAt: 1_700_000_000_000,
          activeItems: [0, 1, 2, 3].map((idx) => ({
            key: `task:srv-${idx}:tsk_${'x'.repeat(80)}`,
            label: `超长任务名称_${idx}_${'名'.repeat(30)}`,
            badge: 'cc',
            colorHex: '#7c3aed',
            state: idx === 0 ? 'waiting' : 'running',
            stage: idx === 0 ? 'blocked' : 'working',
            round: idx + 1,
            startedAt: 1_700_000_000_000,
            detail: longCjk,
            isAbnormal: idx === 0,
            taskId: `tsk_${idx}_${'z'.repeat(100)}`,
            serverId: `srv_${idx}_${'s'.repeat(100)}`,
            sessionName: `deck_proj_${idx}_${'n'.repeat(100)}`,
          })),
        },
      },
    });

    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    expect(bytes).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(payload.aps.event).toBe('start');
    expect(payload.aps['attributes-type']).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
  });

  it('sends liveactivity APNs headers, chooses priority 10 vs 5, falls back to sandbox on BadDeviceToken, and handles relay', async () => {
    const apnsKey = generateTestApnsKey();
    const env = {
      DB: mockDb,
      APNS_KEY: apnsKey,
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    } as any;

    const calls = makeFakeHttp2Client([
      { status: 400, body: '{"reason":"BadDeviceToken"}' },
      { status: 200, body: '' },
      { status: 200, body: '' },
    ]);

    // 1. Silent update -> priority 5, sandbox fallback after BadDeviceToken
    await sendApnsLiveActivity(
      VALID_TOKEN_160,
      'com.im.codes',
      {
        aps: {
          timestamp: 1_700_000_000,
          event: 'update',
          'content-state': { runningCount: 2, waitingCount: 0, totalCount: 3, updatedAt: 1_700_000_000_000 },
        },
      },
      env,
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://api.push.apple.com');
    expect(calls[1]!.url).toBe('https://api.sandbox.push.apple.com');
    expect(calls[1]!.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_LIVE_ACTIVITY);
    expect(calls[1]!.headers['apns-topic']).toBe(`com.im.codes${LIVE_ACTIVITY_APNS_TOPIC_SUFFIX}`);
    expect(calls[1]!.headers['apns-priority']).toBe('5');

    // 2. Relay with alert -> priority 10
    currentEnv = env;
    const relayRes = await testApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: PUSH_RELAY_KIND_LIVE_ACTIVITY,
        token: VALID_TOKEN_64,
        bundleId: 'com.im.codes',
        liveActivityPayload: {
          aps: {
            timestamp: 1_700_000_010,
            event: 'update',
            alert: { title: 'Mac · Brain', body: 'Need decision', sound: 'default' },
            'content-state': { runningCount: 0, waitingCount: 1, totalCount: 1, urgentPrompt: 'Need decision', updatedAt: 1_700_000_010_000 },
          },
        },
      }),
    });
    expect(relayRes.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers['apns-priority']).toBe('10');
    expect(calls[2]!.headers['apns-topic']).toBe('com.im.codes.push-type.liveactivity');
  });

  it('incurs zero extra DB queries or APNs traffic for users without Live Activity tokens', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mockDb.query.mockResolvedValueOnce([]);
    const res = await dispatchLiveActivityForUser(mockDb as unknown as Database, { DB: mockDb } as any, {
      userId: 'non-pro-user',
    });
    expect(res).toEqual({ dispatched: 0, skipped: 'no_tokens' });
    expect(listGlobalTaskSnapshotForUserMock).not.toHaveBeenCalled();
    expect(resolveGlobalTaskAccessDetailsForUserMock).not.toHaveBeenCalled();
    expect(http2ConnectMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('dispatches push_to_start, update, end with dismissal-date, cleans up 410 tokens, and respects muted servers & mobile presence', async () => {
    const apnsKey = generateTestApnsKey();
    const env = {
      DB: mockDb,
      APNS_KEY: apnsKey,
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    } as any;
    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 410, body: '{"reason":"Unregistered"}' },
    ]);

    // Case A: push_to_start token when user has running task -> sends event: 'start'
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [
        {
          serverId: 'srv-1',
          taskId: 'tsk_live_1',
          title: 'Build server relay',
          status: 'working',
          round: 1,
          startedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          isTerminal: false,
          executorModel: 'claude-sonnet-4',
        },
      ],
      brains: [
        { serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_app_brain', projectName: 'App', label: 'Main', state: 'running', agentType: 'claude-code-sdk' },
      ],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_020_000,
    });
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'zh-CN',
      },
    ]);
    const startRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-pro',
      nowMs: 1_700_000_050_000,
    });
    expect(startRes).toEqual({ dispatched: 1 });
    expect((calls[0]!.body.aps as Record<string, unknown>).event).toBe('start');
    expect((calls[0]!.body.aps as Record<string, unknown>)['attributes-type']).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
    expect((calls[0]!.body.aps as Record<string, unknown>)['content-state']).toMatchObject({
      runningCount: 1,
      waitingCount: 0,
      locale: 'zh-CN',
    });

    // Case B: muted server is ignored unless remote_desktop alert bypasses mute
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-other'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    const mutedRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-pro',
      pushEvent: { userId: 'user-pro', serverId: 'srv-1', type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE, title: 'Done', body: 'ok', attachAlert: true },
    });
    expect(mutedRes).toEqual({ dispatched: 0, skipped: 'muted_server' });

    // Case C: update token wins over push_to_start, idle completion sends event: 'end' + dismissal-date + alert, and 410 deletes stale token
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [],
      brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_app_brain', projectName: 'App', label: 'Main', state: 'idle', agentType: 'claude-code-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_060_000,
    });
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'zh-CN',
      },
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'zh-CN',
      },
    ]);
    mockDb.execute.mockResolvedValueOnce({ rowCount: 1 });
    const endRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-pro',
      nowMs: 1_700_000_060_000,
      pushEvent: {
        userId: 'user-pro',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Mac Studio · App',
        body: 'All tests passed',
        attachAlert: true,
      },
    });
    expect(endRes).toEqual({ dispatched: 1 });
    expect((calls[1]!.body.aps as Record<string, unknown>).event).toBe('end');
    expect((calls[1]!.body.aps as Record<string, unknown>)['dismissal-date']).toBe(
      1_700_000_060 + LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
    );
    expect((calls[1]!.body.aps as Record<string, unknown>).alert).toEqual({
      title: 'Mac Studio · App',
      body: 'All tests passed',
      sound: 'default',
    });

    // 410 Unregistered deletes stale token row
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [],
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_070_000,
    });
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    mockDb.execute.mockResolvedValueOnce({ rowCount: 1 });
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-pro',
      pushEvent: {
        userId: 'user-pro',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        title: 'Security alert',
        body: 'Unlocked',
        attachAlert: true,
      },
    });
    expect(mockDb.execute).toHaveBeenCalledWith(
      'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2',
      ['user-pro', VALID_TOKEN_64],
    );
  });

  it('coalesces rapid bridge state transitions and integrates with dispatchPush on waiting_input even when push_tokens is empty', async () => {
    setLiveActivityDebounceMsForTesting(20);
    const sendMock = vi.fn(async () => {});
    const relayMock = vi.fn(async () => {});
    const env = {
      DB: mockDb,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
    } as any;

    mockDb.query.mockResolvedValue([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_cd_brain', label: 'Brain', agentType: 'codex-sdk', state: 'running' }],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    // Rapid burst of 3 calls -> coalesced into 1 transport send
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-burst', {
      transport: { sendApnsLiveActivity: sendMock, relayLiveActivityPush: relayMock },
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-burst', {
      transport: { sendApnsLiveActivity: sendMock, relayLiveActivityPush: relayMock },
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-burst', {
      transport: { sendApnsLiveActivity: sendMock, relayLiveActivityPush: relayMock },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(sendMock).toHaveBeenCalledTimes(1);

    // dispatchPush with has_live_activity_tokens=true and 0 push_tokens rows uses relay when !hasApns
    const relayCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      relayCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    mockDb.query.mockReset();
    mockDb.query
      .mockResolvedValueOnce([
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: [PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
          has_live_activity_tokens: true,
          token: null,
          platform: null,
          notification_types: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        },
      ]);

    await dispatchPush(
      {
        userId: 'user-pro-only',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Deploy to prod?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: { serverId: 'srv-1', session: 'deck_cd_brain', type: 'ask.question' },
      },
      { DB: mockDb } as any,
    );
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]!.url).toBe('https://app.im.codes/api/push/relay');
    expect(relayCalls[0]!.body).toMatchObject({
      kind: PUSH_RELAY_KIND_LIVE_ACTIVITY,
      token: VALID_TOKEN_64,
      bundleId: 'com.im.codes',
    });
    globalThis.fetch = origFetch;
  });

  it('excludes incognito sessions from WsBridge Live Activity snapshots and ignores mobile WS presence', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-test';
    const bridgeDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-la',
            user_id: 'user-bridge',
            name: 'Mac Studio',
            token_hash: sha256Hex(serverToken),
            owner_status: 'active',
            node_role: 'full',
            revoked_at: null,
          };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };
    const bridge = WsBridge.get('srv-bridge-la');
    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, { DB: bridgeDb } as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-la', token: serverToken }));
    await new Promise((r) => setTimeout(r, 30));

    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_pub_brain', project: 'Public Proj', state: 'running', agentType: 'claude-code-sdk' },
        { name: 'deck_sec_brain', project: 'Secret Proj', state: 'running', agentType: 'codex-sdk', incognito: true },
      ],
    }));
    await new Promise((r) => setTimeout(r, 40));

    const snap = bridge.getLiveActivitySessionsSnapshot();
    expect(snap.serverId).toBe('srv-bridge-la');
    expect(snap.mainSessions).toEqual([
      {
        name: 'deck_pub_brain',
        label: null,
        project: 'Public Proj',
        agentType: 'claude-code-sdk',
        state: 'running',
      },
    ]);
    expect(WsBridge.hasActiveMobileSocketForUser('user-bridge')).toBe(false);
  });
});
