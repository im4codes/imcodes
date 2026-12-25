import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASK_ANSWER_RESOLVED_MSG } from '../../shared/ask-answer.js';
import { APNS_PUSH_TYPE_BACKGROUND } from '../../shared/push-notifications.js';

const { http2ConnectMock } = vi.hoisted(() => ({
  http2ConnectMock: vi.fn(),
}));

vi.mock('node:http2', () => ({
  connect: (...args: unknown[]) => http2ConnectMock(...args),
}));

import { dispatchAskResolvedSilentPush } from '../src/routes/push.js';

describe('dispatchAskResolvedSilentPush', () => {
  afterEach(() => {
    http2ConnectMock.mockReset();
  });

  it('sends silent background APNs push to valid iOS tokens, deletes 410 tokens, and fails soft', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const validTokenOk = 'a'.repeat(64);
    const validTokenGone = 'b'.repeat(64);
    const deletedTokens: string[] = [];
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
              const token = String(headers[':path'] ?? '').split('/').pop();
              const status = token === validTokenGone ? 410 : 200;
              queueMicrotask(() => {
                req.emit('response', { ':status': status });
                req.emit('data', status === 410 ? '{"reason":"Unregistered"}' : '');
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
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM push_tokens')) {
          return [{ token: validTokenOk }, { token: validTokenGone }, { token: 'invalid-short' }];
        }
        return [];
      }),
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('DELETE FROM push_tokens')) {
          deletedTokens.push(String(params?.[0] ?? ''));
        }
        return { changes: 1 };
      }),
    };
    const env = {
      DB: db,
      APNS_KEY: pem,
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_BUNDLE_ID: 'app.imcodes',
      SERVER_URL: 'https://im.codes/',
    } as never;

    await dispatchAskResolvedSilentPush(
      {
        userId: 'user-1',
        serverId: 'srv-a',
        sessionName: 'deck_proj_brain',
        toolUseId: 'toolu_silent_1',
        eventId: 'evt_silent_1',
        resolvedAt: 1700000000000,
      },
      env,
    );

    // 1 prod request for ok token + 1 prod & 1 sandbox retry for 410 token = 3 total; invalid token skipped.
    expect(requests).toHaveLength(3);
    const okReq = requests.find((r) => String(r.headers[':path']).endsWith(validTokenOk))!;
    expect(okReq.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_BACKGROUND);
    expect(okReq.headers['apns-priority']).toBe('5');
    expect(okReq.headers['apns-topic']).toBe('app.imcodes');
    const parsedBody = JSON.parse(okReq.body) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      aps: { 'content-available': 1 },
      type: ASK_ANSWER_RESOLVED_MSG,
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      toolUseId: 'toolu_silent_1',
      eventId: 'evt_silent_1',
      questionEventId: 'evt_silent_1',
      resolvedAt: 1700000000000,
      userId: 'user-1',
      serverOrigin: 'https://im.codes',
    });
    expect((parsedBody.aps as Record<string, unknown>).alert).toBeUndefined();
    expect((parsedBody.aps as Record<string, unknown>).sound).toBeUndefined();
    expect((parsedBody.aps as Record<string, unknown>).badge).toBeUndefined();
    expect(deletedTokens).toEqual([validTokenGone]);

    // Oversized 1200-byte raw eventId omits inline eventId/questionEventId and emits bounded questionEventIdHash.
    requests.length = 0;
    const raw1200ByteEventId = '题'.repeat(400);
    const { hashAskQuestionEventId } = await import('../src/util/ask-question-event-id.js');
    await dispatchAskResolvedSilentPush(
      {
        userId: 'user-1',
        serverId: 'srv-a',
        sessionName: 'deck_proj_brain',
        toolUseId: `t${'u'.repeat(511)}`,
        eventId: raw1200ByteEventId,
        resolvedAt: 1700000000001,
      },
      env,
    );
    const overflowOkReq = requests.find((r) => String(r.headers[':path']).endsWith(validTokenOk))!;
    const overflowBody = JSON.parse(overflowOkReq.body) as Record<string, unknown>;
    expect(Buffer.byteLength(overflowOkReq.body, 'utf8')).toBeLessThanOrEqual(4096);
    expect(overflowBody.eventId).toBeUndefined();
    expect(overflowBody.questionEventId).toBeUndefined();
    expect(overflowBody.questionEventIdHash).toBe(hashAskQuestionEventId(raw1200ByteEventId));
    expect(overflowBody.toolUseId).toBe(`t${'u'.repeat(511)}`);

    // DB error fails soft without throwing.
    db.query.mockRejectedValueOnce(new Error('db down'));
    await expect(
      dispatchAskResolvedSilentPush(
        {
          userId: 'user-1',
          serverId: 'srv-a',
          sessionName: 'deck_proj_brain',
          toolUseId: 'toolu_silent_2',
          resolvedAt: 1700000001000,
        },
        env,
      ),
    ).resolves.toBeUndefined();
  });
});
