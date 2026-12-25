import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  APNS_CATEGORY_ASK_QUESTION,
  APNS_CATEGORY_ASK_QUESTION_REPLY,
  APNS_MAX_PAYLOAD_BYTES,
  ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES,
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
} from '../../shared/push-notifications.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '../../shared/remote-desktop.js';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_DELIVERY,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
} from '../../shared/ask-answer.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';

const { dispatchPushMock } = vi.hoisted(() => ({
  dispatchPushMock: vi.fn(async () => {}),
}));

vi.mock('../src/routes/push.js', async () => {
  const actual = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');
  return {
    ...actual,
    dispatchPush: dispatchPushMock,
  };
});

import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { PushStreamHub } from '../src/services/push-stream-hub.js';
import { sha256Hex, randomHex } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
    if (!this.closed) this.sent.push(typeof data === 'string' ? data : data.toString());
    cb?.();
  }
  close() { this.closed = true; this.readyState = 3; this.emit('close'); }
}

function makeFakeDb(serverId: string, userId = 'user-1', tokenHash = 'hash') {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes('FROM servers')) {
        return {
          id: serverId,
          user_id: userId,
          name: 'dev-box',
          token_hash: tokenHash,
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
}

describe('interactive ask.question push payload & APNs formatting', () => {
  afterEach(() => {
    WsBridge.getAll().clear();
    dispatchPushMock.mockClear();
  });

  it('sets APNs time-sensitive interruption-level and interactive categories only for ask.question pushes', async () => {
    const { buildApnsPayload } = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');
    const withRec = buildApnsPayload({
      userId: 'u1',
      title: 'dev-box · claude',
      body: 'Deploy?\n推荐: Yes (Recommended)',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      badge: 3,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: 'toolu_1',
        recommendedAnswer: '[Deploy] Yes (Recommended)',
        recommendedLabel: 'Yes (Recommended)',
        interactive: '1',
      },
    });
    expect(withRec).toMatchObject({
      aps: {
        alert: { title: 'dev-box · claude', body: 'Deploy?\n推荐: Yes (Recommended)' },
        sound: 'default',
        badge: 3,
        'mutable-content': 1,
        category: APNS_CATEGORY_ASK_QUESTION,
        'interruption-level': 'time-sensitive',
      },
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      type: 'ask.question',
      toolUseId: 'toolu_1',
      recommendedAnswer: '[Deploy] Yes (Recommended)',
      recommendedLabel: 'Yes (Recommended)',
      interactive: '1',
    });

    const replyOnly = buildApnsPayload({
      userId: 'u1',
      title: 'dev-box · claude',
      body: 'Pick branch',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: 'toolu_2',
        interactive: '1',
      },
    });
    expect((replyOnly.aps as Record<string, unknown>).category).toBe(APNS_CATEGORY_ASK_QUESTION_REPLY);
    expect((replyOnly.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');

    const nonAsk = buildApnsPayload({
      userId: 'u1',
      title: 'dev-box · claude',
      body: 'Done',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'session.idle',
      },
    });
    expect((nonAsk.aps as Record<string, unknown>).category).toBeUndefined();
    expect((nonAsk.aps as Record<string, unknown>)['interruption-level']).toBeUndefined();

    // Remote desktop & device_bind security alerts MUST be APNs time-sensitive (including under 4096-byte truncation).
    const remoteDesktop = buildApnsPayload({
      userId: 'u1',
      title: 'Remote Desktop Unlocked',
      body: `Auto-unlocked by agent ${'x'.repeat(5000)}`,
      type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      data: {
        serverId: 'srv-1',
        type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
      },
    });
    expect((remoteDesktop.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
    expect((remoteDesktop.aps as Record<string, unknown>).category).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(remoteDesktop), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);

    const deviceBind = buildApnsPayload({
      userId: 'u1',
      title: 'Device Bound',
      body: 'New controlled node bound',
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      data: { serverId: 'srv-1', type: PUSH_DATA_TYPE_DEVICE_BIND },
    });
    expect((deviceBind.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');

    // Older relay sender providing only data.type (without top-level type) still gets time-sensitive.
    const legacyUnlock = buildApnsPayload({
      userId: 'u1',
      title: 'Legacy Unlock',
      body: 'Unlocked',
      data: { serverId: 'srv-1', type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED },
    });
    expect((legacyUnlock.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');

    const legacyBind = buildApnsPayload({
      userId: 'u1',
      title: 'Legacy Bind',
      body: 'Bound',
      data: { serverId: 'srv-1', type: PUSH_DATA_TYPE_DEVICE_BIND },
    });
    expect((legacyBind.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
  });

  it('enriches ask.question dispatchPush payloads with recommended answer, skips partial defaults, and caps oversized answers', async () => {
    const serverId = `srv-${randomHex(4)}`;
    const token = randomHex(16);
    const db = makeFakeDb(serverId, 'user-1', sha256Hex(token));
    const env = { DB: db } as never;
    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, env);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token }));
    await vi.waitFor(() => expect(bridge.isAuthenticated).toBe(true));

    // 1. Recommended ask.question
    const ask1Ts = Date.now();
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-1',
        ts: ask1Ts,
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'toolu_rec_1',
          questions: [
            {
              header: 'Env',
              question: 'Which environment?',
              options: [{ label: 'Staging (Recommended)' }, { label: 'Prod' }],
            },
          ],
        },
      },
    }));
    await vi.waitFor(() => expect(dispatchPushMock).toHaveBeenCalledTimes(1));

    const recPush = dispatchPushMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(recPush.type).toBe(PUSH_NOTIFICATION_TYPE_WAITING_INPUT);
    expect(recPush.body).toBe('Which environment?\n推荐: Staging (Recommended)');
    expect(recPush.data).toEqual({
      serverId,
      serverName: 'dev-box',
      session: 'deck_proj_brain',
      type: 'ask.question',
      userId: 'user-1',
      interactive: '1',
      toolUseId: 'toolu_rec_1',
      eventId: 'evt-ask-1',
      questionEventId: 'evt-ask-1',
      askTs: String(ask1Ts),
      recommendedAnswer: '[Env] Staging (Recommended)',
      recommendedLabel: 'Staging (Recommended)',
    });

    // 2. Partial multi-question (no recommended on Q2) -> omits recommendedAnswer
    const ask2Ts = Date.now();
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-2',
        ts: ask2Ts,
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'toolu_partial_2',
          questions: [
            {
              header: 'Env',
              question: 'Which environment?',
              options: [{ label: 'Staging (Recommended)' }],
            },
            {
              header: 'Notes',
              question: 'Why?',
              options: [{ label: 'Hotfix' }, { label: 'Feature' }],
            },
          ],
        },
      },
    }));
    await vi.waitFor(() => expect(dispatchPushMock).toHaveBeenCalledTimes(2));

    const partialPush = dispatchPushMock.mock.calls[1]![0] as Record<string, unknown>;
    expect(partialPush.body).toBe('Which environment?');
    expect(partialPush.data).toEqual({
      serverId,
      serverName: 'dev-box',
      session: 'deck_proj_brain',
      type: 'ask.question',
      userId: 'user-1',
      interactive: '1',
      toolUseId: 'toolu_partial_2',
      eventId: 'evt-ask-2',
      questionEventId: 'evt-ask-2',
      askTs: String(ask2Ts),
    });

    // 3. Oversized recommended answer > 512 bytes -> omits recommendedAnswer
    const huge = 'X'.repeat(ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES + 20);
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-3',
        ts: Date.now(),
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'toolu_huge_3',
          questions: [
            {
              question: 'Confirm huge option?',
              options: [{ label: huge, recommended: true }],
            },
          ],
        },
      },
    }));
    await vi.waitFor(() => expect(dispatchPushMock).toHaveBeenCalledTimes(3));

    const hugePush = dispatchPushMock.mock.calls[2]![0] as Record<string, unknown>;
    expect((hugePush.data as Record<string, unknown>).recommendedAnswer).toBeUndefined();
    expect((hugePush.data as Record<string, unknown>).toolUseId).toBe('toolu_huge_3');

    // 4. Async nonBlocking ask.question carries askTs and nonBlocking: '1' for safe client-side pruning
    const ask4Ts = Date.now();
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-4',
        ts: ask4Ts,
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'codex-async-question:async-4',
          nonBlocking: true,
          questions: [{ question: 'Async prompt?', options: [{ label: 'Ok' }] }],
        },
      },
    }));
    await vi.waitFor(() => expect(dispatchPushMock).toHaveBeenCalledTimes(4));
    const asyncPush = dispatchPushMock.mock.calls[3]![0] as Record<string, unknown>;
    expect(asyncPush.data).toMatchObject({
      serverId,
      session: 'deck_proj_brain',
      type: 'ask.question',
      toolUseId: 'codex-async-question:async-4',
      askTs: String(ask4Ts),
      nonBlocking: '1',
    });
  });

  it('preserves ask.question interactive fields in GlobalTaskHub push_stream SSE payloads', async () => {
    const streamHub = new PushStreamHub();
    const taskHub = new GlobalTaskHub({ pushStreamHub: streamHub });
    const received: string[] = [];
    const unsubscribe = streamHub.subscribe('user-1', {
      credential: { kind: 'api_key', keyId: 'key-1' },
      send: (chunk) => {
        received.push(chunk);
        return true;
      },
      close: () => {},
    });

    try {
    const longToolUseId = 'toolu_' + 'z'.repeat(390);
    const longRec = 'A'.repeat(320);
    await taskHub.notifyPushStream(null, {
      userId: 'user-1',
      eventId: 'evt-stream-ask-1',
      title: 'dev-box · claude',
      body: 'Deploy?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: longToolUseId,
        userId: 'user-1',
        serverOrigin: 'https://app.im.codes',
        replyAuth: '1700000000000.0123456789abcdef0123456789abcdef',
        recommendedAnswer: longRec,
        recommendedLabel: 'L'.repeat(120),
        interactive: '1',
      },
    });

    expect(received).toHaveLength(1);
    const dataLine = received[0]!.split('\n').find((l) => l.startsWith('data: '));
    expect(dataLine).toBeDefined();
    const parsed = JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>;
    expect(parsed.data).toMatchObject({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      type: 'ask.question',
      toolUseId: longToolUseId,
      userId: 'user-1',
      serverOrigin: 'https://app.im.codes',
      replyAuth: '1700000000000.0123456789abcdef0123456789abcdef',
      recommendedAnswer: longRec,
      interactive: '1',
    });
    expect(String((parsed.data as Record<string, string>).recommendedLabel).length).toBeLessThanOrEqual(80);
    } finally {
      unsubscribe();
      taskHub.stop();
    }
  });

  it('caps serialized APNs JSON to <= 4096 UTF-8 bytes without corrupting toolUseId', async () => {
    const { buildApnsPayload } = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');
    const maxToolUseId = 'toolu_' + 'k'.repeat(500);
    const multibyteTitle = '机器\n"引号"' + '🚀'.repeat(400);
    const hugeBody = '请确认部署："生产" \\ 详情\n' + '中'.repeat(1800) + '\n推荐: Staging';
    const built = buildApnsPayload({
      userId: 'user-1',
      title: multibyteTitle,
      body: hugeBody,
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      badge: 99,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: maxToolUseId,
        userId: 'user-1',
        serverOrigin: 'https://app.im.codes',
        replyAuth: '1700000000000.0123456789abcdef0123456789abcdef',
        recommendedAnswer: 'A'.repeat(480),
        recommendedLabel: 'Staging',
        interactive: '1',
      },
    });
    const bytes = Buffer.byteLength(JSON.stringify(built), 'utf8');
    expect(bytes).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(built.toolUseId).toBe(maxToolUseId);
    expect((built.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');

    // Step 5 fallback when residual non-interactive metadata exceeds 4096 bytes -> drops excess keys and category
    const residualOverBudget = buildApnsPayload({
      userId: 'user-1',
      title: 'dev-box · claude',
      body: 'Approve deploy?',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: 'toolu_fallback_1',
        userId: 'user-1',
        serverOrigin: 'https://app.im.codes',
        replyAuth: '1700000000000.0123456789abcdef0123456789abcdef',
        recommendedAnswer: 'Yes',
        interactive: '1',
        customHugeDisplayMeta: '中'.repeat(1600),
      },
    });
    expect(Buffer.byteLength(JSON.stringify(residualOverBudget), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect((residualOverBudget.aps as Record<string, unknown>).category).toBeUndefined();
    expect(residualOverBudget.interactive).toBeUndefined();
    expect(residualOverBudget.toolUseId).toBeUndefined();
    expect(residualOverBudget.customHugeDisplayMeta).toBeUndefined();
    expect(residualOverBudget.serverId).toBe('srv-1');
    expect(residualOverBudget.session).toBe('deck_proj_brain');
    expect(residualOverBudget.type).toBe('ask.question');
  });

  it('enforces real Bearer auth, daemon ack/rejection/offline, and cross-account reply binding on POST /session/ask-answer', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const { requireAuth } = await import('../src/security/authorization.js');
    const { signPushReplyBinding, invalidatePushReplyBindingsForUser } = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');

    const serverId = `srv-${randomHex(4)}`;
    const daemonToken = randomHex(16);
    const keyUserA = `deck_a_${randomHex(8)}`;
    const keyUserB = `deck_b_${randomHex(8)}`;
    const keyUserANew = `deck_a_new_${randomHex(8)}`;
    const signingKey = 'test-jwt-signing-secret';
    const issuedAtMs = Date.now() - 10_000;

    const db = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT created_at FROM api_keys')) {
          return params[0] === 'key-a2' ? { created_at: issuedAtMs + 5_000 } : { created_at: issuedAtMs - 5_000 };
        }
        if (sql.includes('FROM api_keys')) {
          const h = params[0];
          if (h === sha256Hex(keyUserA)) {
            return { id: 'key-a1', user_id: 'user-a', user_status: 'active', sessions_valid_after: 0, password_must_change: false };
          }
          if (h === sha256Hex(keyUserB)) {
            return { id: 'key-b1', user_id: 'user-b', user_status: 'active', sessions_valid_after: 0, password_must_change: false };
          }
          if (h === sha256Hex(keyUserANew)) {
            return { id: 'key-a2', user_id: 'user-a', user_status: 'active', sessions_valid_after: 0, password_must_change: false };
          }
          return null;
        }
        if (sql.includes('FROM servers')) {
          return {
            id: serverId,
            user_id: 'user-a',
            name: 'dev-box',
            token_hash: sha256Hex(daemonToken),
            owner_status: 'active',
            actor_status: 'active',
            node_role: 'full',
            revoked_at: null,
          };
        }
        if (sql.includes('FROM server_shares') || sql.includes('FROM shared_tab')) {
          return null;
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };

    const app = new Hono<{ Bindings: { DB: typeof db; JWT_SIGNING_KEY: string; SERVER_URL: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: signingKey, SERVER_URL: 'https://app.im.codes' };
      await next();
    });
    app.use('/api/server/*', requireAuth());
    app.route('/api/server', sessionMgmtRoutes);

    const validBinding = signPushReplyBinding(signingKey, {
      userId: 'user-a',
      serverId,
      session: 'deck_proj_brain',
      toolUseId: 'toolu_real_1',
      serverOrigin: 'https://app.im.codes',
      iatMs: issuedAtMs,
    });

    // 1. Daemon offline -> 503 daemon_offline
    const offlineRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Yes',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toEqual({ error: 'daemon_offline' });

    // Authenticate controllable daemon WS (initially without daemon.hello capabilities)
    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, { DB: db } as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: daemonToken }));
    await vi.waitFor(() => expect(bridge.isAuthenticated).toBe(true));

    // Version mismatch 1: Daemon connected without daemon.hello -> rejected without dispatching
    const noHelloRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Yes',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(noHelloRes.status).toBe(422);
    expect(await noHelloRes.json()).toEqual({ error: ASK_ANSWER_ACK_ERRORS.CAPABILITY_UNSUPPORTED });
    expect(daemonWs.sent.some((s) => s.includes(ASK_ANSWER_COMMAND))).toBe(false);

    // Version mismatch 2: Baseline daemon with ask-answer-ack:v1 ONLY (missing ask-answer-question-binding:v1)
    daemonWs.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: serverId,
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [ASK_ANSWER_ACK_CAPABILITY_V1],
    }));
    const baselineOnlyRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Yes',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(baselineOnlyRes.status).toBe(422);
    expect(await baselineOnlyRes.json()).toEqual({ error: ASK_ANSWER_ACK_ERRORS.CAPABILITY_UNSUPPORTED });
    expect(daemonWs.sent.some((s) => s.includes(ASK_ANSWER_COMMAND))).toBe(false);

    // Advertise both ask-answer-ack:v1 and ask-answer-question-binding:v1
    daemonWs.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: serverId,
      helloEpoch: 2,
      sentAt: Date.now(),
      capabilities: [ASK_ANSWER_ACK_CAPABILITY_V1, ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1],
    }));

    // 2. Switched account UserB attempts to submit UserA's old notification -> 409 / 403 rejected
    const crossAccountRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserB}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Yes',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        replyAuth: validBinding,
      }),
    });
    expect(crossAccountRes.status).toBe(409);

    // 3. UserA re-logged in with newer API key created AFTER notification -> 403 notification_binding_expired
    const reLoggedInRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserANew}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Yes',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(reLoggedInRes.status).toBe(403);
    expect(await reLoggedInRes.json()).toEqual({ error: 'notification_binding_expired' });

    // 4. Daemon online rejects mismatched question via command.ack -> HTTP 409
    const reqMismatchPromise = app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Old Q1',
        toolUseId: 'toolu_real_1',
        commandId: 'cmd-real-mismatch',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    await vi.waitFor(() => expect(daemonWs.sent.some((s) => s.includes('cmd-real-mismatch'))).toBe(true));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      session: 'deck_proj_brain',
      commandId: 'cmd-real-mismatch',
      status: 'error',
      error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
    }));
    const mismatchRes = await reqMismatchPromise;
    expect(mismatchRes.status).toBe(409);
    expect(await mismatchRes.json()).toEqual({ error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH });

    // 5. Daemon online accepts via command.ack -> HTTP 200 ok: true
    const reqAcceptPromise = app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Ship it',
        toolUseId: 'toolu_real_1',
        commandId: 'cmd-real-ok',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    await vi.waitFor(() => expect(daemonWs.sent.some((s) => s.includes('cmd-real-ok'))).toBe(true));
    const forwarded = daemonWs.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === ASK_ANSWER_COMMAND && m.commandId === 'cmd-real-ok');
    expect(forwarded).toMatchObject({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_proj_brain',
      answer: 'Ship it',
      toolUseId: 'toolu_real_1',
      commandId: 'cmd-real-ok',
      requireToolUseId: true,
    });
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      session: 'deck_proj_brain',
      commandId: 'cmd-real-ok',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
    }));
    const acceptRes = await reqAcceptPromise;
    expect(acceptRes.status).toBe(200);
    expect(await acceptRes.json()).toEqual({
      ok: true,
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
    });

    // 6. Concurrent submissions sharing commandId: conflict vs matching retry
    const firstConcurrentPromise = bridge.dispatchAskAnswerAndAwaitAck({
      sessionName: 'deck_proj_brain',
      answer: 'Same answer',
      toolUseId: 'toolu_real_1',
      commandId: 'cmd-concurrent-1',
    }, { timeoutMs: 50 });
    await vi.waitFor(() => expect(daemonWs.sent.some((s) => s.includes('cmd-concurrent-1'))).toBe(true));

    // Different answer or target reusing the same in-flight commandId -> 409 conflict without disturbing first waiter
    const conflictRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Different answer',
        toolUseId: 'toolu_real_1',
        commandId: 'cmd-concurrent-1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT });

    // Matching concurrent retry joins existing entry; first request times out (50ms) without cancelling second waiter!
    const secondConcurrentPromise = bridge.dispatchAskAnswerAndAwaitAck({
      sessionName: 'deck_proj_brain',
      answer: 'Same answer',
      toolUseId: 'toolu_real_1',
      commandId: 'cmd-concurrent-1',
    }, { timeoutMs: 2_000 });
    await expect(firstConcurrentPromise).resolves.toEqual({ status: 'timeout' });

    // Late ack at 80ms still reaches the surviving second concurrent waiter cleanly
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      session: 'deck_proj_brain',
      commandId: 'cmd-concurrent-1',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
    }));
    await expect(secondConcurrentPromise).resolves.toEqual({
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
    });

    // Daemon unconfirmed timeout ack -> HTTP 504 { error: 'ask_answer_unconfirmed', unconfirmed: true }
    const reqUnconfirmedPromise = app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'Slow provider',
        toolUseId: 'toolu_real_1',
        commandId: 'cmd-real-unconfirmed',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    await vi.waitFor(() => expect(daemonWs.sent.some((s) => s.includes('cmd-real-unconfirmed'))).toBe(true));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      session: 'deck_proj_brain',
      commandId: 'cmd-real-unconfirmed',
      status: 'error',
      error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
    }));
    const unconfirmedRes = await reqUnconfirmedPromise;
    expect(unconfirmedRes.status).toBe(504);
    expect(await unconfirmedRes.json()).toEqual({ error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED, unconfirmed: true });

    // 7. After logout invalidation, the same notification binding fails 403 before reaching daemon
    const sentBeforeLogout = daemonWs.sent.length;
    invalidatePushReplyBindingsForUser('user-a', issuedAtMs + 10);
    const revokedRes = await app.request(`/api/server/${serverId}/session/ask-answer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyUserA}`,
        'Content-Type': 'application/json',
        'x-imcodes-expected-user-id': 'user-a',
      },
      body: JSON.stringify({
        sessionName: 'deck_proj_brain',
        answer: 'After logout',
        toolUseId: 'toolu_real_1',
        expectedUserId: 'user-a',
        expectedServerOrigin: 'https://app.im.codes',
        replyAuth: validBinding,
      }),
    });
    expect(revokedRes.status).toBe(403);
    expect(await revokedRes.json()).toEqual({ error: 'notification_binding_expired' });
    expect(daemonWs.sent.length).toBe(sentBeforeLogout);
  });

  it('generates distinct eventIds for repeated identical security alerts and propagates the same eventId to Hub, APNs, and relay', async () => {
    const { notifyRemoteDesktopAutoUnlock, notifyMcpAutoUnlock } = await import('../src/services/remote-desktop-auto-unlock-notification.js');
    const { notifyDeviceBind } = await import('../src/services/device-bind-notification.js');
    const { dispatchPush, buildApnsPayload } = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');

    const sentPayloads: Array<{ eventId?: string; title: string; body: string; data?: Record<string, string> }> = [];
    const fakeDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return [{
            user_status: 'active',
            push_enabled_server_ids: null,
            push_notification_types: [PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP],
            has_live_activity_tokens: false,
            token: 'a'.repeat(64),
            platform: 'ios',
            notification_types: [PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP],
          }];
        }
        if (sql.includes('UPDATE users SET badge_count')) {
          return [{ badge_count: 1 }];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM servers')) return { user_id: 'u-sec', name: 'Office Mac' };
        if (sql.includes('FROM users')) return { display_name: 'Owner', username: 'owner', push_notification_types: null };
        if (sql.includes('FROM api_keys')) return { label: 'Laptop' };
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
    };
    const fakeDispatch = vi.fn(async (p: { eventId?: string; title: string; body: string; data?: Record<string, string> }) => {
      sentPayloads.push(p);
    });

    // Two identical remote-desktop auto-unlock events MUST get distinct eventIds matching data.eventId.
    const rdEvent = {
      serverId: 'srv-mac',
      sessionId: 'sess-1',
      userId: 'u-sec',
      actor: { source: 'account' as const, userId: 'u-sec' },
    };
    await notifyRemoteDesktopAutoUnlock(fakeDb as never, {} as never, rdEvent, { dispatchPush: fakeDispatch });
    await notifyRemoteDesktopAutoUnlock(fakeDb as never, {} as never, rdEvent, { dispatchPush: fakeDispatch });
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.eventId).toBeTruthy();
    expect(sentPayloads[0]!.eventId).toBe(sentPayloads[0]!.data?.eventId);
    expect(sentPayloads[1]!.eventId).toBe(sentPayloads[1]!.data?.eventId);
    expect(sentPayloads[0]!.eventId).not.toBe(sentPayloads[1]!.eventId);

    // Two identical MCP auto-unlock events MUST get distinct eventIds.
    const mcpEvent = { targetServerId: 'srv-mac', sourceServerId: 'srv-ctrl', userId: 'u-sec' };
    await notifyMcpAutoUnlock(fakeDb as never, {} as never, mcpEvent, { dispatchPush: fakeDispatch });
    await notifyMcpAutoUnlock(fakeDb as never, {} as never, mcpEvent, { dispatchPush: fakeDispatch });
    expect(sentPayloads[2]!.eventId).not.toBe(sentPayloads[3]!.eventId);
    expect(sentPayloads[2]!.eventId).toBe(sentPayloads[2]!.data?.eventId);

    // Two identical device bind events MUST get distinct eventIds.
    const bindEvent = { userId: 'u-sec', serverId: 'srv-mac', deviceName: 'Office Mac', source: 'daemon_bind' as const, keyId: 'k1' };
    await notifyDeviceBind(fakeDb as never, {} as never, bindEvent, { dispatchPush: fakeDispatch });
    await notifyDeviceBind(fakeDb as never, {} as never, bindEvent, { dispatchPush: fakeDispatch });
    expect(sentPayloads[4]!.eventId).not.toBe(sentPayloads[5]!.eventId);
    expect(sentPayloads[4]!.eventId).toBe(sentPayloads[4]!.data?.eventId);

    // dispatchPush without explicit eventId assigns distinct eventIds to consecutive security alerts
    // and propagates the EXACT same eventId to both GlobalTaskHub and relay POST body (data.eventId + eventId).
    const hubEvents: Array<{ eventId: string }> = [];
    const streamEvents: Array<{ eventId: string; data?: Record<string, string> }> = [];
    const relayBodies: Array<{ eventId?: string; type?: string; data?: Record<string, string> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      relayBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const fakeHub = {
      notifyPushNotification: vi.fn(async (_db: unknown, ev: { eventId: string }) => { hubEvents.push(ev); }),
      notifyPushStream: vi.fn(async (_db: unknown, ev: { eventId: string; data?: Record<string, string> }) => { streamEvents.push(ev); }),
    };
    const relayEnv = { DB: fakeDb, PUSH_RELAY_URL: 'https://relay.example' } as never;
    try {
      await dispatchPush(
        {
          userId: 'u-sec',
          serverId: 'srv-mac',
          type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
          title: 'Remote Desktop Unlocked',
          body: 'Same copy',
          data: { serverId: 'srv-mac', type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED },
        },
        fakeDb as never,
        relayEnv,
        { globalHub: fakeHub as never },
      );
      await dispatchPush(
        {
          userId: 'u-sec',
          serverId: 'srv-mac',
          type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
          title: 'Remote Desktop Unlocked',
          body: 'Same copy',
          data: { serverId: 'srv-mac', type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED },
        },
        fakeDb as never,
        relayEnv,
        { globalHub: fakeHub as never },
      );
    } finally {
      fetchSpy.mockRestore();
    }
    expect(hubEvents).toHaveLength(2);
    expect(streamEvents).toHaveLength(2);
    expect(relayBodies).toHaveLength(2);
    expect(hubEvents[0]!.eventId).not.toBe(hubEvents[1]!.eventId);
    expect(streamEvents[0]!.eventId).toBe(hubEvents[0]!.eventId);
    expect(streamEvents[1]!.eventId).toBe(hubEvents[1]!.eventId);
    expect(relayBodies[0]!.eventId).toBe(hubEvents[0]!.eventId);
    expect(relayBodies[0]!.data?.eventId).toBe(hubEvents[0]!.eventId);
    expect(relayBodies[1]!.eventId).toBe(hubEvents[1]!.eventId);
    expect(relayBodies[1]!.data?.eventId).toBe(hubEvents[1]!.eventId);

    // APNs payload built from the propagated event carries the same eventId and time-sensitive level.
    const apns0 = buildApnsPayload({
      userId: 'u-sec',
      eventId: relayBodies[0]!.eventId,
      type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      title: 'Remote Desktop Unlocked',
      body: 'Same copy',
      data: relayBodies[0]!.data,
    });
    expect(apns0.eventId).toBe(hubEvents[0]!.eventId);
    expect((apns0.aps as Record<string, unknown>)['interruption-level']).toBe('time-sensitive');
  });

  it('dispatchPush forwards raw questionEventId separately from hashed delivery eventId and keeps full 257-512 char toolUseId', async () => {
    const { dispatchPush } = await vi.importActual<typeof import('../src/routes/push.js')>('../src/routes/push.js');
    const fakeDb = {
      query: vi.fn(async () => [{
        user_status: 'active',
        push_enabled_server_ids: ['srv-ask'],
        push_notification_types: ['waiting_input'],
        has_live_activity_tokens: false,
        token: null,
        platform: null,
        notification_types: null,
      }]),
    };
    const captured: Array<Record<string, unknown>> = [];
    const fakeHub = {
      notifyPushNotification: vi.fn(async (_db: unknown, ev: Record<string, unknown>) => { captured.push(ev); }),
      notifyPushStream: vi.fn(async () => undefined),
    };
    const longEventId = `evt_raw_${'a'.repeat(180)}`;
    const longToolUseId = `toolu_${'t'.repeat(320)}`;

    // 1. toolUseId-less long eventId (> 128 UTF-8 bytes)
    await dispatchPush(
      {
        userId: 'u-ask',
        serverId: 'srv-ask',
        type: 'waiting_input',
        title: 'Question 1',
        body: 'Body 1',
        suppressMobilePush: true,
        data: {
          type: 'ask.question',
          serverId: 'srv-ask',
          session: 'deck_proj_brain',
          eventId: longEventId,
        },
      },
      fakeDb as never,
      { DB: fakeDb } as never,
      { globalHub: fakeHub as never },
    );

    // 2. Dual long IDs: long eventId (> 128 bytes) + 326-char toolUseId
    await dispatchPush(
      {
        userId: 'u-ask',
        serverId: 'srv-ask',
        type: 'waiting_input',
        title: 'Question 2',
        body: 'Body 2',
        suppressMobilePush: true,
        data: {
          type: 'ask.question',
          serverId: 'srv-ask',
          session: 'deck_proj_brain',
          eventId: longEventId,
          toolUseId: longToolUseId,
        },
      },
      fakeDb as never,
      { DB: fakeDb } as never,
      { globalHub: fakeHub as never },
    );

    expect(captured).toHaveLength(2);
    expect(String(captured[0]!.eventId)).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(captured[0]!.questionEventId).toBe(longEventId);
    expect(captured[0]!.toolUseId).toBeUndefined();

    expect(String(captured[1]!.eventId)).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(captured[1]!.questionEventId).toBe(longEventId);
    expect(captured[1]!.toolUseId).toBe(longToolUseId);

    // 3. 1200-byte raw eventId (no toolUseId) and 512-char toolUseId composite eventId (>512 bytes)
    //    must emit questionEventIdHash (never drop identity or confuse delivery eventId with questionEventId).
    const raw1200ByteEventId = '题'.repeat(400);
    const maxToolUseId = `toolu_${'m'.repeat(506)}`; // 512 chars
    const compositeEventId = `ask:deck_proj_brain:${maxToolUseId}`; // > 512 bytes
    const { hashAskQuestionEventId } = await import('../src/util/ask-question-event-id.js');
    captured.length = 0;

    await dispatchPush(
      {
        userId: 'u-ask',
        serverId: 'srv-ask',
        type: 'waiting_input',
        title: 'Question 3',
        body: 'Body 3',
        suppressMobilePush: true,
        data: {
          type: 'ask.question',
          serverId: 'srv-ask',
          session: 'deck_proj_brain',
          questionEventIdHash: hashAskQuestionEventId(raw1200ByteEventId),
        },
      },
      fakeDb as never,
      { DB: fakeDb } as never,
      { globalHub: fakeHub as never },
    );
    await dispatchPush(
      {
        userId: 'u-ask',
        serverId: 'srv-ask',
        type: 'waiting_input',
        title: 'Question 4',
        body: 'Body 4',
        suppressMobilePush: true,
        data: {
          type: 'ask.question',
          serverId: 'srv-ask',
          session: 'deck_proj_brain',
          eventId: compositeEventId,
          toolUseId: maxToolUseId,
        },
      },
      fakeDb as never,
      { DB: fakeDb } as never,
      { globalHub: fakeHub as never },
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]!.questionEventId).toBeUndefined();
    expect(captured[0]!.questionEventIdHash).toBe(hashAskQuestionEventId(raw1200ByteEventId));
    expect(captured[0]!.toolUseId).toBeUndefined();

    expect(captured[1]!.questionEventId).toBeUndefined();
    expect(captured[1]!.questionEventIdHash).toBe(hashAskQuestionEventId(compositeEventId));
    expect(captured[1]!.toolUseId).toBe(maxToolUseId);
  });
});
