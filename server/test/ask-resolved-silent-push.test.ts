import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASK_ANSWER_RESOLVED_MSG } from '../../shared/ask-answer.js';
import {
  APNS_PUSH_TYPE_BACKGROUND,
  PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
} from '../../shared/push-notifications.js';
import { hashAskQuestionEventId } from '../src/util/ask-question-event-id.js';

const { http2ConnectMock } = vi.hoisted(() => ({
  http2ConnectMock: vi.fn(),
}));

vi.mock('node:http2', () => ({
  connect: (...args: unknown[]) => http2ConnectMock(...args),
}));

import { dispatchAskResolvedSilentPush, pushRoutes, setPushRelayConfigForTesting } from '../src/routes/push.js';

describe('dispatchAskResolvedSilentPush', () => {
  afterEach(() => {
    http2ConnectMock.mockReset();
    setPushRelayConfigForTesting(null);
    vi.unstubAllGlobals();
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

  it('relays via PUSH_RELAY_URL (and default app.im.codes) when APNs is absent, handles 410/400 and >512B eventId, and never falls back when APNs is configured', async () => {
    setPushRelayConfigForTesting({ attemptTimeoutMs: 1_000, backoffMs: [0, 0] });
    const validTokenOk = 'c'.repeat(64);
    const validTokenGone = 'd'.repeat(64);
    const deletedTokens: string[] = [];
    const relayCalls: Array<{ url: string; auth: string | null; redirect?: RequestRedirect; body: Record<string, unknown> }> = [];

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

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      relayCalls.push({
        url: String(input),
        auth: headers.get('authorization'),
        redirect: init?.redirect,
        body,
      });
      if (body.token === validTokenGone) {
        return new Response(JSON.stringify({ error: 'Unregistered', unregistered: true }), { status: 410 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    // 1. Explicit PUSH_RELAY_URL + PUSH_RELAY_CLIENT_SECRET (no APNs): relays with Bearer secret & deletes only 410 token.
    await dispatchAskResolvedSilentPush(
      {
        userId: 'user-1',
        serverId: 'srv-self',
        sessionName: 'deck_proj_brain',
        toolUseId: 'toolu_relay_1',
        eventId: 'evt_relay_1',
        resolvedAt: 1700000002000,
      },
      {
        DB: db,
        PUSH_RELAY_URL: 'https://relay.example.test/',
        PUSH_RELAY_CLIENT_SECRET: 'sec-123',
        SERVER_URL: 'https://self.example.test/',
      } as never,
    );
    expect(relayCalls).toHaveLength(2);
    expect(http2ConnectMock).not.toHaveBeenCalled();
    const okRelay = relayCalls.find((c) => c.body.token === validTokenOk)!;
    expect(okRelay.url).toBe('https://relay.example.test/api/push/relay');
    expect(okRelay.auth).toBe('Bearer sec-123');
    expect(okRelay.redirect).toBe('error');
    expect(okRelay.body).toEqual({
      kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
      token: validTokenOk,
      serverId: 'srv-self',
      session: 'deck_proj_brain',
      toolUseId: 'toolu_relay_1',
      questionEventId: 'evt_relay_1',
      resolvedAt: 1700000002000,
      userId: 'user-1',
      serverOrigin: 'https://self.example.test',
    });
    expect(deletedTokens).toEqual([validTokenGone]);

    // 2. Default relay (no PUSH_RELAY_URL, Android-only creds) never leaks PUSH_RELAY_CLIENT_SECRET, and hashes >512B eventId.
    relayCalls.length = 0;
    deletedTokens.length = 0;
    const raw1200ByteEventId = '问'.repeat(400);
    await dispatchAskResolvedSilentPush(
      {
        userId: 'user-1',
        serverId: 'srv-self',
        sessionName: 'deck_proj_brain',
        eventId: raw1200ByteEventId,
        resolvedAt: 1700000003000,
      },
      {
        DB: db,
        FCM_SERVICE_ACCOUNT_JSON: '{"project_id":"test"}',
        PUSH_RELAY_CLIENT_SECRET: 'must-not-leak',
        SERVER_URL: 'https://self.example.test',
      } as never,
    );
    expect(relayCalls).toHaveLength(2);
    const defaultOk = relayCalls.find((c) => c.body.token === validTokenOk)!;
    expect(defaultOk.url).toBe('https://app.im.codes/api/push/relay');
    expect(defaultOk.auth).toBeNull();
    expect(defaultOk.body.eventId).toBeUndefined();
    expect(defaultOk.body.questionEventId).toBeUndefined();
    expect(defaultOk.body.questionEventIdHash).toBe(hashAskQuestionEventId(raw1200ByteEventId));

    // 3. Legacy relay returning 400 fails soft without throwing, retrying, or deleting tokens.
    relayCalls.length = 0;
    deletedTokens.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      relayCalls.push({
        url: String(input),
        auth: new Headers(init?.headers).get('authorization'),
        redirect: init?.redirect,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ error: 'token, platform, title, body required' }), { status: 400 });
    }));
    await expect(
      dispatchAskResolvedSilentPush(
        {
          userId: 'user-1',
          serverId: 'srv-self',
          sessionName: 'deck_proj_brain',
          toolUseId: 'toolu_old_relay',
          resolvedAt: 1700000004000,
        },
        { DB: db, PUSH_RELAY_URL: 'https://old-relay.example.test' } as never,
      ),
    ).resolves.toBeUndefined();
    expect(relayCalls).toHaveLength(2);
    expect(deletedTokens).toEqual([]);

    // 4. When local APNs credentials ARE configured, send direct APNs only and NEVER fall back to relay even on APNs failure.
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    relayCalls.length = 0;
    http2ConnectMock.mockImplementation(() => {
      const client = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        destroy: vi.fn(),
        request() {
          const req = Object.assign(new EventEmitter(), {
            setEncoding: vi.fn(),
            close: vi.fn(),
            end() {
              queueMicrotask(() => {
                req.emit('response', { ':status': 500 });
                req.emit('data', '{"reason":"InternalServerError"}');
                req.emit('end');
              });
            },
          });
          return req;
        },
      });
      return client as never;
    });
    await dispatchAskResolvedSilentPush(
      {
        userId: 'user-1',
        serverId: 'srv-direct',
        sessionName: 'deck_proj_brain',
        toolUseId: 'toolu_direct_fail',
        resolvedAt: 1700000005000,
      },
      {
        DB: db,
        APNS_KEY: pem,
        APNS_KEY_ID: 'KEYID12345',
        APNS_TEAM_ID: 'TEAMID1234',
        PUSH_RELAY_URL: 'https://relay.example.test',
      } as never,
    );
    expect(http2ConnectMock).toHaveBeenCalled();
    expect(relayCalls).toHaveLength(0);
  });
});

