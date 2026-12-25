import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  APNS_CATEGORY_ASK_QUESTION,
  APNS_CATEGORY_ASK_QUESTION_REPLY,
  APNS_MAX_PAYLOAD_BYTES,
  APNS_PUSH_TYPE_LIVE_ACTIVITY,
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
  LIVE_ACTIVITY_APNS_TOPIC_SUFFIX,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
  PUSH_PLATFORM_IOS,
  PUSH_RELAY_KIND_LIVE_ACTIVITY,
  TIMELINE_SUPPRESS_PUSH_FIELD,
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
  buildApnsPayload,
  buildLiveActivityApnsPayload,
  dispatchPush,
  PushError,
  pushRoutes,
  sendApnsLiveActivity,
  sendApnsWithSandboxFallback,
  setApnsHttp2TimeoutMsForTesting,
  signPushReplyBinding,
  verifyPushReplyBinding,
} from '../src/routes/push.js';
import {
  _setLiveActivityRotationIntervalMsForTests,
  cancelLiveActivityRotationForUser,
  cancelPendingLiveActivityTimers,
  clearPendingLiveActivityWait,
  dispatchLiveActivityForUser,
  dispatchLiveActivityForPushEvent,
  onLiveActivityUpdateTokenRegistered,
  recordPendingLiveActivityWait,
  registerLiveActivityBridgeProvider,
  resetLiveActivityPushForTesting,
  scheduleLiveActivityStateUpdate,
  setLiveActivityDebounceMsForTesting,
  setLiveActivityTransportTimeoutMsForTesting,
} from '../src/services/live-activity-push.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { sha256Hex } from '../src/security/crypto.js';
import { generateKeyPairSync } from 'node:crypto';
import { WsBridge } from '../src/ws/bridge.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { SUPERVISION_TASK_CONSOLE_MSG } from '../../shared/supervision-task-console.js';
import {
  findFirstNonQueuedLiveActivityItem,
  LIVE_ACTIVITY_STAGE_ACTIVE,
  LIVE_ACTIVITY_STAGE_QUEUED,
  MAX_LIVE_ACTIVITY_PENDING_ASK_ANSWER_LENGTH,
  MAX_LIVE_ACTIVITY_PENDING_ASK_LABEL_LENGTH,
  MAX_LIVE_ACTIVITY_PENDING_ASK_QUESTION_LENGTH,
  MAX_LIVE_ACTIVITY_PENDING_ASK_TITLE_LENGTH,
  sanitizeLiveActivityPendingAsk,
} from '../../shared/live-activity.js';

const VALID_TOKEN_64 = 'a1b2c3d4'.repeat(8);
const VALID_TOKEN_160 = '0f1e2d3c4b5a6978'.repeat(10);

