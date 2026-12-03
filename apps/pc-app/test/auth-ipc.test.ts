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

  it('launches system browser with validated loopback callback, enforces timing-safe state, ignores probe noise, focuses window, and cleans up', async () => {
    const { ipcMain, handlers } = createMockIpcMain();
    const openedUrls: string[] = [];
    let focusedCount = 0;
    let openWaiter: ((url: string) => void) | null = null;

    const controller = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: (url) => {
        openedUrls.push(url);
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

    const cbRaw = launchedUrl.searchParams.get('callback')!;
    const parsedCb = parseDesktopPasskeyCallbackUrl(cbRaw);
    expect(parsedCb).not.toBeNull();
    expect(parsedCb!.state).toMatch(/^[a-f0-9]{64}$/);

    // Browser noise (/favicon.ico) and state mismatches must NOT break the pending ceremony
    const faviconRes = await httpGet(`${parsedCb!.origin}/favicon.ico`);
    expect(faviconRes.status).toBe(404);
    const badStateRes = await httpGet(`${parsedCb!.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=wrong-state-value-123456&nonce=evil`);
    expect(badStateRes.status).toBe(400);

    // Valid callback with matching state resolves nonce and renders localized HTML
    const okRes = await httpGet(
      `${parsedCb!.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(parsedCb!.state!)}&nonce=nonce-abc-123&userId=user-42`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body).toContain('验证成功');

    const result = await resultPromise;
    expect(result).toEqual({ ok: true, nonce: 'nonce-abc-123', userId: 'user-42' });
    expect(focusedCount).toBe(1);

    // Loopback server must be closed immediately after callback
    await expect(httpGet(cbRaw)).rejects.toThrow();

    await controller.dispose();
    controller.unregisterIpc(ipcMain);
    expect(handlers.has(PC_APP_AUTH_CHANNELS.startPasskey)).toBe(false);
    expect(handlers.has(PC_APP_AUTH_CHANNELS.cancelPasskey)).toBe(false);
  });

  it('rejects untrusted senders/origins without calling openExternal, and tears down cleanly on cancel, supersede, and timeout', async () => {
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

    // 3. Explicit cancel tears down the ephemeral loopback port
    trustedOrigin = 'https://app.im.codes';
    const firstOpened = new Promise<string>((resolveUrl) => {
      onOpen = resolveUrl;
    });
    const firstPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    const firstCb = new URL(await firstOpened).searchParams.get('callback')!;
    expect(await cancelHandler({ sender: { id: 1 } })).toBe(true);
    expect(await firstPromise).toEqual({ ok: false, error: 'cancelled' });
    await expect(httpGet(firstCb)).rejects.toThrow();

    // 4. Timeout tears down cleanly
    const timedOutOpened = new Promise<string>((resolveUrl) => {
      onOpen = resolveUrl;
    });
    const timedOutPromise = startHandler({ sender: { id: 1 } }, { action: 'login' });
    const timedOutCb = new URL(await timedOutOpened).searchParams.get('callback')!;
    expect(await timedOutPromise).toEqual({ ok: false, error: 'timeout' });
    await expect(httpGet(timedOutCb)).rejects.toThrow();

    // 5. Concurrent start supersedes the earlier ceremony and closes the earlier socket
    const longController = createPcAppAuthController({
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      openExternal: (url) => {
        openedUrls.push(url);
        onOpen?.(url);
      },
      timeoutMs: 10_000,
    });
    longController.registerIpc(ipcMain);
    const startLong = handlers.get(PC_APP_AUTH_CHANNELS.startPasskey)!;
    const p1Opened = new Promise<string>((r) => { onOpen = r; });
    const p1 = startLong({ sender: { id: 1 } }, { action: 'login' });
    const cb1 = new URL(await p1Opened).searchParams.get('callback')!;

    const p2Opened = new Promise<string>((r) => { onOpen = r; });
    const p2 = startLong({ sender: { id: 1 } }, { action: 'login' });
    const cb2 = new URL(await p2Opened).searchParams.get('callback')!;

    expect(await p1).toEqual({ ok: false, error: 'cancelled' });
    await expect(httpGet(cb1)).rejects.toThrow();

    // Callback with error cancels cleanly too
    const cb2Parsed = parseDesktopPasskeyCallbackUrl(cb2)!;
    const errCallbackRes = await httpGet(
      `${cb2Parsed.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(cb2Parsed.state!)}&error=account_disabled`,
    );
    expect(errCallbackRes.status).toBe(200);
    expect(await p2).toEqual({ ok: false, error: 'account_disabled' });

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

  it('exposes auth.startPasskeyAuth and auth.cancelPasskeyAuth in preload.cts', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const preloadSrc = readFileSync(resolve(testDir, '../src/preload.cts'), 'utf8');
    expect(preloadSrc).toContain(PC_APP_AUTH_CHANNELS.startPasskey);
    expect(preloadSrc).toContain(PC_APP_AUTH_CHANNELS.cancelPasskey);
    expect(preloadSrc).toContain('auth: authBridge');
  });
});
