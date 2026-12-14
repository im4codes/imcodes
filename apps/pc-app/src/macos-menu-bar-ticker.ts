import { normalizePcAppLocale, tPcApp } from './i18n.js';
import type { MenuItemOptionsLike } from './menu.js';
import {
  formatPcAppStatusSnapshot,
  PC_APP_STATUS_TICKER_DEFAULT_COLS,
  PC_APP_STATUS_TICKER_INTERVAL_MS,
  sanitizeTickerText,
  TickerScroller,
  type PcAppDesktopStatusSnapshot,
  type PcAppFormattedStatus,
  type PcAppStatusTickerStore,
} from './status-ticker-core.js';

export interface MacosTrayLike {
  setTitle(title: string, options?: { fontType?: 'monospaced' | 'monospacedDigit' | 'default' }): void;
  setToolTip(toolTip: string): void;
  setContextMenu(menu: unknown): void;
  isDestroyed?(): boolean;
  destroy(): void;
}

export interface PcAppMacosMenuBarTickerDeps {
  platform: NodeJS.Platform;
  store: PcAppStatusTickerStore;
  iconPath?: string | null;
  getLocale: () => string;
  createTray: (iconPath: string | null) => MacosTrayLike | null;
  buildContextMenu: (template: MenuItemOptionsLike[]) => unknown;
  onFocusMainWindow: () => void;
  onEnabledChanged?: (enabled: boolean) => void;
  maxCols?: number;
  intervalMs?: number;
}

export interface PcAppMacosMenuBarTickerController {
  start(): void;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  setSnapshot(snapshot: PcAppDesktopStatusSnapshot): void;
  setLocale(locale: string): void;
  dispose(): void;
}

const MAX_TRAY_MENU_TASKS = 15;
const MAX_TRAY_SUBMENU_PAGE_SIZE = 15;

function menuSignature(items: MenuItemOptionsLike[]): string {
  return JSON.stringify(
    items.map((it) => [
      it.id ?? '',
      it.label ?? '',
      it.type ?? '',
      it.checked ?? false,
      it.enabled ?? true,
      it.submenu ? menuSignature(it.submenu) : '',
    ]),
  );
}

/**
 * macOS (`darwin`) menu bar status ticker driven by an Electron `Tray` item
 * (`tray.setTitle(..., { fontType: 'monospacedDigit' })`) with notch-safe fixed
 * column scrolling and full cross-machine task / recent message dropdown.
 */
