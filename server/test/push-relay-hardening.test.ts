import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_PLATFORM_IOS,
  PUSH_RELAY_KIND_LIVE_ACTIVITY,
} from '../../shared/push-notifications.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';

const { dispatchLiveActivityMock, useRealDispatchLiveActivity } = vi.hoisted(() => ({
  dispatchLiveActivityMock: vi.fn(),
  useRealDispatchLiveActivity: { value: false },
}));

vi.mock('../src/services/live-activity-push.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/live-activity-push.js')>('../src/services/live-activity-push.js');
  return {
    ...actual,
    dispatchLiveActivityForPushEvent: (...args: unknown[]) =>
      useRealDispatchLiveActivity.value
        ? (actual.dispatchLiveActivityForPushEvent as (...a: unknown[]) => unknown)(...args)
        : dispatchLiveActivityMock(...args),
  };
});

import {
  dispatchPush,
  relayLiveActivityPush,
  setPushRelayConfigForTesting,
} from '../src/routes/push.js';
import {
  resetLiveActivityPushForTesting,
  setLiveActivityTransportTimeoutMsForTesting,
} from '../src/services/live-activity-push.js';
import { USER_STATUS } from '../../shared/user-status.js';

const VALID_LA_TOKEN_64 = 'a1b2c3d4'.repeat(8);

interface RelayCallRecord {
  url: string;
  headers: Record<string, string>;
  redirect?: RequestRedirect;
  body: Record<string, unknown>;
  signal?: AbortSignal | null;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeDb(tokens: string[], hasLiveActivityTokens = false) {
  let badge = 0;
  const deletedTokens: string[] = [];
  let badgeIncrements = 0;
  const db: Database = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM users usr')) {
        if (tokens.length === 0) {
          return [{
            user_status: USER_STATUS.ACTIVE,
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: hasLiveActivityTokens,
            token: null,
            platform: null,
            notification_types: null,
          }];
        }
        return tokens.map((token) => ({
          user_status: USER_STATUS.ACTIVE,
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: hasLiveActivityTokens,
          token,
          platform: PUSH_PLATFORM_IOS,
          notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
        }));
      }
      if (sql.includes('FROM live_activity_tokens la')) {
        if (!hasLiveActivityTokens) return [];
        return [{
          user_status: USER_STATUS.ACTIVE,
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          push_token_notification_type_lists: [LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES],
          token: VALID_LA_TOKEN_64,
          token_kind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
          bundle_id: 'com.im.codes',
          locale: 'en',
        }];
      }
      if (sql.includes('UPDATE users SET badge_count')) {
        badge += 1;
        badgeIncrements += 1;
        return [{ badge_count: badge }];
      }
      return [];
    }),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('DELETE FROM push_tokens') && typeof params?.[0] === 'string') {
        deletedTokens.push(params[0]);
      }
      return { changes: 1 };
    }),
    exec: vi.fn(async () => {}),
    transaction: vi.fn(async <T>(fn: (tx: Database) => Promise<T>) => fn(db)),
  };
  return {
    db,
    deletedTokens,
    getBadgeIncrements: () => badgeIncrements,
  };
}

function makeRelayEnv(): Env {
  return {
    PUSH_RELAY_URL: 'https://relay.example.test',
    PUSH_RELAY_CLIENT_SECRET: 'relay-secret-123',
    JWT_SIGNING_KEY: 'jwt-signing-secret',
    SERVER_URL: 'https://self.example.test',
  } as unknown as Env;
}

