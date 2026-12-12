import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_PASSKEY_CALLBACK_PATH,
  PC_APP_AUTH_CHANNELS,
  createPcAppAuthController,
} from '../src/auth-ipc.js';
import { createPcAppShell } from '../src/shell.js';
import type { PcAppIpcFrameLike, PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';
import {
  DESKTOP_PASSKEY_CALLBACK_PATH as SHARED_CALLBACK_PATH,
  decodeDesktopPasskeyExchangeToken,
  parseDesktopPasskeyCallbackUrl,
} from '../../../shared/passkey-desktop.js';

function createMockIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown>();
  const ipcMain: PcAppIpcMainLike = {
    handle: (channel, handler) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  return { ipcMain, handlers };
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        resolveReq({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', rejectReq);
  });
}

describe('PC App passkey loopback auth IPC', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps DESKTOP_PASSKEY_CALLBACK_PATH aligned with shared/passkey-desktop.ts', () => {
    expect(DESKTOP_PASSKEY_CALLBACK_PATH).toBe(SHARED_CALLBACK_PATH);
  });

  it('launches system browser with validated loopback callback + PKCE S256 challenge, enforces timing-safe state, combines verifier on callback, and closes port', async () => {
    const { ipcMain, handlers } = createMockIpcMain();
    let focusedCount = 0;
    let openWaiter: ((url: string) => void) | null = null;

    const controller = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: (url) => {
        openWaiter?.(url);
      },
      focusWindow: () => {
        focusedCount += 1;
      },
      getLocale: () => 'zh-CN',
    });

    controller.registerIpc(ipcMain);
    const startHandler = handlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;
    expect(startHandler).toBeTypeOf('function');

    const launchedUrlPromise = new Promise<string>((resolveUrl) => {
      openWaiter = resolveUrl;
    });
    const resultPromise = startHandler({ sender: { id: 1 } }, {
      action: 'register',
      displayName: 'Alice Mac',
      deviceName: 'MacBook Pro',
    }) as Promise<{ ok: boolean; nonce?: string; userId?: string; error?: string }>;

    const launchedUrl = new URL(await launchedUrlPromise);
    expect(launchedUrl.origin).toBe('https://app.im.codes');
    expect(launchedUrl.pathname).toBe('/api/auth/passkey/native');
    expect(launchedUrl.searchParams.get('action')).toBe('register');
    expect(launchedUrl.searchParams.get('desktop')).toBe('1');
    expect(launchedUrl.searchParams.get('displayName')).toBe('Alice Mac');
    expect(launchedUrl.searchParams.get('deviceName')).toBe('MacBook Pro');
    expect(launchedUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const codeChallenge = launchedUrl.searchParams.get('code_challenge')!;
    expect(codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const cbRaw = launchedUrl.searchParams.get('callback')!;
    const parsedCb = parseDesktopPasskeyCallbackUrl(cbRaw);
    expect(parsedCb).not.toBeNull();
    expect(parsedCb!.state).toMatch(/^[a-f0-9]{64}$/);
    // Callback URL sent to system browser never carries PKCE verifier
    expect(cbRaw).not.toContain('verifier');

    // Browser noise (/favicon.ico) and state mismatches must NOT break the pending ceremony
    const faviconRes = await httpGet(`${parsedCb!.origin}/favicon.ico`);
    expect(faviconRes.status).toBe(404);
    const badStateRes = await httpGet(`${parsedCb!.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=wrong-state-value-123456&nonce=evil`);
    expect(badStateRes.status).toBe(400);

    // Valid callback with matching state resolves rawNonce.verifier whose SHA-256 equals code_challenge
    const rawNonce = 'a'.repeat(64);
    const okRes = await httpGet(
      `${parsedCb!.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(parsedCb!.state!)}&nonce=${rawNonce}&userId=user-42`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body).toContain('验证成功');

    const result = await resultPromise;
    expect(result.ok).toBe(true);
    expect(result.userId).toBe('user-42');
    const decoded = decodeDesktopPasskeyExchangeToken(result.nonce);
    expect(decoded).not.toBeNull();
    expect(decoded!.nonce).toBe(rawNonce);
    expect(createHash('sha256').update(decoded!.verifier, 'utf8').digest('base64url')).toBe(codeChallenge);
    expect(focusedCount).toBe(1);

    // Loopback server must be closed immediately after callback
    await expect(httpGet(cbRaw)).rejects.toThrow();

    await controller.dispose();
    controller.unregisterIpc(ipcMain);
    expect(handlers.has(PC_APP_AUTH_CHANNELS.startPasskey)).toBe(false);
    expect(handlers.has(PC_APP_AUTH_CHANNELS.cancelPasskey)).toBe(false);
  });

  it('rejects untrusted senders/origins and handles synchronous back-to-back starts, pre-bind cancel/dispose, timeout, and hanging openExternal without leaking ports', async () => {
    const { ipcMain, handlers } = createMockIpcMain();
    let trustedSender = false;
    let trustedOrigin: string | null = 'https://app.im.codes';
    const openedUrls: string[] = [];
    let onOpen: ((url: string) => void) | null = null;

    const controller = createPcAppAuthController({
      isTrustedSender: () => trustedSender,
      getCurrentTrustedOrigin: () => trustedOrigin,
      openExternal: (url) => {
        openedUrls.push(url);
        onOpen?.(url);
      },
      timeoutMs: 80,
    });
    controller.registerIpc(ipcMain);
    const startHandler = handlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;
    const cancelHandler = handlers.get(PC_APP_AUTH_CHANNELS.cancelPasskey)!;

    // 1. Untrusted sender is rejected before binding a socket or calling openExternal
    expect(await startHandler({ sender: { id: 99 } }, { action: 'login' })).toEqual({ ok: false, error: 'untrusted_sender' });
    expect(await cancelHandler({ sender: { id: 99 } })).toBe(false);
    expect(openedUrls).toEqual([]);

    // 2. Untrusted/missing origin is rejected cleanly
    trustedSender = true;
    trustedOrigin = null;
    expect(await startHandler({ sender: { id: 1 } }, { action: 'login' })).toEqual({ ok: false, error: 'untrusted_origin' });
    expect(openedUrls).toEqual([]);

    // 3. Synchronous back-to-back starts in the same tick cancel #1 before binding and only open #2
    trustedOrigin = 'https://app.im.codes';
    openedUrls.length = 0;
    const secondOpened = new Promise<string>((r) => { onOpen = r; });
    const backToBack1 = startHandler({ sender: { id: 1 } }, { action: 'login' });
    const backToBack2 = startHandler({ sender: { id: 1 } }, { action: 'register', displayName: 'Second' });
    expect(await backToBack1).toEqual({ ok: false, error: 'cancelled' });
    const secondUrl = new URL(await secondOpened);
    expect(openedUrls).toHaveLength(1);
    expect(secondUrl.searchParams.get('action')).toBe('register');
    expect(await cancelHandler({ sender: { id: 1 } })).toBe(true);
    expect(await backToBack2).toEqual({ ok: false, error: 'cancelled' });
    await expect(httpGet(secondUrl.searchParams.get('callback')!)).rejects.toThrow();

    // 4. Cancel / dispose during pending bind resolves immediately without calling openExternal or leaking listener
    openedUrls.length = 0;
    onOpen = null;
    const preBindStart = startHandler({ sender: { id: 1 } }, { action: 'login' });
    await cancelHandler({ sender: { id: 1 } });
    expect(await preBindStart).toEqual({ ok: false, error: 'cancelled' });
    expect(openedUrls).toEqual([]);

    const disposeCtrl = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: (url) => openedUrls.push(url),
      timeoutMs: 10_000,
    });
    const { ipcMain: ipc2, handlers: h2 } = createMockIpcMain();
    disposeCtrl.registerIpc(ipc2);
    const preDisposeStart = h2.get(PC_APP_AUTH_CHANNELS.startPasskey)!({ sender: { id: 1 } }, { action: 'login' });
    await disposeCtrl.dispose();
    expect(await preDisposeStart).toEqual({ ok: false, error: 'cancelled' });
    expect(openedUrls).toEqual([]);

    // 5. Timeout tears down cleanly
    const timedOutOpened = new Promise<string>((r) => { onOpen = r; });
    const timedOutPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    const timedOutCb = new URL(await timedOutOpened).searchParams.get('callback')!;
    expect(await timedOutPromise).toEqual({ ok: false, error: 'timeout' });
    await expect(httpGet(timedOutCb)).rejects.toThrow();

    // 6. Hanging openExternal does not block cancel or timeout from settling IPC
    const hangingCtrl = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: () => new Promise<void>(() => {}),
      timeoutMs: 70,
    });
    const { ipcMain: ipcHang, handlers: hHang } = createMockIpcMain();
    hangingCtrl.registerIpc(ipcHang);
    const hangStart = hHang.get(PC_APP_AUTH_CHANNELS.startPasskey)!({ sender: { id: 1 } }, { action: 'login' });
    expect(await hangStart).toEqual({ ok: false, error: 'timeout' });
    await hangingCtrl.dispose();

    // 7. Error callback resolves cleanly
    const longController = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: (url) => { onOpen?.(url); },
      timeoutMs: 10_000,
    });
    const { ipcMain: ipc3, handlers: h3 } = createMockIpcMain();
    longController.registerIpc(ipc3);
    const errOpened = new Promise<string>((r) => { onOpen = r; });
    const errPromise = h3.get(PC_APP_AUTH_CHANNELS.startPasskey)!({ sender: { id: 1 } }, { action: 'login' });
    const errCb = parseDesktopPasskeyCallbackUrl(new URL(await errOpened).searchParams.get('callback')!)!;
    const errCallbackRes = await httpGet(
      `${errCb.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(errCb.state!)}&error=account_disabled`,
    );
    expect(errCallbackRes.status).toBe(200);
    expect(await errPromise).toEqual({ ok: false, error: 'account_disabled' });

    await longController.dispose();
  });

  it('wires auth IPC into createPcAppShell with top-level frame origin guard and disposes on shell shutdown', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'pc-app-auth-shell-'));
    tempDirs.push(userDataDir);
    const { ipcMain, handlers } = createMockIpcMain();
    let mainUrl = 'https://app.im.codes/login';
    const openedUrls: string[] = [];

    const topFrame: PcAppIpcFrameLike = {
      get url() {
        return mainUrl;
      },
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    topFrame.top = topFrame;

    const session = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      clearStorageData: vi.fn(async () => {}),
      cookies: { on: vi.fn(), get: vi.fn(async () => []) },
    });

    const fakeWebContents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getURL: () => mainUrl,
      get mainFrame() {
        return topFrame;
      },
      setWindowOpenHandler: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      toggleDevTools: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      send: vi.fn(),
      session,
    });

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      ipcMain,
      createMainWindow: () => Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        webContents: fakeWebContents,
        loadURL: vi.fn(async (url: string) => {
          mainUrl = url;
        }),
        show: vi.fn(),
        focus: vi.fn(),
      }),
      createPromptWindow: vi.fn() as never,
      setApplicationMenu: vi.fn(),
      openExternal: (url) => {
        openedUrls.push(url);
      },
      showSaveDialogSync: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
    });

    shell.store.addServer('https://app.im.codes', 'Primary');
    await shell.selectServer('https://app.im.codes');

    const startHandler = handlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;
    expect(startHandler).toBeTypeOf('function');

    // Same-origin iframe sender is rejected
    const iframeFrame: PcAppIpcFrameLike = {
      url: 'https://app.im.codes/embed',
      detached: false,
      parent: topFrame,
      top: topFrame,
      isDestroyed: () => false,
    };
    expect(await startHandler({ sender: fakeWebContents, senderFrame: iframeFrame }, { action: 'login' })).toEqual({
      ok: false,
      error: 'untrusted_sender',
    });
    expect(openedUrls).toEqual([]);

    // Top-level mainFrame starts ceremony cleanly; dispose tears it down
    const pendingPromise = startHandler({ sender: fakeWebContents, senderFrame: topFrame }, { action: 'login' });
    await vi.waitFor(() => expect(openedUrls).toHaveLength(1));
    await shell.dispose();
    expect(await pendingPromise).toEqual({ ok: false, error: 'cancelled' });
    expect(handlers.has(PC_APP_AUTH_CHANNELS.startPasskey)).toBe(false);
  });

  it('pins ceremonies to initiating origin/sender across pending bind, callback arrival, navigation, and renderer exit', async () => {
    // Case A1: Origin changes from server A to server B while prior ceremony cleanup is awaiting before bind
    const { ipcMain, handlers } = createMockIpcMain();
    let currentOrigin = 'https://a.im.codes';
    const openedUrls: string[] = [];
    let onOpen: ((url: string) => void) | null = null;
    let unblockFirstOpen: (() => void) | null = null;
    let openCount = 0;

    const controller = createPcAppAuthController({
      isTrustedSender: (_event, expectedOrigin) => !expectedOrigin || currentOrigin === expectedOrigin,
      getCurrentTrustedOrigin: () => currentOrigin,
      openExternal: async (url) => {
        openedUrls.push(url);
        onOpen?.(url);
        openCount += 1;
        if (openCount === 1) {
          await new Promise<void>((resolveOpen) => {
            unblockFirstOpen = resolveOpen;
          });
        }
      },
      timeoutMs: 10_000,
    });
    controller.registerIpc(ipcMain);
    const startHandler = handlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;

    // Start first ceremony on origin A
    const firstPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    await vi.waitFor(() => expect(openedUrls).toHaveLength(1));

    // Start second ceremony on origin A, then immediately switch trusted origin to B before prevCeremony finishes cancelling
    const secondPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    currentOrigin = 'https://b.im.codes';
    unblockFirstOpen?.();

    expect(await firstPromise).toEqual({ ok: false, error: 'cancelled' });
    expect(await secondPromise).toEqual({ ok: false, error: 'origin_changed' });
    // Second ceremony must NOT open system browser for origin B (or A) after origin switched
    expect(openedUrls).toHaveLength(1);

    // Case A2: Origin changes AFTER bind finishes and BEFORE openExternal is invoked
    let getOriginCalls = 0;
    const postBindOpened: string[] = [];
    const postBindCtrl = createPcAppAuthController({
      isTrustedSender: (_event, expectedOrigin) => !expectedOrigin || getOriginCalls < 3 || expectedOrigin === 'https://b.im.codes',
      getCurrentTrustedOrigin: () => {
        getOriginCalls += 1;
        // Calls 1 & 2 happen before srv.listen; call 3 happens inside srv.listen callback right before openExternal
        return getOriginCalls >= 3 ? 'https://b.im.codes' : 'https://a.im.codes';
      },
      openExternal: (url) => {
        postBindOpened.push(url);
      },
      timeoutMs: 10_000,
    });
    const { ipcMain: pbIpc, handlers: pbHandlers } = createMockIpcMain();
    postBindCtrl.registerIpc(pbIpc);
    expect(await pbHandlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!({ sender: { id: 1 } }, { action: 'login' })).toEqual({
      ok: false,
      error: 'origin_changed',
    });
    expect(postBindOpened).toEqual([]);
    await postBindCtrl.dispose();

    // Case B: Origin changes AFTER openExternal launched browser for origin A, BEFORE callback arrives
    currentOrigin = 'https://a.im.codes';
    openedUrls.length = 0;
    const launchedOnA = new Promise<string>((resolveUrl) => {
      onOpen = resolveUrl;
    });
    const postLaunchPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    const launchUrlA = new URL(await launchedOnA);
    onOpen = null;
    const cbInfoA = parseDesktopPasskeyCallbackUrl(launchUrlA.searchParams.get('callback')!)!;

    currentOrigin = 'https://b.im.codes';
    const lateRes = await httpGet(
      `${cbInfoA.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(cbInfoA.state!)}&nonce=stolen_nonce&userId=usr_a`,
    );
    expect(lateRes.status).toBe(200);
    expect(lateRes.body).toMatch(/not completed|未完成/);
    expect(await postLaunchPromise).toEqual({ ok: false, error: 'origin_changed' });
    await expect(httpGet(cbInfoA.origin + DESKTOP_PASSKEY_CALLBACK_PATH)).rejects.toThrow();

    await controller.dispose();

    // Case C: Inside createPcAppShell, did-navigate (e.g. switching server) and render-process-gone abort active ceremonies
    const userDataDir = mkdtempSync(join(tmpdir(), 'pc-app-auth-origin-pin-'));
    tempDirs.push(userDataDir);
    const { ipcMain: shellIpc, handlers: shellHandlers } = createMockIpcMain();
    let mainUrl = 'https://a.im.codes/login';
    const shellOpenedUrls: string[] = [];

    const topFrame: PcAppIpcFrameLike = {
      get url() {
        return mainUrl;
      },
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    topFrame.top = topFrame;

    const session = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      clearStorageData: vi.fn(async () => {}),
      cookies: { on: vi.fn(), get: vi.fn(async () => []) },
    });

    const fakeWebContents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getURL: () => mainUrl,
      get mainFrame() {
        return topFrame;
      },
      setWindowOpenHandler: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      toggleDevTools: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      send: vi.fn(),
      session,
    });

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      ipcMain: shellIpc,
      createMainWindow: () => Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        webContents: fakeWebContents,
        loadURL: vi.fn(async (url: string) => {
          mainUrl = url;
        }),
        show: vi.fn(),
        focus: vi.fn(),
      }),
      createPromptWindow: vi.fn() as never,
      setApplicationMenu: vi.fn(),
      openExternal: (url) => {
        shellOpenedUrls.push(url);
      },
      showSaveDialogSync: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
    });

    shell.store.addServer('https://a.im.codes', 'Server A');
    shell.store.addServer('https://b.im.codes', 'Server B');
    await shell.selectServer('https://a.im.codes');

    const shellStart = shellHandlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;
    const navCeremonyPromise = shellStart({ sender: fakeWebContents, senderFrame: topFrame }, { action: 'login' });
    await vi.waitFor(() => expect(shellOpenedUrls).toHaveLength(1));
    const navCb = new URL(shellOpenedUrls[0]!).searchParams.get('callback')!;

    // Navigating or switching servers aborts the in-flight ceremony immediately
    mainUrl = 'https://b.im.codes/login';
    fakeWebContents.emit('did-navigate', {}, mainUrl);
    expect(await navCeremonyPromise).toEqual({ ok: false, error: 'navigation' });
    await expect(httpGet(navCb)).rejects.toThrow();

    // Renderer crash/exit also aborts any in-flight ceremony immediately
    await shell.selectServer('https://b.im.codes');
    const crashCeremonyPromise = shellStart({ sender: fakeWebContents, senderFrame: topFrame }, { action: 'login' });
    await vi.waitFor(() => expect(shellOpenedUrls).toHaveLength(2));
    const crashCb = new URL(shellOpenedUrls[1]!).searchParams.get('callback')!;

    fakeWebContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(await crashCeremonyPromise).toEqual({ ok: false, error: 'renderer_gone' });
    await expect(httpGet(crashCb)).rejects.toThrow();

    await shell.dispose();
  });

  it('exposes auth.startPasskeyAuth and auth.cancelPasskeyAuth in preload.cts', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const preloadSrc = readFileSync(resolve(testDir, '../src/preload.cts'), 'utf8');
    expect(preloadSrc).toContain(PC_APP_AUTH_CHANNELS.startPasskey);
    expect(preloadSrc).toContain(PC_APP_AUTH_CHANNELS.cancelPasskey);
    expect(preloadSrc).toContain('auth: authBridge');
  });
});
