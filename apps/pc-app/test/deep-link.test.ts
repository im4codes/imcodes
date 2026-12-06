import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PC_APP_DEEP_LINK_CHANNELS,
  PC_APP_DEEP_LINK_MAX_AGE_MS,
  createPcAppDeepLinkController,
  extractDeepLinkFromArgv,
  filterPcAppDeepLinkUrl,
  registerPcAppProtocolClient,
} from '../src/deep-link.js';
import { MAIN_WINDOW_WEB_PREFERENCES } from '../src/security.js';
import { ServerStore } from '../src/servers.js';
import { createPcAppShell, type ShellWindowLike } from '../src/shell.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

function createFakeShellWindow(opts: {
  webPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { backgroundThrottling?: boolean };
  loadSpy?: (url: string) => Promise<void> | void;
}): ShellWindowLike & {
  emitter: EventEmitter;
  webContentsEmitter: EventEmitter;
  send: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  isMinimized: ReturnType<typeof vi.fn>;
  setUrlForTest: (nextUrl: string) => void;
} {
  const emitter = new EventEmitter();
  const webContentsEmitter = new EventEmitter();
  const send = vi.fn();
  const focus = vi.fn();
  const show = vi.fn();
  const restore = vi.fn();
  const isMinimized = vi.fn(() => false);
  let url = '';
  let destroyed = false;
  const mainFrame = { parent: null as null, url: '' };

  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {}),
  });

  const webContents = Object.assign(webContentsEmitter, {
    getURL: () => url,
    mainFrame,
    setWindowOpenHandler: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    toggleDevTools: vi.fn(),
    executeJavaScript: vi.fn(async () => undefined),
    send,
    session,
  });

  return {
    emitter,
    webContentsEmitter,
    send,
    setUrlForTest: (nextUrl: string) => {
      url = nextUrl;
      mainFrame.url = nextUrl;
    },
    isDestroyed: () => destroyed,
    on: (event: 'closed', listener: () => void) => emitter.on(event, listener),
    show: show as () => void,
    restore: restore as () => void,
    focus: focus as () => void,
    isMinimized: isMinimized as () => boolean,
    loadURL: async (nextUrl: string) => {
      await opts.loadSpy?.(nextUrl);
      url = nextUrl;
      mainFrame.url = nextUrl;
    },
    webContents,
  };
}

function createMockIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => unknown>();
  const ipcMain: PcAppIpcMainLike = {
    handle: vi.fn((channel, listener) => {
      handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, handlers };
}

describe('PC App deep-link validation, protocol registration, and shell delivery', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-deep-link-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('filters allowed custom-scheme and trusted-HTTPS deep links while failing closed on untrusted/reserved targets', () => {
    const trusted = new Set([
      'https://app.im.codes',
      'https://custom.example.com:8443',
      'http://127.0.0.1:19138',
    ]);

    expect(filterPcAppDeepLinkUrl('imcodes://open?kind=session&serverId=srv1&session=s1&prefill=hi', trusted)).toEqual({
      rawUrl: 'imcodes://open?kind=session&serverId=srv1&session=s1&prefill=hi',
      targetOrigin: null,
    });
    expect(filterPcAppDeepLinkUrl('imcodes://remote-desktop?serverId=srv1&nodeId=node-1', trusted)).toEqual({
      rawUrl: 'imcodes://remote-desktop?serverId=srv1&nodeId=node-1',
      targetOrigin: null,
    });
    expect(filterPcAppDeepLinkUrl('imcodes://cloud-doc?docId=cdoc_123&name=Plan.md', trusted)).toEqual({
      rawUrl: 'imcodes://cloud-doc?docId=cdoc_123&name=Plan.md',
      targetOrigin: null,
    });
    expect(filterPcAppDeepLinkUrl('imcodes://task-mode?serverId=srv1', trusted)?.targetOrigin).toBeNull();
    expect(filterPcAppDeepLinkUrl('imcodes://voice?serverId=srv1', trusted)?.targetOrigin).toBeNull();
    expect(filterPcAppDeepLinkUrl('imcodes://app.im.codes/open?session=s1', trusted)).toEqual({
      rawUrl: 'imcodes://app.im.codes/open?session=s1',
      targetOrigin: 'https://app.im.codes',
    });
    expect(filterPcAppDeepLinkUrl('https://custom.example.com:8443/open?session=s1', trusted)).toEqual({
      rawUrl: 'https://custom.example.com:8443/open?session=s1',
      targetOrigin: 'https://custom.example.com:8443',
    });
    expect(filterPcAppDeepLinkUrl('https://custom.example.com:8443/remote-desktop/app/srv1/node-1', trusted)).toEqual({
      rawUrl: 'https://custom.example.com:8443/remote-desktop/app/srv1/node-1',
      targetOrigin: 'https://custom.example.com:8443',
    });
    // External Web URLs must be HTTPS + saved in trustedOrigins; HTTP URLs (even saved dev loopback) are rejected
    // for external deep-link entry while ServerStore continues supporting dev HTTP locally.
    expect(filterPcAppDeepLinkUrl('http://127.0.0.1:19138/open?action=cloud-doc&docId=cdoc_1', trusted)).toBeNull();
    expect(filterPcAppDeepLinkUrl('http://localhost:19138/open?session=s1', new Set(['http://localhost:19138']))).toBeNull();

    // Explicit origin custom-scheme link (`imcodes://app.im.codes/...`) fails closed when app.im.codes is not trusted
    // instead of silently rewriting to a self-hosted server; server-neutral `imcodes://open?...` works on any saved server.
    expect(
      filterPcAppDeepLinkUrl('imcodes://app.im.codes/open?session=s1', new Set(['https://self.example.com'])),
    ).toBeNull();
    expect(
      filterPcAppDeepLinkUrl('imcodes://open?session=s1', new Set(['https://self.example.com'])),
    ).toEqual({
      rawUrl: 'imcodes://open?session=s1',
      targetOrigin: null,
    });
    expect(
      filterPcAppDeepLinkUrl('imcodes://open?session=s1', new Set(['http://127.0.0.1:19138'])),
    ).toEqual({
      rawUrl: 'imcodes://open?session=s1',
      targetOrigin: null,
    });

    // Fail-closed rejections: reserved hosts, sensitive web paths, untrusted origins, credentials, control chars, unknown verbs.
    const rejected = [
      '',
      '   ',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'imcodes://auth?token=abc',
      'imcodes://password-setup?token=abc',
      'imcodes://share-inbox?item=1',
      'imcodes://pro-voice?room=1',
      'imcodes://pro-session?id=1',
      'imcodes://pro-task?id=1',
      'imcodes://app.im.codes/pro-task?id=1',
      'imcodes://app.im.codes/remote-desktop/access?token=1',
      'imcodes://app.im.codes/doc-share/abc',
      'imcodes://app.im.codes/api/admin',
      'imcodes://unknown-verb?x=1',
      'imcodes://user:pass@open?kind=session',
      'imcodes://open?kind=session\n',
      'https://evil.example.com/open?kind=session',
      'https://app.im.codes/open?kind=session', // when using custom-only set below, checked separately
      'https://custom.example.com:8443/remote-desktop/access/123',
      'https://custom.example.com:8443/doc-share/123',
      'https://custom.example.com:8443/api/servers',
      'https://custom.example.com:8443/auth/login',
    ];
    for (const url of rejected) {
      if (url === 'https://app.im.codes/open?kind=session') {
        expect(filterPcAppDeepLinkUrl(url, new Set(['https://custom.example.com:8443']))).toBeNull();
      } else {
        expect(filterPcAppDeepLinkUrl(url, trusted)).toBeNull();
      }
    }
  });

  it('extracts the latest valid deep link from Windows/Linux argv and registers the custom protocol client safely', () => {
    const trusted = new Set(['https://app.im.codes']);
    expect(
      extractDeepLinkFromArgv(
        [
          '/usr/bin/imcodes',
          '--allow-file-access-from-files',
          'imcodes://auth?token=bad',
          'imcodes://open?kind=session&session=s1',
          '--inspect=0',
          'imcodes://remote-desktop?nodeId=node-9',
        ],
        trusted,
      ),
    ).toEqual({
      rawUrl: 'imcodes://remote-desktop?nodeId=node-9',
      targetOrigin: null,
    });

    expect(extractDeepLinkFromArgv(['/usr/bin/imcodes', '--minimized'], trusted)).toBeNull();

    const setAsDefault = vi.fn(() => true);
    expect(
      registerPcAppProtocolClient(
        { setAsDefaultProtocolClient: setAsDefault },
        true,
        ['/usr/bin/electron', './dist/src/main.js', 'imcodes://open?kind=session'],
        '/usr/bin/electron',
      ),
    ).toBe(true);
    expect(setAsDefault).toHaveBeenCalledWith('imcodes', '/usr/bin/electron', [path.resolve('./dist/src/main.js')]);

    setAsDefault.mockClear();
    expect(
      registerPcAppProtocolClient(
        { setAsDefaultProtocolClient: setAsDefault },
        false,
        ['/opt/IM.codes/imcodes'],
        '/opt/IM.codes/imcodes',
      ),
    ).toBe(true);
    expect(setAsDefault).toHaveBeenCalledWith('imcodes');

    expect(
      registerPcAppProtocolClient(
        {
          setAsDefaultProtocolClient: () => {
            throw new Error('registry unavailable');
          },
        },
        false,
        [],
        '/opt/IM.codes/imcodes',
      ),
    ).toBe(false);
  });

  it('queues cold launch deep links once, enforces top-frame trusted origin + expiry, and delivers warm links', async () => {
    let now = 1_000_000;
    let currentTrustedOrigin: string | null = null;
    const selectTrustedServer = vi.fn(async (origin: string) => {
      currentTrustedOrigin = origin;
      return origin;
    });
    const focusWindow = vi.fn(async () => {});
    const send = vi.fn();
    let trustedSender = true;

    const controller = createPcAppDeepLinkController({
      isTrustedSender: () => trustedSender,
      getTrustedOrigins: () => new Set(['https://alpha.example.com', 'https://beta.example.com']),
      getLastOrigin: () => 'https://alpha.example.com',
      getFirstSavedOrigin: () => 'https://alpha.example.com',
      getCurrentTrustedOrigin: () => currentTrustedOrigin,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }),
      focusWindow,
      selectTrustedServer,
      now: () => now,
      maxAgeMs: PC_APP_DEEP_LINK_MAX_AGE_MS,
    });

    const { ipcMain, handlers } = createMockIpcMain();
    controller.registerIpc(ipcMain);
    const consumeHandler = handlers.get(PC_APP_DEEP_LINK_CHANNELS.consumeLaunchUrl)!;
    const setReadyHandler = handlers.get(PC_APP_DEEP_LINK_CHANNELS.setReady)!;
    expect(typeof consumeHandler).toBe('function');
    expect(typeof setReadyHandler).toBe('function');

    // Cold launch queues URL without premature IPC event during navigation.
    expect(controller.queueInitialUrl('imcodes://open?kind=session&session=s1')).toBe(true);
    expect(controller.peekPendingTargetOrigin()).toBe('https://alpha.example.com');

    // Untrusted sender / missing active origin cannot consume or mark ready.
    trustedSender = false;
    await expect(consumeHandler({})).resolves.toBeNull();
    await expect(setReadyHandler({}, true)).resolves.toEqual({ ok: false });
    trustedSender = true;
    await expect(consumeHandler({})).resolves.toBeNull();
    await expect(setReadyHandler({}, true)).resolves.toEqual({ ok: false });

    // Once trusted origin finishes loading, did-finish-load alone does NOT push warm events
    // before the renderer's subscribe() sets ready; instead consumeLaunchUrl returns once (atomic pop).
    currentTrustedOrigin = 'https://alpha.example.com';
    controller.onDidFinishLoad('https://alpha.example.com');

    // Link arriving after did-finish-load but before setReady(true) MUST NOT be lost in webContents.send void:
    // it stays pending until consumeLaunchUrl() or setReady(true) drains it.
    await expect(controller.handleExternalUrl('imcodes://open?kind=session&session=before-sub', 'open')).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
    await expect(consumeHandler({})).resolves.toBe('imcodes://open?kind=session&session=before-sub');
    await expect(consumeHandler({})).resolves.toBeNull();

    // Reverse race: consumeLaunchUrl() ran (setting consumedInCurrentNavigation=true), then a new link arrives
    // BEFORE setReady(true) (or during StrictMode remount unsubscribe gap). Subsequent setReady(true) flushes it via openEvent!
    await expect(controller.handleExternalUrl('imcodes://open?session=reverse-race', 'open')).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
    await expect(setReadyHandler({}, true)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://open?session=reverse-race');
    send.mockClear();

    // Warm open on already-ready renderer pushes immediately via webContents.send and focuses window.
    await expect(controller.handleExternalUrl('imcodes://voice', 'open')).resolves.toBe(true);
    expect(focusWindow).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://voice');

    // Listener detach revokes readiness so subsequent opens queue instead of firing into void.
    send.mockClear();
    await expect(setReadyHandler({}, false)).resolves.toEqual({ ok: true });
    await expect(controller.handleExternalUrl('imcodes://task-mode', 'open')).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
    await expect(setReadyHandler({}, true)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://task-mode');

    // Targeted HTTPS deep link for Beta while on Alpha resets readiness across navigation and delivers via launch queue.
    send.mockClear();
    await expect(controller.handleExternalUrl('https://beta.example.com/open?action=cloud-doc&docId=cdoc_2', 'open')).resolves.toBe(true);
    expect(selectTrustedServer).toHaveBeenCalledWith('https://beta.example.com');
    controller.onDidNavigate('https://beta.example.com');
    expect(send).not.toHaveBeenCalled();

    // Expired launch fails closed.
    controller.onDidFinishLoad('https://beta.example.com');
    now += PC_APP_DEEP_LINK_MAX_AGE_MS + 1;
    await expect(consumeHandler({})).resolves.toBeNull();
  });

  it('prevents stale async deep-link deliveries when newer events or navigation errors occur', async () => {
    let currentTrustedOrigin: string | null = 'https://alpha.example.com';
    let releaseFirstFocus!: () => void;
    let focusCalls = 0;
    const send = vi.fn();
    const errors: Array<{ stage: string; origin: string | null }> = [];
    let shouldFailBetaLoad = false;

    const controller = createPcAppDeepLinkController({
      isTrustedSender: () => true,
      getTrustedOrigins: () => new Set(['https://alpha.example.com', 'https://beta.example.com']),
      getLastOrigin: () => 'https://alpha.example.com',
      getFirstSavedOrigin: () => 'https://alpha.example.com',
      getCurrentTrustedOrigin: () => currentTrustedOrigin,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }),
      focusWindow: () => {
        focusCalls += 1;
        if (focusCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstFocus = resolve;
          });
        }
        return Promise.resolve();
      },
      selectTrustedServer: async (origin: string) => {
        if (shouldFailBetaLoad && origin === 'https://beta.example.com') {
          throw new Error('ERR_CONNECTION_REFUSED');
        }
        currentTrustedOrigin = origin;
        return origin;
      },
      onError: (stage, _err, origin) => errors.push({ stage, origin }),
    });

    const { ipcMain, handlers } = createMockIpcMain();
    controller.registerIpc(ipcMain);
    await handlers.get(PC_APP_DEEP_LINK_CHANNELS.setReady)!({}, true);

    // Slow first deep link targeting Beta starts awaiting focusWindow; newer Alpha link arrives concurrently and wins.
    const slowFirst = controller.handleExternalUrl('https://beta.example.com/open?session=old', 'open');
    await expect(controller.handleExternalUrl('imcodes://voice', 'open')).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://voice');

    releaseFirstFocus();
    await expect(slowFirst).resolves.toBe(false);
    expect(currentTrustedOrigin).toBe('https://alpha.example.com');
    expect(controller.peekPendingTargetOrigin()).toBeNull();

    // Failed navigation to offline Beta server does not reject, logs cleanly, keeps Alpha working cleanly afterward.
    shouldFailBetaLoad = true;
    send.mockClear();
    await expect(controller.handleExternalUrl('https://beta.example.com/open?session=offline', 'open')).resolves.toBe(false);
    expect(errors).toEqual([{ stage: 'navigate', origin: 'https://beta.example.com' }]);
    expect(controller.peekPendingTargetOrigin()).toBeNull();
    expect(currentTrustedOrigin).toBe('https://alpha.example.com');

    await expect(controller.handleExternalUrl('imcodes://task-mode', 'open')).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://task-mode');
  });

  it('recovers in createPcAppShell when initial deep-link server load fails and preserves prior origin on loadURL error', async () => {
    const store = new ServerStore(tempDir);
    const serverA = store.addServer('https://alpha.example.com', 'Alpha').origin;
    const serverB = store.addServer('https://beta.example.com', 'Beta').origin;
    store.setLastOrigin(serverA);

    let failBeta = true;
    const loadHistory: string[] = [];
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const { ipcMain, handlers } = createMockIpcMain();

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain,
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({
          webPreferences: opts.webPreferences,
          loadSpy: async (u) => {
            loadHistory.push(u);
            if (failBeta && u === serverB) {
              throw new Error('ERR_NAME_NOT_RESOLVED');
            }
          },
        });
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: vi.fn(),
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    // Cold-launch target Beta fails during startup: shell recovers onto lastOrigin (Alpha) cleanly!
    expect(shell.deepLink.queueInitialUrl(`${serverB}/open?session=offline`)).toBe(true);
    await expect(shell.ensureWindow()).resolves.toBeDefined();
    expect(loadHistory).toEqual([serverB, serverA]);
    expect(shell.controller.currentTrustedOrigin()).toBe(serverA);
    expect(shell.deepLink.peekPendingTargetOrigin()).toBeNull();

    createdWin.webContentsEmitter.emit('did-navigate', {}, serverA);
    createdWin.webContentsEmitter.emit('did-finish-load');
    await handlers.get(PC_APP_DEEP_LINK_CHANNELS.setReady)!(
      {
        sender: createdWin.webContents,
        senderFrame: (createdWin.webContents as { mainFrame: { parent: null; url: string } }).mainFrame,
      } as PcAppIpcInvokeEventLike,
      true,
    );

    // Warm external link to offline Beta fails safely while preserving Alpha activeOrigin and subsequent routes.
    await expect(shell.handleExternalDeepLink(`${serverB}/open?session=still-offline`, 'open')).resolves.toBe(false);
    expect(shell.controller.currentTrustedOrigin()).toBe(serverA);
    await expect(shell.handleExternalDeepLink('imcodes://voice', 'open')).resolves.toBe(true);
    expect(createdWin.send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://voice');

    // Once Beta recovers online, external deep link switches and delivers cleanly.
    failBeta = false;
    await expect(shell.handleExternalDeepLink(`${serverB}/open?session=online-now`, 'open')).resolves.toBe(true);
    expect(shell.controller.currentTrustedOrigin()).toBe(serverB);
    await shell.dispose();
  });

  it('integrates cold launch, server switching, and trusted top-frame consumeLaunchUrl inside createPcAppShell', async () => {
    const store = new ServerStore(tempDir);
    const serverA = store.addServer('https://alpha.example.com', 'Alpha').origin;
    const serverB = store.addServer('https://beta.example.com', 'Beta').origin;
    // Clear lastOrigin so cold launch starts from Welcome state when no deep link is present.
    store.setLastOrigin(null);

    const loadHistory: string[] = [];
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const { ipcMain, handlers } = createMockIpcMain();

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain,
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({
          webPreferences: opts.webPreferences,
          loadSpy: (u) => {
            loadHistory.push(u);
          },
        });
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: vi.fn(),
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    // Queue cold-launch deep link before loading initial screen: auto-picks saved Server A instead of Welcome.
    expect(shell.deepLink.queueInitialUrl('imcodes://open?serverId=srv1&session=s1')).toBe(true);
    await shell.ensureWindow();
    expect(loadHistory).toEqual([serverA]);

    // Simulate top-frame navigation finish.
    createdWin.setUrlForTest(`${serverA}/`);
    createdWin.webContentsEmitter.emit('did-navigate', {}, `${serverA}/`);
    createdWin.webContentsEmitter.emit('did-finish-load');

    const consumeHandler = handlers.get(PC_APP_DEEP_LINK_CHANNELS.consumeLaunchUrl)!;
    const mainFrame = (createdWin.webContents as { mainFrame: { parent: null; url: string } }).mainFrame;
    const childFrame = { parent: mainFrame, url: `${serverA}/embed` };
    const wrongOriginFrame = { parent: null, url: 'https://evil.example.com/' };

    // Non-top-frame or wrong-origin sender cannot consume.
    await expect(
      consumeHandler({ sender: createdWin.webContents, senderFrame: childFrame } as PcAppIpcInvokeEventLike),
    ).resolves.toBeNull();
    await expect(
      consumeHandler({ sender: createdWin.webContents, senderFrame: wrongOriginFrame } as PcAppIpcInvokeEventLike),
    ).resolves.toBeNull();

    // Top-frame trusted sender consumes launch deep link once.
    await expect(
      consumeHandler({ sender: createdWin.webContents, senderFrame: mainFrame } as PcAppIpcInvokeEventLike),
    ).resolves.toBe('imcodes://open?serverId=srv1&session=s1');
    await expect(
      consumeHandler({ sender: createdWin.webContents, senderFrame: mainFrame } as PcAppIpcInvokeEventLike),
    ).resolves.toBeNull();

    // Warm argv deep link targeting Server B switches server and queues pending deep link for Beta mount.
    await expect(
      shell.handleExternalArgv(['/opt/IM.codes/imcodes', `${serverB}/open?action=remote-desktop&nodeId=node-7`], 'open'),
    ).resolves.toBe(true);
    expect(loadHistory[loadHistory.length - 1]).toBe(serverB);
    expect(createdWin.focus).toHaveBeenCalled();

    createdWin.setUrlForTest(`${serverB}/`);
    createdWin.webContentsEmitter.emit('did-navigate', {}, `${serverB}/`);
    createdWin.webContentsEmitter.emit('did-finish-load');
    const betaFrame = (createdWin.webContents as { mainFrame: { parent: null; url: string } }).mainFrame;
    await handlers.get(PC_APP_DEEP_LINK_CHANNELS.setReady)!(
      {
        sender: createdWin.webContents,
        senderFrame: betaFrame,
      } as PcAppIpcInvokeEventLike,
      true,
    );
    await expect(
      consumeHandler({
        sender: createdWin.webContents,
        senderFrame: betaFrame,
      } as PcAppIpcInvokeEventLike),
    ).resolves.toBe(`${serverB}/open?action=remote-desktop&nodeId=node-7`);

    // Warm imcodes:// deep link on already-loaded Server B emits push event immediately.
    await expect(shell.handleExternalDeepLink('imcodes://task-mode?serverId=srv2', 'open')).resolves.toBe(true);
    expect(createdWin.send).toHaveBeenCalledWith(PC_APP_DEEP_LINK_CHANNELS.openEvent, 'imcodes://task-mode?serverId=srv2');

    // Welcome screen (`data:` URL) never receives the bridge / consumes pending launches.
    await shell.showServerPicker();
    expect(shell.deepLink.peekPendingTargetOrigin()).toBeNull();

    await shell.dispose();
  });
});
