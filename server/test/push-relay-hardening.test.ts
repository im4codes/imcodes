import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_PLATFORM_IOS,
  PUSH_RELAY_KIND_LIVE_ACTIVITY,
} from '../../shared/push-notifications.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';

const { dispatchLiveActivityMock } = vi.hoisted(() => ({
  dispatchLiveActivityMock: vi.fn(),
}));

vi.mock('../src/services/live-activity-push.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/live-activity-push.js')>('../src/services/live-activity-push.js');
  return {
    ...actual,
    dispatchLiveActivityForPushEvent: (...args: unknown[]) => dispatchLiveActivityMock(...args),
  };
});

import {
  dispatchPush,
  relayLiveActivityPush,
  setPushRelayConfigForTesting,
} from '../src/routes/push.js';
import { USER_STATUS } from '../../shared/user-status.js';

interface RelayCallRecord {
  url: string;
  headers: Record<string, string>;
  redirect?: RequestRedirect;
  body: Record<string, unknown>;
  signal?: AbortSignal | null;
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
            push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
            has_live_activity_tokens: hasLiveActivityTokens,
            token: null,
            platform: null,
            notification_types: null,
          }];
        }
        return tokens.map((token) => ({
          user_status: USER_STATUS.ACTIVE,
          push_enabled_server_ids: ['srv-1'],
          push_notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
          has_live_activity_tokens: hasLiveActivityTokens,
          token,
          platform: PUSH_PLATFORM_IOS,
          notification_types: DEFAULT_PUSH_NOTIFICATION_TYPES,
        }));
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
    setPushRelayConfigForTesting({ attemptTimeoutMs: 1_000, backoffMs: [0, 0] });
    dispatchLiveActivityMock.mockReset();
    dispatchLiveActivityMock.mockResolvedValue({ dispatched: 0, alertDelivered: false });
  });

  afterEach(() => {
    setPushRelayConfigForTesting(null);
    vi.unstubAllGlobals();
  });

  it('retries relayPush on transient timeout/connect/fetch/429/502/503/504 errors and succeeds with preserved auth/redirect/fresh AbortSignal', async () => {
    const transientCases: Array<() => Promise<Response>> = [
      async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
      async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
      async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); },
      async () => new Response('rate limit', { status: 429 }),
      async () => new Response('bad gateway', { status: 502 }),
      async () => new Response('unavailable', { status: 503 }),
      async () => new Response('gateway timeout', { status: 504 }),
    ];

    for (const failOnce of transientCases) {
      const { db, deletedTokens } = makeDb(['tok-ios-1']);
      const { calls } = makeRelayRecorder(async (_call, attempt) => {
        if (attempt === 1) return failOnce();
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

      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toBe('https://relay.example.test/api/push/relay');
      expect(calls[0]!.headers.Authorization).toBe('Bearer relay-secret-123');
      expect(calls[1]!.headers.Authorization).toBe('Bearer relay-secret-123');
      expect(calls[0]!.redirect).toBe('error');
      expect(calls[1]!.redirect).toBe('error');
      expect(calls[0]!.body).toEqual(calls[1]!.body);
      expect(calls[0]!.signal).toBeTruthy();
      expect(calls[1]!.signal).toBeTruthy();
      expect(calls[0]!.signal).not.toBe(calls[1]!.signal);
      expect(deletedTokens).toEqual([]);
    }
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
      if (status === 410) {
        expect(deletedTokens).toEqual([`tok-${status}`]);
      } else {
        expect(deletedTokens).toEqual([]);
      }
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

  it('dispatches ask.question iOS token push immediately while Live Activity hangs, and still awaits LA before resolving', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ask'], true);
    let releaseLa!: () => void;
    let laSettled = false;
    dispatchLiveActivityMock.mockImplementation(() => new Promise<{ dispatched: number; alertDelivered: boolean }>((resolve) => {
      releaseLa = () => {
        laSettled = true;
        resolve({ dispatched: 1, alertDelivered: true });
      };
    }));

    let tokenSent!: () => void;
    const tokenSentPromise = new Promise<void>((resolve) => { tokenSent = resolve; });
    const { calls } = makeRelayRecorder(async () => {
      tokenSent();
      return new Response('', { status: 200 });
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

    // Token push MUST fire even though Live Activity is still hanging!
    await tokenSentPromise;
    expect(calls).toHaveLength(1);
    expect(getBadgeIncrements()).toBe(1);
    expect(laSettled).toBe(false);
    expect(dispatchResolved).toBe(false);

    releaseLa();
    await dispatchPromise;
    expect(laSettled).toBe(true);
    expect(dispatchResolved).toBe(true);
  });

  it('still awaits Live Activity first and suppresses duplicate iOS banner for ordinary alerts when alertDelivered=true', async () => {
    const { db, getBadgeIncrements } = makeDb(['tok-ordinary'], true);
    let releaseLa!: () => void;
    dispatchLiveActivityMock.mockImplementation(() => new Promise<{ dispatched: number; alertDelivered: boolean }>((resolve) => {
      releaseLa = () => resolve({ dispatched: 1, alertDelivered: true });
    }));
    const { calls } = makeRelayRecorder(async () => new Response('', { status: 200 }));

    const dispatchPromise = dispatchPush({
      userId: 'u-1',
      title: 'Task done',
      body: 'Finished',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1', session: 'deck_proj_brain' },
    }, db, makeRelayEnv());

    await vi.waitFor(() => expect(dispatchLiveActivityMock).toHaveBeenCalledTimes(1));
    expect(calls).toHaveLength(0);
    releaseLa();
    await dispatchPromise;
    expect(calls).toHaveLength(0);
    expect(getBadgeIncrements()).toBe(0);
  });

  it('fans out multiple tokens concurrently with cap=6 so a slow first token never delays the second, and deletes only 410 tokens', async () => {
    const tokens = Array.from({ length: 10 }, (_, i) => `tok-${i}`);
    const { db, deletedTokens, getBadgeIncrements } = makeDb(tokens);
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    let inFlight = 0;
    let maxInFlight = 0;
    let tok1Done = false;
    makeRelayRecorder(async (call) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        const tok = String(call.body.token);
        if (tok === 'tok-0') {
          firstStarted();
          await firstGate;
          return new Response('', { status: 200 });
        }
        if (tok === 'tok-1') {
          tok1Done = true;
          return new Response('gone', { status: 410 });
        }
        return new Response('', { status: 200 });
      } finally {
        inFlight -= 1;
      }
    });

    const dispatchPromise = dispatchPush({
      userId: 'u-1',
      title: 'Broadcast',
      body: 'Check concurrency',
      type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      data: { serverId: 'srv-1' },
    }, db, makeRelayEnv());

    await firstStartedPromise;
    await vi.waitFor(() => expect(tok1Done).toBe(true));
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);

    releaseFirst();
    await dispatchPromise;
    expect(getBadgeIncrements()).toBe(1);
    expect(deletedTokens).toEqual(['tok-1']);
  });
});
