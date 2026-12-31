/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.js';
import { EXTERNAL_RELAY_BRIDGE_ERRORS } from '@shared/relay-bridge-errors.js';

const mockApiFetch = vi.fn();
const mockGetApiBaseUrl = vi.fn(() => 'https://relay-primary.example');
const mockIsNative = vi.fn(() => false);
const mockGetServerList = vi.fn(async () => [] as string[]);
const mockAddServerToList = vi.fn(async (_url: string) => undefined);
const mockGetActiveAccountId = vi.fn(async (_url?: string | null) => null as string | null);
const mockGetSavedAccountCredentials = vi.fn(async (_url?: string | null, _uid?: string) => null as null | {
  apiKey: string;
  keyId: string | null;
  account: { userId: string; username: string | null; displayName: string | null; isActive: boolean };
});
const mockListSavedAccounts = vi.fn(async (_url?: string | null) => [] as Array<{
  userId: string;
  username: string | null;
  displayName: string | null;
  isActive: boolean;
}>);
const mockStoreAccountCredentials = vi.fn(async () => undefined);
const mockClearAllSavedAccounts = vi.fn(async () => undefined);

vi.mock('../src/api.js', () => {
  let expectedUserId: string | null = null;
  const listeners = new Set<(uid: string | null) => void>();
  class MockApiError extends Error {
    public code: string | null = null;
    public errorCode: string | null = null;
    constructor(public status: number, public body: string) {
      super(`API ${status}: ${body}`);
      this.name = 'ApiError';
    }
  }
  return {
    ApiError: MockApiError,
    apiFetch: (...args: unknown[]) => mockApiFetch(...args),
    getApiBaseUrl: () => mockGetApiBaseUrl(),
    getExpectedUserId: () => expectedUserId,
    configureExpectedUserId: (uid: string | null) => {
      expectedUserId = uid;
      for (const listener of [...listeners]) {
        listener(uid);
      }
    },
    subscribeAuthIdentityChange: (listener: (uid: string | null) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock('../src/native.js', async () => {
  const actual = await vi.importActual<typeof import('../src/native.js')>('../src/native.js');
  return {
    ...actual,
    isNative: () => mockIsNative(),
    getServerList: () => mockGetServerList(),
    addServerToList: (url: string) => mockAddServerToList(url),
  };
});

vi.mock('../src/biometric-auth-v3.js', () => ({
  getActiveAccountId: (url?: string | null) => mockGetActiveAccountId(url),
  getSavedAccountCredentials: (url?: string | null, uid?: string) => mockGetSavedAccountCredentials(url, uid),
  listSavedAccounts: (url?: string | null) => mockListSavedAccounts(url),
  storeAccountCredentials: (input: unknown) => mockStoreAccountCredentials(input),
  clearAllSavedAccounts: (url?: string | null) => mockClearAllSavedAccounts(url),
}));

import {
  MULTI_RELAY_UNSUPPORTED_ERROR,
  addExternalRelay,
  authorizeExternalRelayFromSession,
  disconnectExternalRelay,
  fetchExternalRelayServerSessions,
  fetchExternalRelayServers,
  fetchExternalRelaySubSessions,
  isExternalRelayUrl,
  isMultiRelayClientSupported,
  listExternalRelays,
  loginExternalRelayWithPassword,
  normalizeRelayOrigin,
  relayApiFetch,
  requestExternalRelayWsTicket,
  resolveRelayDownloadUrl,
  saveExternalRelayApiKey,
  subscribePcPrimaryAccountSynced,
  type PcAppRelaysBridge,
} from '../src/multi-relay.js';

function setPcAppRelays(relays: PcAppRelaysBridge | undefined): void {
  const g = globalThis as { __IMCODES_PC_APP__?: { relays?: PcAppRelaysBridge } };
  if (relays) {
    g.__IMCODES_PC_APP__ = { relays };
  } else {
    delete g.__IMCODES_PC_APP__;
  }
}

describe('multi-relay client facade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setPcAppRelays(undefined);
    mockIsNative.mockReturnValue(false);
    mockGetApiBaseUrl.mockReturnValue('https://relay-primary.example');
  });

  afterEach(() => {
    setPcAppRelays(undefined);
    vi.unstubAllGlobals();
  });

  it('normalizes relay origins and detects external vs primary relays', () => {
    expect(normalizeRelayOrigin('https://relay-b.example/sessions?a=1#h')).toBe('https://relay-b.example');
    expect(normalizeRelayOrigin('http://127.0.0.1:8787/api')).toBe('http://127.0.0.1:8787');
    expect(normalizeRelayOrigin('http://insecure.example')).toBeNull();
    expect(normalizeRelayOrigin('not-a-url')).toBeNull();

    expect(isExternalRelayUrl('https://relay-primary.example/foo', 'https://relay-primary.example')).toBe(false);
    expect(isExternalRelayUrl('https://relay-b.example', 'https://relay-primary.example')).toBe(true);
    expect(isExternalRelayUrl('http://insecure.example', 'https://relay-primary.example')).toBe(false);
  });

  it('fails closed on plain web browsers', async () => {
    expect(isMultiRelayClientSupported()).toBe(false);
    expect(await listExternalRelays()).toEqual([]);
    expect(await addExternalRelay('https://relay-b.example')).toEqual({ ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR });
    expect(await authorizeExternalRelayFromSession('https://relay-b.example')).toEqual({ ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR });
    expect(await loginExternalRelayWithPassword('https://relay-b.example', 'u', 'p')).toEqual({ ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR });
    expect(await saveExternalRelayApiKey('https://relay-b.example', 'k')).toEqual({ ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR });
    expect(await disconnectExternalRelay('https://relay-b.example')).toEqual({ ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR });

    await expect(relayApiFetch('https://relay-b.example', '/api/server')).rejects.toMatchObject({
      status: 0,
      body: MULTI_RELAY_UNSUPPORTED_ERROR,
    });

    // Invalid explicit relay origins must fail closed and never fall back to primary apiFetch
    for (const badOrigin of ['http://insecure.example', 'not-a-url', 'javascript:alert(1)']) {
      await expect(relayApiFetch(badOrigin, '/api/server')).rejects.toMatchObject({
        status: 0,
        body: 'invalid_relay_origin',
      });
      expect(resolveRelayDownloadUrl(badOrigin, '/api/files/1')).toBe('');
    }
    expect(mockApiFetch).not.toHaveBeenCalled();

    // Omitted or valid primary relay still delegates to apiFetch
    mockApiFetch.mockResolvedValueOnce({ ok: true });
    expect(await relayApiFetch('https://relay-primary.example', '/api/server')).toEqual({ ok: true });
    expect(mockApiFetch).toHaveBeenCalledWith('/api/server', {});
    mockApiFetch.mockResolvedValueOnce({ ok: true });
    expect(await relayApiFetch(undefined, '/api/server')).toEqual({ ok: true });
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
  });

  it('routes PC App Electron calls through window.__IMCODES_PC_APP__.relays IPC bridge', async () => {
    const bridge: PcAppRelaysBridge = {
      listSaved: vi.fn(async () => ({
        ok: true as const,
        relays: [
          { origin: 'https://relay-primary.example', addedAt: 1, hasCredential: false },
          { origin: 'https://relay-b.example', label: 'Relay B', addedAt: 2, hasCredential: true, userId: 'u2', username: 'bob' },
        ],
      })),
      addRelay: vi.fn(async ({ url, label }) => ({ ok: true as const, origin: url, label, addedAt: 3 })),
      authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'u2' })),
      loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'u2' })),
      saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'u2' })),
      removeCredential: vi.fn(async () => ({ ok: true as const })),
      fetch: vi.fn(async ({ path }) => {
        if (path === '/api/server') {
          return {
            ok: true as const,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              servers: [{ id: 'srv-ext', name: 'Ext Host', status: 'online', lastHeartbeatAt: Date.now(), isOwner: true }],
            }),
          };
        }
        if (path === '/api/server/srv-ext/sessions') {
          return {
            ok: true as const,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ sessions: [{ name: 'deck_a_brain', project_name: 'a', role: 'brain', agent_type: 'claude-code', state: 'idle' }] }),
          };
        }
        if (path === '/api/server/srv-ext/sub-sessions') {
          return {
            ok: true as const,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              subSessions: [{
                id: 'sub1',
                server_id: 'srv-ext',
                type: 'claude-code-sdk',
                runtime_type: 'transport',
                provider_id: null,
                provider_session_id: null,
                shell_bin: null,
                cwd: '/repo',
                label: 'Sub 1',
                closed_at: null,
                created_at: 10,
                updated_at: 20,
                cc_session_id: null,
                gemini_session_id: null,
                parent_session: 'deck_a_brain',
                description: null,
                cc_preset_id: null,
                requested_model: 'm1',
                active_model: 'm1',
                effort: null,
                transport_config: '{"k":1}',
              }],
            }),
          };
        }
        if (path === '/api/auth/ws-ticket') {
          return {
            ok: true as const,
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ ticket: 'ext-ticket-1' }),
          };
        }
        return { ok: true as const, status: 401, statusText: 'Unauthorized', headers: {}, bodyText: '{"error":"unauthorized"}' };
      }),
    };
    setPcAppRelays(bridge);

    expect(isMultiRelayClientSupported()).toBe(true);
    const relays = await listExternalRelays();
    expect(relays).toEqual([{
      origin: 'https://relay-b.example',
      label: 'Relay B',
      userId: 'u2',
      username: 'bob',
      connected: true,
      source: 'pc-app',
    }]);

    const servers = await fetchExternalRelayServers('https://relay-b.example');
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ id: 'srv-ext', name: 'Ext Host', online: true, isSharedIn: false });

    const sessions = await fetchExternalRelayServerSessions('https://relay-b.example', 'srv-ext');
    expect(sessions[0]?.name).toBe('deck_a_brain');

    const subs = await fetchExternalRelaySubSessions('https://relay-b.example', 'srv-ext');
    expect(subs[0]).toMatchObject({ id: 'sub1', serverId: 'srv-ext', runtimeType: 'transport', transportConfig: { k: 1 } });

    expect(await requestExternalRelayWsTicket('https://relay-b.example', 'srv-ext')).toEqual({ ticket: 'ext-ticket-1' });
    await expect(relayApiFetch('https://relay-b.example', '/api/secret')).rejects.toBeInstanceOf(ApiError);
    expect(mockApiFetch).not.toHaveBeenCalled();

    // Download URL resolution
    expect(resolveRelayDownloadUrl('https://relay-b.example', '/api/files/1')).toBe('https://relay-b.example/api/files/1');
    expect(resolveRelayDownloadUrl('https://relay-primary.example', '/api/files/1')).toBe('/api/files/1');
    expect(resolveRelayDownloadUrl('https://relay-b.example', '//evil.example/x')).toBe('');
    expect(resolveRelayDownloadUrl('http://insecure.example', '/api/files/1')).toBe('');

    // Path traversal rejected before hitting IPC
    await expect(relayApiFetch('https://relay-b.example', '/api/%2e%2e/admin')).rejects.toMatchObject({
      status: 0,
      body: 'invalid_path',
    });
  });

  it('supports Capacitor native mode via native server list and biometric-auth-v3 Bearer fetch', async () => {
    mockIsNative.mockReturnValue(true);
    mockGetServerList.mockResolvedValue(['https://relay-primary.example', 'https://relay-cap.example']);
    mockGetActiveAccountId.mockResolvedValue('cap-u1');
    mockGetSavedAccountCredentials.mockResolvedValue({
      apiKey: 'cap_api_key_1',
      keyId: 'cap-kid-1',
      account: { userId: 'cap-u1', username: 'capuser', displayName: 'Cap User', isActive: true },
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://relay-cap.example/api/server') {
        const hdrs = init?.headers as Record<string, string>;
        expect(hdrs.Authorization).toBe('Bearer cap_api_key_1');
        expect(hdrs['X-Expected-User-Id']).toBe('cap-u1');
        return new Response(JSON.stringify({ servers: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://relay-cap.example/api/auth/user/me') {
        return new Response(JSON.stringify({ id: 'cap-u1', username: 'capuser' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://relay-cap.example/api/auth/user/me/keys/cap-kid-1' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response('unauthorized', { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(isMultiRelayClientSupported()).toBe(true);
    expect(await listExternalRelays()).toEqual([{
      origin: 'https://relay-cap.example',
      userId: 'cap-u1',
      username: 'capuser',
      displayName: 'Cap User',
      connected: true,
      source: 'capacitor',
    }]);

    expect(await authorizeExternalRelayFromSession('https://relay-cap.example')).toEqual({
      ok: false,
      error: 'session_authorize_unsupported',
    });

    expect(await fetchExternalRelayServers('https://relay-cap.example')).toEqual([]);
    expect((await saveExternalRelayApiKey('https://relay-cap.example', 'new_key')).ok).toBe(true);
    expect(mockAddServerToList).toHaveBeenCalledWith('https://relay-cap.example');
    expect(mockStoreAccountCredentials).toHaveBeenCalled();

    expect(await disconnectExternalRelay('https://relay-cap.example')).toEqual({ ok: true });
    expect(mockClearAllSavedAccounts).toHaveBeenCalledWith('https://relay-cap.example');
  });

  it('syncs primary account userId to PC App relay bridge on attach and auth identity changes', async () => {
    const api = await import('../src/api.js');
    api.configureExpectedUserId('acct-1');
    const setActiveAccount = vi.fn(async () => ({ ok: true as const }));
    setPcAppRelays({
      setActiveAccount,
      listSaved: vi.fn(async () => ({ ok: true as const, relays: [] })),
      addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
      authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
      loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
      saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
      removeCredential: vi.fn(async () => ({ ok: true as const })),
      fetch: vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{}' })),
    });
    try {
      expect(isMultiRelayClientSupported()).toBe(true);
      expect(setActiveAccount).toHaveBeenCalledWith({ userId: 'acct-1' });
      api.configureExpectedUserId('acct-2');
      expect(setActiveAccount).toHaveBeenLastCalledWith({ userId: 'acct-2' });
      api.configureExpectedUserId(null);
      expect(setActiveAccount).toHaveBeenLastCalledWith({ userId: null });
    } finally {
      api.configureExpectedUserId(null);
    }
  });

  it('awaits delayed setActiveAccount verification before credential calls, retries after transient failure, and cancels on mid-flight account switch', async () => {
    const api = await import('../src/api.js');
    try {
      // 1. Delayed verification shares single in-flight promise and blocks listSaved until verified
      api.configureExpectedUserId('acct-delayed');
      let resolveVerify!: (res: { ok: true }) => void;
      const listSaved = vi.fn(async () => ({
        ok: true as const,
        relays: [{ origin: 'https://relay-b.example', label: 'B', addedAt: 1, hasCredential: true, userId: 'ext-1' }],
      }));
      const setActiveAccount = vi.fn(() => new Promise<{ ok: true }>((resolve) => {
        resolveVerify = resolve;
      }));
      setPcAppRelays({
        setActiveAccount,
        listSaved,
        addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
        authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        removeCredential: vi.fn(async () => ({ ok: true as const })),
        fetch: vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}' })),
      });

      const listPromise = listExternalRelays('https://relay-primary.example');
      await Promise.resolve();
      expect(setActiveAccount).toHaveBeenCalledTimes(1);
      expect(listSaved).not.toHaveBeenCalled();

      resolveVerify({ ok: true });
      const relays = await listPromise;
      expect(listSaved).toHaveBeenCalledTimes(1);
      expect(relays).toEqual([{
        origin: 'https://relay-b.example',
        label: 'B',
        userId: 'ext-1',
        connected: true,
        source: 'pc-app',
      }]);

      // 2. Transient failure fails closed and allows safe retry for the same account
      api.configureExpectedUserId('acct-retry');
      let attempt = 0;
      const retryListSaved = vi.fn(async () => ({
        ok: true as const,
        relays: [{ origin: 'https://relay-b.example', label: 'B', addedAt: 1, hasCredential: true, userId: 'ext-r' }],
      }));
      const retrySaveKey = vi.fn(async ({ origin }: { origin: string }) => ({ ok: true as const, origin, userId: 'ext-r' }));
      const retryFetch = vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}' }));
      const retrySetAccount = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false as const, error: 'fetch_failed' };
        }
        return { ok: true as const };
      });
      setPcAppRelays({
        setActiveAccount: retrySetAccount,
        listSaved: retryListSaved,
        addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
        authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        saveApiKey: retrySaveKey,
        removeCredential: vi.fn(async () => ({ ok: true as const })),
        fetch: retryFetch,
      });

      expect(await listExternalRelays('https://relay-primary.example')).toEqual([]);
      expect(retryListSaved).not.toHaveBeenCalled();
      // Retry for the SAME account succeeds cleanly
      expect(await listExternalRelays('https://relay-primary.example')).toHaveLength(1);
      expect(retrySetAccount).toHaveBeenCalledTimes(2);
      expect(retryListSaved).toHaveBeenCalledTimes(1);
      expect((await saveExternalRelayApiKey('https://relay-b.example', 'k')).ok).toBe(true);
      expect(await relayApiFetch('https://relay-b.example', '/api/server')).toEqual({ ok: true });

      // 3. Account switch mid-flight rejects stale verification caller without calling credential bridge
      api.configureExpectedUserId('acct-old');
      let resolveOld!: (res: { ok: true }) => void;
      const switchListSaved = vi.fn(async () => ({ ok: true as const, relays: [] }));
      const switchFetch = vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{}' }));
      const switchSetAccount = vi.fn(({ userId }: { userId: string | null }) => {
        if (userId === 'acct-old') {
          return new Promise<{ ok: true }>((resolve) => { resolveOld = resolve; });
        }
        return Promise.resolve({ ok: true as const });
      });
      setPcAppRelays({
        setActiveAccount: switchSetAccount,
        listSaved: switchListSaved,
        addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
        authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        removeCredential: vi.fn(async () => ({ ok: true as const })),
        fetch: switchFetch,
      });

      const staleList = listExternalRelays('https://relay-primary.example');
      const staleFetch = relayApiFetch('https://relay-b.example', '/api/server');
      await Promise.resolve();
      api.configureExpectedUserId('acct-new');
      resolveOld({ ok: true });

      expect(await staleList).toEqual([]);
      await expect(staleFetch).rejects.toMatchObject({ status: 0, body: EXTERNAL_RELAY_BRIDGE_ERRORS.REQUEST_CANCELED });
      expect(switchListSaved).not.toHaveBeenCalled();
      expect(switchFetch).not.toHaveBeenCalled();
    } finally {
      api.configureExpectedUserId(null);
    }
  });

  it('notifies subscribePcPrimaryAccountSynced only for current { ok: true } completions and isolates errors', async () => {
    const api = await import('../src/api.js');
    const seen: Array<string | null> = [];
    const unsubThrow = subscribePcPrimaryAccountSynced(() => { throw new Error('boom'); });
    const unsub = subscribePcPrimaryAccountSynced((uid) => { seen.push(uid); });
    try {
      // Failure does NOT notify
      api.configureExpectedUserId('acct-fail');
      setPcAppRelays({
        setActiveAccount: vi.fn(async () => ({ ok: false as const, error: 'not_signed_in' })),
        listSaved: vi.fn(async () => ({ ok: true as const, relays: [] })),
        addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
        authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        removeCredential: vi.fn(async () => ({ ok: true as const })),
        fetch: vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{}' })),
      });
      await listExternalRelays('https://relay-primary.example');
      expect(seen).toEqual([]);

      // Stale superseded completion does NOT notify (and only the new acct-good sync notifies once)
      let resolveStale!: (res: { ok: true }) => void;
      api.configureExpectedUserId('acct-stale');
      setPcAppRelays({
        setActiveAccount: vi.fn(({ userId }: { userId: string | null }) => (
          userId === 'acct-stale'
            ? new Promise<{ ok: true }>((resolve) => { resolveStale = resolve; })
            : Promise.resolve({ ok: true as const })
        )),
        listSaved: vi.fn(async () => ({ ok: true as const, relays: [] })),
        addRelay: vi.fn(async ({ url }) => ({ ok: true as const, origin: url, addedAt: 1 })),
        authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin })),
        removeCredential: vi.fn(async () => ({ ok: true as const })),
        fetch: vi.fn(async () => ({ ok: true as const, status: 200, statusText: 'OK', headers: {}, bodyText: '{}' })),
      });
      const pendingStale = listExternalRelays('https://relay-primary.example');
      await Promise.resolve();
      api.configureExpectedUserId('acct-good');
      resolveStale({ ok: true });
      await pendingStale;
      // Only 'acct-good' (NOT 'acct-stale') may appear, and despite the throwing sibling listener.
      expect(seen).toEqual(['acct-good']);

      // Unsubscribed listener no longer receives notifications
      unsub();
      api.configureExpectedUserId('acct-after-unsub');
      await listExternalRelays('https://relay-primary.example');
      expect(seen).toEqual(['acct-good']);
    } finally {
      unsubThrow();
      unsub();
      api.configureExpectedUserId(null);
    }
  });
});
