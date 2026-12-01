/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * In-memory browser Web Locks implementation serialized across two independent
 * module instances ("Tab 1" and "Tab 2") on the same origin.
 */
function createSharedWebLocks() {
  const tails = new Map<string, Promise<void>>();
  return {
    request: vi.fn(async <T,>(
      name: string,
      optionsOrCallback: { signal?: AbortSignal } | (() => Promise<T>),
      maybeCallback?: () => Promise<T>,
    ): Promise<T> => {
      const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const prev = tails.get(name) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((resolve) => { release = resolve; });
      const next = prev.then(() => mine, () => mine);
      tails.set(name, next);
      let turnedOver = false;
      try {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });
          void prev.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        turnedOver = true;
        return await callback();
      } finally {
        if (!turnedOver) {
          // Acquisition aborted before turn: chain must still advance past our placeholder.
        }
        release();
        if (tails.get(name) === next) tails.delete(name);
      }
    }),
  };
}

class SharedBroadcastChannel {
  static channels = new Map<string, Set<SharedBroadcastChannel>>();
  readonly name: string;
  private readonly listeners = new Set<(event: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    let set = SharedBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      SharedBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  addEventListener(_type: string, fn: (event: MessageEvent) => void): void {
    this.listeners.add(fn);
  }

  removeEventListener(_type: string, fn: (event: MessageEvent) => void): void {
    this.listeners.delete(fn);
  }

  postMessage(data: unknown): void {
    const peers = SharedBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    queueMicrotask(() => {
      for (const peer of peers) {
        if (peer === this) continue;
        const ev = { data } as MessageEvent;
        for (const fn of [...peer.listeners]) fn(ev);
      }
    });
  }

  close(): void {
    SharedBroadcastChannel.channels.get(this.name)?.delete(this);
    this.listeners.clear();
  }
}

describe('P0 #1 cross-tab cookie serialization & account-change propagation', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    sessionStorage.clear();
    SharedBroadcastChannel.channels.clear();
    document.cookie = 'rcc_csrf=csrf-1; path=/';
    vi.stubGlobal('BroadcastChannel', SharedBroadcastChannel);
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: createSharedWebLocks(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('two independent tabs hold same-origin mutex across delayed refresh & switch: switch waits for refresh, and queued stale refresh aborts after switch', async () => {
    // Load two genuinely independent module instances ("Tab 1" and "Tab 2")
    const tab1Api = await import('../src/api.js?tab=1');
    const tab2Api = await import('../src/api.js?tab=2');
    const tab2Multi = await import('../src/api/multi-account.js?tab=2');
    expect(tab1Api).not.toBe(tab2Api);

    tab1Api.configure('http://localhost');
    tab2Api.configure('http://localhost');
    tab1Api.configureExpectedUserId('user-a');
    tab2Api.configureExpectedUserId('user-a');
    tab1Api.syncWebCookieUserMarker('user-a');

    const tab1AccountChanges: Array<string | null> = [];
    const onAccChange = (ev: Event) => {
      tab1AccountChanges.push((ev as CustomEvent<{ userId: string | null }>).detail?.userId ?? null);
    };
    window.addEventListener('imcodes:account-changed', onAccChange);

    // Authoritative browser cookie state on server
    let activeUser = 'user-a';
    const slots: Record<string, string> = { 'user-a': 'r-a-1', 'user-b': 'r-b-1' };
    const timeline: string[] = [];
    let releaseTab1Refresh!: () => void;
    let releaseTab2Switch!: () => void;
    let refreshCallCount = 0;

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
      if (path === '/api/auth/refresh') {
        refreshCallCount += 1;
        timeline.push(`refresh:${activeUser}:start`);
        if (refreshCallCount === 1) {
          await new Promise<void>((r) => { releaseTab1Refresh = r; });
        }
        slots[activeUser] = `${slots[activeUser]}-rot`;
        timeline.push(`refresh:${activeUser}:end`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === '/api/auth/switch-account') {
        const target = String(body?.userId);
        timeline.push(`switch:${target}:start`);
        if (releaseTab2Switch) {
          await new Promise<void>((r) => { releaseTab2Switch = r; });
        }
        activeUser = target;
        slots[target] = `${slots[target]}-switched`;
        timeline.push(`switch:${target}:end`);
        return new Response(JSON.stringify({ ok: true, user: { id: target, username: target, displayName: target } }), { status: 200 });
      }
      if (path === '/api/auth/user/me') {
        return new Response(JSON.stringify({ id: activeUser }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    // Scenario A: Tab 1 starts delayed refresh on user-a; Tab 2 concurrently switches to user-b.
    // Tab 2 must WAIT inside cross-tab mutex until Tab 1 finishes updating cookies!
    const t1Refresh = tab1Api.refreshSession();
    await vi.waitFor(() => expect(timeline).toEqual(['refresh:user-a:start']));
    const t2Switch = tab2Multi.switchAuthAccount('user-b');
    await Promise.resolve();
    expect(timeline).toEqual(['refresh:user-a:start']); // Tab 2 strictly serialized behind Tab 1!

    releaseTab1Refresh();
    expect(await t1Refresh).toBe(true);
    await t2Switch;

    expect(timeline).toEqual([
      'refresh:user-a:start',
      'refresh:user-a:end',
      'switch:user-b:start',
      'switch:user-b:end',
    ]);
    expect(activeUser).toBe('user-b');
    expect(slots['user-a']).toBe('r-a-1-rot');
    expect(slots['user-b']).toBe('r-b-1-switched');
    expect(tab1AccountChanges).toContain('user-b');

    // Scenario B: Tab 2 starts switch -> user-c first (holding cross-tab mutex);
    // Tab 1 queues a refresh while still expecting user-a. Once Tab 2 finishes switch,
    // Tab 1 acquires the lock, detects cookie user changed -> user-c, and ABORTS without calling /api/auth/refresh!
    timeline.length = 0;
    const prevRefreshCount = refreshCallCount;
    tab1Api.configureExpectedUserId('user-a');
    releaseTab2Switch = () => {};
    let unlockSwitchB!: () => void;
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/auth/switch-account') {
        timeline.push('switch-c:start');
        await new Promise<void>((r) => { unlockSwitchB = r; });
        activeUser = 'user-c';
        slots['user-c'] = 'r-c-1-switched';
        timeline.push('switch-c:end');
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-c', username: 'carol', displayName: 'Carol' } }), { status: 200 });
      }
      return origFetch(input, init);
    });

    const t2SwitchC = tab2Multi.switchAuthAccount('user-c');
    await vi.waitFor(() => expect(timeline).toEqual(['switch-c:start']));
    const t1StaleRefresh = tab1Api.refreshSession();
    await Promise.resolve();

    unlockSwitchB();
    await t2SwitchC;
    const staleRefreshResult = await t1StaleRefresh;

    expect(staleRefreshResult).toBe(false);
    expect(refreshCallCount).toBe(prevRefreshCount); // NEVER sent /api/auth/refresh!
    expect(activeUser).toBe('user-c');
    expect(slots['user-a']).toBe('r-a-1-rot');
    expect(slots['user-c']).toBe('r-c-1-switched');

    window.removeEventListener('imcodes:account-changed', onAccChange);
  });

  it('serializes web login, register, password change, and OAuth landing while notifying sibling tabs to clean up A; CSRF retry inside locked cookie op does not deadlock', async () => {
    const tab1Api = await import('../src/api.js?tab=a');
    const tab2Api = await import('../src/api.js?tab=b');
    const tab2Multi = await import('../src/api/multi-account.js?tab=b');

    tab1Api.configure('http://localhost');
    tab2Api.configure('http://localhost');
    tab1Api.configureExpectedUserId('user-a');
    tab2Api.configureExpectedUserId('user-a');
    tab1Api.syncWebCookieUserMarker('user-a');

    const tab1Events: Array<string | null> = [];
    const listener = (ev: Event) => {
      tab1Events.push((ev as CustomEvent<{ userId: string | null }>).detail?.userId ?? null);
    };
    window.addEventListener('imcodes:account-changed', listener);

    let csrfAttempt = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/auth/switch-account') {
        csrfAttempt += 1;
        if (csrfAttempt === 1) {
          return new Response(JSON.stringify({ error: 'csrf_rejected' }), { status: 403 });
        }
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-b', username: 'bob', displayName: 'Bob' } }), { status: 200 });
      }
      if (path === '/api/auth/refresh') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === '/api/auth/password/login') {
        return new Response(JSON.stringify({ ok: true, userId: 'user-d' }), { status: 200 });
      }
      if (path === '/api/auth/password/register') {
        return new Response(JSON.stringify({ ok: true, userId: 'user-e' }), { status: 200 });
      }
      if (path === '/api/auth/password/change') {
        return new Response(JSON.stringify({ ok: true, userId: 'user-f' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    // 1. CSRF retry inside locked /switch-account must complete inline without deadlocking
    const switched = await tab2Multi.switchAuthAccount('user-b');
    expect(switched.user.id).toBe('user-b');
    await vi.waitFor(() => expect(tab1Events).toContain('user-b'));

    // 2. Web password login, register, and password change notify Tab 1
    await tab2Api.passwordLogin('dave', 'pass-1', false);
    await vi.waitFor(() => expect(tab1Events).toContain('user-d'));

    await tab2Api.passwordRegister('eve', 'pass-2', 'Eve', false);
    await vi.waitFor(() => expect(tab1Events).toContain('user-e'));

    await tab2Api.passwordChange('old', 'NewPass1!', { native: false });
    await vi.waitFor(() => expect(tab1Events).toContain('user-f'));

    // 3. OAuth callback landing in Tab 2 syncs cookie marker & notifies Tab 1
    tab2Multi.syncWebCookieUserMarker('user-oauth', { broadcastIfChanged: true });
    await vi.waitFor(() => expect(tab1Events).toContain('user-oauth'));

    window.removeEventListener('imcodes:account-changed', listener);
  });

  it('works cleanly with localStorage lease fallback when navigator.locks is unavailable', async () => {
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
    const tab1Api = await import('../src/api.js?fallback=1');
    const tab2Multi = await import('../src/api/multi-account.js?fallback=2');
    tab1Api.configure('http://localhost');

    const order: string[] = [];
    let releaseRefresh!: () => void;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/auth/refresh') {
        order.push('refresh:start');
        await new Promise<void>((r) => { releaseRefresh = r; });
        order.push('refresh:end');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === '/api/auth/switch-account') {
        order.push('switch');
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-b', username: 'bob', displayName: 'Bob' } }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const p1 = tab1Api.refreshSession();
    await vi.waitFor(() => expect(order).toEqual(['refresh:start']));
    const p2 = tab2Multi.switchAuthAccount('user-b');
    await Promise.resolve();
    expect(order).toEqual(['refresh:start']);
    releaseRefresh();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['refresh:start', 'refresh:end', 'switch']);
  });

  it('fails closed with 503 when Web Locks or localStorage mutex times out or storage errors, and retries cleanly once released', async () => {
    const tab1Api = await import('../src/api.js?timeout=1');
    const tab2Api = await import('../src/api.js');
    const tab2Multi = await import('../src/api/multi-account.js?timeout=2');
    tab1Api.configure('http://localhost');
    tab2Api.configure('http://localhost');
    tab1Api.configureExpectedUserId('user-a');
    tab2Api.configureExpectedUserId('user-a');
    tab1Api.syncWebCookieUserMarker('user-a');
    tab2Api.setAuthCookieLockWaitMsForTesting(50);

    let releaseSlowRefresh!: () => void;
    let switchCalledWhileLocked = false;
    let refreshLocked = false;

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/auth/refresh') {
        refreshLocked = true;
        await new Promise<void>((r) => { releaseSlowRefresh = r; });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (path === '/api/auth/switch-account') {
        switchCalledWhileLocked = !refreshFinished;
        return new Response(JSON.stringify({ ok: true, user: { id: 'user-b', username: 'bob', displayName: 'Bob' } }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    let refreshFinished = false;

    const pRefresh = tab1Api.refreshSession().finally(() => { refreshFinished = true; });
    await vi.waitFor(() => expect(refreshLocked).toBe(true));

    // 1. Web Locks wait timeout MUST fail closed (503) and NEVER call /api/auth/switch-account unlocked.
    const err = await tab2Multi.switchAuthAccount('user-b').catch((e) => e);
    expect(err).toMatchObject({ status: 503 });
    expect(switchCalledWhileLocked).toBe(false);

    releaseSlowRefresh();
    await pRefresh;

    // 2. Retry succeeds once lock is free.
    const retried = await tab2Multi.switchAuthAccount('user-b');
    expect(retried.user.id).toBe('user-b');

    // 3. Same fail-closed guarantee for localStorage fallback on timeout and SecurityError.
    vi.resetModules();
    localStorage.clear();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
    const fbTab1 = await import('../src/api.js?ls-timeout=1');
    const fbTab2 = await import('../src/api.js');
    const fbMulti2 = await import('../src/api/multi-account.js?ls-timeout=2');
    fbTab1.configure('http://localhost');
    fbTab2.configure('http://localhost');
    fbTab1.syncWebCookieUserMarker('user-a');
    fbTab2.setAuthCookieLockWaitMsForTesting(50);

    refreshLocked = false;
    refreshFinished = false;
    switchCalledWhileLocked = false;
    const pFbRefresh = fbTab1.refreshSession().finally(() => { refreshFinished = true; });
    await vi.waitFor(() => expect(refreshLocked).toBe(true));

    const fbErr = await fbMulti2.switchAuthAccount('user-b').catch((e) => e);
    expect(fbErr).toMatchObject({ status: 503 });
    expect(switchCalledWhileLocked).toBe(false);

    releaseSlowRefresh();
    await pFbRefresh;
    expect((await fbMulti2.switchAuthAccount('user-b')).user.id).toBe('user-b');

    // Storage access throw fails closed (never falls through unlocked).
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const secErr = await fbMulti2.switchAuthAccount('user-b').catch((e) => e);
    expect(secErr).toMatchObject({ status: 503 });
    getItemSpy.mockRestore();
  });
});
