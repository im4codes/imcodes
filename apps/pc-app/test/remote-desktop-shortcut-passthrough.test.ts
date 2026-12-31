import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAIN_WINDOW_WEB_PREFERENCES } from '../src/security.js';
import { PC_APP_SHORTCUTS_CHANNELS, createPcAppShell, type ShellWindowLike } from '../src/shell.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

function createFakeWindow(opts: {
  initialUrl?: string;
  webPreferences: typeof MAIN_WINDOW_WEB_PREFERENCES & { backgroundThrottling?: boolean };
}) {
  const emitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let url = opts.initialUrl ?? '';
  const destroyed = false;
  let openHandler: ((details: { url: string }) => unknown) | null = null;
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {}),
  });
  const mainFrame = {
    routingId: 1,
    get url() {
      return url;
    },
  };
  const webContents = Object.assign(wcEmitter, {
    getURL: () => url,
    isDestroyed: () => destroyed,
    mainFrame,
    setWindowOpenHandler: vi.fn((fn: (details: { url: string }) => unknown) => {
      openHandler = fn;
    }),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    toggleDevTools: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    executeJavaScript: vi.fn(async () => undefined),
    session,
  });
  const win: ShellWindowLike & {
    emitter: EventEmitter;
    webContents: typeof webContents;
    setUrl: (u: string) => void;
    getOpenHandler: () => ((details: { url: string }) => unknown) | null;
  } = {
    emitter,
    isDestroyed: () => destroyed,
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    loadURL: async (nextUrl: string) => {
      url = nextUrl;
    },
    setUrl: (u: string) => {
      url = u;
    },
    getOpenHandler: () => openHandler,
    webContents,
  };
  return win;
}

function createFakeIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => unknown>();
  const ipcMain: PcAppIpcMainLike = {
    handle: vi.fn((channel, handler) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, handlers };
}

function emitBeforeInput(
  wc: EventEmitter,
  input: {
    type?: 'keyDown' | 'keyUp';
    key: string;
    code?: string;
    meta?: boolean;
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
    isAutoRepeat?: boolean;
  },
) {
  const event = { preventDefault: vi.fn() };
  wc.emit('before-input-event', event, {
    type: input.type ?? 'keyDown',
    key: input.key,
    code: input.code ?? '',
    meta: Boolean(input.meta),
    control: Boolean(input.control),
    alt: Boolean(input.alt),
    shift: Boolean(input.shift),
    isAutoRepeat: Boolean(input.isAutoRepeat),
  });
  return event;
}

