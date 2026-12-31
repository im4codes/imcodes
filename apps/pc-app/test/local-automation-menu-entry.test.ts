import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PC_APP_LOCALES, tPcApp } from '../src/i18n.js';
import { buildAppMenuTemplate, type MenuItemOptionsLike } from '../src/menu.js';
import {
  createPcAppMacosMenuBarTicker,
  type MacosTrayLike,
} from '../src/macos-menu-bar-ticker.js';
import {
  buildStatusPopoverDataUri,
  buildStatusPopoverPayload,
  createPcAppStatusPopover,
  STATUS_POPOVER_ACTION_ORIGIN,
  type StatusPopoverWindowLike,
} from '../src/status-popover.js';
import { PcAppStatusTickerStore } from '../src/status-ticker-core.js';
import {
  createPcAppWinStatusPill,
  WIN_STATUS_PILL_ACTION_ORIGIN,
  type WinStatusPillWindowLike,
} from '../src/win-status-pill.js';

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

function createFakePopoverWindow(): {
  win: StatusPopoverWindowLike;
  emitNavigate: (url: string) => void;
  hide: ReturnType<typeof vi.fn>;
} {
  const navListeners: Array<(ev: { preventDefault: () => void }, url: string) => void> = [];
  const hide = vi.fn();
  const win: StatusPopoverWindowLike = {
    loadURL: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    hide,
    destroy: vi.fn(),
    isDestroyed: () => false,
    webContents: {
      isLoading: () => false,
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'did-finish-load') listener();
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'will-navigate') {
          navListeners.push(listener as (ev: { preventDefault: () => void }, url: string) => void);
        }
      }),
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
    },
  };
  return {
    win,
    hide,
    emitNavigate: (url: string) => {
      const ev = { preventDefault: vi.fn() };
      for (const fn of navListeners) fn(ev, url);
    },
  };
}