function generateTestApnsKey(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function makeFakeHttp2Client(responses: Array<{ status: number; body?: string; matchPushType?: string; minCallCount?: number }>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const used = new Set<number>();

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
        const callIndex = calls.length;
        calls.push({ url, headers, body: parsed });
        const pushType = headers['apns-push-type'];
        let chosenIdx = responses.findIndex((r, i) =>
          !used.has(i)
          && r.matchPushType !== undefined
          && r.matchPushType === pushType
          && callIndex >= (r.minCallCount ?? 0),
        );
        if (chosenIdx < 0) {
          chosenIdx = responses.findIndex((r, i) => !used.has(i) && r.matchPushType === undefined);
        }
        const resp = chosenIdx >= 0 ? responses[chosenIdx]! : { status: 200, body: '' };
        if (chosenIdx >= 0) used.add(chosenIdx);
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

    // 5. Rejects malformed JSON / non-object JSON / invalid token on DELETE instead of wiping all user tokens
    mockDb.execute.mockClear();
    const malformedDelete = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    expect(malformedDelete.status).toBe(400);

    const nonObjectDelete = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: 'null',
    });
    expect(nonObjectDelete.status).toBe(400);

    const badTokenDelete = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'too-short' }),
    });
    expect(badTokenDelete.status).toBe(400);
    expect(mockDb.execute).not.toHaveBeenCalled();

    // 6. Explicit empty body on DELETE clears caller tokens intentionally
    mockDb.execute.mockResolvedValueOnce({ rowCount: 1 });
    const emptyBodyDelete = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token' },
    });
    expect(emptyBodyDelete.status).toBe(200);
    expect(mockDb.execute).toHaveBeenCalledWith(
      'DELETE FROM live_activity_tokens WHERE user_id = $1',
      ['user-123'],
    );

    // 7. Validates opId on POST and fencedOpIds/token requirement on DELETE, and fences stale opIds atomically
    expect((await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update', opId: 'bad whitespace opId' }),
    })).status).toBe(400);

    expect((await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fencedOpIds: ['la_op_1'] }), // missing token
    })).status).toBe(400);

    expect((await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, fencedOpIds: [] }),
    })).status).toBe(400);

    mockDb.transaction.mockImplementationOnce(async (fn: any) => fn(mockDb));
    mockDb.query.mockResolvedValueOnce([]);
    mockDb.execute.mockResolvedValue({ rowCount: 1 });
    const fencedUnreg = await testApp.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update', fencedOpIds: ['la_op_1'] }),
    });
    expect(fencedUnreg.status).toBe(200);
    expect(await fencedUnreg.json()).toEqual({ ok: true, fencedOpIds: ['la_op_1'] });

    mockDb.transaction.mockImplementationOnce(async (fn: any) => fn(mockDb));
    mockDb.query.mockResolvedValueOnce([]);
    mockDb.queryOne.mockResolvedValueOnce({ fenced: 1 });
    const fencedPost = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update', opId: 'la_op_1' }),
    });
    expect(fencedPost.status).toBe(409);
    expect(await fencedPost.json()).toEqual({ error: 'operation_fenced', fenced: true });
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
    expect(payload.aps.attributes).toEqual({ startedAt: 1_700_000_000_000 });
    expect(payload.aps.alert).toBeTruthy();
    expect(typeof payload.aps.alert?.title).toBe('string');
    expect((payload.aps.alert?.title ?? '').length).toBeGreaterThan(0);

    // Extreme oversized attributes + title/body still preserves required start alert & attributes <= 4096 bytes
    const extremeStart = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'start',
        'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
        attributes: { startedAt: 1_700_000_000_000 },
        alert: {
          title: '非常长的主标题'.repeat(600),
          body: longCjk.repeat(4),
          sound: 'default',
        },
        'content-state': {
          runningCount: 3,
          waitingCount: 1,
          totalCount: 4,
          activeLabel: '极长标签'.repeat(40),
          urgentPrompt: longCjk,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(extremeStart), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(extremeStart.aps.event).toBe('start');
    expect(extremeStart.aps['attributes-type']).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
    expect(extremeStart.aps.alert?.title.length).toBeGreaterThan(0);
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

    // 3. Relay rejects event='start' missing required ActivityKit alert
    const invalidRelayStart = await testApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: PUSH_RELAY_KIND_LIVE_ACTIVITY,
        token: VALID_TOKEN_64,
        bundleId: 'com.im.codes',
        liveActivityPayload: {
          aps: {
            timestamp: 1_700_000_020,
            event: 'start',
            'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
            attributes: { startedAt: 1_700_000_020_000 },
            'content-state': { runningCount: 1, waitingCount: 0, updatedAt: 1_700_000_020_000 },
          },
        },
      }),
    });
    expect(invalidRelayStart.status).toBe(400);
    expect(calls).toHaveLength(3);
  });

  it('incurs zero extra DB queries or APNs traffic for users without Live Activity tokens', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mockDb.query.mockResolvedValueOnce([]);
    const res = await dispatchLiveActivityForUser(mockDb as unknown as Database, { DB: mockDb } as any, {
      userId: 'non-pro-user',
    });
    expect(res).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_tokens' });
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
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 410, body: '{"reason":"Unregistered"}' },
    ]);

    // Case A: push_to_start token without update token is disabled (never sends event: 'start' alert banner)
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
    expect(startRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(0);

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
    expect(mutedRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'muted_server' });

    // Case C: update token wins over push_to_start, idle completion sends silent event: 'end' + dismissal-date (NO aps.alert), and 410 deletes stale token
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
    expect(endRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect((calls[0]!.body.aps as Record<string, unknown>).event).toBe('end');
    expect((calls[0]!.body.aps as Record<string, unknown>)['dismissal-date']).toBe(
      1_700_000_060 + LIVE_ACTIVITY_END_DISMISSAL_SECONDS,
    );
    expect((calls[0]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
    expect(calls[0]!.headers['apns-priority']).toBe('5');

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
        startedAt: expect.any(Number),
      },
    ]);
    expect(WsBridge.hasActiveMobileSocketForUser('user-bridge')).toBe(false);
  });

  it('enforces session-level Global Task ACL boundaries and server-scoped label resolution across servers', async () => {
    const sendMock = vi.fn(async () => {});
    const relayMock = vi.fn(async () => {});
    const env = {
      DB: mockDb,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
    } as any;

    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [
        {
          server: { id: 'srv-shared', name: 'Shared Box', status: 'online' },
          scope: 'sessions',
          allowedBrainSessions: new Set(['deck_same_brain']),
        },
        {
          server: { id: 'srv-full', name: 'Full Box', status: 'online' },
          scope: 'full',
        },
      ],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [],
      brains: [
        { serverId: 'srv-shared', serverName: 'Shared Box', serverOnline: true, sessionName: 'deck_same_brain', projectName: 'SharedApp', label: 'Shared Brain', state: 'running', agentType: 'claude-code-sdk' },
        { serverId: 'srv-full', serverName: 'Full Box', serverOnline: true, sessionName: 'deck_same_brain', projectName: 'FullApp', label: 'Full Brain', state: 'idle', agentType: 'codex-sdk' },
      ],
      servers: [
        { id: 'srv-shared', name: 'Shared Box', online: true },
        { id: 'srv-full', name: 'Full Box', online: true },
      ],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_000_000,
    });

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-shared',
          mainSessions: [
            { name: 'deck_same_brain', label: 'Shared Brain Live', agentType: 'claude-code-sdk', state: 'running' },
            { name: 'deck_unauthorized_brain', label: 'Secret Owner Brain', agentType: 'codex-sdk', state: 'running' },
          ],
          subSessions: [
            { sessionName: 'deck_sub_allowed', label: 'Allowed Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_same_brain' },
            { sessionName: 'deck_sub_forbidden', label: 'Secret Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_unauthorized_brain' },
            { sessionName: 'deck_sub_orphan', label: 'No Parent Sub', type: 'codex-sdk', state: 'running', parentSession: null },
          ],
          pendingQuestions: [
            { serverId: 'srv-shared', sessionName: 'deck_same_brain', questions: [{ question: 'Approve shared deploy?' }] },
            { serverId: 'srv-shared', sessionName: 'deck_unauthorized_brain', questions: [{ question: 'Secret question' }] },
          ],
        },
        {
          serverId: 'srv-full',
          mainSessions: [
            { name: 'deck_same_brain', label: 'Full Brain Live', agentType: 'codex-sdk', state: 'running' },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-shared', 'srv-full'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);

    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-acl',
      transport: { sendApnsLiveActivity: sendMock, relayLiveActivityPush: relayMock },
    });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const state = sendMock.mock.calls[0]![2].aps['content-state'];
    const labels = (state.activeItems ?? []).map((i: { label: string }) => i.label);
    expect(labels).not.toContain('Secret Owner Brain');
    expect(labels).not.toContain('Secret Sub');
    expect(labels).not.toContain('No Parent Sub');
    expect(state.waitingCount).toBe(1);
    expect(state.runningCount).toBe(2); // deck_sub_allowed on srv-shared + deck_same_brain on srv-full
    // Question item on srv-shared MUST keep srv-shared's badge/label, NOT srv-full's codex-sdk
    const questionItem = (state.activeItems ?? []).find((i: { serverId?: string; state: string }) => i.serverId === 'srv-shared' && i.state === 'waiting');
    expect(questionItem).toMatchObject({ label: 'Shared Brain Live', badge: 'cc', state: 'waiting' });
  });

  it('closes start->dedupe->update->end->next-start lifecycle, recovers 410 update token in same dispatch, and preserves waiting/untruncated counts', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const sentPayloads: Array<{ token: string; event: string; aps: Record<string, unknown> }> = [];
    const env = {
      DB: mockDb,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
    } as any;
    const ptsToken = VALID_TOKEN_160;
    const updateToken1 = '1'.repeat(64);
    const staleUpdateToken = '2'.repeat(64);

    const transport = {
      sendApnsLiveActivity: vi.fn(async (token: string, _bundle: string, payload: any) => {
        if (token === staleUpdateToken) {
          throw Object.assign(new Error('APNs 410: Unregistered'), { unregistered: true });
        }
        sentPayloads.push({ token, event: payload.aps.event, aps: payload.aps });
      }),
      relayLiveActivityPush: vi.fn(async () => {}),
    };

    // 1. Start (pts only) -> snapshot changes while awaiting update token -> bounded dedupe skips duplicate start
    let runningTasksCount = 1;
    listGlobalTaskSnapshotForUserMock.mockImplementation(async () => ({
      tasks: Array.from({ length: runningTasksCount }, (_, idx) => ({
        serverId: 'srv-1',
        taskId: `tsk_${idx}`,
        title: `Task ${idx}`,
        status: 'working',
        isTerminal: false,
        startedAt: 1_700_000_000_000 + idx,
      })),
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    }));
    mockDb.query.mockResolvedValue([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: ptsToken, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);

    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cycle', transport, nowMs: 1_700_000_000_000 })).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    runningTasksCount = 2; // changed snapshot before update token arrives
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cycle', transport, nowMs: 1_700_000_001_000 })).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });

    // 2. Update token registered -> sends silent update -> all tasks finish -> sends silent end and deletes ended update token -> new task skips push_to_start
    mockDb.query.mockResolvedValue([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: updateToken1, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: ptsToken, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    mockDb.execute.mockResolvedValue({ rowCount: 1 });
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cycle', transport, nowMs: 1_700_000_002_000 })).toEqual({ dispatched: 1, alertDelivered: false });

    runningTasksCount = 0;
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cycle', transport, nowMs: 1_700_000_003_000 })).toEqual({ dispatched: 1, alertDelivered: false });
    expect(mockDb.execute).toHaveBeenCalledWith(
      'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3',
      ['user-cycle', updateToken1, 'update'],
    );

    // Server DB now only retains ptsToken; push_to_start remains disabled
    runningTasksCount = 1;
    mockDb.query.mockResolvedValue([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: ptsToken, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cycle', transport, nowMs: 1_700_000_004_000 })).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads.map((p) => `${p.token}:${p.event}`)).toEqual([
      `${updateToken1}:update`,
      `${updateToken1}:end`,
    ]);

    // 3. 410 on stale update token deletes it WITHOUT falling back to push_to_start
    mockDb.query.mockResolvedValueOnce([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: staleUpdateToken, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: ptsToken, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    const recovery = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-recover',
      transport,
      nowMs: 1_700_000_005_000,
    });
    expect(recovery).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads.map((p) => `${p.token}:${p.event}`)).toEqual([
      `${updateToken1}:update`,
      `${updateToken1}:end`,
    ]);

    // 4. Waiting persistence across silent updates & >4 untruncated counts
    listGlobalTaskSnapshotForUserMock.mockResolvedValue(
      {
        tasks: Array.from({ length: 6 }, (_, idx) => ({
          serverId: 'srv-1',
          taskId: `tsk_blk_${idx}`,
          title: `Blocked ${idx}`,
          status: 'blocked',
          needsAttention: true,
          isTerminal: false,
          startedAt: 1_700_000_000_000 + idx,
        })).concat(
          Array.from({ length: 2 }, (_, idx) => ({
            serverId: 'srv-1',
            taskId: `tsk_run_${idx}`,
            title: `Running ${idx}`,
            status: 'working',
            isTerminal: false,
            startedAt: 1_700_000_010_000 + idx,
          })),
        ),
        brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'permission', agentType: 'codex-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      },
    );
    mockDb.query.mockResolvedValue([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: updateToken1, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    sentPayloads.length = 0;

    // Initial WAITING_INPUT push event + persistent question
    await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      env,
      {
        userId: 'user-wait',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Mac · Brain',
        body: 'Confirm database migration?',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );
    // Subsequent silent debounced update (e.g., another running task starts) MUST keep waitingCount & urgentPrompt (AND >4 untruncated totals!)
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: Array.from({ length: 6 }, (_, idx) => ({
        serverId: 'srv-1',
        taskId: `tsk_blk_${idx}`,
        title: `Blocked ${idx}`,
        status: 'blocked',
        needsAttention: true,
        isTerminal: false,
        startedAt: 1_700_000_000_000 + idx,
      })).concat(
        Array.from({ length: 3 }, (_, idx) => ({
          serverId: 'srv-1',
          taskId: `tsk_run_${idx}`,
          title: `Running ${idx}`,
          status: 'working',
          isTerminal: false,
          startedAt: 1_700_000_010_000 + idx,
        })),
      ),
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'permission', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-wait', { transport });
    await new Promise((r) => setTimeout(r, 40));

    expect(sentPayloads).toHaveLength(2);
    const silentState = sentPayloads[1]!.aps['content-state'] as Record<string, unknown>;
    expect(silentState.activeItems).toHaveLength(8);
    // Task-pair internal blocked tasks stay running (never inflate user waitingCount); only real pendingQuestion counts.
    expect(silentState.waitingCount).toBe(1);
    expect(silentState.runningCount).toBe(9);
    expect(silentState.urgentPrompt).toBe('Confirm database migration?');

    // Multiple real permission sessions (>4) still report untruncated waitingCount while blocked/awaiting_brain_decision tasks add 0
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [
        { serverId: 'srv-1', taskId: 'tsk_brain_wait', title: 'Brain Wait', status: 'awaiting_brain_decision', needsAttention: true, isTerminal: false, startedAt: 1_700_000_000_000 },
        { serverId: 'srv-1', taskId: 'tsk_internal_blk', title: 'Internal Blk', status: 'blocked', needsAttention: true, isTerminal: false, startedAt: 1_700_000_001_000 },
      ],
      brains: Array.from({ length: 5 }, (_, idx) => ({
        serverId: 'srv-1',
        serverName: 'Mac',
        serverOnline: true,
        sessionName: idx === 0 ? 'deck_cd_brain' : `deck_perm_${idx}`,
        projectName: `App${idx}`,
        label: `Brain ${idx}`,
        state: 'permission',
        agentType: 'codex-sdk',
      })),
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-wait', { transport });
    await new Promise((r) => setTimeout(r, 40));
    const multiPermState = sentPayloads[2]!.aps['content-state'] as Record<string, unknown>;
    expect(multiPermState.waitingCount).toBe(5); // 5 real permission sessions (NOT truncated to 4; 0 from internal tasks)

    // Answering/idle clears pending question; with tasks gone and session idle, waitingCount drops to 0
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      env,
      {
        userId: 'user-wait',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Mac · Brain',
        body: 'Done',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );
    const endState = sentPayloads[sentPayloads.length - 1]!.aps['content-state'] as Record<string, unknown>;
    expect(endState.waitingCount).toBe(0);
    expect(endState.urgentPrompt).toBeUndefined();
  });

  it('clears pendingLiveActivityQuestions and wait store unconditionally across user.message and idempotent idle transitions via real WsBridge', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-wait-clr';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY && body.liveActivityPayload) {
        relayedPayloads.push(body.liveActivityPayload as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: ['srv-bridge-clr'],
            push_notification_types: null,
            has_live_activity_tokens: true,
            token: null,
            platform: null,
            notification_types: null,
          }];
        }
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: ['srv-bridge-clr'],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-clr',
            user_id: 'user-bridge-clr',
            name: 'Mac',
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

    const bridge = WsBridge.get('srv-bridge-clr');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-bridge-clr' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-bridge-clr', name: 'Mac', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId: 'srv-bridge-clr', serverName: 'Mac', serverOnline: true, sessionName: 'deck_clr_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-bridge-clr', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-clr', token: serverToken }));
    await new Promise((r) => setTimeout(r, 25));

    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_clr_brain', project: 'App', state: 'idle', agentType: 'codex-sdk' }],
    }));
    await new Promise((r) => setTimeout(r, 30));

    // 1. Question raises waitingCount=1 in both WsBridge snapshot & wait store
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-q1',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: { toolUseId: 'tool-q1', questions: [{ question: 'Approve production push?' }] },
      },
    }));
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThanOrEqual(1);
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.waitingCount).toBe(1);
    });
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toHaveLength(1);

    // 2. User reply clears BOTH bridge.pendingLiveActivityQuestions & wait store (no short-circuit) and schedules refresh
    const afterAskCount = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-u1',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 2,
        epoch: 1,
        type: 'user.message',
        payload: { text: 'Proceed' },
      },
    }));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThan(afterAskCount);
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.waitingCount).toBe(0);
      expect(last.urgentPrompt).toBeUndefined();
    });

    // 3. Re-ask then emit session.state='idle' when cached state is already 'idle' -> must STILL clear wait & refresh
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-q2',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 3,
        epoch: 1,
        type: 'ask.question',
        payload: { toolUseId: 'tool-q2', questions: [{ question: 'Confirm second question?' }] },
      },
    }));
    await vi.waitFor(() => {
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.urgentPrompt).toBe('Confirm second question?');
      expect(last.waitingCount).toBe(1);
    });

    const beforeIdleCount = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-s2',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 4,
        epoch: 1,
        type: 'session.state',
        payload: { state: 'idle' },
      },
    }));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThan(beforeIdleCount);
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.waitingCount).toBe(0);
      expect(last.urgentPrompt).toBeUndefined();
    });

    // 4. After waiting push runs buildContentStateForUser (recordPendingLiveActivityWait), explicit same-question confirmation clears wait and next projection does NOT resurrect it
    const beforePushConfirmCount = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-q3-wait',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 5,
        epoch: 1,
        type: 'ask.question',
        payload: { toolUseId: 'tool-q3', questions: [{ question: 'Push identity preserved?' }] },
      },
    }));
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThan(beforePushConfirmCount);
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.waitingCount).toBe(1);
      expect(last.urgentPrompt).toBe('Push identity preserved?');
    });
    const afterQ3Count = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-u3-explicit',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 6,
        epoch: 1,
        type: 'user.message',
        payload: { text: 'Yes', askToolUseId: 'tool-q3', askQuestionEventId: 'evt-q3-wait' },
      },
    }));
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThan(afterQ3Count);
      const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
      expect(last.waitingCount).toBe(0);
    });
    // Trigger an independent follow-up projection to verify unresolvedWaitByServerSession never resurrects Q3!
    await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-bridge-clr' });
    const afterFollowupState = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
    expect(afterFollowupState.waitingCount).toBe(0);
    expect(afterFollowupState.urgentPrompt).toBeUndefined();

    // 5. Q-A push -> Q-B push -> delayed Q-A resolution leaves Q-B active across both immediate & follow-up projections
    const beforeQaCount = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-qA-live',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 7,
        epoch: 1,
        type: 'ask.question',
        payload: { toolUseId: 'tool-qA-live', questions: [{ question: 'Old Q-A?' }] },
      },
    }));
    await vi.waitFor(() => expect(relayedPayloads.length).toBeGreaterThan(beforeQaCount));
    const beforeQbCount = relayedPayloads.length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-qB-live',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 8,
        epoch: 1,
        type: 'ask.question',
        payload: { toolUseId: 'tool-qB-live', questions: [{ question: 'New Q-B?' }] },
      },
    }));
    await vi.waitFor(() => {
      expect(relayedPayloads.length).toBeGreaterThan(beforeQbCount);
      expect((relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'].urgentPrompt).toBe('New Q-B?');
    });
    // Delayed Q-A echo must leave Q-B active!
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-uA-delayed',
        sessionId: 'deck_clr_brain',
        ts: Date.now(),
        seq: 9,
        epoch: 1,
        type: 'user.message',
        payload: { text: 'Old answer', askToolUseId: 'tool-qA-live', askQuestionEventId: 'evt-qA-live' },
      },
    }));
    await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-bridge-clr' });
    const qbSurvivingState = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
    expect(qbSurvivingState.waitingCount).toBe(1);
    expect(qbSurvivingState.urgentPrompt).toBe('New Q-B?');
  });

  it('schedules catch-up state sync when a Live Activity update token registers after snapshot changed while start was pending', async () => {
    setLiveActivityDebounceMsForTesting(15);
    currentEnv = {
      DB: mockDb as any,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
    };
    const http2Calls = makeFakeHttp2Client([{ status: 200 }, { status: 200 }]);

    let runningCount = 1;
    let dbTokens: Array<Record<string, unknown>> = [
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: VALID_TOKEN_160, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ];
    mockDb.query.mockImplementation(async () => dbTokens);
    mockDb.execute.mockResolvedValue({ rowCount: 1 });
    listGlobalTaskSnapshotForUserMock.mockImplementation(async () => ({
      tasks: Array.from({ length: runningCount }, (_, idx) => ({
        serverId: 'srv-1',
        taskId: `tsk_catchup_${idx}`,
        title: `Task ${idx}`,
        status: 'working',
        isTerminal: false,
        startedAt: 1_700_000_000_000 + idx,
      })),
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    }));

    // 1. push_to_start-only token is disabled (never fires event: 'start')
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, currentEnv as any, { userId: 'user-123', nowMs: 1_700_000_000_000 })).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(http2Calls).toHaveLength(0);

    // 2. Snapshot changes before update token arrives -> still skipped
    runningCount = 2;
    expect(await dispatchLiveActivityForUser(mockDb as unknown as Database, currentEnv as any, { userId: 'user-123', nowMs: 1_700_000_001_000 })).toEqual({
      dispatched: 0,
      alertDelivered: false,
      skipped: 'push_to_start_disabled',
    });
    expect(http2Calls).toHaveLength(0);

    // 3. New update token registers via HTTP route -> automatic debounced catch-up delivers silent runningCount=2 without any new daemon event
    dbTokens = [
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: VALID_TOKEN_64, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: VALID_TOKEN_160, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ];
    const regRes = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN_64, tokenKind: 'update', bundleId: 'com.im.codes', locale: 'en' }),
    });
    expect(regRes.status).toBe(200);

    await vi.waitFor(() => expect(http2Calls).toHaveLength(1));
    expect(http2Calls[0]!.headers[':path']).toBe(`/3/device/${VALID_TOKEN_64}`);
    expect((http2Calls[0]!.body.aps as Record<string, any>).event).toBe('update');
    expect((http2Calls[0]!.body.aps as Record<string, any>).alert).toBeUndefined();
    expect((http2Calls[0]!.body.aps as Record<string, any>)['content-state'].runningCount).toBe(2);
  });

  it('bounds per-user transport queue timeouts and hung APNs HTTP/2 sockets without deleting tokens or blocking subsequent updates', async () => {
    setLiveActivityTransportTimeoutMsForTesting(25);
    setApnsHttp2TimeoutMsForTesting(25);
    try {
      const env = {
        DB: mockDb,
        APNS_KEY: generateTestApnsKey(),
        APNS_KEY_ID: 'KEY123',
        APNS_TEAM_ID: 'TEAM123',
      } as any;
      mockDb.query.mockResolvedValue([
        { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: VALID_TOKEN_64, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
      ]);
      listGlobalTaskSnapshotForUserMock.mockResolvedValue({
        tasks: [{ serverId: 'srv-1', taskId: 'tsk_hang', title: 'Build', status: 'working', isTerminal: false, startedAt: 1_700_000_000_000 }],
        brains: [],
        servers: [{ id: 'srv-1', name: 'Mac', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });

      // 1. Hung transport times out cleanly in per-user queue without deleting token or blocking subsequent update
      let callCount = 0;
      const transport = {
        sendApnsLiveActivity: vi.fn(async () => {
          callCount += 1;
          if (callCount === 1) return new Promise<void>(() => {});
        }),
        relayLiveActivityPush: vi.fn(async () => {}),
      };
      const hungPromise = dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-queue-timeout', transport });
      const nextPromise = dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-queue-timeout', transport });

      await expect(hungPromise).resolves.toEqual({ dispatched: 0, alertDelivered: false });
      await expect(nextPromise).resolves.toEqual({ dispatched: 1, alertDelivered: false });
      expect(transport.sendApnsLiveActivity).toHaveBeenCalledTimes(2);
      expect(mockDb.execute).not.toHaveBeenCalled();

      // 2. Direct APNs HTTP/2 socket that never emits response/end/error times out and tears down request+session
      const reqClose = vi.fn();
      const clientClose = vi.fn();
      const clientDestroy = vi.fn();
      http2ConnectMock.mockImplementation(() => {
        const client = new EventEmitter() as EventEmitter & {
          close: () => void;
          destroy: () => void;
          request: () => EventEmitter & { setEncoding: () => void; end: () => void; close: () => void };
        };
        client.close = clientClose;
        client.destroy = clientDestroy;
        client.request = () => {
          const req = new EventEmitter() as EventEmitter & { setEncoding: () => void; end: () => void; close: () => void };
          req.setEncoding = vi.fn();
          req.end = vi.fn();
          req.close = reqClose;
          return req;
        };
        return client;
      });

      const payload = buildLiveActivityApnsPayload({
        aps: {
          timestamp: 1_700_000_000,
          event: 'update',
          'content-state': { status: 'running', runningCount: 1, waitingCount: 0, activeItems: [] },
        },
      });
      await expect(sendApnsLiveActivity(VALID_TOKEN_64, 'com.im.codes', payload, env)).rejects.toMatchObject({
        unregistered: false,
        message: expect.stringContaining('timed out'),
      });
      expect(reqClose).toHaveBeenCalledTimes(1);
      expect(clientClose).toHaveBeenCalledTimes(1);
      expect(clientDestroy).toHaveBeenCalledTimes(1);
    } finally {
      setLiveActivityTransportTimeoutMsForTesting(15_000);
      setApnsHttp2TimeoutMsForTesting(10_000);
    }
  });

  it('suppresses Live Activity alert banners and push-to-start for deck_sub_* by default while preserving silent content-state updates and honoring subsession opt-in', async () => {
    const { dispatchLiveActivityForUser } = await import('../src/services/live-activity-push.js');
    const env = {
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
    } as any;

    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [{ serverId: 'srv-1', taskId: 'tsk_1', title: 'Build', status: 'working', isTerminal: false, startedAt: 1_700_000_000_000 }],
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_010_000,
    });

    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
    ]);

    // 1. Default prefs: update token gets silent update WITHOUT aps.alert; push_to_start only is skipped
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const silentRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-la-sub',
      pushEvent: {
        userId: 'user-la-sub',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Sub Done',
        body: 'Should not show banner',
        attachAlert: true,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1' },
      },
    });
    expect(silentRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect(calls).toHaveLength(1);
    const silentAps = calls[0]!.body.aps as Record<string, unknown>;
    expect(silentAps.event).toBe('update');
    expect(silentAps.alert).toBeUndefined();
    expect(calls[0]!.headers['apns-priority']).toBe('5');

    // Only push_to_start token + pure sub-session (no active tasks/main sessions) + suppressed sub-session event -> skip push-to-start completely
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [],
      brains: [],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_010_000,
    });
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const ptsSkipped = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-la-sub',
      pushEvent: {
        userId: 'user-la-sub',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Sub Done',
        body: 'Should not push-to-start',
        attachAlert: true,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1' },
      },
    });
    expect(ptsSkipped).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(1);

    // 2. task_pair_done with deck_sub_* stays SILENT on Live Activity (never attaches aps.alert)
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const pairSilentRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-la-sub',
      pushEvent: {
        userId: 'user-la-sub',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
        title: 'Pair Done',
        body: 'Accepted',
        attachAlert: true,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1', type: 'task_pair.event' },
      },
    });
    expect(pairSilentRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'unchanged' });
    expect(calls).toHaveLength(1);

    // 3. Even when opting into subsession, Live Activity updates remain strictly silent (no aps.alert)
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const subOptInRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-la-sub',
      pushEvent: {
        userId: 'user-la-sub',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Sub Done',
        body: 'Banner allowed',
        attachAlert: true,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1' },
      },
    });
    expect(subOptInRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect(calls).toHaveLength(2);
    const optInAps = calls[1]!.body.aps as Record<string, unknown>;
    expect(optInAps.event).toBe('update');
    expect(optInAps.alert).toBeUndefined();
    expect(calls[1]!.headers['apns-priority']).toBe('5');
    expect((optInAps['content-state'] as Record<string, unknown>).suppressCompletionAlert).toBeUndefined();
    expect((silentAps['content-state'] as Record<string, unknown>).suppressCompletionAlert).toBe(true);
  });

  it('suppresses state-only/debounce push-to-start for muted deck_sub_* across default/null prefs, handles mixed snapshots beyond truncated activeItems, keeps update tokens silent, and skips auto-created pair/clone waits', async () => {
    setLiveActivityDebounceMsForTesting(10);
    const env = {
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
    } as any;
    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
    ]);

    // 1. State-only debounce with ONLY a muted sub-session (running + pending question) and push_to_start token -> NO push-to-start alert
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'idle' }],
        subSessions: [{ sessionName: 'deck_sub_worker1', label: 'Worker 1', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
        pendingQuestions: [{ serverId: 'srv-1', sessionName: 'deck_sub_worker1', questions: [{ question: 'Approve sub step?' }] }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    recordPendingLiveActivityWait('srv-1', 'deck_sub_worker1', { header: 'Worker 1', question: 'Approve sub step?' });

    for (const userNotificationTypes of [DEFAULT_PUSH_NOTIFICATION_TYPES, null]) {
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(10);
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: userNotificationTypes,
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, 'user-state-only');
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(0);
    }

    // 2. Exact same pure-sub snapshot WITH an update token delivers silent end (hiding deck_sub_* by default)
    //    and delivers silent update (without aps.alert) when live_activity_subsession IS enabled
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const silentStateUpdate = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-state-only' });
    expect(silentStateUpdate).toEqual({ dispatched: 1, alertDelivered: false });
    expect(calls).toHaveLength(1);
    const silentAps = calls[0]!.body.aps as Record<string, unknown>;
    expect(silentAps.event).toBe('end');
    expect(silentAps.alert).toBeUndefined();
    expect(calls[0]!.headers['apns-priority']).toBe('5');
    expect(silentAps['content-state']).toMatchObject({ runningCount: 0, waitingCount: 0, activeItems: [] });

    // 3. Mixed snapshot (>4 muted sub-session questions + 1 running main session), state-only + push_to_start -> starts ONLY with main session alert & content-state
    resetLiveActivityPushForTesting();
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'running' }],
        subSessions: Array.from({ length: 5 }, (_, i) => ({
          sessionName: `deck_sub_w${i + 1}`,
          label: `Sub Worker ${i + 1}`,
          type: 'codex-sdk',
          state: 'permission',
          parentSession: 'deck_proj_brain',
        })),
        pendingQuestions: Array.from({ length: 5 }, (_, i) => ({
          serverId: 'srv-1',
          sessionName: `deck_sub_w${i + 1}`,
          questions: [{ question: `Muted sub question ${i + 1}?` }],
        })),
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const mixedStartRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-mixed-start' });
    expect(mixedStartRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(1);

    // 4. Auto-created non-clone pair sub running + ask.question (no permission state):
    //    - push_to_start MUST stay disabled EVEN when user opts into 'subsession'
    //    - existing update token stays silent and hides deck_sub_* unless live_activity_subsession is ALSO enabled
    resetLiveActivityPushForTesting();
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'idle' }],
        subSessions: [{ sessionName: 'deck_sub_pair_auto_xyz', label: 'Auto Pair', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain', suppressedAuto: true }],
        pendingQuestions: [{ serverId: 'srv-1', sessionName: 'deck_sub_pair_auto_xyz', suppressedAuto: true, questions: [{ question: 'Internal pair question?' }] }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const autoSkipped = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-auto-pair' });
    expect(autoSkipped).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(1);

    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const autoSilentUpdate = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-auto-pair' });
    expect(autoSilentUpdate).toEqual({ dispatched: 1, alertDelivered: false });
    expect(calls).toHaveLength(2);
    const autoUpdateAps = calls[1]!.body.aps as Record<string, unknown>;
    expect(autoUpdateAps.event).toBe('end');
    expect(autoUpdateAps.alert).toBeUndefined();
    expect(calls[1]!.headers['apns-priority']).toBe('5');
    expect(autoUpdateAps['content-state']).toMatchObject({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
    });

    // 5. Stale device token rows CANNOT override explicit users.push_notification_types:
    //    - when users.push_notification_types omits subsession / live_activity_subsession, even a token listing both stays suppressed
    //    - opting into subsession ALONE on users.push_notification_types does not start an empty hidden Live Activity
    //    - explicit global opt-in on users.push_notification_types allows Push-to-Start + aps.alert
    resetLiveActivityPushForTesting();
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'idle' }],
        subSessions: [{ sessionName: 'deck_sub_worker1', label: 'Worker 1', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
        pendingQuestions: [{ serverId: 'srv-1', sessionName: 'deck_sub_worker1', questions: [{ question: 'Approve opted-in sub?' }] }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      push_token_notification_type_lists: [[
        ...DEFAULT_PUSH_NOTIFICATION_TYPES,
        PUSH_NOTIFICATION_TYPE_SUBSESSION,
        PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
      ]],
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const staleTokenVetoed = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-stale-token-vetoed' });
    expect(staleTokenVetoed).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });

    for (let attempt = 0; attempt < 2; attempt++) {
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
        push_token_notification_type_lists: [DEFAULT_PUSH_NOTIFICATION_TYPES],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const hiddenOnlySkip = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-token-sub-only' });
      expect(hiddenOnlySkip).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    }
    expect(calls).toHaveLength(2);

    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: [
        ...DEFAULT_PUSH_NOTIFICATION_TYPES,
        PUSH_NOTIFICATION_TYPE_SUBSESSION,
        PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
      ],
      push_token_notification_type_lists: [DEFAULT_PUSH_NOTIFICATION_TYPES],
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const optedInStart = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-token-optin' });
    expect(optedInStart).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(2);
  });

  it('enforces user-global preferences across POST /api/push/preferences (with token) -> dispatchPush -> Live Activity alert and suppresses stale token subsession leaks', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const env = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JPUSH_APP_KEY: 'jpush-app-key',
      JPUSH_MASTER_SECRET: 'jpush-master-secret',
    } as any;
    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
    ]);

    try {
      resetLiveActivityPushForTesting();
      // Step 1: POST /api/push/preferences with token STILL updates all user tokens + users.push_notification_types globally
      mockDb.queryOne.mockResolvedValueOnce({ has_la_tokens: false });
      mockDb.execute.mockResolvedValue({ changes: 1 });
      const userGlobalSubOptIn = [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION];
      const prefRes = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: 'tok-ios-sub-optin', types: userGlobalSubOptIn }),
      });
      expect(prefRes.status).toBe(200);
      expect(mockDb.execute).toHaveBeenCalledWith(
        'UPDATE push_tokens SET notification_types = $1 WHERE user_id = $2',
        [userGlobalSubOptIn, 'user-123'],
      );
      expect(mockDb.execute).toHaveBeenCalledWith(
        'UPDATE users SET push_notification_types = $1 WHERE id = $2',
        [userGlobalSubOptIn, 'user-123'],
      );

      // Step 2: Explicit global subsession opt-in fires mobile push + attaches Live Activity aps.alert even when a device token row is stale DEFAULT
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: userGlobalSubOptIn,
          has_live_activity_tokens: true,
          token: 'tok-ios-sub-optin',
          platform: PUSH_PLATFORM_ANDROID_JPUSH,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: userGlobalSubOptIn,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-global-optin',
        serverId: 'srv-1',
        title: 'Sub Ready',
        body: 'Opted in globally',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1', type: 'session.idle' },
      }, env);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(1);
      // Even when user explicitly opts into task_complete + subsession, Live Activity remains strictly silent
      expect((calls[0]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(calls[0]!.headers['apns-priority']).toBe('5');

      // Step 3: Global unchecked subsession (DEFAULT_PUSH_NOTIFICATION_TYPES) blocks stale token with 'subsession': zero mobile push + silent Live Activity update (no aps.alert)
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'tok-stale-sub-on',
          platform: PUSH_PLATFORM_ANDROID_JPUSH,
          notification_types: userGlobalSubOptIn,
        }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-global-veto',
        serverId: 'srv-1',
        title: 'Sub Leak Check',
        body: 'Must stay silent',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1', type: 'session.idle' },
      }, env);
      expect(fetchSpy).toHaveBeenCalledTimes(1); // unchanged
      expect(calls).toHaveLength(2);
      expect((calls[1]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(calls[1]!.headers['apns-priority']).toBe('5');

      // Step 4: Legacy null user + newest token DEFAULT + older stale token with 'subsession' keeps deck_sub_* suppressed
      mockDb.query
        .mockResolvedValueOnce([
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: null,
            has_live_activity_tokens: true,
            token: 'tok-default-only',
            platform: PUSH_PLATFORM_ANDROID_JPUSH,
            notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: null,
            has_live_activity_tokens: true,
            token: 'tok-older-stale-sub',
            platform: PUSH_PLATFORM_ANDROID_JPUSH,
            notification_types: userGlobalSubOptIn,
          },
        ])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: null,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-null-veto',
        serverId: 'srv-1',
        title: 'Sub Silent',
        body: 'Should stay silent',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_sub_worker1', type: 'session.idle' },
      }, env);
      expect(fetchSpy).toHaveBeenCalledTimes(1); // unchanged
      expect(calls).toHaveLength(3);
      expect((calls[2]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(calls[2]!.headers['apns-priority']).toBe('5');
    } finally {
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('filters deck_sub_* out of APNs Live Activity content-state by default while keeping Task Mode cards and honoring live_activity_subsession opt-in', async () => {
    const env = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
    } as any;
    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
    ]);

    resetLiveActivityPushForTesting();
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1' }, scope: 'full' }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      brains: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_proj_brain',
          label: 'Main Brain',
          projectName: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'running',
        },
      ],
      tasks: [
        {
          serverId: 'srv-1',
          taskId: 'tsk_live_1',
          title: 'Active Task Card',
          status: 'working',
          round: 1,
          brainSession: 'deck_proj_brain',
          executorLabel: 'deck_sub_exec',
          startedAt: 1_700_000_000_000,
        },
      ],
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: 'running' }],
        subSessions: [
          { sessionName: 'deck_sub_exec', label: 'Task Exec', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_wait', label: 'Wait Sub', type: 'agy-sdk', state: 'permission', parentSession: 'deck_proj_brain' },
        ],
        pendingQuestions: [
          { serverId: 'srv-1', sessionName: 'deck_sub_wait', questions: [{ question: 'Sub waiting question?' }] },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });

    // 1. Default prefs (no live_activity_subsession): hides deck_sub_* sessions/questions, keeps Main Brain + Active Task Card (with resolved executor badge)
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const defaultRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-la-default',
      pushEvent: {
        userId: 'user-la-default',
        serverId: 'srv-1',
        title: 'Wait Sub',
        body: 'Sub waiting question?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: { serverId: 'srv-1', session: 'deck_sub_wait' },
      },
    });
    expect(defaultRes).toEqual({ dispatched: 1, alertDelivered: false });
    const defaultState = (calls[0]!.body.aps as Record<string, unknown>)['content-state'] as Record<string, unknown>;
    expect(defaultState.runningCount).toBe(1);
    expect(defaultState.waitingCount).toBe(0);
    expect(defaultState.totalCount).toBe(1);
    expect(defaultState.urgentPrompt).toBeUndefined();
    expect(defaultState.activeItems).toEqual([
      expect.objectContaining({ label: 'Active Task Card', taskId: 'tsk_live_1', badge: 'cx', state: 'running' }),
      expect.objectContaining({ label: 'Main Brain', sessionName: 'deck_proj_brain', state: 'running' }),
    ]);

    // 2. Opted into live_activity_subsession: includes deck_sub_* items/counts/prompt
    mockDb.query.mockResolvedValueOnce([{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
    }]);
    const optInRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-la-optin' });
    expect(optInRes).toEqual({ dispatched: 1, alertDelivered: false });
    const optInState = (calls[1]!.body.aps as Record<string, unknown>)['content-state'] as Record<string, unknown>;
    expect(optInState.runningCount).toBe(2);
    expect(optInState.waitingCount).toBe(1);
    expect(optInState.totalCount).toBe(3);
    expect(optInState.urgentPrompt).toBe('Sub waiting question?');
    expect((optInState.activeItems as Array<{ label: string }>).map((i) => i.label)).toEqual([
      'Wait Sub',
      'Active Task Card',
      'Main Brain',
      'Task Exec',
    ]);
  });

  it('covers 2x2 subsession x live_activity_subsession matrix, known non-prefix subs, ordinary push preservation, and POST /api/push/preferences background Live Activity refresh', async () => {
    setLiveActivityDebounceMsForTesting(5);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const apnsEnv = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JPUSH_APP_KEY: 'jpush-key',
      JPUSH_MASTER_SECRET: 'jpush-secret',
    } as any;
    const calls = makeFakeHttp2Client([
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
      { status: 200 },
    ]);

    try {
      // 1. Snapshot with ONLY a known non-prefix sub-session (custom_worker) + idle main
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: 'idle' }],
          subSessions: [{ sessionName: 'custom_worker_alias', label: 'Custom Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
          pendingQuestions: [{ serverId: 'srv-1', sessionName: 'custom_worker_alias', questions: [{ question: 'Non-prefix sub question?' }] }],
        }],
        hasActiveMobileSocketForUser: () => false,
      });

      const matrixCases: Array<{
        name: string;
        types: string[];
        tokenKind: 'push_to_start' | 'update';
        expectDispatched: number;
        expectEvent?: 'start' | 'update' | 'end';
        expectAlert?: boolean;
        expectWaiting?: number;
      }> = [
        // (sub=OFF, LA_sub=OFF)
        { name: '00-pts', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES], tokenKind: 'push_to_start', expectDispatched: 0 },
        { name: '00-upd', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES], tokenKind: 'update', expectDispatched: 1, expectEvent: 'end', expectAlert: false, expectWaiting: 0 },
        // (sub=ON, LA_sub=OFF): push_to_start MUST stay skipped (no empty activity start), update MUST end
        { name: '10-pts', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION], tokenKind: 'push_to_start', expectDispatched: 0 },
        { name: '10-upd', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION], tokenKind: 'update', expectDispatched: 1, expectEvent: 'end', expectAlert: false, expectWaiting: 0 },
        // (sub=OFF, LA_sub=ON): push_to_start suppressed (muted alerts), update IS silent update with waiting=1
        { name: '01-pts', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION], tokenKind: 'push_to_start', expectDispatched: 0 },
        { name: '01-upd', types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION], tokenKind: 'update', expectDispatched: 1, expectEvent: 'update', expectAlert: false, expectWaiting: 1 },
        // (sub=ON, LA_sub=ON): push_to_start is STILL disabled (never pops start alert)
        { name: '11-pts', types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION], tokenKind: 'push_to_start', expectDispatched: 0 },
      ];

      for (const tc of matrixCases) {
        lastDispatchedDigestsResetForCase();
        mockDb.query.mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: tc.types,
          push_token_notification_type_lists: [],
          token: tc.tokenKind === 'push_to_start' ? VALID_TOKEN_160 : VALID_TOKEN_64,
          token_kind: tc.tokenKind,
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
        const res = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, { userId: `user-${tc.name}` });
        expect(res.dispatched).toBe(tc.expectDispatched);
        if (tc.expectDispatched === 1) {
          const aps = calls.at(-1)!.body.aps as Record<string, any>;
          expect(aps.event).toBe(tc.expectEvent);
          expect(aps['content-state'].waitingCount).toBe(tc.expectWaiting);
          if (tc.expectAlert) expect(aps.alert).toBeTruthy();
          else expect(aps.alert).toBeUndefined();
        }
      }

      function lastDispatchedDigestsResetForCase() {
        resetLiveActivityPushForTesting();
        setLiveActivityDebounceMsForTesting(5);
        registerLiveActivityBridgeProvider({
          getUserServerSnapshots: () => [{
            serverId: 'srv-1',
            mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: 'idle' }],
            subSessions: [{ sessionName: 'custom_worker_alias', label: 'Custom Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
            pendingQuestions: [{ serverId: 'srv-1', sessionName: 'custom_worker_alias', questions: [{ question: 'Non-prefix sub question?' }] }],
          }],
          hasActiveMobileSocketForUser: () => false,
        });
      }

      // 2. Ordinary APNs/FCM push notifications remain allowed when subsession=ON & live_activity_subsession=OFF
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
          has_live_activity_tokens: false,
          token: 'tok-regular-push',
          platform: PUSH_PLATFORM_ANDROID_JPUSH,
          notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION],
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }]);
      await dispatchPush({
        userId: 'user-ordinary-sub-push',
        serverId: 'srv-1',
        title: 'Sub Waiting',
        body: 'Ordinary push still fires',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: { serverId: 'srv-1', session: 'deck_sub_w1' },
      }, apnsEnv);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 3. Real POST /api/push/preferences triggers non-blocking Live Activity state recalculation for existing update token with zero extra session events
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(5);
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: 'idle' }],
          subSessions: [{ sessionName: 'deck_sub_worker1', label: 'Sub Worker', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
          pendingQuestions: [{ serverId: 'srv-1', sessionName: 'deck_sub_worker1', questions: [{ question: 'Pref toggle refresh?' }] }],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      const beforeCalls = calls.length;
      currentEnv = {
        APNS_TEAM_ID: 'TEAM123456',
        APNS_KEY_ID: 'KEY1234567',
        APNS_KEY: generateTestApnsKey(),
      };
      mockDb.execute.mockResolvedValue({ changes: 1 });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const prefResp = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        }),
      });
      expect(prefResp.status).toBe(200);
      await vi.waitFor(() => expect(calls.length).toBe(beforeCalls + 1));
      const refreshedAps = calls[beforeCalls]!.body.aps as Record<string, any>;
      expect(refreshedAps.event).toBe('update');
      expect(refreshedAps.alert).toBeUndefined();
      expect(calls[beforeCalls]!.headers['apns-priority']).toBe('5');
      expect(refreshedAps['content-state']).toMatchObject({
        waitingCount: 1,
        urgentPrompt: 'Pref toggle refresh?',
      });

      // 4. Multi-pod counterexample: random non-holding pod (empty local bridgeProvider + remote online server)
      //    MUST defer on POST /api/push/preferences without emitting bogus 'end' or deleting update tokens.
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(5);
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [], // this Pod holds zero WsBridges for srv-1
        hasActiveMobileSocketForUser: () => false,
      });
      const beforePodACalls = calls.length;
      mockDb.execute.mockClear();
      mockDb.execute.mockResolvedValue({ changes: 1 });
      mockDb.queryOne.mockResolvedValueOnce({
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token_notification_types: null,
        has_la_tokens: true,
        any_token_la_sub: false,
        any_token_sub: false,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const nonHoldingPrefRes = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        }),
      });
      expect(nonHoldingPrefRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 30));
      expect(calls.length).toBe(beforePodACalls);
      expect(mockDb.execute).not.toHaveBeenCalledWith(
        'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3',
        expect.anything(),
      );
      const directNoAuth = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
        userId: 'user-123',
        reason: 'preferences',
      });
      expect(directNoAuth).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });
      expect(calls.length).toBe(beforePodACalls);

      // Multi-server cross-pod (srv-1 local + srv-2 remote online):
      // 4a. Default main-only (all main/tasks idle, even with hidden local sub) MUST still end normally on BOTH normal state/event AND preferences ON->OFF
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_proj_brain', label: 'Main', agentType: 'claude-code-sdk', state: 'idle' }],
          subSessions: [{ sessionName: 'deck_sub_hidden', label: 'Hidden Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
        accesses: [
          { server: { id: 'srv-1', name: 'Local', status: 'online' } },
          { server: { id: 'srv-2', name: 'Remote', status: 'online' } },
        ],
        earliestExpiresAt: null,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-2'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const normalTwoPodEnd = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
        userId: 'user-two-pod-normal-end',
      });
      expect(normalTwoPodEnd).toEqual({ dispatched: 1, alertDelivered: false });
      expect((calls.at(-1)!.body.aps as Record<string, unknown>).event).toBe('end');

      resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
        accesses: [
          { server: { id: 'srv-1', name: 'Local', status: 'online' } },
          { server: { id: 'srv-2', name: 'Remote', status: 'online' } },
        ],
        earliestExpiresAt: null,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-2'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const prefTwoPodMainOnlyEnd = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
        userId: 'user-two-pod-pref-end',
        reason: 'preferences',
      });
      expect(prefTwoPodMainOnlyEnd).toEqual({ dispatched: 1, alertDelivered: false });
      expect((calls.at(-1)!.body.aps as Record<string, unknown>).event).toBe('end');

      // 4b. Sub-sessions enabled (live_activity_subsession ON) with unobserved remote online server:
      //     preference refresh MUST defer (both active and idle) so pods don't race competing partial snapshots or send bogus 'end'
      const callsBeforePartialSub = calls.length;
      resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
        accesses: [
          { server: { id: 'srv-1', name: 'Local', status: 'online' } },
          { server: { id: 'srv-2', name: 'Remote', status: 'online' } },
        ],
        earliestExpiresAt: null,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-2'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const partialSubOptInDefer = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
        userId: 'user-two-pod-sub-optin',
        reason: 'preferences',
      });
      expect(partialSubOptInDefer).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'remote_bridge_unobservable' });
      expect(calls.length).toBe(callsBeforePartialSub);

      // 5. Merged preference gate checks on POST /api/push/preferences:
      //    5a. Unrelated toggle (task_complete changed while effective live_activity_subsession & subsession unchanged) skips refresh
      const callsBeforePrefGates = calls.length;
      mockDb.queryOne.mockResolvedValueOnce({
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES],
        token_notification_types: null,
        has_la_tokens: true,
        any_token_la_sub: false,
        any_token_sub: false,
      });
      const unrelatedRes = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          types: [PUSH_NOTIFICATION_TYPE_WAITING_INPUT], // dropped task_complete, neither LA sub nor subsession changed
        }),
      });
      expect(unrelatedRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 30));
      expect(calls.length).toBe(callsBeforePrefGates);

      //    5b. Legacy null user whose newest token has [live_activity_subsession, subsession]: global save dropping LA MUST trigger silent 'end'
      mockDb.queryOne.mockResolvedValueOnce({
        push_notification_types: null,
        newest_token_notification_types: [
          PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
          PUSH_NOTIFICATION_TYPE_SUBSESSION,
          PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        ],
        has_la_tokens: true,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const mergedTokenLaDropRes = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          types: [PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
        }),
      });
      expect(mergedTokenLaDropRes.status).toBe(200);
      await vi.waitFor(() => expect(calls.length).toBe(callsBeforePrefGates + 1));
      expect((calls.at(-1)!.body.aps as Record<string, unknown>).event).toBe('end');

      //    5c. Global user dropping subsession while keeping live_activity_subsession MUST trigger refresh!
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(5);
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_proj_brain', label: 'Main', agentType: 'claude-code-sdk', state: 'idle' }],
          subSessions: [{ sessionName: 'deck_sub_hidden', label: 'Sub', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      mockDb.queryOne.mockResolvedValueOnce({
        push_notification_types: [
          PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
          PUSH_NOTIFICATION_TYPE_SUBSESSION,
          PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        ],
        newest_token_notification_types: null,
        has_la_tokens: true,
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION, PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const mergedTokenSubDropRes = await testApp.request('/api/push/preferences', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          types: [PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION, PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
        }),
      });
      expect(mergedTokenSubDropRes.status).toBe(200);
      await vi.waitFor(() => expect(calls.length).toBe(callsBeforePrefGates + 2));
      expect((calls.at(-1)!.body.aps as Record<string, unknown>).event).toBe('update');

      // 6. Holding Pod B receives cross-pod PG NOTIFY (`live_activity_prefs_changed`) via globalTaskHub
      //    and sends immediate silent `update` (opt-in) then immediate silent `end` (opt-out)
      const callsBeforePodB = calls.length;
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: 'idle' }],
          subSessions: [{ sessionName: 'deck_sub_worker1', label: 'Pod B Worker', type: 'codex-sdk', state: 'running', parentSession: 'deck_proj_brain' }],
          pendingQuestions: [{ serverId: 'srv-1', sessionName: 'deck_sub_worker1', questions: [{ question: 'Pod B question?' }] }],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      globalTaskHub.configureLiveActivity({ db: mockDb as unknown as Database, env: apnsEnv });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      await globalTaskHub.handleNotifyPayload(
        JSON.stringify({ kind: 'live_activity_prefs_changed', userId: 'user-pod-b', ts: Date.now() }),
        mockDb as unknown as Database,
      );
      await vi.waitFor(() => expect(calls.length).toBe(callsBeforePodB + 1));
      const podBUpdateAps = calls[callsBeforePodB]!.body.aps as Record<string, any>;
      expect(podBUpdateAps.event).toBe('update');
      expect(podBUpdateAps.alert).toBeUndefined();
      expect(podBUpdateAps['content-state']).toMatchObject({ waitingCount: 1, urgentPrompt: 'Pod B question?' });

      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      await globalTaskHub.handleNotifyPayload(
        JSON.stringify({ kind: 'live_activity_prefs_changed', userId: 'user-pod-b', ts: Date.now() }),
        mockDb as unknown as Database,
      );
      await vi.waitFor(() => expect(calls.length).toBe(callsBeforePodB + 2));
      const podBEndAps = calls[callsBeforePodB + 1]!.body.aps as Record<string, any>;
      expect(podBEndAps.event).toBe('end');
      expect(podBEndAps.alert).toBeUndefined();
      expect(mockDb.execute).toHaveBeenCalledWith(
        'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3',
        ['user-pod-b', VALID_TOKEN_64, 'update'],
      );
    } finally {
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('attaches latest main-session recentTextBySession detail onto getLiveActivitySessionsSnapshot and schedules background Live Activity update on new assistant.text', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-detail';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { liveActivityPayload?: Record<string, unknown> };
      if (parsed.liveActivityPayload) relayedPayloads.push(parsed.liveActivityPayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: ['srv-bridge-detail'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'zh-CN',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-detail',
            user_id: 'user-bridge-detail',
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

    const bridge = WsBridge.get('srv-bridge-detail');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-bridge-detail' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-bridge-detail', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [
        { serverId: 'srv-bridge-detail', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_det_brain', projectName: 'Alpha', label: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
      ],
      servers: [{ id: 'srv-bridge-detail', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-detail', token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));

      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_det_brain', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
          { name: 'deck_det_incog', project: 'Secret', state: 'running', agentType: 'codex-sdk', incognito: true },
        ],
      }));
      await new Promise((r) => setTimeout(r, 30));
      const beforeMsgCount = relayedPayloads.length;

      // Incognito message must not populate recentTextBySession or snapshot
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-incog-1',
          sessionId: 'deck_det_incog',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Private incognito secret', incognito: true },
        },
      }));

      // Short streaming chunk (< 12 chars) must not trigger premature APNs push or leak into Live Activity detail
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'transport:deck_det_brain:msg-short',
          sessionId: 'deck_det_brain',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Working...', streaming: true },
        },
      }));
      await new Promise((r) => setTimeout(r, 40));
      expect(relayedPayloads.length).toBe(beforeMsgCount);
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.detail).toBeUndefined();

      // Non-incognito, non-automation streaming chunk (>= 12 chars) immediately supersedes and schedules Live Activity update
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'transport:deck_det_brain:msg-1',
          sessionId: 'deck_det_brain',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: '  Completed   API migration  \n  and tests  ', streaming: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Completed API migration and tests',
        detailKind: 'reply',
      });
      await vi.waitFor(() => expect(relayedPayloads.length).toBe(beforeMsgCount + 1));
      // Watch hot cache still tracks streaming row unchanged
      expect(bridge.getRecentText('deck_det_brain').at(-1)?.text).toBe('Completed API migration and tests');

      // Finalized event updates cleanly and switches to finalized detailKind: 'reply'
      const finalizedTs = Date.now() + 5;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'transport:deck_det_brain:msg-1',
          sessionId: 'deck_det_brain',
          ts: finalizedTs,
          seq: 4,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: '  Completed   API migration  \n  and tests verified  ', streaming: false },
        },
      }));

      const snap = bridge.getLiveActivitySessionsSnapshot();
      expect(snap.mainSessions).toEqual([
        {
          name: 'deck_det_brain',
          label: null,
          project: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'running',
          detail: 'Completed API migration and tests verified',
          detailKind: 'reply',
          startedAt: expect.any(Number),
        },
      ]);

      await vi.waitFor(() => {
        expect(relayedPayloads.length).toBe(beforeMsgCount + 2);
        const last = (relayedPayloads[relayedPayloads.length - 1]!.aps as Record<string, any>)['content-state'];
        expect(last.locale).toBe('zh-CN');
        expect(last.activeItems).toEqual([
          expect.objectContaining({
            label: 'Alpha',
            state: 'running',
            detail: 'Completed API migration and tests verified',
            sessionName: 'deck_det_brain',
          }),
        ]);
      });

      // Exact duplicate final event and stale historical replay (>5 min old) must not schedule extra refreshes or overwrite newer detail
      const afterFinalCount = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'transport:deck_det_brain:msg-1',
          sessionId: 'deck_det_brain',
          ts: finalizedTs,
          seq: 5,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: '  Completed   API migration  \n  and tests verified  ', streaming: false },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-historical-1',
          sessionId: 'deck_det_brain',
          ts: Date.now() - 10 * 60 * 1000,
          seq: 6,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Old replayed message', streaming: false },
        },
      }));
      await new Promise((r) => setTimeout(r, 40));
      expect(relayedPayloads.length).toBe(afterFinalCount);
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.detail).toBe('Completed API migration and tests verified');
    } finally {
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('strips commit SHA hashes, worktree paths, internal IDs, and audit boilerplate from Live Activity detail', async () => {
    const { cleanLiveActivityItemDetail } = await import('../../shared/live-activity.js');
    const rawAudit = '复审 960cdeafdf61f4c67d87b34b6c8fbca533166b62，工作树干净。真实 systemd --user MainPID 成功/回滚已收敛，仅剩 2 项边界测试待补。';
    const cleanedAudit = cleanLiveActivityItemDetail(rawAudit)!;
    expect(cleanedAudit).not.toContain('960cdeaf');
    expect(cleanedAudit).not.toContain('工作树干净');
    expect(cleanedAudit).toContain('真实 systemd --user MainPID 成功/回滚已收敛');

    const rawChat = '已经安装到 **iPhone 16**！ ### 真机结果（[RemoteDesktop: m3 | id=4668926325]）路径 /home/k/.imcodes/worktrees/imcodes/repo 完成 UDID 00008140-001148123CC0801C 验证';
    const cleanedChat = cleanLiveActivityItemDetail(rawChat)!;
    expect(cleanedChat).not.toContain('**');
    expect(cleanedChat).not.toContain('###');
    expect(cleanedChat).not.toContain('id=4668926325');
    expect(cleanedChat).not.toContain('/home/k/');
    expect(cleanedChat).not.toContain('00008140-001148123CC0801C');
    expect(cleanedChat).toContain('m3');
  });

  it('reports alertDelivered cleanly and suppresses duplicate iOS regular APNs banners (and badge increment) while keeping Android, Desktop, and fallback intact', async () => {
    const { exportPKCS8, generateKeyPair } = await import('jose');
    const { resetFcmAuthCacheForTesting } = await import('../src/routes/push.js');
    resetFcmAuthCacheForTesting();
    const rsaPair = await generateKeyPair('RS256', { extractable: true });
    const fcmPrivateKey = await exportPKCS8(rsaPair.privateKey);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fcm-access-token', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const env = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        project_id: 'imcodes-test',
        client_email: 'firebase-adminsdk@example.iam.gserviceaccount.com',
        private_key: fcmPrivateKey,
      }),
      FCM_PROJECT_ID: 'imcodes-test',
      JPUSH_APP_KEY: 'jpush-app-key',
      JPUSH_MASTER_SECRET: 'jpush-master-secret',
    } as any;

    const iosToken1 = '1'.repeat(64);
    const iosToken2 = '2'.repeat(64);
    const iosToken3 = '3'.repeat(64);
    const iosToken4 = '4'.repeat(64);
    const iosToken5 = '5'.repeat(64);
    const iosToken6 = '6'.repeat(64);
    const iosToken7 = '7'.repeat(64);
    const iosToken8 = '8'.repeat(64);

    const http2Calls = makeFakeHttp2Client([
      { status: 200 }, // 1. LA update w/ alert (iOS-only)
      { status: 200 }, // 2. LA update w/ alert (iOS + Android FCM + Android JPush)
      { status: 200 }, // 3. Regular iOS fallback when LA skips idle_no_update_token
      { status: 500, body: '{"reason":"InternalServerError"}', matchPushType: APNS_PUSH_TYPE_LIVE_ACTIVITY, minCallCount: 3 }, // 4a. LA 500 failure
      { status: 200 }, // 4b. Regular iOS fallback after LA failure
      { status: 200 }, // 5a. Silent LA update when attachAlert=false
      { status: 200 }, // 5b. Regular iOS fallback when LA attachAlert=false
      { status: 200 }, // 5c-1. Synthetic LA start when active snapshot + push_to_start only + attachAlert=false
      { status: 200 }, // 5c-2. Regular iOS fallback retained despite synthetic start alert
      { status: 200 }, // 5d. LA start w/ attachAlert=true suppresses regular iOS banner
      { status: 200 }, // 5e. LA end w/ attachAlert=true suppresses regular iOS banner
    ]);

    const { globalTaskHub } = await import('../src/services/global-task-hub.js');
    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);

    try {
      // Case 1: iOS-only user with Live Activity update token -> LA delivers aps.alert (alertDelivered=true),
      //         regular iOS APNs banner is suppressed, Desktop notification STILL fires, and badge_count is NOT incremented!
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken1,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-ios-only-la',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Confirm deploy?',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(2);
      const case1La = http2Calls.find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const case1Alert = http2Calls.find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((case1La.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(case1La.headers['apns-priority']).toBe('5');
      expect(case1Alert.headers[':path']).toBe(`/3/device/${iosToken1}`);
      expect(desktopSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      const badgeCallsAfterCase1 = mockDb.query.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('badge_count'));
      expect(badgeCallsAfterCase1).toHaveLength(1);

      // Case 2: Multi-device user (iOS APNs + Android FCM + Android JPush) with opted-in task_complete ->
      //         Live Activity updates silently, regular iOS APNs STILL fires, Android FCM & JPush fire, Desktop fires, badge increments once!
      mockDb.query
        .mockResolvedValueOnce([
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: iosToken2,
            platform: PUSH_PLATFORM_IOS,
            notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: 'android-fcm-token-2',
            platform: PUSH_PLATFORM_ANDROID_FCM,
            notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: 'android-jpush-token-2',
            platform: PUSH_PLATFORM_ANDROID_JPUSH,
            notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
        ])
        .mockResolvedValueOnce([{ badge_count: 1 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-multi-device',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Need approval',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(4); // LA silent update + regular iOS APNs
      const case2Calls = http2Calls.slice(2, 4);
      expect((case2Calls.find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(case2Calls.find((c) => c.headers['apns-push-type'] === 'alert')!.headers[':path']).toBe(`/3/device/${iosToken2}`);
      const fetchUrls = fetchSpy.mock.calls.map(([input]) => (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url));
      expect(fetchUrls.some((u) => u.includes('fcm.googleapis.com/v1/projects/imcodes-test/messages:send'))).toBe(true);
      expect(fetchUrls.some((u) => u.includes('jpush'))).toBe(true);
      expect(desktopSpy).toHaveBeenCalledTimes(2);
      const badgeCallsAfterCase2 = mockDb.query.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('badge_count'));
      expect(badgeCallsAfterCase2).toHaveLength(2);

      // Case 3: push_to_start only -> skipped with push_to_start_disabled, regular iOS sendApns fires normally + badge_count increments!
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken3,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-fallback-idle',
        serverId: 'srv-1',
        title: 'Mac Studio · App',
        body: 'Task complete',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(5);
      expect(http2Calls[4]!.headers[':path']).toBe(`/3/device/${iosToken3}`);
      expect(http2Calls[4]!.headers['apns-push-type']).toBe('alert');
      expect(http2Calls[4]!.body).toMatchObject({ aps: { badge: 1 } });

      // Case 4: Live Activity APNs transport fails (HTTP 500 -> dispatched: 0, alertDelivered: false) ->
      //         regular iOS sendApns still fires!
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken4,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 2 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-fallback-la-error',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'LA failed fallback',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'ask.question' },
      }, env);

      expect(http2Calls).toHaveLength(7);
      const case4Calls = http2Calls.slice(5, 7);
      const case4La = case4Calls.find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const case4Alert = case4Calls.find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((case4La.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(case4Alert.headers[':path']).toBe(`/3/device/${iosToken4}`);

      // Case 5: Opted-in task_complete with blank title -> LA stays silent, regular iOS sendApns still delivers
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken5,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 3 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-fallback-silent',
        serverId: 'srv-1',
        title: '   ',
        body: 'Blank title fallback',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(9);
      const case5Calls = http2Calls.slice(7, 9);
      const case5La = case5Calls.find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const case5Alert = case5Calls.find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((case5La.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(case5Alert.headers[':path']).toBe(`/3/device/${iosToken5}`);

      // Case 5c: Active snapshot + push_to_start only -> NO event:'start', regular iOS APNs delivers normally + badge_count!
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_other', projectName: 'App', label: 'OtherBrain', state: 'running', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken6,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 4 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-fallback-synthetic-start',
        serverId: 'srv-1',
        title: '   ',
        body: 'Task complete while another session running',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(10);
      expect(http2Calls[9]!.headers[':path']).toBe(`/3/device/${iosToken6}`);
      expect(http2Calls[9]!.headers['apns-push-type']).toBe('alert');
      expect(http2Calls[9]!.body).toMatchObject({
        aps: {
          alert: { body: 'Task complete while another session running' },
          badge: 4,
        },
      });

      // Case 5d: Active snapshot + push_to_start only + opted-in task_complete -> LA stays skipped (no start alert), regular iOS APNs delivers
      const badgeCountBefore5d = mockDb.query.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('badge_count')).length;
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_other', projectName: 'App', label: 'OtherBrain', state: 'running', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken7,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 5 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-suppress-la-start',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Start with attention alert',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(11);
      expect(http2Calls[10]!.headers['apns-push-type']).toBe('alert');
      expect(http2Calls[10]!.headers[':path']).toBe(`/3/device/${iosToken7}`);
      expect(mockDb.query.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('badge_count')).length).toBe(badgeCountBefore5d + 1);

      // Case 5e: Idle snapshot + update token + opted-in task_complete -> silent LA end + regular iOS APNs delivers
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: iosToken8,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 6 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-suppress-la-end',
        serverId: 'srv-1',
        title: 'Mac Studio · App',
        body: 'All done',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
      }, env);

      expect(http2Calls).toHaveLength(13);
      const case5eCalls = http2Calls.slice(11, 13);
      const case5eLa = case5eCalls.find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const case5eAlert = case5eCalls.find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((case5eLa.body.aps as { event?: string; alert?: unknown }).event).toBe('end');
      expect((case5eLa.body.aps as { alert?: unknown }).alert).toBeUndefined();
      expect(case5eAlert.headers[':path']).toBe(`/3/device/${iosToken8}`);

      // Case 6: Direct dispatchLiveActivityForPushEvent always returns alertDelivered=false and disables push_to_start
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const silentEventRes = await dispatchLiveActivityForPushEvent(
        mockDb as unknown as Database,
        env,
        {
          userId: 'user-direct-la-event',
          serverId: 'srv-1',
          type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          title: 'Done',
          body: 'ok',
          attachAlert: false,
        },
        { sendApnsLiveActivity: async () => {}, relayLiveActivityPush: async () => {} },
      );
      expect(silentEventRes).toEqual({ dispatched: 1, alertDelivered: false });

      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_other', projectName: 'App', label: 'OtherBrain', state: 'running', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const syntheticStartEventRes = await dispatchLiveActivityForPushEvent(
        mockDb as unknown as Database,
        env,
        {
          userId: 'user-direct-la-start-synthetic',
          serverId: 'srv-1',
          type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          title: 'Done',
          body: 'ok',
          attachAlert: false,
        },
        { sendApnsLiveActivity: async () => {}, relayLiveActivityPush: async () => {} },
      );
      expect(syntheticStartEventRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });

      mockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const alertedEventRes = await dispatchLiveActivityForPushEvent(
        mockDb as unknown as Database,
        env,
        {
          userId: 'user-direct-la-event-2',
          serverId: 'srv-1',
          type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          title: 'Done',
          body: 'ok',
          attachAlert: true,
        },
        { sendApnsLiveActivity: async () => {}, relayLiveActivityPush: async () => {} },
      );
      expect(alertedEventRes).toEqual({ dispatched: 1, alertDelivered: false });

      // Unused constant reference check not needed; verify FCM token stays non-iOS in filter
      expect(PUSH_PLATFORM_ANDROID_FCM).not.toBe(PUSH_PLATFORM_IOS);
    } finally {
      desktopSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('orders live_activity_tokens by updated_at DESC so newest token locale wins, while falling back if newest locale is null/blank', async () => {
    const sentLocales: Array<string | undefined> = [];
    const recordLocale = (payload: { aps: { 'content-state': { locale?: string } } }) => {
      sentLocales.push(payload.aps['content-state'].locale);
    };
    const transport = {
      sendApnsLiveActivity: async (_tok: string, _bundle: string, payload: { aps: { 'content-state': { locale?: string } } }) => {
        recordLocale(payload);
      },
      relayLiveActivityPush: async (_url: string, _tok: string, _bundle: string, payload: { aps: { 'content-state': { locale?: string } } }) => {
        recordLocale(payload);
      },
    };

    // Query includes ORDER BY la.updated_at DESC and prefers the newest row's locale over older rows.
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'zh-CN',
      },
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: 'b'.repeat(64),
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    await dispatchLiveActivityForUser(mockDb as unknown as Database, { DB: mockDb } as any, {
      userId: 'user-locale-order-1',
      transport,
    });
    const sql = mockDb.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/ORDER BY\s+la\.updated_at\s+DESC/i);
    expect(sentLocales).toEqual(['zh-CN']);

    // If the newest row has null/whitespace locale, fall back to the next newest non-empty locale.
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: 'c'.repeat(64),
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: null,
      },
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        token: 'd'.repeat(64),
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'ja',
      },
    ]);
    await dispatchLiveActivityForUser(mockDb as unknown as Database, { DB: mockDb } as any, {
      userId: 'user-locale-order-2',
      transport,
    });
    expect(sentLocales).toEqual(['zh-CN', 'ja']);
  });

  it('tracks startedAt, active tool.call summary, >5m recentText fallback, and strictly excludes incognito/automation/streaming details', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-tools';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { liveActivityPayload?: Record<string, unknown> };
      if (parsed.liveActivityPayload) relayedPayloads.push(parsed.liveActivityPayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: ['srv-bridge-tools'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-tools',
            user_id: 'user-bridge-tools',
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

    const bridge = WsBridge.get('srv-bridge-tools');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-bridge-tools' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-bridge-tools', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [
        { serverId: 'srv-bridge-tools', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_tool_brain', projectName: 'Alpha', label: 'Alpha', state: 'running', agentType: 'codex-sdk' },
      ],
      servers: [{ id: 'srv-bridge-tools', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-tools', token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));

      // 1) Initial session_list starts idle, then >5m historical prompt populates recentTextBySession fallback before turn resumes.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_tool_brain', project: 'Alpha', state: 'idle', agentType: 'codex-sdk' },
          { name: 'deck_tool_incog', project: 'Hidden', state: 'running', agentType: 'claude-code-sdk', incognito: true },
        ],
      }));
      const tenMinAgo = Date.now() - 10 * 60 * 1000;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-old-prompt',
          sessionId: 'deck_tool_brain',
          ts: tenMinAgo,
          seq: 1,
          epoch: 1,
          type: 'user.message',
          payload: { text: 'Investigate remote push regression' },
        },
      }));

      // Idle session has no startedAt, but retains fallback detail + detailKind from >5m ago.
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        name: 'deck_tool_brain',
        state: 'idle',
        detail: 'Investigate remote push regression',
        detailKind: 'user_prompt',
      });
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.startedAt).toBeUndefined();

      // 2) Transitioning to working sets startedAt and preserves it across permission sub-state.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_tool_brain', project: 'Alpha', state: 'running', agentType: 'codex-sdk' },
          { name: 'deck_tool_incog', project: 'Hidden', state: 'running', agentType: 'claude-code-sdk', incognito: true },
        ],
      }));
      const initialStartedAt = bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.startedAt;
      expect(typeof initialStartedAt).toBe('number');

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-perm-1',
          sessionId: 'deck_tool_brain',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'permission' },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.startedAt).toBe(initialStartedAt);

      // 3) tool.call events are ignored for Live Activity detail (must not displace user_prompt or schedule push).
      const beforeToolCount = relayedPayloads.length;
      const tTool = Date.now();
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-tool-1',
          sessionId: 'deck_tool_brain',
          ts: tTool,
          seq: 3,
          epoch: 1,
          type: 'tool.call',
          payload: {
            tool: 'Bash',
            input: {
              command: 'cd /home/k/.imcodes/worktrees/imcodes/repo && vitest run ' + 'x'.repeat(240),
              description: 'Run live activity suite',
            },
          },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-tool-2',
          sessionId: 'deck_tool_brain',
          ts: tTool + 10,
          seq: 4,
          epoch: 1,
          type: 'tool.call',
          payload: {
            tool: 'Read',
            input: { file_path: '/home/k/.imcodes/worktrees/imcodes/repo/secret.ts' },
          },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Investigate remote push regression',
        detailKind: 'user_prompt',
      });
      expect(relayedPayloads.length).toBe(beforeToolCount);

      // 4) Automation / streaming / incognito tool.call and messages must be ignored strictly.
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-tool-auto',
          sessionId: 'deck_tool_brain',
          ts: tTool + 20,
          seq: 5,
          epoch: 1,
          type: 'tool.call',
          payload: { tool: 'Bash', toolSummary: 'Automation cleanup', automation: true },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-incog-tool',
          sessionId: 'deck_tool_incog',
          ts: tTool + 30,
          seq: 6,
          epoch: 1,
          type: 'tool.call',
          payload: { tool: 'Bash', toolSummary: 'Incognito secret tool', incognito: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions.map((s) => s.name)).toEqual(['deck_tool_brain']);
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Investigate remote push regression',
        detailKind: 'user_prompt',
      });

      // 5) Newer non-streaming assistant.text supersedes user_prompt; idle clears startedAt.
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-reply-1',
          sessionId: 'deck_tool_brain',
          ts: tTool + 40,
          seq: 7,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Live Activity push verification passed', streaming: false },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.detail).toBe('Live Activity push verification passed');

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-idle-1',
          sessionId: 'deck_tool_brain',
          ts: tTool + 50,
          seq: 8,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'idle' },
        },
      }));
      const idleMain = bridge.getLiveActivitySessionsSnapshot().mainSessions[0];
      expect(idleMain?.startedAt).toBeUndefined();
      expect(idleMain?.detail).toBe('Live Activity push verification passed');
    } finally {
      daemonWs.close();
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('tracks user_prompt -> streaming reply transitions immediately and excludes streaming fragments from post-idle recentText fallback', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-stream-user';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { liveActivityPayload?: Record<string, unknown> };
      if (parsed.liveActivityPayload) relayedPayloads.push(parsed.liveActivityPayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: ['srv-bridge-su'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'zh-CN',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-su',
            user_id: 'user-bridge-su',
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

    const bridge = WsBridge.get('srv-bridge-su');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-bridge-su' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-bridge-su', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [
        { serverId: 'srv-bridge-su', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_su_brain', projectName: 'Alpha', label: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
      ],
      servers: [{ id: 'srv-bridge-su', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-su', token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));

      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_su_brain', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
          { name: 'deck_su_incog', project: 'Hidden', state: 'running', agentType: 'codex-sdk', incognito: true },
        ],
      }));

      // Step 1: user.message arrives first -> snapshot carries detailKind: 'user_prompt' and push formats 正在处理「...」
      const t0 = Date.now();
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-prompt',
          sessionId: 'deck_su_brain',
          ts: t0,
          seq: 1,
          epoch: 1,
          type: 'user.message',
          payload: { text: '排查为什么灵动岛消息未更新' },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: '排查为什么灵动岛消息未更新',
        detailKind: 'user_prompt',
        startedAt: expect.any(Number),
      });
      await vi.waitFor(() => {
        expect(relayedPayloads.length).toBeGreaterThan(0);
        const last = (relayedPayloads.at(-1)?.aps as Record<string, any> | undefined)?.['content-state'];
        expect(last?.activeItems?.[0]?.detail).toBeTruthy();
      });
      // Confirm buildLiveActivityProjection formats bridge's user_prompt snapshot entry cleanly
      const { buildLiveActivityProjection } = await import('../../shared/live-activity.js');
      const snapAtPrompt = bridge.getLiveActivitySessionsSnapshot();
      const promptProjection = buildLiveActivityProjection({
        visibleMainSessions: snapAtPrompt.mainSessions,
        subSessions: snapAtPrompt.subSessions,
        runningMain: snapAtPrompt.mainSessions,
        runningSubs: [],
        pendingQuestions: [],
      }, { locale: 'zh-CN' });
      expect(promptProjection.activeItems[0]?.detail).toBe('正在处理「排查为什么灵动岛消息未更新」');

      // Step 2: automation & incognito streaming fragments remain strictly excluded
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-auto-stream',
          sessionId: 'deck_su_brain',
          ts: t0 + 5,
          seq: 2,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Automation background fragment text', streaming: true, automation: true },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-incog-stream',
          sessionId: 'deck_su_incog',
          ts: t0 + 6,
          seq: 3,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Private incognito streaming fragment text', streaming: true, incognito: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions).toHaveLength(1);
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.detailKind).toBe('user_prompt');

      // Step 3: first streaming chunk >= 12 chars immediately transitions detailKind -> 'reply' and pushes immediately;
      // a rapid follow-up streaming chunk updates snapshot detail cleanly while respecting >=2500ms push throttle.
      const beforeStreamPushCount = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-stream-1',
          sessionId: 'deck_su_brain',
          ts: t0 + 10,
          seq: 4,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: '正在定位 bridge 状态同步问题', streaming: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: '正在定位 bridge 状态同步问题',
        detailKind: 'reply',
      });
      await vi.waitFor(() => expect(relayedPayloads.length).toBe(beforeStreamPushCount + 1));
      const lastStreamState = (relayedPayloads.at(-1)?.aps as Record<string, any>)['content-state'];
      expect(lastStreamState.activeItems[0].detail).toBe('正在定位 bridge 状态同步问题');

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-stream-2',
          sessionId: 'deck_su_brain',
          ts: t0 + 20,
          seq: 5,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: '正在定位 bridge 状态同步并补充测试验证', streaming: true },
        },
      }));
      await new Promise((r) => setTimeout(r, 35));
      expect(relayedPayloads.length).toBe(beforeStreamPushCount + 1);
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.detail).toBe('正在定位 bridge 状态同步并补充测试验证');

      // Step 4: on idle without a finalized assistant.text, streaming slot clears AND streaming chunk remains excluded from recentTextBySession fallback
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-su-idle',
          sessionId: 'deck_su_brain',
          ts: t0 + 30,
          seq: 6,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'idle' },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        state: 'idle',
        detail: '排查为什么灵动岛消息未更新',
        detailKind: 'user_prompt',
      });
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.startedAt).toBeUndefined();
    } finally {
      daemonWs.close();
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('rejects out-of-order late events, automation/incognito fallbacks, and massive historical exclusion eviction', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const serverToken = 'tok-bridge-hardening';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { liveActivityPayload?: Record<string, unknown> };
      if (parsed.liveActivityPayload) relayedPayloads.push(parsed.liveActivityPayload);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const bridgeDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-bridge-hard',
            user_id: 'user-bridge-hard',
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

    const bridge = WsBridge.get('srv-bridge-hard');
    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-bridge-hard', token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));

      const base = Date.now();
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_hard_brain', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
          { name: 'deck_priv_flip', project: 'Flip', state: 'idle', agentType: 'codex-sdk', incognito: true },
        ],
      }));

      // Private session gets messages while incognito, then flips back to public -> zero leaked detail!
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-priv-msg',
          sessionId: 'deck_priv_flip',
          ts: base,
          seq: 1,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Top secret text before flip', incognito: true },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_hard_brain', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
          { name: 'deck_priv_flip', project: 'Flip', state: 'running', agentType: 'codex-sdk' },
        ],
      }));
      const flipped = bridge.getLiveActivitySessionsSnapshot().mainSessions.find((s) => s.name === 'deck_priv_flip');
      expect(flipped?.detail).toBeUndefined();

      // Out-of-order late events must never overwrite or delete newer active-turn details:
      // prompt(base+1000) -> stream(base+3000) -> late user.message(base+2000) keeps stream
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-p1',
          sessionId: 'deck_hard_brain',
          ts: base + 1000,
          seq: 10,
          epoch: 1,
          type: 'user.message',
          payload: { text: 'Initial prompt message' },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-s3',
          sessionId: 'deck_hard_brain',
          ts: base + 3000,
          seq: 11,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Newer streaming response chunk already arrived', streaming: true },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-p2-late',
          sessionId: 'deck_hard_brain',
          ts: base + 2000,
          seq: 12,
          epoch: 1,
          type: 'user.message',
          payload: { text: 'Late stale prompt that must not win' },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Newer streaming response chunk already arrived',
        detailKind: 'reply',
      });

      // tool.call events are ignored for Live Activity detail (must not displace streaming/completed user or assistant text)
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-t4',
          sessionId: 'deck_hard_brain',
          ts: base + 4000,
          seq: 13,
          epoch: 1,
          type: 'tool.call',
          payload: { tool: 'Bash', toolSummary: 'Running migration script' },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-s35-late',
          sessionId: 'deck_hard_brain',
          ts: base + 2500,
          seq: 14,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Stale streaming fragment behind newer stream must still lose', streaming: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Newer streaming response chunk already arrived',
        detailKind: 'reply',
      });

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-f5',
          sessionId: 'deck_hard_brain',
          ts: base + 5000,
          seq: 15,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Final verified answer at 5000', streaming: false },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ord-t45-late',
          sessionId: 'deck_hard_brain',
          ts: base + 4500,
          seq: 16,
          epoch: 1,
          type: 'tool.call',
          payload: { tool: 'Edit', toolSummary: 'Late stale tool' },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Final verified answer at 5000',
        detailKind: 'reply',
      });

      // Massive late historical automation events (>10) on another session with a streaming-only recent row
      // must NEVER evict the streaming chunk's exclusion marker from recentTextBySession fallback!
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_evict_brain', project: 'Evict', state: 'idle', agentType: 'claude-code-sdk' },
        ],
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-eligible-base',
          sessionId: 'deck_evict_brain',
          ts: base + 6000,
          seq: 1,
          epoch: 1,
          type: 'user.message',
          payload: { text: 'Eligible user prompt before streaming' },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-retained-stream',
          sessionId: 'deck_evict_brain',
          ts: base + 7000,
          seq: 2,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Streaming chunk sitting inside retained recent rows', streaming: true },
        },
      }));
      for (let i = 0; i < 20; i++) {
        daemonWs.emit('message', JSON.stringify({
          type: TIMELINE_MESSAGES.EVENT,
          event: {
            eventId: `evt-old-auto-${i}`,
            sessionId: 'deck_evict_brain',
            ts: base + i,
            seq: 10 + i,
            epoch: 1,
            type: 'assistant.text',
            payload: { text: `Old automation line ${i}`, automation: true },
          },
        }));
      }
      // Evict nothing from recentTextBySession provenance: drop in-memory liveActivityCompletedTextBySession
      // to force resolveLiveActivityMainSessionDetail() onto recentTextBySession fallback!
      (bridge as any).liveActivityCompletedTextBySession.delete('deck_evict_brain');
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Eligible user prompt before streaming',
        detailKind: 'user_prompt',
      });
      // History backfill (getRecentTextForWatch) must preserve excluded provenance for streaming/automation rows
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_backfill_brain', project: 'Backfill', state: 'idle', agentType: 'claude-code-sdk' },
        ],
      }));
      const backfillSpy = vi.spyOn(bridge as any, 'requestTimelineHistory').mockResolvedValueOnce({
        events: [
          { eventId: 'evt-bf-1', sessionId: 'deck_backfill_brain', ts: base + 100, type: 'user.message', payload: { text: 'Original prompt from history' } },
          { eventId: 'evt-bf-auto', sessionId: 'deck_backfill_brain', ts: base + 200, type: 'assistant.text', payload: { text: 'Automation text from history', automation: true } },
          { eventId: 'evt-bf-stream', sessionId: 'deck_backfill_brain', ts: base + 300, type: 'assistant.text', payload: { text: 'Streaming fragment from history', streaming: true } },
        ],
      });
      await bridge.getRecentTextForWatch('deck_backfill_brain');
      backfillSpy.mockRestore();
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]).toMatchObject({
        detail: 'Original prompt from history',
        detailKind: 'user_prompt',
      });

      // Terminal fence + scoped automation session.state guard:
      // idle at base + 8000 blocks late pre-idle stream/tool; automation running state updates
      // session state without starting startedAt, and idle clears activeDispatchIds normally.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [
          { name: 'deck_hard_brain', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
        ],
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-reply',
          sessionId: 'deck_hard_brain',
          ts: base + 7900,
          seq: 19,
          epoch: 1,
          type: 'assistant.text',
          payload: { text: 'Turn answer before idle at 7900', streaming: false },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-idle',
          sessionId: 'deck_hard_brain',
          ts: base + 8000,
          seq: 20,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'idle' },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-late-tool',
          sessionId: 'deck_hard_brain',
          ts: base + 7950,
          seq: 21,
          epoch: 1,
          type: 'tool.call',
          payload: { tool: 'Bash', toolSummary: 'Pre-idle late tool' },
        },
      }));
      // Late pre-idle normal active session.state (running / permission) must NOT overwrite idle,
      // recreate startedAt, or schedule a push.
      const beforeLateStateCount = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-late-running',
          sessionId: 'deck_hard_brain',
          ts: base + 7960,
          seq: 21.1,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'running' },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-late-permission',
          sessionId: 'deck_hard_brain',
          ts: base + 7970,
          seq: 21.2,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'permission' },
        },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(relayedPayloads.length).toBe(beforeLateStateCount);
      const snapAfterLateActive = bridge.getLiveActivitySessionsSnapshot().mainSessions[0];
      expect(snapAfterLateActive?.state).toBe('idle');
      expect(snapAfterLateActive?.startedAt).toBeUndefined();
      expect(snapAfterLateActive?.detail).toBe('Turn answer before idle at 7900');

      const beforeAutoStateCount = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-auto-state-run',
          sessionId: 'deck_hard_brain',
          ts: base + 8100,
          seq: 22,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'running', automation: true },
        },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(relayedPayloads.length).toBe(beforeAutoStateCount);
      const snapAfterAuto = bridge.getLiveActivitySessionsSnapshot().mainSessions[0];
      expect(snapAfterAuto?.state).toBe('running');
      expect(snapAfterAuto?.startedAt).toBeUndefined();
      expect(snapAfterAuto?.detail).toBe('Turn answer before idle at 7900');

      (bridge as any).activeDispatchIds.set('deck_hard_brain', 'disp-1');
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-auto-state-idle',
          sessionId: 'deck_hard_brain',
          ts: base + 8200,
          seq: 23,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'idle', automation: true },
        },
      }));
      expect(bridge.getLiveActivitySessionsSnapshot().mainSessions[0]?.state).toBe('idle');
      expect((bridge as any).activeDispatchIds.has('deck_hard_brain')).toBe(false);

      // Genuinely newer real active session.state (ts >= 8000) resumes timer & pushes normally
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-fence-real-new-turn',
          sessionId: 'deck_hard_brain',
          ts: base + 8300,
          seq: 24,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'running' },
        },
      }));
      const snapNewTurn = bridge.getLiveActivitySessionsSnapshot().mainSessions[0];
      expect(snapNewTurn?.state).toBe('running');
      expect(typeof snapNewTurn?.startedAt).toBe('number');
    } finally {
      daemonWs.close();
      fetchSpy.mockRestore();
      resetLiveActivityPushForTesting();
    }
  });

  it('preserves featuredIndex in buildLiveActivityApnsPayload and fits 8 rich active items under 4096 bytes', () => {
    const eightItems = Array.from({ length: 8 }, (_, idx) => ({
      key: `task:srv-${idx}:tsk_${idx}`,
      label: `Task ${idx + 1}`,
      badge: 'cc',
      colorHex: '#7c3aed',
      state: idx === 0 ? ('waiting' as const) : ('running' as const),
      stage: idx === 0 ? ('blocked' as const) : ('working' as const),
      round: 1,
      startedAt: 1_700_000_000_000 + idx * 1000,
      detail: `Working on step ${idx + 1}`,
      taskId: `tsk_${idx}`,
      serverId: 'srv-1',
      sessionName: `deck_s_${idx}`,
    }));

    const payload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 7,
          waitingCount: 1,
          totalCount: 8,
          featuredIndex: 5.9,
          locale: 'zh-CN',
          activeItems: eightItems,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(payload.aps['content-state'].activeItems).toHaveLength(8);
    expect(payload.aps['content-state'].featuredIndex).toBe(5);
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);

    // Invalid / negative / NaN featuredIndex values are omitted; out-of-range wraps into activeItems bounds
    const negativePayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 2,
          waitingCount: 0,
          featuredIndex: -3,
          activeItems: eightItems.slice(0, 2),
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(negativePayload.aps['content-state'].featuredIndex).toBeUndefined();

    const wrappedPayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 3,
          waitingCount: 0,
          featuredIndex: 7,
          activeItems: eightItems.slice(0, 3),
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(wrappedPayload.aps['content-state'].featuredIndex).toBe(1);

    // Oversized 8-item detail trims tail cleanly and keeps payload <= 4096 bytes with valid featuredIndex
    const longDetail = '非常长的中文运行摘要和任务进展上下文需要截断适配APNs大小限制'.repeat(25);
    const oversizedEight = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 8,
          waitingCount: 0,
          totalCount: 12,
          featuredIndex: 7,
          activeLabel: '极长任务标题'.repeat(25),
          activeItems: eightItems.map((it) => ({ ...it, detail: longDetail, taskId: `tsk_${'x'.repeat(120)}` })),
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(oversizedEight), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    const remainingCount = oversizedEight.aps['content-state'].activeItems?.length ?? 0;
    if (remainingCount > 0) {
      expect(oversizedEight.aps['content-state'].featuredIndex).toBeLessThan(remainingCount);
    } else {
      expect(oversizedEight.aps['content-state'].featuredIndex).toBeUndefined();
    }
  });

  it('rotates featuredIndex cyclically on background updates, stops on mobile socket / idle / max ticks, and keeps single-item dedupe', async () => {
    _setLiveActivityRotationIntervalMsForTests(20);
    const env = {
      DB: mockDb,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
    } as any;

    let mobileActive = false;
    let sessionsCount = 3;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: Array.from({ length: sessionsCount }, (_, idx) => ({
            name: `deck_m_${idx}`,
            label: `Session ${idx + 1}`,
            agentType: 'claude-code-sdk',
            state: 'running',
            startedAt: 1_700_000_000_000 + idx,
          })),
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => mobileActive,
    });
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

    const sentStates: Array<{ event: string; featuredIndex?: number; itemCount: number }> = [];
    const transport = {
      sendApnsLiveActivity: vi.fn(async (_tok: string, _bundle: string, payload: any) => {
        const cs = payload.aps['content-state'];
        sentStates.push({
          event: payload.aps.event,
          featuredIndex: cs.featuredIndex,
          itemCount: cs.activeItems?.length ?? 0,
        });
      }),
      relayLiveActivityPush: vi.fn(async () => {}),
    };

    // Initial dispatch sets featuredIndex=0 and schedules background rotation timer
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-rotate',
      reason: 'state',
      transport,
    });

    // Wait long enough for several 20ms background rotation ticks (0 -> 1 -> 2 -> 0)
    await vi.waitFor(() => expect(sentStates.length).toBeGreaterThanOrEqual(4), { timeout: 1000 });
    expect(sentStates.slice(0, 4).map((s) => s.featuredIndex)).toEqual([0, 1, 2, 0]);

    // Connecting mobile socket stops further background rotation ticks cleanly
    mobileActive = true;
    const countWhenMobileConnected = sentStates.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(sentStates.length).toBe(countWhenMobileConnected);

    // Becoming idle sends 'end' (without featuredIndex) and keeps timers cleared
    mobileActive = false;
    sessionsCount = 0;
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-rotate',
      reason: 'state',
      transport,
    });
    expect(sentStates.at(-1)).toMatchObject({ event: 'end', featuredIndex: undefined, itemCount: 0 });
    const countAfterEnd = sentStates.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(sentStates.length).toBe(countAfterEnd);

    // Steady single-item updates still deduplicate cleanly (featuredIndex omitted)
    resetLiveActivityPushForTesting();
    _setLiveActivityRotationIntervalMsForTests(15);
    sentStates.length = 0;
    sessionsCount = 1;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_solo', label: 'Solo', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 }],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-solo', reason: 'state', transport });
    const dupRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-solo', reason: 'state', transport });
    expect(dupRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'unchanged' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sentStates).toEqual([{ event: 'update', featuredIndex: undefined, itemCount: 1 }]);

    // Bounded MAX_LIVE_ACTIVITY_ROTATION_TICKS (24): rotation halts cleanly after 24 ticks (1 initial + 24 ticks = 25 total)
    resetLiveActivityPushForTesting();
    _setLiveActivityRotationIntervalMsForTests(5);
    sentStates.length = 0;
    sessionsCount = 2;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_b1', label: 'B1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_b2', label: 'B2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, { userId: 'user-cap', reason: 'state', transport });
    await vi.waitFor(() => expect(sentStates.length).toBe(25), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 60));
    expect(sentStates.length).toBe(25);
  });

  it('triggers background handoff and rotation on last mobile disconnect without daemon events, and stays silent for desktop or additional mobile sockets', async () => {
    setLiveActivityDebounceMsForTesting(10);
    _setLiveActivityRotationIntervalMsForTests(20);
    const serverToken = 'tok-handoff-test';
    const userId = 'user-handoff';
    const serverId = 'srv-handoff';
    const updateToken = 'f1e2d3c4'.repeat(8);
    const calls = makeFakeHttp2Client(Array.from({ length: 12 }, () => ({ status: 200, body: '' })));
    const apnsEnv = {
      DB: undefined as unknown as Database,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    };

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            id: 'lat-handoff',
            user_id: userId,
            token: updateToken,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            activity_id: 'act-handoff',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: serverId,
            user_id: userId,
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
    apnsEnv.DB = bridgeDb as unknown as Database;

    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: serverId, name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [],
      servers: [{ id: serverId, name: 'Mac Studio', online: true }],
      stats: {
        h24: { completedCount: 0, avgDurationMs: null },
        h48: { completedCount: 0, avgDurationMs: null },
        w1: { completedCount: 0, avgDurationMs: null },
        m1: { completedCount: 0, avgDurationMs: null },
      },
      ts: Date.now(),
    });

    class MockSocket extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }

    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockSocket();
    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, apnsEnv as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: serverToken }));
    await new Promise((r) => setTimeout(r, 20));

    // Initial pre-connect daemon state sends initial update (featuredIndex: 0) with the same digest.
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_h1', project: 'Alpha', state: 'running', agentType: 'claude-code-sdk' },
        { name: 'deck_h2', project: 'Beta', state: 'running', agentType: 'codex-sdk' },
        { name: 'deck_h3', project: 'Gamma', state: 'running', agentType: 'gemini-cli' },
      ],
    }));
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1), { timeout: 1000 });
    expect((calls[0]!.body.aps as Record<string, unknown>).event).toBe('update');

    // Mobile connects -> rotation stops and mobile presence becomes active.
    const mobileWs1 = new MockSocket();
    const mobileWs2 = new MockSocket();
    const desktopWs = new MockSocket();
    bridge.handleBrowserConnection(mobileWs1 as never, userId, bridgeDb as never, true);
    bridge.handleBrowserConnection(desktopWs as never, userId, bridgeDb as never, false);
    await new Promise((r) => setTimeout(r, 40));
    const countAfterMobileConnect = calls.length;

    // Desktop disconnect while mobile is active -> NO handoff.
    desktopWs.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(countAfterMobileConnect);

    // Connect second mobile socket, close first -> second still online -> NO handoff.
    bridge.handleBrowserConnection(mobileWs2 as never, userId, bridgeDb as never, true);
    mobileWs1.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(WsBridge.hasActiveMobileSocketForUser(userId)).toBe(true);
    expect(calls.length).toBe(countAfterMobileConnect);

    // Close last mobile socket with zero new daemon events -> handoff sends update (featuredIndex: 0)
    // even though the pre-connect digest matched, then background rotation ticks 1 -> 2.
    calls.length = 0;
    mobileWs2.close();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3), { timeout: 1500 });
    const featuredSeq = calls.slice(0, 3).map((c) => {
      const aps = c.body.aps as Record<string, unknown>;
      const cs = aps['content-state'] as Record<string, unknown>;
      return { event: aps.event, featuredIndex: cs.featuredIndex };
    });
    expect(featuredSeq).toEqual([
      { event: 'update', featuredIndex: 0 },
      { event: 'update', featuredIndex: 1 },
      { event: 'update', featuredIndex: 2 },
    ]);

    // Mobile reconnects -> rotation halts cleanly with no further background ticks.
    const mobileWs3 = new MockSocket();
    bridge.handleBrowserConnection(mobileWs3 as never, userId, bridgeDb as never, true);
    const settledCount = calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.length).toBe(settledCount);
  });

  it('aborts in-flight rotation across async DB/transport boundaries when mobile reconnects or timers are cancelled', async () => {
    _setLiveActivityRotationIntervalMsForTests(5);
    const env = {
      DB: mockDb as unknown as Database,
      APNS_KEY: 'test-key',
      APNS_KEY_ID: 'key-id',
      APNS_TEAM_ID: 'team-id',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-async-cancel';
    let mobileActive = false;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_a1', label: 'A1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_a2', label: 'A2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => mobileActive,
    });

    // (a) Mobile reconnects while rotation DB query is in flight -> zero APNs sends, no timer re-armed.
    let resolveDbQuery!: (rows: unknown[]) => void;
    let dbQueryInFlight = false;
    mockDb.query.mockImplementation((sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        dbQueryInFlight = true;
        return new Promise((resolve) => {
          resolveDbQuery = resolve;
        });
      }
      return Promise.resolve([]);
    });
    const sendFn = vi.fn(async () => ({ ok: true as const, status: 200 }));
    const pendingRotation = dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: { sendApnsLiveActivity: sendFn },
    });
    await vi.waitFor(() => expect(dbQueryInFlight).toBe(true), { timeout: 500 });

    mobileActive = true;
    cancelLiveActivityRotationForUser(userId);
    resolveDbQuery([
      {
        id: 'lat-c1',
        user_id: userId,
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        activity_id: 'act-c1',
      },
    ]);
    const dbAbortRes = await pendingRotation;
    expect(dbAbortRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'rotation_cancelled' });
    expect(sendFn).not.toHaveBeenCalled();

    // (b) Epoch invalidated while first token sendApnsLiveActivity is in flight -> second token skipped & no timer re-armed.
    mobileActive = false;
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [
          {
            id: 'lat-t1',
            user_id: userId,
            token: '11111111'.repeat(8),
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            activity_id: 'act-t',
          },
          {
            id: 'lat-t2',
            user_id: userId,
            token: '22222222'.repeat(8),
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            activity_id: 'act-t',
          },
        ];
      }
      return [];
    });
    let resolveFirstSend!: (val: { ok: true; status: number }) => void;
    const sentTokens: string[] = [];
    const gatedTransport = {
      sendApnsLiveActivity: vi.fn((token: string) => {
        sentTokens.push(token);
        if (sentTokens.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstSend = resolve as unknown as (val: { ok: true; status: number }) => void;
          });
        }
        return Promise.resolve();
      }),
    };
    const inFlightRot = dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: gatedTransport,
    });
    await vi.waitFor(() => expect(sentTokens).toHaveLength(1), { timeout: 500 });
    cancelPendingLiveActivityTimers();
    resolveFirstSend({ ok: true, status: 200 });
    await inFlightRot;
    await new Promise((r) => setTimeout(r, 40));
    expect(sentTokens).toEqual(['11111111'.repeat(8)]);
  });

  it('never falls back to start or sends end on pure rotation when tokens are start-only/410 or remote servers lack local authority', async () => {
    _setLiveActivityRotationIntervalMsForTests(10);
    const env = {
      DB: mockDb as unknown as Database,
      APNS_KEY: 'test-key',
      APNS_KEY_ID: 'key-id',
      APNS_TEAM_ID: 'team-id',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-rot-safety';
    const ptsToken = '33333333'.repeat(8);
    const updateToken = '44444444'.repeat(8);

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_r1', label: 'R1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_r2', label: 'R2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    // (a) Start-only token during pure rotation -> MUST NOT send push_to_start 'start'.
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-pts',
          user_id: userId,
          token: ptsToken,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          activity_id: 'act-pts',
        }];
      }
      return [];
    });
    const sentEvents: string[] = [];
    const spyTransport = {
      sendApnsLiveActivity: vi.fn(async (_token: string, _bundleId: string, payload: Record<string, unknown>) => {
        const aps = payload.aps as Record<string, unknown>;
        sentEvents.push(String(aps.event));
      }),
    };
    const ptsOnlyRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: spyTransport,
    });
    expect(ptsOnlyRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'rotation_no_update_token' });
    expect(sentEvents).toEqual([]);

    // (b) All update tokens return 410 Unregistered during pure rotation with pts token present -> delete stale update, NEVER fall back to 'start'.
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [
          {
            id: 'lat-upd-410',
            user_id: userId,
            token: updateToken,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            activity_id: 'act-upd',
          },
          {
            id: 'lat-pts-2',
            user_id: userId,
            token: ptsToken,
            token_kind: 'push_to_start',
            bundle_id: 'com.im.codes',
            activity_id: 'act-pts',
          },
        ];
      }
      return [];
    });
    mockDb.execute.mockResolvedValue({ changes: 1 });
    const staleTransport = {
      sendApnsLiveActivity: vi.fn(async (_token: string, _bundleId: string, payload: Record<string, unknown>) => {
        const aps = payload.aps as Record<string, unknown>;
        sentEvents.push(String(aps.event));
        throw Object.assign(new Error('APNs 410: {"reason":"Unregistered"}'), { unregistered: true });
      }),
    };
    const goneRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: staleTransport,
    });
    expect(goneRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(mockDb.execute).toHaveBeenCalledWith(
      'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2',
      [userId, updateToken],
    );
    expect(sentEvents).toEqual(['update']);
    await new Promise((r) => setTimeout(r, 35));
    expect(sentEvents).toEqual(['update']);

    // (c) Multi-pod online server with 0 local bridges during rotation -> skips 'no_local_bridge_authority', NEVER emits 'end'.
    sentEvents.length = 0;
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-upd-pod',
          user_id: userId,
          token: updateToken,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          activity_id: 'act-upd',
        }];
      }
      return [];
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [],
      hasActiveMobileSocketForUser: () => false,
    });
    const noLocalRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: spyTransport,
    });
    expect(noLocalRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });
    expect(sentEvents).toEqual([]);

    // (d) Sub-sessions enabled + unobserved online remote server during rotation -> skips 'remote_bridge_unobservable', NEVER emits 'end'.
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [
        { server: { id: 'srv-1', name: 'Mac Studio', status: 'online' } },
        { server: { id: 'srv-remote', name: 'Remote Pod', status: 'online' } },
      ],
      earliestExpiresAt: null,
    });
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-upd-pod',
          user_id: userId,
          token: updateToken,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          activity_id: 'act-upd',
          push_enabled_server_ids: ['srv-1', 'srv-remote'],
          push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        }];
      }
      return [];
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [],
      servers: [
        { id: 'srv-1', name: 'Mac Studio', online: true },
        { id: 'srv-remote', name: 'Remote Pod', online: true },
      ],
      stats: {
        h24: { completedCount: 0, avgDurationMs: null },
        h48: { completedCount: 0, avgDurationMs: null },
        w1: { completedCount: 0, avgDurationMs: null },
        m1: { completedCount: 0, avgDurationMs: null },
      },
      ts: Date.now(),
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_r1', label: 'R1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_r2', label: 'R2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    const unobsRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: spyTransport,
    });
    expect(unobsRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'remote_bridge_unobservable' });
    expect(sentEvents).toEqual([]);

    // (e) Pure rotation tick when all local sessions become idle -> still delivers `end` (not self-aborted by !isMultiItemActive epoch bump).
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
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
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_r1', label: 'R1', agentType: 'claude-code-sdk', state: 'idle' },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    const idleRotRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: spyTransport,
    });
    expect(idleRotRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect(sentEvents).toEqual(['end']);
  });

  it('enforces multi-item, update-token, local-authority, and reconnect cancellation guards on pure handoff without hijacking real state or event dispatches', async () => {
    setLiveActivityDebounceMsForTesting(15);
    _setLiveActivityRotationIntervalMsForTests(15);
    const env = {
      DB: mockDb as unknown as Database,
      APNS_KEY: 'test-key',
      APNS_KEY_ID: 'key-id',
      APNS_TEAM_ID: 'team-id',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-handoff-guards';
    const ptsToken = '55555555'.repeat(8);
    const updateToken = '66666666'.repeat(8);
    let mobileActive = false;
    let sessionsCount = 2;

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: sessionsCount >= 2
            ? [
                { name: 'deck_g1', label: 'G1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
                { name: 'deck_g2', label: 'G2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
              ]
            : sessionsCount === 1
              ? [{ name: 'deck_g1', label: 'G1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 }]
              : [],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => mobileActive,
    });

    const sentEvents: string[] = [];
    const spyTransport = {
      sendApnsLiveActivity: vi.fn(async (_token: string, _bundleId: string, payload: Record<string, unknown>) => {
        const aps = payload.aps as Record<string, unknown>;
        sentEvents.push(String(aps.event));
      }),
    };

    // (a) Start-only token during pure handoff -> skips without sending push_to_start alert.
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-h-pts',
          user_id: userId,
          token: ptsToken,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          activity_id: 'act-h-pts',
        }];
      }
      return [];
    });
    const ptsHandoff = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'handoff',
      transport: spyTransport,
    });
    expect(ptsHandoff).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'handoff_no_update_token' });
    expect(sentEvents).toEqual([]);

    // (b) 410 update + pts during pure handoff -> deletes stale update, NEVER falls back to 'start'.
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [
          {
            id: 'lat-h-upd410',
            user_id: userId,
            token: updateToken,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            activity_id: 'act-h-upd',
          },
          {
            id: 'lat-h-pts2',
            user_id: userId,
            token: ptsToken,
            token_kind: 'push_to_start',
            bundle_id: 'com.im.codes',
            activity_id: 'act-h-pts',
          },
        ];
      }
      return [];
    });
    mockDb.execute.mockResolvedValue({ changes: 1 });
    const goneHandoff = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'handoff',
      transport: {
        sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
          sentEvents.push(String((payload.aps as Record<string, unknown>).event));
          throw Object.assign(new Error('APNs 410: {"reason":"Unregistered"}'), { unregistered: true });
        }),
      },
    });
    expect(goneHandoff).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentEvents).toEqual(['update']);

    // (c) Single-item session during pure handoff -> skips without sending update/end.
    sentEvents.length = 0;
    sessionsCount = 1;
    const singleHandoff = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'handoff',
      transport: spyTransport,
    });
    expect(singleHandoff).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'handoff_single_item' });
    expect(sentEvents).toEqual([]);

    // (d) No local bridge authority during pure handoff -> skips cleanly, NEVER sends end.
    sessionsCount = 0;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [],
      hasActiveMobileSocketForUser: () => false,
    });
    const noLocalHandoff = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'handoff',
      transport: spyTransport,
    });
    expect(noLocalHandoff).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });
    expect(sentEvents).toEqual([]);

    // (e) Mobile reconnects while pure handoff DB query is deferred -> aborts cleanly with zero APNs dispatch.
    sessionsCount = 2;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_g1', label: 'G1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_g2', label: 'G2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => mobileActive,
    });
    let resolveDb!: (rows: unknown[]) => void;
    let dbEntered = false;
    mockDb.query.mockImplementation((sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        dbEntered = true;
        return new Promise((resolve) => {
          resolveDb = resolve;
        });
      }
      return Promise.resolve([]);
    });
    const pendingHandoff = dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'handoff',
      transport: spyTransport,
    });
    await vi.waitFor(() => expect(dbEntered).toBe(true), { timeout: 500 });
    mobileActive = true;
    cancelLiveActivityRotationForUser(userId);
    resolveDb([{
      id: 'lat-h-deferred',
      user_id: userId,
      token: updateToken,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      activity_id: 'act-h-upd',
    }]);
    const abortedHandoff = await pendingHandoff;
    expect(abortedHandoff).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'rotation_cancelled' });
    expect(sentEvents).toEqual([]);

    // (f) Real pushEvent coalescing over pending handoff debounce keeps normal start semantics with pts-only token.
    mobileActive = false;
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-h-pts-real',
          user_id: userId,
          token: ptsToken,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          activity_id: 'act-h-pts',
        }];
      }
      return [];
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, env, userId, {
      reason: 'handoff',
      transport: spyTransport,
    });
    const eventRes = await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      env,
      {
        userId,
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Build Approval',
        body: 'Confirm step?',
        serverId: 'srv-1',
        data: { session: 'deck_g1' },
      },
      spyTransport,
    );
    expect(eventRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentEvents).toEqual([]);
  });

  it('prevents stale generation transport completion after reset from clobbering new generation digest or rotation timer', async () => {
    const env = {
      DB: mockDb as unknown as Database,
      APNS_KEY: 'test-key',
      APNS_KEY_ID: 'key-id',
      APNS_TEAM_ID: 'team-id',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-cross-gen';
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-cg',
          user_id: userId,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          activity_id: 'act-cg',
        }];
      }
      return [];
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_cg1', label: 'CG1', agentType: 'claude-code-sdk', state: 'running', startedAt: 1_700_000_000_000 },
            { name: 'deck_cg2', label: 'CG2', agentType: 'codex-sdk', state: 'running', startedAt: 1_700_000_001_000 },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    let resolveOldSend!: () => void;
    let oldSendInFlight = false;
    const oldTransport = {
      sendApnsLiveActivity: vi.fn(() => {
        oldSendInFlight = true;
        return new Promise<void>((resolve) => {
          resolveOldSend = resolve;
        });
      }),
    };
    const oldRotationPromise = dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'rotation',
      transport: oldTransport,
    });
    await vi.waitFor(() => expect(oldSendInFlight).toBe(true), { timeout: 500 });

    // Reset creates a brand new generation while old rotation transport is still pending.
    resetLiveActivityPushForTesting();
    _setLiveActivityRotationIntervalMsForTests(20);

    const newSentFeatured: Array<number | undefined> = [];
    const newTransport = {
      sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
        const cs = (payload.aps as Record<string, unknown>)['content-state'] as Record<string, unknown>;
        newSentFeatured.push(cs.featuredIndex as number | undefined);
      }),
    };
    const newInitial = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId,
      reason: 'state',
      transport: newTransport,
    });
    expect(newInitial).toEqual({ dispatched: 1, alertDelivered: false });
    expect(newSentFeatured).toEqual([0]);

    // Release stale transport -> must NOT cancel the new generation's rotation timer.
    resolveOldSend();
    const staleRes = await oldRotationPromise;
    expect(staleRes.dispatched).toBe(1);

    await vi.waitFor(() => expect(newSentFeatured.length).toBeGreaterThanOrEqual(2), { timeout: 1000 });
    expect(newSentFeatured.slice(0, 2)).toEqual([0, 1]);
  });

  it('promotes default 3-arg scheduleLiveActivityStateUpdate over pending handoff debounce so idle end and start-only start are never swallowed', async () => {
    setLiveActivityDebounceMsForTesting(15);
    const apnsCalls = makeFakeHttp2Client([
      { status: 200, body: '' },
      { status: 200, body: '' },
    ]);
    const apnsEnv = {
      DB: mockDb as unknown as Database,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-default-state-coalesce';
    let sessionState: 'running' | 'idle' = 'idle';

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            { name: 'deck_dc1', label: 'DC1', agentType: 'claude-code-sdk', state: sessionState },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    // (a) Pending handoff followed in same debounce window by default 3-arg state update when session is idle -> must deliver `end`.
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-dc-upd',
          user_id: userId,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          activity_id: 'act-dc-upd',
        }];
      }
      return [];
    });
    mockDb.execute.mockResolvedValue({ changes: 1 });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId, { reason: 'handoff' });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId);

    await vi.waitFor(() => expect(apnsCalls).toHaveLength(1), { timeout: 1000 });
    expect((apnsCalls[0]!.body.aps as Record<string, unknown>).event).toBe('end');

    // (b) Pending handoff followed in same debounce window by omitted-reason { transport } state update with start-only token -> must deliver `start`.
    sessionState = 'running';
    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-dc-pts',
          user_id: userId,
          token: '77777777'.repeat(8),
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          activity_id: 'act-dc-pts',
        }];
      }
      return [];
    });
    const sentEvents: string[] = [];
    const transport = {
      sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
        sentEvents.push(String((payload.aps as Record<string, unknown>).event));
      }),
    };
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId, { reason: 'handoff', transport });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId, { transport });

    await new Promise((r) => setTimeout(r, 80));
    expect(sentEvents).toEqual([]);
  });

  it('forwards and sanitizes completedCount in APNs Live Activity contentState without fabricating 0 when unavailable', async () => {
    // 1. Direct APNs payload sanitization: preserves 0 and floors valid floats; drops negative/NaN/Infinity/undefined
    expect((buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': { runningCount: 1, waitingCount: 0, completedCount: 0, updatedAt: 1_700_000_000_000 },
      },
    }).aps['content-state'] as Record<string, unknown>).completedCount).toBe(0);

    expect((buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': { runningCount: 1, waitingCount: 0, completedCount: 7.9, updatedAt: 1_700_000_000_000 },
      },
    }).aps['content-state'] as Record<string, unknown>).completedCount).toBe(7);

    for (const invalidCount of [-3, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const state = buildLiveActivityApnsPayload({
        aps: {
          timestamp: 1_700_000_000,
          event: 'update',
          'content-state': { runningCount: 1, waitingCount: 0, completedCount: invalidCount, updatedAt: 1_700_000_000_000 },
        },
      }).aps['content-state'] as Record<string, unknown>;
      expect('completedCount' in state).toBe(false);
    }

    // 2. End-to-end buildContentStateForUser -> APNs payload via scheduleLiveActivityStateUpdate
    setLiveActivityDebounceMsForTesting(15);
    const sentStates: Array<Record<string, unknown>> = [];
    const transport = {
      sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
        const aps = payload.aps as Record<string, unknown>;
        sentStates.push(aps['content-state'] as Record<string, unknown>);
      }),
    };
    const apnsEnv = {
      DB: mockDb as unknown as Database,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const userId = 'user-completed-count';

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_c1', label: 'C1', agentType: 'claude-code-sdk', state: 'running' }],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    mockDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM live_activity_tokens')) {
        return [{
          id: 'lat-cc-upd',
          user_id: userId,
          token: '88888888'.repeat(8),
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          activity_id: 'act-cc-upd',
        }];
      }
      return [];
    });
    mockDb.execute.mockResolvedValue({ changes: 1 });

    // (a) Snapshot provides stats.h24.completedCount = 9
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      servers: [{ id: 'srv-1', name: 'Server One', online: true }],
      brains: [],
      tasks: [],
      stats: { h24: { completedCount: 9, avgDurationMs: 5000 } },
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId, { transport });
    await vi.waitFor(() => expect(sentStates).toHaveLength(1), { timeout: 1000 });
    expect(sentStates[0]!.completedCount).toBe(9);

    // (b) Snapshot lookup fails (null) -> omits completedCount rather than fabricating 0
    listGlobalTaskSnapshotForUserMock.mockRejectedValueOnce(new Error('snapshot unavailable'));
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_c1', label: 'C1', agentType: 'claude-code-sdk', state: 'permission' }],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, userId, { transport });
    await vi.waitFor(() => expect(sentStates).toHaveLength(2), { timeout: 1000 });
    expect('completedCount' in sentStates[1]!).toBe(false);
  });

  it('includes serverName on activeItems, synthetic start alerts, APNs Live Activity budget shrinking, and ordinary push fallbackData', async () => {
    const env = {
      DB: mockDb as unknown as Database,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    } as any;

    // 1. Multi-server dispatch: populates item.serverName per server and appends serverName to synthetic start alert title
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [
        { server: { id: 'srv-mac', name: 'Mac Studio', status: 'online' }, scope: 'all' },
        { server: { id: 'srv-linux', name: 'Linux Build Box', status: 'online' }, scope: 'all' },
      ],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      servers: [
        { id: 'srv-mac', name: 'Mac Studio', online: true },
        { id: 'srv-linux', name: 'Linux Build Box', online: true },
      ],
      brains: [],
      tasks: [
        {
          serverId: 'srv-linux',
          taskId: 'tsk_srv_1',
          title: 'Build Release',
          status: 'working',
          round: 1,
          brainSession: 'deck_linux_brain',
        },
      ],
      stats: { h24: { completedCount: 2, avgDurationMs: 1000 } },
      ts: Date.now(),
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-mac',
          mainSessions: [
            { name: 'deck_mac_brain', label: 'Mac Brain', agentType: 'claude-code-sdk', state: 'permission', detail: 'Confirm deploy?' },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-mac', 'srv-linux'],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);

    const sentStartPayloads: Array<Record<string, any>> = [];
    const srvNameRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-srv-name',
      reason: 'start',
      transport: {
        sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
          sentStartPayloads.push(payload);
        }),
      },
    });
    expect(srvNameRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentStartPayloads).toHaveLength(0);

    // Silent update token still includes serverName on activeItems with no aps.alert
    resetLiveActivityPushForTesting();
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [{ server: { id: 'srv-mac', name: 'Mac Studio', status: 'online' }, scope: 'all' }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      servers: [{ id: 'srv-mac', name: 'Mac Studio', online: true }],
      brains: [],
      tasks: [],
      ts: Date.now(),
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-mac',
          mainSessions: [{ name: 'deck_dup', label: 'Mac Studio Deploy', agentType: 'claude-code-sdk', state: 'running' }],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-mac'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-srv-dup',
      transport: {
        sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
          sentStartPayloads.push(payload);
        }),
      },
    });
    expect(sentStartPayloads).toHaveLength(1);
    expect(sentStartPayloads[0]!.aps.alert).toBeUndefined();
    expect(sentStartPayloads[0]!.aps['content-state'].activeItems).toEqual([
      expect.objectContaining({ label: 'Mac Studio Deploy', serverId: 'srv-mac', serverName: 'Mac Studio' }),
    ]);

    // 2. APNs Live Activity budget truncates serverName (tail-first, >= 6 chars with ellipsis) after detail/urgentPrompt
    //    and NEVER deletes item.serverName; if even minimum-floor truncation still overflows, tail items pop while
    //    every retained item keeps its (truncated) serverName.
    const tightItems = Array.from({ length: 8 }, (_, idx) => ({
      label: `Task-${idx}-${'L'.repeat(38)}`,
      badge: 'cc',
      colorHex: '#7c3aed',
      state: 'running' as const,
      stage: 'working' as const,
      taskId: `tsk_${idx}_${'x'.repeat(120)}`,
      serverId: `srv_${idx}_${'y'.repeat(120)}`,
      serverName: idx === 7 ? '🚀EmojiServerLongNameHere12345' : idx === 6 ? 'Mac' : `Server-${idx}-${'N'.repeat(23)}`,
      sessionName: `deck_${idx}_${'z'.repeat(30)}`,
    }));
    const tightPayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 8,
          waitingCount: 0,
          activeItems: tightItems,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(tightPayload), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    const retainedTight = tightPayload.aps['content-state'].activeItems!;
    expect(retainedTight).toHaveLength(8);
    expect(retainedTight[0]!.serverName).toBe(`Server-0-${'N'.repeat(23)}`);
    expect(retainedTight[6]!.serverName).toBe('Mac');
    expect(retainedTight[7]!.serverName!.endsWith('…')).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(retainedTight[7]!.serverName!)).toBe(false);
    for (const item of retainedTight) {
      expect(typeof item.serverName).toBe('string');
      expect(Array.from(item.serverName!).length).toBeGreaterThanOrEqual(3);
    }

    // Even when 8 items STILL overflow after shrinking every serverName to its minimum floor, tail items pop
    // and every surviving item still retains a non-empty truncated serverName.
    const overflowItems = tightItems.map((it, idx) => ({
      ...it,
      serverName: `Server-${idx}-${'N'.repeat(23)}`,
      sessionName: `${it.sessionName}${'s'.repeat(80)}`,
    }));
    const overflowPayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 8,
          waitingCount: 0,
          activeItems: overflowItems,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(overflowPayload), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    const retainedOverflow = overflowPayload.aps['content-state'].activeItems!;
    expect(retainedOverflow.length).toBeGreaterThan(0);
    expect(retainedOverflow.length).toBeLessThan(8);
    for (const item of retainedOverflow) {
      expect(typeof item.serverName).toBe('string');
      expect(item.serverName!.length).toBeGreaterThanOrEqual(6);
      expect(item.serverName!.endsWith('…')).toBe(true);
    }

    // 3. Ordinary push Step 5 minimal fallbackData preserves serverName after type, serverId, session
    const oversizedMeta = {
      type: 'session.idle',
      serverId: 'srv-1',
      session: 'deck_main_1',
      serverName: 'Mac Studio',
      extraBlob: 'E'.repeat(4200),
    };
    const fallbackPush = buildApnsPayload({
      userId: 'user-fb',
      serverId: 'srv-1',
      title: 'Title',
      body: 'Body',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: oversizedMeta,
    });
    expect(Buffer.byteLength(JSON.stringify(fallbackPush), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(fallbackPush).toMatchObject({
      type: 'session.idle',
      serverId: 'srv-1',
      session: 'deck_main_1',
      serverName: 'Mac Studio',
    });
    expect('extraBlob' in fallbackPush).toBe(false);
  });

  it('keeps interactive ask.question APNs intact regardless of preserveIosTokenPushOnMobileForeground while keeping non-ask.question suppression', async () => {
    const env = {
      DB: mockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JWT_SIGNING_KEY: 'test-jwt-secret-key',
      SERVER_URL: 'https://app.im.codes',
    } as any;

    const http2Calls = makeFakeHttp2Client([
      { status: 200 }, // 1a. LA silent update (ask.question, preserve=true)
      { status: 200 }, // 1b. Regular iOS interactive APNs (ask.question, preserve=true)
      { status: 200 }, // 2a. LA silent update (ask.question, preserve=false)
      { status: 200 }, // 2b. Regular iOS interactive APNs (ask.question, preserve=false)
      { status: 200 }, // 3.  LA update w/ alert (task_complete, preserve=false -> regular iOS suppressed)
      { status: 200 }, // 4a. LA update w/ alert (task_complete, preserve=true)
      { status: 200 }, // 4b. Regular iOS APNs preserved (task_complete, preserve=true)
    ]);

    const { globalTaskHub } = await import('../src/services/global-task-hub.js');
    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);

    try {
      // 1. ask.question with preserveIosTokenPushOnMobileForeground: true -> silent LA update + interactive iOS APNs
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: '9'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-fg-preserve',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Approve deploy?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        preserveIosTokenPushOnMobileForeground: true,
        suppressDesktopPush: true,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_fg_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, env);

      expect(http2Calls).toHaveLength(2);
      const fgAskLa = http2Calls.slice(0, 2).find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const fgAskAlert = http2Calls.slice(0, 2).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((fgAskLa.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect((fgAskAlert.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION);
      expect((fgAskAlert.body.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
      expect((fgAskAlert.body.aps as Record<string, unknown>)['mutable-content']).toBe(1);
      expect(fgAskAlert.body.recommendedAnswer).toBe('Yes');
      expect(typeof fgAskAlert.body.replyAuth).toBe('string');
      expect(desktopSpy).not.toHaveBeenCalled();

      // 2. ask.question with preserveIosTokenPushOnMobileForeground: false (locked/background) -> silent LA update + interactive iOS APNs STILL sent
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'a'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 2 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-bg-ask-preserved',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Approve deploy?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        preserveIosTokenPushOnMobileForeground: false,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_bg_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, env);

      expect(http2Calls).toHaveLength(4);
      const bgAskLa = http2Calls.slice(2, 4).find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const bgAskAlert = http2Calls.slice(2, 4).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((bgAskLa.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect((bgAskAlert.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION);
      expect((bgAskAlert.body.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
      expect((bgAskAlert.body.aps as Record<string, unknown>)['mutable-content']).toBe(1);
      expect(bgAskAlert.body.recommendedAnswer).toBe('Yes');
      expect(typeof bgAskAlert.body.replyAuth).toBe('string');

      // 3. Non-ask.question (task_complete) with preserveIosTokenPushOnMobileForeground: false -> still suppresses duplicate regular iOS APNs
      // 3. Opted-in task_complete with preserveIosTokenPushOnMobileForeground: false -> LA stays silent, regular iOS APNs still delivers
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'b'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 2 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-bg-task-suppress',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Task complete',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        preserveIosTokenPushOnMobileForeground: false,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: 'session.idle',
        },
      }, env);

      expect(http2Calls).toHaveLength(6);
      const bgTaskLa = http2Calls.slice(4, 6).find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const bgTaskAlert = http2Calls.slice(4, 6).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((bgTaskLa.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(bgTaskLa.headers['apns-priority']).toBe('5');
      expect(bgTaskAlert.headers['apns-push-type']).toBe('alert');

      // 4. Opted-in task_complete with preserveIosTokenPushOnMobileForeground: true -> regular iOS APNs alongside silent LA update
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'c'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 3 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-fg-task-preserve',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Task complete',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        preserveIosTokenPushOnMobileForeground: true,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: 'session.idle',
        },
      }, env);

      expect(http2Calls).toHaveLength(8);
      const fgTaskLa = http2Calls.slice(6, 8).find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const fgTaskAlert = http2Calls.slice(6, 8).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((fgTaskLa.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(fgTaskLa.headers['apns-priority']).toBe('5');
      expect(fgTaskAlert.headers['apns-push-type']).toBe('alert');
    } finally {
      desktopSpy.mockRestore();
    }
  });

  it('delivers lock-screen interactive ask.question via relayPush->/api/push/relay, reply-only category, push_to_start, and LA-only alert fallback', async () => {
    const apnsKey = generateTestApnsKey();
    const centralEnv = {
      DB: mockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: apnsKey,
      APNS_BUNDLE_ID: 'com.im.codes',
      JWT_SIGNING_KEY: 'test-jwt-secret-key',
      SERVER_URL: 'https://app.im.codes',
    } as any;
    const selfHostedEnv = {
      DB: mockDb as unknown as Database,
      JWT_SIGNING_KEY: 'self-hosted-jwt-secret-key',
      SERVER_URL: 'https://self.example.com',
      PUSH_RELAY_URL: 'https://relay.example.com',
    } as any;

    const relayedBodies: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://relay.example.com/api/push/relay') {
        relayedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fcm-tok', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const http2Calls = makeFakeHttp2Client([
      { status: 200 }, // 1. Central /api/push/relay -> sendApns for relayed ask.question
      { status: 200 }, // 2a. Reply-only ask.question: silent LA update
      { status: 200 }, // 2b. Reply-only ask.question: regular iOS APNs (IMCODES_ASK_QUESTION_REPLY)
      { status: 200 }, // 3.  push_to_start + iOS token: ONLY regular iOS APNs (IMCODES_ASK_QUESTION), NO LA start!
      { status: 410, body: '{"reason":"Unregistered"}', matchPushType: APNS_PUSH_TYPE_LIVE_ACTIVITY, minCallCount: 4 }, // 3b-1a. stale update token returns 410 on production
      { status: 410, body: '{"reason":"Unregistered"}', matchPushType: APNS_PUSH_TYPE_LIVE_ACTIVITY, minCallCount: 4 }, // 3b-1b. stale update token returns 410 on sandbox (no push_to_start fallback!)
      { status: 200 }, // 3b-2. regular iOS APNs (IMCODES_ASK_QUESTION)
      { status: 200 }, // 4. LA-only user (0 regular iOS tokens): LA update w/ alert
      { status: 200 }, // 5. Android-only token + LA token: LA update w/ alert
    ]);

    const { globalTaskHub } = await import('../src/services/global-task-hub.js');
    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);
    const { pushRoutes } = await import('../src/routes/push.js');
    const relayApp = new Hono<{ Bindings: any }>();
    relayApp.route('/api/push', pushRoutes);

    try {
      // 1. Self-hosted relayPush -> POST /api/push/relay -> central sendApns for locked ask.question
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'd'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 5 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'zh-CN',
        }]);

      await dispatchPush({
        userId: 'user-relay-lock',
        serverId: 'srv-1',
        title: 'Home · Brain',
        body: '确认重启?\n推荐: 重启',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_relay_1',
          recommendedAnswer: 'restart',
          recommendedLabel: '重启',
        },
      }, selfHostedEnv);

      expect(relayedBodies).toHaveLength(2);
      const laRelay = relayedBodies.find((b) => b.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY)!;
      const apnsRelay = relayedBodies.find((b) => b.platform === PUSH_PLATFORM_IOS)!;
      expect(((laRelay.liveActivityPayload as Record<string, unknown>).aps as Record<string, unknown>).alert).toBeUndefined();
      expect((apnsRelay.data as Record<string, string>).recommendedAnswer).toBe('restart');
      expect((apnsRelay.data as Record<string, string>).serverOrigin).toBe('https://self.example.com');
      expect(typeof (apnsRelay.data as Record<string, string>).replyAuth).toBe('string');

      const relayRes = await relayApp.request('/api/push/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(apnsRelay),
      }, centralEnv);
      expect(relayRes.status).toBe(200);
      expect(http2Calls).toHaveLength(1);
      expect(http2Calls[0]!.headers['apns-push-type']).toBe('alert');
      expect((http2Calls[0]!.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION);
      expect((http2Calls[0]!.body.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
      expect((http2Calls[0]!.body.aps as Record<string, unknown>)['mutable-content']).toBe(1);
      expect(http2Calls[0]!.body.recommendedAnswer).toBe('restart');
      expect(http2Calls[0]!.body.replyAuth).toBe((apnsRelay.data as Record<string, string>).replyAuth);

      // 2. Reply-only ask.question (no recommendedAnswer) when locked with LA update token
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'e'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 6 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-reply-only-lock',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Which branch?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_reply_1',
        },
      }, centralEnv);

      expect(http2Calls).toHaveLength(3);
      const replyOnlyLa = http2Calls.slice(1, 3).find((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY)!;
      const replyOnlyAlert = http2Calls.slice(1, 3).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((replyOnlyLa.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect((replyOnlyAlert.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION_REPLY);
      expect((replyOnlyAlert.body.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
      expect(typeof replyOnlyAlert.body.replyAuth).toBe('string');

      // 3. push_to_start-only LA token + regular iOS token on locked ask.question -> suppresses LA start, sends ONLY interactive iOS APNs
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_proj_brain', projectName: 'App', label: 'Brain', state: 'running', agentType: 'claude-code-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      });
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'f'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 7 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-pts-ask-lock',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Deploy now?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_pts_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, centralEnv);

      expect(http2Calls).toHaveLength(4);
      expect(http2Calls[3]!.headers['apns-push-type']).toBe('alert');
      expect((http2Calls[3]!.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION);

      // 3b. All update tokens return 410 + push_to_start token present + regular iOS token on locked ask.question ->
      //     silent update attempted (deleted on 410), NO push_to_start fallback alert, interactive iOS APNs STILL fires!
      mockDb.execute.mockClear();
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: '1'.repeat(64),
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 8 }])
        .mockResolvedValueOnce([
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            token: VALID_TOKEN_160,
            token_kind: 'push_to_start',
            bundle_id: 'com.im.codes',
            locale: 'en',
          },
        ]);

      await dispatchPush({
        userId: 'user-pts-410-ask-lock',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Confirm after 410?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_pts_410_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, centralEnv);

      expect(http2Calls).toHaveLength(7);
      const pts410LaCalls = http2Calls.slice(4, 7).filter((c) => c.headers['apns-push-type'] === APNS_PUSH_TYPE_LIVE_ACTIVITY);
      expect(pts410LaCalls.map((c) => c.url)).toEqual([
        'https://api.push.apple.com',
        'https://api.sandbox.push.apple.com',
      ]);
      const pts410La = pts410LaCalls[0]!;
      const pts410Alert = http2Calls.slice(4, 7).find((c) => c.headers['apns-push-type'] === 'alert')!;
      expect((pts410La.body.aps as Record<string, unknown>).event).toBe('update');
      expect((pts410La.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(mockDb.execute).toHaveBeenCalledWith(
        'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2',
        ['user-pts-410-ask-lock', VALID_TOKEN_64],
      );
      expect((pts410Alert.body.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION);

      // 4. Live-Activity-only user (0 regular iOS tokens) still gets aps.alert on ask.question
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: null,
          platform: null,
          notification_types: null,
        }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-la-only-ask',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Confirm?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          toolUseId: 'toolu_la_only_1',
        },
      }, centralEnv);

      expect(http2Calls).toHaveLength(8);
      expect(http2Calls[7]!.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_LIVE_ACTIVITY);
      expect((http2Calls[7]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect(http2Calls[7]!.headers['apns-priority']).toBe('5');

      // 5. Android-only token + iOS LA token -> Live Activity stays silent (no aps.alert)
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'android-only-jpush-token',
          platform: PUSH_PLATFORM_ANDROID_JPUSH,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 9 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-android-plus-la',
        serverId: 'srv-1',
        title: 'Mac Studio · Brain',
        body: 'Confirm android+la?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          toolUseId: 'toolu_and_la_1',
        },
      }, centralEnv);

      expect(http2Calls).toHaveLength(9);
      expect(http2Calls[8]!.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_LIVE_ACTIVITY);
      expect((http2Calls[8]!.body.aps as Record<string, unknown>).alert).toBeUndefined();

      // 6. JPush-only credentials (no APNs credentials): relays silent LA update AND interactive iOS ask.question via same relay while delivering Android JPush locally
      relayedBodies.length = 0;
      fetchSpy.mockClear();
      const jpushOnlyEnv = {
        DB: mockDb as unknown as Database,
        JWT_SIGNING_KEY: 'jpush-host-jwt-secret',
        SERVER_URL: 'https://jpush-host.example.com',
        PUSH_RELAY_URL: 'https://relay.example.com',
        JPUSH_APP_KEY: 'jpush-app-key',
        JPUSH_MASTER_SECRET: 'jpush-master-secret',
      } as any;
      mockDb.query
        .mockResolvedValueOnce([
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: '2'.repeat(64),
            platform: PUSH_PLATFORM_IOS,
            notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: 'android-jpush-local-tok',
            platform: PUSH_PLATFORM_ANDROID_JPUSH,
            notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
        ])
        .mockResolvedValueOnce([{ badge_count: 10 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-jpush-no-apns',
        serverId: 'srv-1',
        title: 'CN · Brain',
        body: 'Confirm restart?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_jpush_no_apns_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, jpushOnlyEnv);

      expect(relayedBodies).toHaveLength(2);
      const jpushLaRelay = relayedBodies.find((b) => b.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY)!;
      const jpushIosRelay = relayedBodies.find((b) => b.platform === PUSH_PLATFORM_IOS)!;
      const jpushLaAps = (jpushLaRelay.liveActivityPayload as Record<string, unknown>).aps as Record<string, unknown>;
      expect(jpushLaAps.alert).toBeUndefined();
      expect((jpushLaAps['content-state'] as Record<string, unknown>).waitingCount).toBe(1);
      expect((jpushLaAps['content-state'] as Record<string, unknown>).urgentPrompt).toBe('Confirm restart? 推荐: Yes');
      expect((jpushIosRelay.data as Record<string, string>).recommendedAnswer).toBe('Yes');
      expect(typeof (jpushIosRelay.data as Record<string, string>).replyAuth).toBe('string');
      expect(fetchSpy.mock.calls.some(([input]) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return u.includes('jpush');
      })).toBe(true);

      // 7. FCM-only credentials (no APNs credentials): relays silent LA update AND interactive iOS ask.question via same relay while delivering Android FCM locally
      const { exportPKCS8, generateKeyPair } = await import('jose');
      const { resetFcmAuthCacheForTesting } = await import('../src/routes/push.js');
      resetFcmAuthCacheForTesting();
      const rsaPair = await generateKeyPair('RS256', { extractable: true });
      const fcmPrivateKey = await exportPKCS8(rsaPair.privateKey);
      relayedBodies.length = 0;
      fetchSpy.mockClear();
      const fcmOnlyEnv = {
        DB: mockDb as unknown as Database,
        JWT_SIGNING_KEY: 'fcm-host-jwt-secret',
        SERVER_URL: 'https://fcm-host.example.com',
        PUSH_RELAY_URL: 'https://relay.example.com',
        FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
          project_id: 'imcodes-test',
          client_email: 'firebase-adminsdk@example.iam.gserviceaccount.com',
          private_key: fcmPrivateKey,
        }),
        FCM_PROJECT_ID: 'imcodes-test',
      } as any;
      mockDb.query
        .mockResolvedValueOnce([
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: '3'.repeat(64),
            platform: PUSH_PLATFORM_IOS,
            notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
          {
            user_status: 'active',
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: true,
            token: 'android-fcm-local-tok',
            platform: PUSH_PLATFORM_ANDROID_FCM,
            notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          },
        ])
        .mockResolvedValueOnce([{ badge_count: 11 }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);

      await dispatchPush({
        userId: 'user-fcm-no-apns',
        serverId: 'srv-1',
        title: 'Global · Brain',
        body: 'Confirm deploy?\n推荐: Yes',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          interactive: '1',
          toolUseId: 'toolu_fcm_no_apns_1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
        },
      }, fcmOnlyEnv);

      expect(relayedBodies).toHaveLength(2);
      const fcmLaRelay = relayedBodies.find((b) => b.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY)!;
      const fcmIosRelay = relayedBodies.find((b) => b.platform === PUSH_PLATFORM_IOS)!;
      expect(((fcmLaRelay.liveActivityPayload as Record<string, unknown>).aps as Record<string, unknown>).alert).toBeUndefined();
      expect((fcmIosRelay.data as Record<string, string>).recommendedAnswer).toBe('Yes');
      expect(typeof (fcmIosRelay.data as Record<string, string>).replyAuth).toBe('string');
      expect(fetchSpy.mock.calls.some(([input]) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return u.includes('fcm.googleapis.com/v1/projects/imcodes-test/messages:send');
      })).toBe(true);
    } finally {
      desktopSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('keeps urgentPrompt undefined during rework tasks and audit rework pushes while still emitting urgentPrompt for real ask.question', async () => {
    const sentPayloads: Array<{ aps: Record<string, unknown> }> = [];
    const transport: LiveActivityTransport = {
      sendApnsLiveActivity: async (_env, _token, payload) => {
        sentPayloads.push({ aps: payload.aps as Record<string, unknown> });
        return { ok: true, status: 200 };
      },
      relayLiveActivityPush: async () => ({ ok: true, status: 200 }),
    };

    const allowedTypes = [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT];
    const startTokenRow = {
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: allowedTypes,
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'zh-CN',
    };
    const updateTokenRow = {
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: allowedTypes,
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'zh-CN',
    };
    const localMockDb = {
      query: vi.fn(async () => [updateTokenRow]),
      execute: vi.fn(async () => ({ rowCount: 1 })),
    };
    const env = {
      DB: localMockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JWT_SIGNING_KEY: 'test-jwt-secret-key',
      SERVER_URL: 'https://app.im.codes',
    } as any;

    const reworkSnapshot = {
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'Mac',
          serverOnline: true,
          projectName: 'App',
          brainSession: 'deck_cd_brain',
          taskId: 'tsk_rwk_apns',
          title: '修复解锁响应',
          status: 'rework',
          round: 2,
          liveSummary: '正在返工修复 P0 问题',
          lastAudit: { verb: 'REWORK', p0: 1, p1: 0, blocking: 'P0', summary: 'Found race' },
          isTerminal: false,
          needsAttention: false,
          startedAt: 1_700_000_000_000,
        },
      ],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'running', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    };

    // 1. Update token path during rework audit event -> content-state.urgentPrompt MUST be undefined.
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(reworkSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-rework-upd',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
        title: '修复解锁响应',
        body: 'Auditor returned REWORK (P0=1)',
        data: { serverId: 'srv-1', session: 'deck_cd_brain', type: 'task_pair.event' },
        attachAlert: true,
      },
      transport,
    );

    // 2. Push-to-start token path during rework -> startAlertState.urgentPrompt MUST be undefined.
    localMockDb.query.mockResolvedValueOnce([startTokenRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(reworkSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-rework-pts',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
        title: '修复解锁响应',
        body: 'Auditor returned REWORK (P0=1)',
        data: { serverId: 'srv-1', session: 'deck_cd_brain', type: 'task_pair.event' },
        attachAlert: true,
      },
      transport,
    );

    expect(sentPayloads).toHaveLength(1);
    const reworkUpdateState = sentPayloads[0]!.aps['content-state'] as Record<string, unknown>;
    expect(sentPayloads[0]!.aps.event).toBe('update');
    expect(sentPayloads[0]!.aps.alert).toBeUndefined();
    expect(reworkUpdateState.urgentPrompt).toBeUndefined();
    expect(reworkUpdateState.activeItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: 'tsk_rwk_apns',
          stage: 'rework',
          round: 2,
          detail: '正在返工修复 P0 问题',
        }),
      ]),
    );

    // 3. Real ask.question alongside rework MUST still populate urgentPrompt on silent update (and skip push_to_start).
    const askWithReworkSnapshot = {
      ...reworkSnapshot,
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'permission', agentType: 'codex-sdk' }],
    };
    localMockDb.query.mockResolvedValueOnce([updateTokenRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(askWithReworkSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-rework-upd',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Mac · Brain',
        body: 'Confirm database migration?',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    localMockDb.query.mockResolvedValueOnce([startTokenRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(askWithReworkSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-ask-pts',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Mac · Brain',
        body: 'Confirm database migration?',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    expect(sentPayloads).toHaveLength(2);
    const askUpdateState = sentPayloads[1]!.aps['content-state'] as Record<string, unknown>;
    expect(sentPayloads[1]!.aps.alert).toBeUndefined();
    expect(askUpdateState.urgentPrompt).toBe('Confirm database migration?');
  });

  it('never leaks task_pair_paused, session_error, or remote_desktop push bodies into urgentPrompt while preserving APNs alerts and existing real questions', async () => {
    const sentPayloads: Array<{ aps: Record<string, unknown> }> = [];
    const transport: LiveActivityTransport = {
      sendApnsLiveActivity: async (_env, _token, payload) => {
        sentPayloads.push({ aps: payload.aps as Record<string, unknown> });
        return { ok: true, status: 200 };
      },
      relayLiveActivityPush: async () => ({ ok: true, status: 200 }),
    };

    const allowedTypes = [
      ...DEFAULT_PUSH_NOTIFICATION_TYPES,
      PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
      PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
      PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
    ];
    const updateRow = {
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: allowedTypes,
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'zh-CN',
    };
    const startRow = {
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: allowedTypes,
      token: VALID_TOKEN_160,
      token_kind: 'push_to_start',
      bundle_id: 'com.im.codes',
      locale: 'zh-CN',
    };
    const localMockDb = {
      query: vi.fn(async () => [updateRow]),
      execute: vi.fn(async () => ({ rowCount: 1 })),
    };
    const env = {
      DB: localMockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JWT_SIGNING_KEY: 'test-jwt-secret-key',
      SERVER_URL: 'https://app.im.codes',
    } as any;

    const pausedSnapshot = {
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'Mac',
          serverOnline: true,
          projectName: 'App',
          brainSession: 'deck_cd_brain',
          taskId: 'tsk_pause_1',
          title: 'Paused Task',
          status: 'paused',
          round: 1,
          liveSummary: 'Waiting on dependency',
          isTerminal: false,
          needsAttention: false,
          startedAt: 1_700_000_000_000,
        },
      ],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'running', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    };

    // 1. Update token + push_to_start token on TASK_PAIR_PAUSED -> preserve alert, keep urgentPrompt undefined
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-pause-upd',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
        title: 'Task paused',
        body: 'Paused until upstream completes',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    localMockDb.query.mockResolvedValueOnce([startRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-pause-pts',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
        title: 'Task paused',
        body: 'Paused until upstream completes',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    // 2. SESSION_ERROR and REMOTE_DESKTOP pushes also keep alert intact without setting urgentPrompt
    localMockDb.query.mockResolvedValueOnce([updateRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-err-upd',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
        title: 'Session error',
        body: 'CLI exited with code 1',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    localMockDb.query.mockResolvedValueOnce([updateRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-rd-upd',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        title: 'Remote Desktop',
        body: 'Viewer connected',
        data: { serverId: 'srv-1' },
        attachAlert: true,
      },
      transport,
    );

    expect(sentPayloads).toHaveLength(3);
    for (const payload of sentPayloads) {
      const contentState = payload.aps['content-state'] as Record<string, unknown>;
      expect(contentState.urgentPrompt).toBeUndefined();
      expect(payload.aps.alert).toBeUndefined();
    }

    // 3. Real permission question alongside a TASK_PAIR_PAUSED push preserves the real question prompt instead of paused body
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [
            {
              name: 'deck_cd_brain',
              label: 'Brain',
              agentType: 'codex-sdk',
              state: 'permission',
              detail: 'Approve production push?',
              detailKind: 'user_prompt',
            },
          ],
          subSessions: [],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    const pausePlusQuestionSnapshot = {
      ...pausedSnapshot,
      brains: [
        {
          serverId: 'srv-1',
          serverName: 'Mac',
          serverOnline: true,
          sessionName: 'deck_cd_brain',
          projectName: 'App',
          label: 'Brain',
          state: 'permission',
          agentType: 'codex-sdk',
        },
      ],
    };
    localMockDb.query.mockResolvedValueOnce([updateRow]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausePlusQuestionSnapshot);
    await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-pause-plus-q',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
        title: 'Task paused',
        body: 'Paused until upstream completes',
        data: { serverId: 'srv-1', session: 'deck_cd_brain' },
        attachAlert: true,
      },
      transport,
    );

    expect(sentPayloads).toHaveLength(4);
    const mixedState = sentPayloads[3]!.aps['content-state'] as Record<string, unknown>;
    expect(mixedState.urgentPrompt).toBe('正在处理「Approve production push?」');
  });

  it('never leaks disabled or auto-created sub-session waiting_input push events into unresolvedWaitByServerSession or Live Activity alerts', async () => {
    const sentPayloads: Array<{ aps: Record<string, unknown> }> = [];
    const transport = {
      sendApnsLiveActivity: async (_tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        sentPayloads.push(payload);
      },
      relayLiveActivityPush: async (_url: string, _tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        sentPayloads.push(payload);
      },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const http2Calls = makeFakeHttp2Client([{ status: 200 }]);
    const localMockDb = { query: vi.fn(), queryOne: vi.fn(), execute: vi.fn().mockResolvedValue({ changes: 1 }) };
    const env = {
      DB: localMockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      JPUSH_APP_KEY: 'jpush-app-key',
      JPUSH_MASTER_SECRET: 'jpush-master-secret',
    } as any;

    try {
      resetLiveActivityPushForTesting();
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_cd_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'idle' }],
          subSessions: [],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      const idleSnapshot = {
        tasks: [],
        brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
        servers: [{ id: 'srv-1', name: 'Mac', online: true }],
        stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
        ts: Date.now(),
      };
      listGlobalTaskSnapshotForUserMock.mockResolvedValue(idleSnapshot);

      // 1. Sub-session WAITING_INPUT arrives via dispatchPush while subsession=OFF and live_activity_subsession=OFF:
      //    no regular mobile push, no Live Activity alert, and NO persistent entry recorded in unresolvedWaitByServerSession.
      localMockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: true,
          token: 'tok-disabled-sub',
          platform: PUSH_PLATFORM_ANDROID_JPUSH,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          push_token_notification_type_lists: [],
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'en',
        }]);
      await dispatchPush({
        userId: 'user-no-wait-leak',
        serverId: 'srv-1',
        title: 'Mac · Sub Worker',
        body: 'Leaked question?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: { serverId: 'srv-1', session: 'deck_sub_disabled', type: 'ask.question' },
      }, env);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(http2Calls).toHaveLength(1);
      expect((http2Calls[0]!.body.aps as Record<string, unknown>).alert).toBeUndefined();
      expect((http2Calls[0]!.body.aps as Record<string, unknown>)['content-state']).toMatchObject({
        waitingCount: 0,
        activeItems: [],
      });

      // 2. Also ensure auto-created pair sub-session WAITING_INPUT via direct dispatchLiveActivityForPushEvent
      //    does not record unresolvedWaitByServerSession even when live_activity_subsession IS enabled.
      localMockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      await dispatchLiveActivityForPushEvent(
        localMockDb as unknown as Database,
        env,
        {
          userId: 'user-no-wait-leak',
          serverId: 'srv-1',
          type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
          title: 'Mac · Auto Pair',
          body: 'Auto internal question?',
          data: { serverId: 'srv-1', session: 'deck_sub_pair_auto_leak' },
          attachAlert: false,
        },
        transport,
      );

      // 3. Subsequent state refresh with live_activity_subsession=ON (with running Main Brain so digest differs from 'end')
      //    proves unresolvedWaitByServerSession remained clean (waitingCount=0, no leaked sub-session urgentPrompt).
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [{
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_cd_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'running' }],
          subSessions: [],
        }],
        hasActiveMobileSocketForUser: () => false,
      });
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
        ...idleSnapshot,
        brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'running', agentType: 'codex-sdk' }],
      });
      localMockDb.query.mockResolvedValueOnce([{
        user_status: 'active',
        push_enabled_server_ids: ['srv-1'],
        push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        push_token_notification_type_lists: [],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      }]);
      const refreshRes = await dispatchLiveActivityForUser(localMockDb as unknown as Database, env, {
        userId: 'user-no-wait-leak',
        transport,
      });
      expect(refreshRes).toEqual({ dispatched: 1, alertDelivered: false });
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]!.aps.alert).toBeUndefined();
      expect(sentPayloads[0]!.aps['content-state']).toMatchObject({
        runningCount: 1,
        waitingCount: 0,
      });
      expect((sentPayloads[0]!.aps['content-state'] as Record<string, unknown>).urgentPrompt).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('connects real WsBridge for auto-created and manual sub-session ask.question + subsession.closed across opt-out and subsequent opt-in', async () => {
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(15);
    const serverId = 'srv-bridge-sub-lifecycle';
    const serverToken = 'tok-bridge-sub-life';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY && body.liveActivityPayload) {
        relayedPayloads.push(body.liveActivityPayload as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let currentPrefTypes: string[] = [...DEFAULT_PUSH_NOTIFICATION_TYPES];
    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: currentPrefTypes,
            has_live_activity_tokens: true,
            token: null,
            platform: null,
            notification_types: null,
          }];
        }
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: currentPrefTypes,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: serverId,
            user_id: 'user-bridge-sub-life',
            name: 'Mac',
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

    const bridge = WsBridge.get(serverId);
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-bridge-sub-life' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: serverId, name: 'Mac', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId, serverName: 'Mac', serverOnline: true, sessionName: 'deck_sublife_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: serverId, name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_sublife_brain', project: 'App', state: 'idle', agentType: 'codex-sdk' }],
      }));
      await new Promise((r) => setTimeout(r, 25));

      // Part A: Auto-created pair sub-session ask.question keeps bridge pendingQuestions (with suppressedAuto)
      // while live, does NOT write unresolvedWaitByServerSession, and never leaks on subsequent LA opt-in.
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'pair_auto_real',
        sessionType: 'codex-sdk',
        parentSession: 'deck_sublife_brain',
        label: 'Auto Pair',
        state: 'running',
        pairCreatedMetadata: { autoCreated: true, source: 'pair_create', createdBy: 'deck_sublife_brain', reason: 'explicit_create', createdAt: 1 },
      }));
      await new Promise((r) => setTimeout(r, 20));

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-auto-ask-real',
          sessionId: 'deck_sub_pair_auto_real',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-auto-1', questions: [{ question: 'Internal auto question?' }] },
        },
      }));
      await new Promise((r) => setTimeout(r, 40));

      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.find((q) => q.sessionName === 'deck_sub_pair_auto_real')).toMatchObject({
        sessionName: 'deck_sub_pair_auto_real',
        suppressedAuto: true,
      });

      // Even after closing auto sub-session (clearing bridge pendingQuestions), no orphaned wait exists in unresolvedWaitByServerSession.
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'pair_auto_real' }));
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_sublife_brain', project: 'App', state: 'running', agentType: 'codex-sdk' }],
      }));
      await vi.waitFor(() => {
        expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.find((q) => q.sessionName === 'deck_sub_pair_auto_real')).toBeUndefined();
      });
      currentPrefTypes = [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION];
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, {
        userId: 'user-bridge-sub-life',
      });
      await vi.waitFor(() => {
        expect(relayedPayloads.length).toBeGreaterThanOrEqual(1);
        const st = (relayedPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(st).toMatchObject({ runningCount: 1, waitingCount: 0 });
        expect(st.urgentPrompt).toBeUndefined();
      });

      // Part B: Manual sub-session ask.question hides under opt-out, works when opted in while open,
      // and subsession.closed clears BOTH bridge pendingQuestions and unresolvedWaitByServerSession + refreshes LA.
      currentPrefTypes = [...DEFAULT_PUSH_NOTIFICATION_TYPES];
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_sublife_brain', project: 'App', state: 'idle', agentType: 'codex-sdk' }],
      }));
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'manual_sub_real',
        sessionType: 'codex-sdk',
        parentSession: 'deck_sublife_brain',
        label: 'Manual Sub',
        state: 'running',
      }));
      await new Promise((r) => setTimeout(r, 20));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-manual-ask-real',
          sessionId: 'deck_sub_manual_sub_real',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-manual-1', questions: [{ question: 'Manual sub confirmation?' }] },
        },
      }));
      await new Promise((r) => setTimeout(r, 40));

      // Opt-out hides manual sub-session in Live Activity.
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, {
        userId: 'user-bridge-sub-life',
      });
      const optOutAps = relayedPayloads.at(-1)!.aps as Record<string, any>;
      expect(optOutAps['content-state'].waitingCount).toBe(0);
      expect(optOutAps.alert).toBeUndefined();

      // Opt-in while manual sub-session is open exposes its waiting prompt normally.
      currentPrefTypes = [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION];
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, {
        userId: 'user-bridge-sub-life',
      });
      const optInAps = relayedPayloads.at(-1)!.aps as Record<string, any>;
      expect(optInAps['content-state'].waitingCount).toBe(1);

      // Closing manual sub-session clears bridge pendingQuestions + unresolvedWaitByServerSession and refreshes LA to 0.
      const relayedBeforeClose = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'manual_sub_real' }));
      await vi.waitFor(() => {
        expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.find((q) => q.sessionName === 'deck_sub_manual_sub_real')).toBeUndefined();
        expect(relayedPayloads.length).toBeGreaterThan(relayedBeforeClose);
      });
      const afterCloseState = (relayedPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(afterCloseState.waitingCount).toBe(0);
      expect(afterCloseState.urgentPrompt).toBeUndefined();

      // Subsequent dispatchLiveActivityForUser with running Brain (new digest) confirms unresolvedWaitByServerSession stayed empty.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_sublife_brain', project: 'App', state: 'running', agentType: 'codex-sdk' }],
      }));
      await new Promise((r) => setTimeout(r, 20));
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, {
        userId: 'user-bridge-sub-life',
      });
      await vi.waitFor(() => {
        const latestState = (relayedPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(latestState).toMatchObject({ runningCount: 1, waitingCount: 0 });
        expect(latestState.urgentPrompt).toBeUndefined();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prevents delayed in-flight ask.question delivery from resurrecting waits after subsession.closed (even if DB write fails) or across same-ID reopen', async () => {
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(15);
    const serverId = 'srv-bridge-overlap-close';
    const serverToken = 'tok-bridge-overlap';
    const relayedPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY && body.liveActivityPayload) {
        relayedPayloads.push(body.liveActivityPayload as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let failSubCloseDb = false;
    const prefTypes = [
      ...DEFAULT_PUSH_NOTIFICATION_TYPES,
      PUSH_NOTIFICATION_TYPE_SUBSESSION,
      PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
    ];
    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: prefTypes,
            has_live_activity_tokens: true,
            token: null,
            platform: null,
            notification_types: null,
          }];
        }
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: prefTypes,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: serverId,
            user_id: 'user-overlap-close',
            name: 'Mac',
            token_hash: sha256Hex(serverToken),
            owner_status: 'active',
            node_role: 'full',
            revoked_at: null,
          };
        }
        return null;
      }),
      execute: vi.fn(async (sql: string) => {
        if (failSubCloseDb && sql.includes('UPDATE sub_sessions SET closed_at')) {
          throw new Error('injected close DB failure');
        }
        return { changes: 1 };
      }),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };

    const bridge = WsBridge.get(serverId);
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (
        uid === 'user-overlap-close' && bridge.isAuthenticated
          ? [bridge.getLiveActivitySessionsSnapshot()]
          : []
      ),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: serverId, name: 'Mac', status: 'online' } }],
      earliestExpiresAt: null,
    });

    const idleSnapshot = {
      tasks: [],
      brains: [{ serverId, serverName: 'Mac', serverOnline: true, sessionName: 'deck_ovl_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: serverId, name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    };
    listGlobalTaskSnapshotForUserMock.mockResolvedValue(idleSnapshot);

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = { DB: bridgeDb, PUSH_RELAY_URL: 'https://relay.example.test' } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_ovl_brain', project: 'App', state: 'idle', agentType: 'codex-sdk' }],
      }));
      await new Promise((r) => setTimeout(r, 25));

      // Case 1: Pause listGlobalTaskSnapshotForUser mid-delivery, close sub-session WITH DB failure,
      // then resume snapshot -> delayed push MUST NOT resurrect wait or emit stale alert.
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'overlap_1',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ovl_brain',
        label: 'Overlap Sub',
        state: 'running',
      }));
      await new Promise((r) => setTimeout(r, 20));

      let snapshotStartedResolve!: () => void;
      const snapshotStarted = new Promise<void>((r) => { snapshotStartedResolve = r; });
      let resolvePausedSnapshot!: (snap: typeof idleSnapshot) => void;
      const pausedSnapshotPromise = new Promise<typeof idleSnapshot>((r) => { resolvePausedSnapshot = r; });
      listGlobalTaskSnapshotForUserMock.mockImplementationOnce(async () => {
        snapshotStartedResolve();
        return pausedSnapshotPromise;
      });

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-overlap-1',
          sessionId: 'deck_sub_overlap_1',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-ovl-1', questions: [{ question: 'Delayed closed question?' }] },
        },
      }));
      await snapshotStarted;

      // Close while pushEvent is awaiting listGlobalTaskSnapshotForUser AND make UPDATE sub_sessions fail.
      failSubCloseDb = true;
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'overlap_1' }));
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.find((q) => q.sessionName === 'deck_sub_overlap_1')).toBeUndefined();
      expect(bridge.getLiveActivitySessionsSnapshot().subSessions.find((s) => s.sessionName === 'deck_sub_overlap_1')).toBeUndefined();

      // Resume the delayed ask.question snapshot and settle queued dispatch/debounce.
      resolvePausedSnapshot(idleSnapshot);
      await new Promise((r) => setTimeout(r, 60));
      failSubCloseDb = false;

      // Switch Brain to running (fresh digest) and verify zero resurrected wait or stale prompt/alert.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_ovl_brain', project: 'App', state: 'running', agentType: 'codex-sdk' }],
      }));
      await vi.waitFor(() => {
        const lastAps = relayedPayloads.at(-1)?.aps as Record<string, any> | undefined;
        expect(lastAps?.['content-state']).toMatchObject({ runningCount: 1, waitingCount: 0 });
        expect(lastAps?.['content-state']?.urgentPrompt).toBeUndefined();
        expect(lastAps?.alert).toBeUndefined();
      });

      // Case 2: Same-ID reopen while old ask.question is paused on listGlobalTaskSnapshotForUser.
      // Old delayed push has evt:evt-reopen-old != current evt:evt-reopen-new and MUST be discarded cleanly.
      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_ovl_brain', project: 'App', state: 'idle', agentType: 'codex-sdk' }],
      }));
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'reopen_same_id',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ovl_brain',
        label: 'Reopen Sub',
        state: 'running',
      }));
      await new Promise((r) => setTimeout(r, 20));

      let oldSnapStartedResolve!: () => void;
      const oldSnapStarted = new Promise<void>((r) => { oldSnapStartedResolve = r; });
      let resolveOldSnap!: (snap: typeof idleSnapshot) => void;
      const oldSnapPromise = new Promise<typeof idleSnapshot>((r) => { resolveOldSnap = r; });
      listGlobalTaskSnapshotForUserMock.mockImplementationOnce(async () => {
        oldSnapStartedResolve();
        return oldSnapPromise;
      });

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-reopen-old',
          sessionId: 'deck_sub_reopen_same_id',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-reopen-old', questions: [{ question: 'Stale old prompt?' }] },
        },
      }));
      await oldSnapStarted;

      // Close + reopen same ID + emit NEW ask.question while old ask.question is serialized/awaiting.
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'reopen_same_id' }));
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'reopen_same_id',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ovl_brain',
        label: 'Reopen Sub',
        state: 'running',
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-reopen-new',
          sessionId: 'deck_sub_reopen_same_id',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-reopen-new', questions: [{ question: 'Fresh new prompt?' }] },
        },
      }));

      // Release old snapshot so serialized queue advances to new ask.question.
      resolveOldSnap(idleSnapshot);
      await vi.waitFor(() => {
        const prompts = relayedPayloads.map((p) => (p.aps as Record<string, any>)?.['content-state']?.urgentPrompt);
        expect(prompts).toContain('Fresh new prompt?');
      });
      const alertsSent = relayedPayloads
        .map((p) => (p.aps as Record<string, any>)?.alert?.body)
        .filter(Boolean);
      expect(alertsSent).toEqual([]);

      // Case 3: Sub-session closes AND daemon disconnects while ask.question is paused on listGlobalTaskSnapshotForUser.
      // Production bridgeProvider skips unauthenticated bridges (localBridgeServerIds.has(qServerId) === false);
      // bridge-origin push MUST still fail closed without resurrecting unresolvedWaitByServerSession or emitting stale prompt.
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'reopen_same_id' }));
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'disconnect_close_id',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ovl_brain',
        label: 'Disconnect Sub',
        state: 'running',
      }));
      await new Promise((r) => setTimeout(r, 20));

      let discSnapStartedResolve!: () => void;
      const discSnapStarted = new Promise<void>((r) => { discSnapStartedResolve = r; });
      let resolveDiscSnap!: (snap: typeof idleSnapshot) => void;
      const discSnapPromise = new Promise<typeof idleSnapshot>((r) => { resolveDiscSnap = r; });
      listGlobalTaskSnapshotForUserMock.mockImplementationOnce(async () => {
        discSnapStartedResolve();
        return discSnapPromise;
      });

      const relayedBeforeDisc = relayedPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-disc-close',
          sessionId: 'deck_sub_disconnect_close_id',
          ts: Date.now(),
          seq: 4,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-disc-close', questions: [{ question: 'Disconnect after close prompt?' }] },
        },
      }));
      await discSnapStarted;

      // Close sub-session, then disconnect daemon socket while snapshot await is still pending.
      daemonWs.emit('message', JSON.stringify({ type: 'subsession.closed', id: 'disconnect_close_id' }));
      daemonWs.close();
      expect((bridge as any).isAuthenticated).toBe(false);

      resolveDiscSnap(idleSnapshot);
      await new Promise((r) => setTimeout(r, 60));

      expect(clearPendingLiveActivityWait(serverId, 'deck_sub_disconnect_close_id')).toBe(false);
      const alertsAfterDisc = relayedPayloads
        .slice(relayedBeforeDisc)
        .map((p) => (p.aps as Record<string, any>)?.alert?.body)
        .filter(Boolean);
      expect(alertsAfterDisc).not.toContain('Disconnect after close prompt?');
      const promptsAfterDisc = relayedPayloads
        .slice(relayedBeforeDisc)
        .map((p) => (p.aps as Record<string, any>)?.['content-state']?.urgentPrompt)
        .filter(Boolean);
      expect(promptsAfterDisc).not.toContain('Disconnect after close prompt?');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never counts awaiting_brain_decision or task-pair blocked/needs_input in waitingCount or Live Activity alerts while real ask.question keeps notifying', async () => {
    const sentPayloads: Array<{ aps: Record<string, unknown> }> = [];
    const transport = {
      sendApnsLiveActivity: async (_tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        sentPayloads.push(payload);
      },
      relayLiveActivityPush: async (_url: string, _tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        sentPayloads.push(payload);
      },
    };
    const localMockDb = {
      query: vi.fn(async () => [
        { user_status: 'active', push_enabled_server_ids: ['srv-1'], token: VALID_TOKEN_64, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'zh-CN' },
      ]),
      execute: vi.fn(async () => ({ rowCount: 1 })),
    };
    const env = {
      DB: localMockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
    } as any;

    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [
        { serverId: 'srv-1', taskId: 'tsk_dec_1', title: 'Awaiting Brain', status: 'awaiting_brain_decision', needsAttention: true, isTerminal: false, startedAt: 1_700_000_000_000 },
        { serverId: 'srv-1', taskId: 'tsk_blk_1', title: 'Internal Blocked', status: 'blocked', flags: ['blocked'], needsAttention: true, isTerminal: false, startedAt: 1_700_000_001_000 },
        { serverId: 'srv-1', taskId: 'tsk_ni_1', title: 'Internal Input', status: 'needs_input', flags: ['needs_input'], needsAttention: true, isTerminal: false, startedAt: 1_700_000_002_000 },
      ],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const internalRes = await dispatchLiveActivityForUser(localMockDb as unknown as Database, env, {
      userId: 'user-brain-silent',
      transport,
    });
    expect(internalRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect(sentPayloads).toHaveLength(1);
    const silentAps = sentPayloads[0]!.aps as Record<string, any>;
    expect(silentAps.alert).toBeUndefined();
    expect(silentAps['content-state'].waitingCount).toBe(0);
    expect(silentAps['content-state'].runningCount).toBe(3);
    expect(silentAps['content-state'].urgentPrompt).toBeUndefined();

    // Real user ask.question in the same environment still delivers APNs alert + waitingCount=1 + urgentPrompt
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [
        { serverId: 'srv-1', taskId: 'tsk_dec_1', title: 'Awaiting Brain', status: 'awaiting_brain_decision', needsAttention: true, isTerminal: false, startedAt: 1_700_000_000_000 },
      ],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'permission', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    const askRes = await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-brain-real-ask',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Mac · Brain',
        body: 'Approve production deploy?',
        data: { serverId: 'srv-1', session: 'deck_cd_brain', type: 'ask.question' },
        attachAlert: true,
      },
      transport,
    );
    expect(askRes).toEqual({ dispatched: 1, alertDelivered: false });
    const askAps = sentPayloads[1]!.aps as Record<string, any>;
    expect(askAps.alert).toBeUndefined();
    expect(askAps['content-state'].waitingCount).toBe(1);
    expect(askAps['content-state'].urgentPrompt).toBe('Approve production deploy?');
  });

  it('P0-1: blocks push_to_start alerts and 410-fallback when only internal/rework tasks exist or update comes from internal sync, while keeping real running/ask starts', async () => {
    setLiveActivityDebounceMsForTesting(5);
    const sentPayloads: Array<{ aps: Record<string, unknown> }> = [];
    let forceUpdate410 = false;
    const transport = {
      sendApnsLiveActivity: async (tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        if (forceUpdate410 && tok === VALID_TOKEN_64) {
          throw Object.assign(new Error('APNs 410: Unregistered'), { unregistered: true });
        }
        sentPayloads.push(payload);
      },
      relayLiveActivityPush: async (_url: string, tok: string, _bundle: string, payload: { aps: Record<string, unknown> }) => {
        if (forceUpdate410 && tok === VALID_TOKEN_64) {
          throw Object.assign(new Error('APNs 410: Unregistered'), { unregistered: true });
        }
        sentPayloads.push(payload);
      },
    };
    const localMockDb = {
      query: vi.fn(async () => [
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'en',
        },
      ]),
      execute: vi.fn(async () => ({ rowCount: 1 })),
    };
    const env = {
      DB: localMockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
    } as any;

    const internalOnlySnapshot = {
      tasks: [
        { serverId: 'srv-1', taskId: 'tsk_dec_pts', title: 'Awaiting Brain', status: 'awaiting_brain_decision', needsAttention: true, isTerminal: false, startedAt: 1_700_000_000_000 },
        { serverId: 'srv-1', taskId: 'tsk_blk_pts', title: 'Internal Blocked', status: 'blocked', flags: ['blocked'], needsAttention: true, isTerminal: false, startedAt: 1_700_000_001_000 },
        { serverId: 'srv-1', taskId: 'tsk_ni_pts', title: 'Internal Input', status: 'needs_input', flags: ['needs_input'], needsAttention: true, isTerminal: false, startedAt: 1_700_000_002_000 },
        { serverId: 'srv-1', taskId: 'tsk_rwk_pts', title: 'Internal Rework', status: 'rework', isTerminal: false, startedAt: 1_700_000_003_000 },
        { serverId: 'srv-1', taskId: 'tsk_wrk_blk', title: 'Flagged Working', status: 'working', flags: ['blocked'], isTerminal: false, startedAt: 1_700_000_004_000 },
      ],
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-1', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    };

    // 1. push_to_start-only token + idle main + only internal/rework tasks -> MUST NOT send start alert
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(internalOnlySnapshot);
    const ptsOnlyRes = await dispatchLiveActivityForUser(localMockDb as unknown as Database, env, {
      userId: 'user-pts-internal-1',
      transport,
    });
    expect(ptsOnlyRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads).toHaveLength(0);

    // 2. All update tokens 410 + push_to_start fallback present -> MUST NOT fall back to push_to_start when only internal/rework tasks exist
    forceUpdate410 = true;
    localMockDb.query.mockResolvedValueOnce([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES, token: VALID_TOKEN_64, token_kind: 'update', bundle_id: 'com.im.codes', locale: 'en' },
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES, token: VALID_TOKEN_160, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(internalOnlySnapshot);
    const fallback410Res = await dispatchLiveActivityForUser(localMockDb as unknown as Database, env, {
      userId: 'user-pts-internal-410',
      transport,
    });
    expect(fallback410Res).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads).toHaveLength(0);
    forceUpdate410 = false;

    // 3. reason='internal' (e.g. fleet_snapshot / task_pair.event summary sync) even with normal working task -> NEVER sends push_to_start, ONLY updates live update tokens
    localMockDb.query.mockResolvedValueOnce([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES, token: VALID_TOKEN_160, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      ...internalOnlySnapshot,
      tasks: [
        ...internalOnlySnapshot.tasks,
        { serverId: 'srv-1', taskId: 'tsk_normal_work', title: 'Normal Work', status: 'working', isTerminal: false, startedAt: 1_700_000_005_000 },
      ],
    });
    const internalSyncPtsRes = await dispatchLiveActivityForUser(localMockDb as unknown as Database, env, {
      userId: 'user-internal-reason-pts',
      reason: 'internal',
      transport,
    });
    expect(internalSyncPtsRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'internal_no_update_token' });
    expect(sentPayloads).toHaveLength(0);

    // 4. Even real running main session + real ask.question MUST NOT fire push_to_start (regular APNs handles ask.question alert)
    localMockDb.query.mockResolvedValueOnce([
      { user_status: 'active', push_enabled_server_ids: ['srv-1'], push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES, token: VALID_TOKEN_160, token_kind: 'push_to_start', bundle_id: 'com.im.codes', locale: 'en' },
    ]);
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      ...internalOnlySnapshot,
      brains: [{ serverId: 'srv-1', serverName: 'Mac', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'App', label: 'Main Brain', state: 'permission', agentType: 'codex-sdk' }],
    });
    const realAskPtsRes = await dispatchLiveActivityForPushEvent(
      localMockDb as unknown as Database,
      env,
      {
        userId: 'user-real-ask-pts',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Mac · Main Brain',
        body: 'Confirm rollout?',
        data: { serverId: 'srv-1', session: 'deck_cd_brain', type: 'ask.question' },
        attachAlert: true,
      },
      transport,
    );
    expect(realAskPtsRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads).toHaveLength(0);
  });

  it('P0-2 & P0-3: suppresses live auto-created and reused active task-pair sub-session ask.question/permission even with live_activity_subsession=true while keeping Brain prompts and post-close manual sub prompts', async () => {
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(5);
    const serverId = 'srv-bridge-pair-suppress';
    const serverToken = 'tok-bridge-pair-suppress';
    const relayedLaPayloads: Array<Record<string, unknown>> = [];
    const fetchPushPayloads: Array<Record<string, unknown>> = [];
    const userPrefTypes = [
      ...DEFAULT_PUSH_NOTIFICATION_TYPES,
      PUSH_NOTIFICATION_TYPE_SUBSESSION,
      PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
    ];

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (urlStr.includes('/api/push/relay')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { liveActivityPayload?: Record<string, unknown> };
        if (parsed.liveActivityPayload) relayedLaPayloads.push(parsed.liveActivityPayload);
      } else {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fetchPushPayloads.push(parsed);
      }
      return new Response(JSON.stringify({ ok: true, sendno: '1', msg_id: '2' }), { status: 200 });
    }));

    const bridgeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: userPrefTypes,
            has_live_activity_tokens: true,
            token: 'jpush-tok-pair-suppress',
            platform: PUSH_PLATFORM_ANDROID_JPUSH,
            notification_types: userPrefTypes,
          }];
        }
        if (sql.includes('FROM live_activity_tokens')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: [serverId],
            push_notification_types: userPrefTypes,
            push_token_notification_type_lists: [],
            token: VALID_TOKEN_64,
            token_kind: 'update',
            bundle_id: 'com.im.codes',
            locale: 'en',
          }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: serverId,
            user_id: 'user-pair-suppress',
            name: 'Mac',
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

    const bridge = WsBridge.get(serverId);
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-pair-suppress' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: serverId, name: 'Mac', status: 'online' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId, serverName: 'Mac', serverOnline: true, sessionName: 'deck_ps_brain', projectName: 'App', label: 'Main Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: serverId, name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    try {
      const env = {
        DB: bridgeDb,
        PUSH_RELAY_URL: 'https://relay.example.test',
        JPUSH_APP_KEY: 'mock-jpush-key',
        JPUSH_MASTER_SECRET: 'mock-jpush-secret',
      } as any;
      bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
      daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: serverToken }));
      await new Promise((r) => setTimeout(r, 25));

      daemonWs.emit('message', JSON.stringify({
        type: 'session_list',
        sessions: [{ name: 'deck_ps_brain', project: 'App', label: 'Main Brain', state: 'idle', agentType: 'codex-sdk' }],
      }));

      // 1. Live (unclosed!) auto-created Task Pair sub-session with ask.question + permission state -> waitingCount=0 & no urgentPrompt even with live_activity_subsession=true
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'pair_auto_live1',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ps_brain',
        label: 'Auto Pair Live',
        state: 'permission',
        pairCreatedMetadata: { autoCreated: true, source: 'pair_create', createdBy: 'deck_ps_brain', reason: 'explicit_create', createdAt: 1 },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-live-auto-q',
          sessionId: 'deck_sub_pair_auto_live1',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-live-auto', questions: [{ question: 'Internal auto live prompt?' }] },
        },
      }));

      // 2. Reused normal manual sub-session (`deck_sub_reused_w1`) assigned to an active Task Pair as executor
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'reused_w1',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ps_brain',
        label: 'Reused Worker',
        state: 'running',
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-pair-start',
          sessionId: 'deck_ps_brain',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          type: 'task_pair.event',
          payload: {
            taskId: 'tsk_reuse_1',
            title: 'Reuse Test',
            verb: 'STARTED',
            toStatus: 'working',
            executor: 'deck_sub_reused_w1',
            auditor: 'none',
            brain: 'deck_ps_brain',
            round: 1,
          },
        },
      }));
      await new Promise((r) => setTimeout(r, 25));

      // Reused worker emits ask.question (with daemon suppressPush:true) AND enters permission state during open Task Pair -> MUST stay completely silent!
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-reused-perm',
          sessionId: 'deck_sub_reused_w1',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          type: 'session.state',
          payload: { state: 'permission', [TIMELINE_SUPPRESS_PUSH_FIELD]: true },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-reused-ask',
          sessionId: 'deck_sub_reused_w1',
          ts: Date.now(),
          seq: 4,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-reused-1', [TIMELINE_SUPPRESS_PUSH_FIELD]: true, questions: [{ question: 'Reused worker internal question?' }] },
        },
      }));
      await new Promise((r) => setTimeout(r, 50));

      expect(fetchPushPayloads).toHaveLength(0);
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      const silentLaState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(silentLaState.waitingCount).toBe(0);
      expect(silentLaState.urgentPrompt).toBeUndefined();

      // 3. While BOTH internal sub-sessions remain live, Brain asking user directly MUST still push + count waitingCount=1
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-brain-real-ask',
          sessionId: 'deck_ps_brain',
          ts: Date.now(),
          seq: 5,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-brain-1', questions: [{ question: 'Human approval needed?' }] },
        },
      }));
      await vi.waitFor(() => {
        expect(fetchPushPayloads).toHaveLength(1);
      });
      const mixedLaState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(mixedLaState.waitingCount).toBe(1);
      expect(mixedLaState.urgentPrompt).toBe('Human approval needed?');

      // 4. Clear Brain question; close Task Pair to terminal 'done' BEFORE any intermediate running/idle frame on deck_sub_reused_w1:
      //    leftover internal permission MUST remain suppressed (waitingCount=0), then an immediate human ask.question MUST notify + set waitingCount=1!
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-brain-idle', sessionId: 'deck_ps_brain', ts: Date.now(), seq: 6, epoch: 1, type: 'session.state', payload: { state: 'idle' } },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-pair-done',
          sessionId: 'deck_ps_brain',
          ts: Date.now(),
          seq: 7,
          epoch: 1,
          type: 'task_pair.event',
          payload: {
            taskId: 'tsk_reuse_1',
            title: 'Reuse Test',
            verb: 'DONE',
            fromStatus: 'awaiting_brain_decision',
            toStatus: 'done',
            executor: 'deck_sub_reused_w1',
            brain: 'deck_ps_brain',
            round: 1,
          },
        },
      }));
      await new Promise((r) => setTimeout(r, 30));

      expect(
        bridge.getLiveActivitySessionsSnapshot().subSessions.find((s) => s.sessionName === 'deck_sub_reused_w1'),
      ).toMatchObject({ state: 'idle' });
      expect(
        bridge.getLiveActivitySessionsSnapshot().subSessions.find((s) => s.sessionName === 'deck_sub_reused_w1')?.suppressedAuto,
      ).toBeUndefined();
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      const postDoneLeftoverState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(postDoneLeftoverState.waitingCount).toBe(0);
      expect(postDoneLeftoverState.urgentPrompt).toBeUndefined();

      // Ordinary user.message after task exit (with NO intermediate running/idle frame) MUST NOT expose stale internal permission
      const pushesBeforeOrdinaryMsg = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-ordinary-user-msg-after-close',
          sessionId: 'deck_sub_reused_w1',
          ts: Date.now(),
          seq: 7.5,
          epoch: 1,
          type: 'user.message',
          payload: { commandId: 'cmd-fast-on', text: '/fast on' },
        },
      }));
      await new Promise((r) => setTimeout(r, 25));
      expect(fetchPushPayloads).toHaveLength(pushesBeforeOrdinaryMsg);
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      const postMsgLeftoverState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(postMsgLeftoverState.waitingCount).toBe(0);
      expect(postMsgLeftoverState.urgentPrompt).toBeUndefined();

      const pushesBeforeManualAsk = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-manual-after-close-q',
          sessionId: 'deck_sub_reused_w1',
          ts: Date.now(),
          seq: 8,
          epoch: 1,
          type: 'ask.question',
          payload: { toolUseId: 'tool-reused-post-close', questions: [{ question: 'Manual sub question after close?' }] },
        },
      }));
      await vi.waitFor(() => {
        expect(fetchPushPayloads.length).toBeGreaterThan(pushesBeforeManualAsk);
        const latestState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(latestState.waitingCount).toBe(1);
        expect(latestState.urgentPrompt).toBe('Manual sub question after close?');
      });
      expect(JSON.stringify(fetchPushPayloads.at(-1))).toContain('Manual sub question after close?');

      // Answering that real human question via user.message (with NO intermediate running/idle frame) MUST drop waitingCount 1 -> 0 without resurrecting stale internal permission
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-answer-manual-after-close',
          sessionId: 'deck_sub_reused_w1',
          ts: Date.now(),
          seq: 8.5,
          epoch: 1,
          type: 'user.message',
          payload: { commandId: 'cmd-answer-manual', text: 'Proceed manually' },
        },
      }));
      await new Promise((r) => setTimeout(r, 25));
      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      const afterAnswerState = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
      expect(afterAnswerState.waitingCount).toBe(0);
      expect(afterAnswerState.urgentPrompt).toBeUndefined();

      // 5. CANCEL exit boundary: deck_sub_reused_w1 re-enters new task pair, hits internal permission (suppressPush), pair is CANCELled ->
      //    leftover permission MUST stay waitingCount=0, and immediate human ask.question works without intermediate running/idle.
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-idle-1', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 9, epoch: 1, type: 'session.state', payload: { state: 'idle' } },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: 'evt-pair-cancel-start',
          sessionId: 'deck_ps_brain',
          ts: Date.now(),
          seq: 10,
          epoch: 1,
          type: 'task_pair.event',
          payload: { taskId: 'tsk_reuse_cancel', title: 'Cancel Test', verb: 'STARTED', toStatus: 'working', executor: 'deck_sub_reused_w1', auditor: 'none', brain: 'deck_ps_brain', round: 1 },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-cancel-perm', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 11, epoch: 1, type: 'session.state', payload: { state: 'permission', [TIMELINE_SUPPRESS_PUSH_FIELD]: true } },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-cancel-ask', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 12, epoch: 1, type: 'ask.question', payload: { toolUseId: 'tool-cancel-1', [TIMELINE_SUPPRESS_PUSH_FIELD]: true, questions: [{ question: 'Internal before cancel?' }] } },
      }));
      await new Promise((r) => setTimeout(r, 30));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-pair-cancelled', sessionId: 'deck_ps_brain', ts: Date.now(), seq: 13, epoch: 1, type: 'task_pair.event', payload: { taskId: 'tsk_reuse_cancel', title: 'Cancel Test', verb: 'CANCEL', toStatus: 'cancelled', executor: 'deck_sub_reused_w1', brain: 'deck_ps_brain', round: 1 } },
      }));
      await new Promise((r) => setTimeout(r, 30));

      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state']).toMatchObject({ waitingCount: 0 });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'].urgentPrompt).toBeUndefined();

      const pushesBeforeCancelHuman = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-cancel-human', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 14, epoch: 1, type: 'ask.question', payload: { toolUseId: 'tool-cancel-human', questions: [{ question: 'Human question after cancel?' }] } },
      }));
      await vi.waitFor(() => {
        expect(fetchPushPayloads.length).toBeGreaterThan(pushesBeforeCancelHuman);
        const st = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(st.waitingCount).toBe(1);
        expect(st.urgentPrompt).toBe('Human question after cancel?');
      });

      // 6. REASSIGN & PAIR_DELTA removals boundaries:
      //    - Reassigning executor from deck_sub_reused_w1 -> deck_sub_reused_w2 keeps w1's leftover permission suppressed, allows immediate human ask on w1, and suppresses w2;
      //    - Removing the task via PAIR_DELTA.removals keeps w2's leftover permission suppressed and restores immediate human ask on w2.
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-idle-2', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 15, epoch: 1, type: 'session.state', payload: { state: 'idle' } },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: 'subsession.sync',
        id: 'reused_w2',
        sessionType: 'codex-sdk',
        parentSession: 'deck_ps_brain',
        label: 'Reused Worker 2',
        state: 'running',
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-pair-reassign-start', sessionId: 'deck_ps_brain', ts: Date.now(), seq: 16, epoch: 1, type: 'task_pair.event', payload: { taskId: 'tsk_reuse_reassign', title: 'Reassign Test', verb: 'STARTED', toStatus: 'working', executor: 'deck_sub_reused_w1', auditor: 'none', brain: 'deck_ps_brain', round: 1 } },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-reassign-perm', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 17, epoch: 1, type: 'session.state', payload: { state: 'permission', [TIMELINE_SUPPRESS_PUSH_FIELD]: true } },
      }));
      await new Promise((r) => setTimeout(r, 25));

      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-pair-reassigned', sessionId: 'deck_ps_brain', ts: Date.now(), seq: 18, epoch: 1, type: 'task_pair.event', payload: { taskId: 'tsk_reuse_reassign', title: 'Reassign Test', verb: 'REASSIGN', toStatus: 'working', executor: 'deck_sub_reused_w2', auditor: 'none', brain: 'deck_ps_brain', round: 1 } },
      }));
      await new Promise((r) => setTimeout(r, 25));

      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state']).toMatchObject({ waitingCount: 0 });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'].urgentPrompt).toBeUndefined();

      const pushesBeforeW1ReassignHuman = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-reassign-human', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 19, epoch: 1, type: 'ask.question', payload: { toolUseId: 'tool-reassign-w1', questions: [{ question: 'Human prompt on removed w1?' }] } },
      }));
      await vi.waitFor(() => {
        expect(fetchPushPayloads.length).toBeGreaterThan(pushesBeforeW1ReassignHuman);
        const st = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(st.waitingCount).toBe(1);
        expect(st.urgentPrompt).toBe('Human prompt on removed w1?');
      });
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w1-idle-3', sessionId: 'deck_sub_reused_w1', ts: Date.now(), seq: 20, epoch: 1, type: 'session.state', payload: { state: 'idle', [TIMELINE_SUPPRESS_PUSH_FIELD]: true } },
      }));
      await new Promise((r) => setTimeout(r, 20));

      // New executor w2 hits internal permission + ask, then task removed via PAIR_DELTA.removals -> leftover permission stays silent, immediate human ask works
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w2-perm', sessionId: 'deck_sub_reused_w2', ts: Date.now(), seq: 21, epoch: 1, type: 'session.state', payload: { state: 'permission', [TIMELINE_SUPPRESS_PUSH_FIELD]: true } },
      }));
      const pushesBeforeW2Suppressed = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w2-internal-ask', sessionId: 'deck_sub_reused_w2', ts: Date.now(), seq: 22, epoch: 1, type: 'ask.question', payload: { toolUseId: 'tool-w2-int', [TIMELINE_SUPPRESS_PUSH_FIELD]: true, questions: [{ question: 'Internal w2 prompt?' }] } },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(fetchPushPayloads).toHaveLength(pushesBeforeW2Suppressed);
      expect(JSON.stringify(fetchPushPayloads)).not.toContain('Internal w2 prompt?');

      daemonWs.emit('message', JSON.stringify({
        type: SUPERVISION_TASK_CONSOLE_MSG.PAIR_DELTA,
        scope: { coordinatorSessionName: 'deck_ps_brain', projectName: 'App' },
        upserts: [],
        removals: ['tsk_reuse_reassign'],
      }));
      await new Promise((r) => setTimeout(r, 30));

      await dispatchLiveActivityForUser(bridgeDb as unknown as Database, env, { userId: 'user-pair-suppress' });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state']).toMatchObject({ waitingCount: 0 });
      expect((relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'].urgentPrompt).toBeUndefined();

      const pushesBeforeW2Human = fetchPushPayloads.length;
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: { eventId: 'evt-w2-human-ask', sessionId: 'deck_sub_reused_w2', ts: Date.now(), seq: 23, epoch: 1, type: 'ask.question', payload: { toolUseId: 'tool-w2-human', questions: [{ question: 'Human prompt on w2 after removal?' }] } },
      }));
      await vi.waitFor(() => {
        expect(fetchPushPayloads.length).toBeGreaterThan(pushesBeforeW2Human);
        const st = (relayedLaPayloads.at(-1)!.aps as Record<string, any>)['content-state'];
        expect(st.waitingCount).toBe(1);
        expect(st.urgentPrompt).toBe('Human prompt on w2 after removal?');
      });
    } finally {
      daemonWs.close();
      vi.unstubAllGlobals();
    }
  });

  it('skips paused/queued tasks in activeLabel and startActiveLabel fallback when sessions are idle', async () => {
    // Direct helper verification: skips queued items and picks the first non-queued item
    expect(findFirstNonQueuedLiveActivityItem([
      { label: 'Paused Only', serverName: 'Mac', state: 'waiting', stage: LIVE_ACTIVITY_STAGE_QUEUED, progress: 0 },
    ])).toBeUndefined();
    expect(findFirstNonQueuedLiveActivityItem([
      { label: 'Paused First', serverName: 'Mac', state: 'waiting', stage: LIVE_ACTIVITY_STAGE_QUEUED, progress: 0 },
      { label: 'Active Next', serverName: 'Mac 2', state: 'running', stage: LIVE_ACTIVITY_STAGE_ACTIVE, progress: 0.5 },
    ])).toMatchObject({ label: 'Active Next', serverName: 'Mac 2' });

    const calls = makeFakeHttp2Client([{ status: 200 }, { status: 200 }, { status: 200 }]);
    const env = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      APNS_BUNDLE_ID: 'com.im.codes',
      APNS_ENV: 'development',
    } as any;

    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [
        { server: { id: 'srv-1', name: 'Main Mac', status: 'online' } },
        { server: { id: 'srv-paused', name: 'Paused Box', status: 'online' } },
      ],
      earliestExpiresAt: null,
    });

    const pausedOnlySnapshot = {
      tasks: [
        {
          serverId: 'srv-paused',
          serverName: 'Paused Box',
          serverOnline: true,
          projectName: 'QueuedProj',
          brainSession: 'deck_queued_brain',
          taskId: 'tsk_paused_only',
          title: 'Paused Nightly Job',
          status: 'paused',
          round: 1,
          liveSummary: 'Waiting on dependency',
          isTerminal: false,
          needsAttention: false,
          startedAt: 1_700_000_000_000,
        },
      ],
      brains: [
        {
          serverId: 'srv-1',
          serverName: 'Main Mac',
          serverOnline: true,
          sessionName: 'deck_app_brain',
          projectName: 'App',
          label: 'Main',
          state: 'idle',
          agentType: 'claude-code-sdk',
        },
      ],
      servers: [
        { id: 'srv-1', name: 'Main Mac', online: true },
        { id: 'srv-paused', name: 'Paused Box', online: true },
      ],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_050_000,
    };

    // 1. Update token on TASK_COMPLETE with all sessions idle + paused task:
    //    activeItems retains queued task, but activeLabel falls back to pushEvent.title (never paused title)
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedOnlySnapshot);
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-paused'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    const completeRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-paused-complete',
      nowMs: 1_700_000_050_000,
      pushEvent: {
        userId: 'user-paused-complete',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Finished Main Task',
        body: 'All checks passed',
        data: { serverId: 'srv-1', serverName: 'Main Mac' },
        attachAlert: true,
      },
    });
    expect(completeRes).toEqual({ dispatched: 1, alertDelivered: false });
    const updateAps = calls[0]!.body.aps as Record<string, any>;
    expect(updateAps.alert).toBeUndefined();
    expect(updateAps['content-state'].runningCount).toBe(0);
    expect(updateAps['content-state'].waitingCount).toBe(0);
    expect(updateAps['content-state'].activeItems).toEqual([
      expect.objectContaining({
        label: 'Paused Nightly Job',
        stage: LIVE_ACTIVITY_STAGE_QUEUED,
      }),
    ]);
    expect(updateAps['content-state'].activeLabel).toBe('Finished Main Task');

    // 2. Update token without pushEvent with only paused task + idle sessions:
    //    activeItems retains queued task, activeLabel stays undefined
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedOnlySnapshot);
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-paused'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    const refreshRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-paused-refresh',
      nowMs: 1_700_000_055_000,
    });
    expect(refreshRes).toEqual({ dispatched: 1, alertDelivered: false });
    const refreshAps = calls[1]!.body.aps as Record<string, any>;
    expect(refreshAps['content-state'].activeItems).toEqual([
      expect.objectContaining({
        label: 'Paused Nightly Job',
        stage: LIVE_ACTIVITY_STAGE_QUEUED,
      }),
    ]);
    expect(refreshAps['content-state'].activeLabel).toBeUndefined();

    // 3. push_to_start token on TASK_COMPLETE with only paused task + idle sessions:
    //    startActiveLabel and startServerName do NOT fall back to the queued task or its server
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedOnlySnapshot);
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-paused'],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    const startRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-paused-start',
      nowMs: 1_700_000_060_000,
      pushEvent: {
        userId: 'user-paused-start',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        title: 'Finished Main Task',
        body: 'All checks passed',
        data: { serverId: 'srv-1', serverName: 'Main Mac' },
        attachAlert: true,
      },
    });
    expect(startRes).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(calls).toHaveLength(2);

    // 4. Manually paused task retaining status='in_audit' still classifies as stage='queued'
    //    with runningCount=0, waitingCount=0, and never leaks into activeLabel.
    const pausedRetainedInAuditSnapshot = {
      ...pausedOnlySnapshot,
      tasks: [
        {
          ...pausedOnlySnapshot.tasks[0]!,
          taskId: 'tsk_paused_retained_in_audit',
          title: 'Paused Audit Job',
          status: 'in_audit',
          scheduling: { manual: true },
        },
      ],
    };
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(pausedRetainedInAuditSnapshot);
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-1', 'srv-paused'],
        token: VALID_TOKEN_64,
        token_kind: 'update',
        bundle_id: 'com.im.codes',
        locale: 'en',
      },
    ]);
    const retainedRes = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-paused-retained-audit',
      nowMs: 1_700_000_065_000,
    });
    expect(retainedRes).toEqual({ dispatched: 1, alertDelivered: false });
    const retainedAps = calls[2]!.body.aps as Record<string, any>;
    expect(retainedAps['content-state'].runningCount).toBe(0);
    expect(retainedAps['content-state'].waitingCount).toBe(0);
    expect(retainedAps['content-state'].activeItems).toEqual([
      expect.objectContaining({
        label: 'Paused Audit Job',
        stage: LIVE_ACTIVITY_STAGE_QUEUED,
      }),
    ]);
    expect(retainedAps['content-state'].activeLabel).toBeUndefined();
  });

  it('never attaches aps.alert or fires push_to_start during active in_audit tasks across state/preferences/handoff/push events', async () => {
    resetLiveActivityPushForTesting();
    const sentPayloads: Array<{ token: string; aps: Record<string, any> }> = [];
    const transport: LiveActivityTransport = {
      sendApnsLiveActivity: vi.fn(async (token, _bundleId, payload) => {
        sentPayloads.push({ token, aps: payload.aps as Record<string, any> });
      }),
      relayLiveActivityPush: vi.fn(async (_url, token, _bundleId, payload) => {
        sentPayloads.push({ token, aps: payload.aps as Record<string, any> });
      }),
    };
    const env = {
      DB: mockDb,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      APNS_BUNDLE_ID: 'com.im.codes',
    } as any;
    const inAuditSnapshot = {
      tasks: [
        {
          serverId: 'srv-mini',
          taskId: 'tsk_audit_banner',
          title: '审计中任务',
          status: 'in_audit',
          round: 1,
          startedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          isTerminal: false,
        },
      ],
      brains: [
        { serverId: 'srv-mini', serverName: 'mini', serverOnline: true, sessionName: 'deck_cd_brain', projectName: 'cd', label: 'Brain', state: 'running', agentType: 'claude-code-sdk' },
      ],
      servers: [{ id: 'srv-mini', name: 'mini', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: 1_700_000_020_000,
    };

    // 1. With both update & push_to_start tokens, every event type sends silent update with NO aps.alert and NO event:'start'
    const scenarios: Array<{ label: string; reason?: 'state' | 'preferences' | 'handoff'; pushEvent?: any }> = [
      { label: 'state', reason: 'state' },
      { label: 'task_complete', pushEvent: { userId: 'u-audit', serverId: 'srv-mini', type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE, title: 'Done', body: 'ok', attachAlert: true } },
      { label: 'task_pair_done', pushEvent: { userId: 'u-audit', serverId: 'srv-mini', type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE, title: 'Pair Done', body: 'ok', attachAlert: true } },
      { label: 'task_pair_audit', pushEvent: { userId: 'u-audit', serverId: 'srv-mini', type: PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT, title: 'In Audit', body: 'auditing', attachAlert: true } },
    ];
    for (let i = 0; i < scenarios.length; i += 1) {
      const s = scenarios[i]!;
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(inAuditSnapshot);
      mockDb.query.mockResolvedValueOnce([
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-mini'],
          push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT],
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'zh-CN',
        },
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-mini'],
          push_notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT],
          token: VALID_TOKEN_160,
          token_kind: 'push_to_start',
          bundle_id: 'com.im.codes',
          locale: 'zh-CN',
        },
      ]);
      const res = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
        userId: `u-audit-${s.label}`,
        nowMs: 1_700_000_030_000 + i * 10_000,
        transport,
        ...(s.reason ? { reason: s.reason } : {}),
        ...(s.pushEvent ? { pushEvent: { ...s.pushEvent, userId: `u-audit-${s.label}` } } : {}),
      });
      expect(res).toEqual({ dispatched: 1, alertDelivered: false });
    }
    expect(sentPayloads.length).toBe(scenarios.length);
    for (const p of sentPayloads) {
      expect(p.token).toBe(VALID_TOKEN_64);
      expect(p.aps.event).toBe('update');
      expect(p.aps.alert).toBeUndefined();
    }

    // 2. With only push_to_start token during in_audit, nothing is dispatched (zero event:'start' dropdown banner)
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(inAuditSnapshot);
    mockDb.query.mockResolvedValueOnce([
      {
        user_status: 'active',
        push_enabled_server_ids: ['srv-mini'],
        push_notification_types: null,
        push_token_notification_type_lists: [LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES],
        token: VALID_TOKEN_160,
        token_kind: 'push_to_start',
        bundle_id: 'com.im.codes',
        locale: 'zh-CN',
      },
    ]);
    const ptsOnlyAudit = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'u-audit-pts-only',
      reason: 'state',
      nowMs: 1_700_000_090_000,
      transport,
    });
    expect(ptsOnlyAudit).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'push_to_start_disabled' });
    expect(sentPayloads.length).toBe(scenarios.length);
  });

  it('preserves suppressCompletionAlert across sanitization/4KB truncation and sets it per effective push preferences', async () => {
    // 1. buildLiveActivityApnsPayload preserves true and omits false/undefined
    const withSuppress = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 0,
          waitingCount: 0,
          suppressCompletionAlert: true,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(withSuppress.aps['content-state'].suppressCompletionAlert).toBe(true);

    const withFalse = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 0,
          waitingCount: 0,
          suppressCompletionAlert: false,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect('suppressCompletionAlert' in withFalse.aps['content-state']).toBe(false);

    // 2. Oversized 4KB payload truncation (incl. Step 6 minimal fallback) preserves suppressCompletionAlert: true
    //    AND a valid non-empty start alert <= 4096 bytes; unsendable start payloads fail loudly instead of
    //    dropping alert or exceeding 4096 bytes.
    const makeStartPayload = (blobLen: number, suppress: boolean) => buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'start',
        'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
        attributes: { blob: 'a'.repeat(blobLen) },
        alert: { title: 'Very long title '.repeat(20), body: 'Very long body '.repeat(20) },
        'content-state': {
          runningCount: 1,
          waitingCount: 1,
          totalCount: 2,
          completedCount: 5,
          activeLabel: 'L'.repeat(200),
          urgentPrompt: 'P'.repeat(200),
          ...(suppress ? { suppressCompletionAlert: true } : {}),
          activeItems: [
            { label: 'Item 1', state: 'waiting', stage: 'waiting', detail: 'D'.repeat(500), serverName: 'ServerLongName' },
          ],
          updatedAt: 1_700_000_000_000,
        },
      },
    });

    for (const blobLen of [3750, 3810]) {
      for (const suppress of [false, true]) {
        const built = makeStartPayload(blobLen, suppress);
        expect(Buffer.byteLength(JSON.stringify(built), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
        expect(built.aps.alert).toBeTruthy();
        expect(built.aps.alert!.title.trim().length).toBeGreaterThan(0);
        expect(built.aps['attributes-type']).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
        expect((built.aps.attributes as { blob: string }).blob).toHaveLength(blobLen);
        if (suppress) {
          expect(built.aps['content-state'].suppressCompletionAlert).toBe(true);
        } else {
          expect('suppressCompletionAlert' in built.aps['content-state']).toBe(false);
        }
      }
    }

    // 3810 with suppressCompletionAlert: true sheds optional counters to fit BOTH suppressCompletionAlert and alert
    const critical3810 = makeStartPayload(3810, true);
    expect(critical3810.aps['content-state'].activeItems).toBeUndefined();
    expect(critical3810.aps['content-state'].completedCount).toBeUndefined();

    // 3840 and 3900 with suppressCompletionAlert: true cannot fit required attributes + alert + flag -> reject cleanly
    expect(() => makeStartPayload(3840, true)).toThrow(/4096-byte budget/i);
    expect(() => makeStartPayload(3900, true)).toThrow(/4096-byte budget/i);
    expect(() => makeStartPayload(3900, false)).toThrow(/4096-byte budget/i);

    // Body-only start alert (title: '', body: 'Please confirm permission') at critical sizes
    // around 3804 must never be trimmed to both-empty { title: '', body: '' }.
    const makeBodyOnlyStartPayload = (blobLen: number, suppress: boolean) => buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'start',
        'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
        attributes: { blob: 'a'.repeat(blobLen) },
        alert: { title: '', body: 'Please confirm permission' },
        'content-state': {
          runningCount: 1,
          waitingCount: 1,
          totalCount: 2,
          completedCount: 5,
          activeLabel: 'L'.repeat(200),
          urgentPrompt: 'P'.repeat(200),
          ...(suppress ? { suppressCompletionAlert: true } : {}),
          activeItems: [
            { label: 'Item 1', state: 'waiting', stage: 'waiting', detail: 'D'.repeat(500), serverName: 'ServerLongName' },
          ],
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    for (const blobLen of [3800, 3804, 3808, 3810]) {
      for (const suppress of [false, true]) {
        const built = makeBodyOnlyStartPayload(blobLen, suppress);
        expect(Buffer.byteLength(JSON.stringify(built), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
        expect(built.aps.alert).toBeTruthy();
        const hasVisibleText = built.aps.alert!.title.trim().length > 0 || built.aps.alert!.body.trim().length > 0;
        expect(hasVisibleText).toBe(true);
        if (suppress) {
          expect(built.aps['content-state'].suppressCompletionAlert).toBe(true);
        } else {
          expect('suppressCompletionAlert' in built.aps['content-state']).toBe(false);
        }
      }
    }
    expect(makeBodyOnlyStartPayload(3804, false).aps.alert!.body).toBe('Please confirm permission');
    expect(() => makeBodyOnlyStartPayload(3840, true)).toThrow(/4096-byte budget/i);

    // 3. dispatchLiveActivityForUser sets suppressCompletionAlert based on effective push preferences
    //    without suppressing high-priority waiting_input alerts
    const sentPayloads: LiveActivityApnsPayload[] = [];
    const transport = {
      sendApnsLiveActivity: async (_tok: string, _bundle: string, payload: LiveActivityApnsPayload) => {
        sentPayloads.push(payload);
      },
      relayLiveActivityPush: async (_url: string, _tok: string, _bundle: string, payload: LiveActivityApnsPayload) => {
        sentPayloads.push(payload);
      },
    };
    const env = {
      APNS_KEY: 'test-key',
      APNS_KEY_ID: 'KEY1234567',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_BUNDLE_ID: 'com.im.codes',
    } as unknown as Env;
    const idleSnapshot = { servers: [{ id: 'srv-1', name: 'mini' }], tasks: [], brains: [], stats: { h24: { completedCount: 1 } } };
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'mini', status: 'online' }, role: 'owner', allowedSessionNames: null }],
      lookupFailed: false,
    });

    const cases: Array<{
      id: string;
      userTypes: string[] | null;
      tokenTypes: string[];
      pushEventType?: typeof PUSH_NOTIFICATION_TYPE_TASK_COMPLETE | typeof PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE | typeof PUSH_NOTIFICATION_TYPE_WAITING_INPUT;
      expectSuppressed: boolean;
      expectWaiting?: number;
    }> = [
      {
        id: 'u-quiet-default',
        userTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES],
        tokenTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES],
        expectSuppressed: true,
      },
      {
        id: 'u-legacy-default-fallback',
        userTypes: null,
        tokenTypes: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES],
        expectSuppressed: true,
      },
      {
        id: 'u-waiting-input-still-delivered',
        userTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES],
        tokenTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES],
        pushEventType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        expectSuppressed: true,
        expectWaiting: 1,
      },
      {
        id: 'u-pair-only-session-idle-suppressed',
        userTypes: [PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE],
        tokenTypes: [PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE],
        pushEventType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        expectSuppressed: true,
      },
      {
        id: 'u-pair-only-pair-done-allowed',
        userTypes: [PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE],
        tokenTypes: [PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE],
        pushEventType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
        expectSuppressed: false,
      },
      {
        id: 'u-task-complete-opt-in',
        userTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_COMPLETE],
        tokenTypes: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_COMPLETE],
        pushEventType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        expectSuppressed: false,
      },
    ];

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{ serverId: 'srv-1', mainSessions: [], subSessions: [], pendingQuestions: [] }],
      hasActiveMobileSocketForUser: () => false,
    });

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i]!;
      listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce(idleSnapshot);
      mockDb.query.mockResolvedValueOnce([
        {
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: tc.userTypes,
          push_token_notification_type_lists: [tc.tokenTypes],
          token: VALID_TOKEN_64,
          token_kind: 'update',
          bundle_id: 'com.im.codes',
          locale: 'zh-CN',
        },
      ]);
      const res = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
        userId: tc.id,
        nowMs: 1_700_100_000_000 + i * 10_000,
        transport,
        ...(tc.pushEventType
          ? {
              pushEvent: {
                userId: tc.id,
                serverId: 'srv-1',
                type: tc.pushEventType,
                title: 'Test',
                body: 'Prompt body',
                data: { session: 'deck_mini_cd' },
              },
            }
          : {}),
      });
      expect(res.dispatched).toBe(1);
      const state = sentPayloads[sentPayloads.length - 1]!.aps['content-state'];
      if (tc.expectSuppressed) {
        expect(state.suppressCompletionAlert).toBe(true);
      } else {
        expect('suppressCompletionAlert' in state).toBe(false);
      }
      if (tc.expectWaiting !== undefined) {
        expect(state.waitingCount).toBe(tc.expectWaiting);
        expect(state.urgentPrompt).toBe('Prompt body');
      }
    }
  });

  it('falls back to APNs sandbox on prod 410 Unregistered without dropping live dev tokens or masking dead/transient outcomes', async () => {
    // 1. Direct matrix covering all production/sandbox fallback and boundary combinations
    const cases: Array<{
      name: string;
      prod: { status: number; body: string };
      sandbox?: { status: number; body: string } | Error;
      expectHosts: string[];
      expectThrow?: { unregistered: boolean; messageContains: string };
    }> = [
      {
        name: 'prod 410 Unregistered + sandbox 200 -> succeeds on sandbox',
        prod: { status: 410, body: '{"reason":"Unregistered","timestamp":1797937133060}' },
        sandbox: { status: 200, body: '' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
      },
      {
        name: 'prod 410 Unregistered + sandbox 400 BadDeviceToken -> unregistered=true',
        prod: { status: 410, body: '{"reason":"Unregistered"}' },
        sandbox: { status: 400, body: '{"reason":"BadDeviceToken"}' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: true, messageContains: 'APNs 400' },
      },
      {
        name: 'prod 410 Unregistered + sandbox 410 Unregistered -> unregistered=true',
        prod: { status: 410, body: '{"reason":"Unregistered"}' },
        sandbox: { status: 410, body: '{"reason":"Unregistered"}' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: true, messageContains: 'APNs 410' },
      },
      {
        name: 'prod 410 Unregistered + sandbox 503 -> unregistered=false (preserve token)',
        prod: { status: 410, body: '{"reason":"Unregistered"}' },
        sandbox: { status: 503, body: '{"reason":"ServiceUnavailable"}' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 503' },
      },
      {
        name: 'prod 410 Unregistered + sandbox network timeout -> non-unregistered error',
        prod: { status: 410, body: '{"reason":"Unregistered"}' },
        sandbox: new PushError('APNs request timed out after 10000ms', false),
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'timed out' },
      },
      {
        name: 'prod 400 BadDeviceToken + sandbox 200 -> succeeds on sandbox',
        prod: { status: 400, body: '{"reason":"BadDeviceToken"}' },
        sandbox: { status: 200, body: '' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
      },
      {
        name: 'prod 400 BadDeviceToken + sandbox 410 Unregistered -> unregistered=true',
        prod: { status: 400, body: '{"reason":"BadDeviceToken"}' },
        sandbox: { status: 410, body: '{"reason":"Unregistered"}' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: true, messageContains: 'APNs 410' },
      },
      {
        name: 'prod 400 BadDeviceToken + sandbox 400 BadDeviceToken -> unregistered=false',
        prod: { status: 400, body: '{"reason":"BadDeviceToken"}' },
        sandbox: { status: 400, body: '{"reason":"BadDeviceToken"}' },
        expectHosts: ['api.push.apple.com', 'api.sandbox.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 400' },
      },
      {
        name: 'boundary prod 403 InvalidProviderToken -> no fallback, unregistered=false',
        prod: { status: 403, body: '{"reason":"InvalidProviderToken"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 403' },
      },
      {
        name: 'boundary prod 413 PayloadTooLarge -> no fallback, unregistered=false',
        prod: { status: 413, body: '{"reason":"PayloadTooLarge"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 413' },
      },
      {
        name: 'boundary prod 429 TooManyRequests -> no fallback, unregistered=false',
        prod: { status: 429, body: '{"reason":"TooManyRequests"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 429' },
      },
      {
        name: 'boundary prod 500 InternalServerError -> no fallback, unregistered=false',
        prod: { status: 500, body: '{"reason":"InternalServerError"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 500' },
      },
      {
        name: 'boundary prod 503 ServiceUnavailable -> no fallback, unregistered=false',
        prod: { status: 503, body: '{"reason":"ServiceUnavailable"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 503' },
      },
      {
        name: 'boundary prod 400 BadTopic -> no fallback, unregistered=false',
        prod: { status: 400, body: '{"reason":"BadTopic"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 400' },
      },
      {
        name: 'boundary prod 400 PayloadEmpty -> no fallback, unregistered=false',
        prod: { status: 400, body: '{"reason":"PayloadEmpty"}' },
        expectHosts: ['api.push.apple.com'],
        expectThrow: { unregistered: false, messageContains: 'APNs 400' },
      },
    ];

    for (const tc of cases) {
      const seenHosts: string[] = [];
      let thrown: unknown = null;
      try {
        await sendApnsWithSandboxFallback('35856195ecd4a0f1'.repeat(4), async (host) => {
          seenHosts.push(host);
          if (seenHosts.length === 1) return tc.prod;
          if (tc.sandbox instanceof Error) throw tc.sandbox;
          return tc.sandbox!;
        });
      } catch (err) {
        thrown = err;
      }
      expect(seenHosts, tc.name).toEqual(tc.expectHosts);
      if (!tc.expectThrow) {
        expect(thrown, tc.name).toBeNull();
      } else {
        expect(thrown, tc.name).toBeInstanceOf(PushError);
        expect((thrown as PushError).unregistered, tc.name).toBe(tc.expectThrow.unregistered);
        expect((thrown as PushError).message, tc.name).toContain(tc.expectThrow.messageContains);
      }
    }

    // 2. End-to-end /api/push/relay + dispatchPush + sendApnsLiveActivity over HTTP/2 mock
    const apnsEnv = {
      DB: mockDb as unknown as Database,
      APNS_KEY: generateTestApnsKey(),
      APNS_KEY_ID: 'KEY123',
      APNS_TEAM_ID: 'TEAM123',
      APNS_BUNDLE_ID: 'com.im.codes',
    } as any;
    const relayApp = new Hono<{ Bindings: any }>();
    relayApp.route('/api/push', pushRoutes);
    const devToken = '35856195ecd4a0f1'.repeat(4);

    // 2a. Relay: prod 410 + sandbox 200 -> HTTP 200 (regular alert delivered on sandbox)
    const relayOkCalls = makeFakeHttp2Client([
      { status: 410, body: '{"reason":"Unregistered","timestamp":1797937133060}' },
      { status: 200 },
    ]);
    const relayOkRes = await relayApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: devToken,
        platform: PUSH_PLATFORM_IOS,
        title: 'Security Alert',
        body: 'Unlocked',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      }),
    }, apnsEnv);
    expect(relayOkRes.status).toBe(200);
    expect(relayOkCalls.map((c) => c.url)).toEqual([
      'https://api.push.apple.com',
      'https://api.sandbox.push.apple.com',
    ]);

    // 2b. Relay: prod 410 + sandbox 400 BadDeviceToken -> HTTP 410 { unregistered: true }
    const relayGoneCalls = makeFakeHttp2Client([
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 400, body: '{"reason":"BadDeviceToken"}' },
    ]);
    const relayGoneRes = await relayApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: devToken,
        platform: PUSH_PLATFORM_IOS,
        title: 'Security Alert',
        body: 'Unlocked',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      }),
    }, apnsEnv);
    expect(relayGoneRes.status).toBe(410);
    expect(await relayGoneRes.json()).toMatchObject({ unregistered: true });
    expect(relayGoneCalls.map((c) => c.url)).toEqual([
      'https://api.push.apple.com',
      'https://api.sandbox.push.apple.com',
    ]);

    // 2c. Relay: prod 410 + sandbox 503 -> HTTP 502 { unregistered: false }
    makeFakeHttp2Client([
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 503, body: '{"reason":"ServiceUnavailable"}' },
    ]);
    const relay503Res = await relayApp.request('/api/push/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: devToken,
        platform: PUSH_PLATFORM_IOS,
        title: 'Security Alert',
        body: 'Unlocked',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      }),
    }, apnsEnv);
    expect(relay503Res.status).toBe(502);
    expect(await relay503Res.json()).toMatchObject({ unregistered: false });

    // 2d. Direct dispatchPush: prod 410 + sandbox 200 preserves push_tokens; prod 410 + sandbox 400 BadDeviceToken deletes push_tokens
    const desktopSpy = vi.spyOn(globalTaskHub, 'notifyPushNotification').mockResolvedValue(undefined);
    const streamSpy = vi.spyOn(globalTaskHub, 'notifyPushStream').mockResolvedValue(undefined);
    try {
      mockDb.execute.mockClear();
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: false,
          token: devToken,
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 1 }]);
      makeFakeHttp2Client([
        { status: 410, body: '{"reason":"Unregistered"}' },
        { status: 200 },
      ]);
      await dispatchPush({
        userId: 'u-dev-sandbox',
        serverId: 'srv-1',
        title: 'Screen Unlocked',
        body: 'Unlocked',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      }, apnsEnv);
      expect(mockDb.execute).not.toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM push_tokens'),
        expect.anything(),
      );

      mockDb.execute.mockClear();
      mockDb.query
        .mockResolvedValueOnce([{
          user_status: 'active',
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: false,
          token: devToken,
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }])
        .mockResolvedValueOnce([{ badge_count: 2 }]);
      makeFakeHttp2Client([
        { status: 410, body: '{"reason":"Unregistered"}' },
        { status: 400, body: '{"reason":"BadDeviceToken"}' },
      ]);
      await dispatchPush({
        userId: 'u-dead-prod',
        serverId: 'srv-1',
        title: 'Screen Unlocked',
        body: 'Unlocked',
        type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      }, apnsEnv);
      expect(mockDb.execute).toHaveBeenCalledWith(
        'DELETE FROM push_tokens WHERE token = $1',
        [devToken],
      );
    } finally {
      desktopSpy.mockRestore();
      streamSpy.mockRestore();
    }

    // 2e. Live Activity: prod 410 + sandbox 200 succeeds without throwing
    const laCalls = makeFakeHttp2Client([
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 200 },
    ]);
    await expect(sendApnsLiveActivity(
      VALID_TOKEN_64,
      'com.im.codes',
      {
        aps: {
          timestamp: 1_700_000_000,
          event: 'update',
          'content-state': { activeCount: 1, waitingCount: 0, onlineServers: 1, totalServers: 1 },
        },
      },
      apnsEnv,
    )).resolves.toBeUndefined();
    expect(laCalls.map((c) => c.url)).toEqual([
      'https://api.push.apple.com',
      'https://api.sandbox.push.apple.com',
    ]);
  });

  it('guards multi-pod token_register catch-ups and blind destructive end dispatches without losing update tokens', async () => {
    setLiveActivityDebounceMsForTesting(5);
    const apnsEnv = {
      DB: mockDb as unknown as Database,
      APNS_TEAM_ID: 'TEAM123456',
      APNS_KEY_ID: 'KEY1234567',
      APNS_KEY: generateTestApnsKey(),
      APNS_BUNDLE_ID: 'com.im.codes',
    };
    const tokenRow = (overrides: Record<string, unknown> = {}) => [{
      user_status: 'active',
      push_enabled_server_ids: ['srv-1'],
      push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
      push_token_notification_type_lists: [],
      token: VALID_TOKEN_64,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'en',
      ...overrides,
    }];
    const makeTransport = () => {
      const events: string[] = [];
      const transport = {
        sendApnsLiveActivity: vi.fn(async (_t: string, _b: string, payload: Record<string, unknown>) => {
          events.push(String((payload.aps as Record<string, unknown>).event));
        }),
        relayLiveActivityPush: vi.fn(async () => undefined),
      };
      return { events, transport };
    };
    const deleteUpdateTokenSql = 'DELETE FROM live_activity_tokens WHERE user_id = $1 AND token = $2 AND token_kind = $3';

    mockDb.execute.mockResolvedValue({ changes: 1 });

    // CE1: POST /api/push/live-activity/register (token_kind='update') hitting a non-holding Pod
    //      (bridgeProvider attached, onlineEnabledServerCount > 0, localBridgeCount === 0)
    //      MUST NOT emit event:'end' or delete the freshly registered update token.
    const ce1Calls = makeFakeHttp2Client([]);
    currentEnv = {
      APNS_TEAM_ID: apnsEnv.APNS_TEAM_ID,
      APNS_KEY_ID: apnsEnv.APNS_KEY_ID,
      APNS_KEY: apnsEnv.APNS_KEY,
      APNS_BUNDLE_ID: apnsEnv.APNS_BUNDLE_ID,
    };
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.execute.mockClear();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    const regResp = await testApp.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: VALID_TOKEN_64,
        tokenKind: 'update',
        bundleId: 'com.im.codes',
      }),
    });
    expect(regResp.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(ce1Calls).toHaveLength(0);
    expect(mockDb.execute).not.toHaveBeenCalledWith(deleteUpdateTokenSql, expect.anything());

    mockDb.query.mockResolvedValueOnce(tokenRow());
    const ce1Direct = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce1',
      reason: 'token_register',
      transport: makeTransport().transport,
    });
    expect(ce1Direct).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });

    // CE2: onLiveActivityUpdateTokenRegistered (reason:'token_register') with a local bridge:
    //      - idle (!isActive) MUST skip 'token_register_idle' (never 'end' or delete token)
    //      - active (isActive) MUST catch up with event:'update'
    let ce2MainState: 'idle' | 'running' = 'idle';
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main Brain', agentType: 'claude-code-sdk', state: ce2MainState }],
        subSessions: [],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const ce2IdleTransport = makeTransport();
    mockDb.execute.mockClear();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    onLiveActivityUpdateTokenRegistered(mockDb as unknown as Database, apnsEnv, 'user-ce2-idle', {
      transport: ce2IdleTransport.transport,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(ce2IdleTransport.events).toEqual([]);
    expect(mockDb.execute).not.toHaveBeenCalledWith(deleteUpdateTokenSql, expect.anything());

    mockDb.query.mockResolvedValueOnce(tokenRow());
    const ce2IdleDirect = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce2-idle-direct',
      reason: 'token_register',
      transport: ce2IdleTransport.transport,
    });
    expect(ce2IdleDirect).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'token_register_idle' });

    ce2MainState = 'running';
    const ce2ActiveTransport = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    onLiveActivityUpdateTokenRegistered(mockDb as unknown as Database, apnsEnv, 'user-ce2-active', {
      transport: ce2ActiveTransport.transport,
    });
    await vi.waitFor(() => expect(ce2ActiveTransport.events).toEqual(['update']), { timeout: 1000 });

    // CE2 (null bridgeProvider boundary): token_register when idle still MUST NOT emit 'end'.
    registerLiveActivityBridgeProvider(null);
    const ce2NullBridge = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    const ce2NullDirect = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce2-null',
      reason: 'token_register',
      transport: ce2NullBridge.transport,
    });
    expect(ce2NullDirect).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'token_register_idle' });
    expect(ce2NullBridge.events).toEqual([]);

    // CE3: Normal reason:'state' AND push-event completion when sub-session visibility is ON
    //      and another enabled online server is unobserved MUST NOT emit 'end' or delete token.
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main', agentType: 'claude-code-sdk', state: 'idle' }],
        subSessions: [],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [
        { server: { id: 'srv-1', name: 'Local', status: 'online' } },
        { server: { id: 'srv-2', name: 'Remote', status: 'online' } },
      ],
      earliestExpiresAt: null,
    });
    const ce3Transport = makeTransport();
    mockDb.execute.mockClear();
    mockDb.query.mockResolvedValueOnce(tokenRow({
      push_enabled_server_ids: ['srv-1', 'srv-2'],
      push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
    }));
    const ce3State = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce3-state',
      reason: 'state',
      transport: ce3Transport.transport,
    });
    expect(ce3State).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'remote_bridge_unobservable' });

    mockDb.query.mockResolvedValueOnce(tokenRow({
      push_enabled_server_ids: ['srv-1', 'srv-2'],
      push_notification_types: [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
    }));
    const ce3PushEvent = await dispatchLiveActivityForPushEvent(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce3-event',
      serverId: 'srv-1',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      title: 'Done',
      body: 'Completed',
      data: { session: 'deck_proj_brain' },
    }, ce3Transport.transport);
    expect(ce3PushEvent).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'remote_bridge_unobservable' });
    expect(ce3Transport.events).toEqual([]);
    expect(mockDb.execute).not.toHaveBeenCalledWith(deleteUpdateTokenSql, expect.anything());

    // CE4: Normal reason:'state' AND push-event completion on non-holding Pod (onlineEnabledServerCount > 0, localBridgeCount === 0)
    //      MUST NOT emit 'end' or delete token.
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [],
      hasActiveMobileSocketForUser: () => false,
    });
    const ce4Transport = makeTransport();
    mockDb.execute.mockClear();
    mockDb.query.mockResolvedValueOnce(tokenRow({ push_enabled_server_ids: ['srv-1', 'srv-2'] }));
    const ce4State = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce4-state',
      reason: 'state',
      transport: ce4Transport.transport,
    });
    expect(ce4State).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });

    mockDb.query.mockResolvedValueOnce(tokenRow({ push_enabled_server_ids: ['srv-1', 'srv-2'] }));
    const ce4PushEvent = await dispatchLiveActivityForPushEvent(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-ce4-event',
      serverId: 'srv-1',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      title: 'Done',
      body: 'Completed',
      data: { session: 'deck_proj_brain' },
    }, ce4Transport.transport);
    expect(ce4PushEvent).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'no_local_bridge_authority' });
    expect(ce4Transport.events).toEqual([]);
    expect(mockDb.execute).not.toHaveBeenCalledWith(deleteUpdateTokenSql, expect.anything());

    // Boundary 1: onlineEnabledServerCount === 0 (all servers offline) with bridgeProvider attached MUST still emit 'end'.
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'Offline', status: 'offline' } }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValueOnce({
      tasks: [],
      brains: [],
      servers: [{ id: 'srv-1', name: 'Offline', online: false }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    const offlineTransport = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    const offlineEnd = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-all-offline',
      reason: 'state',
      transport: offlineTransport.transport,
    });
    expect(offlineEnd).toEqual({ dispatched: 1, alertDelivered: false });
    expect(offlineTransport.events).toEqual(['end']);

    // Boundary 2: bridgeProvider === null with online server keeps existing 'state' idle end behavior.
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' } }],
      earliestExpiresAt: null,
    });
    registerLiveActivityBridgeProvider(null);
    const nullBridgeTransport = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    const nullBridgeEnd = await dispatchLiveActivityForUser(mockDb as unknown as Database, apnsEnv, {
      userId: 'user-null-bridge-state',
      reason: 'state',
      transport: nullBridgeTransport.transport,
    });
    expect(nullBridgeEnd).toEqual({ dispatched: 1, alertDelivered: false });
    expect(nullBridgeTransport.events).toEqual(['end']);

    // Boundary 3: Debounce coalescing — 'state' arriving inside the debounce window after 'token_register'
    //             upgrades the reason so a genuine local idle transition still emits 'end'.
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [{ name: 'deck_proj_brain', label: 'Main', agentType: 'claude-code-sdk', state: 'idle' }],
        subSessions: [],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const coalesceTransport1 = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    onLiveActivityUpdateTokenRegistered(mockDb as unknown as Database, apnsEnv, 'user-coalesce-1', {
      transport: coalesceTransport1.transport,
    });
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, 'user-coalesce-1', {
      transport: coalesceTransport1.transport,
      reason: 'state',
    });
    await vi.waitFor(() => expect(coalesceTransport1.events).toEqual(['end']), { timeout: 1000 });

    // And 'token_register' arriving after 'state' does NOT downgrade 'state'.
    const coalesceTransport2 = makeTransport();
    mockDb.query.mockResolvedValueOnce(tokenRow());
    scheduleLiveActivityStateUpdate(mockDb as unknown as Database, apnsEnv, 'user-coalesce-2', {
      transport: coalesceTransport2.transport,
      reason: 'state',
    });
    onLiveActivityUpdateTokenRegistered(mockDb as unknown as Database, apnsEnv, 'user-coalesce-2', {
      transport: coalesceTransport2.transport,
    });
    await vi.waitFor(() => expect(coalesceTransport2.events).toEqual(['end']), { timeout: 1000 });
  });
});

