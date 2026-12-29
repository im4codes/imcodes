import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPcAppShell, type ShellWindowLike } from '../src/shell.js';
import { WELCOME_SUBMIT_ORIGIN } from '../src/server-prompt.js';
import {
  buildRecoveryDataUrl,
  createPcAppWindowRecovery,
  GPU_PROBE_TIMEOUT_MS,
  HEALTHY_RESET_MS,
  LOAD_FAIL_BUNDLE_FALLBACK_DELAY_MS,
  LOAD_FAIL_MAX_AUTO_RETRIES,
  LOAD_FAIL_RETRY_DELAYS_MS,
  RECOVERY_RELOAD_PATH,
  RECOVERY_SERVERS_PATH,
  RENDERER_CRASH_MAX_AUTO_RELOADS,
  RENDERER_CRASH_RETRY_DELAYS_MS,
  RENDERER_CRASH_WINDOW_MS,
  type RecoveryTimerHandle,
  type RecoveryWindowLike,
} from '../src/window-recovery.js';

function createFakeTimers() {
  let now = 1_000_000;
  let nextId = 1;
  const tasks = new Map<number, { at: number; cb: () => void; unrefed: boolean }>();

  const setTimeoutImpl = (cb: () => void, ms: number): RecoveryTimerHandle => {
    const id = nextId++;
    const entry = { at: now + ms, cb, unrefed: false };
    tasks.set(id, entry);
    return {
      __id: id,
      unref: () => {
        entry.unrefed = true;
      },
    } as unknown as RecoveryTimerHandle;
  };

  const clearTimeoutImpl = (handle: RecoveryTimerHandle) => {
    const id = (handle as unknown as { __id?: number })?.__id;
    if (typeof id === 'number') tasks.delete(id);
  };

  const advanceBy = (ms: number) => {
    const target = now + ms;
    while (true) {
      let next: { id: number; at: number; cb: () => void } | null = null;
      for (const [id, entry] of tasks.entries()) {
        if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && id < next.id))) {
          next = { id, at: entry.at, cb: entry.cb };
        }
      }
      if (!next) break;
      now = next.at;
      tasks.delete(next.id);
      next.cb();
    }
    now = target;
  };

  return {
    now: () => now,
    setTimeoutImpl,
    clearTimeoutImpl,
    advanceBy,
    pendingCount: () => tasks.size,
  };
}

function createFakeRecoveryWindow(initialUrl = 'https://app.im.codes/chat?s=1') {
  let url = initialUrl;
  let destroyed = false;
  let crashed = false;
  const loadURL = vi.fn(async (next: string) => {
    url = next;
  });
  const reload = vi.fn(() => {});
  const reloadIgnoringCache = vi.fn(() => {});
  const invalidate = vi.fn(() => {});
  const executeJavaScript = vi.fn(async () => 'complete');

  const win: RecoveryWindowLike = {
    isDestroyed: () => destroyed,
    loadURL,
    webContents: {
      getURL: () => url,
      reload,
      reloadIgnoringCache,
      isCrashed: () => crashed,
      invalidate,
      executeJavaScript,
    },
  };

  return {
    win,
    setUrl: (next: string) => {
      url = next;
    },
    setDestroyed: (next: boolean) => {
      destroyed = next;
    },
    setCrashed: (next: boolean) => {
      crashed = next;
    },
    loadURL,
    reload,
    reloadIgnoringCache,
    invalidate,
    executeJavaScript,
  };
}

