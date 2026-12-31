import { Hono } from 'hono';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_API_PREFIX,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
} from '../../shared/mobile-assistant.js';
import {
  PUSH_PLATFORM_ANDROID_FCM,
  PUSH_PLATFORM_ANDROID_JPUSH,
  PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
} from '../../shared/push-notifications.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { mobileAssistantRoutes } from '../src/routes/mobile-assistant.js';
import {
  dispatchMobileAssistantWakePush,
  pushRoutes,
  resetFcmAuthCacheForTesting,
  sendFcmMobileAssistantWakePush,
  sendJpushMobileAssistantWakePush,
} from '../src/routes/push.js';
import { signJwt } from '../src/security/crypto.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { pushStreamHub } from '../src/services/push-stream-hub.js';

const JWT_SECRET = 'test-android-wake-secret-1234567890';
const RELAY_SECRET = 'test-relay-secret-abcdef123456';

const { privateKey: TEST_RSA_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const FAKE_FCM_SERVICE_ACCOUNT = JSON.stringify({
  project_id: 'imcodes-test-proj',
  client_email: 'fcm@imcodes-test-proj.iam.gserviceaccount.com',
  private_key: TEST_RSA_PRIVATE_KEY,
  token_uri: 'https://oauth2.googleapis.com/token',
});

function makeUserAuth(userId: string) {
  return {
    Authorization: `Bearer ${signJwt({ sub: userId, role: 'member', type: 'web' }, JWT_SECRET, 3600)}`,
    'Content-Type': 'application/json',
  };
}

function makeFakeDb(tokens: Array<{ token: string; platform: string }> = []): Database {
  return {
    async query(sql: string) {
      if (sql.includes('FROM push_tokens')) return tokens;
      return [];
    },
    async queryOne() {
      return null;
    },
    async execute() {},
  } as unknown as Database;
}

describe('Android mobile-assistant wake dispatch & push relay', () => {
  afterEach(() => {
    resetFcmAuthCacheForTesting();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends high-priority data-only FCM wake push with NO notification block', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-fcm-1', expires_in: 3600 }), { status: 200 });
      }
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ name: 'projects/imcodes-test-proj/messages/1' }), { status: 200 });
    }));

    await sendFcmMobileAssistantWakePush(
      'fcm_device_token_abc',
      {
        commandId: 'macmd_fcm_1',
        deviceId: 'android-dev-1',
        command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        expiresAt: Date.now() + 20_000,
        userId: 'u-1',
        serverOrigin: 'https://app.im.codes',
      },
      FAKE_FCM_SERVICE_ACCOUNT,
    );

    expect(calls).toHaveLength(1);
    const msg = calls[0]!.body.message as Record<string, unknown>;
    expect(msg.token).toBe('fcm_device_token_abc');
    expect(msg.notification).toBeUndefined();
    expect((msg.android as Record<string, unknown>).priority).toBe('HIGH');
    expect(msg.data).toMatchObject({
      type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
      commandId: 'macmd_fcm_1',
      deviceId: 'android-dev-1',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      userId: 'u-1',
      serverOrigin: 'https://app.im.codes',
    });
  });

  it('sends silent JPush custom message with NO notification banner', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ sendno: '1', msg_id: '2' }), { status: 200 });
    }));

    await sendJpushMobileAssistantWakePush(
      'jpush_reg_id_123',
      {
        commandId: 'macmd_jp_1',
        deviceId: 'android-cn-1',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        expiresAt: Date.now() + 20_000,
        userId: 'u-cn',
      },
      'appkey',
      'mastersecret',
    );

    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.notification).toBeUndefined();
    expect(capturedBody!.message).toMatchObject({
      msg_content: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
      extras: {
        type: MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
        commandId: 'macmd_jp_1',
        deviceId: 'android-cn-1',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        userId: 'u-cn',
      },
    });
  });

  it('dispatches SSE silent wake + FCM data-only + JPush custom message for Android devices', async () => {
    const sseFrames: string[] = [];
    const unsubscribe = pushStreamHub.subscribe('u-android', {
      send: (frame) => {
        sseFrames.push(frame);
        return true;
      },
      close: () => {},
    });
    const fetchCalls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, body: String(init?.body ?? '') });
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-fcm-2', expires_in: 3600 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));

    try {
      const db = makeFakeDb([
        { token: 'fcm_tok_1', platform: PUSH_PLATFORM_ANDROID_FCM },
        { token: 'jpush_tok_1', platform: PUSH_PLATFORM_ANDROID_JPUSH },
      ]);
      const spy = vi.spyOn(globalTaskHub, 'notifyPushStream');

      await dispatchMobileAssistantWakePush(
        {
          userId: 'u-android',
          deviceId: 'dev-a',
          platform: 'android',
          commandId: 'macmd_all_3',
          command: MOBILE_ASSISTANT_COMMAND.CALENDAR_LIST_EVENTS,
          expiresAt: Date.now() + 15_000,
        },
        {
          DB: db,
          SERVER_URL: 'https://app.im.codes',
          FCM_SERVICE_ACCOUNT_JSON: FAKE_FCM_SERVICE_ACCOUNT,
          JPUSH_APP_KEY: 'jp_key',
          JPUSH_MASTER_SECRET: 'jp_secret',
        } as unknown as Env,
      );

      expect(spy).toHaveBeenCalledTimes(1);
      expect(sseFrames.length).toBe(1);
      expect(sseFrames[0]).toContain(MOBILE_ASSISTANT_WAKE_PUSH_TYPE);
      expect(sseFrames[0]).toContain('macmd_all_3');

      expect(fetchCalls.some((c) => c.url.includes('fcm.googleapis.com'))).toBe(true);
      expect(fetchCalls.some((c) => c.url.includes('api.jpush.cn'))).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('supports Android FCM & JPush on /api/push/relay while preserving iOS default when platform omitted', async () => {
    const relayCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      relayCalls.push(url);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-relay', expires_in: 3600 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = {
        DB: makeFakeDb(),
        JWT_SIGNING_KEY: JWT_SECRET,
        PUSH_RELAY_CLIENT_SECRET: RELAY_SECRET,
        FCM_SERVICE_ACCOUNT_JSON: FAKE_FCM_SERVICE_ACCOUNT,
        JPUSH_APP_KEY: 'jp_k',
        JPUSH_MASTER_SECRET: 'jp_s',
      } as unknown as Env;
      await next();
    });
    app.route('/api/push', pushRoutes);

    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${RELAY_SECRET}` };

    // Android FCM relay
    const fcmRes = await app.request('/api/push/relay', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
        platform: PUSH_PLATFORM_ANDROID_FCM,
        token: 'fcm_relay_tok',
        commandId: 'macmd_rf_1',
        deviceId: 'android-1',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        expiresAt: Date.now() + 15_000,
        userId: 'u-1',
      }),
    });
    expect(fcmRes.status).toBe(200);
    expect(relayCalls.some((u) => u.includes('fcm.googleapis.com'))).toBe(true);

    // Android JPush relay
    const jpRes = await app.request('/api/push/relay', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
        platform: PUSH_PLATFORM_ANDROID_JPUSH,
        token: 'jpush_relay_tok',
        commandId: 'macmd_rj_1',
        deviceId: 'android-cn',
        command: MOBILE_ASSISTANT_COMMAND.REMINDERS_LIST,
        expiresAt: Date.now() + 15_000,
        userId: 'u-2',
      }),
    });
    expect(jpRes.status).toBe(200);
    expect(relayCalls.some((u) => u.includes('api.jpush.cn'))).toBe(true);

    // Omitted platform defaults to iOS APNs validation (rejects non-hex token)
    const iosDefaultRes = await app.request('/api/push/relay', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: PUSH_RELAY_KIND_MOBILE_ASSISTANT_WAKE,
        token: 'not-a-hex-apns-token',
        commandId: 'macmd_ri_1',
        deviceId: 'ios-1',
        command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        expiresAt: Date.now() + 15_000,
      }),
    });
    expect(iosDefaultRes.status).toBe(400);
    expect((await iosDefaultRes.json()) as { error: string }).toMatchObject({ error: 'invalid_apns_device_token' });
  });

  it('accepts Android FCM tokens on /api/mobile-assistant/devices/register while keeping APNs check for iOS', async () => {
    let savedRow: Record<string, unknown> | null = null;
    const db = {
      async query() { return []; },
      async queryOne(sql: string) {
        if (sql.includes('FROM users')) {
          return { id: 'u-1', status: 'active', role: 'member' };
        }
        return savedRow;
      },
      async execute(_sql: string, params: unknown[]) {
        savedRow = {
          user_id: params[0],
          device_id: params[1],
          platform: params[2],
          device_name: params[3],
          os_version: params[4],
          capabilities_json: params[5],
          push_token: params[6],
          push_bundle_id: params[7],
          cached_location_json: null,
          cached_location_at: null,
          last_seen_at: params[10],
          created_at: params[10],
          updated_at: params[10],
        };
      },
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET } as unknown as Env;
      await next();
    });
    app.route(MOBILE_ASSISTANT_API_PREFIX, mobileAssistantRoutes);

    const okAndroid = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: makeUserAuth('u-1'),
      body: JSON.stringify({
        deviceId: 'pixel-9',
        platform: 'android',
        deviceName: 'Pixel 9',
        osVersion: 'Android 16',
        capabilities: { location: false, backgroundLocation: false, alarm: true, calendar: false, reminders: false },
        pushToken: 'cAB123:APA91bExampleValidFcmTokenValue_xyz',
      }),
    });
    expect(okAndroid.status).toBe(200);
    const body = (await okAndroid.json()) as { ok: boolean; device: { platform: string; hasPushToken: boolean } };
    expect(body.ok).toBe(true);
    expect(body.device.platform).toBe('android');
    expect(body.device.hasPushToken).toBe(true);

    const badIos = await app.request(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER, {
      method: 'POST',
      headers: makeUserAuth('u-1'),
      body: JSON.stringify({
        deviceId: 'iphone-1',
        platform: 'ios',
        deviceName: 'iPhone',
        pushToken: 'cAB123:APA91bNotHexForApns',
      }),
    });
    expect(badIos.status).toBe(400);
  });
});