describe('Local Automation menu, tray, and status popover entries', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-la-menu-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('exposes top-level Automation menu across darwin, win32, and linux in all 7 locales while keeping legacy entries', () => {
    for (const locale of PC_APP_LOCALES) {
      expect(tPcApp(locale, 'menu.automation.label').trim().length).toBeGreaterThan(0);
      expect(tPcApp(locale, 'menu.app.localAutomation').trim().length).toBeGreaterThan(0);
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        const onOpenLocalAutomation = vi.fn();
        const menu = buildAppMenuTemplate({
          platform,
          appName: 'IM.codes',
          locale,
          servers: [{ origin: 'https://app.im.codes', label: 'Prod', addedAt: 1 }],
          activeOrigin: 'https://app.im.codes',
          onSelectServer: () => {},
          onAddServer: () => {},
          onRemoveServer: () => {},
          onReload: () => {},
          onForceReload: () => {},
          onToggleDevTools: () => {},
          onClearSession: () => {},
          onBindFallback: () => {},
          onOpenDocs: () => {},
          onOpenLocalAutomation,
        });

        const topLevel = menu.find((item) => item.id === 'automation:menu');
        expect(topLevel?.label).toBe(tPcApp(locale, 'menu.automation.label'));
        const item = findMenuItem(menu, 'automation:local-automation');
        expect(item?.label).toBe(tPcApp(locale, 'menu.app.localAutomation'));
        expect(item?.enabled).toBe(true);
        item?.click?.();
        expect(onOpenLocalAutomation).toHaveBeenCalledTimes(1);

        if (platform === 'darwin') {
          expect(findMenuItem(menu, 'app:local-automation')?.enabled).toBe(true);
        } else {
          expect(findMenuItem(menu, 'server:local-automation')?.enabled).toBe(true);
        }
      }
    }
  });

  it('disables automation:local-automation when activeOrigin is null or settingsEnabled is false', () => {
    const baseOpts = {
      platform: 'darwin' as const,
      appName: 'IM.codes',
      locale: 'en',
      servers: [],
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

    const noOrigin = buildAppMenuTemplate({ ...baseOpts, activeOrigin: null });
    expect(findMenuItem(noOrigin, 'automation:local-automation')?.enabled).toBe(false);

    const explicitlyDisabled = buildAppMenuTemplate({
      ...baseOpts,
      activeOrigin: 'https://app.im.codes',
      settingsEnabled: false,
    });
    expect(findMenuItem(explicitlyDisabled, 'automation:local-automation')?.enabled).toBe(false);
  });

  it('includes tray:local-automation next to tray:show-main on macOS right-click menu only when wired', () => {
    const store = new PcAppStatusTickerStore(tempDir);
    let capturedTemplate: MenuItemOptionsLike[] = [];
    const trayListeners = new Map<string, () => void>();
    const fakeTray: MacosTrayLike = {
      setTitle: vi.fn(),
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      popUpContextMenu: vi.fn(),
      on: vi.fn((ev, listener) => {
        trayListeners.set(ev, listener as () => void);
      }),
      isDestroyed: () => false,
      destroy: vi.fn(),
    };
    const fakePop = createFakePopoverWindow();
    const onOpenLocalAutomation = vi.fn();

    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'zh-CN',
      createTray: () => fakeTray,
      buildContextMenu: (tpl) => {
        capturedTemplate = tpl;
        return tpl;
      },
      createPopoverWindow: () => fakePop.win,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      onFocusMainWindow: vi.fn(),
      onOpenLocalAutomation,
    });
    ticker.start();
    trayListeners.get('right-click')?.();

    const showIdx = capturedTemplate.findIndex((it) => it.id === 'tray:show-main');
    const laIdx = capturedTemplate.findIndex((it) => it.id === 'tray:local-automation');
    expect(showIdx).toBeGreaterThanOrEqual(0);
    expect(laIdx).toBe(showIdx + 1);
    expect(capturedTemplate[laIdx]?.label).toBe(tPcApp('zh-CN', 'menu.app.localAutomation'));
    capturedTemplate[laIdx]?.click?.();
    expect(onOpenLocalAutomation).toHaveBeenCalledTimes(1);
    ticker.dispose();

    const tickerWithoutLa = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      createTray: () => fakeTray,
      buildContextMenu: (tpl) => {
        capturedTemplate = tpl;
        return tpl;
      },
      createPopoverWindow: () => createFakePopoverWindow().win,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      onFocusMainWindow: vi.fn(),
    });
    tickerWithoutLa.start();
    trayListeners.get('right-click')?.();
    expect(capturedTemplate.some((it) => it.id === 'tray:local-automation')).toBe(false);
    tickerWithoutLa.dispose();
  });

  it('renders status popover Local Automation button safely and handles /action/local-automation only for trusted origin', () => {
    const html = decodeURIComponent(buildStatusPopoverDataUri(null));
    expect(html).toContain('id="local-automation-btn"');
    expect(html).toContain('/action/local-automation');
    expect(html).not.toContain('innerHTML');

    const withLa = buildStatusPopoverPayload({
      snapshot: { target: null, activeTasks: [] },
      locale: 'en',
      surface: 'darwin',
      enabled: true,
      hasLocalAutomation: true,
    });
    expect(withLa.payload.localAutomationLabel).toBe(tPcApp('en', 'menu.app.localAutomation'));

    const withoutLa = buildStatusPopoverPayload({
      snapshot: { target: null, activeTasks: [] },
      locale: 'en',
      surface: 'darwin',
      enabled: true,
    });
    expect(withoutLa.payload.localAutomationLabel).toBe('');

    const onOpenLocalAutomation = vi.fn();
    const popWin = createFakePopoverWindow();
    const popover = createPcAppStatusPopover({
      surface: 'darwin',
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      createWindow: () => popWin.win,
      onFocusMainWindow: vi.fn(),
      onOpenLocalAutomation,
      onSetEnabled: vi.fn(),
    });
    popover.open({ x: 1000, y: 0, width: 100, height: 22 });
    expect(popover.isVisible()).toBe(true);

    // Reject untrusted origin and unknown action paths.
    popWin.emitNavigate('https://evil.example/action/local-automation');
    popWin.emitNavigate(`${STATUS_POPOVER_ACTION_ORIGIN}/action/unknown`);
    expect(onOpenLocalAutomation).not.toHaveBeenCalled();
    expect(popover.isVisible()).toBe(true);

    // Accept trusted action URL, hide popover, and trigger callback.
    popWin.emitNavigate(`${STATUS_POPOVER_ACTION_ORIGIN}/action/local-automation`);
    expect(onOpenLocalAutomation).toHaveBeenCalledTimes(1);
    expect(popWin.hide).toHaveBeenCalledTimes(1);
    expect(popover.isVisible()).toBe(false);
    popover.dispose();

    // Without callback wired, action URL is a no-op.
    const popNoLa = createFakePopoverWindow();
    const popoverNoLa = createPcAppStatusPopover({
      surface: 'win32',
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      createWindow: () => popNoLa.win,
      onFocusMainWindow: vi.fn(),
      onSetEnabled: vi.fn(),
    });
    popoverNoLa.open({ x: 1000, y: 0, width: 100, height: 34 });
    popNoLa.emitNavigate(`${STATUS_POPOVER_ACTION_ORIGIN}/action/local-automation`);
    expect(popoverNoLa.isVisible()).toBe(true);
    popoverNoLa.dispose();
  });

  it('forwards onOpenLocalAutomation from Windows status pill into its popover', () => {
    const store = new PcAppStatusTickerStore(tempDir);
    const pillNavListeners: Array<(ev: { preventDefault: () => void }, url: string) => void> = [];
    const pillWin: WinStatusPillWindowLike = {
      loadURL: vi.fn(),
      showInactive: vi.fn(),
      hide: vi.fn(),
      destroy: vi.fn(),
      isDestroyed: () => false,
      webContents: {
        isLoading: () => false,
        once: vi.fn(),
        on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'will-navigate') {
            pillNavListeners.push(listener as (ev: { preventDefault: () => void }, url: string) => void);
          }
        }),
        setWindowOpenHandler: vi.fn(),
        executeJavaScript: vi.fn(async () => undefined),
      },
    };
    const popWin = createFakePopoverWindow();
    const onOpenLocalAutomation = vi.fn();

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      createWindow: () => pillWin,
      createPopoverWindow: () => popWin.win,
      onFocusMainWindow: vi.fn(),
      onOpenLocalAutomation,
    });
    pill.start();
    const ev = { preventDefault: vi.fn() };
    for (const fn of pillNavListeners) fn(ev, `${WIN_STATUS_PILL_ACTION_ORIGIN}/popover`);
    popWin.emitNavigate(`${STATUS_POPOVER_ACTION_ORIGIN}/action/local-automation`);

    expect(onOpenLocalAutomation).toHaveBeenCalledTimes(1);
    expect(popWin.hide).toHaveBeenCalledTimes(1);
    pill.dispose();
  });
});
