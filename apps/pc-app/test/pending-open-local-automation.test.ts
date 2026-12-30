import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOpenLocalAutomationScript,
  createPendingOpenLocalAutomationController,
  type PendingOpenWindowLike,
} from '../src/pending-open-local-automation.js';
import {
  LOCAL_AUTOMATION_OPEN_EVENT,
  LOCAL_AUTOMATION_OPEN_PENDING_KEY,
} from '../src/shared-local-automation.js';
import { createPcAppShell, type ShellWindowLike } from '../src/shell.js';

function createFakeWin(): PendingOpenWindowLike & {
  destroyed: boolean;
  executeJavaScript: ReturnType<typeof vi.fn>;
} {
  const executeJavaScript = vi.fn(async () => undefined);
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    webContents: { executeJavaScript },
  };
}

function createFakeShellWindow(originHolder: { url: string }) {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  const executeJavaScript = vi.fn(async () => undefined);
  const loadURL = vi.fn(async (url: string) => {
    originHolder.url = url;
  });
  const win: ShellWindowLike = {
    loadURL,
    show: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    isMinimized: () => false,
    isDestroyed: () => false,
    destroy: vi.fn(),
    on: (ev, listener) => {
      winEmitter.on(ev, listener as (...args: unknown[]) => void);
    },
    webContents: {
      getURL: () => originHolder.url,
      executeJavaScript,
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      toggleDevTools: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: (ev, listener) => {
        wcEmitter.on(ev, listener as (...args: unknown[]) => void);
      },
      session: {
        on: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        clearStorageData: vi.fn(async () => undefined),
        clearCache: vi.fn(async () => undefined),
      },
    },
  };
  return { win, winEmitter, wcEmitter, executeJavaScript, loadURL };
}