export function createPcAppMacosMenuBarTicker(
  deps: PcAppMacosMenuBarTickerDeps,
): PcAppMacosMenuBarTickerController {
  const intervalMs = Math.max(80, Math.floor(deps.intervalMs ?? PC_APP_STATUS_TICKER_INTERVAL_MS));
  const scroller = new TickerScroller({ maxCols: deps.maxCols ?? PC_APP_STATUS_TICKER_DEFAULT_COLS });

  const initialPersisted = deps.store.load();
  let enabled = initialPersisted?.enabled ?? true;
  let disposed = false;
  let tray: MacosTrayLike | null = null;
  let scrollTimer: ReturnType<typeof setInterval> | null = null;
  let currentLocale = normalizePcAppLocale(deps.getLocale());
  let currentSnapshot: PcAppDesktopStatusSnapshot = { target: null, activeTasks: [] };
  let lastMenuSignature = '';
  let lastTitle = '';
  let lastTooltip = '';
  let lastModeKey = '';

  const stopTimer = (): void => {
    if (scrollTimer !== null) {
      clearInterval(scrollTimer);
      scrollTimer = null;
    }
  };

  const applyTitle = (title: string): void => {
    if (!tray || tray.isDestroyed?.() || disposed) return;
    if (title === lastTitle) return;
    lastTitle = title;
    try {
      tray.setTitle(title, { fontType: 'monospacedDigit' });
    } catch {
      // Ignore disposed tray edge cases.
    }
  };

  const ensureTimer = (): void => {
    if (disposed || !enabled || !tray || tray.isDestroyed?.() || !scroller.isOverflowing()) {
      stopTimer();
      return;
    }
    if (scrollTimer !== null) return;
    scrollTimer = setInterval(() => {
      if (disposed || !enabled || !tray || tray.isDestroyed?.()) {
        stopTimer();
        return;
      }
      const step = scroller.tick();
      if (step.changed) {
        applyTitle(step.frame);
      }
    }, intervalMs);
    if (typeof scrollTimer.unref === 'function') {
      scrollTimer.unref();
    }
  };

  const destroyTray = (): void => {
    stopTimer();
    lastMenuSignature = '';
    lastTitle = '';
    lastTooltip = '';
    lastModeKey = '';
    const activeTray = tray;
    tray = null;
    if (!activeTray || activeTray.isDestroyed?.()) return;
    try {
      activeTray.destroy();
    } catch {
      // Ignore already destroyed tray.
    }
  };

  const buildMenuTemplate = (formatted: PcAppFormattedStatus): MenuItemOptionsLike[] => {
    const items: MenuItemOptionsLike[] = [];

    if (formatted.taskItems.length > 0) {
      items.push({
        id: 'tray:header-tasks',
        label: tPcApp(currentLocale, 'statusTicker.tray.headerTasks', { count: formatted.taskItems.length }),
        enabled: false,
      });
      const visible = formatted.taskItems.slice(0, MAX_TRAY_MENU_TASKS);
      for (let i = 0; i < visible.length; i += 1) {
        items.push({
          id: `tray:task:${i}`,
          label: visible[i]!.label,
          click: () => deps.onFocusMainWindow(),
        });
      }
      if (formatted.taskItems.length > MAX_TRAY_MENU_TASKS) {
        const overflow = formatted.taskItems.slice(MAX_TRAY_MENU_TASKS);
        if (overflow.length <= MAX_TRAY_SUBMENU_PAGE_SIZE) {
          items.push({
            id: 'tray:tasks-overflow',
            label: tPcApp(currentLocale, 'statusTicker.tray.moreTasks', {
              count: overflow.length,
            }),
            type: 'submenu',
            submenu: overflow.map((entry, idx) => ({
              id: `tray:task:${MAX_TRAY_MENU_TASKS + idx}`,
              label: entry.label,
              click: () => deps.onFocusMainWindow(),
            })),
          });
        } else {
          const pageMenus: MenuItemOptionsLike[] = [];
          for (let offset = 0; offset < overflow.length; offset += MAX_TRAY_SUBMENU_PAGE_SIZE) {
            const slice = overflow.slice(offset, offset + MAX_TRAY_SUBMENU_PAGE_SIZE);
            const firstNum = MAX_TRAY_MENU_TASKS + offset + 1;
            const lastNum = MAX_TRAY_MENU_TASKS + offset + slice.length;
            pageMenus.push({
              id: `tray:tasks-overflow-page:${firstNum}-${lastNum}`,
              label: `${firstNum}-${lastNum} (${slice.length})`,
              type: 'submenu',
              submenu: slice.map((entry, idx) => ({
                id: `tray:task:${MAX_TRAY_MENU_TASKS + offset + idx}`,
                label: entry.label,
                click: () => deps.onFocusMainWindow(),
              })),
            });
          }
          items.push({
            id: 'tray:tasks-overflow',
            label: tPcApp(currentLocale, 'statusTicker.tray.moreTasks', {
              count: overflow.length,
            }),
            type: 'submenu',
            submenu: pageMenus,
          });
        }
      }
    } else if (formatted.recentItems.length > 0 && currentSnapshot.target) {
      const targetName = sanitizeTickerText(
        `${currentSnapshot.target.serverName}/${currentSnapshot.target.label}`,
        64,
      );
      items.push({
        id: 'tray:header-recent',
        label: tPcApp(currentLocale, 'statusTicker.tray.headerRecent', { session: targetName }),
        enabled: false,
      });
      for (let i = 0; i < formatted.recentItems.length; i += 1) {
        const entry = formatted.recentItems[i]!;
        const prefix = entry.role === 'assistant'
          ? tPcApp(currentLocale, 'statusTicker.role.assistant')
          : tPcApp(currentLocale, 'statusTicker.role.user');
        items.push({
          id: `tray:recent:${i}`,
          label: sanitizeTickerText(`${prefix}: ${entry.text}`, 96),
          click: () => deps.onFocusMainWindow(),
        });
      }
    } else {
      items.push({
        id: 'tray:empty',
        label: tPcApp(currentLocale, 'statusTicker.tray.empty'),
        enabled: false,
      });
    }

    items.push(
      { type: 'separator' },
      {
        id: 'tray:show-main',
        label: tPcApp(currentLocale, 'statusTicker.tray.showMain'),
        click: () => deps.onFocusMainWindow(),
      },
      {
        id: 'tray:toggle-ticker',
        label: tPcApp(currentLocale, 'menu.view.statusTickerMac'),
        type: 'checkbox',
        checked: enabled,
        click: () => controller.setEnabled(!enabled),
      },
    );
    return items;
  };

  const render = (): void => {
    if (disposed || deps.platform !== 'darwin' || !enabled) return;
    if (!tray || tray.isDestroyed?.()) {
      tray = deps.createTray(deps.iconPath ?? null);
      if (!tray) return;
      lastTitle = '';
      lastTooltip = '';
      lastMenuSignature = '';
    }

    const formatted = formatPcAppStatusSnapshot(currentSnapshot, currentLocale);
    const resetScroll = formatted.modeKey !== lastModeKey;
    lastModeKey = formatted.modeKey;
    if (formatted.allowScroll) {
      const { frame } = scroller.setText(formatted.tickerText, resetScroll);
      applyTitle(frame);
    } else {
      stopTimer();
      const { frame } = scroller.resetToStatic(formatted.tickerText);
      applyTitle(frame);
    }

    if (formatted.tooltipText !== lastTooltip) {
      lastTooltip = formatted.tooltipText;
      try {
        tray.setToolTip(formatted.tooltipText);
      } catch {
        // Ignore disposed tray edge cases.
      }
    }

    const template = buildMenuTemplate(formatted);
    const signature = menuSignature(template);
    if (signature !== lastMenuSignature) {
      lastMenuSignature = signature;
      try {
        tray.setContextMenu(deps.buildContextMenu(template));
      } catch {
        // Ignore disposed tray edge cases.
      }
    }

    ensureTimer();
  };

  const controller: PcAppMacosMenuBarTickerController = {
    start() {
      if (disposed || deps.platform !== 'darwin' || !enabled) return;
      render();
    },

    isEnabled() {
      return enabled;
    },

    setEnabled(nextEnabled: boolean) {
      const normalized = Boolean(nextEnabled);
      if (disposed) return;
      if (enabled !== normalized) {
        enabled = normalized;
        const prev = deps.store.load();
        deps.store.save({
          enabled,
          ...(prev?.winPosition ? { winPosition: prev.winPosition } : {}),
        });
        deps.onEnabledChanged?.(enabled);
      }
      if (!enabled) {
        destroyTray();
        return;
      }
      if (deps.platform === 'darwin') {
        render();
      }
    },

    setSnapshot(snapshot: PcAppDesktopStatusSnapshot) {
      currentSnapshot = {
        target: snapshot.target,
        activeTasks: Array.isArray(snapshot.activeTasks) ? snapshot.activeTasks : [],
      };
      if (!disposed && deps.platform === 'darwin' && enabled && tray) {
        render();
      } else if (!disposed && deps.platform === 'darwin' && enabled && !tray) {
        render();
      }
    },

    setLocale(locale: string) {
      currentLocale = normalizePcAppLocale(locale);
      if (!disposed && deps.platform === 'darwin' && enabled && tray) {
        render();
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      destroyTray();
    },
  };

  return controller;
}