function makeRelayRecorder(handler: (call: RelayCallRecord, attempt: number) => Promise<Response>) {
  const calls: RelayCallRecord[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const rawHeaders = init?.headers as Record<string, string> | undefined;
    const call: RelayCallRecord = {
      url: String(input),
      headers: { ...(rawHeaders ?? {}) },
      redirect: init?.redirect,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      signal: init?.signal,
    };
    calls.push(call);
    return handler(call, calls.length);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

describe('push relay retry hardening & non-blocking fan-out', () => {
  beforeEach(() => {
    useRealDispatchLiveActivity.value = false;
    setPushRelayConfigForTesting({ attemptTimeoutMs: 1_000, backoffMs: [0, 0] });
    dispatchLiveActivityMock.mockReset();
    dispatchLiveActivityMock.mockResolvedValue({ dispatched: 0, alertDelivered: false });
  });

  afterEach(() => {
    useRealDispatchLiveActivity.value = false;
    setPushRelayConfigForTesting(null);
    resetLiveActivityPushForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries relayPush across each independent transient error branch and HTTP 429/502/503/504 with preserved auth/redirect/fresh AbortSignal', async () => {
    const transientCases: Array<{ label: string; fail: () => Promise<Response> }> = [
      { label: 'TimeoutError', fail: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } },
      { label: 'AbortError', fail: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } },
      { label: 'bare TypeError fetch failed', fail: async () => { throw new TypeError('fetch failed'); } },
      { label: 'plain Error direct ECONNRESET', fail: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); } },
      { label: 'plain Error direct UND_ERR_SOCKET', fail: async () => { throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }); } },
      { label: 'plain Error cause UND_ERR_CONNECT_TIMEOUT', fail: async () => { throw Object.assign(new Error('connect failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); } },
      { label: 'HTTP 429', fail: async () => new Response('rate limit', { status: 429 }) },
      { label: 'HTTP 502', fail: async () => new Response('bad gateway', { status: 502 }) },
      { label: 'HTTP 503', fail: async () => new Response('unavailable', { status: 503 }) },
      { label: 'HTTP 504', fail: async () => new Response('gateway timeout', { status: 504 }) },
    ];

    for (const tc of transientCases) {
      const { db, deletedTokens } = makeDb(['tok-ios-1']);
      const { calls } = makeRelayRecorder(async (_call, attempt) => {
        if (attempt === 1) return tc.fail();
        return new Response('', { status: 200 });
      });

      await dispatchPush({
        userId: 'u-1',
        title: 'Question',
        body: 'Proceed?',
        type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        data: {
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          type: PUSH_DATA_TYPE_ASK_QUESTION,
          toolUseId: 'tool-1',
        },
      }, db, makeRelayEnv());

      expect(calls, tc.label).toHaveLength(2);
      expect(calls[0]!.url, tc.label).toBe('https://relay.example.test/api/push/relay');
      expect(calls[0]!.headers.Authorization, tc.label).toBe('Bearer relay-secret-123');
      expect(calls[1]!.headers.Authorization, tc.label).toBe('Bearer relay-secret-123');
      expect(calls[0]!.redirect, tc.label).toBe('error');
      expect(calls[1]!.redirect, tc.label).toBe('error');
      expect(calls[0]!.body, tc.label).toEqual(calls[1]!.body);
      expect(calls[0]!.signal, tc.label).toBeTruthy();
      expect(calls[1]!.signal, tc.label).toBeTruthy();
      expect(calls[0]!.signal, tc.label).not.toBe(calls[1]!.signal);
      expect(deletedTokens, tc.label).toEqual([]);
    }
  });

  it('does not retry unknown non-network Errors', async () => {
    const { db } = makeDb(['tok-non-net']);
    const { calls } = makeRelayRecorder(async () => {
      throw new Error('unexpected serialization bug');
    });
    await dispatchPush({
      userId: 'u-1',
      title: 'T',
      body: 'B',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv());
    expect(calls).toHaveLength(1);
  });

  it('caps relayPush at 3 attempts on persistent transient errors and succeeds on attempt 3', async () => {
    const { db } = makeDb(['tok-ios-3']);
    const { calls: successOn3 } = makeRelayRecorder(async (_call, attempt) => {
      if (attempt < 3) return new Response('down', { status: 503 });
      return new Response('', { status: 200 });
    });
    await dispatchPush({
      userId: 'u-1',
      title: 'T',
      body: 'B',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv());
    expect(successOn3).toHaveLength(3);

    const { calls: failAll3 } = makeRelayRecorder(async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    await dispatchPush({
      userId: 'u-1',
      title: 'T',
      body: 'B',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv());
    expect(failAll3).toHaveLength(3);
  });

  it('does not retry HTTP 400/401/403/404/410 and still deletes 410 unregistered tokens', async () => {
    for (const status of [400, 401, 403, 404, 410]) {
      const { db, deletedTokens } = makeDb([`tok-${status}`]);
      const { calls } = makeRelayRecorder(async () => new Response('nope', { status }));

      await dispatchPush({
        userId: 'u-1',
        title: 'T',
        body: 'B',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        data: { serverId: 'srv-1' },
      }, db, makeRelayEnv());

      expect(calls).toHaveLength(1);
      expect(deletedTokens).toEqual(status === 410 ? [`tok-${status}`] : []);
    }
  });

  it('caps relayLiveActivityPush retries at 2 attempts and fails immediately on 400/410', async () => {
    const laPayload = { aps: { timestamp: 1, event: 'update' as const, 'content-state': {} as never } };

    const { calls: transientCalls } = makeRelayRecorder(async () => new Response('bad gw', { status: 502 }));
    await expect(
      relayLiveActivityPush('https://relay.example.test', 'la-tok', 'com.imcodes.app', laPayload, 'sec'),
    ).rejects.toThrow('Relay 502');
    expect(transientCalls).toHaveLength(2);
    expect(transientCalls[0]!.body.kind).toBe(PUSH_RELAY_KIND_LIVE_ACTIVITY);
    expect(transientCalls[0]!.headers.Authorization).toBe('Bearer sec');
    expect(transientCalls[0]!.redirect).toBe('error');

    const { calls: badReqCalls } = makeRelayRecorder(async () => new Response('bad', { status: 400 }));
    await expect(
      relayLiveActivityPush('https://relay.example.test', 'la-tok', 'com.imcodes.app', laPayload, 'sec'),
    ).rejects.toThrow('Relay 400');
    expect(badReqCalls).toHaveLength(1);
  });

  it('dispatches ask.question iOS token push immediately while LA hangs, and waits for LA to settle before resolving dispatchPush', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ask'], true);
    const laStarted = createDeferred();
    const laGate = createDeferred<{ dispatched: number; alertDelivered: boolean }>();
    let laSettled = false;
    dispatchLiveActivityMock.mockImplementation(() => {
      laStarted.resolve();
      return laGate.promise.then((res) => {
        laSettled = true;
        return res;
      });
    });

    const tokenStarted = createDeferred();
    const tokenGate = createDeferred<Response>();
    let tokenSettled = false;
    const { calls } = makeRelayRecorder(async () => {
      tokenStarted.resolve();
      const res = await tokenGate.promise;
      tokenSettled = true;
      return res;
    });

    let dispatchResolved = false;
    const dispatchPromise = dispatchPush({
      userId: 'u-1',
      title: 'Need approval',
      body: 'Deploy now?',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: PUSH_DATA_TYPE_ASK_QUESTION,
        toolUseId: 'tool-ask',
      },
    }, db, makeRelayEnv()).then(() => { dispatchResolved = true; });

    await Promise.all([laStarted.promise, tokenStarted.promise]);
    expect(calls).toHaveLength(1);
    expect(getBadgeIncrements()).toBe(1);

    // Finish regular token push FIRST and drain microtasks: if `finally` were
    // omitted, `dispatchPush` would have already resolved here while LA hangs.
    tokenGate.resolve(new Response('', { status: 200 }));
    await flushMicrotasks();
    expect(tokenSettled).toBe(true);
    expect(laSettled).toBe(false);
    expect(dispatchResolved).toBe(false);

    laGate.resolve({ dispatched: 1, alertDelivered: true });
    await dispatchPromise;
    expect(laSettled).toBe(true);
    expect(dispatchResolved).toBe(true);
  });

  it('dispatches opted-in ordinary iOS push in parallel with silent Live Activity (attachAlert=false, suppressPushToStart=true) and never suppresses it', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ordinary'], true);
    const laStarted = createDeferred();
    const laGate = createDeferred<{ dispatched: number; alertDelivered: boolean }>();
    let capturedLaInput: Record<string, unknown> | undefined;
    dispatchLiveActivityMock.mockImplementation((_db: unknown, _env: unknown, input: Record<string, unknown>) => {
      capturedLaInput = input;
      laStarted.resolve();
      return laGate.promise;
    });
    const { calls } = makeRelayRecorder(async () => new Response('', { status: 200 }));

    const dispatchPromise = dispatchPush({
      userId: 'u-1',
      title: 'Task done',
      body: 'Finished',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain' },
    }, db, makeRelayEnv());

    await laStarted.promise;
    await flushMicrotasks();
    // Regular iOS push is sent immediately without blocking behind LA and LA is always silent/no-start.
    expect(capturedLaInput).toMatchObject({ attachAlert: false, suppressPushToStart: true });
    expect(calls).toHaveLength(1);
    expect(getBadgeIncrements()).toBe(1);

    // Even if a mock LA claims alertDelivered=true, regular iOS push is never suppressed.
    laGate.resolve({ dispatched: 1, alertDelivered: true });
    await dispatchPromise;
    expect(calls).toHaveLength(1);
    expect(getBadgeIncrements()).toBe(1);
  });

  it('defaults to quiet push types when users.push_notification_types is null and token has legacy migration-104 defaults', async () => {
    const tokens = ['tok-quiet-1'];
    const db: Database = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users usr')) {
          return tokens.map((token) => ({
            user_status: USER_STATUS.ACTIVE,
            push_enabled_server_ids: ['srv-1'],
            push_notification_types: null,
            has_live_activity_tokens: false,
            token,
            platform: PUSH_PLATFORM_IOS,
            notification_types: [...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES],
          }));
        }
        if (sql.includes('UPDATE users SET badge_count')) return [{ badge_count: 1 }];
        return [];
      }),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async () => ({ changes: 1 })),
      exec: vi.fn(async () => {}),
      transaction: vi.fn(async <T>(fn: (tx: Database) => Promise<T>) => fn(db)),
    };
    const { calls } = makeRelayRecorder(async () => new Response('', { status: 200 }));

    expect(DEFAULT_PUSH_NOTIFICATION_TYPES).toEqual([PUSH_NOTIFICATION_TYPE_WAITING_INPUT, PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP]);

    // task_complete is silenced under legacy migration-104 default when userTypes is null
    await dispatchPush({
      userId: 'u-quiet',
      serverId: 'srv-1',
      title: 'Done',
      body: 'Quiet',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain' },
    }, db, makeRelayEnv());
    expect(calls).toHaveLength(0);

    // waiting_input (ask.question) still dispatches normally
    await dispatchPush({
      userId: 'u-quiet',
      serverId: 'srv-1',
      title: 'Question',
      body: 'Approve?',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: { serverId: 'srv-1', session: 'deck_proj_brain', type: PUSH_DATA_TYPE_ASK_QUESTION, toolUseId: 't1' },
    }, db, makeRelayEnv());
    expect(calls).toHaveLength(1);
  });

  it('relays eligible ordinary iOS pushes when only Android (JPush/FCM) creds exist without APNs, with or without LA, while keeping LA silent and default-off types quiet', async () => {
    const prevReal = useRealDispatchLiveActivity.value;
    useRealDispatchLiveActivity.value = true;
    try {
      const fcmCred = JSON.stringify({
        project_id: 'imcodes-test',
        client_email: 'bot@imcodes-test.iam.gserviceaccount.com',
        private_key: 'not-used-in-unit-test',
      });
      const androidConfigs: Array<{ label: string; extraEnv: Partial<Env> }> = [
        { label: 'jpush-only', extraEnv: { JPUSH_APP_KEY: 'j-key', JPUSH_MASTER_SECRET: 'j-secret' } },
        { label: 'fcm-only', extraEnv: { FCM_SERVICE_ACCOUNT_JSON: fcmCred, FCM_PROJECT_ID: 'imcodes-test' } },
      ];
      const eventCases: Array<{
        label: string;
        userTypes: readonly string[] | null;
        tokenTypes: readonly string[];
        payloadType: (typeof LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES)[number] | typeof PUSH_NOTIFICATION_TYPE_DEVICE_BIND;
        data?: Record<string, string>;
        expectIosPush: number;
      }> = [
        {
          label: 'ask.question',
          userTypes: null,
          tokenTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          payloadType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
          data: { serverId: 'srv-1', session: 'deck_proj_brain', type: PUSH_DATA_TYPE_ASK_QUESTION, toolUseId: 'tool-mix' },
          expectIosPush: 1,
        },
        {
          label: 'remote_desktop',
          userTypes: null,
          tokenTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          payloadType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
          data: { serverId: 'srv-1' },
          expectIosPush: 1,
        },
        {
          label: 'device_bind',
          userTypes: null,
          tokenTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          payloadType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
          data: { serverId: 'srv-1' },
          expectIosPush: 1,
        },
        {
          label: 'task_complete-default-off',
          userTypes: null,
          tokenTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          payloadType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          data: { serverId: 'srv-1', session: 'deck_proj_brain' },
          expectIosPush: 0,
        },
        {
          label: 'task_complete-opted-in',
          userTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          tokenTypes: LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
          payloadType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          data: { serverId: 'srv-1', session: 'deck_proj_brain' },
          expectIosPush: 1,
        },
      ];

      for (const cfg of androidConfigs) {
        for (const hasLa of [false, true]) {
          for (const useDefaultRelay of [false, true]) {
            for (const ev of eventCases) {
              const recorded: Array<{ url: string; auth: string | null; body: Record<string, any> }> = [];
              vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                const headers = new Headers(init?.headers);
                const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
                recorded.push({ url, auth: headers.get('authorization'), body });
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }));

              const db: Database = {
                query: vi.fn(async (sql: string) => {
                  if (sql.includes('FROM users usr')) {
                    return [{
                      user_status: USER_STATUS.ACTIVE,
                      push_enabled_server_ids: ['srv-1'],
                      push_notification_types: ev.userTypes,
                      has_live_activity_tokens: hasLa,
                      token: 'ios-tok-mixed',
                      platform: PUSH_PLATFORM_IOS,
                      notification_types: ev.tokenTypes,
                    }];
                  }
                  if (sql.includes('FROM live_activity_tokens la')) {
                    if (!hasLa) return [];
                    return [{
                      user_status: USER_STATUS.ACTIVE,
                      push_enabled_server_ids: ['srv-1'],
                      push_notification_types: ev.userTypes,
                      push_token_notification_type_lists: [ev.tokenTypes],
                      token: VALID_LA_TOKEN_64,
                      token_kind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
                      bundle_id: 'com.im.codes',
                      locale: 'en',
                    }];
                  }
                  if (sql.includes('UPDATE users SET badge_count')) return [{ badge_count: 1 }];
                  return [];
                }),
                queryOne: vi.fn(async () => null),
                execute: vi.fn(async () => ({ changes: 1 })),
                exec: vi.fn(async () => {}),
                transaction: vi.fn(async <T>(fn: (tx: Database) => Promise<T>) => fn(db)),
              };

              const env: Env = {
                DB: db,
                ...cfg.extraEnv,
                ...(useDefaultRelay
                  ? { PUSH_RELAY_CLIENT_SECRET: 'must-not-leak-to-default' }
                  : { PUSH_RELAY_URL: 'https://relay.example.test', PUSH_RELAY_CLIENT_SECRET: 'custom-secret' }),
              } as Env;

              await dispatchPush({
                userId: `u-mix-${cfg.label}-${hasLa ? 'la' : 'nola'}-${useDefaultRelay ? 'def' : 'cfg'}-${ev.label}`,
                serverId: 'srv-1',
                title: 'Mixed Test',
                body: ev.label,
                type: ev.payloadType,
                data: ev.data,
              }, db, env);

              const expectedUrl = useDefaultRelay
                ? 'https://app.im.codes/api/push/relay'
                : 'https://relay.example.test/api/push/relay';
              const expectedAuth = useDefaultRelay ? null : 'Bearer custom-secret';

              const iosRelayCalls = recorded.filter((c) => c.body.platform === PUSH_PLATFORM_IOS);
              const laRelayCalls = recorded.filter((c) => c.body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY);
              const ctx = `${cfg.label}/la=${hasLa}/defaultRelay=${useDefaultRelay}/${ev.label}`;

              expect(iosRelayCalls, ctx).toHaveLength(ev.expectIosPush);
              for (const call of iosRelayCalls) {
                expect(call.url, ctx).toBe(expectedUrl);
                expect(call.auth, ctx).toBe(expectedAuth);
              }

              if (hasLa) {
                expect(laRelayCalls, ctx).toHaveLength(1);
                expect(laRelayCalls[0]!.url, ctx).toBe(expectedUrl);
                expect(laRelayCalls[0]!.auth, ctx).toBe(expectedAuth);
                expect(laRelayCalls[0]!.body.liveActivityPayload?.aps?.alert, ctx).toBeUndefined();
                expect(laRelayCalls[0]!.body.liveActivityPayload?.aps?.event, ctx).not.toBe('start');
              } else {
                expect(laRelayCalls, ctx).toHaveLength(0);
              }
            }
          }
        }
      }
    } finally {
      useRealDispatchLiveActivity.value = prevReal;
    }
  });

  it('saturates bounded concurrency=6 with all first 6 tokens held open, blocks token 7 until a slot frees, and deletes only 410 tokens', async () => {
    const tokens = Array.from({ length: 10 }, (_, i) => `tok-${i}`);
    const { db, deletedTokens, getBadgeIncrements } = makeDb(tokens);
    const gates = new Map<string, Deferred<Response>>();
    const started = new Map<string, Deferred<void>>();
    for (const tok of tokens) {
      gates.set(tok, createDeferred<Response>());
      started.set(tok, createDeferred<void>());
    }
    const startedOrder: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    makeRelayRecorder(async (call) => {
      const tok = String(call.body.token);
      startedOrder.push(tok);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started.get(tok)!.resolve();
      try {
        return await gates.get(tok)!.promise;
      } finally {
        inFlight -= 1;
      }
    });

    const dispatchPromise = dispatchPush({
      userId: 'u-1',
      title: 'Broadcast',
      body: 'Check concurrency cap',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv());

    await Promise.all(tokens.slice(0, 6).map((tok) => started.get(tok)!.promise));
    await flushMicrotasks();
    expect(inFlight).toBe(6);
    expect(maxInFlight).toBe(6);
    expect(startedOrder).toHaveLength(6);

    // Free a single slot (`tok-0`); `tok-6` must start immediately while `tok-1..5` remain held.
    gates.get('tok-0')!.resolve(new Response('', { status: 200 }));
    await started.get('tok-6')!.promise;
    expect(maxInFlight).toBe(6);
    expect(startedOrder).toContain('tok-6');
    expect(startedOrder).toHaveLength(7);

    // Resolve `tok-1` as 410 and release the remaining tokens.
    gates.get('tok-1')!.resolve(new Response('gone', { status: 410 }));
    for (const tok of tokens.slice(2)) {
      gates.get(tok)!.resolve(new Response('', { status: 200 }));
    }
    await dispatchPromise;
    expect(startedOrder).toHaveLength(10);
    expect(maxInFlight).toBe(6);
    expect(getBadgeIncrements()).toBe(1);
    expect(deletedTokens).toEqual(['tok-1']);
  });
});

