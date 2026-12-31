import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COOKIE_CSRF, COOKIE_SESSION, type CookieLike, type CookiesChangeEventLike } from '../src/bind.js';
import { PC_APP_LOCALES, tPcApp } from '../src/i18n.js';
import { buildAppMenuTemplate, matchPcAppMenuShortcut, type MenuItemOptionsLike } from '../src/menu.js';
import { MAIN_WINDOW_WEB_PREFERENCES } from '../src/security.js';
import { JSDOM } from 'jsdom';
import { buildServerPromptDataUrl, buildWelcomeDataUrl, openAddServerPrompt } from '../src/server-prompt.js';
import { BIND_FAILURE_PROMPT_ORIGIN } from '../src/bind-failure-prompt.js';
import { MIC_TEST_OVERLAY_ID } from '../src/mic-test.js';
import { PC_APP_SHORTCUTS_CHANNELS, PC_APP_THEME_CHANNELS, createPcAppShell, type ShellWindowLike } from '../src/shell.js';
import {
  PC_APP_VOICE_CHANNELS,
  type PcAppIpcMainLike,
  type PcAppRemoteVoiceEvent,
  type PcAppSpeechModelManifest,
  type PcAppSpeechVariant,
} from '../src/voice-ipc.js';

function createFakeShellWindow(opts: {
  webPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { backgroundThrottling?: boolean };
  loadSpy?: (url: string) => Promise<void> | void;
  cookies?: CookiesChangeEventLike;
}): ShellWindowLike & {
  emitter: EventEmitter;
  webContentsEmitter: EventEmitter;
  lastWebPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { backgroundThrottling?: boolean };
} {
  const emitter = new EventEmitter();
  const webContentsEmitter = new EventEmitter();
  let url = '';
  let destroyed = false;

  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {}),
    ...(opts.cookies ? { cookies: opts.cookies } : {}),
  });

  const webContents = Object.assign(webContentsEmitter, {
    getURL: () => url,
    setWindowOpenHandler: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    toggleDevTools: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    executeJavaScript: vi.fn(async () => undefined),
    session,
  });

  return {
    emitter,
    webContentsEmitter,
    lastWebPreferences: opts.webPreferences,
    isDestroyed: () => destroyed,
    on: (event: 'closed', listener: () => void) => emitter.on(event, listener),
    loadURL: async (nextUrl: string) => {
      await opts.loadSpy?.(nextUrl);
      url = nextUrl;
    },
    webContents,
  };
}

function findMenuItem(items: MenuItemOptionsLike[], id: string): MenuItemOptionsLike | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.submenu) {
      const found = findMenuItem(item.submenu, id);
      if (found) return found;
    }
  }
  return undefined;
}

