import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PC_APP_CLIPBOARD_CHANNELS,
  PC_APP_CLIPBOARD_MAX_TEXT_BYTES,
  createPcAppClipboardController,
} from '../src/clipboard-ipc.js';
import { createPcAppShell } from '../src/shell.js';
import type { PcAppIpcFrameLike, PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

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

describe('PC App trusted clipboard IPC', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('writes valid non-empty strings from trusted senders and rejects empty, invalid, oversized, or untrusted payloads', async () => {
    const { ipcMain, handlers } = createMockIpcMain();
    let trusted = true;
    const written: string[] = [];
    const controller = createPcAppClipboardController({
      isTrustedSender: () => trusted,
      writeText: (text) => written.push(text),
    });

    controller.registerIpc(ipcMain);
    const handler = handlers.get(PC_APP_CLIPBOARD_CHANNELS.writeText);
    expect(handler).toBeTypeOf('function');

    const trustedEvent: PcAppIpcInvokeEventLike = { sender: { id: 1 } };
    expect(await handler!(trustedEvent, 'copied from linux')).toBe(true);
    expect(written).toEqual(['copied from linux']);

    // Empty and non-string payloads are safely rejected without touching OS clipboard.
    for (const bad of ['', null, undefined, 123, { text: 'x' }, ['x']]) {
      expect(await handler!(trustedEvent, bad)).toBe(false);
    }

    // Payloads over the byte limit (including multibyte UTF-8 exceeding bytes while chars < max) are rejected.
    const exactLimitAscii = 'a'.repeat(PC_APP_CLIPBOARD_MAX_TEXT_BYTES);
    expect(await handler!(trustedEvent, exactLimitAscii)).toBe(true);
    expect(await handler!(trustedEvent, `${exactLimitAscii}b`)).toBe(false);
    const multibyteOverLimit = '中'.repeat(Math.floor(PC_APP_CLIPBOARD_MAX_TEXT_BYTES / 3) + 1);
    expect(await handler!(trustedEvent, multibyteOverLimit)).toBe(false);

    // Untrusted sender is rejected even for valid text.
    trusted = false;
    expect(await handler!(trustedEvent, 'should not write')).toBe(false);
    expect(written).toEqual(['copied from linux', exactLimitAscii]);

    controller.unregisterIpc(ipcMain);
    expect(handlers.has(PC_APP_CLIPBOARD_CHANNELS.writeText)).toBe(false);
  });

  it('enforces top-level mainFrame identity inside createPcAppShell (rejects same-origin iframe, missing/detached frame, and cross-origin senders)', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'pc-app-clipboard-shell-'));
    tempDirs.push(userDataDir);
    const { ipcMain, handlers } = createMockIpcMain();
    const written: string[] = [];
    let mainUrl = '';
    let frameDestroyed = false;

    const topFrame: PcAppIpcFrameLike = {
      get url() {
        return mainUrl;
      },
      detached: false,
      parent: null,
      isDestroyed: () => frameDestroyed,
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
      writeClipboardText: (text) => written.push(text),
      createMainWindow: () => ({
        isDestroyed: () => false,
        on: vi.fn(),
        focus: vi.fn(),
        loadURL: async (url: string) => {
          mainUrl = url;
        },
        webContents: fakeWebContents as never,
      }),
      createPromptWindow: vi.fn() as never,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      detectLocalBoundOrigin: () => null,
      bindDeps: {
        execFileAsync: vi.fn(async () => ({ stdout: '', stderr: '' })),
      } as never,
    });

    try {
      const handler = handlers.get(PC_APP_CLIPBOARD_CHANNELS.writeText)!;
      expect(handler).toBeTypeOf('function');

      await shell.ensureWindow();

      // Before selecting any trusted server (welcome/null active origin), reject even with topFrame.
      expect(
        await handler({ sender: fakeWebContents, senderFrame: topFrame }, 'too early'),
      ).toBe(false);

      await shell.addAndSelectServer('https://app.example.com', 'Primary');

      // Active trusted origin from the live top-level mainFrame succeeds.
      expect(
        await handler({ sender: fakeWebContents, senderFrame: topFrame }, 'trusted copy'),
      ).toBe(true);

      // Missing or null senderFrame is rejected (never falls back to webContents URL).
      expect(await handler({ sender: fakeWebContents }, 'missing frame')).toBe(false);
      expect(await handler({ sender: fakeWebContents, senderFrame: null }, 'null frame')).toBe(false);

      // Same-origin subframe (child iframe pointing at https://app.example.com) MUST be rejected.
      const sameOriginChildFrame: PcAppIpcFrameLike = {
        url: 'https://app.example.com/embedded-widget',
        detached: false,
        parent: topFrame,
        top: topFrame,
        isDestroyed: () => false,
      };
      expect(
        await handler({ sender: fakeWebContents, senderFrame: sameOriginChildFrame }, 'same-origin iframe'),
      ).toBe(false);

      // Even a frame spoofing parent:null without matching webContents.mainFrame is rejected.
      const detachedStaleFrame: PcAppIpcFrameLike = {
        url: 'https://app.example.com/old-page',
        detached: false,
        parent: null,
        isDestroyed: () => false,
      };
      detachedStaleFrame.top = detachedStaleFrame;
      expect(
        await handler({ sender: fakeWebContents, senderFrame: detachedStaleFrame }, 'stale main frame'),
      ).toBe(false);

      // Detached / destroyed topFrame is rejected.
      topFrame.detached = true;
      expect(await handler({ sender: fakeWebContents, senderFrame: topFrame }, 'detached frame')).toBe(false);
      topFrame.detached = false;
      frameDestroyed = true;
      expect(await handler({ sender: fakeWebContents, senderFrame: topFrame }, 'destroyed frame')).toBe(false);
      frameDestroyed = false;

      // Cross-origin senderFrame URL or foreign webContents is rejected.
      expect(
        await handler(
          { sender: fakeWebContents, senderFrame: { url: 'https://evil.example.com/embed', parent: topFrame, top: topFrame } },
          'iframe steal',
        ),
      ).toBe(false);
      expect(
        await handler({ sender: { id: 99 }, senderFrame: topFrame }, 'rogue window'),
      ).toBe(false);

      // Oversized payload over trusted topFrame is still rejected.
      expect(
        await handler(
          { sender: fakeWebContents, senderFrame: topFrame },
          'x'.repeat(PC_APP_CLIPBOARD_MAX_TEXT_BYTES + 1),
        ),
      ).toBe(false);

      // If main webContents drifted off active origin, reject.
      mainUrl = 'https://evil.example.com/phish';
      expect(
        await handler({ sender: fakeWebContents, senderFrame: topFrame }, 'drifted url'),
      ).toBe(false);

      expect(written).toEqual(['trusted copy']);
    } finally {
      await shell.dispose();
    }
    expect(handlers.has(PC_APP_CLIPBOARD_CHANNELS.writeText)).toBe(false);
  });

  it('exposes write-only clipboard bridge in preload.cts without adding any readText capability', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const preloadSrc = readFileSync(resolve(testDir, '../src/preload.cts'), 'utf8');
    expect(preloadSrc).toContain(PC_APP_CLIPBOARD_CHANNELS.writeText);
    expect(preloadSrc).toContain('clipboard: clipboardBridge');
    expect(preloadSrc).not.toContain('readText');
  });
});
