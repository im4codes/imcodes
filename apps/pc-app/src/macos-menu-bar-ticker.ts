import { normalizePcAppLocale, tPcApp } from './i18n.js';
import type { MenuItemOptionsLike } from './menu.js';
import {
  createPcAppStatusPopover,
  type CreateStatusPopoverWindowOptions,
  type PcAppStatusPopoverController,
  type StatusPopoverWindowLike,
} from './status-popover.js';
import {
  buildPcAppStatusIconUrl,
  filterMainSessionStatusTarget,
  formatPcAppStatusSnapshot,
  sanitizeTickerText,
  type PcAppActiveTaskSummary,
  type PcAppDesktopStatusSnapshot,
  type PcAppFormattedStatus,
  type PcAppStatusTickerStore,
  type PcAppTaskCounts,
  type PcAppWorkArea,
} from './status-ticker-core.js';

export interface MacosTrayLike {
  setTitle(title: string, options?: { fontType?: 'monospaced' | 'monospacedDigit' | 'default' }): void;
  setToolTip(toolTip: string): void;
  setContextMenu(menu: unknown): void;
  popUpContextMenu?(menu?: unknown): void;
  setImage?(image: unknown): boolean | void;
  getBounds?(): { x: number; y: number; width: number; height: number };
  on?(event: 'click' | 'right-click', listener: (...args: unknown[]) => void): unknown;
  isDestroyed?(): boolean;
  destroy(): void;
}

export interface PcAppMacosMenuBarTickerDeps {
  platform: NodeJS.Platform;
  store: PcAppStatusTickerStore;
  iconPath?: string | null;
  getLocale: () => string;
  createTray: (iconPath: string | null) => MacosTrayLike | null;
  getFallbackImage?: () => unknown;
  buildContextMenu: (template: MenuItemOptionsLike[]) => unknown;
  executeInRenderer?: (code: string) => Promise<unknown>;
  nativeImageFromDataUrl?: (dataUrl: string) => unknown;
  createPopoverWindow?: (options: CreateStatusPopoverWindowOptions) => StatusPopoverWindowLike | null;
  getWorkArea?: (anchorBounds?: PcAppWorkArea) => PcAppWorkArea | null;
  onFocusMainWindow: () => void;
  onOpenLocalAutomation?: () => void;
  onFocusTask?: (task: PcAppActiveTaskSummary) => void;
  onEnabledChanged?: (enabled: boolean) => void;
  now?: () => number;
  clickDebounceMs?: number;
}

export interface PcAppMacosMenuBarTickerController {
  start(): void;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  setSnapshot(snapshot: PcAppDesktopStatusSnapshot): void;
  setLocale(locale: string): void;
  notifyMainWindowReady(): void;
  repositionForDisplayChange?(): void;
  dispose(): void;
}

const MAX_TRAY_MENU_TASKS = 15;
const MAX_TRAY_SUBMENU_PAGE_SIZE = 15;
const MAX_TRAY_IMAGE_CACHE_ENTRIES = 64;
const MACOS_TRAY_PILL_HEIGHT_PT = 22;

function taskCountsCacheKey(counts: PcAppTaskCounts): string {
  return `${counts.all}:${counts.attention}:${counts.working}:${counts.audit}:${counts.done}`;
}

/**
 * Build a CSP-safe Canvas2D + Path2D script executed in the renderer to produce a
 * 22pt (@2x = 44px) PNG data URL showing the IM.codes logo on the left followed by
 * the 5 #2-style cross-machine task count pills.
 */