describe('PC App V1 shell lifecycle, server menu switcher, and sandboxed server prompt', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-shell-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('loads welcome page when no server saved, adds/switches/removes servers via menu, and enforces activeOrigin before loadURL', async () => {
    let latestMenu: MenuItemOptionsLike[] = [];
    const loadEvents: Array<{ url: string; activeOriginAtLoad: string | null }> = [];
    const bindFallbackCalls: Array<string | null> = [];
    const openExternal = vi.fn();
    let createdWin!: ReturnType<typeof createFakeShellWindow>;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: (opts) => {
        expect(opts.webPreferences).toEqual({
          ...MAIN_WINDOW_WEB_PREFERENCES,
          backgroundThrottling: false,
        });
        createdWin = createFakeShellWindow({
          webPreferences: opts.webPreferences,
          loadSpy: (u) => {
            loadEvents.push({ url: u, activeOriginAtLoad: shell.controller.getActiveOrigin() });
          },
        });
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('not called when promptAddServer is stubbed');
      },
      setApplicationMenu: (template) => {
        latestMenu = template;
      },
      openExternal,
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 1 })),
      promptAddServer: vi
        .fn()
        .mockResolvedValueOnce({ origin: 'https://prod.im.codes', label: 'Prod' })
        .mockResolvedValueOnce({ origin: 'http://localhost:3000', label: 'Local' }),
      onBindFallback: (origin) => {
        bindFallbackCalls.push(origin);
      },
    });

    // 1. Initial launch with empty server store -> welcome data URL, activeOrigin stays null
    await shell.ensureWindow();
    expect(shell.controller.getActiveOrigin()).toBeNull();
    expect(shell.controller.currentTrustedOrigin()).toBeNull();
    expect(loadEvents[0]?.url.startsWith('data:text/html')).toBe(true);
    expect(findMenuItem(latestMenu, 'server:none')?.enabled).toBe(false);
    expect(findMenuItem(latestMenu, 'server:bind-fallback')?.enabled).toBe(false);

    // 2. Add first server via menu -> sets activeOrigin BEFORE loadURL & checks radio item
    findMenuItem(latestMenu, 'server:add')?.click?.();
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBe('https://prod.im.codes');
    });
    expect(loadEvents.at(-1)).toEqual({
      url: 'https://prod.im.codes',
      activeOriginAtLoad: 'https://prod.im.codes',
    });
    expect(findMenuItem(latestMenu, 'server:https://prod.im.codes')?.checked).toBe(true);

    // 3. Add second server via menu, then switch back to first via menu radio click
    findMenuItem(latestMenu, 'server:add')?.click?.();
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBe('http://localhost:3000');
    });
    findMenuItem(latestMenu, 'server:https://prod.im.codes')?.click?.();
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBe('https://prod.im.codes');
      expect(findMenuItem(latestMenu, 'server:https://prod.im.codes')?.checked).toBe(true);
    });

    // 4. Phase B bind fallback hook receives exact currentTrustedOrigin
    findMenuItem(latestMenu, 'server:bind-fallback')?.click?.();
    expect(bindFallbackCalls).toEqual(['https://prod.im.codes']);

    // 5. Docs link in Help menu opens via strict allowlist
    findMenuItem(latestMenu, 'help:docs')?.click?.();
    expect(openExternal).toHaveBeenCalledWith('https://docs.im.codes');

    // 6. Remove active server falls back to remaining server; removing last returns to welcome page
    findMenuItem(latestMenu, 'remove:https://prod.im.codes')?.click?.();
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBe('http://localhost:3000');
    });
    findMenuItem(latestMenu, 'remove:http://localhost:3000')?.click?.();
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBeNull();
      expect(loadEvents.at(-1)?.url.startsWith('data:text/html')).toBe(true);
    });
  });

  it('reopens lastOrigin cleanly on next app startup with activeOrigin set prior to loadURL', async () => {
    const first = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });
    await first.addAndSelectServer('https://saved.im.codes/deep', 'Saved');

    const secondLoads: Array<{ url: string; active: string | null }> = [];
    const second = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: (opts) =>
        createFakeShellWindow({
          webPreferences: opts.webPreferences,
          loadSpy: (u) => secondLoads.push({ url: u, active: second.controller.getActiveOrigin() }),
        }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });
    await second.ensureWindow();
    expect(secondLoads).toEqual([{ url: 'https://saved.im.codes', active: 'https://saved.im.codes' }]);
    expect(second.controller.currentTrustedOrigin()).toBe('https://saved.im.codes');
  });

  it('sandboxed add-server prompt enforces zero nodeIntegration/preload, rejects invalid URLs inline, and resolves valid input', async () => {
    const wc = new EventEmitter() as EventEmitter & {
      setWindowOpenHandler: (fn: (d: { url: string }) => { action: 'deny' }) => void;
    };
    let windowOpenFn: ((d: { url: string }) => { action: 'deny' }) | null = null;
    wc.setWindowOpenHandler = (fn) => {
      windowOpenFn = fn;
    };
    const modalEmitter = new EventEmitter();
    const loadedUrls: string[] = [];
    let closed = false;

    const resultPromise = openAddServerPrompt((opts) => {
      expect(opts.webPreferences).toEqual({
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        partition: 'pc-app-prompt-ephemeral',
      });
      return {
        isDestroyed: () => closed,
        close: () => {
          closed = true;
          modalEmitter.emit('closed');
        },
        loadURL: (u: string) => {
          loadedUrls.push(u);
        },
        on: (ev: 'closed', fn: () => void) => modalEmitter.on(ev, fn),
        webContents: wc,
      };
    });

    expect(windowOpenFn!({ url: 'https://evil.example' })).toEqual({ action: 'deny' });

    // Invalid scheme / credential / empty-label submissions re-render inline error without closing
    for (const [badUrl, expectedValue] of [
      ['ftp://insecure.example', 'ftp://insecure.example'],
      ['ftp:21', 'ftp:21'],
      ['javascript:alert(1)', 'javascript:alert(1)'],
      ['https://JavaScript:123', 'JavaScript:123'],
      ['file:123', 'file:123'],
      ['https://foo..com', 'foo..com'],
      ['https://.example.com', '.example.com'],
      ['...', '...'],
      ['https://u:p@host.example', 'u:p@host.example'],
    ] as const) {
      const badEv = { preventDefault: vi.fn() };
      wc.emit('will-navigate', badEv, `https://imcodes-prompt.local/submit?url=${encodeURIComponent(badUrl)}&label=Test`);
      expect(badEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(closed).toBe(false);
      const errHtml = decodeURIComponent(loadedUrls.at(-1)!);
      expect(errHtml).toContain('role="alert"');
      expect(errHtml).toContain(`value="${expectedValue}"`);
    }

    // Bare host or pasted http:// submission normalizes strictly to https:// and closes modal
    const goodEv = { preventDefault: vi.fn() };
    wc.emit('will-navigate', goodEv, 'https://imcodes-prompt.local/submit?url=http%3A%2F%2Fmy.im.codes%2Fpath&label=Office');
    expect(goodEv.preventDefault).toHaveBeenCalledTimes(1);
    await expect(resultPromise).resolves.toEqual({ origin: 'https://my.im.codes', label: 'Office' });
    expect(closed).toBe(true);
  });

  it('renders interactive ServerSetupPage-style welcome screen, supports /connect, /add, /remove, local bound detection, invalid URL errors, and Switch Server menu', async () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-home-'));
    try {
      // Valid ~/.imcodes/server.json is surfaced read-only as a one-click detected entry
      writeFileSync(
        path.join(fakeHome, 'server.json'),
        JSON.stringify({
          serverId: 'srv-1',
          token: 'tok-1',
          workerUrl: 'https://deck.example.com/subpath',
          serverName: 'My Work Mac',
          boundAt: 1000,
        }),
      );

      let latestMenu: MenuItemOptionsLike[] = [];
      let createdWin!: ReturnType<typeof createFakeShellWindow>;

      const shell = createPcAppShell({
        platform: 'darwin',
        appName: 'IM.codes',
        userDataDir: tempDir,
        welcomeLocale: 'zh-CN',
        bindDeps: { imcodesHome: fakeHome },
        createMainWindow: (opts) => {
          createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
          return createdWin;
        },
        createPromptWindow: () => {
          throw new Error('unused');
        },
        setApplicationMenu: (template) => {
          latestMenu = template;
        },
        openExternal: () => {},
        showSaveDialogSync: () => undefined,
        showMessageBox: async () => ({ response: 1 }),
      });

      await shell.ensureWindow();
      const welcomeHtml = decodeURIComponent(createdWin.webContents.getURL().replace('data:text/html;charset=utf-8,', ''));
      expect(welcomeHtml).toContain("default-src 'none'; style-src 'unsafe-inline';");
      expect(welcomeHtml).toContain('选择或添加 IM.codes 服务器');
      expect(welcomeHtml).toContain('https://app.im.codes');
      expect(welcomeHtml).toContain('https://deck.example.com');
      expect(welcomeHtml).toContain('本机已绑定');
      expect(welcomeHtml).toContain('https://imcodes-welcome.local/connect?url=https%3A%2F%2Fdeck.example.com');
      expect(welcomeHtml).toContain('action="https://imcodes-welcome.local/add"');

      // Backward-compatible signature check
      expect(decodeURIComponent(buildWelcomeDataUrl())).toContain('https://app.im.codes');
      expect(decodeURIComponent(buildWelcomeDataUrl(0))).toContain('https://imcodes-welcome.local/add');

      // Invalid URL submission renders inline role="alert" banner, preserves inputs, and never persists to store
      for (const badUrl of [
        'javascript:alert(1)',
        'javascript:123',
        'https://http://JavaScript:123',
        'file:///etc/passwd',
        'file:123',
        'ftp://evil.com',
        'ftp:21',
        'https://foo..com',
        'https://.example.com',
        '...',
        'https://u:p@host.example',
      ]) {
        const badEv = { preventDefault: vi.fn() };
        createdWin.webContentsEmitter.emit(
          'will-navigate',
          badEv,
          `https://imcodes-welcome.local/add?url=${encodeURIComponent(badUrl)}&label=Bad`,
        );
        expect(badEv.preventDefault).toHaveBeenCalled();
        await vi.waitFor(() => {
          const html = decodeURIComponent(createdWin.webContents.getURL());
          expect(html).toContain('role="alert"');
          expect(html).toContain('value="Bad"');
        });
        expect(shell.controller.getActiveOrigin()).toBeNull();
        expect(shell.store.list()).toEqual([]);
      }

      // Submitting valid custom URL via /add persists normalized origin + label and selects server
      const addEv = { preventDefault: vi.fn() };
      createdWin.webContentsEmitter.emit(
        'will-navigate',
        addEv,
        'https://imcodes-welcome.local/add?url=https%3A%2F%2Fcustom.im.codes%2Fapp&label=Custom',
      );
      expect(addEv.preventDefault).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(shell.controller.getActiveOrigin()).toBe('https://custom.im.codes');
      });
      expect(shell.store.list().map((s) => s.origin)).toEqual(['https://custom.im.codes']);

      // Menu has Switch Server… which returns to interactive welcome screen while preserving saved server + Add Server…
      const switchItem = findMenuItem(latestMenu, 'server:switch');
      expect(switchItem).toBeDefined();
      expect(findMenuItem(latestMenu, 'server:add')).toBeDefined();
      switchItem?.click?.();
      await vi.waitFor(() => {
        expect(shell.controller.getActiveOrigin()).toBeNull();
        expect(createdWin.webContents.getURL().startsWith('data:text/html')).toBe(true);
      });
      const returnedHtml = decodeURIComponent(createdWin.webContents.getURL());
      expect(returnedHtml).toContain('https://imcodes-welcome.local/remove?url=https%3A%2F%2Fcustom.im.codes');

      // Clicking remove link deletes custom server and refreshes welcome page without removing default
      const removeEv = { preventDefault: vi.fn() };
      createdWin.webContentsEmitter.emit(
        'will-navigate',
        removeEv,
        'https://imcodes-welcome.local/remove?url=https%3A%2F%2Fcustom.im.codes',
      );
      expect(removeEv.preventDefault).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(shell.store.list()).toEqual([]);
      });

      // Submitting pasted http:// URL via /add upgrades strictly to https:// (forbidding http://)
      const httpAddEv = { preventDefault: vi.fn() };
      createdWin.webContentsEmitter.emit(
        'will-navigate',
        httpAddEv,
        `https://imcodes-welcome.local/add?url=${encodeURIComponent('http://upgraded.im.codes/app')}&label=Upgraded`,
      );
      expect(httpAddEv.preventDefault).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(shell.controller.getActiveOrigin()).toBe('https://upgraded.im.codes');
      });
      expect(shell.store.list().map((s) => s.origin)).toEqual(['https://upgraded.im.codes']);
      findMenuItem(latestMenu, 'server:switch')?.click?.();
      await vi.waitFor(() => {
        expect(shell.controller.getActiveOrigin()).toBeNull();
        expect(createdWin.webContents.getURL().startsWith('data:text/html')).toBe(true);
      });

      // Clicking detected server card connects directly
      const connectEv = { preventDefault: vi.fn() };
      createdWin.webContentsEmitter.emit(
        'will-navigate',
        connectEv,
        'https://imcodes-welcome.local/connect?url=https%3A%2F%2Fdeck.example.com',
      );
      expect(connectEv.preventDefault).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(shell.controller.getActiveOrigin()).toBe('https://deck.example.com');
      });
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('renders fixed external https:// prefix, enforces SHA-256 CSP without unsafe-inline script, and strips pasted/typed prefixes in DOM for both welcome and prompt pages', () => {
    const pages = [
      {
        name: 'welcome',
        html: decodeURIComponent(buildWelcomeDataUrl({ locale: 'zh-CN' }).replace('data:text/html;charset=utf-8,', '')),
        prefixSelector: '.server-setup-url-prefix',
        inputSelector: '#welcome-url',
      },
      {
        name: 'prompt',
        html: decodeURIComponent(buildServerPromptDataUrl({ locale: 'zh-CN' }).replace('data:text/html;charset=utf-8,', '')),
        prefixSelector: '.url-prefix',
        inputSelector: '#url',
      },
    ] as const;

    for (const page of pages) {
      const dom = new JSDOM(page.html, { runScripts: 'dangerously' });
      const doc = dom.window.document;

      const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
      expect(csp).toContain("default-src 'none'; style-src 'unsafe-inline';");
      expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+';/);
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

      const scriptText = doc.querySelector('script')?.textContent ?? '';
      const expectedHash = createHash('sha256').update(scriptText, 'utf8').digest('base64');
      expect(csp).toContain(`script-src 'sha256-${expectedHash}';`);

      const prefix = doc.querySelector(page.prefixSelector);
      expect(prefix?.textContent).toBe('https://');

      const input = doc.querySelector(page.inputSelector) as HTMLInputElement;
      expect(input).toBeTruthy();
      expect(input.value).toBe('');
      expect(input.getAttribute('placeholder')).toBe('app.im.codes');

      // Simulate paste of repeated/http schemes
      const pasteEv = new dom.window.Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData?: { getData(type: string): string };
      };
      pasteEv.clipboardData = {
        getData: (type: string) => (type === 'text/plain' ? 'HTTP://https://foo.com:8443/app' : ''),
      };
      input.dispatchEvent(pasteEv);
      expect(pasteEv.defaultPrevented).toBe(true);
      expect(input.value).toBe('foo.com:8443/app');

      // Simulate input typing https:// prefix or query string URL
      input.value = 'https://my.imcodes.cn/?next=https://other.com';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      expect(input.value).toBe('my.imcodes.cn/?next=https://other.com');

      dom.window.close();
    }
  });

  it('silently ignores missing, corrupt, or non-https local server.json when building welcome screen', async () => {
    const badHome = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-badhome-'));
    try {
      writeFileSync(path.join(badHome, 'server.json'), '{not-valid-json');
      let createdWin!: ReturnType<typeof createFakeShellWindow>;
      const shell = createPcAppShell({
        platform: 'linux',
        appName: 'IM.codes',
        userDataDir: tempDir,
        bindDeps: { imcodesHome: badHome },
        createMainWindow: (opts) => {
          createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
          return createdWin;
        },
        createPromptWindow: () => {
          throw new Error('unused');
        },
        setApplicationMenu: () => {},
        openExternal: () => {},
        showSaveDialogSync: () => undefined,
        showMessageBox: async () => ({ response: 1 }),
      });

      await shell.ensureWindow();
      const html = decodeURIComponent(createdWin.webContents.getURL());
      expect(html).toContain('https://app.im.codes');
      expect(shell.controller.getActiveOrigin()).toBeNull();
    } finally {
      rmSync(badHome, { recursive: true, force: true });
    }
  });

  it('adds Cmd+, Settings… menu item on macOS, disabled on welcome screen and guarded by trusted origin when connected', async () => {
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    let latestMenu: MenuItemOptionsLike[] = [];

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const topFrame = {
          get url() {
            return createdWin.webContents.getURL();
          },
          isDestroyed: () => false,
          parent: null,
        };
        (createdWin.webContents as { mainFrame?: unknown }).mainFrame = topFrame;
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        latestMenu = template;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    await shell.ensureWindow();
    // Welcome screen: Settings… exists with CmdOrCtrl+, accelerator but disabled and no-op
    let settingsItem = findMenuItem(latestMenu, 'app:settings');
    expect(settingsItem).toBeDefined();
    expect(settingsItem?.accelerator).toBe('CmdOrCtrl+,');
    expect(settingsItem?.enabled).toBe(false);
    settingsItem?.click?.();
    expect(createdWin.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Connect to trusted origin via welcome connect action: Settings… becomes enabled and dispatches imcodes:open-settings
    const connectEv = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit(
      'will-navigate',
      connectEv,
      'https://imcodes-welcome.local/connect?url=https%3A%2F%2Fapp.im.codes',
    );
    await vi.waitFor(() => {
      expect(shell.controller.getActiveOrigin()).toBe('https://app.im.codes');
      expect(createdWin.webContents.getURL()).toBe('https://app.im.codes');
      expect(findMenuItem(latestMenu, 'app:settings')?.enabled).toBe(true);
    });
    settingsItem = findMenuItem(latestMenu, 'app:settings');
    settingsItem?.click?.();
    expect(createdWin.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(createdWin.webContents.executeJavaScript).toHaveBeenCalledWith(
      'window.dispatchEvent(new CustomEvent("imcodes:open-settings"))',
      true,
    );

    // If webContents navigated away to an untrusted origin, did-navigate disables Settings… and click is a safe no-op
    (createdWin.webContents.executeJavaScript as ReturnType<typeof vi.fn>).mockClear();
    await createdWin.loadURL('https://evil.example/');
    createdWin.webContentsEmitter.emit('did-navigate');
    settingsItem = findMenuItem(latestMenu, 'app:settings');
    expect(settingsItem?.enabled).toBe(false);
    settingsItem?.click?.();
    expect(createdWin.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('omits macOS app:settings menu item on non-darwin platforms', async () => {
    let latestMenu: MenuItemOptionsLike[] = [];
    const shell = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        latestMenu = template;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    await shell.ensureWindow();
    expect(findMenuItem(latestMenu, 'app:settings')).toBeUndefined();
  });

  it('builds localized native menus across all 7 locales while preserving item IDs and accelerators', () => {
    const enMenu = buildAppMenuTemplate({
      platform: 'darwin',
      appName: 'IM.codes',
      locale: 'en',
      servers: [{ origin: 'https://app.im.codes', label: 'Prod', addedAt: 1 }],
      activeOrigin: 'https://app.im.codes',
      onSelectServer: () => {},
      onAddServer: () => {},
      onSwitchServer: () => {},
      onRemoveServer: () => {},
      onOpenSettings: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });

    const collectIdsAndAccelerators = (items: MenuItemOptionsLike[]): Array<[string | undefined, string | undefined]> => {
      const out: Array<[string | undefined, string | undefined]> = [];
      for (const item of items) {
        if (item.id && !item.id.startsWith('server:http') && !item.id.startsWith('remove:http')) {
          out.push([item.id, item.accelerator]);
        }
        if (item.submenu) {
          out.push(...collectIdsAndAccelerators(item.submenu));
        }
      }
      return out;
    };
    const expectedIds = collectIdsAndAccelerators(enMenu);

    for (const locale of PC_APP_LOCALES) {
      const menu = buildAppMenuTemplate({
        platform: 'darwin',
        appName: 'IM.codes',
        locale,
        servers: [{ origin: 'https://app.im.codes', label: 'Prod', addedAt: 1 }],
        activeOrigin: 'https://app.im.codes',
        onSelectServer: () => {},
        onAddServer: () => {},
        onSwitchServer: () => {},
        onRemoveServer: () => {},
        onOpenSettings: () => {},
        onReload: () => {},
        onForceReload: () => {},
        onToggleDevTools: () => {},
        onClearSession: () => {},
        onBindFallback: () => {},
        onOpenDocs: () => {},
      });
      expect(collectIdsAndAccelerators(menu)).toEqual(expectedIds);
      expect(findMenuItem(menu, 'app:settings')?.label).toBe(tPcApp(locale, 'menu.app.settings'));
      expect(findMenuItem(menu, 'app:settings')?.accelerator).toBe('CmdOrCtrl+,');
      expect(findMenuItem(menu, 'server:switch')?.label).toBe(tPcApp(locale, 'menu.server.switch'));
      expect(findMenuItem(menu, 'server:add')?.label).toBe(tPcApp(locale, 'menu.server.add'));
      expect(findMenuItem(menu, 'voice:model-system')?.label).toBe(tPcApp(locale, 'menu.voice.system'));
      expect(findMenuItem(menu, 'voice:model-qwen3-0.6b')?.label).toBe(tPcApp(locale, 'menu.voice.qwen06b'));
      expect(findMenuItem(menu, 'voice:model-qwen3-1.7b')?.label).toBe(tPcApp(locale, 'menu.voice.qwen17b'));
      expect(findMenuItem(menu, 'voice:mic-test')?.label).toBe(tPcApp(locale, 'menu.voice.micTest'));
      expect(findMenuItem(menu, 'voice:global-input')?.label).toBe(tPcApp(locale, 'menu.voice.globalInput'));
      expect(findMenuItem(menu, 'voice:global-input')?.label).toContain('Shift');
      expect(findMenuItem(menu, 'view:status-ticker')?.label).toBe(tPcApp(locale, 'menu.view.statusTickerMac'));
      expect(findMenuItem(menu, 'help:docs')?.label).toBe(tPcApp(locale, 'menu.help.docs'));
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.edit.label'))).toBeDefined();
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.view.label'))).toBeDefined();
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.server.label'))).toBeDefined();
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.voice.label'))).toBeDefined();
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.window.label'))).toBeDefined();
      expect(menu.find((m) => m.label === tPcApp(locale, 'menu.help.label'))).toBeDefined();
    }

    const zhMenu = buildAppMenuTemplate({
      platform: 'darwin',
      appName: 'IM.codes',
      locale: 'zh-CN',
      servers: [],
      activeOrigin: null,
      onSelectServer: () => {},
      onAddServer: () => {},
      onSwitchServer: () => {},
      onRemoveServer: () => {},
      onOpenSettings: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    expect(findMenuItem(zhMenu, 'app:settings')?.label).toBe('设置…');
    expect(findMenuItem(zhMenu, 'server:none')?.label).toBe('未保存服务器');
    expect(findMenuItem(zhMenu, 'server:switch')?.label).toBe('切换服务器…');
  });

  it('syncs active locale in real time from active-origin imcodes_lang cookie, ignores untrusted origins and malformed values, and persists across restarts', async () => {
    const cookieEmitter = new EventEmitter();
    const initialCookies: CookieLike[] = [];
    const cookies: CookiesChangeEventLike = {
      on: (event, listener) => cookieEmitter.on(event, listener),
      get: async ({ name }) => initialCookies.filter((c) => c.name === name),
    };

    const menus: MenuItemOptionsLike[][] = [];
    const dialogPrompts: Array<{ title: string; message: string; buttons: string[] }> = [];
    let createdWin!: ReturnType<typeof createFakeShellWindow>;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies });
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        menus.push(template);
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, opts) => {
        dialogPrompts.push({ title: opts.title, message: opts.message, buttons: opts.buttons });
        return { response: 0 };
      },
    });

    await shell.addAndSelectServer('https://prod.im.codes', 'Prod');
    expect(shell.getLocale()).toBe('en');
    expect(findMenuItem(menus.at(-1)!, 'app:settings')?.label).toBe('Settings…');

    // Untrusted/inactive origin imcodes_lang cookie MUST be ignored (§4.7)
    cookieEmitter.emit(
      'changed',
      {},
      { name: 'imcodes_lang', value: 'zh-CN', domain: 'evil.example', path: '/' },
      'explicit',
      false,
    );
    expect(shell.getLocale()).toBe('en');

    // Malformed URI cookie value on trusted origin MUST NOT throw and keeps current locale
    cookieEmitter.emit(
      'changed',
      {},
      { name: 'imcodes_lang', value: '%ZZ', domain: 'prod.im.codes', path: '/' },
      'explicit',
      false,
    );
    expect(shell.getLocale()).toBe('en');

    // Trusted active origin imcodes_lang cookie updates menu + dialogs immediately and persists locale.json
    cookieEmitter.emit(
      'changed',
      {},
      { name: 'imcodes_lang', value: 'zh-CN', domain: 'prod.im.codes', path: '/' },
      'explicit',
      false,
    );
    await vi.waitFor(() => {
      expect(shell.getLocale()).toBe('zh-CN');
      expect(findMenuItem(menus.at(-1)!, 'app:settings')?.label).toBe('设置…');
      expect(findMenuItem(menus.at(-1)!, 'server:switch')?.label).toBe('切换服务器…');
    });

    // Triggering Remove Server dialog uses the synced locale
    findMenuItem(menus.at(-1)!, 'remove:https://prod.im.codes')?.click?.();
    await vi.waitFor(() => {
      expect(dialogPrompts.at(-1)).toEqual({
        title: '移除服务器',
        message: '确定从已保存服务器中移除 https://prod.im.codes 吗？',
        buttons: ['取消', '移除'],
      });
    });

    // Persisted locale survives shell restart even before any server loads or when OS welcomeLocale is 'en'
    const persistedJson = JSON.parse(readFileSync(path.join(tempDir, 'locale.json'), 'utf8'));
    expect(persistedJson).toEqual({ version: 1, locale: 'zh-CN' });

    const restartedMenus: MenuItemOptionsLike[][] = [];
    let restartedWin!: ReturnType<typeof createFakeShellWindow>;
    const restarted = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      createMainWindow: (opts) => {
        restartedWin = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies });
        return restartedWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        restartedMenus.push(template);
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });
    await restarted.ensureWindow();
    expect(restarted.getLocale()).toBe('zh-CN');
    expect(findMenuItem(restartedMenus.at(-1)!, 'app:settings')?.label).toBe('设置…');

    // did-finish-load reads imcodes_lang cookie for the active trusted origin
    initialCookies.push({ name: 'imcodes_lang', value: 'ja', domain: 'prod.im.codes', path: '/' });
    restartedWin.webContentsEmitter.emit('did-finish-load');
    await vi.waitFor(() => {
      expect(restarted.getLocale()).toBe('ja');
      expect(findMenuItem(restartedMenus.at(-1)!, 'server:switch')?.label).toBe('サーバーを切り替え…');
    });
  });

  it('restores and focuses the main window on focusWindow() and webContents focus while minimized', async () => {
    let minimized = true;
    const restore = vi.fn(() => { minimized = false; });
    const show = vi.fn();
    const focus = vi.fn();
    const focusApp = vi.fn();

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      focusApp,
      createMainWindow: (opts) => {
        const base = createFakeShellWindow({ webPreferences: opts.webPreferences });
        return Object.assign(base, {
          isMinimized: () => minimized,
          restore,
          show,
          focus,
        });
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    const win = await shell.ensureWindow();
    // Notification click / dock activation restores minimized window and focuses app
    await shell.focusWindow();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);
    expect(minimized).toBe(false);

    // WebContents focus event (e.g. renderer window.focus() from Notification click) also restores if minimized
    minimized = true;
    (win as unknown as { webContentsEmitter: EventEmitter }).webContentsEmitter.emit('focus');
    expect(restore).toHaveBeenCalledTimes(2);
    expect(minimized).toBe(false);
  });

  it('renders Microphone submenu and Windows VRAM model hints in voice:menu, and keeps voice menu null on linux', async () => {
    const linuxTemplate = buildAppMenuTemplate({
      platform: 'linux',
      appName: 'IM.codes',
      locale: 'en',
      servers: [],
      activeOrigin: null,
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    expect(findMenuItem(linuxTemplate, 'voice:menu')).toBeUndefined();

    const winTemplate = buildAppMenuTemplate({
      platform: 'win32',
      appName: 'IM.codes',
      locale: 'en',
      servers: [],
      activeOrigin: null,
      speechModelStatus: {
        selectedModel: 'qwen3-0.6b',
        activeBackend: 'qwen3-0.6b',
        state: 'ready',
        progress: 1,
        downloadedBytes: 100,
        totalBytes: 100,
        mlxSupported: false,
        localAsrSupported: true,
        executionProvider: 'cpu',
        gpuName: 'NVIDIA GeForce GT 1030',
        vramMb: 2048,
        models: {
          'qwen3-0.6b': { state: 'ready', progress: 1, downloadedBytes: 100, totalBytes: 100, modelDir: 'C:\\models\\0.6b' },
          'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 100, modelDir: 'C:\\models\\1.7b' },
        },
      },
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    expect(findMenuItem(winTemplate, 'voice:menu')).toBeDefined();
    expect(findMenuItem(winTemplate, 'voice:model-qwen3-0.6b')?.label).toContain(tPcApp('en', 'menu.voice.win.qwen06b'));
    expect(findMenuItem(winTemplate, 'voice:model-qwen3-1.7b')?.label).toContain(tPcApp('en', 'menu.voice.win.qwen17b'));
    expect(findMenuItem(winTemplate, 'voice:status')?.label).toBe(tPcApp('en', 'menu.voice.statusReadyCpu'));
    expect(findMenuItem(winTemplate, 'voice:global-input')?.label).toBe(tPcApp('en', 'menu.voice.globalInput'));

    const menus: MenuItemOptionsLike[][] = [];
    let deviceListCalls = 0;
    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      voiceDeps: {
        speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
        runHelperAsync: async (_bin, args) => {
          if (args[0] === 'devices') {
            deviceListCalls += 1;
            return JSON.stringify(
              deviceListCalls === 1
                ? [
                    { uid: 'mic-1', name: 'MacBook Pro Mic', transport: 'builtin', isDefault: true, isPhysical: true },
                    { uid: 'bt-1', name: 'AirPods', transport: 'bluetooth', isDefault: false, isPhysical: false },
                  ]
                : [
                    { uid: 'mic-1', name: 'MacBook Pro Mic', transport: 'builtin', isDefault: false, isPhysical: true },
                    { uid: 'usb-1', name: 'Shure MV7', transport: 'usb', isDefault: true, isPhysical: true },
                  ],
            );
          }
          return JSON.stringify({ mic: 'authorized', speech: 'authorized', speechAvailable: true });
        },
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        menus.push(template);
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.ensureWindow();
    await vi.waitFor(() => {
      const latest = menus.at(-1)!;
      expect(findMenuItem(latest, 'voice:mic:mic-1')).toBeDefined();
    });

    const initialMenu = menus.at(-1)!;
    expect(findMenuItem(initialMenu, 'voice:mic-menu')?.label).toBe('Microphone');
    expect(findMenuItem(initialMenu, 'voice:mic-auto')?.checked).toBe(true);
    expect(findMenuItem(initialMenu, 'voice:mic:mic-1')?.label).toBe('MacBook Pro Mic (Default)');
    expect(findMenuItem(initialMenu, 'voice:mic:bt-1')?.label).toBe('AirPods (Bluetooth)');

    findMenuItem(initialMenu, 'voice:mic:bt-1')?.click?.();
    await vi.waitFor(() => {
      const latest = menus.at(-1)!;
      expect(shell.voice.getSelectedInputDevice()).toBe('bt-1');
      expect(findMenuItem(latest, 'voice:mic:bt-1')?.checked).toBe(true);
      expect(findMenuItem(latest, 'voice:mic-auto')?.checked).toBe(false);
    });

    findMenuItem(menus.at(-1)!, 'voice:mic-refresh')?.click?.();
    await vi.waitFor(() => {
      const latest = menus.at(-1)!;
      expect(findMenuItem(latest, 'voice:mic:usb-1')?.label).toBe('Shure MV7 (Default)');
      expect(findMenuItem(latest, 'voice:mic:bt-1')).toBeUndefined();
    });
  });

  it('mounts in-page floating Microphone Test overlay inside mainWindow without opening a separate BrowserWindow, skips select rebuilds on level ticks, and stops listening on close', async () => {
    const menus: MenuItemOptionsLike[][] = [];
    const createPromptWindowSpy = vi.fn(() => {
      throw new Error('should not open separate BrowserWindow for mic test');
    });
    let mainWin: ReturnType<typeof createFakeShellWindow> | null = null;
    const spawnedChildren: Array<{
      args: string[];
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    }> = [];

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      voiceDeps: {
        speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
        getMediaAccessStatus: () => 'granted',
        runHelperAsync: async (_bin, args) => {
          if (args[0] === 'devices') {
            return JSON.stringify([
              { uid: 'bt-1', name: 'AirPods Pro', transport: 'bluetooth', isDefault: true, isPhysical: false },
              { uid: 'usb-1', name: 'LG USB Audio', transport: 'usb', isDefault: false, isPhysical: true },
            ]);
          }
          return JSON.stringify({ mic: 'authorized', speech: 'authorized', speechAvailable: true });
        },
        spawnHelper: (_bin, args) => {
          const em = new EventEmitter();
          const child = Object.assign(em, {
            args,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            stdin: { write: vi.fn(), end: vi.fn() },
            kill: vi.fn(() => {
              em.emit('exit', 0);
            }),
          });
          spawnedChildren.push(child);
          return child as unknown as import('node:child_process').ChildProcess;
        },
      },
      createMainWindow: (opts) => {
        mainWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        return mainWin;
      },
      createPromptWindow: createPromptWindowSpy,
      setApplicationMenu: (template) => {
        menus.push(template);
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.ensureWindow();
    const micTestItem = findMenuItem(menus.at(-1)!, 'voice:mic-test');
    expect(micTestItem).toBeDefined();

    // While on welcome data: page (no trusted origin), clicking Microphone Test does not inject into data: or open a window
    micTestItem?.click?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(createPromptWindowSpy).not.toHaveBeenCalled();
    expect(mainWin!.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Connect to a trusted server origin, then open Voice -> Microphone Test…
    await shell.addAndSelectServer('https://app.im.codes', 'App');
    findMenuItem(menus.at(-1)!, 'voice:mic-test')?.click?.();
    await vi.waitFor(() => {
      expect(mainWin!.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    });
    expect(createPromptWindowSpy).not.toHaveBeenCalled();

    const injectedScript = (mainWin!.webContents.executeJavaScript as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(injectedScript).toContain(MIC_TEST_OVERLAY_ID);
    expect(injectedScript).toContain('window.__IMCODES_PC_APP__');

    // Execute the injected overlay script inside a minimal DOM/voice harness to verify UI behavior end-to-end
    const elements = new Map<string, FakeDomElement>();
    type FakeDomElement = {
      id: string;
      className: string;
      tagName: string;
      style: Record<string, string>;
      textContent: string;
      value: string;
      children: FakeDomElement[];
      options?: FakeDomElement[];
      parentNode: FakeDomElement | null;
      listeners: Map<string, Array<(ev?: unknown) => void>>;
      _innerHTMLChanges: number;
      appendChild: (child: FakeDomElement) => FakeDomElement;
      removeChild: (child: FakeDomElement) => void;
      addEventListener: (ev: string, fn: (ev?: unknown) => void) => void;
      dispatchEvent: (ev: string, payload?: unknown) => void;
      focus?: () => void;
      get innerHTML(): string;
      set innerHTML(v: string);
    };
    const makeEl = (tagName: string): FakeDomElement => {
      const listeners = new Map<string, Array<(ev?: unknown) => void>>();
      const el: FakeDomElement = {
        id: '',
        className: '',
        tagName,
        style: {},
        textContent: '',
        value: '',
        children: [],
        ...(tagName === 'select' ? { options: [] } : {}),
        parentNode: null,
        listeners,
        _innerHTMLChanges: 0,
        appendChild(child) {
          child.parentNode = el;
          el.children.push(child);
          if (tagName === 'select') el.options = el.children;
          if (child.id) elements.set(child.id, child);
          return child;
        },
        removeChild(child) {
          el.children = el.children.filter((c) => c !== child);
          child.parentNode = null;
          if (child.id) elements.delete(child.id);
        },
        addEventListener(ev, fn) {
          const arr = listeners.get(ev) ?? [];
          arr.push(fn);
          listeners.set(ev, arr);
        },
        dispatchEvent(ev, payload) {
          for (const fn of listeners.get(ev) ?? []) fn(payload);
        },
        get innerHTML() {
          return '';
        },
        set innerHTML(_v: string) {
          el._innerHTMLChanges += 1;
          el.children = [];
          if (tagName === 'select') el.options = [];
        },
      };
      return el;
    };
    const bodyEl = makeEl('body');
    const fakeDocument = {
      body: bodyEl,
      documentElement: bodyEl,
      createElement: (tag: string) => makeEl(tag),
      getElementById: (id: string) => elements.get(id) ?? null,
    };
    const voiceSubscribers = new Set<(ev: unknown) => void>();
    const stopListeningMock = vi.fn(async () => {});
    const startListeningMock = vi.fn(async () => ({ ok: true }));
    const setInputDeviceMock = vi.fn(async (uid: string) => uid);
    const fakeWindow: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __IMCODES_PC_APP__: {
        voice: {
          getInputDevices: vi.fn(async () => [
            { uid: 'bt-1', name: 'AirPods Pro', transport: 'bluetooth', isDefault: true, isPhysical: false },
            { uid: 'usb-1', name: 'LG USB Audio', transport: 'usb', isDefault: false, isPhysical: true },
          ]),
          getInputDevice: vi.fn(async () => 'auto'),
          setInputDevice: setInputDeviceMock,
          getSpeechModelStatus: vi.fn(async () => ({
            selectedModel: 'system',
            activeBackend: 'system',
            state: 'downloading',
            progress: 0.42125,
            downloadedBytes: 42125,
            totalBytes: 100000,
            mlxSupported: true,
            downloadingModel: 'qwen3-0.6b',
            models: {
              'qwen3-0.6b': { state: 'downloading', progress: 0.42125, downloadedBytes: 42125, totalBytes: 100000, modelDir: '/m/06' },
              'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 100000, modelDir: '/m/17' },
            },
          })),
          startListening: startListeningMock,
          stopListening: stopListeningMock,
          subscribe: vi.fn((fn: (ev: unknown) => void) => {
            voiceSubscribers.add(fn);
            return () => { voiceSubscribers.delete(fn); };
          }),
        },
      },
    };
    const runner = new Function('window', 'document', `return ${injectedScript}`);
    expect(runner(fakeWindow, fakeDocument)).toEqual({ mounted: true });

    const overlay = elements.get(MIC_TEST_OVERLAY_ID)!;
    expect(overlay).toBeDefined();
    expect(overlay.style.position).toBe('fixed');
    const selectEl = elements.get('imcodes-mic-test-select')!;
    const waveformEl = elements.get('imcodes-mic-test-waveform')!;
    expect(waveformEl.children).toHaveLength(16);

    await vi.waitFor(() => {
      expect(selectEl.children).toHaveLength(3);
      expect(elements.get('imcodes-mic-test-model-badge')!.textContent).toContain('Qwen3-ASR 0.6B (42.125%)');
    });
    const initialRebuilds = selectEl._innerHTMLChanges;

    // Click Start Test, emit level + transcript ticks, and verify <select> is NOT rebuilt on level updates
    elements.get('imcodes-mic-test-toggle')!.dispatchEvent('click');
    await vi.waitFor(() => expect(startListeningMock).toHaveBeenCalledTimes(1));

    for (const sub of voiceSubscribers) {
      sub({ type: 'start' });
      sub({ type: 'level', value: 0.72 });
      sub({ type: 'level', value: 0.45 });
      sub({ type: 'result', text: 'floating mic test', isFinal: true });
    }
    expect(selectEl._innerHTMLChanges).toBe(initialRebuilds);
    expect(elements.get('imcodes-mic-test-level-pct')!.textContent).toBe('45%');
    expect(waveformEl.children[15].style.height).not.toBe('4px');
    expect(elements.get('imcodes-mic-test-transcript')!.textContent).toBe('floating mic test');

    // Switching device persists uid and aborts + restarts listening cleanly
    selectEl.value = 'usb-1';
    selectEl.dispatchEvent('change');
    await vi.waitFor(() => {
      expect(setInputDeviceMock).toHaveBeenCalledWith('usb-1');
      expect(startListeningMock).toHaveBeenCalledTimes(2);
    });
    expect(stopListeningMock).toHaveBeenCalledWith({ abort: true });

    // Confirm menu item uses the exact 400ms download status polling interval inside floating overlay
    expect(injectedScript).toContain('setInterval(refreshModelStatus, 400)');
    expect(findMenuItem(
      buildAppMenuTemplate({
        platform: 'darwin',
        appName: 'IM.codes',
        locale: 'en',
        servers: [],
        activeOrigin: null,
        speechModelStatus: {
          selectedModel: 'system',
          activeBackend: 'system',
          state: 'idle',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 1000,
          mlxSupported: true,
          downloadingModel: 'qwen3-0.6b',
          models: {
            'qwen3-0.6b': { state: 'downloading', progress: 0.37125, downloadedBytes: 37125, totalBytes: 100000, modelDir: '/tmp/06' },
            'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 2000, modelDir: '/tmp/17' },
          },
        },
        onSelectServer: () => {},
        onAddServer: () => {},
        onRemoveServer: () => {},
        onReload: () => {},
        onForceReload: () => {},
        onToggleDevTools: () => {},
        onClearSession: () => {},
        onBindFallback: () => {},
        onOpenDocs: () => {},
      }),
      'voice:status',
    )?.label).toBe('Status: Downloading (37.125%)…');

    // Closing overlay via × unsubscribes, stops active test listening, and removes DOM node
    elements.get('imcodes-mic-test-close')!.dispatchEvent('click');
    expect(elements.get(MIC_TEST_OVERLAY_ID)).toBeUndefined();
    expect(voiceSubscribers.size).toBe(0);
    expect(stopListeningMock).toHaveBeenLastCalledWith({ abort: true });
  });

  it('shows per-model readiness, download progress, and unsupported gating in the Voice menu', () => {
    const baseOpts = {
      platform: 'darwin' as const,
      appName: 'IM.codes',
      locale: 'en',
      servers: [],
      activeOrigin: null,
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    };

    const downloadingMenu = buildAppMenuTemplate({
      ...baseOpts,
      speechModelStatus: {
        selectedModel: 'system',
        activeBackend: 'system',
        state: 'downloading',
        progress: 0.42125,
        downloadedBytes: 42125,
        totalBytes: 100000,
        mlxSupported: true,
        downloadingModel: 'qwen3-0.6b',
        models: {
          'qwen3-0.6b': { state: 'downloading', progress: 0.42125, downloadedBytes: 42125, totalBytes: 100000, modelDir: '/m/06' },
          'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 100000, modelDir: '/m/17' },
        },
      },
    });
    expect(findMenuItem(downloadingMenu, 'voice:model-system')?.checked).toBe(true);
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-0.6b')?.checked).toBe(false);
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-0.6b')?.enabled).toBe(false);
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-0.6b')?.label).toContain('Downloading 42.125%');

    // Boundary check: NaN clamps to 0.000% and >1 clamps to 100.000%
    const clampedMenu = buildAppMenuTemplate({
      ...baseOpts,
      speechModelStatus: {
        selectedModel: 'system',
        activeBackend: 'system',
        state: 'downloading',
        progress: Number.NaN,
        downloadedBytes: 0,
        totalBytes: 100,
        mlxSupported: true,
        downloadingModel: 'qwen3-0.6b',
        models: {
          'qwen3-0.6b': { state: 'downloading', progress: 1.5, downloadedBytes: 150, totalBytes: 100, modelDir: '/m/06' },
          'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 100, modelDir: '/m/17' },
        },
      },
    });
    expect(findMenuItem(clampedMenu, 'voice:model-qwen3-0.6b')?.label).toContain('Downloading 100.000%');
    expect(findMenuItem(clampedMenu, 'voice:status')?.label).toBe('Status: Downloading (100.000%)…');

    const nanMenu = buildAppMenuTemplate({
      ...baseOpts,
      speechModelStatus: {
        selectedModel: 'system',
        activeBackend: 'system',
        state: 'downloading',
        progress: Number.NaN,
        downloadedBytes: 0,
        totalBytes: 100,
        mlxSupported: true,
        downloadingModel: null,
      },
    });
    expect(findMenuItem(nanMenu, 'voice:status')?.label).toBe('Status: Downloading (0.000%)…');
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-1.7b')?.checked).toBe(false);
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-1.7b')?.enabled).toBe(true);
    expect(findMenuItem(downloadingMenu, 'voice:model-qwen3-1.7b')?.label).toContain('Not Downloaded');

    const readyMenu = buildAppMenuTemplate({
      ...baseOpts,
      speechModelStatus: {
        selectedModel: 'qwen3-0.6b',
        activeBackend: 'qwen3-0.6b',
        state: 'ready',
        progress: 1,
        downloadedBytes: 100,
        totalBytes: 100,
        mlxSupported: true,
        downloadingModel: null,
        models: {
          'qwen3-0.6b': { state: 'ready', progress: 1, downloadedBytes: 100, totalBytes: 100, modelDir: '/m/06' },
          'qwen3-1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 100, modelDir: '/m/17' },
        },
      },
    });
    expect(findMenuItem(readyMenu, 'voice:model-system')?.checked).toBe(false);
    expect(findMenuItem(readyMenu, 'voice:model-qwen3-0.6b')?.checked).toBe(true);
    expect(findMenuItem(readyMenu, 'voice:model-qwen3-0.6b')?.enabled).toBe(true);
    expect(findMenuItem(readyMenu, 'voice:model-qwen3-0.6b')?.label).toContain('(Ready)');

    const unsupportedMenu = buildAppMenuTemplate({
      ...baseOpts,
      speechModelStatus: {
        selectedModel: 'system',
        activeBackend: 'system',
        state: 'unsupported',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 100,
        mlxSupported: false,
        downloadingModel: null,
        models: {
          'qwen3-0.6b': { state: 'unsupported', progress: 0, downloadedBytes: 0, totalBytes: 100, modelDir: '/m/06' },
          'qwen3-1.7b': { state: 'unsupported', progress: 0, downloadedBytes: 0, totalBytes: 100, modelDir: '/m/17' },
        },
      },
    });
    expect(findMenuItem(unsupportedMenu, 'voice:model-system')?.checked).toBe(true);
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-0.6b')?.checked).toBe(false);
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-0.6b')?.enabled).toBe(false);
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-0.6b')?.label).toContain('(Unsupported)');
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-1.7b')?.checked).toBe(false);
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-1.7b')?.enabled).toBe(false);
    expect(findMenuItem(unsupportedMenu, 'voice:model-qwen3-1.7b')?.label).toContain('(Unsupported)');
  });

  it('prompts low-VRAM warning on win32 when manually selecting qwen3-1.7b with < 4 GB VRAM and defaults to 0.6b when declined', async () => {
    const menus: MenuItemOptionsLike[][] = [];
    const promptBoxes: Array<{ title?: string; message: string; buttons?: string[] }> = [];
    const weights = Buffer.from('win-model');
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(weights).digest('hex');

    let boxResponse = 0; // 0 = Use Recommended 0.6B, 1 = Continue with 1.7B
    const shell = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'en',
      voiceDeps: {
        winSpeechHelperPath: 'C:\\IM.codes\\resources\\imcodes-speech-win.exe',
        mirrorOrigins: ['https://hf-mirror.com'],
        fetchModel: async () => new Response(new Uint8Array(weights), { status: 200 }),
        manifests: {
          '0.6b': {
            choice: 'qwen3-0.6b',
            variant: '0.6b',
            repoId: 'csukuangfj2/test-06b',
            revision: 'r06',
            files: [{ filename: 'encoder.int8.onnx', expectedSize: weights.length, expectedSha256: sha }],
          },
          '1.7b': {
            choice: 'qwen3-1.7b',
            variant: '1.7b',
            repoId: 'ilmina/test-17b',
            revision: 'r17',
            files: [{ filename: 'encoder.int8.onnx', expectedSize: weights.length, expectedSha256: sha }],
          },
        },
        runHelperAsync: async (_bin, args) => {
          if (args[0] === 'probe') {
            return JSON.stringify({
              ok: true,
              gpuName: 'NVIDIA GeForce GT 1030',
              vramMb: 2048,
              provider: 'cpu',
              localAsrSupported: true,
            });
          }
          return '[]';
        },
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        menus.push(template);
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async (_win, options) => {
        promptBoxes.push(options);
        return { response: boxResponse };
      },
    });

    await shell.ensureWindow();
    await vi.waitFor(() => {
      expect(shell.voice.getSpeechModelStatusSync().vramMb).toBe(2048);
    });

    findMenuItem(menus.at(-1)!, 'voice:model-qwen3-1.7b')?.click?.();
    await vi.waitFor(() => {
      expect(promptBoxes).toHaveLength(1);
    });
    expect(promptBoxes[0]!.message).toContain('2.0 GB');
    await vi.waitFor(() => {
      expect(shell.voice.getSpeechModel()).toBe('qwen3-0.6b');
    });

    boxResponse = 1;
    findMenuItem(menus.at(-1)!, 'voice:model-qwen3-1.7b')?.click?.();
    await vi.waitFor(() => {
      expect(promptBoxes).toHaveLength(2);
      expect(shell.voice.getSpeechModel()).toBe('qwen3-1.7b');
    });

    await shell.voice.dispose();
  });

  it('includes Check for Updates in macOS App menu and Windows/Linux Help menu and wires onCheckForUpdates through createPcAppShell', async () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      let latestMenu: MenuItemOptionsLike[] = [];
      let checkCount = 0;
      const shell = createPcAppShell({
        platform,
        appName: 'IM.codes',
        userDataDir: tempDir,
        onCheckForUpdates: () => {
          checkCount += 1;
        },
        createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
        createPromptWindow: () => {
          throw new Error('unused');
        },
        setApplicationMenu: (template) => {
          latestMenu = template;
        },
        openExternal: () => {},
        showSaveDialogSync: () => undefined,
        showMessageBox: async () => ({ response: 0 }),
      });

      await shell.ensureWindow();
      const updateItem = findMenuItem(latestMenu, 'app:check-for-updates');
      expect(updateItem, `${platform} app:check-for-updates`).toBeDefined();
      expect(updateItem?.label).toBe(tPcApp('en', 'menu.app.checkForUpdates'));
      updateItem?.click?.();
      expect(checkCount).toBe(1);

      const helpMenu = latestMenu.find((m) => m.label === tPcApp('en', 'menu.help.label'));
      const inHelpMenu = Boolean(findMenuItem(helpMenu?.submenu ?? [], 'app:check-for-updates'));
      expect(inHelpMenu).toBe(platform !== 'darwin');
    }
  });

  it('preserves shared desktop voice and resident ASR across macOS window close/reopen, while aborts window-scoped remote sessions and disposes cleanly on app quit', async () => {
    const modelDir = path.join(tempDir, 'speech-models', '1.7b');
    mkdirSync(modelDir, { recursive: true });
    const weights = Buffer.from('shell-resident-weights');
    const sha = createHash('sha256').update(weights).digest('hex');
    writeFileSync(path.join(modelDir, 'weights.safetensors'), weights);
    writeFileSync(path.join(modelDir, '.verified-main'), '');
    writeFileSync(path.join(tempDir, 'speech-model.json'), JSON.stringify({ version: 1, model: 'qwen3-1.7b' }));

    const manifests: Record<PcAppSpeechVariant, PcAppSpeechModelManifest> = {
      '0.6b': { choice: 'qwen3-0.6b', variant: '0.6b', repoId: 'mock/0.6b', revision: 'main', files: [] },
      '1.7b': {
        choice: 'qwen3-1.7b',
        variant: '1.7b',
        repoId: 'mock/1.7b',
        revision: 'main',
        files: [{ filename: 'weights.safetensors', expectedSize: weights.length, expectedSha256: sha }],
      },
    };

    const mlxBin = path.join(tempDir, 'imcodes-speech-mlx');
    writeFileSync(mlxBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const createdWindows: Array<ReturnType<typeof createFakeShellWindow>> = [];
    const spawnedWorkers: Array<{
      args: string[];
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    }> = [];

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const ipcMain = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      }),
      removeHandler: vi.fn((channel: string) => {
        handlers.delete(channel);
      }),
    };

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain,
      voiceDeps: {
        arch: 'arm64',
        mlxHelperPath: mlxBin,
        speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
        useResidentMlxWorker: true,
        isMlxSupported: true,
        manifests,
        getMediaAccessStatus: () => 'granted',
        askForMediaAccess: async () => true,
        runHelperAsync: async () => JSON.stringify({ mic: 'granted', speech: 'granted', speechAvailable: true }),
        spawnHelper: (_bin, args) => {
          const em = new EventEmitter();
          const worker = Object.assign(em, {
            args,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            stdin: { write: vi.fn(), end: vi.fn() },
            kill: vi.fn(() => {
              em.emit('exit', 0, null);
            }),
          });
          spawnedWorkers.push(worker);
          return worker as unknown as import('node:child_process').ChildProcess;
        },
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        createdWindows.push(win);
        return win;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    const remoteEvents: PcAppRemoteVoiceEvent[] = [];
    const unsub = shell.voice.subscribeRemoteEvents((ev) => remoteEvents.push(ev));

    // 1. Open window and confirm shared desktop voice is ready
    const win1 = await shell.ensureWindow();
    const initialInfo = await shell.voice.getRemoteProviderInfo();
    expect(initialInfo).toEqual(expect.objectContaining({
      ready: true,
      busy: false,
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
    }));

    // 2. Start a remote voice session backed by the resident MLX worker
    expect(await shell.voice.startRemoteSession({ sessionId: 'rem-before-close' })).toEqual({ ok: true });
    expect(spawnedWorkers).toHaveLength(1);
    const worker1 = spawnedWorkers[0]!;
    worker1.stdout.emit('data', '{"type":"ready","variant":"1.7b"}\n');
    worker1.stdout.emit('data', '{"type":"start"}\n');
    expect((await shell.voice.getRemoteProviderInfo())?.busy).toBe(true);

    // 3. Closing the macOS window aborts the window-scoped remote session,
    //    clears mainWindow, and keeps voice + resident worker alive!
    win1.emitter.emit('closed');
    await vi.waitFor(() => {
      expect(remoteEvents.some((e) => e.type === 'voice.session.end' && e.sessionId === 'rem-before-close')).toBe(true);
    });
    expect(shell.getMainWindow()).toBeNull();
    expect(worker1.stdin.write).toHaveBeenCalledWith(JSON.stringify({ cmd: 'abort' }) + '\n');
    expect(worker1.stdin.write).not.toHaveBeenCalledWith(JSON.stringify({ cmd: 'shutdown' }) + '\n');
    expect(worker1.kill).not.toHaveBeenCalled();
    worker1.stdout.emit('data', '{"type":"end"}\n');

    const afterCloseInfo = await shell.voice.getRemoteProviderInfo();
    expect(afterCloseInfo).toEqual(expect.objectContaining({
      ready: true,
      busy: false,
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
    }));

    // 4. Closing a reopened window while global voice dictation is running must NOT abort global dictation
    const win2 = await shell.ensureWindow();
    expect(win2).not.toBe(win1);
    worker1.stdin.write.mockClear();
    expect(await shell.voice.startListening({ source: 'global', onEvent: () => {} })).toEqual({ ok: true });
    expect((await shell.voice.getRemoteProviderInfo())?.busy).toBe(true);
    win2.emitter.emit('closed');
    await new Promise((r) => setTimeout(r, 20));
    expect(worker1.stdin.write).not.toHaveBeenCalledWith(JSON.stringify({ cmd: 'abort' }) + '\n');
    expect((await shell.voice.getRemoteProviderInfo())?.busy).toBe(true);
    worker1.stdout.emit('data', '{"type":"end"}\n');
    await vi.waitFor(async () => {
      expect((await shell.voice.getRemoteProviderInfo())?.busy).toBe(false);
    });

    // 5. Reopening the main window after closed keeps shared desktop voice usable
    const win3 = await shell.ensureWindow();
    expect(shell.getMainWindow()).toBe(win3);
    expect(await shell.voice.getRemoteProviderInfo()).toEqual(expect.objectContaining({
      ready: true,
      busy: false,
      model: 'qwen3-1.7b',
      modelLabel: 'Qwen3-ASR 1.7B',
    }));
    expect(await shell.voice.startRemoteSession({ sessionId: 'rem-after-reopen' })).toEqual({ ok: true });
    expect(spawnedWorkers).toHaveLength(1);

    // 6. App quit calls shell.dispose() (idempotent), disposing voice, shutting down the resident worker, and removing IPC
    await shell.dispose();
    await shell.dispose();
    expect(worker1.stdin.write).toHaveBeenCalledWith(JSON.stringify({ cmd: 'shutdown' }) + '\n');
    expect(await shell.voice.getRemoteProviderInfo()).toBeNull();
    expect(handlers.size).toBe(0);
    unsub();
  });

  it('protects active locale-default server from /remove on Welcome screen', async () => {
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    let latestMenu: MenuItemOptionsLike[] = [];
    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'zh-CN',
      localeDefaultServers: [
        { url: 'https://cn.example.com', locales: ['zh'], label: 'CN Relay' },
      ],
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const topFrame = {
          get url() {
            return createdWin.webContents.getURL();
          },
          isDestroyed: () => false,
          parent: null,
        };
        (createdWin.webContents as { mainFrame?: unknown }).mainFrame = topFrame;
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        latestMenu = template;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    // Save cn.example.com and a custom server, then switch to Welcome screen to verify /remove blocks cn.example.com in zh-CN
    shell.store.addServer('https://cn.example.com');
    shell.store.addServer('https://custom.example.com');

    await shell.ensureWindow();
    findMenuItem(latestMenu, 'server:switch')?.click?.();
    await vi.waitFor(() => {
      expect(createdWin.webContents.getURL().startsWith('data:text/html')).toBe(true);
    });
    const zhHtml = decodeURIComponent(createdWin.webContents.getURL().replace('data:text/html;charset=utf-8,', ''));
    expect(zhHtml).toContain('https://cn.example.com');
    expect(zhHtml).toContain('CN Relay');
    expect(zhHtml).not.toContain('https://imcodes-welcome.local/remove?url=https%3A%2F%2Fcn.example.com');

    // Attempted /remove of active locale default must NOT delete it
    const removeDefaultEv = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit(
      'will-navigate',
      removeDefaultEv,
      'https://imcodes-welcome.local/remove?url=https%3A%2F%2Fcn.example.com',
    );
    expect(removeDefaultEv.preventDefault).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 20));
    expect(shell.store.list().map((s) => s.origin)).toContain('https://cn.example.com');
  });

  it('dynamically shows and hides unvisited locale-default server across locale changes on Welcome screen', async () => {
    const cookieEmitter2 = new EventEmitter();
    const cookies2: CookiesChangeEventLike = {
      on: (event, listener) => cookieEmitter2.on(event, listener),
      get: async () => [],
    };
    let win2!: ReturnType<typeof createFakeShellWindow>;
    let latestMenu2: MenuItemOptionsLike[] = [];
    const shell2 = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      welcomeLocale: 'zh-CN',
      localeDefaultServers: [
        { url: 'https://cn.example.com', locales: ['zh'], label: 'CN Relay' },
      ],
      createMainWindow: (opts) => {
        win2 = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies: cookies2 });
        return win2;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: (template) => {
        latestMenu2 = template;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    await shell2.ensureWindow();
    expect(decodeURIComponent(win2.webContents.getURL())).toContain('https://cn.example.com');

    await shell2.addAndSelectServer('https://app.im.codes', 'Default');
    cookieEmitter2.emit(
      'changed',
      {},
      { name: 'imcodes_lang', value: 'en', domain: 'app.im.codes', path: '/' },
      'explicit',
      false,
    );
    await vi.waitFor(() => {
      expect(shell2.getLocale()).toBe('en');
    });

    findMenuItem(latestMenu2, 'server:switch')?.click?.();
    await vi.waitFor(() => {
      const url = win2.webContents.getURL();
      expect(url.startsWith('data:text/html')).toBe(true);
      const html = decodeURIComponent(url);
      expect(html).not.toContain('https://cn.example.com');
      expect(html).toContain('https://app.im.codes');
    });
  });

  it('forwards localServerId to voice provider info ONLY when bound server.json workerUrl matches the active trusted origin', async () => {
    const imcodesHome = path.join(tempDir, 'imcodes-home');
    mkdirSync(imcodesHome, { recursive: true });
    writeFileSync(
      path.join(imcodesHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv-m3-bound',
        token: 'tok-secret-never-sent',
        workerUrl: 'https://deck.example.com',
        serverName: 'm3',
        boundAt: Date.now(),
      }),
    );

    const modelDir = path.join(tempDir, 'speech-models', '1.7b');
    mkdirSync(modelDir, { recursive: true });
    const weights = Buffer.from('weights');
    const sha = createHash('sha256').update(weights).digest('hex');
    writeFileSync(path.join(modelDir, 'weights.safetensors'), weights);
    writeFileSync(path.join(modelDir, '.verified-main'), '');
    writeFileSync(path.join(tempDir, 'speech-model.json'), JSON.stringify({ version: 1, model: 'qwen3-1.7b' }));
    const mlxBin = path.join(tempDir, 'imcodes-speech-mlx');
    writeFileSync(mlxBin, '#!/bin/sh\necho ready\n', { mode: 0o755 });

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      bindDeps: { imcodesHome },
      voiceDeps: {
        arch: 'arm64',
        isMlxSupported: true,
        mlxHelperPath: mlxBin,
        useResidentMlxWorker: true,
        resolveDeviceName: () => 'M3 Laptop',
        resolveHostname: () => 'm3-host',
        manifests: {
          '0.6b': { choice: 'qwen3-0.6b', variant: '0.6b', repoId: 'mock/0.6b', revision: 'main', files: [] },
          '1.7b': {
            choice: 'qwen3-1.7b',
            variant: '1.7b',
            repoId: 'mock/1.7b',
            revision: 'main',
            files: [{ filename: 'weights.safetensors', expectedSize: weights.length, expectedSha256: sha }],
          },
        },
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    // Connected to matching bound origin -> localServerId included
    await shell.addAndSelectServer('https://deck.example.com', 'Example Server');
    const matchingInfo = await shell.voice.getRemoteProviderInfo();
    expect(matchingInfo).toMatchObject({
      deviceName: 'M3 Laptop',
      hostname: 'm3-host',
      localServerId: 'srv-m3-bound',
      ready: true,
    });
    expect(JSON.stringify(matchingInfo)).not.toContain('tok-secret-never-sent');

    // Switched to a different trusted origin -> localServerId MUST NOT leak
    await shell.addAndSelectServer('https://other.im.codes', 'Other');
    const mismatchInfo = await shell.voice.getRemoteProviderInfo();
    expect(mismatchInfo).toMatchObject({
      deviceName: 'M3 Laptop',
      hostname: 'm3-host',
      ready: true,
    });
    expect(mismatchInfo).not.toHaveProperty('localServerId');

    await shell.voice.dispose();
  });

  it('matches PC App menu accelerators in before-input-event across win32/darwin while preserving IME and shell pass-through', () => {
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'S', code: 'KeyS', control: true, shift: true }, 'win32')).toBe('switch-server');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'N', code: 'KeyN', control: true, shift: true }, 'linux')).toBe('add-server');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: ',', code: 'Comma', control: true }, 'win32')).toBe('open-settings');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'r', code: 'KeyR', control: true }, 'win32')).toBe('reload');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'R', code: 'KeyR', control: true, shift: true }, 'win32')).toBe('force-reload');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true }, 'win32')).toBe('toggle-devtools');

    // macOS uses Command (meta) — Option+Cmd+I still matches via KeyI even when Option remaps `key`
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'ˆ', code: 'KeyI', meta: true, alt: true }, 'darwin')).toBe('toggle-devtools');
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: ',', code: 'Comma', meta: true }, 'darwin')).toBe('open-settings');
    // macOS Ctrl+R (bash reverse-i-search) must NOT be intercepted
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'r', code: 'KeyR', control: true }, 'darwin')).toBeNull();
    // Normal shell keys, keyUp, and IME composition pass through untouched
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'c', code: 'KeyC', control: true }, 'win32')).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyUp', key: 'r', code: 'KeyR', control: true }, 'win32')).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'Process', code: 'KeyS', control: true, shift: true, isComposing: true }, 'win32')).toBeNull();

    // Windows/Linux AltGr (`Ctrl+Alt` + KeyI producing composed text or AltGraph modifier) must NOT trigger DevTools
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: '→', code: 'KeyI', control: true, alt: true }, 'win32')).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'í', code: 'KeyI', control: true, alt: true }, 'linux')).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true, modifiers: ['control', 'alt', 'altgr'] }, 'win32')).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true }, 'win32', { altGraphActive: true })).toBeNull();
    expect(matchPcAppMenuShortcut({ type: 'keyDown', key: 'AltGraph', code: 'AltRight', control: true, alt: true }, 'win32')).toBeNull();
  });

  it('suspends native before-input-event and menu shortcuts during shortcut recording, restores on exit/navigation, and ignores Win32 AltGraph lifecycle', async () => {
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const fakeIpcMain = {
      handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      }),
      removeHandler: vi.fn((channel: string) => {
        handlers.delete(channel);
      }),
    };
    const promptAddServer = vi.fn().mockResolvedValue(null);
    const onOpenSettings = vi.fn();

    const shell = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain: fakeIpcMain,
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const topFrame = {
          get url() {
            return createdWin.webContents.getURL();
          },
          isDestroyed: () => false,
          parent: null,
        };
        (createdWin.webContents as { mainFrame?: unknown }).mainFrame = topFrame;
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      promptAddServer,
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      onOpenSettings,
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://deck.example.com', 'Main Server');
    const setRecordingHandler = handlers.get(PC_APP_SHORTCUTS_CHANNELS.setRecording);
    expect(setRecordingHandler).toBeDefined();

    // Untrusted/non-top-frame IPC caller is rejected without suspending menu shortcuts
    const untrustedResult = await setRecordingHandler!(
      { sender: { id: 'other' }, senderFrame: { id: 'subframe' } },
      true,
    );
    expect(untrustedResult).toBe(false);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).not.toHaveBeenCalledWith(true);

    // Trusted top-frame enters recording -> menu shortcuts ignored & before-input-event passes combos to DOM recorder
    const trustedEvent = {
      sender: createdWin.webContents,
      senderFrame: (createdWin.webContents as { mainFrame?: unknown }).mainFrame,
    };
    expect(await setRecordingHandler!(trustedEvent, true)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenCalledWith(true);

    const recAddEvent = { preventDefault: vi.fn() };
    const recCommaEvent = { preventDefault: vi.fn() };
    const recReloadEvent = { preventDefault: vi.fn() };
    const recSwitchEvent = { preventDefault: vi.fn() };
    const recDevToolsEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', recAddEvent, { type: 'keyDown', key: 'N', code: 'KeyN', control: true, shift: true });
    createdWin.webContentsEmitter.emit('before-input-event', recCommaEvent, { type: 'keyDown', key: ',', code: 'Comma', control: true });
    createdWin.webContentsEmitter.emit('before-input-event', recReloadEvent, { type: 'keyDown', key: 'r', code: 'KeyR', control: true });
    createdWin.webContentsEmitter.emit('before-input-event', recSwitchEvent, { type: 'keyDown', key: 'S', code: 'KeyS', control: true, shift: true });
    createdWin.webContentsEmitter.emit('before-input-event', recDevToolsEvent, { type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true });
    expect(recAddEvent.preventDefault).not.toHaveBeenCalled();
    expect(recCommaEvent.preventDefault).not.toHaveBeenCalled();
    expect(recReloadEvent.preventDefault).not.toHaveBeenCalled();
    expect(recSwitchEvent.preventDefault).not.toHaveBeenCalled();
    expect(recDevToolsEvent.preventDefault).not.toHaveBeenCalled();
    expect(promptAddServer).not.toHaveBeenCalled();
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(createdWin.webContents.reload).not.toHaveBeenCalled();
    expect(createdWin.webContents.toggleDevTools).not.toHaveBeenCalled();

    // Exiting recording restores native shortcuts cleanly and same keys execute immediately
    expect(await setRecordingHandler!(trustedEvent, false)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    const activeReloadEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', activeReloadEvent, { type: 'keyDown', key: 'r', code: 'KeyR', control: true });
    expect(activeReloadEvent.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.reload).toHaveBeenCalledOnce();

    // Navigating away while recording resets recording state automatically
    expect(await setRecordingHandler!(trustedEvent, true)).toBe(true);
    createdWin.webContentsEmitter.emit('did-navigate');
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

    // Remote desktop capture IPC enforces top-frame trust, shares setIgnoreMenuShortcuts union with recording, and resets on navigation/crash
    const setRemoteDesktopCaptureHandler = handlers.get(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture);
    expect(setRemoteDesktopCaptureHandler).toBeDefined();
    expect(await setRemoteDesktopCaptureHandler!(
      { sender: { id: 'other' }, senderFrame: { id: 'subframe' } },
      true,
    )).toBe(false);
    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, 'bad' as never)).toBe(false);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

    // Entering remote desktop capture disables Edit/View/Window native menu accelerators without breaking recording state
    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, true)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

    // If recording also starts and stops while remote desktop capture remains active, menu shortcuts stay suppressed
    expect(await setRecordingHandler!(trustedEvent, true)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    expect(await setRecordingHandler!(trustedEvent, false)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

    // Blurring/leaving remote desktop restores native menu accelerators
    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, false)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

    // Navigation and render-process crash automatically clear remote desktop capture
    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, true)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    createdWin.webContentsEmitter.emit('did-navigate');
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, true)).toBe(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    createdWin.webContentsEmitter.emit('render-process-gone');
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

    // Same-origin standalone Remote Desktop child window is allowed for capture IPC, scoped to its own webContents, and resets cleanly
    const childEmitter = new EventEmitter();
    const childTopFrame: {
      url: string;
      detached: boolean;
      parent: null;
      top?: unknown;
      isDestroyed: () => boolean;
    } = {
      url: 'https://deck.example.com/remote-desktop-standalone',
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    childTopFrame.top = childTopFrame;
    const childWebContents = Object.assign(childEmitter, {
      getURL: () => childTopFrame.url,
      mainFrame: childTopFrame,
      isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(),
      setIgnoreMenuShortcuts: vi.fn(),
    });
    createdWin.webContentsEmitter.emit('did-create-window', { webContents: childWebContents });
    const childTrustedEvent = { sender: childWebContents, senderFrame: childTopFrame };

    // Child window can capture & release shortcuts on its own webContents without mutating mainWindow
    const mainCallCountBeforeChild = createdWin.webContents.setIgnoreMenuShortcuts.mock.calls.length;
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(true);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenCalledTimes(mainCallCountBeforeChild);

    // Child window still cannot call setRecording (main-window-only)
    expect(await setRecordingHandler!(childTrustedEvent, true)).toBe(false);

    // Main-window same-origin reload/did-navigate clears only mainWindow's own capture and
    // preserves registered same-origin child standalone Remote Desktop windows and their capture state.
    expect(await setRemoteDesktopCaptureHandler!(trustedEvent, true)).toBe(true);
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(true);
    const childCallsBeforeMainReload = childWebContents.setIgnoreMenuShortcuts.mock.calls.length;
    createdWin.webContentsEmitter.emit('did-navigate');
    expect(createdWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenCalledTimes(childCallsBeforeMainReload);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, false)).toBe(true);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(true);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

    // Cross-origin child frame remains rejected, and child navigation/crash/destruction reset capture cleanly
    expect(await setRemoteDesktopCaptureHandler!(
      {
        sender: childWebContents,
        senderFrame: { url: 'https://deck.example.com/iframe', parent: childTopFrame, top: childTopFrame, detached: false, isDestroyed: () => false },
      },
      true,
    )).toBe(false);
    childTopFrame.url = 'https://evil.example.com/phish';
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(false);
    childTopFrame.url = 'https://deck.example.com/remote-desktop-standalone';

    // Child navigation, crash, and destruction reset capture state cleanly
    childEmitter.emit('did-navigate');
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(true);
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    childEmitter.emit('render-process-gone');
    expect(childWebContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    childEmitter.emit('destroyed');
    expect(await setRemoteDesktopCaptureHandler!(childTrustedEvent, true)).toBe(false);

    // AltGraph key lifecycle (keyDown AltGraph -> keyDown KeyI -> keyUp AltGraph) never toggles DevTools
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'AltGraph', code: 'AltRight', control: true, alt: true });
    const altGrI = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', altGrI, { type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true });
    expect(altGrI.preventDefault).not.toHaveBeenCalled();
    expect(createdWin.webContents.toggleDevTools).not.toHaveBeenCalled();
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyUp', key: 'AltGraph', code: 'AltRight' });

    // Real Ctrl+Alt+i afterwards opens DevTools
    const realDevTools = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', realDevTools, { type: 'keyDown', key: 'i', code: 'KeyI', control: true, alt: true });
    expect(realDevTools.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.toggleDevTools).toHaveBeenCalledOnce();

    await shell.dispose();
  });

  it('executes PC App shortcuts at highest priority via webContents before-input-event and respects open-settings origin guard', async () => {
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const promptAddServer = vi.fn().mockResolvedValue(null);
    const onOpenSettings = vi.fn();

    const shell = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const topFrame = {
          get url() {
            return createdWin.webContents.getURL();
          },
          isDestroyed: () => false,
          parent: null,
        };
        (createdWin.webContents as { mainFrame?: unknown }).mainFrame = topFrame;
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      promptAddServer,
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      onOpenSettings,
    });

    await shell.ensureWindow();

    // Welcome screen (no active trusted origin): CmdOrCtrl+, must remain disabled (not prevented, not called)
    const noOriginCommaEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', noOriginCommaEvent, {
      type: 'keyDown',
      key: ',',
      code: 'Comma',
      control: true,
    });
    expect(noOriginCommaEvent.preventDefault).not.toHaveBeenCalled();
    expect(onOpenSettings).not.toHaveBeenCalled();

    // Select a trusted server origin -> all PC App shortcuts execute and call preventDefault
    await shell.addAndSelectServer('https://deck.example.com', 'Main Server');
    expect(createdWin.webContents.getURL()).toBe('https://deck.example.com');

    const commaEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', commaEvent, {
      type: 'keyDown',
      key: ',',
      code: 'Comma',
      control: true,
    });
    expect(commaEvent.preventDefault).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();

    // Auto-repeat prevents default without re-invoking action
    const repeatCommaEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', repeatCommaEvent, {
      type: 'keyDown',
      key: ',',
      code: 'Comma',
      control: true,
      isAutoRepeat: true,
    });
    expect(repeatCommaEvent.preventDefault).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();

    const reloadEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', reloadEvent, {
      type: 'keyDown',
      key: 'r',
      code: 'KeyR',
      control: true,
    });
    expect(reloadEvent.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.reload).toHaveBeenCalledOnce();

    const forceReloadEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', forceReloadEvent, {
      type: 'keyDown',
      key: 'R',
      code: 'KeyR',
      control: true,
      shift: true,
    });
    expect(forceReloadEvent.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.reloadIgnoringCache).toHaveBeenCalledOnce();

    const devToolsEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', devToolsEvent, {
      type: 'keyDown',
      key: 'i',
      code: 'KeyI',
      control: true,
      alt: true,
    });
    expect(devToolsEvent.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.toggleDevTools).toHaveBeenCalledOnce();

    // Unbound / shell keydown (Ctrl+C) is not intercepted
    const ctrlCEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', ctrlCEvent, {
      type: 'keyDown',
      key: 'c',
      code: 'KeyC',
      control: true,
    });
    expect(ctrlCEvent.preventDefault).not.toHaveBeenCalled();

    // CmdOrCtrl+Shift+S opens server switcher (welcome screen) & CmdOrCtrl+Shift+N opens Add Server prompt
    const switchEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', switchEvent, {
      type: 'keyDown',
      key: 'S',
      code: 'KeyS',
      control: true,
      shift: true,
    });
    expect(switchEvent.preventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(createdWin.webContents.getURL().startsWith('data:text/html')).toBe(true);
    });

    const addEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', addEvent, {
      type: 'keyDown',
      key: 'N',
      code: 'KeyN',
      control: true,
      shift: true,
    });
    expect(addEvent.preventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(promptAddServer).toHaveBeenCalledOnce();
    });

    await shell.voice.dispose();
  });

  it('intercepts foreground global voice keys in before-input-event before menu shortcuts while respecting shortcut recording', async () => {
    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
    const onGlobalVoiceKeyInput = vi.fn(
      (input: { type: string; key: string; shift?: boolean }, opts?: { altGraphActive?: boolean }) =>
        !opts?.altGraphActive
        && input.type === 'keyDown'
        && !input.shift
        && (input.key === 'Tab' || input.key === ' ' || input.key === 'Escape'),
    );

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain: {
        handle: (channel, handler) => {
          ipcHandlers.set(channel, handler);
        },
        removeHandler: (channel) => {
          ipcHandlers.delete(channel);
        },
      },
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const topFrame = {
          get url() {
            return createdWin.webContents.getURL();
          },
          isDestroyed: () => false,
          parent: null,
        };
        (createdWin.webContents as { mainFrame?: unknown }).mainFrame = topFrame;
        return createdWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      onGlobalVoiceKeyInput,
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://deck.example.com', 'Main Server');

    // Global voice active keys (Tab / Space / Escape) preventDefault before renderer/menu handling
    const tabEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', tabEvent, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(onGlobalVoiceKeyInput).toHaveBeenCalledTimes(1);
    expect(tabEvent.preventDefault).toHaveBeenCalledOnce();

    const spaceEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', spaceEvent, { type: 'keyDown', key: ' ', code: 'Space' });
    expect(spaceEvent.preventDefault).toHaveBeenCalledOnce();

    const escEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', escEvent, { type: 'keyDown', key: 'Escape', code: 'Escape' });
    expect(escEvent.preventDefault).toHaveBeenCalledOnce();

    // Non-captured keys (Shift+Tab) pass through without preventDefault
    const shiftTabEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', shiftTabEvent, {
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      shift: true,
    });
    expect(shiftTabEvent.preventDefault).not.toHaveBeenCalled();

    // Menu shortcut Cmd+R still fires when global voice ignores it
    const reloadEvent = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', reloadEvent, {
      type: 'keyDown',
      key: 'r',
      code: 'KeyR',
      meta: true,
    });
    expect(reloadEvent.preventDefault).toHaveBeenCalledOnce();
    expect(createdWin.webContents.reload).toHaveBeenCalledOnce();

    // Shortcut recording has higher priority than global voice key capture
    const setRecording = ipcHandlers.get(PC_APP_SHORTCUTS_CHANNELS.setRecording)!;
    const mainEvent = { sender: createdWin.webContents, senderFrame: (createdWin.webContents as { mainFrame?: unknown }).mainFrame };
    expect(await setRecording(mainEvent, true)).toBe(true);
    const recordingTabEvent = { preventDefault: vi.fn() };
    const callCountBeforeRec = onGlobalVoiceKeyInput.mock.calls.length;
    createdWin.webContentsEmitter.emit('before-input-event', recordingTabEvent, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(onGlobalVoiceKeyInput.mock.calls.length).toBe(callCountBeforeRec);
    expect(recordingTabEvent.preventDefault).not.toHaveBeenCalled();
    expect(await setRecording(mainEvent, false)).toBe(true);

    // Trusted child popout window also forwards before-input-event to onGlobalVoiceKeyInput
    const childWin = createFakeShellWindow({ webPreferences: createdWin.opts?.webPreferences });
    childWin.webContents.getURL = () => 'https://deck.example.com/popout';
    createdWin.webContentsEmitter.emit('did-create-window', { webContents: childWin.webContents }, { url: 'https://deck.example.com/popout' });
    const childTabEvent = { preventDefault: vi.fn() };
    childWin.webContentsEmitter.emit('before-input-event', childTabEvent, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(childTabEvent.preventDefault).toHaveBeenCalledOnce();

    // AltGraph tracking blocks Tab/Space/Esc when AltGraph is latched, resets on release/blur, and is isolated per window
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'AltGraph', code: 'AltRight' });
    const blockedTabAfterAltGr = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', blockedTabAfterAltGr, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(blockedTabAfterAltGr.preventDefault).not.toHaveBeenCalled();

    // Releasing Tab without releasing AltGraph keeps AltGraph latched
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyUp', key: 'Tab', code: 'Tab' });
    const blockedSpaceAfterTabUp = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', blockedSpaceAfterTabUp, { type: 'keyDown', key: ' ', code: 'Space' });
    expect(blockedSpaceAfterTabUp.preventDefault).not.toHaveBeenCalled();

    // Child window remains unaffected by main window's AltGraph latch
    const childIndependentTab = { preventDefault: vi.fn() };
    childWin.webContentsEmitter.emit('before-input-event', childIndependentTab, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(childIndependentTab.preventDefault).toHaveBeenCalledOnce();

    // Releasing AltGraph restores mainWindow capture
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyUp', key: 'AltGraph', code: 'AltRight' });
    const restoredTab = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', restoredTab, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(restoredTab.preventDefault).toHaveBeenCalledOnce();

    // Child window AltGraph latch resets on child blur
    childWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'AltGraph', code: 'AltRight' });
    const childBlocked = { preventDefault: vi.fn() };
    childWin.webContentsEmitter.emit('before-input-event', childBlocked, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(childBlocked.preventDefault).not.toHaveBeenCalled();
    childWin.webContentsEmitter.emit('blur');
    const childRestored = { preventDefault: vi.fn() };
    childWin.webContentsEmitter.emit('before-input-event', childRestored, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(childRestored.preventDefault).toHaveBeenCalledOnce();

    await shell.dispose();
  });

  it('links createPcAppShell before-input-event with createPcAppGlobalVoice across IME, shortcut recording, AltGraph hold/release, and single-Tab toggle', async () => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { createPcAppGlobalVoice } = await import('../src/global-voice.js');

    let createdWin!: ReturnType<typeof createFakeShellWindow>;
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
    const overlayPayloads: Array<Record<string, unknown>> = [];
    const spawnHelper = vi.fn((_bin: string, args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
        pid: number;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = vi.fn();
      proc.pid = 4242;
      if (args[0] === 'overlay') {
        proc.stdin.on('data', (chunk: Buffer | string) => {
          for (const line of String(chunk).split('\n')) {
            if (!line.trim()) continue;
            overlayPayloads.push(JSON.parse(line) as Record<string, unknown>);
          }
        });
      }
      return proc as unknown as ReturnType<NonNullable<Parameters<typeof createPcAppGlobalVoice>[0]['spawnHelper']>>;
    });
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const sendToActiveSession = vi.fn(async () => ({ ok: true, sessionLabel: 'Brain' }));
    let onVoiceEv: ((ev: { type: string; text?: string; isFinal?: boolean }) => void) | undefined;
    const stopListening = vi.fn(async () => {
      onVoiceEv?.({ type: 'end' });
    });
    let clock = 50_000;
    let shellRef!: ReturnType<typeof createPcAppShell>;
    const globalVoice = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir: mkdtempSync(path.join(tempDir, 'gv-linked-')),
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => shellRef.getMainWindow(),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: async (opts) => {
          onVoiceEv = opts?.onEvent as typeof onVoiceEv;
          return { ok: true };
        },
        stopListening,
      },
      spawnHelper,
      runPasteHelper,
      sendToActiveSession,
      now: () => clock,
    });
    globalVoice.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'Main',
      sessionName: 'deck_app_brain',
      label: 'Brain',
      isSub: false,
      state: 'running',
      recentMessages: [{ role: 'assistant', text: 'Linked context' }],
    });
    globalVoice.start();

    shellRef = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain: {
        handle: (channel, handler) => { ipcHandlers.set(channel, handler); },
        removeHandler: (channel) => { ipcHandlers.delete(channel); },
      },
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        createdWin.webContents.mainFrame = {
          get url() { return createdWin.webContents.getURL(); },
          isDestroyed: () => false,
          parent: null,
        };
        return createdWin;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
      onGlobalVoiceKeyInput: (input, opts) => globalVoice.handleForegroundKeyInput(input, opts),
    });

    await shellRef.ensureWindow();
    await shellRef.addAndSelectServer('https://deck.example.com', 'Main Server');

    await globalVoice.toggleDictation();
    onVoiceEv?.({ type: 'start' });
    onVoiceEv?.({ type: 'result', text: '联动测试语音文本', isFinal: true });

    // 1. IME composing Space passes through without pasting
    const imeSpace = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', imeSpace, { type: 'keyDown', key: ' ', code: 'Space', isComposing: true });
    expect(imeSpace.preventDefault).not.toHaveBeenCalled();
    expect(runPasteHelper).not.toHaveBeenCalled();

    // 2. Shortcut recording Tab passes through without toggling or sending
    const setRec = ipcHandlers.get(PC_APP_SHORTCUTS_CHANNELS.setRecording)!;
    const mainSenderEv = { sender: createdWin.webContents, senderFrame: createdWin.webContents.mainFrame };
    expect(await setRec(mainSenderEv, true)).toBe(true);
    const recTab = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', recTab, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(recTab.preventDefault).not.toHaveBeenCalled();
    expect(sendToActiveSession).not.toHaveBeenCalled();
    expect(await setRec(mainSenderEv, false)).toBe(true);

    // 3. AltGraph held passes through unflagged Tab, then blur resets and single Tab toggles preview ONCE without 2xTab send
    createdWin.webContentsEmitter.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'AltGraph', code: 'AltRight' });
    const altGrTab = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', altGrTab, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(altGrTab.preventDefault).not.toHaveBeenCalled();
    createdWin.webContentsEmitter.emit('blur');

    clock += 500;
    const singleTab = { preventDefault: vi.fn() };
    createdWin.webContentsEmitter.emit('before-input-event', singleTab, { type: 'keyDown', key: 'Tab', code: 'Tab' });
    expect(singleTab.preventDefault).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 15));
    expect(sendToActiveSession).not.toHaveBeenCalled();
    const lastShow = [...overlayPayloads].reverse().find((p) => p.cmd === 'show');
    expect(lastShow?.previewExpanded).toBe(true);

    // 4. Direct alt:true on Tab/Space/Esc passes through cleanly
    for (const altKey of [
      { type: 'keyDown', key: 'Tab', code: 'Tab', alt: true },
      { type: 'keyDown', key: ' ', code: 'Space', alt: true },
      { type: 'keyDown', key: 'Escape', code: 'Escape', alt: true },
    ]) {
      const ev = { preventDefault: vi.fn() };
      createdWin.webContentsEmitter.emit('before-input-event', ev, altKey);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }

    await globalVoice.dispose();
    await shellRef.dispose();
  });

  it('completes mainWindow closed cleanup and reopens cleanly even when win.webContents throws after destruction', async () => {
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
    const windows: Array<{
      win: ReturnType<typeof createFakeShellWindow>;
      close: () => void;
    }> = [];

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, handler);
        },
        removeHandler: (channel: string) => {
          ipcHandlers.delete(channel);
        },
      },
      createMainWindow: (opts) => {
        const inner = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const liveWebContents = inner.webContents;
        let destroyed = false;
        const electronLikeWin: ReturnType<typeof createFakeShellWindow> = {
          ...inner,
          isDestroyed: () => destroyed,
          get webContents() {
            if (destroyed) {
              throw new Error('Object has been destroyed');
            }
            return liveWebContents;
          },
          close: () => {
            destroyed = true;
            inner.emitter.emit('closed');
            inner.webContentsEmitter.emit('destroyed');
          },
        };
        windows.push({
          win: inner,
          close: () => electronLikeWin.close?.(),
        });
        return electronLikeWin;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      promptAddServer: async () => null,
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://deck.example.com', 'Main Server');
    const first = windows[0]!;
    const firstTopFrame: {
      url: string;
      detached: boolean;
      parent: null;
      top?: unknown;
      isDestroyed: () => boolean;
    } = {
      url: 'https://deck.example.com/',
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    firstTopFrame.top = firstTopFrame;
    first.win.webContents.mainFrame = firstTopFrame;

    // Arm remote desktop capture and verify child capture guard stays safe even across main window close.
    const setRemoteDesktopCaptureHandler = ipcHandlers.get(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture);
    expect(setRemoteDesktopCaptureHandler).toBeTypeOf('function');
    expect(await setRemoteDesktopCaptureHandler!({ sender: first.win.webContents, senderFrame: firstTopFrame }, true)).toBe(true);
    expect(first.win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

    // Register a child window so we can verify isTrustedTopLevelWindowSender never touches destroyed mainWindow.webContents.
    const childEmitter = new EventEmitter();
    const childTopFrame: {
      url: string;
      detached: boolean;
      parent: null;
      top?: unknown;
      isDestroyed: () => boolean;
    } = {
      url: 'https://deck.example.com/remote-desktop-standalone',
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    childTopFrame.top = childTopFrame;
    const childWebContents = Object.assign(childEmitter, {
      getURL: () => childTopFrame.url,
      mainFrame: childTopFrame,
      isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(),
      setIgnoreMenuShortcuts: vi.fn(),
    });
    first.win.webContentsEmitter.emit('did-create-window', { webContents: childWebContents });

    const clearSpy = vi.spyOn(shell.deepLink, 'clearRendererReady');
    const voiceSpy = vi.spyOn(shell.voice, 'stopRemoteSession');
    const tunnelSpy = vi.spyOn(shell.tcpTunnel, 'closeAll');

    // Simulate closing when webContents is destroyed before BrowserWindow 'closed' runs.
    let closedThrow: unknown = null;
    try {
      first.close();
    } catch (err) {
      closedThrow = err;
    }
    expect(closedThrow).toBeNull();
    expect(shell.getMainWindow()).toBeNull();
    expect(clearSpy).toHaveBeenCalledOnce();
    expect(voiceSpy).toHaveBeenCalledWith({ sessionId: '*', abort: true });
    expect(tunnelSpy).toHaveBeenCalledOnce();

    // Stale main/child capture calls after mainWindow closed fail closed without throwing.
    expect(await setRemoteDesktopCaptureHandler!({ sender: first.win.webContents, senderFrame: firstTopFrame }, true)).toBe(false);
    expect(await setRemoteDesktopCaptureHandler!({ sender: childWebContents, senderFrame: childTopFrame }, true)).toBe(false);

    // Reopening creates a fresh live main window and restores capture IPC cleanly.
    const reopened = await shell.ensureWindow();
    expect(shell.getMainWindow()).toBe(reopened);
    expect(windows).toHaveLength(2);
    await shell.selectServer('https://deck.example.com');
    const second = windows[1]!;
    const secondTopFrame: {
      url: string;
      detached: boolean;
      parent: null;
      top?: unknown;
      isDestroyed: () => boolean;
    } = {
      url: 'https://deck.example.com/',
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    secondTopFrame.top = secondTopFrame;
    second.win.webContents.mainFrame = secondTopFrame;
    expect(await setRemoteDesktopCaptureHandler!({ sender: second.win.webContents, senderFrame: secondTopFrame }, true)).toBe(true);
    expect(second.win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

    // Verify isTrustedTopLevelWindowSender never reads mainWindow.webContents when mainWindow
    // is already destroyed but not yet nulled (closing race before 'closed' fires).
    const raceChildEmitter = new EventEmitter();
    const raceChildTopFrame: {
      url: string;
      detached: boolean;
      parent: null;
      top?: unknown;
      isDestroyed: () => boolean;
    } = {
      url: 'https://deck.example.com/remote-desktop-standalone',
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    raceChildTopFrame.top = raceChildTopFrame;
    const raceChildWebContents = Object.assign(raceChildEmitter, {
      getURL: () => raceChildTopFrame.url,
      mainFrame: raceChildTopFrame,
      isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(),
      setIgnoreMenuShortcuts: vi.fn(),
    });
    second.win.webContentsEmitter.emit('did-create-window', { webContents: raceChildWebContents });
    let capturedBeforeNullResult: boolean | undefined;
    // Spy via isDestroyed flipping before 'closed': once 'closed' runs it completes cleanly too.
    second.close();
    capturedBeforeNullResult = await setRemoteDesktopCaptureHandler!(
      { sender: raceChildWebContents, senderFrame: raceChildTopFrame },
      true,
    );
    expect(capturedBeforeNullResult).toBe(false);
    expect(shell.getMainWindow()).toBeNull();

    await shell.dispose();
  });

  it('wires createPromptWindow, writeClipboardText, and localNodeDeps.identityPaths into BindCoordinator failure UX', async () => {
    const imcodesHome = path.join(tempDir, '.imcodes');
    const identityPath = path.join(tempDir, 'public-identity.json');
    mkdirSync(imcodesHome, { recursive: true });
    writeFileSync(
      identityPath,
      JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.im.codes' }),
    );

    const clipboardWrites: string[] = [];
    const promptLoads: string[] = [];
    const cookies: CookiesChangeEventLike = {
      on: () => {},
      get: async (filter) =>
        filter.name === COOKIE_SESSION
          ? [{ name: COOKIE_SESSION, value: 'jwt-shell' }]
          : [{ name: COOKIE_CSRF, value: 'csrf-shell' }],
    };

    const shell = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: tempDir,
      writeClipboardText: (txt) => {
        clipboardWrites.push(txt);
      },
      localNodeDeps: {
        identityPaths: [identityPath],
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => {
        const winEmitter = new EventEmitter();
        const wcEmitter = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
        let destroyed = false;
        return {
          isDestroyed: () => destroyed,
          close: () => {
            destroyed = true;
            winEmitter.emit('closed');
          },
          on: (ev, fn) => winEmitter.on(ev, fn),
          loadURL: (url) => {
            promptLoads.push(decodeURIComponent(url));
            if (promptLoads.length === 1) {
              queueMicrotask(() => {
                wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/copy-command`);
                queueMicrotask(() => {
                  wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${BIND_FAILURE_PROMPT_ORIGIN}/close`);
                });
              });
            }
          },
          webContents: wcEmitter,
        };
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => {
        throw new Error('showMessageBox fallback should not be called');
      },
      bindDeps: {
        imcodesHome,
        imcodesBinPath: 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\bin\\imcodes.cmd',
        hostname: () => 'shell-win',
        probeSystemTmux: () => true,
        fetch: (async (url: string | URL | Request) => {
          if (new URL(String(url)).pathname === '/api/bind/ephemeral-token') {
            return new Response(JSON.stringify({ token: 'eyJ_shell_1', expiresAt: Date.now() + 600_000 }), { status: 201 });
          }
          return new Response(JSON.stringify({ id: 'k_sh', apiKey: 'deck_sh_1' }), { status: 201 });
        }) as typeof globalThis.fetch,
        runCli: async () => ({
          status: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
        }),
      },
    });

    await shell.addAndSelectServer('https://app.im.codes');
    const outcome = await shell.bind.triggerManualBind(cookies);
    expect(outcome.status).toBe('failed');
    expect(promptLoads[0]).toContain('1234567890');
    expect(promptLoads[0]).toContain('https://app.im.codes');
    expect(promptLoads[0]).toContain('spawn EACCES');
    expect(clipboardWrites).toEqual([
      "& 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\bin\\imcodes.cmd' bind 'https://app.im.codes/bind/eyJ_shell_1' 'shell-win' --skip-controlled-node",
    ]);
    await shell.dispose();
  });

  it('enforces trusted top-frame IPC for global voice activeTarget/sendToActive and clears target on navigation or close', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-gv-'));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const ipcMain: PcAppIpcMainLike = {
      handle: (ch, handler) => {
        handlers.set(ch, handler);
      },
      removeHandler: (ch) => {
        handlers.delete(ch);
      },
    };
    const sentToRenderer: Array<{ channel: string; payload: unknown }> = [];
    const activeTargetUpdates: Array<unknown> = [];
    const statusSnapshotUpdates: Array<unknown> = [];
    let mainWin: ReturnType<typeof createFakeShellWindow> | null = null;

    let didFinishLoadCount = 0;
    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      ipcMain,
      onGlobalVoiceActiveTarget: (target) => {
        activeTargetUpdates.push(target);
      },
      onDesktopStatusSnapshot: (snapshot) => {
        statusSnapshotUpdates.push(snapshot);
      },
      onMainWindowDidFinishLoad: () => {
        didFinishLoadCount += 1;
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        win.webContents.send = (channel: string, payload?: unknown) => {
          sentToRenderer.push({ channel, payload });
        };
        mainWin = win;
        return win;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.addAndSelectServer('https://app.im.codes');
    expect(mainWin).not.toBeNull();
    const trustedFrame = { url: 'https://app.im.codes/' };
    const untrustedFrame = { url: 'https://evil.example.com/' };
    Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });

    const setTargetHandler = handlers.get(PC_APP_VOICE_CHANNELS.setActiveTarget)!;
    const ackSendHandler = handlers.get(PC_APP_VOICE_CHANNELS.ackSendToActive)!;

    // Untrusted frame is rejected cleanly
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: untrustedFrame },
        { serverId: 's1', serverName: 'S1', sessionName: 'deck_a_brain', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
      ),
    ).toBe(false);
    expect(activeTargetUpdates).toHaveLength(0);

    // Trusted top-frame updates active target
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'deck_a_brain',
          label: 'Brain',
          isSub: false,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Ready' }],
        },
      ),
    ).toBe(true);
    expect(activeTargetUpdates[activeTargetUpdates.length - 1]).toMatchObject({
      sessionName: 'deck_a_brain',
      label: 'Brain',
      state: 'running',
    });

    // Focused sub-session keeps voice target on sub-session while routing statusTarget (main session) to desktop status snapshot
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'deck_sub_ag3',
          label: 'Ag3',
          isSub: true,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Sub output should stay out of status popover' }],
          statusTarget: {
            serverId: 's1',
            serverName: 'S1',
            sessionName: 'deck_a_brain',
            label: 'Brain',
            isSub: false,
            state: 'idle',
            recentMessages: [{ role: 'assistant', text: 'Main reply only' }],
          },
          activeTasks: [],
          taskCounts: { all: 0, attention: 0, working: 0, audit: 0, done: 0 },
        },
      ),
    ).toBe(true);
    expect(activeTargetUpdates[activeTargetUpdates.length - 1]).toMatchObject({
      sessionName: 'deck_sub_ag3',
      isSub: true,
    });
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: {
        sessionName: 'deck_a_brain',
        isSub: false,
        recentMessages: [{ role: 'assistant', text: 'Main reply only' }],
      },
    });

    // Version skew: legacy web payload without statusTarget is rejected independently for isSub: true (non-deck_sub_ name) and for deck_sub_* (even with isSub: false)
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'worker_legacy_plain',
          label: 'Ag3',
          isSub: true,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Legacy sub leak' }],
          activeTasks: [],
        },
      ),
    ).toBe(true);
    expect(activeTargetUpdates[activeTargetUpdates.length - 1]).toMatchObject({
      sessionName: 'worker_legacy_plain',
      isSub: true,
    });
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: null,
    });

    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'deck_sub_legacy',
          label: 'Ag3b',
          isSub: false,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Legacy deck_sub prefix leak' }],
          activeTasks: [],
        },
      ),
    ).toBe(true);
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: null,
    });

    // Explicit statusTarget: null does not fall back to sub-session top-level target
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'deck_sub_ag4',
          label: 'Ag4',
          isSub: true,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'No main session active' }],
          statusTarget: null,
          activeTasks: [],
        },
      ),
    ).toBe(true);
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: null,
    });

    // Missing target snapshot fails fast with no_active_session without invoking renderer IPC
    expect(await shell.sendGlobalVoiceToActive({
      requestId: 'req-gv-missing-target',
      text: 'should not dispatch',
      target: null,
    })).toEqual({ ok: false, error: 'no_active_session' });
    expect(sentToRenderer.filter((e) => e.channel === PC_APP_VOICE_CHANNELS.sendToActive)).toHaveLength(0);

    const sampleTarget = {
      serverId: 's1',
      serverName: 'S1',
      sessionName: 'deck_a_brain',
      label: 'Brain',
      isSub: false,
      state: 'running' as const,
      recentMessages: [],
    };

    // sendGlobalVoiceToActive dispatches and resolves via trusted ackSendToActive
    const sendPromise = shell.sendGlobalVoiceToActive({
      requestId: 'req-gv-1',
      text: 'ship it',
      target: sampleTarget,
    });
    expect(sentToRenderer).toContainEqual({
      channel: PC_APP_VOICE_CHANNELS.sendToActive,
      payload: { requestId: 'req-gv-1', text: 'ship it', target: sampleTarget },
    });
    expect(
      await ackSendHandler(
        { sender: mainWin!.webContents, senderFrame: untrustedFrame },
        { requestId: 'req-gv-1', ok: true, sessionLabel: 'Evil' },
      ),
    ).toBe(false);
    expect(
      await ackSendHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        { requestId: 'req-gv-1', ok: true, sessionLabel: 'Brain' },
      ),
    ).toBe(true);
    expect(await sendPromise).toEqual({ ok: true, sessionLabel: 'Brain' });

    // Navigation clears activeTarget to null and resolves pending sends without hanging
    const pendingSend = shell.sendGlobalVoiceToActive({
      requestId: 'req-gv-2',
      text: 'aborted by nav',
      target: sampleTarget,
    });
    mainWin!.webContentsEmitter.emit('did-navigate');
    expect(await pendingSend).toEqual({ ok: false, error: 'navigation' });
    expect(activeTargetUpdates[activeTargetUpdates.length - 1]).toBeNull();
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toEqual({ target: null, activeTasks: [] });

    // Status-only payload (e.g. Global Task Mode with no open chat session) preserves null voice target while syncing activeTasks
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          activeTasks: [
            {
              serverId: 'srv-remote',
              serverName: 'mini',
              brainLabel: 'Cx1',
              title: 'macOS ticker build',
              status: 'in_audit',
              stage: 'in_audit',
              round: 1,
              reworkCount: 0,
              checklistImplemented: 4,
              checklistAudited: 3,
              checklistTotal: 4,
              needsAttention: false,
              priority: 4,
              updatedAt: 5000,
            },
          ],
        },
      ),
    ).toBe(true);
    expect(activeTargetUpdates[activeTargetUpdates.length - 1]).toBeNull();
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: null,
      activeTasks: [{ serverName: 'mini', brainLabel: 'Cx1', title: 'macOS ticker build', stage: 'in_audit' }],
      taskCounts: { all: 1, attention: 0, working: 0, audit: 1, done: 0 },
    });

    // Explicit taskCounts passes through cleanly and did-finish-load triggers callback
    const beforeLoadCount = didFinishLoadCount;
    mainWin!.webContentsEmitter.emit('did-finish-load');
    expect(didFinishLoadCount).toBe(beforeLoadCount + 1);
    expect(
      await setTargetHandler(
        { sender: mainWin!.webContents, senderFrame: trustedFrame },
        {
          activeTasks: [],
          taskCounts: { all: 53, attention: 0, working: 2, audit: 0, done: 51 },
        },
      ),
    ).toBe(true);
    expect(statusSnapshotUpdates[statusSnapshotUpdates.length - 1]).toMatchObject({
      target: null,
      activeTasks: [],
      taskCounts: { all: 53, attention: 0, working: 2, audit: 0, done: 51 },
    });

    // Platform menu parity: win32 exposes floating pill toggle, linux omits it cleanly
    const winMenu = buildAppMenuTemplate({
      platform: 'win32',
      appName: 'IM.codes',
      locale: 'zh-CN',
      servers: [],
      activeOrigin: null,
      statusTickerEnabled: false,
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    expect(findMenuItem(winMenu, 'view:status-ticker')?.label).toBe(tPcApp('zh-CN', 'menu.view.statusTickerWin'));
    expect(findMenuItem(winMenu, 'view:status-ticker')?.checked).toBe(false);

    const linuxMenu = buildAppMenuTemplate({
      platform: 'linux',
      appName: 'IM.codes',
      locale: 'en',
      servers: [],
      activeOrigin: null,
      onSelectServer: () => {},
      onAddServer: () => {},
      onRemoveServer: () => {},
      onReload: () => {},
      onForceReload: () => {},
      onToggleDevTools: () => {},
      onClearSession: () => {},
      onBindFallback: () => {},
      onOpenDocs: () => {},
    });
    expect(findMenuItem(linuxMenu, 'view:status-ticker')).toBeUndefined();

    await shell.dispose();
    rmSync(userDataDir, { recursive: true, force: true });

    // Linux desktop keeps global voice target updates without triggering status ticker snapshot hooks
    const linuxHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const linuxStatusUpdates: unknown[] = [];
    const linuxVoiceUpdates: unknown[] = [];
    let linuxMainWin: ReturnType<typeof createFakeShellWindow> | null = null;
    const linuxUserDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-linux-'));
    const linuxIpcMain = {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
        linuxHandlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        linuxHandlers.delete(channel);
      },
    };
    const linuxShell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: linuxUserDataDir,
      ipcMain: linuxIpcMain,
      onGlobalVoiceActiveTarget: (target) => {
        linuxVoiceUpdates.push(target);
      },
      onDesktopStatusSnapshot: (snapshot) => {
        linuxStatusUpdates.push(snapshot);
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        linuxMainWin = win;
        return win;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });
    await linuxShell.addAndSelectServer('https://app.im.codes');
    const linuxTrustedFrame = { url: 'https://app.im.codes/' };
    Object.assign(linuxMainWin!.webContents, { mainFrame: linuxTrustedFrame });
    const linuxSetTarget = linuxHandlers.get(PC_APP_VOICE_CHANNELS.setActiveTarget)!;
    expect(
      await linuxSetTarget(
        { sender: linuxMainWin!.webContents, senderFrame: linuxTrustedFrame },
        {
          serverId: 's1',
          serverName: 'S1',
          sessionName: 'deck_a_brain',
          label: 'Brain',
          isSub: false,
          state: 'running',
          recentMessages: [],
          activeTasks: [{ serverId: 's1', serverName: 'S1', brainLabel: 'B', title: 'Job', status: 'working' }],
        },
      ),
    ).toBe(true);
    expect(linuxVoiceUpdates).toHaveLength(1);
    expect(linuxStatusUpdates).toHaveLength(0);

    await linuxShell.dispose();
    rmSync(linuxUserDataDir, { recursive: true, force: true });
  });

  it('registers theme sync IPC handler, validates sender & payload, and cleans up on dispose', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-theme-'));
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const syncCalls: Array<{ mode: string; resolved: string; hasWin: boolean }> = [];
    let mainWin: ReturnType<typeof createFakeShellWindow> | null = null;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      ipcMain: {
        handle: (channel, handler) => { handlers.set(channel, handler); },
        removeHandler: (channel) => { handlers.delete(channel); },
      },
      onSyncTheme: (mode, resolved, win) => {
        syncCalls.push({ mode, resolved, hasWin: Boolean(win) });
        win?.setBackgroundColor?.(resolved === 'light' ? '#f8fafc' : '#0a0e1a');
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        win.setBackgroundColor = vi.fn();
        mainWin = win;
        return win;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.addAndSelectServer('https://app.im.codes');
    const trustedFrame = { url: 'https://app.im.codes/' };
    Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });
    const handler = handlers.get(PC_APP_THEME_CHANNELS.syncTheme);
    expect(handler).toBeTypeOf('function');

    // Trusted sender & valid payload invokes onSyncTheme + setBackgroundColor
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { mode: 'light', resolved: 'light' })).toBe(true);
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { mode: 'system', resolved: 'dark' })).toBe(true);
    expect(syncCalls).toEqual([
      { mode: 'light', resolved: 'light', hasWin: true },
      { mode: 'system', resolved: 'dark', hasWin: true },
    ]);
    expect(mainWin!.setBackgroundColor).toHaveBeenNthCalledWith(1, '#f8fafc');
    expect(mainWin!.setBackgroundColor).toHaveBeenNthCalledWith(2, '#0a0e1a');

    // Untrusted sender or invalid payload is rejected without calling onSyncTheme
    expect(await handler!({ sender: {}, senderFrame: trustedFrame }, { mode: 'light', resolved: 'light' })).toBe(false);
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: { url: 'https://evil.example/' } }, { mode: 'light', resolved: 'light' })).toBe(false);
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { mode: 'bogus', resolved: 'light' })).toBe(false);
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { mode: 'light', resolved: 'blue' })).toBe(false);
    expect(await handler!({ sender: mainWin!.webContents, senderFrame: trustedFrame }, null)).toBe(false);
    expect(syncCalls).toHaveLength(2);

    await shell.dispose();
    expect(handlers.has(PC_APP_THEME_CHANNELS.syncTheme)).toBe(false);
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it('auto-claims same-origin unclaimed local controlled node after login cookie settles with zero elevation', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-autoclaim-'));
    const idPath = path.join(userDataDir, 'public-identity.json');
    const origin = 'https://app.im.codes';
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: origin }));

    const cookieStore = new Map<string, string>();
    const cookies = Object.assign(new EventEmitter(), {
      get: vi.fn(async ({ name }: { url: string; name?: string }) => {
        if (name && cookieStore.has(name)) {
          return [{ name, value: cookieStore.get(name)!, domain: 'app.im.codes', path: '/', secure: true }];
        }
        return [];
      }),
    }) as unknown as CookiesChangeEventLike & EventEmitter;

    let claimState: 'unclaimed' | 'claimed' = 'unclaimed';
    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push(`${method} ${url}`);
      if (url === 'http://127.0.0.1:43751/') {
        const res = new Response('<script>var B={"csrf":"shell-csrf-1"};</script>', {
          status: 200,
          headers: { 'set-cookie': 'aidesk-local-session=shell-local-1; HttpOnly; SameSite=Strict; Path=/' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/state') {
        const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/action') {
        const res = new Response(JSON.stringify({
          ok: true,
          qrClaim: {
            status: 'pending',
            qrUrl: `${origin}/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd`,
          },
        }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === `${origin}/api/qr-auth/confirm`) {
        claimState = 'claimed';
        const res = new Response(JSON.stringify({ ok: true, claimState: 'claimed' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      return new Response('', { status: 404 });
    });

    const runCommand = vi.fn(async () => {});
    let mainWin: (ReturnType<typeof createFakeShellWindow> & { sent?: Array<{ channel: string; payload: unknown }> }) | null = null;
    const sent: Array<{ channel: string; payload: unknown }> = [];

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir,
      bindDeps: {
        // Isolate bind coordinator from host ~/.imcodes/server.json and LaunchAgent checks.
        existsSync: () => false,
        runCli: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      },
      localNodeDeps: {
        identityPaths: [idPath],
        fetchImpl: fetchMock as unknown as typeof fetch,
        runCommand,
        pollAttempts: 2,
        pollIntervalMs: 0,
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences, cookies });
        Object.assign(win.webContents, {
          send: (channel: string, payload: unknown) => {
            sent.push({ channel, payload });
          },
        });
        mainWin = win;
        return win;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.addAndSelectServer(origin);
    expect(mainWin).not.toBeNull();
    // Before login (no rcc_session/rcc_csrf), no claim attempt hits local panel or server.
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCalls).toEqual([]);

    // Emit rcc_session first, then rcc_csrf immediately (overlapping Electron cookie arrival).
    cookieStore.set(COOKIE_SESSION, 'sess-user-1');
    cookies.emit('changed', {}, { name: COOKIE_SESSION, value: 'sess-user-1', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', false);
    cookieStore.set(COOKIE_CSRF, 'csrf-user-1');
    cookies.emit('changed', {}, { name: COOKIE_CSRF, value: 'csrf-user-1', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', false);

    await vi.waitFor(() => {
      expect(fetchCalls).toContain(`POST ${origin}/api/qr-auth/confirm`);
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(claimState).toBe('claimed');
    expect(sent.some((m) => m.channel === 'imcodes:pc-local-node:changed')).toBe(true);

    // Logout event cleanly resets transient cooldown without errors.
    cookieStore.delete(COOKIE_SESSION);
    cookies.emit('changed', {}, { name: COOKIE_SESSION, value: 'sess-user-1', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', true);

    await shell.dispose();
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it('invalidates in-flight shell auto-claim on logout and replays with the newly logged-in account', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-acct-switch-'));
    const idPath = path.join(userDataDir, 'public-identity.json');
    const origin = 'https://app.im.codes';
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: origin }));

    const cookieStore = new Map<string, string>();
    const cookies = Object.assign(new EventEmitter(), {
      get: vi.fn(async ({ name }: { url: string; name?: string }) => {
        if (name && cookieStore.has(name)) {
          return [{ name, value: cookieStore.get(name)!, domain: 'app.im.codes', path: '/', secure: true }];
        }
        return [];
      }),
    }) as unknown as CookiesChangeEventLike & EventEmitter;

    let releaseFirstState!: () => void;
    let firstStatePaused = false;
    const firstStateGate = new Promise<void>((resolve) => { releaseFirstState = resolve; });
    const confirmCookiesSeen: Array<string | null> = [];
    const fetchCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      fetchCalls.push(`${method} ${url}`);
      if (url === 'http://127.0.0.1:43751/') {
        const res = new Response('<script>var B={"csrf":"shell-csrf-2"};</script>', {
          status: 200,
          headers: { 'set-cookie': 'aidesk-local-session=shell-local-2; HttpOnly; SameSite=Strict; Path=/' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/state') {
        if (!firstStatePaused) {
          firstStatePaused = true;
          await firstStateGate;
        }
        const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState: 'unclaimed' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/action') {
        const res = new Response(JSON.stringify({
          ok: true,
          qrClaim: {
            status: 'pending',
            qrUrl: `${origin}/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd`,
          },
        }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === `${origin}/api/qr-auth/confirm`) {
        confirmCookiesSeen.push(headers.get('cookie'));
        const res = new Response(JSON.stringify({ ok: true, claimState: 'claimed' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      return new Response('', { status: 404 });
    });

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir,
      bindDeps: {
        existsSync: () => false,
        runCli: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      },
      localNodeDeps: {
        identityPaths: [idPath],
        fetchImpl: fetchMock as unknown as typeof fetch,
        runCommand: vi.fn(async () => {}),
        pollAttempts: 2,
        pollIntervalMs: 0,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences, cookies }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });

    await shell.addAndSelectServer(origin);
    cookieStore.set(COOKIE_SESSION, 'sess-user-A');
    cookieStore.set(COOKIE_CSRF, 'csrf-user-A');
    cookies.emit('changed', {}, { name: COOKIE_SESSION, value: 'sess-user-A', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', false);

    await vi.waitFor(() => {
      expect(fetchCalls).toContain('GET http://127.0.0.1:43751/api/state');
    });

    // User A logs out, then User B logs in while User A's local panel request is still suspended.
    cookieStore.delete(COOKIE_SESSION);
    cookieStore.delete(COOKIE_CSRF);
    cookies.emit('changed', {}, { name: COOKIE_SESSION, value: 'sess-user-A', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', true);

    cookieStore.set(COOKIE_SESSION, 'sess-user-B');
    cookieStore.set(COOKIE_CSRF, 'csrf-user-B');
    cookies.emit('changed', {}, { name: COOKIE_SESSION, value: 'sess-user-B', domain: 'app.im.codes' } satisfies CookieLike, 'explicit', false);

    releaseFirstState();
    await vi.waitFor(() => {
      expect(confirmCookiesSeen).toHaveLength(1);
    });
    expect(confirmCookiesSeen).toEqual(['rcc_session=sess-user-B; rcc_csrf=csrf-user-B']);

    await shell.dispose();
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it('prompts once when RAM > 16 GiB on capable PC, switches to qwen3-1.7b on accept, respects dismiss, and skips <=16 GiB or low-VRAM win32', async () => {
    const { PcAppHighAccuracyPromptStore, PC_HIGH_ACCURACY_MIN_RAM_BYTES } = await import('../src/speech-models.js');
    const mlxBin = path.join(tempDir, 'imcodes-speech-mlx');
    writeFileSync(mlxBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const winBin = path.join(tempDir, 'imcodes-speech-win.exe');
    writeFileSync(winBin, 'exe');

    const weights06 = Buffer.from('weights-06b-test');
    const sha06 = createHash('sha256').update(weights06).digest('hex');
    const weights17 = Buffer.from('weights-17b-test');
    const sha17 = createHash('sha256').update(weights17).digest('hex');
    const manifests: Record<PcAppSpeechVariant, PcAppSpeechModelManifest> = {
      '0.6b': {
        choice: 'qwen3-0.6b',
        variant: '0.6b',
        repoId: 'mock/0.6b',
        revision: 'rev06',
        files: [{ filename: 'model.safetensors', expectedSize: weights06.length, expectedSha256: sha06 }],
      },
      '1.7b': {
        choice: 'qwen3-1.7b',
        variant: '1.7b',
        repoId: 'mock/1.7b',
        revision: 'rev17',
        files: [{ filename: 'model.safetensors', expectedSize: weights17.length, expectedSha256: sha17 }],
      },
    };
    const modelsDir = path.join(tempDir, 'models');
    mkdirSync(path.join(modelsDir, '1.7b'), { recursive: true });
    writeFileSync(path.join(modelsDir, '1.7b', 'model.safetensors'), weights17);
    writeFileSync(path.join(modelsDir, '1.7b', '.verified-rev17'), 'ok');
    const stubSpawnHelper = () => {
      const em = new EventEmitter();
      return Object.assign(em, {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { write: vi.fn(), end: vi.fn() },
        kill: vi.fn(() => { em.emit('exit', 0, null); }),
      }) as unknown as import('node:child_process').ChildProcess;
    };

    // Case 1: <= 16 GiB on darwin -> never prompts
    const dirUnder = mkdtempSync(path.join(tempDir, 'under16-'));
    const underBox = vi.fn(async () => ({ response: 1 }));
    const shellUnder = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: dirUnder,
      getTotalMemoryBytes: () => PC_HIGH_ACCURACY_MIN_RAM_BYTES,
      voiceDeps: { arch: 'arm64', mlxHelperPath: mlxBin, isMlxSupported: true, spawnHelper: stubSpawnHelper, speechModelsDir: modelsDir, manifests },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: underBox,
    });
    await shellUnder.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(underBox).not.toHaveBeenCalled();
    await shellUnder.dispose();

    // Case 2: Win32 with 32 GiB RAM but low VRAM (2048 MB) -> never prompts
    const dirLowVram = mkdtempSync(path.join(tempDir, 'lowvram-'));
    const lowVramBox = vi.fn(async () => ({ response: 1 }));
    const shellLowVram = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: dirLowVram,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: {
        speechHelperPath: winBin,
        runHelperAsync: async () => JSON.stringify({ ok: true, localAsrSupported: true, provider: 'cpu', vramMb: 2048 }),
        speechModelsDir: modelsDir,
        manifests,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: lowVramBox,
    });
    await shellLowVram.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(lowVramBox).not.toHaveBeenCalled();
    await shellLowVram.dispose();

    // Case 3: Win32 with 32 GiB RAM + 8192 MB VRAM -> prompts once, switching on confirm
    const dirWinOk = mkdtempSync(path.join(tempDir, 'winok-'));
    const winOkBox = vi.fn(async () => ({ response: 1 }));
    const shellWinOk = createPcAppShell({
      platform: 'win32',
      appName: 'IM.codes',
      userDataDir: dirWinOk,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: {
        speechHelperPath: winBin,
        runHelperAsync: async () => JSON.stringify({ ok: true, localAsrSupported: true, provider: 'directml', vramMb: 8192 }),
        spawnHelper: stubSpawnHelper,
        speechModelsDir: modelsDir,
        manifests,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: winOkBox,
    });
    await shellWinOk.ensureWindow();
    await vi.waitFor(() => expect(winOkBox).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(shellWinOk.voice.getSpeechModelStatusSync().selectedModel).toBe('qwen3-1.7b'));
    expect(new PcAppHighAccuracyPromptStore(dirWinOk).load()).toBe('accepted');
    await shellWinOk.dispose();

    // Case 4: Darwin >16 GiB RAM, non-blocking startup, confirm -> qwen3-1.7b + persists; second launch does NOT re-prompt
    const dirAccept = mkdtempSync(path.join(tempDir, 'accept-'));
    let releaseDialog!: (res: { response: number }) => void;
    const acceptBox = vi.fn(
      () => new Promise<{ response: number }>((resolve) => {
        releaseDialog = resolve;
      }),
    );
    const shellAccept = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: dirAccept,
      welcomeLocale: 'zh-CN',
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: { arch: 'arm64', mlxHelperPath: mlxBin, isMlxSupported: true, spawnHelper: stubSpawnHelper, speechModelsDir: modelsDir, manifests },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: acceptBox,
    });
    // Must resolve non-blockingly before user answers dialog
    await shellAccept.ensureWindow();
    await vi.waitFor(() => expect(acceptBox).toHaveBeenCalledTimes(1));
    expect(acceptBox.mock.calls[0]?.[1]).toMatchObject({
      title: tPcApp('zh-CN', 'menu.voice.highAccuracyPrompt.title'),
      buttons: [
        tPcApp('zh-CN', 'menu.voice.highAccuracyPrompt.dismiss'),
        tPcApp('zh-CN', 'menu.voice.highAccuracyPrompt.confirm'),
      ],
    });
    releaseDialog({ response: 1 });
    await vi.waitFor(() => expect(shellAccept.voice.getSpeechModelStatusSync().selectedModel).toBe('qwen3-1.7b'));
    expect(new PcAppHighAccuracyPromptStore(dirAccept).load()).toBe('accepted');
    await shellAccept.dispose();

    // Relaunch with same userDataDir must NOT re-prompt
    const relaunchBox = vi.fn(async () => ({ response: 1 }));
    const shellAccept2 = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: dirAccept,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: { arch: 'arm64', mlxHelperPath: mlxBin, isMlxSupported: true, spawnHelper: stubSpawnHelper, speechModelsDir: modelsDir, manifests },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: relaunchBox,
    });
    await shellAccept2.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(relaunchBox).not.toHaveBeenCalled();
    await shellAccept2.dispose();

    // Case 5: User dismisses -> keeps 'system', persists 'dismissed', does not re-prompt on relaunch
    const dirDismiss = mkdtempSync(path.join(tempDir, 'dismiss-'));
    const dismissBox = vi.fn(async () => ({ response: 0 }));
    const shellDismiss = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: dirDismiss,
      getTotalMemoryBytes: () => 24 * 1024 ** 3,
      voiceDeps: { arch: 'arm64', mlxHelperPath: mlxBin, isMlxSupported: true, spawnHelper: stubSpawnHelper, speechModelsDir: modelsDir, manifests },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: dismissBox,
    });
    await shellDismiss.ensureWindow();
    await vi.waitFor(() => expect(dismissBox).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(new PcAppHighAccuracyPromptStore(dirDismiss).load()).toBe('dismissed'));
    expect(shellDismiss.voice.getSpeechModelStatusSync().selectedModel).toBe('system');
    await shellDismiss.dispose();

    const relaunchDismissBox = vi.fn(async () => ({ response: 1 }));
    const shellDismiss2 = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: dirDismiss,
      getTotalMemoryBytes: () => 24 * 1024 ** 3,
      voiceDeps: { arch: 'arm64', mlxHelperPath: mlxBin, isMlxSupported: true, spawnHelper: stubSpawnHelper, speechModelsDir: modelsDir, manifests },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: relaunchDismissBox,
    });
    await shellDismiss2.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(relaunchDismissBox).not.toHaveBeenCalled();
    await shellDismiss2.dispose();

    // Case 6: Linux >16 GiB with CUDA ONNX helper prompts non-blockingly (even when selectedModel=system), switches to qwen3-1.7b, and keeps voice:menu absent; Linux CPU-only stays silent
    const linuxBin = path.join(tempDir, 'imcodes-speech-linux');
    writeFileSync(linuxBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const dirLinuxCuda = mkdtempSync(path.join(tempDir, 'linux-cuda-ok-'));
    const linuxMenus: Electron.MenuItemConstructorOptions[][] = [];
    const linuxCudaBox = vi.fn(async () => ({ response: 1 }));
    const shellLinuxCuda = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: dirLinuxCuda,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: {
        linuxSpeechHelperPath: linuxBin,
        linuxProvider: 'cuda',
        runHelperAsync: async () => JSON.stringify({
          ok: true,
          localAsrSupported: true,
          provider: 'cuda',
          cudaEligible: true,
          vramMb: 8192,
        }),
        spawnHelper: stubSpawnHelper,
        speechModelsDir: modelsDir,
        manifests,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: (template) => { linuxMenus.push(template); },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: linuxCudaBox,
    });
    await shellLinuxCuda.ensureWindow();
    await vi.waitFor(() => expect(linuxCudaBox).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(shellLinuxCuda.voice.getSpeechModelStatusSync().selectedModel).toBe('qwen3-1.7b'));
    expect(new PcAppHighAccuracyPromptStore(dirLinuxCuda).load()).toBe('accepted');
    expect(linuxMenus.every((m) => findMenuItem(m, 'voice:menu') === undefined)).toBe(true);
    await shellLinuxCuda.dispose();

    const dirLinuxCpu = mkdtempSync(path.join(tempDir, 'linux-cpu-silent-'));
    const linuxCpuBox = vi.fn(async () => ({ response: 1 }));
    const shellLinuxCpu = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: dirLinuxCpu,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: {
        linuxSpeechHelperPath: linuxBin,
        linuxProvider: 'cpu',
        runHelperAsync: async () => JSON.stringify({
          ok: true,
          localAsrSupported: true,
          provider: 'cpu',
          cudaEligible: false,
          vramMb: 0,
        }),
        speechModelsDir: modelsDir,
        manifests,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: linuxCpuBox,
    });
    await shellLinuxCpu.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(linuxCpuBox).not.toHaveBeenCalled();
    expect(shellLinuxCpu.voice.getSpeechModelStatusSync().localAsrSupported).toBe(true);
    expect(shellLinuxCpu.voice.getSpeechModelStatusSync().probedExecutionProvider).toBe('cpu');
    expect(shellLinuxCpu.voice.getSpeechModelStatusSync().selectedModel).toBe('system');
    await shellLinuxCpu.dispose();

    // Case 7: Linux >16 GiB without helper / localAsrSupported=false -> stays silent and never prompts
    const dirLinuxNoHelper = mkdtempSync(path.join(tempDir, 'linux-nohelper-'));
    const linuxSilentBox = vi.fn(async () => ({ response: 1 }));
    const shellLinuxNoHelper = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: dirLinuxNoHelper,
      getTotalMemoryBytes: () => 32 * 1024 ** 3,
      voiceDeps: {
        resourcesPath: dirLinuxNoHelper,
        speechModelsDir: modelsDir,
        manifests,
      },
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: linuxSilentBox,
    });
    await shellLinuxNoHelper.ensureWindow();
    await new Promise((r) => setTimeout(r, 30));
    expect(linuxSilentBox).not.toHaveBeenCalled();
    expect(shellLinuxNoHelper.voice.getSpeechModelStatusSync().localAsrSupported).toBe(false);
    await shellLinuxNoHelper.dispose();
  });

  it('exposes controlled-node bind/rebind menu item in Server menu and confirms before elevating on boundToDifferentServer', async () => {
    const dir = mkdtempSync(path.join(tempDir, 'menu-rebind-'));
    const idPath = path.join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1122334455', serverUrl: 'https://other.imcodes.test' }));

    let latestMenu: MenuItemOptionsLike[] = [];
    const runCommand = vi.fn(async () => {
      writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '9988776655', serverUrl: 'https://target.imcodes.test' }));
    });
    const showMessageBox = vi
      .fn()
      .mockResolvedValueOnce({ response: 0 }) // Cancel first
      .mockResolvedValueOnce({ response: 1 }); // Confirm second

    const shell = createPcAppShell({
      platform: 'linux',
      appName: 'IM.codes',
      userDataDir: dir,
      createMainWindow: (opts) => createFakeShellWindow({ webPreferences: opts.webPreferences }),
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: (template) => {
        latestMenu = template;
      },
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox,
      localNodeDeps: {
        arch: 'x64',
        identityPaths: [idPath],
        isRoot: () => true,
        pollAttempts: 2,
        pollIntervalMs: 0,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
          if (url.endsWith('/api/enroll/v2/ticket')) {
            const installScriptSha256 = createHash('sha256').update('#!/bin/sh\necho ok\n').digest('hex');
            return new Response(JSON.stringify({ installCode: '01CAFE123456', installScriptSha256 }), { status: 200 });
          }
          if (url.endsWith('/i/01CAFE123456')) return new Response('#!/bin/sh\necho ok\n', { status: 200 });
          return new Response('', { status: 404 });
        }) as unknown as typeof fetch,
        runCommand,
      },
    });
    const fakeSess = {
      cookies: {
        on: () => {},
        get: async ({ name }: { name: string }) => [
          { name, value: `${name}-val`, domain: 'target.imcodes.test', path: '/' },
        ],
      },
    };
    await shell.ensureWindow();
    const win = shell.getMainWindow() as unknown as { webContents: { session: unknown } };
    win.webContents.session = fakeSess;

    await shell.addAndSelectServer('https://target.imcodes.test', 'Target');
    const rebindItem = findMenuItem(latestMenu, 'server:local-node-bind');
    expect(rebindItem?.enabled).toBe(true);
    expect(rebindItem?.label).toContain('https://other.imcodes.test');

    // Cancel confirmation dialog -> no runCommand invocation
    rebindItem?.click?.();
    await vi.waitFor(() => {
      expect(showMessageBox).toHaveBeenCalledTimes(1);
    });
    expect(runCommand).not.toHaveBeenCalled();

    // Confirm rebind -> runs elevated installer, updates menu label to bound nodeId
    rebindItem?.click?.();
    await vi.waitFor(() => {
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(findMenuItem(latestMenu, 'server:local-node-bind')?.label).toContain('9988776655');
    });
    await shell.dispose();
  });

  it('reloads active document once when relayBridge.addRelay trusts a new relay origin so CSP allows direct WSS while preserving primary origin and allowlist', async () => {
    let headersHandler: ((details: { url: string; resourceType?: string; responseHeaders?: Record<string, string | string[]> }, cb: (res: { responseHeaders?: Record<string, string | string[]> }) => void) => void) | null = null;
    const reloadSpy = vi.fn();
    let createdWin!: ReturnType<typeof createFakeShellWindow>;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      createMainWindow: (opts) => {
        createdWin = createFakeShellWindow({ webPreferences: opts.webPreferences });
        const webContents = createdWin.webContents as unknown as {
          reload: typeof reloadSpy;
          session: { webRequest: { onHeadersReceived: (fn: NonNullable<typeof headersHandler>) => void } };
        };
        webContents.reload = reloadSpy;
        webContents.session.webRequest = {
          onHeadersReceived: (fn) => {
            headersHandler = fn;
          },
        };
        return createdWin;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 1 })),
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://primary.imcodes.test', 'Primary');
    expect(shell.controller.getActiveOrigin()).toBe('https://primary.imcodes.test');
    expect(headersHandler).not.toBeNull();

    const readRewrittenCsp = (): string => {
      let result = '';
      headersHandler!(
        {
          url: 'https://primary.imcodes.test/',
          resourceType: 'mainFrame',
          responseHeaders: {
            'Content-Security-Policy': "default-src 'self'; connect-src 'self' https://primary.imcodes.test; img-src 'self' data: blob:",
          },
        },
        (out) => {
          const csp = out.responseHeaders?.['Content-Security-Policy'];
          result = typeof csp === 'string' ? csp : '';
        },
      );
      return result;
    };

    // Before adding secondary relay: relay-b is absent from CSP
    const beforeCsp = readRewrittenCsp();
    expect(beforeCsp).not.toContain('relay-b.imcodes.test');
    expect(reloadSpy).not.toHaveBeenCalled();

    // Add secondary relay -> triggers exactly one reload handoff after microtask
    const addRes = shell.relayBridge.addRelay({ url: 'https://relay-b.imcodes.test', label: 'Relay B' });
    expect(addRes).toMatchObject({ ok: true, origin: 'https://relay-b.imcodes.test', cspReloadRequired: true });
    await Promise.resolve();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Primary active origin remains intact
    expect(shell.controller.getActiveOrigin()).toBe('https://primary.imcodes.test');

    // Re-adding the same trusted relay does NOT reload again
    const reAddRes = shell.relayBridge.addRelay({ url: 'https://relay-b.imcodes.test' });
    expect(reAddRes).toMatchObject({ ok: true, origin: 'https://relay-b.imcodes.test', cspReloadRequired: false });
    await Promise.resolve();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Reloaded document CSP now permits direct HTTPS/WSS to relay-b and still excludes untrusted origins
    const afterCsp = readRewrittenCsp();
    expect(afterCsp).toContain('https://relay-b.imcodes.test');
    expect(afterCsp).toContain('wss://relay-b.imcodes.test');
    expect(afterCsp).not.toContain('evil.example');

    await shell.dispose();
  });

  it('enforces trusted sender on global dictation engine/event/ack IPC, isolates sessionIds, and resets on navigation', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-shell-gd-'));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sentToRenderer: Array<{ channel: string; payload: unknown }> = [];
    let mainWin: ReturnType<typeof createFakeShellWindow> | null = null;
    const ipcMain = {
      handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(ch, fn); },
      removeHandler: (ch: string) => { handlers.delete(ch); },
    };
    const shell = createPcAppShell({
      appName: 'IM.codes',
      userDataDir,
      platform: 'darwin',
      ipcMain,
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        win.webContents.send = (channel: string, payload?: unknown) => {
          sentToRenderer.push({ channel, payload });
        };
        mainWin = win;
        return win;
      },
      createPromptWindow: () => {
        throw new Error('unused');
      },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 0 }),
    });
    await shell.addAndSelectServer('https://trusted.imcodes.test');
    const trustedFrame = { url: 'https://trusted.imcodes.test/' };
    const untrustedFrame = { url: 'https://evil.example/' };
    Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });
    const setPref = handlers.get(PC_APP_VOICE_CHANNELS.setEnginePreference)!;
    const ackCmd = handlers.get(PC_APP_VOICE_CHANNELS.ackGlobalDictation)!;
    const sendEv = handlers.get(PC_APP_VOICE_CHANNELS.globalDictationEvent)!;

    // Default is local; untrusted senders rejected
    expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
    expect(await setPref({ sender: mainWin!.webContents, senderFrame: untrustedFrame }, { mode: 'remote', providerId: 'official' })).toBe(false);
    expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });

    // Trusted sender updates engine preference
    expect(await setPref({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { mode: 'remote', providerId: 'official' })).toBe(true);
    expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'remote', providerId: 'official' });

    // Start routes command & accepts events only for active sessionId
    const events: unknown[] = [];
    const startPromise = shell.globalDictationBridge.start({
      sessionId: 'gd-1',
      locale: 'zh-CN',
      onEvent: (ev) => events.push(ev),
    });
    expect(sentToRenderer).toContainEqual({
      channel: PC_APP_VOICE_CHANNELS.globalDictationCommand,
      payload: { action: 'start', sessionId: 'gd-1', locale: 'zh-CN' },
    });
    expect(await ackCmd({ sender: mainWin!.webContents, senderFrame: untrustedFrame }, { sessionId: 'gd-1', action: 'start', ok: true })).toBe(false);
    expect(await ackCmd({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { sessionId: 'gd-1', action: 'start', ok: true })).toBe(true);
    expect(await startPromise).toEqual({ ok: true });

    // Stale sessionId event rejected; matching sessionId delivered
    expect(await sendEv({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { sessionId: 'stale', event: { type: 'result', text: 'bad', isFinal: false } })).toBe(false);
    expect(await sendEv({ sender: mainWin!.webContents, senderFrame: trustedFrame }, { sessionId: 'gd-1', event: { type: 'result', text: 'good', isFinal: false } })).toBe(true);
    expect(events).toEqual([{ type: 'result', text: 'good', isFinal: false }]);

    // Navigation resets preference to local, revokes renderer native captures, and emits error to tear down active global dictation
    const revokeSpy = vi.spyOn(shell.voice, 'revokeRendererCaptures');
    mainWin!.webContentsEmitter.emit('did-navigate');
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
    expect(events[events.length - 1]).toMatchObject({ type: 'error', code: 'navigation' });

    mainWin!.webContentsEmitter.emit('render-process-gone');
    expect(revokeSpy).toHaveBeenCalledTimes(2);
    mainWin!.emitter.emit('closed');
    expect(revokeSpy).toHaveBeenCalledTimes(3);

    // Graceful stop (abort: false) during pending start keeps activeGlobalDictation alive for trailing results/end
    revokeSpy.mockRestore();
    await shell.ensureWindow();
    const reWin = mainWin!;
    Object.assign(reWin.webContents, { mainFrame: trustedFrame });
    await setPref({ sender: reWin.webContents, senderFrame: trustedFrame }, { mode: 'remote', providerId: 'official' });
    const drainEvents: unknown[] = [];
    const drainStartPromise = shell.globalDictationBridge.start({
      sessionId: 'gd-drain',
      onEvent: (ev) => drainEvents.push(ev),
    });
    const drainStopPromise = shell.globalDictationBridge.stop({ sessionId: 'gd-drain', abort: false });
    expect(await drainStartPromise).toEqual({ ok: false, error: 'drain_requested' });
    expect(await sendEv({ sender: reWin.webContents, senderFrame: trustedFrame }, { sessionId: 'gd-drain', event: { type: 'result', text: 'tail text', isFinal: true } })).toBe(true);
    expect(drainEvents).toEqual([{ type: 'result', text: 'tail text', isFinal: true }]);
    expect(await ackCmd({ sender: reWin.webContents, senderFrame: trustedFrame }, { sessionId: 'gd-drain', action: 'stop', ok: true })).toBe(true);
    await drainStopPromise;

    await shell.dispose();
  });

  it('purges relay credentials on removeServer, stamps active target scope, and aborts in-flight fetches on navigation/renderer-gone/dispose', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-relay-iso-'));
    const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => unknown>();
    let mainWin: ReturnType<typeof createFakeShellWindow> | null = null;
    const observedSignals: AbortSignal[] = [];
    let latestTarget: unknown = null;

    const shell = createPcAppShell({
      userDataDir,
      appName: 'IM.codes',
      preloadPath: '/tmp/preload.cjs',
      platform: 'darwin',
      ipcMain: {
        handle: (channel, handler) => { handlers.set(channel, handler); },
        removeHandler: (channel) => { handlers.delete(channel); },
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
        decryptString: (buf) => Buffer.from(buf.toString('utf8').slice(4), 'base64').toString('utf8'),
      },
      relayFetch: async (url, init) => {
        if (url.endsWith('/api/auth/user/me')) {
          return new Response(JSON.stringify({ id: 'ext-u1', username: 'ext' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (init?.signal) observedSignals.push(init.signal);
        return new Promise<Response>(() => {});
      },
      onGlobalVoiceActiveTarget: (target) => {
        latestTarget = target;
      },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        Object.assign(win.webContents.session, {
          fetch: async (url: string) => {
            if (url === 'https://relay-a.example/api/auth/user/me') {
              return new Response(JSON.stringify({ id: 'primary-u1', username: 'alice' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response('not found', { status: 404 });
          },
        });
        mainWin = win;
        return win;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    try {
      await shell.addAndSelectServer('https://relay-a.example', 'A');
      shell.store.addServer('https://relay-b.example', 'B');
      const trustedFrame = { url: 'https://relay-a.example/' };
      Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });
      const ev: PcAppIpcInvokeEventLike = { sender: mainWin!.webContents, senderFrame: trustedFrame };

      // Spoofed accountUserId mismatching verified primary session fails closed
      const setAccount = handlers.get('imcodes:pc-relay:set-active-account')!;
      expect(await setAccount(ev, { userId: 'spoofed-u2' })).toEqual({ ok: false, error: 'not_signed_in' });
      expect(shell.relayBridge.listSaved()).toEqual({ ok: true, relays: [] });

      // Verified active primary account succeeds via main-process session fetch
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });

      // setActiveTarget stamps activeOrigin and activePrimaryAccountUserId when omitted by renderer
      const setActiveTarget = handlers.get(PC_APP_VOICE_CHANNELS.setActiveTarget)!;
      expect(await setActiveTarget(ev, {
        serverId: 'srv-1',
        serverName: 'Srv',
        sessionName: 'deck_a',
        label: 'A',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      })).toBe(true);
      expect(latestTarget).toMatchObject({
        relayOrigin: 'https://relay-a.example',
        accountUserId: 'primary-u1',
        serverId: 'srv-1',
        sessionName: 'deck_a',
      });

      // External relay target MUST NOT be stamped with activePrimaryAccountUserId
      expect(await setActiveTarget(ev, {
        relayOrigin: 'https://relay-b.example',
        serverId: 'srv-1',
        serverName: 'SrvB',
        sessionName: 'deck_a',
        label: 'B',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      })).toBe(true);
      expect(latestTarget).toMatchObject({
        relayOrigin: 'https://relay-b.example',
        serverId: 'srv-1',
        sessionName: 'deck_a',
      });
      expect((latestTarget as { accountUserId?: unknown })?.accountUserId).toBeUndefined();

      // Save external credential and start an in-flight fetch (no requestId)
      expect((await shell.relayBridge.saveApiKey({ origin: 'https://relay-b.example', apiKey: 'k-b' })).ok).toBe(true);
      const pendingFetch = shell.relayBridge.fetch({ origin: 'https://relay-b.example', path: '/api/server' });
      await new Promise((r) => setTimeout(r, 15));
      expect(observedSignals[0]?.aborted).toBe(false);

      // did-navigate aborts in-flight fetches and clears active account (fails closed)
      mainWin!.webContentsEmitter.emit('did-navigate');
      expect(observedSignals[0]?.aborted).toBe(true);
      expect(await pendingFetch).toMatchObject({ ok: false, error: 'request_canceled' });
      expect(shell.relayBridge.listSaved()).toEqual({ ok: true, relays: [] });

      // Re-sign in and confirm removeServer purges credentials for removed origin
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });
      expect(await shell.removeServer('https://relay-b.example')).toBe(true);
      shell.store.addServer('https://relay-b.example', 'B-readded');
      const afterReadd = shell.relayBridge.listSaved();
      expect(afterReadd.ok && afterReadd.relays.find((r) => r.origin === 'https://relay-b.example')?.hasCredential).toBe(false);
    } finally {
      await shell.dispose();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('preserves preferredVoiceEngine and non-conflicting targets across initial null->userId bind, while failing closed on conflicts, switches, and logout', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-first-bind-'));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let mainWin: FakeShellWindow | null = null;
    let latestTarget: unknown = null;
    let latestSnapshot: unknown = null;
    let verifiedUser: string | null = 'primary-u1';

    const shell = createPcAppShell({
      userDataDir,
      platform: 'darwin',
      statusTickerSupported: true,
      ipcMain: {
        handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
        removeHandler: (channel) => { handlers.delete(channel); },
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
        decryptString: (buf) => Buffer.from(buf.toString('utf8').slice(4), 'base64').toString('utf8'),
      },
      onGlobalVoiceActiveTarget: (target) => { latestTarget = target; },
      onDesktopStatusSnapshot: (snap) => { latestSnapshot = snap; },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        Object.assign(win.webContents.session, {
          fetch: async (url: string) => {
            if (url === 'https://relay-a.example/api/auth/user/me') {
              if (!verifiedUser) return new Response('unauthorized', { status: 401 });
              return new Response(JSON.stringify({ id: verifiedUser, username: verifiedUser }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response('not found', { status: 404 });
          },
        });
        mainWin = win;
        return win;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    try {
      await shell.addAndSelectServer('https://relay-a.example', 'A');
      shell.store.addServer('https://relay-b.example', 'B');
      const trustedFrame = { url: 'https://relay-a.example/' };
      Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });
      const ev: PcAppIpcInvokeEventLike = { sender: mainWin!.webContents, senderFrame: trustedFrame };
      const setPref = handlers.get(PC_APP_VOICE_CHANNELS.setEnginePreference)!;
      const setActiveTarget = handlers.get(PC_APP_VOICE_CHANNELS.setActiveTarget)!;
      const setAccount = handlers.get('imcodes:pc-relay:set-active-account')!;

      // 1. Renderer sets remote preference & unbound primary target BEFORE async setActiveAccount resolves.
      expect(await setPref(ev, { mode: 'remote', providerId: 'asr_official' })).toBe(true);
      expect(await setActiveTarget(ev, {
        serverId: 'srv-1',
        serverName: 'Srv',
        sessionName: 'deck_a',
        label: 'A',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      })).toBe(true);

      // Async primary verification completes (null -> primary-u1): MUST preserve remote preference and stamp target!
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'remote', providerId: 'asr_official' });
      expect(latestTarget).toMatchObject({
        relayOrigin: 'https://relay-a.example',
        accountUserId: 'primary-u1',
        serverId: 'srv-1',
        sessionName: 'deck_a',
      });
      expect(latestSnapshot).toMatchObject({
        target: expect.objectContaining({
          relayOrigin: 'https://relay-a.example',
          accountUserId: 'primary-u1',
          sessionName: 'deck_a',
        }),
      });

      // 2. Switching account (primary-u1 -> primary-u2) MUST fail-closed and reset preference to local.
      verifiedUser = 'primary-u2';
      expect(await setAccount(ev, { userId: 'primary-u2' })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
      expect(latestSnapshot).toEqual({ target: null, activeTasks: [] });

      // 3. Logout (primary-u2 -> null) MUST fail-closed.
      await setPref(ev, { mode: 'remote', providerId: 'asr_official' });
      verifiedUser = null;
      expect(await setAccount(ev, { userId: 'primary-u2' })).toEqual({ ok: false, error: 'not_signed_in' });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();

      // 4. External relay target during null -> primary-u1 MUST NOT be stamped with primary accountUserId.
      await setPref(ev, { mode: 'remote', providerId: 'asr_official' });
      await setActiveTarget(ev, {
        relayOrigin: 'https://relay-b.example',
        serverId: 'srv-ext',
        serverName: 'Ext',
        sessionName: 'deck_ext',
        label: 'Ext',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      });
      verifiedUser = 'primary-u1';
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'remote', providerId: 'asr_official' });
      expect(latestTarget).toMatchObject({
        relayOrigin: 'https://relay-b.example',
        serverId: 'srv-ext',
        sessionName: 'deck_ext',
      });
      expect((latestTarget as { accountUserId?: unknown })?.accountUserId).toBeUndefined();

      // 5. Reset via navigation, then test conflicting explicit accountUserId on primary target during null -> primary-u1.
      mainWin!.webContentsEmitter.emit('did-navigate');
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      await setPref(ev, { mode: 'remote', providerId: 'asr_official' });
      await setActiveTarget(ev, {
        serverId: 'srv-1',
        serverName: 'Srv',
        sessionName: 'deck_stale',
        accountUserId: 'stale-other-user',
        label: 'Stale',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      });
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
      expect(latestSnapshot).toEqual({ target: null, activeTasks: [] });

      // 6. Nested conflicting statusTarget on external wrapper during null -> primary-u1 MUST also fail-closed.
      mainWin!.webContentsEmitter.emit('did-navigate');
      await setPref(ev, { mode: 'remote', providerId: 'asr_official' });
      await setActiveTarget(ev, {
        relayOrigin: 'https://relay-b.example',
        serverId: 'srv-ext',
        serverName: 'Ext',
        sessionName: 'deck_ext',
        label: 'Ext',
        isSub: false,
        state: 'idle',
        recentMessages: [],
        statusTarget: {
          serverId: 'srv-1',
          serverName: 'Srv',
          sessionName: 'deck_stale',
          accountUserId: 'stale-other-user',
          label: 'Stale',
          isSub: false,
          state: 'idle',
        },
      });
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
    } finally {
      await shell.dispose();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('clears staged voice preference, targets, and capture scope on initial verification rejection or logout during unbound verify', async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-shell-reject-unbound-'));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let mainWin: FakeShellWindow | null = null;
    let latestTarget: unknown = null;
    let latestSnapshot: unknown = null;
    let verifyFn: () => Promise<Response> = async () => new Response('unauthorized', { status: 401 });

    const shell = createPcAppShell({
      userDataDir,
      platform: 'darwin',
      statusTickerSupported: true,
      ipcMain: {
        handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
        removeHandler: (channel) => { handlers.delete(channel); },
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
        decryptString: (buf) => Buffer.from(buf.toString('utf8').slice(4), 'base64').toString('utf8'),
      },
      onGlobalVoiceActiveTarget: (target) => { latestTarget = target; },
      onDesktopStatusSnapshot: (snap) => { latestSnapshot = snap; },
      createMainWindow: (opts) => {
        const win = createFakeShellWindow({ webPreferences: opts.webPreferences });
        Object.assign(win.webContents.session, {
          fetch: async (url: string) => {
            if (url === 'https://relay-a.example/api/auth/user/me') return verifyFn();
            return new Response('not found', { status: 404 });
          },
        });
        mainWin = win;
        return win;
      },
      createPromptWindow: () => { throw new Error('unused'); },
      setApplicationMenu: () => {},
      openExternal: () => {},
      showSaveDialogSync: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
    });

    try {
      await shell.addAndSelectServer('https://relay-a.example', 'A');
      const trustedFrame = { url: 'https://relay-a.example/' };
      Object.assign(mainWin!.webContents, { mainFrame: trustedFrame });
      const ev: PcAppIpcInvokeEventLike = { sender: mainWin!.webContents, senderFrame: trustedFrame };
      const setPref = handlers.get(PC_APP_VOICE_CHANNELS.setEnginePreference)!;
      const setActiveTarget = handlers.get(PC_APP_VOICE_CHANNELS.setActiveTarget)!;
      const setAccount = handlers.get('imcodes:pc-relay:set-active-account')!;
      const syncCapture = handlers.get('imcodes:pc-capture:sync-target-sessions');
      const stageAll = async () => {
        expect(await setPref(ev, { mode: 'remote', providerId: 'asr_official' })).toBe(true);
        expect(await setActiveTarget(ev, {
          serverId: 'srv-1',
          serverName: 'Srv',
          sessionName: 'deck_staged',
          label: 'Staged',
          isSub: false,
          state: 'idle',
          recentMessages: [],
        })).toBe(true);
        if (syncCapture) {
          await syncCapture(ev, [{
            serverId: 'srv-1',
            serverName: 'Srv',
            sessionName: 'deck_staged',
            label: 'Staged',
            isSub: false,
            isActive: true,
            state: 'idle',
          }]);
        }
      };

      // 1. First verification fails from unbound null state -> MUST immediately clear staged state.
      await stageAll();
      verifyFn = async () => new Response('unauthorized', { status: 401 });
      expect(await setAccount(ev, { userId: 'primary-u1' })).toEqual({ ok: false, error: 'not_signed_in' });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
      expect(latestSnapshot).toEqual({ target: null, activeTasks: [] });

      // 2. Explicit logout (userId: null) from unbound null state -> MUST immediately clear staged state.
      await stageAll();
      expect(await setAccount(ev, { userId: null })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
      expect(latestSnapshot).toEqual({ target: null, activeTasks: [] });

      // 3. Logout during an in-flight first verification clears immediately, and stale success returns canceled without restoring state.
      await stageAll();
      let resolveVerify!: (res: Response) => void;
      verifyFn = () => new Promise<Response>((resolve) => { resolveVerify = resolve; });
      const inFlightVerify = setAccount(ev, { userId: 'primary-u1' });
      await Promise.resolve();
      expect(await setAccount(ev, { userId: null })).toEqual({ ok: true });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
      expect(latestSnapshot).toEqual({ target: null, activeTasks: [] });

      resolveVerify(new Response(JSON.stringify({ id: 'primary-u1', username: 'alice' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
      expect(await inFlightVerify).toEqual({ ok: false, error: 'request_canceled' });
      expect(shell.globalDictationBridge.getPreferredEngine()).toEqual({ mode: 'local' });
      expect(latestTarget).toBeNull();
    } finally {
      await shell.dispose();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