describe('POST /api/push/relay ask_resolved_silent', () => {
  afterEach(() => {
    http2ConnectMock.mockReset();
    vi.unstubAllGlobals();
  });

  function createRelayApp(envRef: { current: Record<string, unknown> }) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = envRef.current;
      await next();
    });
    app.route('/api/push', pushRoutes);
    return app;
  }

  it('validates payloads, enforces secret and credential checks, relays background APNs push, handles >512B eventId/hash-only, and propagates 410 unregistered', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const apnsEnv = {
      APNS_KEY: pem,
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_BUNDLE_ID: 'app.imcodes',
      PUSH_RELAY_SECRET: 'relay-top-secret',
    };
    const envRef: { current: Record<string, unknown> } = { current: apnsEnv };
    const app = createRelayApp(envRef);

    const apnsRequests: Array<{ headers: Record<string, unknown>; body: string; host: string }> = [];
    const tokenOk = 'E'.repeat(64);
    const tokenGone = 'f'.repeat(64);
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
              apnsRequests.push({ headers, body, host });
              const tok = String(headers[':path'] ?? '').split('/').pop();
              const status = tok === tokenGone ? 410 : 200;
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

    const post = (payload: Record<string, unknown>, auth = 'Bearer relay-top-secret') =>
      app.request('/api/push/relay', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify(payload),
      });

    const basePayload = {
      kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
      token: tokenOk,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: 'toolu_1',
      questionEventId: 'evt_1',
      resolvedAt: 1700000010000,
      userId: 'user-1',
      serverOrigin: 'https://self.example.test/subpath',
    };

    // Auth enforcement
    expect((await post(basePayload, '')).status).toBe(401);
    expect((await post(basePayload, 'Bearer wrong')).status).toBe(401);

    // 400 validation failures
    expect((await post({ ...basePayload, token: 'bad-token' })).status).toBe(400);
    expect((await post({ ...basePayload, serverId: '  ' })).status).toBe(400);
    expect((await post({ ...basePayload, session: '' })).status).toBe(400);
    expect((await post({ ...basePayload, toolUseId: undefined, questionEventId: undefined })).status).toBe(400);
    expect((await post({ ...basePayload, toolUseId: undefined, questionEventId: undefined, questionEventIdHash: 'bad-hash' })).status).toBe(400);
    expect((await post({ ...basePayload, eventId: 'evt_other' })).status).toBe(400);
    expect((await post({ ...basePayload, resolvedAt: -1 })).status).toBe(400);
    expect((await post({ ...basePayload, resolvedAt: 'now' })).status).toBe(400);
    expect((await post({ ...basePayload, serverOrigin: 'not-a-url' })).status).toBe(400);
    expect((await post({ ...basePayload, serverOrigin: 'javascript:alert(1)' })).status).toBe(400);
    expect((await post({ ...basePayload, serverOrigin: 'ftp://evil.example' })).status).toBe(400);
    expect((await post({ ...basePayload, serverOrigin: 12345 })).status).toBe(400);
    expect((await post({ ...basePayload, toolUseId: 'x'.repeat(5000) })).status).toBe(400);

    // 503 when server has no push credentials at all
    envRef.current = { PUSH_RELAY_SECRET: 'relay-top-secret' };
    expect((await post(basePayload)).status).toBe(503);

    // 400 when server has Android-only credentials (no APNs)
    envRef.current = { PUSH_RELAY_SECRET: 'relay-top-secret', FCM_SERVICE_ACCOUNT_JSON: '{"project_id":"test"}' };
    expect((await post(basePayload)).status).toBe(400);
    expect(apnsRequests).toHaveLength(0);

    // 200 valid request with normalized origin & lowercase token
    envRef.current = apnsEnv;
    const okRes = await post(basePayload);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
    expect(apnsRequests).toHaveLength(1);
    expect(apnsRequests[0]!.headers[':path']).toBe(`/3/device/${tokenOk.toLowerCase()}`);
    expect(apnsRequests[0]!.headers['apns-push-type']).toBe(APNS_PUSH_TYPE_BACKGROUND);
    expect(apnsRequests[0]!.headers['apns-priority']).toBe('5');
    expect(apnsRequests[0]!.headers['apns-topic']).toBe('app.imcodes');
    expect(JSON.parse(apnsRequests[0]!.body)).toEqual({
      aps: { 'content-available': 1 },
      type: ASK_ANSWER_RESOLVED_MSG,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: 'toolu_1',
      eventId: 'evt_1',
      questionEventId: 'evt_1',
      resolvedAt: 1700000010000,
      userId: 'user-1',
      serverOrigin: 'https://self.example.test',
    });

    // 200 hash-only request (no toolUseId, no inline eventId)
    apnsRequests.length = 0;
    const validHash = hashAskQuestionEventId('very-long-id-source');
    const hashOnlyRes = await post({
      kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
      token: tokenOk,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      questionEventIdHash: validHash,
      resolvedAt: 1700000010001,
    });
    expect(hashOnlyRes.status).toBe(200);
    const hashOnlyBody = JSON.parse(apnsRequests[0]!.body) as Record<string, unknown>;
    expect(hashOnlyBody.toolUseId).toBeUndefined();
    expect(hashOnlyBody.eventId).toBeUndefined();
    expect(hashOnlyBody.questionEventId).toBeUndefined();
    expect(hashOnlyBody.questionEventIdHash).toBe(validHash);

    // 200 oversized >512B inline eventId converts to hash-only in APNs body
    apnsRequests.length = 0;
    const oversizedEventId = '长'.repeat(400);
    const oversizedRes = await post({
      kind: PUSH_RELAY_KIND_ASK_RESOLVED_SILENT,
      token: tokenOk,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      eventId: oversizedEventId,
      resolvedAt: 1700000010002,
    });
    expect(oversizedRes.status).toBe(200);
    const oversizedBody = JSON.parse(apnsRequests[0]!.body) as Record<string, unknown>;
    expect(oversizedBody.eventId).toBeUndefined();
    expect(oversizedBody.questionEventId).toBeUndefined();
    expect(oversizedBody.questionEventIdHash).toBe(hashAskQuestionEventId(oversizedEventId));

    // 410 unregistered propagated from APNs
    const goneRes = await post({ ...basePayload, token: tokenGone });
    expect(goneRes.status).toBe(410);
    expect(await goneRes.json()).toMatchObject({ unregistered: true });
  });
});
