/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { appGetInfoMock, updaterCurrentMock } = vi.hoisted(() => ({
  appGetInfoMock: vi.fn(),
  updaterCurrentMock: vi.fn(),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    getInfo: (...args: unknown[]) => appGetInfoMock(...args),
  },
}));

vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    current: (...args: unknown[]) => updaterCurrentMock(...args),
  },
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

class TestRefreshChannel {
  static instances: TestRefreshChannel[] = [];
  private readonly listeners = new Set<(event: MessageEvent) => void>();
  readonly sent: unknown[] = [];
  get listenerCount(): number { return this.listeners.size; }

  constructor() {
    TestRefreshChannel.instances.push(this);
  }

  addEventListener(_type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.add(listener);
  }

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  emit(data: unknown): void {
    const event = { data } as MessageEvent;
    for (const listener of this.listeners) listener(event);
  }

  close(): void {}
}

describe('auth nonce exchange API', () => {
  beforeEach(() => {
    vi.resetModules();
    TestRefreshChannel.instances = [];
    vi.stubGlobal('fetch', vi.fn());
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
    });
    localStorage.clear();
    appGetInfoMock.mockResolvedValue({ version: '1.2.3' });
    updaterCurrentMock.mockResolvedValue({ bundle: { id: 'bundle-9', version: '2026.4.937' } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('attaches auth telemetry headers and exchanges a nonce', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      apiKey: 'api-key-1',
      userId: 'user-1',
      keyId: 'key-1',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const { exchangeNonce } = await import('../src/api.js');
    expect((globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()).toBe('android');
    const result = await exchangeNonce('https://server.example', 'nonce-123');

    expect(result).toEqual({
      apiKey: 'api-key-1',
      userId: 'user-1',
      keyId: 'key-1',
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://server.example/api/auth/token-exchange');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ nonce: 'nonce-123' }));
    const headers = new Headers(init.headers);
    expect(headers.get('X-Platform')).toBe('android');
    expect(headers.get('X-App-Version')).toBe('1.2.3');
    expect(headers.get('X-Bundle-Version')).toBe('2026.4.937');
  });

  it('fast-paths web telemetry under fake timers without Capacitor imports, 2s timeout, or cache poisoning', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => jsonResponse({ id: 'user-1' }));

    // 1. Both explicit 'web' and missing globalThis.Capacitor must fast-path without Capacitor imports or timers.
    vi.stubGlobal('Capacitor', { getPlatform: () => 'web' });
    const { configure, apiFetch } = await import('../src/api.js');
    configure('');

    const req1 = apiFetch('/api/auth/user/me');
    expect(vi.getTimerCount()).toBe(0);
    await expect(req1).resolves.toEqual({ id: 'user-1' });
    expect(vi.getTimerCount()).toBe(0);

    vi.stubGlobal('Capacitor', undefined);
    const req2 = apiFetch('/api/auth/user/me');
    expect(vi.getTimerCount()).toBe(0);
    await expect(req2).resolves.toEqual({ id: 'user-1' });
    expect(vi.getTimerCount()).toBe(0);

    expect(appGetInfoMock).not.toHaveBeenCalled();
    expect(updaterCurrentMock).not.toHaveBeenCalled();
    for (const callIdx of [0, 1]) {
      const [, init] = fetchMock.mock.calls[callIdx] as [string, RequestInit];
      const headers = new Headers(init.headers);
      expect(headers.get('X-Platform')).toBe('web');
      expect(headers.get('X-App-Version')).toBe('web');
      expect(headers.get('X-Bundle-Version')).toBe('none');
    }

    // 2. Switching to native in the SAME module instance still collects native headers and clears the 2s timeout timer.
    vi.stubGlobal('Capacitor', { getPlatform: () => 'android' });
    await expect(apiFetch('/api/auth/user/me')).resolves.toEqual({ id: 'user-1' });
    expect(appGetInfoMock).toHaveBeenCalledOnce();
    expect(updaterCurrentMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const [, nativeInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    const nativeHeaders = new Headers(nativeInit.headers);
    expect(nativeHeaders.get('X-Platform')).toBe('android');
    expect(nativeHeaders.get('X-App-Version')).toBe('1.2.3');
    expect(nativeHeaders.get('X-Bundle-Version')).toBe('2026.4.937');
  });

  it('falls back to TELEMETRY_FALLBACK after 2s timeout when native plugin stalls without caching fallback', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios' });
    appGetInfoMock.mockImplementation(() => new Promise(() => {}));
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => jsonResponse({ id: 'user-ios' }));

    const { configure, apiFetch } = await import('../src/api.js');
    configure('');
    const pending = apiFetch('/api/auth/user/me');
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toEqual({ id: 'user-ios' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get('X-Platform')).toBe('unknown');
    expect(headers.get('X-App-Version')).toBe('unknown');
    expect(headers.get('X-Bundle-Version')).toBe('none');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops a stale browser API key so web login can store cookies', async () => {
    vi.resetModules();
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'web',
      isNativePlatform: () => false,
    });
    localStorage.setItem('rcc_api_key', 'deck_stale_browser_key');
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const { passwordLogin, getApiKey } = await import('../src/api.js');
    await passwordLogin('wyj', 'password');

    expect(getApiKey()).toBeNull();
    expect(localStorage.getItem('rcc_api_key')).toBeNull();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.has('Authorization')).toBe(false);
    expect(init.credentials).toBe('include');
  });

  it('keeps the session when refresh is rate-limited', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValue(new Response(JSON.stringify({ error: 'too_many_attempts', retryAfterMs: 120000 }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      }));
    const { configure, apiFetch } = await import('../src/api.js');
    configure('');
    await expect(apiFetch('/api/protected')).rejects.toMatchObject({ status: 429 });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/auth/user/me'))).toBe(false);
  });

  it('waits for another tab to finish refresh and verifies the session before retrying', async () => {
    vi.stubGlobal('BroadcastChannel', TestRefreshChannel);
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);
    const channel = TestRefreshChannel.instances.find((candidate) => candidate.listenerCount === 1);
    expect(channel).not.toBeNull();
    expect(globalThis.BroadcastChannel).toBe(TestRefreshChannel);
    expect(channel!.listenerCount).toBe(1);
    channel!.emit('refresh-start');

    const request = apiFetch('/api/protected');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    channel!.emit('refresh-done');

    await expect(request).resolves.toEqual({ ok: true });
    expect(expired).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/protected',
      '/api/auth/user/me',
      '/api/protected',
    ]);
  });

  it('does not assume a stale cross-tab lock succeeded after a fixed delay', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('BroadcastChannel', TestRefreshChannel);
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);
    const channel = TestRefreshChannel.instances.find((candidate) => candidate.listenerCount === 1);
    channel!.emit({ type: 'refresh-start', owner: 'crashed-tab', startedAt: Date.now() });

    const request = apiFetch('/api/protected');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(request).resolves.toEqual({ ok: true });
    expect(expired).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('keeps auth on a transient refresh network failure', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockRejectedValueOnce(new TypeError('network down'));
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);
    await expect(apiFetch('/api/protected')).rejects.toMatchObject({ status: 503 });
    expect(expired).not.toHaveBeenCalled();
  });

  it('only ends auth after invalid refresh and an independently failed /me check', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);
    await expect(apiFetch('/api/protected')).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveBeenCalledOnce();
  });

  it('does not clear auth when a successful refresh response did not repair the original request', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);
    await expect(apiFetch('/api/protected')).rejects.toMatchObject({ status: 401 });
    expect(expired).not.toHaveBeenCalled();
  });

  it('retries transient failures with exponential backoff', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        apiKey: 'api-key-2',
        userId: 'user-2',
        keyId: 'key-2',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    const { exchangeNonceWithRetry } = await import('../src/api.js');
    const promise = exchangeNonceWithRetry('https://server.example', 'nonce-456');

    await vi.advanceTimersByTimeAsync(1000);
    await expect(promise).resolves.toEqual({
      apiKey: 'api-key-2',
      userId: 'user-2',
      keyId: 'key-2',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  }, 15_000);

  it('aborts a single nonce exchange attempt with AbortSignal timeout', async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((timeoutMs: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 0);
      return controller.signal;
    });

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((_url, init) => new Promise((_, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (!signal) {
        reject(new Error('missing signal'));
        return;
      }
      if (signal.aborted) {
        reject(new DOMException('The operation was aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')), { once: true });
    }));

    const { exchangeNonce } = await import('../src/api.js');
    const promise = exchangeNonce('https://server.example', 'nonce-timeout').catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    await promise;
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.signal as AbortSignal).aborted).toBe(true);
    vi.useRealTimers();
  });

  it('bounds timeline history HTTP backfill with a short abort timeout', async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((timeoutMs: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 0);
      return controller.signal;
    });

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((_url, init) => new Promise((_, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (!signal) {
        reject(new Error('missing signal'));
        return;
      }
      if (signal.aborted) {
        reject(new DOMException('The operation was aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')), { once: true });
    }));

    const { fetchTimelineHistoryHttp } = await import('../src/api.js');
    const promise = fetchTimelineHistoryHttp('srv-1', 'deck_proj_brain', { limit: 300 });

    await vi.advanceTimersByTimeAsync(0);
    await expect(promise).resolves.toBeNull();
    expect(timeoutSpy).toHaveBeenCalledWith(2_500);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/server/srv-1/timeline/history/full?');
    expect((init.signal as AbortSignal).aborted).toBe(true);
    vi.useRealTimers();
  });

  it('routes daemon HTTP helpers through server-scoped API paths', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        preview: {
          id: 'preview-1',
          serverId: 'srv id/1',
          port: 5173,
          path: '/app',
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        sessionName: 'deck_proj_brain',
        epoch: 11,
        events: [{ eventId: 'evt-1' }],
        hasMore: false,
        nextCursor: null,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        sessionName: 'deck_proj_brain',
        events: [{ eventId: 'evt-2', ts: 2, type: 'assistant.text', text: 'ok' }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    const {
      requestLocalTcpTunnelTicket,
      sendSessionViaHttp,
      cancelSessionViaHttp,
      fetchTimelineHistoryHttp,
      fetchTimelineTextTailHttp,
    } = await import('../src/api.js');

    await requestLocalTcpTunnelTicket('srv id/1', 5173);
    await sendSessionViaHttp('srv id/1', { sessionName: 'deck_proj_brain', text: 'hello' });
    await cancelSessionViaHttp('srv id/1', { sessionName: 'deck_proj_brain' });
    await expect(fetchTimelineHistoryHttp('srv id/1', 'deck_proj_brain', { limit: 25 }))
      .resolves.toEqual({
        events: [{ eventId: 'evt-1' }],
        epoch: 11,
        hasMore: false,
        nextCursor: null,
      });
    await expect(fetchTimelineTextTailHttp('srv id/1', 'deck_proj_brain'))
      .resolves.toEqual({
        events: [{ eventId: 'evt-2', ts: 2, type: 'assistant.text', text: 'ok' }],
      });

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toBe('/api/server/srv%20id%2F1/tcp-tunnel/ticket');
    expect(urls[1]).toBe('/api/server/srv%20id%2F1/session/send');
    expect(urls[2]).toBe('/api/server/srv%20id%2F1/session/cancel');
    expect(urls[3]).toBe('/api/server/srv%20id%2F1/timeline/history/full?sessionName=deck_proj_brain&limit=25');
    expect(urls[4]).toBe('/api/server/srv%20id%2F1/timeline/text-tail?sessionName=deck_proj_brain');
  });

  it('builds encoded local TCP tunnel WebSocket URLs with ticket', async () => {
    const {
      buildLocalTcpTunnelWsUrl,
      configure,
    } = await import('../src/api.js');

    configure('https://server.example/');

    expect(buildLocalTcpTunnelWsUrl('/api/server/srv%20id%2F1/tcp-tunnel', 'ticket+value')).toBe(
      'wss://server.example/api/server/srv%20id%2F1/tcp-tunnel?ticket=ticket%2Bvalue',
    );
  });

  it('maps non-ok JSON responses into stable ApiError fields', async () => {
    const cases = [
      { path: '/api/auth/refresh', status: 401, code: 'session_expired' },
      { path: '/api/test/forbidden', status: 403, code: 'forbidden_scope' },
      { path: '/api/test/missing', status: 404, code: 'not_found' },
      { path: '/api/test/conflict', status: 409, code: 'conflict_state' },
      { path: '/api/test/unavailable', status: 503, code: 'daemon_offline' },
    ];
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url) => {
      const match = cases.find(({ path }) => String(url).endsWith(path));
      return new Response(JSON.stringify({ error: match?.code ?? 'unexpected_error' }), {
        status: match?.status ?? 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { apiFetch, ApiError } = await import('../src/api.js');

    for (const { path, status, code } of cases) {
      let error: unknown;
      try {
        await apiFetch(path);
      } catch (err) {
        error = err;
      }

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({
        name: 'ApiError',
        status,
        body: JSON.stringify({ error: code }),
        code,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(cases.length);
  });

  it('attaches the rendered account identity to authenticated requests', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    const { apiFetch, configureExpectedUserId } = await import('../src/api.js');

    configureExpectedUserId('user-rock');
    await apiFetch('/api/machines');

    const headers = new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get('x-imcodes-expected-user-id')).toBe('user-rock');
  });

  it('clears stale client auth when the server detects an account mismatch', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ error: 'auth_identity_changed' }, 409));
    const expired = vi.fn();
    const { apiFetch, configureExpectedUserId, onAuthExpired, ApiError } = await import('../src/api.js');

    configureExpectedUserId('user-rock');
    onAuthExpired(expired);

    await expect(apiFetch('/api/machines')).rejects.toBeInstanceOf(ApiError);
    expect(expired).toHaveBeenCalledOnce();
    expect(expired).toHaveBeenCalledWith('auth_identity_changed');
  });

  it('does not clear a valid mobile login for an endpoint-specific bearer 401', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'unsupported_account_bearer' }, 401))
      .mockResolvedValueOnce(jsonResponse({ id: 'mobile-user' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'unsupported_account_bearer' }, 401));
    const expired = vi.fn();
    const {
      ApiError,
      apiFetch,
      configureApiKey,
      getApiKey,
      onAuthExpired,
    } = await import('../src/api.js');

    configureApiKey('deck_mobile_account_key');
    onAuthExpired(expired);

    await expect(apiFetch('/api/remote-desktop/guest/host?hostId=host-1'))
      .rejects.toMatchObject({ status: 401 } satisfies Partial<InstanceType<typeof ApiError>>);
    expect(expired).not.toHaveBeenCalled();
    expect(getApiKey()).toBe('deck_mobile_account_key');
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/remote-desktop/guest/host?hostId=host-1',
      '/api/auth/user/me',
      '/api/remote-desktop/guest/host?hostId=host-1',
    ]);
  });

  it('propagates JSON decode failures from successful API responses', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('not json', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const { apiFetch } = await import('../src/api.js');

    await expect(apiFetch('/api/test/bad-json')).rejects.toBeInstanceOf(SyntaxError);
  });

  it('passes caller abort signals through apiFetch', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const controller = new AbortController();
    const { apiFetch } = await import('../src/api.js');

    await expect(apiFetch('/api/test/abortable', { signal: controller.signal })).resolves.toEqual({ ok: true });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });

  it('keeps browser csrf and native bearer auth headers isolated', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => jsonResponse({ ok: true }));
    document.cookie = 'rcc_csrf=csrf%20token';

    const {
      apiFetch,
      clearApiKey,
      configureApiKey,
      getApiKey,
      withTemporaryApiKey,
    } = await import('../src/api.js');

    await apiFetch('/api/test/browser-csrf', {
      method: 'POST',
      body: JSON.stringify({ ok: true }),
    });

    configureApiKey('native-key-1');
    expect(getApiKey()).toBe('native-key-1');
    await apiFetch('/api/test/native-auth', {
      method: 'POST',
      body: JSON.stringify({ ok: true }),
    });

    await withTemporaryApiKey('temporary-key', async () => {
      await apiFetch('/api/test/temp-auth');
    });
    await apiFetch('/api/test/restored-auth');

    clearApiKey();
    expect(getApiKey()).toBeNull();
    await apiFetch('/api/test/browser-again');

    const browserHeaders = new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers);
    expect(browserHeaders.get('X-CSRF-Token')).toBe('csrf token');
    expect(browserHeaders.get('x-client-timezone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(browserHeaders.has('Authorization')).toBe(false);
    expect((fetchMock.mock.calls[0][1] as RequestInit).credentials).toBe('include');

    const nativeHeaders = new Headers((fetchMock.mock.calls[1][1] as RequestInit).headers);
    expect(nativeHeaders.get('Authorization')).toBe('Bearer native-key-1');
    expect(nativeHeaders.get('x-client-timezone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(nativeHeaders.has('X-CSRF-Token')).toBe(false);
    expect((fetchMock.mock.calls[1][1] as RequestInit).credentials).toBe('omit');

    const temporaryHeaders = new Headers((fetchMock.mock.calls[2][1] as RequestInit).headers);
    expect(temporaryHeaders.get('Authorization')).toBe('Bearer temporary-key');
    const restoredHeaders = new Headers((fetchMock.mock.calls[3][1] as RequestInit).headers);
    expect(restoredHeaders.get('Authorization')).toBe('Bearer native-key-1');

    const finalHeaders = new Headers((fetchMock.mock.calls[4][1] as RequestInit).headers);
    expect(finalHeaders.has('Authorization')).toBe(false);
    expect((fetchMock.mock.calls[4][1] as RequestInit).credentials).toBe('include');
    expect(localStorage.getItem('rcc_api_key')).toBeNull();
  });

  it('maps sub-session and p2p wrappers to stable request and response shapes', async () => {
    const rawSubSession = {
      id: 'sub-1',
      server_id: 'srv-1',
      type: 'codex-sdk',
      shell_bin: null,
      runtime_type: null,
      provider_id: 'codex',
      provider_session_id: 'provider-1',
      cwd: '/repo',
      label: 'Worker',
      closed_at: null,
      created_at: 11,
      updated_at: 12,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: 'deck_proj_brain',
      description: 'does work',
      cc_preset_id: null,
      requested_model: 'gpt-5.2',
      active_model: 'gpt-5.2',
      effort: 'high',
      transport_config: '{"supervision":{"enabled":true}}',
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ subSessions: [rawSubSession] }))
      .mockResolvedValueOnce(jsonResponse({
        id: 'sub-2',
        sessionName: 'deck_proj_worker',
        subSession: {
          ...rawSubSession,
          id: 'sub-2',
          transport_config: { supervision: { enabled: false } },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        runs: [{
          id: 'run-1',
          status: 'running',
          mode_key: 'review',
          initiator_session: 'deck_proj_brain',
          current_target_session: null,
          remaining_targets: '[]',
          result_summary: null,
          error: null,
          created_at: '2026-05-11T00:00:00Z',
          updated_at: '2026-05-11T00:00:00Z',
          completed_at: null,
        }],
      }));

    const {
      createSubSession,
      deleteSubSession,
      listP2pRuns,
      listSubSessions,
      patchSession,
      patchSubSession,
      reorderSubSessions,
    } = await import('../src/api.js');

    await expect(listSubSessions('srv-1')).resolves.toMatchObject([{
      id: 'sub-1',
      runtimeType: 'transport',
      transportConfig: { supervision: { enabled: true } },
      modelDisplay: 'gpt-5.2',
    }]);

    await expect(createSubSession('srv-1', {
      type: 'codex-sdk',
      label: 'Worker',
      ccSessionId: 'cc-1',
      parentSession: 'deck_proj_brain',
      ccPresetId: 'preset-1',
      requestedModel: 'gpt-5.2',
      activeModel: 'gpt-5.2',
      effort: 'high',
      transportConfig: { supervision: { enabled: false } },
    })).resolves.toMatchObject({
      id: 'sub-2',
      sessionName: 'deck_proj_worker',
      subSession: {
        id: 'sub-2',
        transportConfig: { supervision: { enabled: false } },
      },
    });

    await patchSubSession('srv-1', 'sub-2', { label: 'Renamed', closedAt: null });
    await patchSession('srv-1', 'deck_proj_brain', { label: 'Main', agentType: 'codex-sdk' });
    await reorderSubSessions('srv-1', ['sub-2', 'sub-1']);
    await deleteSubSession('srv-1', 'sub-1');
    await expect(listP2pRuns('srv-1')).resolves.toHaveLength(1);

    const requests = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: (init as RequestInit | undefined)?.method ?? 'GET',
      body: (init as RequestInit | undefined)?.body,
    }));
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['GET', '/api/server/srv-1/sub-sessions'],
      ['POST', '/api/server/srv-1/sub-sessions'],
      ['PATCH', '/api/server/srv-1/sub-sessions/sub-2'],
      ['PATCH', '/api/server/srv-1/sessions/deck_proj_brain'],
      ['PATCH', '/api/server/srv-1/sub-sessions/reorder'],
      ['DELETE', '/api/server/srv-1/sub-sessions/sub-1'],
      ['GET', '/api/server/srv-1/p2p/runs'],
    ]);
    expect(JSON.parse(String(requests[1].body))).toMatchObject({
      cc_session_id: 'cc-1',
      parent_session: 'deck_proj_brain',
      cc_preset_id: 'preset-1',
      requested_model: 'gpt-5.2',
      active_model: 'gpt-5.2',
      transport_config: { supervision: { enabled: false } },
    });
    expect(JSON.parse(String(requests[4].body))).toEqual({ ids: ['sub-2', 'sub-1'] });
    expect(JSON.parse(String(requests[1].body))).not.toHaveProperty('auto_bootstrap');
    expect(JSON.parse(String(requests[1].body))).not.toHaveProperty('autoBootstrap');
  });

  it('maps autoBootstrap to auto_bootstrap on createSubSession and preserves reused responses', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(jsonResponse({
      id: 'sub-existing',
      sessionName: 'deck_sub_sub-existing',
      reused: true,
      startDisposition: 'reused',
      subSession: {
        id: 'sub-existing',
        server_id: 'srv-1',
        type: 'codex-sdk',
        runtime_type: 'transport',
        provider_id: 'codex-sdk',
        provider_session_id: null,
        shell_bin: null,
        cwd: null,
        label: 'Existing',
        closed_at: null,
        created_at: 1,
        updated_at: 2,
        cc_session_id: null,
        gemini_session_id: null,
        parent_session: 'deck_proj_brain',
        description: null,
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: null,
      },
    }));

    const { createSubSession } = await import('../src/api.js');
    const result = await createSubSession('srv-1', {
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
      autoBootstrap: true,
    });

    const payload = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body));
    expect(payload.auto_bootstrap).toBe(true);
    expect(payload).not.toHaveProperty('autoBootstrap');
    expect(result).toMatchObject({
      id: 'sub-existing',
      sessionName: 'deck_sub_sub-existing',
      reused: true,
      startDisposition: 'reused',
      subSession: { id: 'sub-existing', type: 'codex-sdk' },
    });
  });

  it('distinguishes failed preference reads from missing values for strict reconciliation', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ error: 'unavailable' }, 503));
    const { getUserPref, ApiError } = await import('../src/api.js');
    await expect(getUserPref('server_pinned')).resolves.toBeNull();
    await expect(getUserPref('server_pinned', { strict: true })).rejects.toMatchObject({ status: 503 });
    fetchMock.mockResolvedValue(jsonResponse({ value: null }));
    await expect(getUserPref('server_pinned', { strict: true })).resolves.toBeNull();

    // ApiError omits trailing ": " when body/code is empty or whitespace.
    expect(new ApiError(502, '').message).toBe('API 502');
    expect(new ApiError(502, '   \n\t ').message).toBe('API 502');
    expect(new ApiError(502, JSON.stringify({ error: '' })).message).toBe('API 502');
    expect(new ApiError(502, JSON.stringify({ error: '   ' })).message).toBe('API 502');
    expect(new ApiError(502, JSON.stringify({ error: 'bad_gateway' })).message).toBe('API 502: bad_gateway');
    expect(new ApiError(502, 'Bad Gateway').message).toBe('API 502: Bad Gateway');
  });

  it('keeps current user, admin, and preference wrappers on stable contracts', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({
        id: 'u1',
        username: 'kai',
        display_name: 'Kai',
        is_admin: true,
        status: 'active',
        has_password: true,
      }))
      .mockResolvedValueOnce(jsonResponse({
        id: 'u1',
        username: 'kai',
        display_name: 'Kai New',
        is_admin: true,
        status: 'active',
        has_password: true,
      }))
      .mockResolvedValueOnce(jsonResponse({ users: [{ id: 'u2', username: 'ana', isAdmin: false, status: 'pending', createdAt: 1 }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ settings: { inviteOnly: 'true' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ value: { theme: 'dark' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ error: 'missing' }, 404));

    const {
      approveUser,
      deleteAdminUser,
      disableUser,
      fetchAdminSettings,
      fetchAdminUsers,
      fetchMe,
      getUserPref,
      onUserPrefChanged,
      saveUserPref,
      updateAdminSettings,
      updateDisplayName,
    } = await import('../src/api.js');

    const prefEvents: Array<{ key: string; value: unknown }> = [];
    const unsubscribe = onUserPrefChanged((key, value, meta) => {
      if (meta.source === 'local') prefEvents.push({ key, value });
    });

    await expect(fetchMe()).resolves.toMatchObject({ id: 'u1', is_admin: true });
    await expect(updateDisplayName('Kai New')).resolves.toMatchObject({ display_name: 'Kai New' });
    await expect(fetchAdminUsers()).resolves.toHaveLength(1);
    await approveUser('u2');
    await disableUser('u2');
    await deleteAdminUser('u2');
    await expect(fetchAdminSettings()).resolves.toEqual({ inviteOnly: 'true' });
    await updateAdminSettings({ inviteOnly: 'false' });
    await expect(getUserPref('ui.theme')).resolves.toEqual({ theme: 'dark' });
    await saveUserPref('ui.theme', 'light');
    await expect(getUserPref('missing.pref')).resolves.toBeNull();
    unsubscribe();

    expect(prefEvents).toEqual([{ key: 'ui.theme', value: 'light' }]);

    const requests = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: (init as RequestInit | undefined)?.method ?? 'GET',
      body: (init as RequestInit | undefined)?.body,
    }));
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['GET', '/api/auth/user/me'],
      ['PATCH', '/api/auth/user/me'],
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users/u2/approve'],
      ['POST', '/api/admin/users/u2/disable'],
      ['DELETE', '/api/admin/users/u2'],
      ['GET', '/api/admin/settings'],
      ['PUT', '/api/admin/settings'],
      ['GET', '/api/preferences/ui.theme'],
      ['PUT', '/api/preferences/ui.theme'],
      ['GET', '/api/preferences/missing.pref'],
    ]);
    expect(JSON.parse(String(requests[1].body))).toEqual({ displayName: 'Kai New' });
    expect(JSON.parse(String(requests[7].body))).toEqual({ inviteOnly: 'false' });
    expect(JSON.parse(String(requests[9].body))).toEqual({ value: 'light' });
  });

  it('keeps passkey and password wrappers on stable request contracts', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'register-1', publicKey: {} }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'login-1', publicKey: {} }))
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'verify-1', publicKey: {} }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ nonce: 'nonce-1', userId: 'u1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, pending: true, apiKey: 'key-1', keyId: 'kid-1', userId: 'u1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, apiKey: 'key-2', keyId: 'kid-2', userId: 'u1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        user: {
          id: 'u1',
          username: 'kai',
          display_name: 'Kai',
          is_admin: false,
          status: 'active',
          has_password: true,
        },
      }))
      .mockResolvedValueOnce(jsonResponse({ credentials: [{ id: 'cred-1', deviceName: 'Mac', createdAt: 1, lastUsedAt: null }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const {
      deletePasskey,
      listPasskeys,
      passkeyLoginBegin,
      passkeyLoginComplete,
      passkeyLoginCompleteNative,
      passkeyRegisterBegin,
      passkeyRegisterComplete,
      passkeyVerifyBegin,
      passwordChange,
      passwordLogin,
      passwordRegister,
      passwordSetupWithPasskey,
    } = await import('../src/api.js');

    await expect(passkeyRegisterBegin('Kai')).resolves.toMatchObject({ challengeId: 'register-1' });
    await passkeyRegisterComplete('register-1', { id: 'cred' }, 'Mac');
    await expect(passkeyLoginBegin()).resolves.toMatchObject({ challengeId: 'login-1' });
    await expect(passkeyVerifyBegin()).resolves.toMatchObject({ challengeId: 'verify-1' });
    await passkeyLoginComplete('login-1', { id: 'cred' });
    await expect(passkeyLoginCompleteNative('login-1', { id: 'cred' })).resolves.toEqual({ nonce: 'nonce-1', userId: 'u1' });
    await expect(passwordRegister('kai', 'pw', 'Kai', true)).resolves.toMatchObject({ pending: true, apiKey: 'key-1' });
    await expect(passwordLogin('kai', 'pw', true)).resolves.toMatchObject({ apiKey: 'key-2' });
    await passwordChange('old-pw', 'new-pw');
    await expect(passwordSetupWithPasskey('kai', 'new-pw', 'verify-1', { id: 'cred' })).resolves.toMatchObject({ ok: true });
    await expect(listPasskeys()).resolves.toMatchObject({ credentials: [{ id: 'cred-1' }] });
    await deletePasskey('cred-1');

    const requests = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: (init as RequestInit | undefined)?.method ?? 'GET',
      body: (init as RequestInit | undefined)?.body,
    }));
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', '/api/auth/passkey/register/begin'],
      ['POST', '/api/auth/passkey/register/complete'],
      ['POST', '/api/auth/passkey/login/begin'],
      ['POST', '/api/auth/passkey/verify/begin'],
      ['POST', '/api/auth/passkey/login/complete'],
      ['POST', '/api/auth/passkey/login/complete?native=1'],
      ['POST', '/api/auth/password/register'],
      ['POST', '/api/auth/password/login'],
      ['POST', '/api/auth/password/change'],
      ['POST', '/api/auth/passkey/password/setup'],
      ['GET', '/api/auth/passkey/credentials'],
      ['DELETE', '/api/auth/passkey/credentials/cred-1'],
    ]);
    expect(JSON.parse(String(requests[0].body))).toEqual({ displayName: 'Kai' });
    expect(JSON.parse(String(requests[1].body))).toEqual({ challengeId: 'register-1', response: { id: 'cred' }, deviceName: 'Mac' });
    expect(JSON.parse(String(requests[2].body))).toEqual({});
    expect(JSON.parse(String(requests[6].body))).toEqual({ username: 'kai', password: 'pw', displayName: 'Kai', native: true });
    expect(JSON.parse(String(requests[8].body))).toEqual({ oldPassword: 'old-pw', newPassword: 'new-pw' });
  });
  it.each([['account_disabled'], ['account_pending']])(
    'ends the login (onAuthExpired) when any request is refused with %s, instead of leaving a signed-in shell of failing calls',
    async (code) => {
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockResolvedValue(jsonResponse({ error: code }, 403));
      const { apiFetch, configure, onAuthExpired, ApiError } = await import('../src/api.js');
      configure('https://im.example');
      const expired = vi.fn();
      onAuthExpired(expired);
      await expect(apiFetch('/api/aliases')).rejects.toBeInstanceOf(ApiError);
      expect(expired).toHaveBeenCalledWith(code);
    },
  );

  it('does not end the login for an ordinary 403', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ error: 'forbidden' }, 403));
    const { apiFetch, configure, onAuthExpired, ApiError } = await import('../src/api.js');
    configure('https://im.example');
    const expired = vi.fn();
    onAuthExpired(expired);
    await expect(apiFetch('/api/aliases')).rejects.toBeInstanceOf(ApiError);
    expect(expired).not.toHaveBeenCalled();
  });

  it('preserves stubbed global Capacitor and avoids duplicate FileTransferKeepAlive registration warnings across module resets', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const capStub = { getPlatform: () => 'android' };
    vi.stubGlobal('Capacitor', capStub);

    await import('../src/api.js');
    expect((globalThis as { Capacitor?: unknown }).Capacitor).toBe(capStub);

    for (let i = 0; i < 2; i += 1) {
      vi.resetModules();
      vi.stubGlobal('Capacitor', { getPlatform: () => 'web', isNativePlatform: () => false });
      const keepalive = await import('../src/background-transfer-keepalive.js');
      keepalive.setBackgroundTransferKeepAliveLabels({ title: 'Uploading', text: 'Working' });
      const release = keepalive.acquireBackgroundTransferKeepAlive();
      release();
      await keepalive.withBackgroundTransferKeepAlive(async () => 'ok');
    }

    const warnings = [...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().map(String);
    expect(warnings.some((line) => line.includes('FileTransferKeepAlive') && line.includes('already registered'))).toBe(false);
  });

  it('throws invalid_credentials immediately on passwordLogin 401 without calling /api/auth/refresh or sleeping', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/api/auth/refresh')) {
        return jsonResponse({ error: 'invalid_body' }, 400);
      }
      return jsonResponse({ error: 'invalid_credentials' }, 401);
    });
    const expired = vi.fn();
    const { ApiError, onAuthExpired, passwordLogin } = await import('../src/api.js');
    onAuthExpired(expired);

    let rejected: unknown;
    try {
      await passwordLogin('wrong-user', 'wrong-pass');
    } catch (err) {
      rejected = err;
    }

    expect(rejected).toBeInstanceOf(ApiError);
    expect(rejected).toMatchObject({
      status: 401,
      code: 'invalid_credentials',
      body: JSON.stringify({ error: 'invalid_credentials' }),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/auth/password/login');
    expect(expired).not.toHaveBeenCalled();
  });

  it('throws invalid_credentials immediately on native Bearer passwordLogin 401 without /user/me verification', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_credentials' }, 401));
    const expired = vi.fn();
    const { ApiError, configureApiKey, onAuthExpired, passwordLogin } = await import('../src/api.js');
    configureApiKey('deck_stale_native_key');
    onAuthExpired(expired);

    let rejected: unknown;
    try {
      await passwordLogin('wrong-user', 'wrong-pass', true);
    } catch (err) {
      rejected = err;
    }

    expect(rejected).toBeInstanceOf(ApiError);
    expect(rejected).toMatchObject({
      status: 401,
      code: 'invalid_credentials',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/auth/password/login');
    expect(expired).not.toHaveBeenCalled();
  });

  it.each([
    '/api/auth/password/login',
    '/api/auth/password/login?foo=1',
    '/API/AUTH/PASSWORD/LOGIN/',
    '/api/auth/password/register',
    '/api/auth/passkey/login/begin',
    '/api/auth/passkey/login/complete',
    '/api/auth/passkey/login/complete?native=1',
    '/api/auth/passkey/register/begin',
    '/api/auth/passkey/register/complete',
    '/api/auth/token-exchange',
    '/api/auth/logout',
    '/api/auth/refresh',
  ])('skips 401 refresh/verify for non-session auth path %s', async (path) => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'ceremony_401' }, 401))
      .mockResolvedValue(jsonResponse({ error: 'invalid_body' }, 400));
    const expired = vi.fn();
    const { ApiError, apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);

    await expect(apiFetch(path, { method: 'POST', body: '{}' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'ceremony_401',
    } satisfies Partial<InstanceType<typeof ApiError>>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();
  });

  it.each([
    'invalid_credentials',
    'invalid_old_password',
  ])('throws credential-verification 401 (%s) on /api/auth/password/change without refresh or logout', async (code) => {
    for (const bearer of [false, true]) {
      vi.resetModules();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockClear();
      fetchMock.mockResolvedValue(jsonResponse({ error: code }, 401));
      const expired = vi.fn();
      const { ApiError, configureApiKey, onAuthExpired, passwordChange } = await import('../src/api.js');
      if (bearer) configureApiKey('deck_valid_native_key');
      onAuthExpired(expired);

      await expect(passwordChange('wrong-old', 'NewPassw0rd1!')).rejects.toMatchObject({
        name: 'ApiError',
        status: 401,
        code,
      } satisfies Partial<InstanceType<typeof ApiError>>);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(expired).not.toHaveBeenCalled();
    }
  });

  it('still refreshes expired sessions on /api/auth/password/change and /api/auth/passkey/credentials when 401 is unauthorized', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ credentials: [] }));
    const { listPasskeys, passwordChange } = await import('../src/api.js');

    await expect(passwordChange('old-pw', 'NewPassw0rd1!')).resolves.toEqual({ ok: true });
    await expect(listPasskeys()).resolves.toEqual({ credentials: [] });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/auth/password/change',
      '/api/auth/refresh',
      '/api/auth/password/change',
      '/api/auth/passkey/credentials',
      '/api/auth/refresh',
      '/api/auth/passkey/credentials',
    ]);
  });

  it('does not throw JSON parse error on non-JSON or empty 401 bodies across ceremony and session routes', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('Unauthorized plain text', { status: 401 }))
      .mockResolvedValueOnce(new Response('not json', { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const { ApiError, apiFetch } = await import('../src/api.js');

    await expect(apiFetch('/api/auth/password/login', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      body: 'Unauthorized plain text',
      code: null,
    } satisfies Partial<InstanceType<typeof ApiError>>);

    await expect(apiFetch('/api/servers')).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/auth/password/login',
      '/api/servers',
      '/api/auth/refresh',
      '/api/servers',
    ]);
  });

  it('preserves caller AbortSignal cancellation before and during 401 body reads', async () => {
    const preAborted = new AbortController();
    const fetchMock = vi.mocked(fetch);
    const expired = vi.fn();
    const { apiFetch, onAuthExpired } = await import('../src/api.js');
    onAuthExpired(expired);

    preAborted.abort(new DOMException('Cancelled before fetch', 'AbortError'));
    await expect(apiFetch('/api/servers', { signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const midReadController = new AbortController();
    const pendingRes = {
      status: 401,
      ok: false,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(pendingRes);

    const pending = apiFetch('/api/auth/password/change', {
      method: 'POST',
      body: '{}',
      signal: midReadController.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    midReadController.abort(new DOMException('Cancelled during 401 body read', 'AbortError'));
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(expired).not.toHaveBeenCalled();
  });

  it('starts 401 recovery immediately for normal routes before a delayed response body settles (cookie & bearer)', async () => {
    for (const bearer of [false, true]) {
      vi.resetModules();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockClear();
      let resolveDelayedBody!: (text: string) => void;
      const delayedBody = new Promise<string>((resolve) => {
        resolveDelayedBody = resolve;
      });
      fetchMock.mockImplementation(async () => {
        if (fetchMock.mock.calls.length === 1) {
          return {
            status: 401,
            ok: false,
            text: () => delayedBody,
          } as unknown as Response;
        }
        return jsonResponse({ ok: true });
      });

      const expired = vi.fn();
      const { apiFetch, clearApiKey, configureApiKey, onAuthExpired } = await import('../src/api.js');
      clearApiKey();
      if (bearer) configureApiKey('deck_valid_native_key');
      onAuthExpired(expired);

      let settled = false;
      const request = apiFetch('/api/servers').then((val) => {
        settled = true;
        return val;
      });

      await vi.waitFor(() => expect(settled).toBe(true));
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        '/api/servers',
        bearer ? '/api/auth/user/me' : '/api/auth/refresh',
        '/api/servers',
      ]);
      expect(expired).not.toHaveBeenCalled();

      resolveDelayedBody(JSON.stringify({ error: 'unauthorized' }));
      await expect(request).resolves.toEqual({ ok: true });
    }
  });

  it('falls back to normal 401 recovery when /api/auth/password/change 401 body stalls past the classification timeout', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce({
        status: 401,
        ok: false,
        text: () => new Promise<string>(() => {}),
      } as unknown as Response)
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const expired = vi.fn();
    const { onAuthExpired, passwordChange } = await import('../src/api.js');
    onAuthExpired(expired);

    const request = passwordChange('old-pw', 'NewPassw0rd1!');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(request).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/auth/password/change',
      '/api/auth/refresh',
      '/api/auth/password/change',
    ]);
    expect(expired).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('treats 400 invalid_body from /api/auth/refresh as auth failure, verifies /me, and triggers onAuthExpired on 401', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));

    const expired = vi.fn();
    const { configure, apiFetch, onAuthExpired } = await import('../src/api.js');
    configure('');
    onAuthExpired(expired);

    await expect(apiFetch('/api/shares')).rejects.toMatchObject({
      status: 401,
      body: 'session_expired',
    });
    expect(expired).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/shares',
      '/api/auth/refresh',
      '/api/auth/refresh',
      '/api/auth/user/me',
    ]);
  });

  it('retries original request after 400 invalid_body refresh when /api/auth/user/me returns 200', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(jsonResponse({ id: 'user-1' }))
      .mockResolvedValueOnce(jsonResponse({ shares: [] }));

    const expired = vi.fn();
    const { configure, apiFetch, onAuthExpired } = await import('../src/api.js');
    configure('');
    onAuthExpired(expired);

    await expect(apiFetch('/api/shares')).resolves.toEqual({ shares: [] });
    expect(expired).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/shares',
      '/api/auth/refresh',
      '/api/auth/refresh',
      '/api/auth/user/me',
      '/api/shares',
    ]);
  });

  it('preserves non-logout behavior for transient 408/5xx and 409 refresh failures', async () => {
    for (const [refreshStatus, body, expectedStatus] of [
      [408, JSON.stringify({ error: 'request_timeout' }), 408],
      [502, 'bad_gateway', 503],
      [409, 'account_changed', 409],
    ] as const) {
      vi.resetModules();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockResolvedValue(new Response(body, {
          status: refreshStatus,
          headers: { 'Content-Type': 'application/json' },
        }));

      const expired = vi.fn();
      const { configure, apiFetch, onAuthExpired } = await import('../src/api.js');
      configure('');
      onAuthExpired(expired);

      await expect(apiFetch('/api/shares')).rejects.toMatchObject({ status: expectedStatus });
      expect(expired).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/auth/user/me'))).toBe(false);
    }
  });

  it('does not spin or poison _lastRefreshFailure when proactive refresh gets 400 invalid_body', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/refresh')) {
        return new Response(JSON.stringify({ error: 'invalid_body' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('', { status: 401 });
    });

    const expired = vi.fn();
    const { configure, apiFetch, onAuthExpired, startProactiveRefresh, stopProactiveRefresh } = await import('../src/api.js');
    configure('');
    onAuthExpired(expired);
    startProactiveRefresh();

    // First proactive refresh at 15 min -> schedules single retry at +30s
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(35 * 1000);
    stopProactiveRefresh();

    const refreshCallsBeforeApiFetch = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/auth/refresh')).length;
    expect(refreshCallsBeforeApiFetch).toBe(2);
    expect(expired).not.toHaveBeenCalled();
    vi.useRealTimers();

    // Subsequent apiFetch still verifies /me and triggers onAuthExpired instead of throwing 400 invalid_body
    await expect(apiFetch('/api/shares')).rejects.toMatchObject({
      status: 401,
      body: 'session_expired',
    });
    expect(expired).toHaveBeenCalledOnce();
  });

  it('keeps Bearer API key mode bypassing /api/auth/refresh on 401', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));

    const expired = vi.fn();
    const { configureApiKey, clearApiKey, apiFetch, onAuthExpired } = await import('../src/api.js');
    clearApiKey();
    configureApiKey('deck_valid_native_key');
    onAuthExpired(expired);

    await expect(apiFetch('/api/shares')).rejects.toMatchObject({
      status: 401,
      body: 'session_expired',
    });
    expect(expired).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/shares',
      '/api/auth/user/me',
    ]);
  });

  it('rejects apiFetch with 409 auth_identity_changed when expectedUserId switches during delayed JSON body read', async () => {
    const fetchMock = vi.mocked(fetch);
    let resolveJson!: (val: unknown) => void;
    const delayedResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: () => new Promise<string>((resolve) => {
        resolveJson = (v) => resolve(JSON.stringify(v));
      }),
      json: () => new Promise<unknown>((resolve) => {
        resolveJson = resolve;
      }),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(delayedResponse);

    const { configure, configureExpectedUserId, apiFetch } = await import('../src/api.js');
    configure('https://api.example.com');
    configureExpectedUserId('user-a');

    const reqPromise = apiFetch<{ secret: string }>('/api/preferences/supervision.user_default', {
      expectedUserId: 'user-a',
    });

    await waitForMicrotasks();
    // Switch active account while the JSON response body is still streaming.
    configureExpectedUserId('user-b');
    resolveJson({ secret: 'from-user-a' });

    await expect(reqPromise).rejects.toMatchObject({
      status: 409,
      body: 'auth_identity_changed',
    });
  });
});

async function waitForMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