describe('unified Live Activity relay deadline & cancellation (fake timers, real LA service)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useRealDispatchLiveActivity.value = true;
    resetLiveActivityPushForTesting();
    setPushRelayConfigForTesting(null);
  });

  afterEach(() => {
    useRealDispatchLiveActivity.value = false;
    setPushRelayConfigForTesting(null);
    resetLiveActivityPushForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for late second LA relay attempt at 17.5s inside default 22s relay budget while sending opted-in ordinary iOS push in parallel', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ios-ord'], true);
    const laCalls: Array<{ at: number; signal?: AbortSignal | null }> = [];
    const regularCalls: Array<{ at: number }> = [];
    const startAt = Date.now();

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
        const attempt = laCalls.length + 1;
        laCalls.push({ at: Date.now() - startAt, signal: init?.signal });
        if (attempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
            }, { once: true });
          });
        }
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response('', { status: 200 })), 7_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init?.signal?.reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      regularCalls.push({ at: Date.now() - startAt });
      return new Response('', { status: 200 });
    }));

    let settled = false;
    const dispatchPromise = dispatchPush({
      userId: 'u-la-late-ok',
      serverId: 'srv-1',
      title: 'Task done',
      body: 'Finished',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
    }, db, makeRelayEnv()).then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(10_000); // attempt 1 times out at 10s
    expect(laCalls).toHaveLength(1);
    expect(regularCalls).toHaveLength(1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(500); // attempt 2 starts at 10.5s
    expect(laCalls).toHaveLength(2);
    expect(laCalls[1]!.at).toBe(10_500);
    expect(regularCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4_500); // t=15s: MUST NOT prematurely time out!
    expect(settled).toBe(false);
    expect(regularCalls).toHaveLength(1);
    expect(laCalls[1]!.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2_500); // t=17.5s: attempt 2 succeeds
    await dispatchPromise;
    expect(settled).toBe(true);
    expect(laCalls).toHaveLength(2);
    expect(regularCalls).toHaveLength(1);
    expect(getBadgeIncrements()).toBe(1);
  });

  it('aborts in-flight second LA relay attempt immediately when outer deadline expires (zero late success, zero 3rd attempt)', async () => {
    setLiveActivityTransportTimeoutMsForTesting(15_000);
    const { db, getBadgeIncrements } = makeDb(['tok-ios-fb'], true);
    const laSignals: AbortSignal[] = [];
    let regularCount = 0;
    let lateAttempt2Resolved = false;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
        const signal = init!.signal!;
        laSignals.push(signal);
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            lateAttempt2Resolved = true;
            resolve(new Response('', { status: 200 }));
          }, 12_000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
          }, { once: true });
        });
      }
      regularCount += 1;
      return new Response('', { status: 200 });
    }));

    const dispatchPromise = dispatchPush({
      userId: 'u-la-abort',
      serverId: 'srv-1',
      title: 'Task done',
      body: 'Fallback after abort',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
    }, db, makeRelayEnv());

    await vi.advanceTimersByTimeAsync(10_500);
    expect(laSignals).toHaveLength(2);
    expect(laSignals[0]!.aborted).toBe(true);
    expect(laSignals[1]!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4_500); // t=15s: outer deadline aborts attempt 2
    await dispatchPromise;
    expect(laSignals).toHaveLength(2);
    expect(laSignals[1]!.aborted).toBe(true);
    expect(lateAttempt2Resolved).toBe(false);
    expect(regularCount).toBe(1);
    expect(getBadgeIncrements()).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000); // no lingering timer/retry afterwards
    expect(laSignals).toHaveLength(2);
    expect(lateAttempt2Resolved).toBe(false);
  });

  it('cancels LA retry backoff immediately on outer deadline so attempt 2 never starts', async () => {
    setLiveActivityTransportTimeoutMsForTesting(10_200);
    const { db } = makeDb(['tok-ios-backoff'], true);
    let laAttempts = 0;
    let regularCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
        laAttempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init?.signal?.reason ?? Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
          }, { once: true });
        });
      }
      regularCount += 1;
      return new Response('', { status: 200 });
    }));

    const dispatchPromise = dispatchPush({
      userId: 'u-la-backoff-abort',
      serverId: 'srv-1',
      title: 'Task done',
      body: 'Fallback',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
    }, db, makeRelayEnv());

    await vi.advanceTimersByTimeAsync(10_200);
    await dispatchPromise;
    expect(laAttempts).toBe(1);
    expect(regularCount).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(laAttempts).toBe(1);
  });

  it('delivers parallel ask.question immediately while real LA relay retries to 17.5s, and awaits LA completion before resolving', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ask-real-la'], true);
    let laAttempts = 0;
    let regularDone = false;
    let laDone = false;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
        laAttempts += 1;
        const attempt = laAttempts;
        if (attempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
            }, { once: true });
          });
        }
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            laDone = true;
            resolve(new Response('', { status: 200 }));
          }, 7_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init?.signal?.reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      regularDone = true;
      return new Response('', { status: 200 });
    }));

    let dispatchResolved = false;
    const dispatchPromise = dispatchPush({
      userId: 'u-ask-real-la',
      serverId: 'srv-1',
      title: 'Confirm deploy',
      body: 'Proceed?',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: PUSH_DATA_TYPE_ASK_QUESTION,
        toolUseId: 'tool-ask-real',
      },
    }, db, makeRelayEnv()).then(() => { dispatchResolved = true; });

    await flushMicrotasks();
    expect(regularDone).toBe(true);
    expect(laDone).toBe(false);
    expect(dispatchResolved).toBe(false);
    expect(getBadgeIncrements()).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(laDone).toBe(false);
    expect(dispatchResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(2_500);
    await dispatchPromise;
    expect(laAttempts).toBe(2);
    expect(laDone).toBe(true);
    expect(dispatchResolved).toBe(true);
  });

  function makeStalledBodyResponse(status: number, signal?: AbortSignal | null, onAborted?: () => void): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('partial'));
        signal?.addEventListener('abort', () => {
          onAborted?.();
          controller.error(signal.reason ?? new Error('aborted'));
        }, { once: true });
      },
    });
    return new Response(stream, { status });
  }

  it('aborts stalled 503 error body at 10s, backs off 500ms, retries at 10.5s, and cancels unused 200 body', async () => {
    const { db, deletedTokens } = makeDb(['tok-stalled-503']);
    const startAt = Date.now();
    const attemptTimes: number[] = [];
    let bodyAborted = false;
    let successBodyCancelled = false;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      attemptTimes.push(Date.now() - startAt);
      if (attemptTimes.length === 1) {
        return makeStalledBodyResponse(503, init?.signal, () => { bodyAborted = true; });
      }
      const okStream = new ReadableStream<Uint8Array>({
        cancel() { successBodyCancelled = true; },
      });
      return new Response(okStream, { status: 200 });
    }));

    let done = false;
    const dispatchPromise = dispatchPush({
      userId: 'u-stalled-503',
      serverId: 'srv-1',
      title: 'Need approval',
      body: 'Deploy?',
      type: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      data: {
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        type: PUSH_DATA_TYPE_ASK_QUESTION,
        toolUseId: 'tool-stalled-503',
      },
    }, db, makeRelayEnv()).then(() => { done = true; });

    await flushMicrotasks();
    expect(attemptTimes).toEqual([0]);
    expect(bodyAborted).toBe(false);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(bodyAborted).toBe(true);
    expect(attemptTimes).toEqual([0]);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    await dispatchPromise;
    expect(attemptTimes).toEqual([0, 10_500]);
    expect(successBodyCancelled).toBe(true);
    expect(deletedTokens).toEqual([]);
    expect(done).toBe(true);
  });

  it('aborts stalled 410 error body at 10s, preserves HTTP 410 without retrying, and deletes token once', async () => {
    const { db, deletedTokens } = makeDb(['tok-stalled-410']);
    let attempts = 0;
    let bodyAborted = false;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      attempts += 1;
      return makeStalledBodyResponse(410, init?.signal, () => { bodyAborted = true; });
    }));

    let done = false;
    const dispatchPromise = dispatchPush({
      userId: 'u-stalled-410',
      serverId: 'srv-1',
      title: 'T',
      body: 'B',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv()).then(() => { done = true; });

    await vi.advanceTimersByTimeAsync(10_000);
    await dispatchPromise;
    expect(done).toBe(true);
    expect(bodyAborted).toBe(true);
    expect(attempts).toBe(1);
    expect(deletedTokens).toEqual(['tok-stalled-410']);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(attempts).toBe(1);
    expect(deletedTokens).toEqual(['tok-stalled-410']);
  });

  it('aborts stalled 503 LA error body on outer deadline without retrying and falls back to regular iOS push once', async () => {
    setLiveActivityTransportTimeoutMsForTesting(6_000);
    const { db, getBadgeIncrements } = makeDb(['tok-la-stalled-body'], true);
    let laAttempts = 0;
    let laBodyAborted = false;
    let regularCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (body.kind === PUSH_RELAY_KIND_LIVE_ACTIVITY) {
        laAttempts += 1;
        return makeStalledBodyResponse(503, init?.signal, () => { laBodyAborted = true; });
      }
      regularCount += 1;
      return new Response('', { status: 200 });
    }));

    const dispatchPromise = dispatchPush({
      userId: 'u-la-stalled-body',
      serverId: 'srv-1',
      title: 'Task done',
      body: 'Fallback',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain', type: 'session.idle' },
    }, db, makeRelayEnv());

    await vi.advanceTimersByTimeAsync(6_000);
    await dispatchPromise;
    expect(laBodyAborted).toBe(true);
    expect(laAttempts).toBe(1);
    expect(regularCount).toBe(1);
    expect(getBadgeIncrements()).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(laAttempts).toBe(1);
  });
});
