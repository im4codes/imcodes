import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerStore } from '../src/servers.js';
import { EXTERNAL_RELAY_BRIDGE_ERRORS } from '../../../shared/relay-bridge-errors.js';
import {
  PC_APP_RELAY_CHANNELS,
  RELAY_BRIDGE_ERRORS,
  appendTrustedRelayOriginsToCsp,
  createPcAppRelayBridge,
  validateRelayApiPath,
  type PcAppSafeStorageLike,
} from '../src/relay-bridge.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

function createFakeSafeStorage(available = true): PcAppSafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf) => {
      const str = buf.toString('utf8');
      if (!str.startsWith('enc:')) throw new Error('bad_cipher');
      return Buffer.from(str.slice(4), 'base64').toString('utf8');
    },
  };
}

function createFakeIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => unknown>();
  const ipcMain: PcAppIpcMainLike = {
    handle: (channel, listener) => {
      handlers.set(channel, listener as (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => unknown);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  return { ipcMain, handlers };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('relay-bridge security, encryption, and CSP', () => {
  let tempDir: string;
  let store: ServerStore;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-relay-'));
    store = new ServerStore(tempDir);
    store.addServer('https://relay-a.example', 'Relay A');
    store.addServer('https://relay-b.example', 'Relay B');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates /api/ paths strictly and rejects traversal, scheme-relative, backslash, and control chars', () => {
    const origin = 'https://relay-b.example';
    expect(validateRelayApiPath(origin, '/api/server')).toBe('/api/server');
    expect(validateRelayApiPath(origin, '/api/server/srv-1/sessions?limit=10')).toBe('/api/server/srv-1/sessions?limit=10');

    for (const bad of [
      '',
      '/',
      '/other/path',
      '//evil.example/api/server',
      '/api/../admin',
      '/api/%2e%2e/admin',
      '/api/%2E%2E/secret',
      '/api/foo%2f..%2fbar',
      '/api/foo\\bar',
      '/api/foo\0bar',
      '/api/foo\r\nX-Injected: 1',
      'https://evil.example/api/server',
    ]) {
      expect(validateRelayApiPath(origin, bad)).toBeNull();
    }
  });

  it('rejects untrusted IPC senders across every registered channel', async () => {
    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: (event) => (event as { trusted?: boolean }).trusted === true,
      safeStorage: createFakeSafeStorage(),
      netFetch: vi.fn(),
    });
    const { ipcMain, handlers } = createFakeIpcMain();
    bridge.registerIpc(ipcMain);

    for (const channel of Object.values(PC_APP_RELAY_CHANNELS)) {
      const handler = handlers.get(channel);
      expect(handler).toBeDefined();
      const res = await handler!({ trusted: false } as unknown as PcAppIpcInvokeEventLike, {
        origin: 'https://relay-b.example',
        url: 'https://relay-b.example',
        path: '/api/server',
      });
      expect(res).toEqual({ ok: false, error: 'untrusted_sender' });
    }

    bridge.unregisterIpc(ipcMain);
    expect(handlers.size).toBe(0);
  });

  it('fails closed when safeStorage encryption is unavailable', async () => {
    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(false),
      netFetch: vi.fn(async () => jsonResponse({ id: 'u1', username: 'alice' })),
    });

    const saveRes = await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'deck_secret_123' });
    expect(saveRes).toEqual({ ok: false, error: 'safe_storage_unavailable' });

    const loginRes = await bridge.loginWithPassword({
      origin: 'https://relay-b.example',
      username: 'alice',
      password: 'pw',
    });
    expect(loginRes).toEqual({ ok: false, error: 'safe_storage_unavailable' });
  });

  it('rejects untrusted origins and validates addRelay URLs', async () => {
    const onChanged = vi.fn();
    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch: vi.fn(),
      onTrustedOriginsChanged: onChanged,
    });

    expect(bridge.addRelay({ url: 'http://evil.example' }).ok).toBe(false);
    const added = bridge.addRelay({ url: 'https://relay-c.example/path', label: 'Relay C' });
    expect(added).toMatchObject({ ok: true, origin: 'https://relay-c.example', label: 'Relay C' });
    expect(onChanged).toHaveBeenCalledTimes(1);

    const addedLocal = bridge.addRelay({ url: 'http://127.0.0.1:8787/test' });
    expect(addedLocal).toMatchObject({ ok: true, origin: 'http://127.0.0.1:8787' });

    expect(await bridge.saveApiKey({ origin: 'https://evil.example', apiKey: 'k' })).toEqual({
      ok: false,
      error: 'untrusted_origin',
    });
    expect(await bridge.fetch({ origin: 'https://evil.example', path: '/api/server' })).toEqual({
      ok: false,
      error: 'untrusted_origin',
    });
  });

  it('authorizes from browser session using CSRF cookie and real /api/auth/user/me/keys route, never exposing raw apiKey', async () => {
    const sessionFetch = vi.fn(async (_origin: string, url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/user/me')) {
        return jsonResponse({ id: 'usr-1', username: 'alice', display_name: 'Alice' });
      }
      if (url.endsWith('/api/auth/user/me/keys') && init?.method === 'POST') {
        const hdrs = init.headers as Record<string, string>;
        expect(hdrs['X-CSRF-Token']).toBe('csrf-tok-1');
        expect(hdrs['X-Expected-User-Id']).toBe('usr-1');
        return jsonResponse({ id: 'key-1', apiKey: 'raw_secret_key_xyz', label: 'IM.codes Desktop Multi-Relay' }, 201);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      sessionFetch,
      getSessionCsrfCookie: async () => 'csrf-tok-1',
    });

    const auth = await bridge.authorizeFromSession({ origin: 'https://relay-b.example' });
    expect(auth).toEqual({
      ok: true,
      origin: 'https://relay-b.example',
      userId: 'usr-1',
      username: 'alice',
      displayName: 'Alice',
    });

    const credPath = path.join(tempDir, 'relay-credentials.json');
    const diskText = readFileSync(credPath, 'utf8');
    expect(diskText).not.toContain('raw_secret_key_xyz');
    if (process.platform !== 'win32') {
      expect(statSync(credPath).mode & 0o777).toBe(0o600);
    }

    const list = bridge.listSaved();
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(JSON.stringify(list)).not.toContain('raw_secret_key_xyz');
      expect(list.relays.find((r) => r.origin === 'https://relay-b.example')).toMatchObject({
        hasCredential: true,
        userId: 'usr-1',
        username: 'alice',
        displayName: 'Alice',
      });
    }
  });

  it('returns not_signed_in when sessionFetch returns 401 on authorizeFromSession', async () => {
    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      sessionFetch: vi.fn(async () => new Response('unauthorized', { status: 401 })),
    });
    expect(await bridge.authorizeFromSession({ origin: 'https://relay-b.example' })).toEqual({
      ok: false,
      error: 'not_signed_in',
    });
  });

  it('handles loginWithPassword including passwordMustChange', async () => {
    let mustChange = true;
    const netFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/password/login')) {
        return jsonResponse(
          mustChange
            ? { ok: true, passwordMustChange: true, accessToken: 'tok' }
            : { ok: true, passwordMustChange: false, apiKey: 'k_login_99', keyId: 'kid-99', userId: 'u-99' },
        );
      }
      if (url.endsWith('/api/auth/user/me')) {
        return jsonResponse({ id: 'u-99', username: 'bob', display_name: 'Bob' });
      }
      return jsonResponse({}, 404);
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch,
    });

    expect(await bridge.loginWithPassword({
      origin: 'https://relay-b.example',
      username: 'bob',
      password: 'secret',
    })).toEqual({ ok: false, error: 'password_change_required' });

    mustChange = false;
    expect(await bridge.loginWithPassword({
      origin: 'https://relay-b.example',
      username: 'bob',
      password: 'secret',
    })).toEqual({
      ok: true,
      origin: 'https://relay-b.example',
      userId: 'u-99',
      username: 'bob',
      displayName: 'Bob',
    });
  });

  it('strips forbidden renderer headers, refuses redirects, marks stale on 401, and revokes key on removeCredential', async () => {
    let capturedHeaders: Record<string, string> = {};
    let mode: 'ok' | 'redirect' | '401' | 'delete' = 'ok';
    const calls: Array<{ url: string; method?: string }> = [];

    const netFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      if (url.endsWith('/api/auth/user/me') && mode === 'ok' && !capturedHeaders['x-test-fetch']) {
        return jsonResponse({ id: 'u-1', username: 'carol' });
      }
      if (init?.method === 'DELETE') {
        expect(url).toBe('https://relay-b.example/api/auth/user/me/keys/key-del-1');
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/api/auth/password/login')) {
        return jsonResponse({ ok: true, apiKey: 'stored_api_key', keyId: 'key-del-1', userId: 'u-1' });
      }
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      if (mode === 'redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/api/steal' } });
      }
      if (mode === '401') {
        return jsonResponse({ error: 'expired' }, 401);
      }
      return jsonResponse({ servers: [{ id: 's1' }] }, 200);
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch,
    });

    expect((await bridge.loginWithPassword({
      origin: 'https://relay-b.example',
      username: 'carol',
      password: 'pw',
    })).ok).toBe(true);

    const fetchOk = await bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server',
      headers: {
        Authorization: 'Bearer attacker',
        Cookie: 'session=evil',
        Host: 'evil.example',
        Origin: 'https://evil.example',
        Referer: 'https://evil.example/',
        'X-Expected-User-Id': 'other',
        'X-CSRF-Token': 'forged',
        'Content-Length': '999',
        'X-Safe-Header': 'keep-me',
      },
    });
    expect(fetchOk).toMatchObject({ ok: true, status: 200 });
    expect(capturedHeaders.Authorization).toBe('Bearer stored_api_key');
    expect(capturedHeaders['X-Expected-User-Id']).toBe('u-1');
    expect(capturedHeaders['X-Safe-Header']).toBe('keep-me');
    expect(capturedHeaders.Cookie).toBeUndefined();
    expect(capturedHeaders.Host).toBeUndefined();
    expect(capturedHeaders.Origin).toBeUndefined();
    expect(capturedHeaders.Referer).toBeUndefined();
    expect(capturedHeaders['X-CSRF-Token']).toBeUndefined();
    expect(capturedHeaders['Content-Length']).toBeUndefined();

    mode = 'redirect';
    expect(await bridge.fetch({ origin: 'https://relay-b.example', path: '/api/server' })).toEqual({
      ok: false,
      error: 'unexpected_redirect',
    });

    mode = '401';
    const res401 = await bridge.fetch({ origin: 'https://relay-b.example', path: '/api/server' });
    expect(res401).toMatchObject({ ok: true, status: 401 });
    const listAfter401 = bridge.listSaved();
    expect(listAfter401.ok && listAfter401.relays.find((r) => r.origin === 'https://relay-b.example')?.stale).toBe(true);

    mode = 'delete';
    expect(await bridge.removeCredential({ origin: 'https://relay-b.example' })).toEqual({ ok: true });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/auth/user/me/keys/key-del-1'))).toBe(true);
    const listAfterRemove = bridge.listSaved();
    expect(listAfterRemove.ok && listAfterRemove.relays.find((r) => r.origin === 'https://relay-b.example')?.hasCredential).toBe(false);
  });

  it('appends HTTPS/WSS and loopback HTTP/WS trusted relay origins to connect-src and img-src without duplicates', () => {
    const base = "default-src 'self'; connect-src 'self' https://relay-a.example; img-src 'self' data: blob:";
    const out = appendTrustedRelayOriginsToCsp(base, [
      'https://relay-a.example/ignored',
      'https://relay-b.example',
      'http://127.0.0.1:8787',
      'http://insecure.example',
      'javascript:alert(1)',
    ]);
    expect(out).toContain(
      "connect-src 'self' https://relay-a.example wss://relay-a.example https://relay-b.example wss://relay-b.example http://127.0.0.1:8787 ws://127.0.0.1:8787",
    );
    expect(out).toContain(
      "img-src 'self' data: blob: https://relay-a.example https://relay-b.example http://127.0.0.1:8787",
    );
    // Deduplication check
    const matches = out.match(/https:\/\/relay-a\.example/g) ?? [];
    expect(matches).toHaveLength(2); // once in connect-src, once in img-src
  });

  it('does not resurrect deleted credentials or mark replaced credentials stale on delayed 401', async () => {
    let releaseFirst401!: () => void;
    let firstFetchStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstFetchStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst401 = resolve; });
    let fetchCount = 0;

    const netFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/user/me')) {
        return jsonResponse({ id: 'u-1', username: 'alice' });
      }
      fetchCount += 1;
      if (fetchCount === 1) {
        firstFetchStarted();
        await firstGate;
        return jsonResponse({ error: 'old_expired' }, 401);
      }
      return jsonResponse({ error: 'old_expired_2' }, 401);
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch,
    });

    // Scenario A: delayed 401 arrives AFTER removeCredential -> must NOT resurrect credential
    expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_old_1' })).ok).toBe(true);
    const inFlightDelete = bridge.fetch({ origin: 'https://relay-b.example', path: '/api/server' });
    await firstStartedPromise;
    expect(await bridge.removeCredential({ origin: 'https://relay-b.example' })).toEqual({ ok: true });
    releaseFirst401();
    const resDelete = await inFlightDelete;
    expect(resDelete).toMatchObject({ ok: true, status: 401 });

    const listAfterDelete = bridge.listSaved();
    expect(listAfterDelete.ok && listAfterDelete.relays.find((r) => r.origin === 'https://relay-b.example')?.hasCredential).toBe(false);
    const diskAfterDelete = JSON.parse(readFileSync(path.join(tempDir, 'relay-credentials.json'), 'utf8')) as {
      credentials: Record<string, unknown>;
    };
    expect(diskAfterDelete.credentials['https://relay-b.example']).toBeUndefined();

    // Scenario B: delayed 401 arrives AFTER credential replacement -> new credential must stay non-stale
    let releaseReplace401!: () => void;
    let replaceStarted!: () => void;
    const replaceStartedPromise = new Promise<void>((resolve) => { replaceStarted = resolve; });
    const replaceGate = new Promise<void>((resolve) => { releaseReplace401 = resolve; });
    netFetch.mockImplementationOnce(async () => jsonResponse({ id: 'u-1', username: 'alice' }));
    expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_old_2' })).ok).toBe(true);
    netFetch.mockImplementationOnce(async () => {
      replaceStarted();
      await replaceGate;
      return jsonResponse({ error: 'old_2_expired' }, 401);
    });
    const inFlightReplace = bridge.fetch({ origin: 'https://relay-b.example', path: '/api/server' });
    await replaceStartedPromise;
    netFetch.mockImplementationOnce(async () => jsonResponse({ id: 'u-2', username: 'new_user' }));
    expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_new_3' })).ok).toBe(true);
    releaseReplace401();
    const resReplace = await inFlightReplace;
    expect(resReplace).toMatchObject({ ok: true, status: 401 });

    const listAfterReplace = bridge.listSaved();
    expect(listAfterReplace.ok && listAfterReplace.relays.find((r) => r.origin === 'https://relay-b.example')).toMatchObject({
      hasCredential: true,
      userId: 'u-2',
      username: 'new_user',
    });
    expect(listAfterReplace.ok && listAfterReplace.relays.find((r) => r.origin === 'https://relay-b.example')?.stale).toBeUndefined();
  });

  it('enforces timeoutMs across response body reading when headers arrive immediately but body stalls', async () => {
    vi.useFakeTimers();
    try {
      const streamCancelSpy = vi.fn();
      const netFetch = vi.fn(async (url: string) => {
        if (url.endsWith('/api/auth/user/me')) {
          return jsonResponse({ id: 'u-1', username: 'alice' });
        }
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
            // Never close or enqueue again
          },
          cancel() {
            streamCancelSpy();
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const bridge = createPcAppRelayBridge({
        userDataDir: tempDir,
        store,
        isTrustedSender: () => true,
        safeStorage: createFakeSafeStorage(),
        netFetch,
      });

      expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_timeout' })).ok).toBe(true);

      const fetchPromise = bridge.fetch({
        origin: 'https://relay-b.example',
        path: '/api/server',
        timeoutMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(1_050);
      const res = await fetchPromise;
      expect(res).toEqual({ ok: false, error: 'request_timeout' });
      expect(streamCancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('proxies binary bodyBytes uploads with relay auth and validates body constraints', async () => {
    store.addServer('https://relay-b.example', 'Relay B');
    let capturedInit: RequestInit | undefined;
    let capturedUrl = '';
    const netFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/user/me')) {
        return jsonResponse({ id: 'u-1', username: 'alice' });
      }
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true, attachment: { id: 'att-bin-1', originalName: 'a.bin' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch,
    });
    expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_bin' })).ok).toBe(true);

    const payload = new Uint8Array([0, 1, 2, 254, 255]);
    const res = await bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-1/upload',
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=abc' },
      bodyBytes: payload,
    });
    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe('https://relay-b.example/api/server/srv-1/upload');
    expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer key_bin');
    expect((capturedInit?.headers as Record<string, string>)?.['Content-Type']).toBe('multipart/form-data; boundary=abc');
    expect(Array.from(capturedInit?.body as Uint8Array)).toEqual([0, 1, 2, 254, 255]);

    const mixed = await bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-1/upload',
      method: 'POST',
      body: 'text',
      bodyBytes: payload,
    });
    expect(mixed).toEqual({ ok: false, error: 'invalid_body' });

    const invalidType = await bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-1/upload',
      method: 'POST',
      bodyBytes: 'not-bytes' as unknown as Uint8Array,
    });
    expect(invalidType).toEqual({ ok: false, error: 'invalid_body' });

    const tooLarge = await bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-1/upload',
      method: 'POST',
      bodyBytes: new Uint8Array(32 * 1024 * 1024 + 1),
    });
    expect(tooLarge).toEqual({ ok: false, error: 'body_too_large' });
  });

  it('keeps RELAY_BRIDGE_ERRORS in exact 1:1 parity with shared/relay-bridge-errors.ts', () => {
    expect(RELAY_BRIDGE_ERRORS).toEqual(EXTERNAL_RELAY_BRIDGE_ERRORS);
  });

  it('cancels an in-flight upload by requestId only for the matching trusted origin', async () => {
    store.addServer('https://relay-b.example', 'Relay B');
    store.addServer('https://relay-c.example', 'Relay C');
    let observedSignal: AbortSignal | undefined;
    const netFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/user/me')) {
        return jsonResponse({ id: 'u-1', username: 'alice' });
      }
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });

    const bridge = createPcAppRelayBridge({
      userDataDir: tempDir,
      store,
      isTrustedSender: () => true,
      safeStorage: createFakeSafeStorage(),
      netFetch,
    });
    expect((await bridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'key_cancel' })).ok).toBe(true);

    const inflight = bridge.fetch({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-1/upload',
      method: 'POST',
      bodyBytes: new Uint8Array([1, 2, 3]),
      requestId: 'req-upload-1',
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(observedSignal?.aborted).toBe(false);

    // Mismatched origin MUST NOT cancel Relay B's upload.
    expect(bridge.cancelFetch({ origin: 'https://relay-c.example', requestId: 'req-upload-1' })).toEqual({ ok: true });
    expect(observedSignal?.aborted).toBe(false);

    // Matching origin cancels it immediately.
    expect(bridge.cancelFetch({ origin: 'https://relay-b.example', requestId: 'req-upload-1' })).toEqual({ ok: true });
    expect(observedSignal?.aborted).toBe(true);
    expect(await inflight).toEqual({ ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.REQUEST_CANCELED });
  });
});
