import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/app', () => ({ App: { getInfo: async () => ({ version: '1' }) } }));
vi.mock('@capgo/capacitor-updater', () => ({ CapacitorUpdater: { current: async () => ({ bundle: { version: '1' } }) } }));

describe('cached native UI request barrier', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ servers: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('holds child UI requests until the credential is configured, then sends Bearer', async () => {
    const api = await import('../src/api.js');
    api.configure('https://startup.example');
    api.configureExpectedUserId('user-1');
    const release = (await import('../src/native-startup-requests.js')).holdNativeStartupRequests();
    const request = api.apiFetch('/api/server');
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    api.configureApiKey('key-1');
    release();
    await request;
    expect(fetch).toHaveBeenCalled();
    const init = vi.mocked(fetch).mock.calls[0][1]!;
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer key-1');
  }, 15_000);

  it('releases idempotently without a retired startup clearing the next startup barrier', async () => {
    const api = await import('../src/api.js');
    const gate = await import('../src/native-startup-requests.js');
    api.configure('https://startup.example');
    api.configureExpectedUserId('user-1');
    const retire = gate.holdNativeStartupRequests();
    retire();
    retire();
    expect(gate.getNativeStartupRequests()).toBeNull();
    const release = gate.holdNativeStartupRequests();
    const current = gate.getNativeStartupRequests();
    const request = api.apiFetch('/api/server');
    retire();
    await Promise.resolve();
    expect(gate.getNativeStartupRequests()).toBe(current);
    expect(fetch).not.toHaveBeenCalled();
    api.configureApiKey('key-1');
    release();
    release();
    await request;
    expect(gate.getNativeStartupRequests()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['missing key', 'changed server', 'changed account', 'aborted'])(
    'never sends a queued request with %s', async (scenario) => {
      const api = await import('../src/api.js');
      api.configure('https://startup.example');
      api.configureExpectedUserId('user-1');
      const release = (await import('../src/native-startup-requests.js')).holdNativeStartupRequests();
      const controller = new AbortController();
      const request = api.apiFetch('/api/server', { signal: controller.signal });
      const rejected = expect(request).rejects.toBeTruthy();
      if (scenario !== 'missing key') api.configureApiKey('key-1');
      if (scenario === 'changed server') api.configure('https://other.example');
      if (scenario === 'changed account') api.configureExpectedUserId('user-2');
      if (scenario === 'aborted') controller.abort();
      release();
      await rejected;
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
