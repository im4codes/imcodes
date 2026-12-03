import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APNS_CATEGORY_ASK_QUESTION,
  APNS_CATEGORY_ASK_QUESTION_REPLY,
  ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
} from '../../shared/push-notifications.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';

const { dispatchPushMock } = vi.hoisted(() => ({
  dispatchPushMock: vi.fn(async () => {}),
}));

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: dispatchPushMock,
}));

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
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-1',
        ts: Date.now(),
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
      session: 'deck_proj_brain',
      type: 'ask.question',
      interactive: '1',
      toolUseId: 'toolu_rec_1',
      recommendedAnswer: '[Env] Staging (Recommended)',
      recommendedLabel: 'Staging (Recommended)',
    });

    // 2. Partial multi-question (no recommended on Q2) -> omits recommendedAnswer
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-ask-2',
        ts: Date.now(),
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
      session: 'deck_proj_brain',
      type: 'ask.question',
      interactive: '1',
      toolUseId: 'toolu_partial_2',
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
          toolUseId: 'toolu_stream_1',
          recommendedAnswer: longRec,
          recommendedLabel: 'AAA...',
          interactive: '1',
        },
      });

      expect(received).toHaveLength(1);
      const dataLine = received[0]!.split('\n').find((l) => l.startsWith('data: '));
      expect(dataLine).toBeDefined();
      const parsed = JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>;
      expect(parsed.data).toEqual({
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: 'ask.question',
        toolUseId: 'toolu_stream_1',
        recommendedAnswer: longRec,
        recommendedLabel: 'AAA...',
        interactive: '1',
      });
    } finally {
      unsubscribe();
      taskHub.stop();
    }
  });
});