describe('buildRecoveryDataUrl', () => {
  it('enforces strict CSP, escapes dynamic text, and embeds recovery action links', () => {
    const dataUrl = buildRecoveryDataUrl({
      locale: 'zh-CN',
      kind: 'crashed',
      origin: 'https://app.im.codes/<script>alert(1)</script>',
      detail: 'oom <img src=x onerror=alert(1)>',
      theme: 'dark',
    });
    expect(dataUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    const html = decodeURIComponent(dataUrl.slice('data:text/html;charset=utf-8,'.length));
    expect(html).toContain("content=\"default-src 'none'; style-src 'unsafe-inline';\"");
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
    expect(html).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}`);
    expect(html).toContain('渲染进程异常退出');
  });

  it('supports light theme and load-failed copy', () => {
    const dataUrl = buildRecoveryDataUrl({
      locale: 'en',
      kind: 'load-failed',
      origin: 'https://app.im.codes',
      detail: 'ERR_CONNECTION_REFUSED (-102)',
      theme: 'light',
    });
    const html = decodeURIComponent(dataUrl.slice('data:text/html;charset=utf-8,'.length));
    expect(html).toContain('Unable to load server');
    expect(html).toContain('#f8fafc');
    expect(html).toContain('ERR_CONNECTION_REFUSED (-102)');
  });
});

describe('createPcAppWindowRecovery', () => {
  it('auto-reloads on render-process-gone (oom/crashed/killed/undefined), ignores clean-exit, and restores lastKnownTrustedUrl', () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('https://app.im.codes/chat?session=main');
    const activeOrigin = 'https://app.im.codes';
    const loadWelcomeScreen = vi.fn();
    const setBypass = vi.fn();

    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => activeOrigin,
      currentTrustedOrigin: () => activeOrigin,
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen,
      setBypassLocalBundleOnce: setBypass,
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    recovery.noteNavigation();
    expect(recovery.getLastKnownTrustedUrl()).toBe('https://app.im.codes/chat?session=main');

    // clean-exit does NOT schedule a reload
    recovery.onRenderProcessGone({ reason: 'clean-exit', exitCode: 0 });
    timers.advanceBy(10_000);
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.loadURL).not.toHaveBeenCalled();

    // oom with empty URL navigates to lastKnownTrustedUrl after 300ms
    fake.setUrl('');
    recovery.onRenderProcessGone({ reason: 'oom', exitCode: -536870904 });
    expect(fake.loadURL).not.toHaveBeenCalled(); // scheduled, not synchronous
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[0] - 1);
    expect(fake.loadURL).not.toHaveBeenCalled();
    timers.advanceBy(1);
    expect(fake.loadURL).toHaveBeenCalledWith('https://app.im.codes/chat?session=main');

    // Crash #2 (undefined details, same-origin URL) calls reload()
    fake.setUrl('https://app.im.codes/chat?session=main');
    recovery.onRenderProcessGone(undefined);
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[1]);
    expect(fake.reload).toHaveBeenCalledTimes(1);

    // Crash #3 still auto-reloads
    recovery.onRenderProcessGone({ reason: 'killed' });
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[2]);
    expect(fake.reload).toHaveBeenCalledTimes(2);

    // Crash #4 inside 60s trips circuit breaker and loads recovery data URL
    recovery.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    expect(recovery.isRecoveryPageActive()).toBe(true);
    expect(recovery.getRecoveryTargetUrl()).toBe('https://app.im.codes/chat?session=main');
    expect(fake.loadURL).toHaveBeenCalledTimes(2);
    expect(fake.loadURL.mock.calls[1]?.[0]).toMatch(/^data:text\/html;charset=utf-8,/);

    recovery.dispose();
  });

  it('reloads welcome screen when render-process-gone happens with activeOrigin=null', () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('data:text/html,welcome');
    const loadWelcomeScreen = vi.fn();

    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => null,
      currentTrustedOrigin: () => null,
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen,
      setBypassLocalBundleOnce: vi.fn(),
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    recovery.onRenderProcessGone({ reason: 'oom' });
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[0]);
    expect(loadWelcomeScreen).toHaveBeenCalledTimes(1);
    recovery.dispose();
  });

  it('does NOT reset crash counter before HEALTHY_RESET_MS, and resets after staying healthy', () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('https://app.im.codes/');
    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => 'https://app.im.codes',
      currentTrustedOrigin: () => 'https://app.im.codes',
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen: vi.fn(),
      setBypassLocalBundleOnce: vi.fn(),
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    // 3 crash-on-load cycles (did-finish-load followed by crash 500ms later)
    for (let i = 0; i < RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      recovery.onRenderProcessGone({ reason: 'oom' });
      timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[i]!);
      recovery.onDidFinishLoad();
      timers.advanceBy(500);
    }
    // 4th crash still trips circuit breaker because stability window was never met
    recovery.onRenderProcessGone({ reason: 'oom' });
    expect(recovery.isRecoveryPageActive()).toBe(true);

    // Explicit reset + wait past HEALTHY_RESET_MS resets budget
    recovery.onExplicitNavigationOrReload();
    recovery.onRenderProcessGone({ reason: 'oom' });
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[0]);
    recovery.onDidFinishLoad();
    timers.advanceBy(HEALTHY_RESET_MS);

    // 3 more crashes inside 60s should all auto-reload (counter was reset)
    for (let i = 0; i < RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      recovery.onRenderProcessGone({ reason: 'oom' });
      expect(recovery.isRecoveryPageActive()).toBe(false);
      timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[i]!);
    }
    // And sliding window expiry also resets
    timers.advanceBy(RENDERER_CRASH_WINDOW_MS + 1);
    recovery.onRenderProcessGone({ reason: 'oom' });
    expect(recovery.isRecoveryPageActive()).toBe(false);
    recovery.dispose();
  });

  it('handles did-fail-load with filtering, fast OTA bundle fallback, backoff, and never reloads chrome-error://', () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('https://app.im.codes/home');
    const setBypass = vi.fn();

    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => 'https://app.im.codes',
      currentTrustedOrigin: () => 'https://app.im.codes',
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen: vi.fn(),
      setBypassLocalBundleOnce: setBypass,
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });
    recovery.noteNavigation();

    // Ignored: ERR_ABORTED, subframe, mismatched origin
    recovery.onDidFailLoad({ errorCode: -3, validatedURL: 'https://app.im.codes/', isMainFrame: true, invalidatedActiveBundle: false });
    recovery.onDidFailLoad({ errorCode: -2, validatedURL: 'https://app.im.codes/sub', isMainFrame: false, invalidatedActiveBundle: false });
    recovery.onDidFailLoad({ errorCode: -2, validatedURL: 'https://other.example/', isMainFrame: true, invalidatedActiveBundle: false });
    timers.advanceBy(20_000);
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.reloadIgnoringCache).not.toHaveBeenCalled();
    expect(fake.loadURL).not.toHaveBeenCalled();
    expect(setBypass).not.toHaveBeenCalled();

    // First failure with invalidatedActiveBundle -> fast 300ms fallback + bypassLocalBundleOnce + reloadIgnoringCache
    recovery.onDidFailLoad({ errorCode: -2, errorDescription: 'ERR_FAILED', validatedURL: 'https://app.im.codes/', isMainFrame: true, invalidatedActiveBundle: true });
    expect(setBypass).not.toHaveBeenCalled();
    timers.advanceBy(LOAD_FAIL_BUNDLE_FALLBACK_DELAY_MS);
    expect(setBypass).toHaveBeenCalledWith(true);
    expect(fake.reloadIgnoringCache).toHaveBeenCalledTimes(1);

    // Next failures on chrome-error:// navigate to lastKnownTrustedUrl instead of reloading chrome-error://
    for (let i = 2; i <= LOAD_FAIL_MAX_AUTO_RETRIES; i += 1) {
      fake.setUrl('chrome-error://chromewebdata/');
      recovery.onDidFailLoad({ errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED', validatedURL: 'https://app.im.codes/', isMainFrame: true, invalidatedActiveBundle: false });
      timers.advanceBy(LOAD_FAIL_RETRY_DELAYS_MS[i - 1]!);
    }
    expect(fake.loadURL).toHaveBeenCalledTimes(LOAD_FAIL_MAX_AUTO_RETRIES - 1);
    for (const call of fake.loadURL.mock.calls) {
      expect(call[0]).toBe('https://app.im.codes/home');
    }

    // Budget exhausted -> loads recovery data page
    recovery.onDidFailLoad({ errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED', validatedURL: 'https://app.im.codes/', isMainFrame: true, invalidatedActiveBundle: false });
    expect(recovery.isRecoveryPageActive()).toBe(true);
    expect(fake.loadURL.mock.calls.at(-1)?.[0]).toMatch(/^data:text\/html;charset=utf-8,/);
    recovery.dispose();
  });

  it('handles gpu-gone probe (healthy vs timeout), power-resume/screen-unlock, and cancels timers on close/dispose/reload', async () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('https://app.im.codes/');
    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => 'https://app.im.codes',
      currentTrustedOrigin: () => 'https://app.im.codes',
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen: vi.fn(),
      setBypassLocalBundleOnce: vi.fn(),
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    // Healthy GPU probe invalidates but does NOT reload
    await recovery.recoverMainWindowIfNeeded('gpu-gone', 'crashed');
    expect(fake.invalidate).toHaveBeenCalledTimes(1);
    timers.advanceBy(5_000);
    expect(fake.reload).not.toHaveBeenCalled();

    // Hung GPU probe triggers bounded reload after GPU_PROBE_TIMEOUT_MS
    fake.executeJavaScript.mockImplementationOnce(() => new Promise(() => {}));
    const hungPromise = recovery.recoverMainWindowIfNeeded('gpu-gone', 'crashed');
    timers.advanceBy(GPU_PROBE_TIMEOUT_MS);
    await hungPromise;
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[0]);
    expect(fake.reload).toHaveBeenCalledTimes(1);

    // power-resume with crashed renderer triggers immediate recovery scheduling
    fake.setCrashed(true);
    await recovery.recoverMainWindowIfNeeded('power-resume');
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[1]);
    expect(fake.reload).toHaveBeenCalledTimes(2);

    // screen-unlock invalidates healthy renderer without reloading
    // (power-resume with crashed renderer returned early to onRenderProcessGone without invalidate)
    fake.setCrashed(false);
    await recovery.recoverMainWindowIfNeeded('screen-unlock');
    expect(fake.invalidate).toHaveBeenCalledTimes(3);
    timers.advanceBy(5_000);
    expect(fake.reload).toHaveBeenCalledTimes(2);

    // Pending timer cancelled on explicit reload, window close, and dispose
    recovery.onRenderProcessGone({ reason: 'oom' });
    expect(timers.pendingCount()).toBe(1);
    recovery.onExplicitNavigationOrReload();
    expect(timers.pendingCount()).toBe(0);

    recovery.onRenderProcessGone({ reason: 'oom' });
    expect(timers.pendingCount()).toBe(1);
    recovery.onWindowClosed();
    expect(timers.pendingCount()).toBe(0);

    recovery.onRenderProcessGone({ reason: 'oom' });
    recovery.dispose();
    expect(timers.pendingCount()).toBe(0);
    timers.advanceBy(60_000);
    expect(fake.reload).toHaveBeenCalledTimes(2);
  });

  it('does not let a late stale GPU probe cancel the newer probe timeout', async () => {
    const timers = createFakeTimers();
    const fake = createFakeRecoveryWindow('https://app.im.codes/');
    const recovery = createPcAppWindowRecovery({
      getWindow: () => fake.win,
      getActiveOrigin: () => 'https://app.im.codes',
      currentTrustedOrigin: () => 'https://app.im.codes',
      getLocale: () => 'en',
      getTheme: () => 'dark',
      loadWelcomeScreen: vi.fn(),
      setBypassLocalBundleOnce: vi.fn(),
      now: timers.now,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    let resolveProbeA!: (value: string) => void;
    fake.executeJavaScript
      .mockImplementationOnce(() => new Promise<string>((resolve) => {
        resolveProbeA = resolve;
      }))
      .mockImplementationOnce(() => new Promise<string>(() => {}));

    const probeAPromise = recovery.recoverMainWindowIfNeeded('gpu-gone', 'crashed');
    const probeBPromise = recovery.recoverMainWindowIfNeeded('gpu-gone', 'crashed');

    // Probe A resolves cleanly once superseded by Probe B
    await probeAPromise;
    expect(timers.pendingCount()).toBe(1);

    // Late resolution of Probe A must NOT cancel Probe B's timeout
    resolveProbeA('complete');
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.pendingCount()).toBe(1);

    // Probe B times out after GPU_PROBE_TIMEOUT_MS and schedules recovery reload
    timers.advanceBy(GPU_PROBE_TIMEOUT_MS);
    await probeBPromise;
    expect(fake.reload).not.toHaveBeenCalled();
    timers.advanceBy(RENDERER_CRASH_RETRY_DELAYS_MS[0]);
    expect(fake.reload).toHaveBeenCalledTimes(1);

    recovery.dispose();
  });
});

describe('createPcAppShell window recovery integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-recovery-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('wires render-process-gone, recovery links (data: only), and rejects remote /recover-* navigation', async () => {
    const wcEmitter = new EventEmitter();
    const winEmitter = new EventEmitter();
    let currentUrl = 'data:text/html,welcome';
    let destroyed = false;
    const loadedUrls: string[] = [];
    const reloadSpy = vi.fn();

    const win: ShellWindowLike = {
      on: (event, listener) => winEmitter.on(event, listener),
      isDestroyed: () => destroyed,
      loadURL: async (url: string) => {
        currentUrl = url;
        loadedUrls.push(url);
      },
      webContents: {
        getURL: () => currentUrl,
        reload: reloadSpy,
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => wcEmitter.on(event, listener),
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          on: vi.fn(),
        },
        setWindowOpenHandler: vi.fn(),
        invalidate: vi.fn(),
        isCrashed: () => false,
      },
    } as unknown as ShellWindowLike;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tmpDir,
      welcomeLocale: 'en',
      createMainWindow: () => win,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      detectLocalBoundServer: () => null,
    });

    await shell.ensureWindow();
    const origin = await shell.addAndSelectServer('https://app.im.codes');
    expect(origin).toBe('https://app.im.codes');
    expect(currentUrl).toBe('https://app.im.codes');

    // Remote origin trying /recover-servers MUST be ignored (no welcome page load)
    const preventRemote = vi.fn();
    const beforeRemoteCount = loadedUrls.length;
    wcEmitter.emit('will-navigate', { preventDefault: preventRemote }, `${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}`);
    await vi.advanceTimersByTimeAsync(100);
    expect(preventRemote).toHaveBeenCalled();
    expect(loadedUrls.length).toBe(beforeRemoteCount);

    // 4 consecutive crashes trigger auto-reloads #1-#3 then recovery data URL
    for (let i = 0; i < RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      wcEmitter.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[i]!);
    }
    expect(reloadSpy).toHaveBeenCalledTimes(RENDERER_CRASH_MAX_AUTO_RELOADS);

    wcEmitter.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 });
    expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(shell.controller.currentTrustedOrigin()).toBeNull(); // fail-closed: zero IPC trust on recovery page

    // Clicking /recover-reload on the recovery data: page reloads saved server
    const preventReload = vi.fn();
    wcEmitter.emit('will-navigate', { preventDefault: preventReload }, `${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
    await vi.advanceTimersByTimeAsync(50);
    expect(preventReload).toHaveBeenCalled();
    expect(currentUrl).toBe('https://app.im.codes');

    // Trip again and click /recover-servers -> opens welcome picker
    for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
    }
    expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    wcEmitter.emit('will-navigate', { preventDefault: vi.fn() }, `${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}`);
    await vi.advanceTimersByTimeAsync(50);
    expect(shell.controller.getActiveOrigin()).toBeNull();
    expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);

    // Closed clears pending recovery timers without touching destroyed window
    wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
    destroyed = true;
    winEmitter.emit('closed');
    await vi.advanceTimersByTimeAsync(10_000);
    await shell.dispose();
  });

  it('trips welcome screen recovery page after 3 auto-reloads on consecutive crashes', async () => {
    const wcEmitter = new EventEmitter();
    const winEmitter = new EventEmitter();
    let currentUrl = '';
    const loadedUrls: string[] = [];

    const win: ShellWindowLike = {
      on: (event, listener) => winEmitter.on(event, listener),
      isDestroyed: () => false,
      loadURL: async (url: string) => {
        currentUrl = url;
        loadedUrls.push(url);
      },
      webContents: {
        getURL: () => currentUrl,
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => wcEmitter.on(event, listener),
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          on: vi.fn(),
        },
        setWindowOpenHandler: vi.fn(),
      },
    } as unknown as ShellWindowLike;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tmpDir,
      welcomeLocale: 'en',
      createMainWindow: () => win,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      detectLocalBoundServer: () => null,
    });

    await shell.ensureWindow();
    expect(shell.controller.getActiveOrigin()).toBeNull();
    const initialLoads = loadedUrls.length;
    expect(initialLoads).toBe(1);

    // 3 crash-on-load cycles (< HEALTHY_RESET_MS) auto-reload the welcome screen 3 times
    for (let i = 0; i < RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      wcEmitter.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[i]!);
      expect(loadedUrls.length).toBe(initialLoads + i + 1);
      const html = decodeURIComponent(currentUrl.slice('data:text/html;charset=utf-8,'.length));
      expect(html).not.toContain(RECOVERY_RELOAD_PATH);
      wcEmitter.emit('did-finish-load');
      await vi.advanceTimersByTimeAsync(500);
    }

    // 4th crash inside 60s MUST trip the circuit breaker and render the recovery page
    wcEmitter.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 });
    await vi.advanceTimersByTimeAsync(100);
    expect(loadedUrls.length).toBe(initialLoads + RENDERER_CRASH_MAX_AUTO_RELOADS + 1);
    const recoveryHtml = decodeURIComponent(currentUrl.slice('data:text/html;charset=utf-8,'.length));
    expect(recoveryHtml).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
    expect(recoveryHtml).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}`);

    await shell.dispose();
  });

  it('recovers from recovery page via menu Reload and Force Reload while keeping normal-server reload unchanged', async () => {
    const wcEmitter = new EventEmitter();
    const winEmitter = new EventEmitter();
    let currentUrl = 'data:text/html,welcome';
    let lastMenuTemplate: Array<{ submenu?: Array<{ id?: string; click?: () => void }> }> = [];
    const reloadSpy = vi.fn();
    const reloadIgnoringCacheSpy = vi.fn();

    const findMenuClick = (id: string): (() => void) => {
      for (const group of lastMenuTemplate) {
        const item = group.submenu?.find((entry) => entry.id === id);
        if (item?.click) return item.click;
      }
      throw new Error(`menu item not found: ${id}`);
    };

    const win: ShellWindowLike = {
      on: (event, listener) => winEmitter.on(event, listener),
      isDestroyed: () => false,
      loadURL: async (url: string) => {
        currentUrl = url;
      },
      webContents: {
        getURL: () => currentUrl,
        reload: reloadSpy,
        reloadIgnoringCache: reloadIgnoringCacheSpy,
        toggleDevTools: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => wcEmitter.on(event, listener),
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          on: vi.fn(),
        },
        setWindowOpenHandler: vi.fn(),
      },
    } as unknown as ShellWindowLike;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tmpDir,
      welcomeLocale: 'en',
      createMainWindow: () => win,
      setApplicationMenu: (template) => {
        lastMenuTemplate = template as typeof lastMenuTemplate;
      },
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      detectLocalBoundServer: () => null,
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://app.im.codes');
    expect(currentUrl).toBe('https://app.im.codes');

    // On a healthy server, menu Reload / Force Reload still use webContents.reload / reloadIgnoringCache
    findMenuClick('view:reload')();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    findMenuClick('view:force-reload')();
    expect(reloadIgnoringCacheSpy).toHaveBeenCalledTimes(1);

    // Trip recovery page (4 consecutive crashes)
    for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
    }
    expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    reloadSpy.mockClear();
    reloadIgnoringCacheSpy.mockClear();

    // Menu Reload (Cmd+R) leaves data: recovery page and navigates back to saved server
    findMenuClick('view:reload')();
    await vi.advanceTimersByTimeAsync(50);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(currentUrl).toBe('https://app.im.codes');

    // Trip again and invoke menu Force Reload (Cmd+Shift+R)
    for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
      wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
    }
    expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    findMenuClick('view:force-reload')();
    await vi.advanceTimersByTimeAsync(50);
    expect(reloadIgnoringCacheSpy).not.toHaveBeenCalled();
    expect(currentUrl).toBe('https://app.im.codes');

    await shell.dispose();
  });

  it('keeps retry target and emits zero unhandled rejections when recovery reload fails offline (root and path URLs, with/without did-fail-load, stale switch ignored)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const wcEmitter = new EventEmitter();
      const winEmitter = new EventEmitter();
      let currentUrl = 'data:text/html,welcome';
      let offline = false;
      let emitDidFailLoadOnOffline = true;
      let lastMenuTemplate: Array<{ submenu?: Array<{ id?: string; click?: () => void }> }> = [];
      let rejectDeferred: ((err: Error) => void) | null = null;
      const serverLoadAttempts: string[] = [];

      const findMenuClick = (id: string): (() => void) => {
        for (const group of lastMenuTemplate) {
          const item = group.submenu?.find((entry) => entry.id === id);
          if (item?.click) return item.click;
        }
        throw new Error(`menu item not found: ${id}`);
      };

      const win: ShellWindowLike = {
        on: (event, listener) => winEmitter.on(event, listener),
        isDestroyed: () => false,
        loadURL: async (url: string) => {
          if (!url.startsWith('data:')) {
            serverLoadAttempts.push(url);
            if (rejectDeferred) {
              return await new Promise<void>((_resolve, reject) => {
                rejectDeferred = reject;
              });
            }
            if (offline) {
              currentUrl = 'chrome-error://chromewebdata/';
              if (emitDidFailLoadOnOffline) {
                wcEmitter.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', url, true);
              }
              throw new Error('ERR_INTERNET_DISCONNECTED (-106)');
            }
          }
          currentUrl = url;
        },
        webContents: {
          getURL: () => currentUrl,
          reload: vi.fn(),
          reloadIgnoringCache: vi.fn(),
          toggleDevTools: vi.fn(),
          on: (event: string, listener: (...args: unknown[]) => void) => wcEmitter.on(event, listener),
          session: {
            setPermissionRequestHandler: vi.fn(),
            setPermissionCheckHandler: vi.fn(),
            setDevicePermissionHandler: vi.fn(),
            on: vi.fn(),
          },
          setWindowOpenHandler: vi.fn(),
        },
      } as unknown as ShellWindowLike;

      const shell = createPcAppShell({
        platform: 'darwin',
        appName: 'IM.codes',
        userDataDir: tmpDir,
        welcomeLocale: 'en',
        createMainWindow: () => win,
        setApplicationMenu: (template) => {
          lastMenuTemplate = template as typeof lastMenuTemplate;
        },
        openExternal: vi.fn(),
        showSaveDialogSync: vi.fn(),
        showMessageBox: vi.fn(async () => ({ response: 0 })),
        detectLocalBoundServer: () => null,
      });

      await shell.ensureWindow();
      await shell.addAndSelectServer('https://app.im.codes');
      await shell.addAndSelectServer('https://other.im.codes');
      await shell.selectServer('https://app.im.codes');
      expect(currentUrl).toBe('https://app.im.codes');

      // 1) Root URL offline with did-fail-load + loadURL rejection
      for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
        wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
        await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
      }
      expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
      serverLoadAttempts.length = 0;
      offline = true;
      emitDidFailLoadOnOffline = true;

      wcEmitter.emit('will-navigate', { preventDefault: vi.fn() }, `${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(unhandled).toEqual([]);
      expect(shell.controller.getActiveOrigin()).toBe('https://app.im.codes');
      expect(serverLoadAttempts.length).toBe(LOAD_FAIL_MAX_AUTO_RETRIES + 1);
      expect(serverLoadAttempts.every((u) => u === 'https://app.im.codes')).toBe(true);
      expect(decodeURIComponent(currentUrl)).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
      expect(decodeURIComponent(currentUrl)).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_SERVERS_PATH}`);

      // 2) Path URL offline WITHOUT did-fail-load -> immediate recovery page preserving path target
      offline = false;
      wcEmitter.emit('will-navigate', { preventDefault: vi.fn() }, `${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);
      await vi.advanceTimersByTimeAsync(50);
      currentUrl = 'https://app.im.codes/chat?session=main';
      wcEmitter.emit('did-navigate');
      for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
        wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
        await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
      }
      expect(currentUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
      serverLoadAttempts.length = 0;
      offline = true;
      emitDidFailLoadOnOffline = false;

      findMenuClick('view:reload')();
      await vi.advanceTimersByTimeAsync(50);
      expect(unhandled).toEqual([]);
      expect(serverLoadAttempts).toEqual(['https://app.im.codes/chat?session=main']);
      expect(decodeURIComponent(currentUrl)).toContain(`${WELCOME_SUBMIT_ORIGIN}${RECOVERY_RELOAD_PATH}`);

      // Recover once network is back -> navigates straight back to the saved path URL
      offline = false;
      findMenuClick('view:force-reload')();
      await vi.advanceTimersByTimeAsync(50);
      expect(currentUrl).toBe('https://app.im.codes/chat?session=main');

      // 3) Stale recovery reload rejection after switching server must NOT override the new server
      for (let i = 0; i <= RENDERER_CRASH_MAX_AUTO_RELOADS; i += 1) {
        wcEmitter.emit('render-process-gone', {}, { reason: 'oom' });
        await vi.advanceTimersByTimeAsync(RENDERER_CRASH_RETRY_DELAYS_MS[Math.min(i, RENDERER_CRASH_RETRY_DELAYS_MS.length - 1)]!);
      }
      rejectDeferred = () => {};
      findMenuClick('view:reload')();
      await vi.advanceTimersByTimeAsync(10);
      const staleReject = rejectDeferred;
      rejectDeferred = null;
      await shell.selectServer('https://other.im.codes');
      expect(currentUrl).toBe('https://other.im.codes');
      staleReject?.(new Error('late ERR_INTERNET_DISCONNECTED'));
      await vi.advanceTimersByTimeAsync(50);
      expect(currentUrl).toBe('https://other.im.codes');
      expect(unhandled).toEqual([]);

      await shell.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