describe('Live Activity pendingAsk lock-screen quick approval', () => {
  const SIGNING_KEY = 'test-live-activity-pending-ask-signing-key';
  const SERVER_ORIGIN = 'https://im.codes';
  const VALID_UPDATE_TOKEN = 'ab'.repeat(32);

  const makeEnv = (overrides: Record<string, unknown> = {}) => ({
    DB: mockDb,
    APNS_KEY: 'test-key',
    APNS_KEY_ID: 'key-1',
    APNS_TEAM_ID: 'team-1',
    SERVER_URL: 'https://im.codes/api',
    JWT_SIGNING_KEY: SIGNING_KEY,
    ...overrides,
  }) as any;

  const makeTokenRows = (userId = 'user-ask-1') => ([
    {
      user_status: 'active',
      push_enabled_server_ids: null,
      push_notification_types: [PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
      push_token_notification_type_lists: [],
      token: VALID_UPDATE_TOKEN,
      token_kind: 'update',
      bundle_id: 'com.im.codes',
      locale: 'zh-CN',
      user_id: userId,
    },
  ]);

  const makeTransport = () => {
    const payloads: Array<Record<string, any>> = [];
    return {
      payloads,
      transport: {
        sendApnsLiveActivity: vi.fn(async (_token: string, _bundleId: string, livePayload: any) => {
          payloads.push(livePayload);
        }),
        relayLiveActivityPush: vi.fn(async (_url: string, _token: string, _bundleId: string, livePayload: any) => {
          payloads.push(livePayload);
        }),
      },
    };
  };

  beforeEach(() => {
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(0);
    mockDb.query.mockReset();
    mockDb.execute.mockReset();
    mockDb.execute.mockResolvedValue({ changes: 1 });
    listGlobalTaskSnapshotForUserMock.mockReset();
    resolveGlobalTaskAccessDetailsForUserMock.mockReset();
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [
        { serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_a_brain', projectName: 'App', label: 'Session A', state: 'permission', agentType: 'claude-code-sdk' },
        { serverId: 'srv-1', serverName: 'Mac Studio', serverOnline: true, sessionName: 'deck_b_brain', projectName: 'Api', label: 'Session B', state: 'permission', agentType: 'codex-sdk' },
      ],
      servers: [{ id: 'srv-1', name: 'Mac Studio', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' }],
      earliestExpiresAt: null,
    });
  });

  afterEach(() => {
    WsBridge.disposeAll();
    registerLiveActivityBridgeProvider(null);
    resetLiveActivityPushForTesting();
  });

  it('captures recommendedAnswer/recommendedLabel/title via real WsBridge, signs replyAuth, and clears on answer/cancel/disconnect', async () => {
    const serverToken = 'daemon-pending-ask-tok';
    const serverTokenHash = sha256Hex(serverToken);
    const bridgeDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-ask-bridge',
            user_id: 'user-ask-bridge',
            name: 'Mac',
            token_hash: serverTokenHash,
            owner_status: 'active',
            node_role: 'full',
            revoked_at: null,
            status: 'online',
          };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };

    const bridge = WsBridge.get('srv-ask-bridge');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-ask-bridge' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-ask-bridge', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId: 'srv-ask-bridge', serverName: 'Mac', serverOnline: true, sessionName: 'deck_ask_brain', projectName: 'App', label: 'Main Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-ask-bridge', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });

    const daemonWs = new (class extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: () => void) {
        this.sent.push(typeof data === 'string' ? data : data.toString());
        cb?.();
      }
      close() { this.readyState = 3; this.emit('close'); }
    })();

    const env = makeEnv({ DB: bridgeDb });
    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, env);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-ask-bridge', token: serverToken }));
    await new Promise((r) => setTimeout(r, 25));
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_ask_brain', project: 'App', label: 'Main Brain', state: 'idle', agentType: 'codex-sdk' }],
    }));
    await new Promise((r) => setTimeout(r, 25));

    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-rec-1',
        sessionId: 'deck_ask_brain',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-ask-rec-1',
          questions: [{
            header: 'Deploy',
            question: 'Deploy release to production?',
            options: [
              { label: 'Deploy now (Recommended)', description: 'Roll out canary first' },
              { label: 'Wait', description: 'Hold until tomorrow' },
            ],
          }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));

    const snap = bridge.getLiveActivitySessionsSnapshot();
    expect(snap.pendingQuestions).toHaveLength(1);
    expect(snap.pendingQuestions?.[0]).toMatchObject({
      serverId: 'srv-ask-bridge',
      sessionName: 'deck_ask_brain',
      toolUseId: 'tool-ask-rec-1',
      recommendedAnswer: '[Deploy] Deploy now (Recommended)',
      recommendedLabel: 'Deploy now (Recommended)',
      title: 'Deploy',
    });

    const t1 = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-bridge'));
    const res1 = await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-ask-bridge',
      transport: t1.transport,
    });
    expect(res1.dispatched).toBe(1);
    const state1 = t1.payloads[0]!.aps['content-state'];
    expect(state1.pendingAsk).toMatchObject({
      serverId: 'srv-ask-bridge',
      sessionName: 'deck_ask_brain',
      toolUseId: 'tool-ask-rec-1',
      userId: 'user-ask-bridge',
      serverOrigin: SERVER_ORIGIN,
      recommendedAnswer: '[Deploy] Deploy now (Recommended)',
      recommendedLabel: 'Deploy now (Recommended)',
      question: 'Deploy release to production?',
      title: 'Main Brain',
    });
    const verified = verifyPushReplyBinding(state1.pendingAsk.replyAuth, SIGNING_KEY, {
      userId: 'user-ask-bridge',
      serverId: 'srv-ask-bridge',
      session: 'deck_ask_brain',
      toolUseId: 'tool-ask-rec-1',
      serverOrigin: SERVER_ORIGIN,
    });
    expect(verified.ok).toBe(true);

    // Resolving via tool.result clears pendingAsk immediately on the next snapshot
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-res-1',
        sessionId: 'deck_ask_brain',
        ts: Date.now(),
        seq: 2,
        epoch: 1,
        type: 'tool.result',
        payload: { toolUseId: 'tool-ask-rec-1', result: 'ok' },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);

    const t2 = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-bridge'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, env, {
      userId: 'user-ask-bridge',
      transport: t2.transport,
    });
    expect(t2.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // New ask followed by daemon disconnect also clears pendingAsk completely
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-rec-2',
        sessionId: 'deck_ask_brain',
        ts: Date.now(),
        seq: 3,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-ask-rec-2',
          questions: [{
            header: 'Restart',
            question: 'Restart worker?',
            options: [{ label: 'Yes (Recommended)' }],
          }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toHaveLength(1);
    daemonWs.close();
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);
  });

  it('never mismatches pendingAsk across multiple concurrent waiting sessions', async () => {
    // Session A is the primary urgentPrompt WITHOUT recommendedAnswer;
    // Session B has recommendedAnswer -> MUST NOT attach Session B's pendingAsk.
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [
          { name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' },
          { name: 'deck_b_brain', label: 'Session B', agentType: 'codex-sdk', state: 'permission' },
        ],
        subSessions: [],
        pendingQuestions: [
          {
            serverId: 'srv-1',
            sessionName: 'deck_a_brain',
            toolUseId: 'tool-a',
            questions: [{ header: 'Confirm', question: 'Session A question without recommendation?' }],
          },
          {
            serverId: 'srv-1',
            sessionName: 'deck_b_brain',
            toolUseId: 'tool-b',
            recommendedAnswer: 'Restart',
            recommendedLabel: 'Restart',
            title: 'Session B',
            questions: [{ header: 'Restart', question: 'Session B question with recommendation?' }],
          },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });

    const tNoMismatch = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-ask-1',
      transport: tNoMismatch.transport,
    });
    const stateA = tNoMismatch.payloads[0]!.aps['content-state'];
    expect(stateA.urgentPrompt).toContain('Session A');
    expect(stateA.pendingAsk).toBeUndefined();

    // Reverse: Session A has recommendedAnswer -> pendingAsk strictly matches Session A.
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [
          { name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' },
          { name: 'deck_b_brain', label: 'Session B', agentType: 'codex-sdk', state: 'permission' },
        ],
        subSessions: [],
        pendingQuestions: [
          {
            serverId: 'srv-1',
            sessionName: 'deck_a_brain',
            toolUseId: 'tool-a',
            recommendedAnswer: 'Approve',
            recommendedLabel: 'Approve',
            title: 'Session A',
            questions: [{ header: 'Confirm', question: 'Session A question with recommendation?' }],
          },
          {
            serverId: 'srv-1',
            sessionName: 'deck_b_brain',
            toolUseId: 'tool-b',
            recommendedAnswer: 'Other',
            recommendedLabel: 'Other',
            title: 'Session B',
            questions: [{ header: 'Other', question: 'Session B question?' }],
          },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });

    const tMatchA = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-ask-1',
      transport: tMatchA.transport,
    });
    const stateMatchA = tMatchA.payloads[0]!.aps['content-state'];
    expect(stateMatchA.urgentPrompt).toContain('Session A');
    expect(stateMatchA.pendingAsk?.sessionName).toBe('deck_a_brain');
    expect(stateMatchA.pendingAsk?.toolUseId).toBe('tool-a');
    expect(stateMatchA.pendingAsk?.recommendedAnswer).toBe('Approve');
  });

  it('fails closed when signing key, server origin, toolUseId, recommendedAnswer, authorization, or tenant match is missing', async () => {
    const baseSnapshot = {
      serverId: 'srv-1',
      mainSessions: [{ name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' }],
      subSessions: [],
      pendingQuestions: [{
        serverId: 'srv-1',
        sessionName: 'deck_a_brain',
        toolUseId: 'tool-a',
        recommendedAnswer: 'Approve',
        recommendedLabel: 'Approve',
        questions: [{ header: 'Confirm', question: 'Approve?' }],
      }],
    };

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [baseSnapshot],
      hasActiveMobileSocketForUser: () => false,
    });

    // Missing JWT_SIGNING_KEY
    const tNoKey = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv({ JWT_SIGNING_KEY: '' }), {
      userId: 'user-ask-1',
      transport: tNoKey.transport,
    });
    expect(tNoKey.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // Missing/invalid SERVER_URL
    const tBadUrl = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-bad-url'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv({ SERVER_URL: 'not-a-valid-url' }), {
      userId: 'user-ask-bad-url',
      transport: tBadUrl.transport,
    });
    expect(tBadUrl.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // Unauthorized shared session scope
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' }, scope: 'sessions', allowedBrainSessions: new Set(['deck_other_brain']) }],
      earliestExpiresAt: null,
    });
    const tUnauth = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-unauth'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-ask-unauth',
      transport: tUnauth.transport,
    });
    expect(tUnauth.payloads[0]?.aps['content-state'].pendingAsk).toBeUndefined();

    // Missing toolUseId and overlong recommendedAnswer (>120 chars, never truncated)
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        ...baseSnapshot,
        pendingQuestions: [{
          serverId: 'srv-1',
          sessionName: 'deck_a_brain',
          recommendedAnswer: 'Approve',
          questions: [{ header: 'Confirm', question: 'Missing toolUseId?' }],
        }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const tNoTool = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-no-tool'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-ask-no-tool',
      transport: tNoTool.transport,
    });
    expect(tNoTool.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        ...baseSnapshot,
        pendingQuestions: [{
          serverId: 'srv-1',
          sessionName: 'deck_a_brain',
          toolUseId: 'tool-long',
          recommendedAnswer: 'x'.repeat(MAX_LIVE_ACTIVITY_PENDING_ASK_ANSWER_LENGTH + 1),
          questions: [{ header: 'Confirm', question: 'Overlong answer?' }],
        }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const tLongAns = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-long-ans'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-ask-long-ans',
      transport: tLongAns.transport,
    });
    expect(tLongAns.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // Immediate pushEvent with cross-tenant userId mismatch MUST NOT emit pendingAsk
    registerLiveActivityBridgeProvider(null);
    const otherUserAuth = signPushReplyBinding(SIGNING_KEY, {
      userId: 'other-user',
      serverId: 'srv-1',
      session: 'deck_a_brain',
      toolUseId: 'tool-push-1',
      serverOrigin: SERVER_ORIGIN,
    });
    const tCrossTenant = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-1'));
    await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      makeEnv(),
      {
        userId: 'user-ask-1',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Session A',
        body: 'Approve deploy?',
        data: {
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          session: 'deck_a_brain',
          toolUseId: 'tool-push-1',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
          userId: 'other-user',
          serverOrigin: SERVER_ORIGIN,
          replyAuth: otherUserAuth,
        },
      },
      tCrossTenant.transport,
    );
    expect(tCrossTenant.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // Immediate pushEvent for matching authorized user reuses verified replyAuth cleanly
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(0);
    const ownAuth = signPushReplyBinding(SIGNING_KEY, {
      userId: 'user-ask-1',
      serverId: 'srv-1',
      session: 'deck_a_brain',
      toolUseId: 'tool-push-2',
      serverOrigin: SERVER_ORIGIN,
    });
    const tSameTenant = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-ask-1'));
    await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      makeEnv(),
      {
        userId: 'user-ask-1',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Session A',
        body: 'Approve deploy?',
        data: {
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          session: 'deck_a_brain',
          toolUseId: 'tool-push-2',
          recommendedAnswer: 'Yes',
          recommendedLabel: 'Yes',
          userId: 'user-ask-1',
          serverOrigin: SERVER_ORIGIN,
          replyAuth: ownAuth,
        },
      },
      tSameTenant.transport,
    );
    const matchedAsk = tSameTenant.payloads[0]!.aps['content-state'].pendingAsk;
    expect(matchedAsk).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      toolUseId: 'tool-push-2',
      userId: 'user-ask-1',
      serverOrigin: SERVER_ORIGIN,
      replyAuth: ownAuth,
      recommendedAnswer: 'Yes',
      recommendedLabel: 'Yes',
    });
  });

  it('enforces 4096-byte APNs budget trimming order, drops pendingAsk only as fallback, and strips it on end events', () => {
    const baseAsk = {
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      toolUseId: 'tool-budget-1',
      userId: 'user-123',
      serverOrigin: SERVER_ORIGIN,
      replyAuth: `${Date.now()}.${'a'.repeat(32)}`,
      recommendedAnswer: '同意推荐方案',
      recommendedLabel: '推荐标签'.repeat(20),
      question: '这是一个非常长的待确认问题说明文字用于验证预算裁剪顺序'.repeat(6),
      title: '这是一个很长的任务标题用于验证预算裁剪顺序'.repeat(5),
    };

    // sanitizeLiveActivityPendingAsk bounds optional display fields and rejects invalid/overlong answer without truncating
    const sanitized = sanitizeLiveActivityPendingAsk(baseAsk);
    expect(sanitized).toBeDefined();
    expect(sanitized!.recommendedAnswer).toBe('同意推荐方案');
    expect(sanitized!.recommendedLabel!.length).toBeLessThanOrEqual(MAX_LIVE_ACTIVITY_PENDING_ASK_LABEL_LENGTH);
    expect(sanitized!.question!.length).toBeLessThanOrEqual(MAX_LIVE_ACTIVITY_PENDING_ASK_QUESTION_LENGTH);
    expect(sanitized!.title!.length).toBeLessThanOrEqual(MAX_LIVE_ACTIVITY_PENDING_ASK_TITLE_LENGTH);
    expect(sanitizeLiveActivityPendingAsk({ ...baseAsk, serverOrigin: 'javascript:alert(1)' })).toBeUndefined();
    expect(sanitizeLiveActivityPendingAsk({ ...baseAsk, recommendedAnswer: 'a'.repeat(MAX_LIVE_ACTIVITY_PENDING_ASK_ANSWER_LENGTH + 1) })).toBeUndefined();

    // End events never carry pendingAsk
    const endPayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'end',
        'content-state': {
          runningCount: 0,
          waitingCount: 0,
          pendingAsk: baseAsk,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(endPayload.aps['content-state'].pendingAsk).toBeUndefined();

    // Extreme payload: 8 max-length CJK activeItems + max-length CJK pendingAsk MUST stay <= 4096 UTF-8 bytes
    const heavyItems = Array.from({ length: 8 }, (_, idx) => ({
      key: `session:srv-1:deck_heavy_${idx}`,
      label: `重负载会话标签${idx}`.repeat(6),
      badge: 'cc',
      colorHex: '#7c3aed',
      state: idx === 0 ? ('waiting' as const) : ('running' as const),
      stage: idx === 0 ? ('waiting' as const) : ('working' as const),
      round: 1,
      startedAt: 1_700_000_000_000 + idx * 1000,
      detail: '中文详情内容用于测试极限体积预算保护'.repeat(10),
      serverId: 'srv-1',
      serverName: '北京高性能主机节点名称一二三四五六七八'.repeat(2),
      sessionName: `deck_heavy_session_name_${idx}`,
    }));

    const extremePayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 7,
          waitingCount: 1,
          totalCount: 8,
          featuredIndex: 0,
          activeLabel: '主窗口标签'.repeat(20),
          urgentPrompt: '紧急提示文本'.repeat(40),
          pendingAsk: {
            ...baseAsk,
            recommendedAnswer: '批准执行'.repeat(30),
          },
          locale: 'zh-CN',
          activeItems: heavyItems,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    const extremeBytes = Buffer.byteLength(JSON.stringify(extremePayload), 'utf8');
    expect(extremeBytes).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    // Because 8 heavy CJK items exceed 4096 even with optional fields trimmed, pendingAsk is safely dropped
    // rather than truncating recommendedAnswer or overflowing APNs limits.
    expect(extremePayload.aps['content-state'].pendingAsk).toBeUndefined();
    expect(extremePayload.aps['content-state'].runningCount).toBe(7);
    expect(extremePayload.aps['content-state'].waitingCount).toBe(1);

    // Moderate overflow: trims pendingAsk.question first while keeping exact recommendedAnswer intact
    const moderateItems = heavyItems.slice(0, 5).map((item, idx) => ({
      ...item,
      label: `会话${idx}`,
      detail: '简短运行状态说明'.repeat(6),
      serverName: '主机1',
      sessionName: `deck_m_${idx}`,
    }));
    const moderatePayload = buildLiveActivityApnsPayload({
      aps: {
        timestamp: 1_700_000_000,
        event: 'update',
        'content-state': {
          runningCount: 4,
          waitingCount: 1,
          featuredIndex: 0,
          pendingAsk: {
            ...baseAsk,
            recommendedAnswer: '批准发布',
            recommendedLabel: '批准发布选项',
            title: '生产发布确认',
            question: '这是一个非常长的待确认问题说明文字用于验证优先裁剪问题字段而不是删除推荐答案'.repeat(8),
          },
          activeItems: moderateItems,
          updatedAt: 1_700_000_000_000,
        },
      },
    });
    expect(Buffer.byteLength(JSON.stringify(moderatePayload), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(moderatePayload.aps['content-state'].pendingAsk?.recommendedAnswer).toBe('批准发布');
  });

  it('enforces exact byte-verified budget trimming order: question -> recommendedLabel -> title -> non-pinned detail -> drop pendingAsk', () => {
    const makeOversizedFixture = (overrides: {
      question?: string;
      recommendedLabel?: string;
      title?: string;
      nonPinnedDetail?: string;
      pinnedDetail?: string;
      itemCount?: number;
    }) => {
      const count = overrides.itemCount ?? 8;
      const items = Array.from({ length: count }, (_, idx) => ({
        key: `session:srv-1:deck_b_${idx}`,
        label: `SessionLabel${idx}_`.repeat(3).slice(0, 46),
        badge: 'cc',
        colorHex: '#7c3aed',
        state: idx === 0 ? ('waiting' as const) : ('running' as const),
        stage: idx === 0 ? ('waiting' as const) : ('working' as const),
        round: 1,
        startedAt: 1_700_000_000_000 + idx * 1000,
        detail: idx === 0
          ? (overrides.pinnedDetail ?? 'PINNED_DETAIL_KEEP')
          : (overrides.nonPinnedDetail ?? `detail_${idx}_` + 'x'.repeat(100)),
        serverId: 'srv-1',
        serverName: 'NodeServer1234567890123456',
        sessionName: `deck_b_${idx}`,
      }));
      const ask = {
        serverId: 'srv-1',
        sessionName: 'deck_b_0',
        toolUseId: 'tool-order-1',
        userId: 'user-123',
        serverOrigin: SERVER_ORIGIN,
        replyAuth: `${Date.now()}.${'b'.repeat(32)}`,
        recommendedAnswer: 'EXACT_APPROVED_ANSWER',
        ...(overrides.recommendedLabel ? { recommendedLabel: overrides.recommendedLabel } : {}),
        ...(overrides.question ? { question: overrides.question } : {}),
        ...(overrides.title ? { title: overrides.title } : {}),
      };
      return {
        aps: {
          timestamp: 1_700_000_000,
          event: 'update' as const,
          'content-state': {
            runningCount: count - 1,
            waitingCount: 1,
            totalCount: count,
            featuredIndex: 0,
            activeItems: items,
            pendingAsk: ask,
            updatedAt: 1_700_000_000_000,
          },
        },
      };
    };
    const byteSize = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj), 'utf8');
    // Build a base payload that sits just under 4096 bytes using 3-byte CJK chars in details
    // so adding only `question` / `recommendedLabel` / `title` / small extra detail crosses 4096 bytes.
    const tuneDetailForBudget = (
      opts: { title?: string; recommendedLabel?: string; question?: string; pinnedDetail: string },
      headroomBytes: number,
    ): string => {
      const targetMax = APNS_MAX_PAYLOAD_BYTES - headroomBytes;
      let lo = 0;
      let hi = 120;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const probe = makeOversizedFixture({ ...opts, nonPinnedDetail: '详'.repeat(mid) });
        if (byteSize(probe) <= targetMax) lo = mid;
        else hi = mid - 1;
      }
      return '详'.repeat(lo);
    };

    // Step 0a: Adding question pushes strictly past 4096 -> ONLY question is trimmed; label, title, answer, and all details stay intact.
    const detail0a = tuneDetailForBudget(
      { pinnedDetail: '置'.repeat(100), title: 't'.repeat(70), recommendedLabel: 'l'.repeat(60) },
      120,
    );
    const step0aInput = makeOversizedFixture({
      nonPinnedDetail: detail0a,
      pinnedDetail: '置'.repeat(100),
      title: 't'.repeat(70),
      recommendedLabel: 'l'.repeat(60),
      question: '中'.repeat(155),
    });
    expect(byteSize(step0aInput)).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES);
    const step0aOut = buildLiveActivityApnsPayload(step0aInput);
    expect(byteSize(step0aOut)).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(step0aOut.aps['content-state'].pendingAsk?.recommendedAnswer).toBe('EXACT_APPROVED_ANSWER');
    expect(step0aOut.aps['content-state'].pendingAsk?.recommendedLabel).toBe('l'.repeat(60));
    expect(step0aOut.aps['content-state'].pendingAsk?.title).toBe('t'.repeat(70));
    expect((step0aOut.aps['content-state'].pendingAsk?.question ?? '').length).toBeLessThan(155);
    expect(step0aOut.aps['content-state'].activeItems?.[7]?.detail).toBe(detail0a);

    // Step 0b: With no question, adding recommendedLabel pushes strictly past 4096 -> ONLY label trimmed; title, answer, details intact.
    const detail0b = tuneDetailForBudget(
      { pinnedDetail: '置'.repeat(100), title: 't'.repeat(70) },
      80,
    );
    const step0bInput = makeOversizedFixture({
      nonPinnedDetail: detail0b,
      pinnedDetail: '置'.repeat(100),
      title: 't'.repeat(70),
      recommendedLabel: '标'.repeat(60),
    });
    expect(byteSize(step0bInput)).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES);
    const step0bOut = buildLiveActivityApnsPayload(step0bInput);
    expect(byteSize(step0bOut)).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(step0bOut.aps['content-state'].pendingAsk?.recommendedAnswer).toBe('EXACT_APPROVED_ANSWER');
    expect(step0bOut.aps['content-state'].pendingAsk?.title).toBe('t'.repeat(70));
    expect((step0bOut.aps['content-state'].pendingAsk?.recommendedLabel ?? '').length).toBeLessThan(60);
    expect(step0bOut.aps['content-state'].activeItems?.[7]?.detail).toBe(detail0b);

    // Step 0c: With no question/label, adding title pushes strictly past 4096 -> ONLY title trimmed; answer and details intact.
    const detail0c = tuneDetailForBudget({ pinnedDetail: '置'.repeat(100) }, 80);
    const step0cInput = makeOversizedFixture({
      nonPinnedDetail: detail0c,
      pinnedDetail: '置'.repeat(100),
      title: '题'.repeat(75),
    });
    expect(byteSize(step0cInput)).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES);
    const step0cOut = buildLiveActivityApnsPayload(step0cInput);
    expect(byteSize(step0cOut)).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(step0cOut.aps['content-state'].pendingAsk?.recommendedAnswer).toBe('EXACT_APPROVED_ANSWER');
    expect((step0cOut.aps['content-state'].pendingAsk?.title ?? '').length).toBeLessThan(75);
    expect(step0cOut.aps['content-state'].activeItems?.[7]?.detail).toBe(detail0c);

    // Step 1a: With no question/label/title, slight overflow trims non-pinned tail detail while keeping pinned item detail and exact answer intact.
    const overDetail1a = '详'.repeat(Math.min(120, detail0c.length + 10));
    const step1aInput = makeOversizedFixture({
      nonPinnedDetail: overDetail1a,
      pinnedDetail: '置'.repeat(100),
    });
    expect(byteSize(step1aInput)).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES);
    const step1aOut = buildLiveActivityApnsPayload(step1aInput);
    expect(byteSize(step1aOut)).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(step1aOut.aps['content-state'].pendingAsk?.recommendedAnswer).toBe('EXACT_APPROVED_ANSWER');
    expect(step1aOut.aps['content-state'].activeItems?.[0]?.detail).toBe('置'.repeat(100));
    expect((step1aOut.aps['content-state'].activeItems?.[7]?.detail ?? '').length).toBeLessThan(overDetail1a.length);
  });

  it('only signs pendingAsk for owners and participant-role sessions (blocks viewer, mixed-role viewer, and ambiguous roles)', async () => {
    const snapshot = {
      serverId: 'srv-1',
      mainSessions: [
        { name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' },
        { name: 'deck_b_brain', label: 'Session B', agentType: 'codex-sdk', state: 'permission' },
      ],
      subSessions: [
        { sessionName: 'deck_sub_manual1', label: 'Manual Sub', type: 'codex-sdk', state: 'permission', parentSession: 'deck_a_brain' },
      ],
      pendingQuestions: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_a_brain',
          toolUseId: 'tid-a',
          recommendedAnswer: 'Approve A',
          recommendedLabel: 'Approve A',
          questions: [{ header: 'A', question: 'Approve A?' }],
        },
      ],
    };
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [snapshot],
      hasActiveMobileSocketForUser: () => false,
    });

    const cases: Array<{ label: string; access: any; expectAsk: boolean }> = [
      {
        label: 'owner',
        access: { server: { id: 'srv-1', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' },
        expectAsk: true,
      },
      {
        label: 'full-participant',
        access: { server: { id: 'srv-1', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'server_share', shareRole: 'participant' },
        expectAsk: true,
      },
      {
        label: 'full-viewer',
        access: { server: { id: 'srv-1', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'server_share', shareRole: 'viewer' },
        expectAsk: false,
      },
      {
        label: 'full-viewer-with-session-participant-override',
        access: {
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'full',
          accessScope: 'server_share',
          shareRole: 'viewer',
          sessionRoles: new Map([['deck_a_brain', 'participant']]),
        },
        expectAsk: true,
      },
      {
        label: 'session-viewer',
        access: {
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'sessions',
          accessScope: 'session_share',
          shareRole: 'viewer',
          allowedBrainSessions: new Set(['deck_a_brain']),
          sessionRoles: new Map([['deck_a_brain', 'viewer']]),
        },
        expectAsk: false,
      },
      {
        label: 'session-mixed-target-viewer',
        access: {
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'sessions',
          accessScope: 'session_share',
          shareRole: 'participant',
          allowedBrainSessions: new Set(['deck_a_brain', 'deck_b_brain']),
          sessionRoles: new Map([['deck_a_brain', 'viewer'], ['deck_b_brain', 'participant']]),
        },
        expectAsk: false,
      },
      {
        label: 'session-mixed-target-participant',
        access: {
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'sessions',
          accessScope: 'session_share',
          shareRole: 'participant',
          allowedBrainSessions: new Set(['deck_a_brain', 'deck_b_brain']),
          sessionRoles: new Map([['deck_a_brain', 'participant'], ['deck_b_brain', 'viewer']]),
        },
        expectAsk: true,
      },
      {
        label: 'session-missing-session-role-ambiguous',
        access: {
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'sessions',
          accessScope: 'session_share',
          shareRole: 'participant',
          allowedBrainSessions: new Set(['deck_a_brain']),
          sessionRoles: new Map(),
        },
        expectAsk: false,
      },
      {
        label: 'missing-role-ambiguous',
        access: { server: { id: 'srv-1', name: 'Mac', status: 'online' } },
        expectAsk: false,
      },
    ];

    for (const tc of cases) {
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(0);
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [snapshot],
        hasActiveMobileSocketForUser: () => false,
      });
      resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
        accesses: [tc.access],
        earliestExpiresAt: null,
      });
      const t = makeTransport();
      mockDb.query.mockResolvedValueOnce(makeTokenRows(`user-role-${tc.label}`));
      await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
        userId: `user-role-${tc.label}`,
        transport: t.transport,
      });
      const ask = t.payloads[0]?.aps['content-state'].pendingAsk;
      if (tc.expectAsk) {
        expect(ask?.toolUseId, tc.label).toBe('tid-a');
      } else {
        expect(ask, tc.label).toBeUndefined();
      }
    }

    // Sub-session inherits parent role: viewer parent -> blocked, participant parent -> allowed
    const subSnapshot = {
      serverId: 'srv-1',
      mainSessions: [{ name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'idle' }],
      subSessions: [
        { sessionName: 'deck_sub_manual1', label: 'Manual Sub', type: 'codex-sdk', state: 'permission', parentSession: 'deck_a_brain' },
      ],
      pendingQuestions: [{
        serverId: 'srv-1',
        sessionName: 'deck_sub_manual1',
        toolUseId: 'tid-sub-1',
        recommendedAnswer: 'Approve Sub',
        recommendedLabel: 'Approve Sub',
        questions: [{ header: 'Sub', question: 'Approve sub?' }],
      }],
    };
    for (const [label, parentRole, expected] of [
      ['sub-parent-viewer', 'viewer', false],
      ['sub-parent-participant', 'participant', true],
    ] as const) {
      resetLiveActivityPushForTesting();
      setLiveActivityDebounceMsForTesting(0);
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [subSnapshot],
        hasActiveMobileSocketForUser: () => false,
      });
      resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValueOnce({
        accesses: [{
          server: { id: 'srv-1', name: 'Mac', status: 'online' },
          scope: 'sessions',
          accessScope: 'session_share',
          shareRole: parentRole,
          allowedBrainSessions: new Set(['deck_a_brain']),
          sessionRoles: new Map([['deck_a_brain', parentRole]]),
        }],
        earliestExpiresAt: null,
      });
      const t = makeTransport();
      mockDb.query.mockResolvedValueOnce([{
        ...makeTokenRows(`user-${label}`)[0]!,
        push_notification_types: [PUSH_NOTIFICATION_TYPE_WAITING_INPUT, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
      }]);
      await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
        userId: `user-${label}`,
        transport: t.transport,
      });
      if (expected) {
        expect(t.payloads[0]?.aps['content-state'].pendingAsk?.toolUseId, label).toBe('tid-sub-1');
      } else {
        expect(t.payloads[0]?.aps['content-state'].pendingAsk, label).toBeUndefined();
      }
    }
  });

  it('prevents secondary pushEvent hijacking, rotation drift, top-question-missing-detail borrow, cross-server collision, and >8-item overflow mismatch', async () => {
    // 1. A & B waiting; secondary pushEvent for B MUST NOT override A's urgentPrompt/label/featuredIndex/pendingAsk
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [
          { name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' },
          { name: 'deck_b_brain', label: 'Session B', agentType: 'codex-sdk', state: 'permission' },
        ],
        subSessions: [],
        pendingQuestions: [
          {
            serverId: 'srv-1',
            sessionName: 'deck_a_brain',
            toolUseId: 'tid-a',
            recommendedAnswer: 'Approve A',
            recommendedLabel: 'Approve A',
            questions: [{ header: 'A', question: 'Approve A?' }],
          },
          {
            serverId: 'srv-1',
            sessionName: 'deck_b_brain',
            toolUseId: 'tid-b',
            recommendedAnswer: 'Approve B',
            recommendedLabel: 'Approve B',
            questions: [{ header: 'B', question: 'Approve B?' }],
          },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const tSecondaryPush = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-sec-push'));
    await dispatchLiveActivityForPushEvent(
      mockDb as unknown as Database,
      makeEnv(),
      {
        userId: 'user-sec-push',
        serverId: 'srv-1',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        title: 'Session B',
        body: 'Approve B?',
        data: {
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          session: 'deck_b_brain',
          toolUseId: 'tid-b',
          recommendedAnswer: 'Approve B',
          recommendedLabel: 'Approve B',
          userId: 'user-sec-push',
          serverOrigin: SERVER_ORIGIN,
        },
      },
      tSecondaryPush.transport,
    );
    const st1 = tSecondaryPush.payloads[0]!.aps['content-state'];
    expect(st1.activeLabel).toBe('Session A');
    expect(st1.urgentPrompt).toBe('Approve A?');
    expect(st1.activeItems[st1.featuredIndex ?? 0]?.sessionName).toBe('deck_a_brain');
    expect(st1.pendingAsk?.sessionName).toBe('deck_a_brain');
    expect(st1.pendingAsk?.toolUseId).toBe('tid-a');

    // 2. Rotation must pin featuredIndex to active pendingAsk item (never rotate onto Session B while approving A)
    const tRot = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-sec-push'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-sec-push',
      reason: 'rotation',
      transport: tRot.transport,
    });
    // Because A is still pinned, digest deduplicates cleanly (no drifted featuredIndex push)
    expect(tRot.payloads).toHaveLength(0);

    // 3. First question item has NO detail/header; second has detail + recommendation -> MUST NOT borrow second
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(0);
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: [
          { name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' },
          { name: 'deck_b_brain', label: 'Session B', agentType: 'codex-sdk', state: 'permission' },
        ],
        subSessions: [],
        pendingQuestions: [
          { serverId: 'srv-1', sessionName: 'deck_a_brain', toolUseId: 'tid-empty' },
          {
            serverId: 'srv-1',
            sessionName: 'deck_b_brain',
            toolUseId: 'tid-b',
            recommendedAnswer: 'Approve B',
            questions: [{ header: 'B', question: 'Approve B?' }],
          },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const tNoBorrow = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-no-borrow'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-no-borrow',
      transport: tNoBorrow.transport,
    });
    expect(tNoBorrow.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // 4. Cross-server same sessionName ('deck_same'): srv-1 (no rec) vs srv-2 (with rec) -> no cross-server collision
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(0);
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [
        { server: { id: 'srv-1', name: 'One', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' },
        { server: { id: 'srv-2', name: 'Two', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' },
      ],
      earliestExpiresAt: null,
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId: 'srv-1',
          mainSessions: [{ name: 'deck_same', label: 'One Brain', agentType: 'claude-code-sdk', state: 'permission' }],
          subSessions: [],
          pendingQuestions: [{
            serverId: 'srv-1',
            sessionName: 'deck_same',
            toolUseId: 'tid-srv1',
            questions: [{ header: 'One', question: 'One question?' }],
          }],
        },
        {
          serverId: 'srv-2',
          mainSessions: [{ name: 'deck_same', label: 'Two Brain', agentType: 'codex-sdk', state: 'permission' }],
          subSessions: [],
          pendingQuestions: [{
            serverId: 'srv-2',
            sessionName: 'deck_same',
            toolUseId: 'tid-srv2',
            recommendedAnswer: 'Approve Two',
            questions: [{ header: 'Two', question: 'Two question?' }],
          }],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });
    const tCrossSrv = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-cross-srv'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-cross-srv',
      transport: tCrossSrv.transport,
    });
    expect(tCrossSrv.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // 5. >8 active items: 8 earlier waiting questions push the 9th question (with rec) off activeItems -> pendingAsk omitted
    resetLiveActivityPushForTesting();
    setLiveActivityDebounceMsForTesting(0);
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-1', name: 'Mac Studio', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' }],
      earliestExpiresAt: null,
    });
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId: 'srv-1',
        mainSessions: Array.from({ length: 9 }, (_, idx) => ({
          name: `deck_q_${idx}`,
          label: `Q ${idx}`,
          agentType: 'claude-code-sdk',
          state: 'permission',
        })),
        subSessions: [],
        pendingQuestions: [
          ...Array.from({ length: 8 }, (_, idx) => ({
            serverId: 'srv-1',
            sessionName: `deck_q_${idx}`,
            toolUseId: `tid-q-${idx}`,
            questions: [{ header: `H${idx}`, question: `Earlier question ${idx}?` }],
          })),
          {
            serverId: 'srv-1',
            sessionName: 'deck_q_8',
            toolUseId: 'tid-overflow',
            recommendedAnswer: 'Approve',
            questions: [{ header: 'Overflow', question: 'Pushed past 8?' }],
          },
        ],
      }],
      hasActiveMobileSocketForUser: () => false,
    });
    const tOverflow = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-overflow-8'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-overflow-8',
      transport: tOverflow.transport,
    });
    expect(tOverflow.payloads[0]!.aps['content-state'].activeItems).toHaveLength(8);
    expect(tOverflow.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();
  });

  it('deduplicates identical Live Activity state despite rotating replyAuth iatMs, and immediately dispatches on toolUseId change or clear', async () => {
    const makeSnap = (pendingQuestions: any[]) => ({
      serverId: 'srv-1',
      mainSessions: [{ name: 'deck_a_brain', label: 'Session A', agentType: 'claude-code-sdk', state: 'permission' }],
      subSessions: [],
      pendingQuestions,
    });
    const q1 = [{
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      toolUseId: 'tid-dedup-1',
      recommendedAnswer: 'Approve',
      recommendedLabel: 'Approve',
      questions: [{ header: 'Confirm', question: 'Dedup test?' }],
    }];
    const q2 = [{
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      toolUseId: 'tid-dedup-2',
      recommendedAnswer: 'Approve',
      recommendedLabel: 'Approve',
      questions: [{ header: 'Confirm', question: 'Dedup test?' }],
    }];

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [makeSnap(q1)],
      hasActiveMobileSocketForUser: () => false,
    });
    const t = makeTransport();
    const baseMs = 1_750_000_000_000;
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-dedup'));
    const r1 = await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-dedup',
      nowMs: baseMs + 100,
      transport: t.transport,
    });
    expect(r1.dispatched).toBe(1);

    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-dedup'));
    const r2 = await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-dedup',
      nowMs: baseMs + 200,
      transport: t.transport,
    });
    expect(r2).toEqual({ dispatched: 0, alertDelivered: false, skipped: 'unchanged' });

    // Switching toolUseId must dispatch immediately
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [makeSnap(q2)],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-dedup'));
    const r3 = await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-dedup',
      nowMs: baseMs + 300,
      transport: t.transport,
    });
    expect(r3.dispatched).toBe(1);
    expect(t.payloads[1]!.aps['content-state'].pendingAsk?.toolUseId).toBe('tid-dedup-2');

    // Clearing pendingAsk must dispatch immediately
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [makeSnap([])],
      hasActiveMobileSocketForUser: () => false,
    });
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-dedup'));
    const r4 = await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-dedup',
      nowMs: baseMs + 400,
      transport: t.transport,
    });
    expect(r4.dispatched).toBe(1);
    expect(t.payloads[2]!.aps['content-state'].pendingAsk).toBeUndefined();
  });

  it('purges incognito waits from both WsBridge and unresolvedWaitByServerSession and rejects non-string/invalid raw toolUseId via real WsBridge', async () => {
    const serverToken = 'daemon-incognito-toolid-tok';
    const bridgeDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-priv-la',
            user_id: 'user-priv-la',
            name: 'Mac',
            token_hash: sha256Hex(serverToken),
            owner_status: 'active',
            node_role: 'full',
            revoked_at: null,
            status: 'online',
          };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };
    const bridge = WsBridge.get('srv-priv-la');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-priv-la' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-priv-la', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [{ serverId: 'srv-priv-la', serverName: 'Mac', serverOnline: true, sessionName: 'deck_priv_brain', projectName: 'App', label: 'Priv Brain', state: 'idle', agentType: 'codex-sdk' }],
      servers: [{ id: 'srv-priv-la', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    const daemonWs = new (class extends EventEmitter {
      readyState = 1;
      send(_data: string | Buffer, _opts?: unknown, cb?: () => void) { cb?.(); }
      close() { this.readyState = 3; this.emit('close'); }
    })();
    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, makeEnv({ DB: bridgeDb }));
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-priv-la', token: serverToken }));
    await new Promise((r) => setTimeout(r, 25));
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_priv_brain', project: 'App', label: 'Priv Brain', state: 'idle', agentType: 'codex-sdk' }],
    }));
    await new Promise((r) => setTimeout(r, 25));

    // 1. Public ask.question enters both bridge and service cache
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-priv-1',
        sessionId: 'deck_priv_brain',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-priv-1',
          questions: [{ header: 'Secret', question: 'Hide me?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toHaveLength(1);

    // 2. Marking session incognito via session_list clears BOTH bridge AND unresolvedWaitByServerSession (no backfill)
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_priv_brain', project: 'App', label: 'Priv Brain', state: 'idle', agentType: 'codex-sdk', incognito: true }],
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);
    const tHidden = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-priv-la'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-priv-la',
      transport: tHidden.transport,
    });
    expect(tHidden.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // 3. Restoring session to non-incognito does NOT resurrect the old wait
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_priv_brain', project: 'App', label: 'Priv Brain', state: 'idle', agentType: 'codex-sdk', incognito: false }],
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);
    const tRestored = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-priv-la'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-priv-la',
      transport: tRestored.transport,
    });
    expect(tRestored.payloads[0]?.aps['content-state'].pendingAsk).toBeUndefined();

    // 4. Invalid raw payload.toolUseId values (object, boolean, number, whitespace, 513 chars) MUST NOT be eligible for signing
    let seq = 2;
    for (const badId of [{}, true, 123, '   ', 'x'.repeat(513)]) {
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          eventId: `evt-bad-${seq}`,
          sessionId: 'deck_priv_brain',
          ts: Date.now(),
          seq,
          epoch: 1,
          type: 'ask.question',
          payload: {
            toolUseId: badId,
            questions: [{ header: 'Bad', question: 'Should not sign?', options: [{ label: 'Yes (Recommended)' }] }],
          },
        },
      }));
      seq += 1;
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.[0]?.toolUseId).toBeUndefined();
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.[0]?.recommendedAnswer).toBeUndefined();
      const tBad = makeTransport();
      mockDb.query.mockResolvedValueOnce(makeTokenRows('user-priv-la'));
      await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
        userId: 'user-priv-la',
        transport: tBad.transport,
      });
      expect(tBad.payloads[0]?.aps['content-state'].pendingAsk).toBeUndefined();
    }

    // 5. Boundary valid 512-char string toolUseId IS accepted
    const boundaryId = 'y'.repeat(512);
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: `evt-boundary-${seq}`,
        sessionId: 'deck_priv_brain',
        ts: Date.now(),
        seq,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: boundaryId,
          questions: [{ header: 'OK', question: 'Boundary length ok?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.[0]?.toolUseId).toBe(boundaryId);
    const tBoundary = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeTokenRows('user-priv-la'));
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-priv-la',
      transport: tBoundary.transport,
    });
    expect(tBoundary.payloads[0]!.aps['content-state'].pendingAsk?.toolUseId).toBe(boundaryId);
  });

  it('hides and purges associated manual sub-session waits when parent becomes incognito without permanently marking child incognito', async () => {
    const serverToken = 'daemon-parent-incognito-tok';
    const bridgeDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-parent-priv',
            user_id: 'user-parent-priv',
            name: 'Mac',
            token_hash: sha256Hex(serverToken),
            owner_status: 'active',
            node_role: 'full',
            revoked_at: null,
            status: 'online',
          };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };
    const bridge = WsBridge.get('srv-parent-priv');
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (uid) => (uid === 'user-parent-priv' ? [bridge.getLiveActivitySessionsSnapshot()] : []),
      hasActiveMobileSocketForUser: () => false,
    });
    resolveGlobalTaskAccessDetailsForUserMock.mockResolvedValue({
      accesses: [{ server: { id: 'srv-parent-priv', name: 'Mac', status: 'online' }, scope: 'full', accessScope: 'owner', shareRole: 'owner' }],
      earliestExpiresAt: null,
    });
    listGlobalTaskSnapshotForUserMock.mockResolvedValue({
      tasks: [],
      brains: [
        { serverId: 'srv-parent-priv', serverName: 'Mac', serverOnline: true, sessionName: 'deck_priv_parent', projectName: 'Priv', label: 'Priv Parent', state: 'idle', agentType: 'codex-sdk' },
        { serverId: 'srv-parent-priv', serverName: 'Mac', serverOnline: true, sessionName: 'deck_pub_parent', projectName: 'Pub', label: 'Pub Parent', state: 'idle', agentType: 'claude-code-sdk' },
      ],
      servers: [{ id: 'srv-parent-priv', name: 'Mac', online: true }],
      stats: { h24: { completedCount: 0, avgDurationMs: null }, h48: { completedCount: 0, avgDurationMs: null }, w1: { completedCount: 0, avgDurationMs: null }, m1: { completedCount: 0, avgDurationMs: null } },
      ts: Date.now(),
    });
    const makeSubTokenRows = () => [{
      ...makeTokenRows('user-parent-priv')[0]!,
      push_notification_types: [PUSH_NOTIFICATION_TYPE_WAITING_INPUT, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
    }];

    const daemonWs = new (class extends EventEmitter {
      readyState = 1;
      send(_data: string | Buffer, _opts?: unknown, cb?: () => void) { cb?.(); }
      close() { this.readyState = 3; this.emit('close'); }
    })();
    bridge.handleDaemonConnection(daemonWs as never, bridgeDb as never, makeEnv({ DB: bridgeDb }));
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-parent-priv', token: serverToken }));
    await new Promise((r) => setTimeout(r, 25));
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_priv_parent', project: 'Priv', label: 'Priv Parent', state: 'idle', agentType: 'codex-sdk' },
        { name: 'deck_pub_parent', project: 'Pub', label: 'Pub Parent', state: 'idle', agentType: 'claude-code-sdk' },
      ],
    }));
    daemonWs.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'manual_sub_real',
      label: 'Manual Sub',
      parentSession: 'deck_priv_parent',
      sessionType: 'codex-sdk',
      state: 'permission',
    }));
    await new Promise((r) => setTimeout(r, 25));

    // 1. Sub-session gets ask.question while parent is public -> visible & signed
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-priv-1',
        sessionId: 'deck_sub_manual_sub_real',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-sub-priv-1',
          questions: [{ header: 'SubPriv', question: 'Hide child question?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    const snapBefore = bridge.getLiveActivitySessionsSnapshot();
    expect(snapBefore.subSessions.map((s) => s.sessionName)).toContain('deck_sub_manual_sub_real');
    expect(snapBefore.pendingQuestions?.map((q) => q.sessionName)).toContain('deck_sub_manual_sub_real');

    const tBefore = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeSubTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-parent-priv',
      transport: tBefore.transport,
    });
    expect(tBefore.payloads[0]!.aps['content-state'].pendingAsk?.sessionName).toBe('deck_sub_manual_sub_real');
    expect(tBefore.payloads[0]!.aps['content-state'].pendingAsk?.toolUseId).toBe('tool-sub-priv-1');

    // 2. Mark parent incognito -> child removed from subSessions & pendingQuestions, added to effective incognitoSessionNames, no backfill
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_priv_parent', project: 'Priv', label: 'Priv Parent', state: 'idle', agentType: 'codex-sdk', incognito: true },
        { name: 'deck_pub_parent', project: 'Pub', label: 'Pub Parent', state: 'idle', agentType: 'claude-code-sdk' },
      ],
    }));
    await new Promise((r) => setTimeout(r, 25));
    const snapHidden = bridge.getLiveActivitySessionsSnapshot();
    expect(snapHidden.subSessions).toEqual([]);
    expect(snapHidden.pendingQuestions).toEqual([]);
    expect(snapHidden.incognitoSessionNames).toContain('deck_priv_parent');
    expect(snapHidden.incognitoSessionNames).toContain('deck_sub_manual_sub_real');

    const tHidden = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeSubTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-parent-priv',
      transport: tHidden.transport,
    });
    expect(tHidden.payloads[0]!.aps['content-state'].urgentPrompt).toBeUndefined();
    expect(tHidden.payloads[0]!.aps['content-state'].pendingAsk).toBeUndefined();

    // 3. New question on child while parent is incognito is never captured or projected
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-priv-2',
        sessionId: 'deck_sub_manual_sub_real',
        ts: Date.now(),
        seq: 2,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-sub-priv-2',
          questions: [{ header: 'SubPriv', question: 'Must stay hidden?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);

    // 4. Unrelated public session keeps its own question & pendingAsk intact while parent is incognito
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-pub-ok-1',
        sessionId: 'deck_pub_parent',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-pub-ok-1',
          questions: [{ header: 'Pub', question: 'Keep public question?', options: [{ label: 'Go (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    const tPub = makeTransport();
    mockDb.query.mockResolvedValueOnce(makeSubTokenRows());
    await dispatchLiveActivityForUser(mockDb as unknown as Database, makeEnv(), {
      userId: 'user-parent-priv',
      transport: tPub.transport,
    });
    expect(tPub.payloads[0]!.aps['content-state'].pendingAsk?.sessionName).toBe('deck_pub_parent');
    expect(tPub.payloads[0]!.aps['content-state'].pendingAsk?.toolUseId).toBe('tool-pub-ok-1');

    // 5. Restoring parent to public does NOT resurrect old child waits, and allows NEW questions on child
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_priv_parent', project: 'Priv', label: 'Priv Parent', state: 'idle', agentType: 'codex-sdk', incognito: false },
        { name: 'deck_pub_parent', project: 'Pub', label: 'Pub Parent', state: 'idle', agentType: 'claude-code-sdk' },
      ],
    }));
    await new Promise((r) => setTimeout(r, 25));
    const snapRestored = bridge.getLiveActivitySessionsSnapshot();
    expect(snapRestored.pendingQuestions?.map((q) => q.sessionName)).toEqual(['deck_pub_parent']);
    expect(snapRestored.incognitoSessionNames).toBeUndefined();

    // Child is NOT permanently marked incognito -> a new question after parent becomes public IS captured
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-after-3',
        sessionId: 'deck_sub_manual_sub_real',
        ts: Date.now(),
        seq: 3,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-sub-after-3',
          questions: [{ header: 'After', question: 'New public child question?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.map((q) => q.sessionName)).toContain('deck_sub_manual_sub_real');

    // 6. Reparenting that child under an incognito parent via subsession.sync clears its wait immediately
    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_priv_parent', project: 'Priv', label: 'Priv Parent', state: 'idle', agentType: 'codex-sdk', incognito: true },
        { name: 'deck_pub_parent', project: 'Pub', label: 'Pub Parent', state: 'idle', agentType: 'claude-code-sdk' },
      ],
    }));
    daemonWs.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'manual_sub_reparent',
      label: 'Moved Sub',
      parentSession: 'deck_pub_parent',
      sessionType: 'codex-sdk',
      state: 'permission',
    }));
    await new Promise((r) => setTimeout(r, 20));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-move-1',
        sessionId: 'deck_sub_manual_sub_reparent',
        ts: Date.now(),
        seq: 1,
        epoch: 1,
        type: 'ask.question',
        payload: {
          toolUseId: 'tool-sub-move-1',
          questions: [{ header: 'Moved', question: 'Before reparent?', options: [{ label: 'Yes (Recommended)' }] }],
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.map((q) => q.sessionName)).toContain('deck_sub_manual_sub_reparent');
    daemonWs.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'manual_sub_reparent',
      label: 'Moved Sub',
      parentSession: 'deck_priv_parent',
      sessionType: 'codex-sdk',
      state: 'permission',
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions?.map((q) => q.sessionName)).not.toContain('deck_sub_manual_sub_reparent');
    expect(bridge.getLiveActivitySessionsSnapshot().incognitoSessionNames).toContain('deck_sub_manual_sub_reparent');
  });
});