describe('Pending open Local Automation readiness coordination', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-pending-la-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('queues cold-start requests until did-finish-load on the exact (window, origin) pair and sets the pending flag before dispatching', () => {
    const winA = createFakeWin();
    let mainWin: PendingOpenWindowLike | null = winA;
    let origin: string | null = 'https://a.im.codes';
    const ctrl = createPendingOpenLocalAutomationController(() => mainWin, () => origin);

    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');
    expect(ctrl.hasPending()).toBe(true);
    expect(winA.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Repeated clicks while still loading deduplicate to a single pending open.
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');

    // Same-origin did-navigate clears loadedFor but preserves the pending request.
    ctrl.onDidNavigate(winA, 'https://a.im.codes');
    expect(ctrl.hasPending()).toBe(true);

    // Flushing on did-finish-load dispatches once with pending flag set before event.
    expect(ctrl.onDidFinishLoad(winA, 'https://a.im.codes')).toBe(true);
    expect(ctrl.hasPending()).toBe(false);
    expect(winA.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    const script = winA.webContents.executeJavaScript.mock.calls[0]?.[0] as string;
    expect(script).toBe(buildOpenLocalAutomationScript('https://a.im.codes'));
    expect(script.indexOf(JSON.stringify(LOCAL_AUTOMATION_OPEN_PENDING_KEY))).toBeLessThan(
      script.indexOf(`CustomEvent(${JSON.stringify(LOCAL_AUTOMATION_OPEN_EVENT)})`),
    );

    // Once loaded for (winA, origin), subsequent clicks dispatch immediately.
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('dispatched');
    expect(winA.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  });

  it('clears pending requests on cross-origin navigation, server switch, renderer crash, and window close', () => {
    const winA = createFakeWin();
    const winB = createFakeWin();
    let mainWin: PendingOpenWindowLike | null = winA;
    let origin: string | null = 'https://a.im.codes';
    const ctrl = createPendingOpenLocalAutomationController(() => mainWin, () => origin);

    // Cross-origin navigation clears pending request.
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');
    origin = 'https://b.im.codes';
    ctrl.onDidNavigate(winA, 'https://b.im.codes');
    expect(ctrl.hasPending()).toBe(false);
    expect(ctrl.onDidFinishLoad(winA, 'https://b.im.codes')).toBe(false);
    expect(winA.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Server switch clears pending request.
    origin = 'https://a.im.codes';
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');
    ctrl.clear('server_selected');
    expect(ctrl.hasPending()).toBe(false);

    // Renderer crash clears pending request.
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');
    ctrl.clear('renderer_gone');
    expect(ctrl.hasPending()).toBe(false);

    // Closing the pending window clears pending without leaving stale state for a recreated window.
    expect(ctrl.request(winA, 'https://a.im.codes')).toBe('queued');
    ctrl.clear('closed', winA);
    mainWin = winB;
    expect(ctrl.onDidFinishLoad(winB, 'https://a.im.codes')).toBe(false);
    expect(winB.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('opens Local Automation after closing and reopening the main window via a single tray click once did-finish-load fires', async () => {
    const windows: ReturnType<typeof createFakeShellWindow>[] = [];
    const shell = createPcAppShell({
      userDataDir: tempDir,
      platform: 'darwin',
      appName: 'IM.codes',
      createMainWindow: () => {
        const holder = { url: '' };
        const fake = createFakeShellWindow(holder);
        windows.push(fake);
        return fake.win;
      },
      setApplicationMenu: () => {},
      openExternal: async () => {},
      showMessageBox: async () => ({ response: 0 }),
    });
    shell.store.addServer('https://app.im.codes', 'Prod');

    // Initial window opens, loads, then user closes it (macOS keeps app alive in tray).
    const win1 = await shell.focusWindow();
    expect(win1).toBe(windows[0]!.win);
    windows[0]!.wcEmitter.emit('did-finish-load');
    windows[0]!.winEmitter.emit('closed');

    // Single tray click recreates main window and invokes openLocalAutomation before did-finish-load.
    const win2 = await shell.focusWindow();
    expect(win2).toBe(windows[1]!.win);
    shell.openLocalAutomation();
    expect(windows[1]!.executeJavaScript).not.toHaveBeenCalled();

    // Once the recreated window finishes loading, the pending open flushes exactly once.
    windows[1]!.wcEmitter.emit('did-finish-load');
    expect(windows[1]!.executeJavaScript).toHaveBeenCalledTimes(1);
    const script = windows[1]!.executeJavaScript.mock.calls[0]?.[0] as string;
    expect(script).toContain(JSON.stringify(LOCAL_AUTOMATION_OPEN_PENDING_KEY));
    expect(script).toContain(JSON.stringify(LOCAL_AUTOMATION_OPEN_EVENT));

    await shell.dispose();
  });

  it('discards pending open if the user switches servers before did-finish-load fires', async () => {
    const windows: ReturnType<typeof createFakeShellWindow>[] = [];
    const shell = createPcAppShell({
      userDataDir: tempDir,
      platform: 'darwin',
      appName: 'IM.codes',
      createMainWindow: () => {
        const holder = { url: '' };
        const fake = createFakeShellWindow(holder);
        windows.push(fake);
        return fake.win;
      },
      setApplicationMenu: () => {},
      openExternal: async () => {},
      showMessageBox: async () => ({ response: 0 }),
    });
    shell.store.addServer('https://a.im.codes', 'A');
    shell.store.addServer('https://b.im.codes', 'B');

    await shell.focusWindow();
    await shell.selectServer('https://a.im.codes');
    shell.openLocalAutomation();
    expect(windows[0]!.executeJavaScript).not.toHaveBeenCalled();

    // Switching to server B before server A finishes loading must cancel server A's pending open.
    await shell.selectServer('https://b.im.codes');
    windows[0]!.wcEmitter.emit('did-finish-load');
    expect(windows[0]!.executeJavaScript).not.toHaveBeenCalled();

    await shell.dispose();
  });

  it('prevents a deferred dispatched script from firing after switching from origin A to origin B, while firing normally on origin A', () => {
    const win = createFakeWin();
    let mainWin: PendingOpenWindowLike | null = win;
    let origin: string | null = 'https://a.im.codes';
    const deferredScripts: string[] = [];
    win.webContents.executeJavaScript.mockImplementation(async (code: string) => {
      deferredScripts.push(code);
    });
    const ctrl = createPendingOpenLocalAutomationController(() => mainWin, () => origin);

    expect(ctrl.onDidFinishLoad(win, 'https://a.im.codes')).toBe(false);
    expect(ctrl.request(win, 'https://a.im.codes')).toBe('dispatched');
    expect(deferredScripts).toHaveLength(1);

    // Switch to server B and finish loading B before the host releases the deferred script.
    ctrl.clear('server_selected');
    origin = 'https://b.im.codes';
    ctrl.onDidFinishLoad(win, 'https://b.im.codes');

    const dispatchedOnB: string[] = [];
    const winBEnv: Record<string, unknown> = {
      location: { origin: 'https://b.im.codes' },
      dispatchEvent: (ev: { type: string }) => {
        dispatchedOnB.push(ev.type);
      },
    };
    class FakeCustomEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    vm.runInNewContext(deferredScripts[0]!, { window: winBEnv, CustomEvent: FakeCustomEvent });
    expect(winBEnv[LOCAL_AUTOMATION_OPEN_PENDING_KEY]).toBeUndefined();
    expect(dispatchedOnB).toEqual([]);

    // Same script released while still on origin A sets pending flag and dispatches once.
    const dispatchedOnA: string[] = [];
    const winAEnv: Record<string, unknown> = {
      location: { origin: 'https://a.im.codes' },
      dispatchEvent: (ev: { type: string }) => {
        dispatchedOnA.push(ev.type);
      },
    };
    vm.runInNewContext(deferredScripts[0]!, { window: winAEnv, CustomEvent: FakeCustomEvent });
    expect(winAEnv[LOCAL_AUTOMATION_OPEN_PENDING_KEY]).toBe(true);
    expect(dispatchedOnA).toEqual([LOCAL_AUTOMATION_OPEN_EVENT]);
  });

  it('invalidates loadedFor on main-frame navigation start while ignoring subframe/same-document navigations, and targets mainFrame when available', () => {
    const mainFrameExec = vi.fn(async () => undefined);
    const winExec = vi.fn(async () => undefined);
    const win: PendingOpenWindowLike = {
      isDestroyed: () => false,
      webContents: {
        mainFrame: { executeJavaScript: mainFrameExec },
        executeJavaScript: winExec,
      },
    };
    let origin: string | null = 'https://a.im.codes';
    const ctrl = createPendingOpenLocalAutomationController(() => win, () => origin);

    ctrl.onDidFinishLoad(win, 'https://a.im.codes');
    // Subframe and same-document navigations keep loadedFor intact.
    ctrl.onDidStartNavigation(win, 'https://other.example/frame', false, false);
    ctrl.onDidStartNavigation(win, 'https://a.im.codes/#section', true, true);
    expect(ctrl.request(win, 'https://a.im.codes')).toBe('dispatched');
    expect(mainFrameExec).toHaveBeenCalledTimes(1);
    expect(winExec).not.toHaveBeenCalled();

    // Main-frame navigation start invalidates loadedFor immediately so next request queues.
    ctrl.onDidStartNavigation(win, 'https://a.im.codes/next', false, true);
    expect(ctrl.request(win, 'https://a.im.codes')).toBe('queued');
    expect(ctrl.hasPending()).toBe(true);

    // Cross-origin main-frame navigation start cancels the pending request.
    ctrl.onDidStartNavigation(win, 'https://b.im.codes/', false, true);
    expect(ctrl.hasPending()).toBe(false);
    origin = 'https://b.im.codes';
    expect(ctrl.onDidFinishLoad(win, 'https://b.im.codes')).toBe(false);
    expect(mainFrameExec).toHaveBeenCalledTimes(1);
  });
});