export function buildMacosTrayPillsCanvasScript(counts: PcAppTaskCounts, logoUrl?: string | null): string {
  const payload = JSON.stringify({
    all: Math.max(0, Math.floor(counts.all)),
    attention: Math.max(0, Math.floor(counts.attention)),
    working: Math.max(0, Math.floor(counts.working)),
    audit: Math.max(0, Math.floor(counts.audit)),
    done: Math.max(0, Math.floor(counts.done)),
  });
  const trimmedLogoUrl = typeof logoUrl === 'string' ? logoUrl.trim() : '';
  const resolvedLogoUrl = trimmedLogoUrl && !trimmedLogoUrl.startsWith('data:image/svg+xml')
    ? trimmedLogoUrl
    : null;
  const serializedLogoUrl = JSON.stringify(resolvedLogoUrl);
  return `(async () => {
    const counts = ${payload};
    const logoUrl = ${serializedLogoUrl};
    const pills = [
      { kind: 'all', count: String(counts.all), color: '#94a3b8', alert: false },
      { kind: 'attention', count: String(counts.attention), color: counts.attention > 0 ? '#fbbf24' : '#94a3b8', alert: counts.attention > 0 },
      { kind: 'working', count: String(counts.working), color: '#38bdf8', alert: false },
      { kind: 'audit', count: String(counts.audit), color: '#c084fc', alert: false },
      { kind: 'done', count: String(counts.done), color: '#34d399', alert: false },
    ];
    const scale = 2;
    const totalH = ${MACOS_TRAY_PILL_HEIGHT_PT};
    const logoSize = 18;
    const logoY = (totalH - logoSize) / 2;
    const logoRadius = 4.5;
    const logoGap = 4.5;
    const pillsStartX = logoSize + logoGap;
    const pillH = 18;
    const pillY = (totalH - pillH) / 2;
    const padX = 5.5;
    const iconSize = 10.5;
    const iconGap = 3;
    const pillGap = 3.5;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const font = '600 10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
    ctx.font = font;
    const widths = pills.map((p) => {
      const textW = Math.ceil(ctx.measureText(p.count).width);
      return Math.ceil(padX * 2 + iconSize + iconGap + textW);
    });
    const totalW = Math.max(1, Math.ceil(pillsStartX + widths.reduce((a, b) => a + b, 0) + pillGap * (pills.length - 1)));
    canvas.width = totalW * scale;
    canvas.height = totalH * scale;
    ctx.scale(scale, scale);
    ctx.font = font;
    ctx.textBaseline = 'middle';
    const roundRectPath = (x, y, w, h, r) => {
      const p = new Path2D();
      p.roundRect(x, y, w, h, r);
      return p;
    };
    const drawFallbackLogo = (x, y, size, r) => {
      const tile = roundRectPath(x, y, size, size, r);
      ctx.fillStyle = '#1e293b';
      ctx.fill(tile);
      const s = size / 32;
      ctx.fillStyle = '#22d3ee';
      ctx.beginPath();
      ctx.arc(x + 11 * s, y + 15 * s, 2.5 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x + 21 * s, y + 15 * s, 2.5 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#94a3b8';
      ctx.fill(roundRectPath(x + 10 * s, y + 21 * s, 12 * s, 2 * s, 1 * s));
      const border = roundRectPath(x + 0.5, y + 0.5, size - 1, size - 1, Math.max(0.5, r - 0.5));
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(103, 232, 249, 0.34)';
      ctx.stroke(border);
    };
    const loadLogoImage = (src) => {
      if (typeof Image !== 'function' || !src) return Promise.resolve(null);
      return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), 500);
        try {
          const img = new Image();
          img.onload = () => finish(img);
          img.onerror = () => finish(null);
          img.src = src;
          if (img.complete && img.naturalWidth > 0) {
            finish(img);
          }
        } catch {
          finish(null);
        }
      });
    };
    const loadedLogo = await loadLogoImage(logoUrl);
    let drewLogo = false;
    if (loadedLogo) {
      try {
        ctx.save();
        ctx.clip(roundRectPath(0, logoY, logoSize, logoSize, logoRadius));
        ctx.drawImage(loadedLogo, 0, logoY, logoSize, logoSize);
        ctx.restore();
        const border = roundRectPath(0.5, logoY + 0.5, logoSize - 1, logoSize - 1, Math.max(0.5, logoRadius - 0.5));
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(103, 232, 249, 0.34)';
        ctx.stroke(border);
        drewLogo = true;
      } catch {
        ctx.restore();
      }
    }
    if (!drewLogo) {
      drawFallbackLogo(0, logoY, logoSize, logoRadius);
    }
    const drawIcon = (kind, x, y, size, color) => {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(size / 24, size / 24);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (kind === 'all') {
        ctx.fill(new Path2D('M12 2 L2 7 L12 12 L22 7 Z'));
        ctx.stroke(new Path2D('M2 12 L12 17 L22 12'));
        ctx.stroke(new Path2D('M2 17 L12 22 L22 17'));
      } else if (kind === 'attention') {
        ctx.stroke(new Path2D('M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z'));
        ctx.stroke(new Path2D('M12 9 V13 M12 17 H12.01'));
      } else if (kind === 'working') {
        ctx.fill(new Path2D('M13 2 3 14 12 14 11 22 21 10 12 10 13 2 Z'));
      } else if (kind === 'audit') {
        ctx.stroke(new Path2D('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z'));
        ctx.stroke(new Path2D('m9 12 2 2 4-4'));
      } else if (kind === 'done') {
        ctx.stroke(new Path2D('M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z'));
        ctx.stroke(new Path2D('m9 12 2 2 4-4'));
      }
      ctx.restore();
    };
    let cursorX = pillsStartX;
    for (let i = 0; i < pills.length; i += 1) {
      const p = pills[i];
      const w = widths[i];
      const bg = roundRectPath(cursorX + 0.5, pillY + 0.5, w - 1, pillH - 1, (pillH - 1) / 2);
      ctx.fillStyle = p.alert ? 'rgba(15, 23, 42, 0.96)' : 'rgba(15, 23, 42, 0.9)';
      ctx.fill(bg);
      ctx.lineWidth = 1;
      ctx.strokeStyle = p.alert ? 'rgba(251, 191, 36, 0.5)' : 'rgba(255, 255, 255, 0.16)';
      ctx.stroke(bg);
      drawIcon(p.kind, cursorX + padX, pillY + (pillH - iconSize) / 2, iconSize, p.color);
      ctx.fillStyle = p.alert ? '#fef3c7' : '#e2e8f0';
      ctx.fillText(p.count, cursorX + padX + iconSize + iconGap, pillY + pillH / 2 + 0.5);
      cursorX += w + pillGap;
    }
    return canvas.toDataURL('image/png');
  })();`;
}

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
 * macOS (`darwin`) menu bar status indicator driven by an Electron `Tray` item:
 * renders the 5 #2-style cross-machine task count pills as a crisp `@2x` Retina PNG
 * (with static compact numeric `tray.setTitle` fallback) and exposes a full
 * cross-machine active-task & cleaned recent-message dropdown menu.
 */