describe('PC App Remote Desktop shortcut passthrough', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pc-app-rd-keys-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['darwin', 'win32', 'linux'] as const)(
    'bypasses menu and foreground voice shortcuts in main window on %s while capture is active and restores them on release/navigate/close',
    async (platform) => {
      const { ipcMain, handlers } = createFakeIpcMain();
      const onGlobalVoiceKeyInput = vi.fn(() => true);
      const onOpenSettings = vi.fn();
      let mainWin!: ReturnType<typeof createFakeWindow>;

      const shell = createPcAppShell({
        platform,
        appName: 'IM.codes',
        userDataDir: tempDir,
        ipcMain,
        onGlobalVoiceKeyInput,
        onOpenSettings,
        createMainWindow: (opts) => {
          mainWin = createFakeWindow({ webPreferences: opts.webPreferences });
          return mainWin;
        },
        createPromptWindow: () => {
          throw new Error('unexpected prompt');
        },
        setApplicationMenu: () => {},
        openExternal: vi.fn(),
        showSaveDialogSync: vi.fn(() => undefined),
        showMessageBox: vi.fn(async () => ({ response: 1 })),
        detectLocalBoundOrigin: () => ({ origin: 'https://im.example.com', label: 'Main' }),
      });

      await shell.ensureWindow();
      await shell.addAndSelectServer('https://im.example.com', 'Main');
      const setCapture = handlers.get(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture)!;
      const senderEvent: PcAppIpcInvokeEventLike = {
        sender: mainWin.webContents,
        senderFrame: mainWin.webContents.mainFrame as unknown as PcAppIpcInvokeEventLike['senderFrame'],
      };

      const isMac = platform === 'darwin';
      const mod = isMac ? { meta: true } : { control: true };

      // Capture ON: setIgnoreMenuShortcuts(true) and before-input-event lets EVERY shortcut pass through.
      expect(await setCapture(senderEvent, true)).toBe(true);
      expect(mainWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);

      const chords = [
        { key: 'r', code: 'KeyR', ...mod },
        { key: 'r', code: 'KeyR', ...mod, shift: true },
        { key: ',', code: 'Comma', ...mod },
        { key: 's', code: 'KeyS', ...mod, shift: true },
        { key: 'n', code: 'KeyN', ...mod, shift: true },
        { key: 'i', code: 'KeyI', ...mod, alt: true },
        { key: 'v', code: 'KeyV', ...mod },
      ];
      for (const chord of chords) {
        const ev = emitBeforeInput(mainWin.webContents, chord);
        expect(ev.preventDefault).not.toHaveBeenCalled();
      }
      expect(mainWin.webContents.reload).not.toHaveBeenCalled();
      expect(mainWin.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
      expect(mainWin.webContents.toggleDevTools).not.toHaveBeenCalled();
      expect(onOpenSettings).not.toHaveBeenCalled();
      expect(onGlobalVoiceKeyInput).not.toHaveBeenCalled();

      // Capture OFF: shortcuts resume immediately.
      expect(await setCapture(senderEvent, false)).toBe(true);
      expect(mainWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
      onGlobalVoiceKeyInput.mockReturnValueOnce(false);
      const reloadEv = emitBeforeInput(mainWin.webContents, { key: 'r', code: 'KeyR', ...mod });
      expect(reloadEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(mainWin.webContents.reload).toHaveBeenCalledTimes(1);
      expect(onGlobalVoiceKeyInput).toHaveBeenCalledTimes(1);

      // Re-enable then navigate away -> capture auto-released.
      expect(await setCapture(senderEvent, true)).toBe(true);
      expect(mainWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
      mainWin.webContents.emit('did-navigate', {}, 'https://im.example.com/other');
      expect(mainWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);

      // Re-enable then close window -> capture cleared.
      expect(await setCapture(senderEvent, true)).toBe(true);
      mainWin.emitter.emit('closed');
    },
  );

  it('bypasses attachGlobalVoiceBeforeInputListener on standalone/child Remote Desktop windows while capture is active', async () => {
    const { ipcMain, handlers } = createFakeIpcMain();
    const onGlobalVoiceKeyInput = vi.fn(() => true);
    let mainWin!: ReturnType<typeof createFakeWindow>;
    let didCreateWindow: ((wc: unknown) => void) | null = null;

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir: tempDir,
      ipcMain,
      onGlobalVoiceKeyInput,
      createMainWindow: (opts) => {
        mainWin = createFakeWindow({ webPreferences: opts.webPreferences });
        const origOn = mainWin.webContents.on.bind(mainWin.webContents);
        mainWin.webContents.on = ((event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'did-create-window') {
            didCreateWindow = (wc) => listener({ webContents: wc });
          }
          return origOn(event, listener);
        }) as typeof mainWin.webContents.on;
        return mainWin;
      },
      createPromptWindow: () => {
        throw new Error('unexpected prompt');
      },
      setApplicationMenu: () => {},
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 1 })),
      detectLocalBoundOrigin: () => ({ origin: 'https://im.example.com', label: 'Main' }),
    });

    await shell.ensureWindow();
    await shell.addAndSelectServer('https://im.example.com', 'Main');
    expect(didCreateWindow).toBeTruthy();

    const childWin = createFakeWindow({
      initialUrl: 'https://im.example.com/remote-desktop',
      webPreferences: MAIN_WINDOW_WEB_PREFERENCES,
    });
    didCreateWindow!(childWin.webContents);

    const setCapture = handlers.get(PC_APP_SHORTCUTS_CHANNELS.setRemoteDesktopCapture)!;
    const childEvent: PcAppIpcInvokeEventLike = {
      sender: childWin.webContents,
      senderFrame: childWin.webContents.mainFrame as unknown as PcAppIpcInvokeEventLike['senderFrame'],
    };

    expect(await setCapture(childEvent, true)).toBe(true);
    expect(childWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    const blockedEv = emitBeforeInput(childWin.webContents, { key: 'r', code: 'KeyR', meta: true });
    expect(blockedEv.preventDefault).not.toHaveBeenCalled();
    expect(onGlobalVoiceKeyInput).not.toHaveBeenCalled();

    // Release capture -> child voice key handling resumes.
    expect(await setCapture(childEvent, false)).toBe(true);
    expect(childWin.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    const resumedEv = emitBeforeInput(childWin.webContents, { key: 'r', code: 'KeyR', meta: true });
    expect(resumedEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(onGlobalVoiceKeyInput).toHaveBeenCalledTimes(1);
  });
});
