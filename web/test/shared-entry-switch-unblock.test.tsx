/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiFetch,
  configure,
  configureExpectedUserId,
  openSharedEntry,
  SharedOpenTimeoutError,
  DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS,
  configureApiKey,
  clearApiKey,
  refreshSession,
  resetRefreshStateForTesting,
  onAuthExpired,
  type OpenSharedEntryResponse,
  type SharedEntrySummary,
} from '../src/api.js';
import { AUTH_IDENTITY_ERRORS } from '../../shared/auth-identity.js';
import { SharedEntriesPanel } from '../src/components/SharedEntriesPanel.js';
import type { ShareTarget } from '../src/tab-sharing-ui.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

const WEB_ROOT = resolve(__dirname, '..');
const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('shared entry open bounded timeout & cancellation (api contract)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetRefreshStateForTesting();
  });

  afterEach(() => {
    resetRefreshStateForTesting();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('exports default bounded timeout of 15 seconds', () => {
    expect(DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS).toBe(15_000);
  });

  it('rejects with SharedOpenTimeoutError when open hangs longer than timeoutMs', async () => {
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('The operation timed out.', 'TimeoutError'));
        });
      });
    }) as typeof fetch;

    const target: ShareTarget = { kind: 'server', serverId: 'server-slow' };
    const promise = openSharedEntry(target, { timeoutMs: 30 });

    await expect(promise).rejects.toThrow(SharedOpenTimeoutError);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('cancels fetch when caller passes an explicit AbortSignal', async () => {
    const callerController = new AbortController();
    let capturedSignal: AbortSignal | undefined;

    globalThis.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;

    const target: ShareTarget = { kind: 'server', serverId: 'server-cancel' };
    const promise = openSharedEntry(target, { signal: callerController.signal, timeoutMs: 10_000 });

    // Abort from caller (e.g. user clicked another item or navigated away)
    callerController.abort(new DOMException('User navigated away', 'AbortError'));

    await expect(promise).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('completes normally when response arrives before timeout', async () => {
    const mockResponse: OpenSharedEntryResponse = {
      server: { id: 'srv-1', name: 'Server 1', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'srv-1' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-1'],
        primaryShareId: 'share-1',
        authorizedAt: Date.now(),
      },
      sessions: [{
        sessionName: 'deck_beta_brain',
        title: 'Beta Session',
        state: 'running',
        agentType: 'codex',
      }],
      subSessions: [],
    };

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => mockResponse,
      text: async () => JSON.stringify(mockResponse),
      headers: new Headers({ 'content-type': 'application/json' }),
    })) as unknown as typeof fetch;

    const res = await openSharedEntry({ kind: 'server', serverId: 'srv-1' }, { timeoutMs: 5000 });
    expect(res.server.id).toBe('srv-1');
    expect(res.sessions[0].sessionName).toBe('deck_beta_brain');
  });

  it('shared open deadline bounds hanging native 401 /me verification', async () => {
    vi.useFakeTimers();
    configureApiKey('isolated-test-key-not-real');
    let firstSignal: AbortSignal | null = null;
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if (String(url).includes('/api/shares/open')) {
        firstSignal = opts.signal;
        return Promise.resolve({ status: 401, ok: false, text: async () => '', headers: new Headers() });
      }
      return new Promise(() => {});
    }));
    let settled = 'pending';
    const promise = openSharedEntry({ kind: 'server', serverId: 'fixture-server' }, { timeoutMs: 30 });
    void promise.then(() => { settled = 'success'; }, (e) => { settled = e.name; });
    await vi.advanceTimersByTimeAsync(2200);
    expect(firstSignal?.aborted).toBe(true);
    expect(settled, 'open must settle at its deadline even when auth verification is hung').toBe('SharedOpenTimeoutError');
    clearApiKey();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shared open deadline bounds hanging cookie 401 refresh coordination', async () => {
    vi.useFakeTimers();
    clearApiKey();
    let firstSignal: AbortSignal | null = null;
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if (String(url).includes('/api/shares/open')) {
        firstSignal = opts.signal;
        return Promise.resolve({ status: 401, ok: false, text: async () => '', headers: new Headers() });
      }
      return new Promise(() => {});
    }));
    let settled = 'pending';
    const promise = openSharedEntry({ kind: 'server', serverId: 'fixture-server' }, { timeoutMs: 30 });
    void promise.then(() => { settled = 'success'; }, (e) => { settled = e.name; });
    await vi.advanceTimersByTimeAsync(2200);
    expect(firstSignal?.aborted).toBe(true);
    expect(settled, 'open must settle at its deadline even when cookie refresh is hung').toBe('SharedOpenTimeoutError');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('audit r2: default deadline includes cold auth telemetry before a dedicated native verifier', async () => {
    vi.useFakeTimers();
    configureApiKey('isolated-fixture-key');
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (String(url).includes('/api/shares/open')) {
        return new Promise((resolve) => setTimeout(() => resolve(new Response('', { status: 401 })), 14990));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }));
    let result = 'pending';
    void openSharedEntry({ kind: 'server', serverId: 'fixture' }).then(() => { result = 'opened'; }, (e) => { result = e.name; });
    await vi.advanceTimersByTimeAsync(15001);
    expect(result, '15s deadline must not wait another cold-telemetry interval').toBe('SharedOpenTimeoutError');
    clearApiKey();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('audit r2: canceled operation cannot expire auth from a late identity-error body', async () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    onAuthExpired(expired);
    const ctrl = new AbortController();
    let release!: (s: string) => void;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 409,
      ok: false,
      headers: new Headers(),
      text: () => new Promise<string>((resolve) => { release = resolve; }),
    })));
    const done = openSharedEntry({ kind: 'server', serverId: 'fixture' }, { signal: ctrl.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeTypeOf('function');
    ctrl.abort(new DOMException('navigation superseded', 'AbortError'));
    release(JSON.stringify({ error: AUTH_IDENTITY_ERRORS.CHANGED }));
    await done;
    expect(expired, 'late body after caller cancel must not clear the newer route/login').not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('audit r2: successful response body wait is also bounded by the open deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: () => new Promise(() => {}),
    })));
    let result = 'pending';
    void openSharedEntry({ kind: 'server', serverId: 'fixture' }, { timeoutMs: 30 }).then(() => { result = 'opened'; }, (e) => { result = e.name; });
    await vi.advanceTimersByTimeAsync(50);
    expect(result, 'headers are not completed shared-open data; body must remain cancelable').toBe('SharedOpenTimeoutError');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('positive control: shared refresh allows Caller B to succeed when concurrent Caller A is canceled', async () => {
    clearApiKey();
    let refreshCalls = 0;
    let resolveRefresh!: (res: Response) => void;
    const refreshPromise = new Promise<Response>((resolve) => { resolveRefresh = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/auth/refresh')) {
        refreshCalls++;
        return refreshPromise;
      }
      if (u.includes('/api/shares/open')) {
        if (refreshCalls === 0) {
          return new Response('', { status: 401 });
        }
        return new Response(JSON.stringify({
          server: { id: 'srv-b', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'server', serverId: 'srv-b' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-b'],
            primaryShareId: 'share-b',
            authorizedAt: Date.now(),
          },
          sessions: [],
          subSessions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));

    const ctrlA = new AbortController();
    const promiseA = openSharedEntry({ kind: 'server', serverId: 'srv-a' }, { signal: ctrlA.signal });
    const promiseB = openSharedEntry({ kind: 'server', serverId: 'srv-b' });

    // Wait until refresh is triggered
    await vi.waitFor(() => expect(refreshCalls).toBe(1));

    // Cancel Caller A while refresh is in flight
    ctrlA.abort(new DOMException('User changed mind', 'AbortError'));
    await expect(promiseA).rejects.toThrow();

    // Now resolve the shared refresh successfully for Caller B
    resolveRefresh(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const resB = await promiseB;
    expect(resB.server.id).toBe('srv-b');
    vi.unstubAllGlobals();
  });

  it('counterexample: hung refresh releases cross-tab Web Lock within execution timeout without logout so later callers succeed', async () => {
    vi.useFakeTimers();
    clearApiKey();
    const expired = vi.fn();
    onAuthExpired(expired);
    let refreshAttempt = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/auth/refresh')) {
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          // Simulates a blackholed socket whose fetch ignores AbortSignal.
          return new Promise<Response>(() => {});
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/api/shares/open')) {
        if (refreshAttempt < 2) {
          return new Response('', { status: 401 });
        }
        return new Response(JSON.stringify({
          server: { id: 'srv-recovered', name: 'Recovered', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'server', serverId: 'srv-recovered' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-rec'],
            primaryShareId: 'share-rec',
            authorizedAt: Date.now(),
          },
          sessions: [],
          subSessions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));

    // Caller 1 triggers hung refresh and times out locally at 30ms.
    let firstErr: unknown = null;
    const p1 = openSharedEntry({ kind: 'server', serverId: 'srv-1' }, { timeoutMs: 30 }).catch((e) => { firstErr = e; });
    await vi.advanceTimersByTimeAsync(50);
    await p1;
    expect(firstErr).toBeInstanceOf(SharedOpenTimeoutError);
    expect(refreshAttempt).toBe(1);

    // Advance past AUTH_REFRESH_EXEC_TIMEOUT_MS (12_000ms < AUTH_COOKIE_LEASE_MS 15_000ms)
    // WITHOUT calling resetRefreshStateForTesting(): the hung refresh must unwind and release the Web Lock.
    await vi.advanceTimersByTimeAsync(12_050);

    const res2 = await openSharedEntry({ kind: 'server', serverId: 'srv-recovered' });
    expect(res2.server.id).toBe('srv-recovered');
    expect(refreshAttempt).toBe(2);
    expect(expired).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('counterexample: Caller A aborted while Web Lock acquisition is pending never blocks Caller B or triggers duplicate refresh', async () => {
    clearApiKey();
    const originalLocksDesc = Object.getOwnPropertyDescriptor(navigator, 'locks');
    const originalLocks = navigator.locks;
    let releaseExternalLock!: () => void;
    const externalLockHeld = originalLocks.request(
      'imcodes-auth-cookie-mutex',
      () => new Promise<void>((resolve) => { releaseExternalLock = resolve; }),
    );
    await vi.waitFor(() => expect(releaseExternalLock).toBeTypeOf('function'));

    let refreshCalls = 0;
    try {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/api/auth/refresh')) {
          refreshCalls += 1;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.includes('/api/shares/open')) {
          if (refreshCalls === 0) {
            return new Response('', { status: 401 });
          }
          return new Response(JSON.stringify({
            server: { id: 'srv-after-abort', name: 'Server B', status: 'online', lastHeartbeatAt: Date.now() },
            target: { kind: 'server', serverId: 'srv-after-abort' },
            coverage: {
              effectiveRole: 'participant',
              historyCutoffAt: 0,
              nextCoverageRecheckAt: null,
              coveringShareIds: ['share-after-abort'],
              primaryShareId: 'share-after-abort',
              authorizedAt: Date.now(),
            },
            sessions: [],
            subSessions: [],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('', { status: 404 });
      }));

      const ctrlA = new AbortController();
      const promiseA = openSharedEntry({ kind: 'server', serverId: 'srv-a' }, { signal: ctrlA.signal });
      const promiseB = openSharedEntry({ kind: 'server', serverId: 'srv-b' });

      // Let both callers hit 401 and queue on the Web Lock before refresh fetch begins.
      await vi.waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
      expect(refreshCalls).toBe(0);

      // Abort Caller A BEFORE the Web Lock is granted, then release the external lock holder.
      ctrlA.abort(new DOMException('Caller A canceled early', 'AbortError'));
      await expect(promiseA).rejects.toThrow();

      releaseExternalLock();
      await externalLockHeld;

      const resB = await promiseB;
      expect(resB.server.id).toBe('srv-after-abort');
      expect(refreshCalls).toBe(1);
    } finally {
      releaseExternalLock?.();
      await externalLockHeld.catch(() => {});
      if (originalLocksDesc) {
        Object.defineProperty(navigator, 'locks', originalLocksDesc);
      }
      vi.unstubAllGlobals();
    }
  });

  it('counterexample: fails closed with 503 without calling /api/auth/refresh or expiring auth when navigator.locks is unavailable', async () => {
    clearApiKey();
    const expired = vi.fn();
    onAuthExpired(expired);
    const originalLocksDesc = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });

    let refreshCalls = 0;
    try {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/api/auth/refresh')) {
          refreshCalls += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.includes('/api/shares/open')) {
          return new Response('', { status: 401 });
        }
        return new Response('', { status: 404 });
      }));

      await expect(
        openSharedEntry({ kind: 'server', serverId: 'srv-no-locks' }),
      ).rejects.toMatchObject({ status: 503, body: 'server_unavailable' });
      expect(refreshCalls).toBe(0);
      expect(expired).not.toHaveBeenCalled();
    } finally {
      if (originalLocksDesc) {
        Object.defineProperty(navigator, 'locks', originalLocksDesc);
      }
      vi.unstubAllGlobals();
    }
  });

  it('counterexample: queued old cookie write before epoch reset never executes after reset and allows new-epoch request to succeed', async () => {
    clearApiKey();
    configure('');
    let oldRefreshStarted = false;
    let newRefreshCalls = 0;
    let oldLogoutCalls = 0;
    let phase: 'old' | 'new' = 'old';

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/auth/refresh')) {
        if (phase === 'old') {
          oldRefreshStarted = true;
          return new Promise<Response>(() => {});
        }
        newRefreshCalls += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/api/auth/logout')) {
        oldLogoutCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/api/shares/open')) {
        if (newRefreshCalls === 0) {
          return new Response('', { status: 401 });
        }
        return new Response(JSON.stringify({
          server: { id: 'srv-new-epoch', name: 'New Epoch', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'server', serverId: 'srv-new-epoch' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['share-new-epoch'],
            primaryShareId: 'share-new-epoch',
            authorizedAt: Date.now(),
          },
          sessions: [],
          subSessions: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));

    // 1. Old refresh holds the mutex + queue.
    const pOldRefresh = refreshSession().catch((e) => e);
    await vi.waitFor(() => expect(oldRefreshStarted).toBe(true));

    // 2. Old cookie-mutating logout queues behind the held refresh in the old epoch.
    const pOldQueuedLogout = apiFetch('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ all: true }),
    }).catch((e) => e);
    await Promise.resolve();
    expect(oldLogoutCalls).toBe(0);

    // 3. Reset epoch while old logout is still queued behind old refresh.
    phase = 'new';
    resetRefreshStateForTesting();

    // 4. New-epoch request starts promptly and succeeds; queued old logout must NEVER fire.
    const newRes = await openSharedEntry({ kind: 'server', serverId: 'srv-new-epoch' });
    expect(newRes.server.id).toBe('srv-new-epoch');
    expect(newRefreshCalls).toBe(1);

    const oldRefreshErr = await pOldRefresh;
    const oldLogoutErr = await pOldQueuedLogout;
    expect(oldRefreshErr).toMatchObject({ status: 503, body: 'auth_cookie_mutex_aborted' });
    expect(oldLogoutErr).toMatchObject({ status: 503, body: 'auth_cookie_mutex_aborted' });
    expect(oldLogoutCalls).toBe(0);

    vi.unstubAllGlobals();
  });

  it('counterexample: already in-flight generic cookie write holds Web Lock until settled and never updates marker or broadcasts after epoch reset', async () => {
    clearApiKey();
    configure('');
    configureExpectedUserId('user-old');
    localStorage.clear();

    const bcSpy = typeof BroadcastChannel !== 'undefined'
      ? vi.spyOn(BroadcastChannel.prototype, 'postMessage')
      : null;

    let oldSwitchInFlight = false;
    let releaseOldSwitch!: () => void;
    let newSwitchRanWhileOldInFlight = false;
    let oldSwitchSettled = false;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/auth/switch-account')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { userId?: string } : {};
        if (body.userId === 'user-old') {
          oldSwitchInFlight = true;
          await new Promise<void>((resolve) => { releaseOldSwitch = resolve; });
          oldSwitchSettled = true;
          return new Response(JSON.stringify({ ok: true, user: { id: 'user-old', username: 'old', displayName: 'Old' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        newSwitchRanWhileOldInFlight = !oldSwitchSettled;
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-new', username: 'new', displayName: 'New' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));

    try {
      // 1. Generic write (switch-account) acquires the Web Lock and pauses mid-HTTP.
      const pOldSwitch = apiFetch('/api/auth/switch-account', {
        method: 'POST',
        body: JSON.stringify({ userId: 'user-old' }),
      }).catch((e) => e);
      await vi.waitFor(() => expect(oldSwitchInFlight).toBe(true));

      // 2. Epoch resets while the non-abortable HTTP mutation is already in flight.
      resetRefreshStateForTesting();

      // 3. New-epoch cookie mutation must serialize behind the still-in-flight old mutation
      // (never running concurrently without the Web Lock).
      const pNewSwitch = apiFetch<{ ok: boolean; user: { id: string } }>('/api/auth/switch-account', {
        method: 'POST',
        body: JSON.stringify({ userId: 'user-new' }),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(newSwitchRanWhileOldInFlight).toBe(false);

      // 4. Complete the old HTTP write: old op must abort cleanly BEFORE updating marker or broadcasting,
      // then the new-epoch mutation acquires the lock and writes 'user-new'.
      releaseOldSwitch();
      const oldResult = await pOldSwitch;
      expect(oldResult).toMatchObject({ status: 503, body: 'auth_cookie_mutex_aborted' });

      const newResult = await pNewSwitch;
      expect(newResult.user.id).toBe('user-new');
      expect(newSwitchRanWhileOldInFlight).toBe(false);
      expect(JSON.parse(localStorage.getItem('imcodes_cookie_active_user_v1') ?? '{}')).toMatchObject({ userId: 'user-new' });
      const accountMsgs = (bcSpy?.mock.calls ?? [])
        .map(([msg]) => msg as { type?: string; userId?: string | null })
        .filter((msg) => msg?.type === 'account-changed');
      expect(accountMsgs.map((m) => m.userId)).toEqual(['user-new']);
    } finally {
      releaseOldSwitch?.();
      bcSpy?.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('counterexample: paused 403 streaming body released with csrf_rejected after epoch reset aborts 503 with zero refresh or logout retry while new op acquires lock cleanly', async () => {
    clearApiKey();
    configure('');
    let oldLogoutCalls = 0;
    let refreshCalls = 0;
    let newSwitchCalls = 0;
    let release403Body!: (text: string) => void;
    let oldBodyPaused = false;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/auth/logout')) {
        oldLogoutCalls += 1;
        return {
          status: 403,
          ok: false,
          headers: new Headers(),
          text: () => {
            oldBodyPaused = true;
            return new Promise<string>((resolve) => { release403Body = resolve; });
          },
        } as unknown as Response;
      }
      if (u.includes('/api/auth/refresh')) {
        refreshCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/api/auth/switch-account')) {
        newSwitchCalls += 1;
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-fresh', username: 'fresh', displayName: 'Fresh' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));

    try {
      // 1. Old logout receives 403 headers and pauses while streaming response body.
      const pOldLogout = apiFetch('/api/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ all: true }),
      }).catch((e) => e);
      await vi.waitFor(() => expect(oldBodyPaused).toBe(true));
      expect(oldLogoutCalls).toBe(1);

      // 2. Reset epoch while 403 body read is pending, and queue a new-epoch operation.
      resetRefreshStateForTesting();
      const pNewSwitch = apiFetch<{ ok: boolean; user: { id: string } }>('/api/auth/switch-account', {
        method: 'POST',
        body: JSON.stringify({ userId: 'user-fresh' }),
      });

      // 3. Release paused 403 body as 'csrf_rejected': must reject 503 auth_cookie_mutex_aborted
      // with ZERO refresh calls and ZERO logout retries, then let new-epoch op succeed.
      release403Body(JSON.stringify({ error: 'csrf_rejected' }));
      const oldErr = await pOldLogout;
      expect(oldErr).toMatchObject({ status: 503, body: 'auth_cookie_mutex_aborted' });
      expect(refreshCalls).toBe(0);
      expect(oldLogoutCalls).toBe(1);

      const newRes = await pNewSwitch;
      expect(newRes.user.id).toBe('user-fresh');
      expect(newSwitchCalls).toBe(1);
    } finally {
      release403Body?.('{"error":"csrf_rejected"}');
      vi.unstubAllGlobals();
    }
  });

  it('counterexample: delayed auth telemetry across epoch reset never invokes fetch for stale cookie write and allows new op to acquire lock', async () => {
    let telemetryCall = 0;
    let telemetryPaused = false;
    let releaseTelemetry!: (val: { bundle: { id: string; version: string } }) => void;

    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios' });
    vi.doMock('@capacitor/app', () => ({
      App: {
        getInfo: async () => ({ version: '1.0.0' }),
      },
    }));
    vi.doMock('@capgo/capacitor-updater', () => ({
      CapacitorUpdater: {
        current: () => {
          telemetryCall += 1;
          if (telemetryCall === 1) {
            telemetryPaused = true;
            return new Promise((resolve) => {
              releaseTelemetry = resolve;
            });
          }
          return Promise.resolve({ bundle: { id: 'builtin', version: '0.0.0' } });
        },
      },
    }));

    let oldLogoutFetchCalls = 0;
    let newSwitchFetchCalls = 0;

    try {
      const freshApi = await import('../src/api.js?delayed-telemetry=1');
      freshApi.clearApiKey();
      freshApi.configure('');

      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/api/auth/logout')) {
          oldLogoutFetchCalls += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.includes('/api/auth/switch-account')) {
          newSwitchFetchCalls += 1;
          return new Response(JSON.stringify({
            ok: true,
            user: { id: 'user-after-telemetry', username: 'fresh', displayName: 'Fresh' },
          }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200 });
      }));

      // 1. Old logout acquires the Web Lock and pauses inside rawFetch awaiting auth telemetry.
      const pOldLogout = freshApi.apiFetch('/api/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ all: true }),
      }).catch((e) => e);
      await vi.waitFor(() => expect(telemetryPaused).toBe(true));
      expect(oldLogoutFetchCalls).toBe(0);

      // 2. Reset epoch while rawFetch is still awaiting telemetry; queue a new-epoch operation.
      freshApi.resetRefreshStateForTesting();
      const pNewSwitch = freshApi.apiFetch<{ ok: boolean; user: { id: string } }>('/api/auth/switch-account', {
        method: 'POST',
        body: JSON.stringify({ userId: 'user-after-telemetry' }),
      });

      // 3. Release telemetry: rawFetch must throw 503 BEFORE calling fetch('/api/auth/logout'),
      // then the new-epoch switch acquires the lock and completes.
      releaseTelemetry({ bundle: { id: 'builtin', version: '0.0.0' } });
      const oldErr = await pOldLogout;
      expect(oldErr).toMatchObject({ status: 503, body: 'auth_cookie_mutex_aborted' });
      expect(oldLogoutFetchCalls).toBe(0);

      const newRes = await pNewSwitch;
      expect(newRes.user.id).toBe('user-after-telemetry');
      expect(newSwitchFetchCalls).toBe(1);
    } finally {
      releaseTelemetry?.({ bundle: { id: 'builtin', version: '0.0.0' } });
      vi.doUnmock('@capacitor/app');
      vi.doUnmock('@capgo/capacitor-updater');
      vi.unstubAllGlobals();
    }
  });

  it('positive control: live request with 409 identity changed properly triggers onAuthExpired', async () => {
    const expired = vi.fn();
    onAuthExpired(expired);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 409,
      ok: false,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: AUTH_IDENTITY_ERRORS.CHANGED }),
    })));
    await expect(openSharedEntry({ kind: 'server', serverId: 'srv-live' })).rejects.toThrow();
    expect(expired).toHaveBeenCalledWith(AUTH_IDENTITY_ERRORS.CHANGED);
    vi.unstubAllGlobals();
  });

  it('positive control: normal successful shared open completes in a single request with no extra polling', async () => {
    let fetchCount = 0;
    const mockResponse: OpenSharedEntryResponse = {
      server: { id: 'srv-direct', name: 'Server Direct', status: 'online', lastHeartbeatAt: Date.now() },
      target: { kind: 'server', serverId: 'srv-direct' },
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-direct'],
        primaryShareId: 'share-direct',
        authorizedAt: Date.now(),
      },
      sessions: [],
      subSessions: [],
    };
    vi.stubGlobal('fetch', vi.fn(async () => {
      fetchCount++;
      return new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const res = await openSharedEntry({ kind: 'server', serverId: 'srv-direct' });
    expect(res.server.id).toBe('srv-direct');
    expect(fetchCount).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe('all 7 locales include openTimeout and openFailed in share.sharedWithMe', () => {
  for (const locale of LOCALES) {
    it(`verifies locale ${locale} has non-empty openTimeout and openFailed`, () => {
      const file = resolve(WEB_ROOT, `src/i18n/locales/${locale}.json`);
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        share?: { sharedWithMe?: Record<string, string> };
      };
      const sharedWithMe = parsed.share?.sharedWithMe;
      expect(sharedWithMe, `${locale}: sharedWithMe missing`).toBeDefined();
      expect(typeof sharedWithMe?.openTimeout, `${locale}: openTimeout must be string`).toBe('string');
      expect(sharedWithMe?.openTimeout?.trim().length, `${locale}: openTimeout must not be empty`).toBeGreaterThan(0);
      expect(typeof sharedWithMe?.openFailed, `${locale}: openFailed must be string`).toBe('string');
      expect(sharedWithMe?.openFailed?.trim().length, `${locale}: openFailed must not be empty`).toBeGreaterThan(0);
    });
  }
});

describe('SharedEntriesPanel UI button state during in-flight open', () => {
  afterEach(() => {
    cleanup();
  });

  const entryZhilan: SharedEntrySummary = {
    id: 'shared-zhilan',
    serverId: 'srv-zhilan',
    serverName: 'Zhilan Server (ai-207)',
    targetLabel: 'Zhilan Workspace',
    role: 'participant',
    status: 'active',
    target: { kind: 'main', serverId: 'srv-zhilan', sessionName: 'deck_zhilan_brain' },
  };

  const entryUniversity: SharedEntrySummary = {
    id: 'shared-university',
    serverId: 'srv-university',
    serverName: 'University Server',
    targetLabel: 'University Workspace',
    role: 'participant',
    status: 'active',
    target: { kind: 'main', serverId: 'srv-university', sessionName: 'deck_uni_brain' },
  };

  it('disables only the pending entry button while keeping other shared entries enabled and clickable', () => {
    const onOpen = vi.fn();
    const onRefresh = vi.fn();

    render(
      <SharedEntriesPanel
        entries={[entryZhilan, entryUniversity]}
        openingEntryId="shared-zhilan"
        onOpen={onOpen}
        onRefresh={onRefresh}
      />,
    );

    const zhilanBtn = screen.getByText('Zhilan Workspace').closest('button')!;
    const universityBtn = screen.getByText('University Workspace').closest('button')!;

    expect(zhilanBtn.disabled).toBe(true);
    expect(universityBtn.disabled).toBe(false);

    // Clicking pending zhilan does not trigger onOpen
    fireEvent.click(zhilanBtn);
    expect(onOpen).not.toHaveBeenCalled();

    // Clicking university triggers onOpen immediately
    fireEvent.click(universityBtn);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(entryUniversity);
  });
});