export function createPcAppMacosMenuBarTicker(
  deps: PcAppMacosMenuBarTickerDeps,
): PcAppMacosMenuBarTickerController {
  const initialPersisted = deps.store.load();
  let enabled = initialPersisted?.enabled ?? true;
  let disposed = false;
  let tray: MacosTrayLike | null = null;
  let currentLocale = normalizePcAppLocale(deps.getLocale());
  let currentSnapshot: PcAppDesktopStatusSnapshot = { target: null, activeTasks: [] };
  let lastMenuSignature = '';
  let lastTitle: string | null = null;
  let lastTooltip = '';
  let activeCountsKey = '';
  let renderedImageKey = '';
  let hasRenderedPillImage = false;
  let renderSeq = 0;
  const rawTrayLogoUrl = buildPcAppStatusIconUrl(deps.iconPath);
  const trayLogoUrl = rawTrayLogoUrl.startsWith('data:image/svg+xml') ? null : rawTrayLogoUrl;
  const imageCache = new Map<string, unknown>();
  const hasPopoverSupport = typeof deps.createPopoverWindow === 'function' && typeof deps.getWorkArea === 'function';
  let popover: PcAppStatusPopoverController | null = null;

  const ensurePopover = (): PcAppStatusPopoverController | null => {
    if (!hasPopoverSupport || disposed) return null;
    if (!popover) {
      popover = createPcAppStatusPopover({
        surface: 'darwin',
        iconPath: deps.iconPath,
        getLocale: () => currentLocale,
        getWorkArea: deps.getWorkArea!,
        createWindow: deps.createPopoverWindow!,
        onFocusMainWindow: deps.onFocusMainWindow,
        onOpenLocalAutomation: deps.onOpenLocalAutomation,
        onFocusTask: deps.onFocusTask,
        onSetEnabled: (nextEnabled) => controller.setEnabled(nextEnabled),
        now: deps.now,
        clickDebounceMs: deps.clickDebounceMs,
      });
    }
    return popover;
  };

  const resolveTrayAnchorBounds = (): PcAppWorkArea => {
    const bounds = tray?.getBounds?.();
    if (
      bounds
      && Number.isFinite(bounds.x)
      && Number.isFinite(bounds.y)
      && Number.isFinite(bounds.width)
      && Number.isFinite(bounds.height)
    ) {
      return {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.max(1, Math.round(bounds.width)),
        height: Math.max(1, Math.round(bounds.height)),
      };
    }
    const wa = deps.getWorkArea?.() ?? { x: 0, y: 0, width: 1280, height: 800 };
    return { x: wa.x + wa.width - 140, y: wa.y, width: 120, height: 22 };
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

  const applyPillImage = (countsKey: string, image: unknown): boolean => {
    if (!tray || tray.isDestroyed?.() || disposed || typeof tray.setImage !== 'function' || !image) {
      return false;
    }
    try {
      const result = tray.setImage(image);
      if (result === false) return false;
      renderedImageKey = countsKey;
      hasRenderedPillImage = true;
      applyTitle('');
      return true;
    } catch {
      return false;
    }
  };

  const fallbackToStaticTitle = (fallbackTitle: string): void => {
    if (!tray || tray.isDestroyed?.() || disposed) return;
    if (hasRenderedPillImage && typeof tray.setImage === 'function' && typeof deps.getFallbackImage === 'function') {
      try {
        const baseImg = deps.getFallbackImage();
        if (baseImg) {
          tray.setImage(baseImg);
        }
      } catch {
        // Ignore disposed tray edge cases.
      }
    }
    renderedImageKey = '';
    hasRenderedPillImage = false;
    applyTitle(fallbackTitle);
  };

  const cacheImage = (countsKey: string, image: unknown): void => {
    imageCache.delete(countsKey);
    imageCache.set(countsKey, image);
    if (imageCache.size > MAX_TRAY_IMAGE_CACHE_ENTRIES) {
      const oldestKey = imageCache.keys().next().value;
      if (oldestKey !== undefined) {
        imageCache.delete(oldestKey);
      }
    }
  };

  const renderCountsImage = (counts: PcAppTaskCounts, fallbackTitle: string): void => {
    const countsKey = taskCountsCacheKey(counts);
    activeCountsKey = countsKey;

    if (!tray || tray.isDestroyed?.() || disposed) return;

    const cached = imageCache.get(countsKey);
    if (cached) {
      renderSeq += 1;
      // Refresh LRU ordering.
      cacheImage(countsKey, cached);
      if (renderedImageKey !== countsKey) {
        if (applyPillImage(countsKey, cached)) {
          return;
        }
        imageCache.delete(countsKey);
      } else {
        applyTitle('');
        return;
      }
    }

    if (
      typeof deps.executeInRenderer !== 'function'
      || typeof deps.nativeImageFromDataUrl !== 'function'
      || typeof tray.setImage !== 'function'
    ) {
      renderSeq += 1;
      fallbackToStaticTitle(fallbackTitle);
      return;
    }

    if (!hasRenderedPillImage) {
      applyTitle(fallbackTitle);
    }

    const seq = ++renderSeq;
    const script = buildMacosTrayPillsCanvasScript(counts, trayLogoUrl);
    void Promise.resolve(deps.executeInRenderer(script))
      .then((result) => {
        if (
          disposed
          || !enabled
          || !tray
          || tray.isDestroyed?.()
          || seq !== renderSeq
          || activeCountsKey !== countsKey
        ) {
          return;
        }
        if (typeof result !== 'string' || !result.startsWith('data:image/png;base64,')) {
          fallbackToStaticTitle(fallbackTitle);
          return;
        }
        const image = deps.nativeImageFromDataUrl?.(result);
        if (!image || !applyPillImage(countsKey, image)) {
          fallbackToStaticTitle(fallbackTitle);
          return;
        }
        cacheImage(countsKey, image);
      })
      .catch(() => {
        if (
          !disposed
          && enabled
          && tray
          && !tray.isDestroyed?.()
          && seq === renderSeq
          && activeCountsKey === countsKey
        ) {
          fallbackToStaticTitle(fallbackTitle);
        }
      });
  };

  const destroyTray = (): void => {
    popover?.dispose();
    popover = null;
    renderSeq += 1;
    imageCache.clear();
    lastMenuSignature = '';
    lastTitle = null;
    lastTooltip = '';
    activeCountsKey = '';
    renderedImageKey = '';
    hasRenderedPillImage = false;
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
    }
    const recentTarget = filterMainSessionStatusTarget(currentSnapshot.target);
    const hasTasks = formatted.taskItems.length > 0;
    const hasRecent = formatted.recentItems.length > 0 && Boolean(recentTarget);

    if (hasTasks && hasRecent) {
      items.push({ type: 'separator' });
    }

    if (hasRecent && recentTarget) {
      const targetName = sanitizeTickerText(
        `${recentTarget.serverName}/${recentTarget.label}`,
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
    }

    if (!hasTasks && !hasRecent) {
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
      ...(deps.onOpenLocalAutomation
        ? [{
            id: 'tray:local-automation',
            label: tPcApp(currentLocale, 'menu.app.localAutomation'),
            click: () => deps.onOpenLocalAutomation?.(),
          } satisfies MenuItemOptionsLike]
        : []),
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
      lastTitle = null;
      lastTooltip = '';
      lastMenuSignature = '';
      renderedImageKey = '';
      hasRenderedPillImage = false;
      if (hasPopoverSupport) {
        const createdTray = tray;
        createdTray.on?.('click', () => {
          if (disposed || !enabled || tray !== createdTray || createdTray.isDestroyed?.()) return;
          const activePopover = ensurePopover();
          if (!activePopover) return;
          activePopover.updateState({
            snapshot: currentSnapshot,
            locale: currentLocale,
            enabled,
          });
          activePopover.toggle(resolveTrayAnchorBounds());
        });
        createdTray.on?.('right-click', () => {
          if (disposed || !enabled || tray !== createdTray || createdTray.isDestroyed?.()) return;
          popover?.hide();
          const currentFormatted = formatPcAppStatusSnapshot(currentSnapshot, currentLocale);
          const menu = deps.buildContextMenu(buildMenuTemplate(currentFormatted));
          try {
            if (typeof createdTray.popUpContextMenu === 'function') {
              createdTray.popUpContextMenu(menu);
            } else {
              createdTray.setContextMenu(menu);
            }
          } catch {
            // Ignore disposed tray edge cases.
          }
        });
      }
    }

    const formatted = formatPcAppStatusSnapshot(currentSnapshot, currentLocale);
    renderCountsImage(formatted.taskCounts, formatted.compactCountsText);

    if (formatted.tooltipText !== lastTooltip) {
      lastTooltip = formatted.tooltipText;
      try {
        tray.setToolTip(formatted.tooltipText);
      } catch {
        // Ignore disposed tray edge cases.
      }
    }

    if (hasPopoverSupport) {
      popover?.updateState({
        snapshot: currentSnapshot,
        locale: currentLocale,
        enabled,
      });
      return;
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
        ...(snapshot.taskCounts ? { taskCounts: snapshot.taskCounts } : {}),
      };
      if (!disposed && deps.platform === 'darwin' && enabled) {
        render();
      }
    },

    setLocale(locale: string) {
      currentLocale = normalizePcAppLocale(locale);
      if (!disposed && deps.platform === 'darwin' && enabled && tray) {
        render();
      }
    },

    notifyMainWindowReady() {
      if (disposed || deps.platform !== 'darwin' || !enabled || !tray || tray.isDestroyed?.()) {
        return;
      }
      const formatted = formatPcAppStatusSnapshot(currentSnapshot, currentLocale);
      const nextKey = taskCountsCacheKey(formatted.taskCounts);
      if (renderedImageKey !== nextKey) {
        renderCountsImage(formatted.taskCounts, formatted.compactCountsText);
      }
    },

    repositionForDisplayChange() {
      if (disposed || deps.platform !== 'darwin' || !enabled) return;
      if (popover?.isVisible()) {
        popover.reposition(resolveTrayAnchorBounds());
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      popover?.dispose();
      popover = null;
      imageCache.clear();
      destroyTray();
    },
  };

  return controller;
}
