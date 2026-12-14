import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizePcAppLocale, tPcApp } from './i18n.js';
import {
  clampWinStatusPillPosition,
  defaultWinStatusPillPosition,
  formatPcAppStatusSnapshot,
  resolveNonOverlappingWinPillPosition,
  type PcAppDesktopStatusSnapshot,
  type PcAppStatusDotKind,
  type PcAppStatusTickerPosition,
  type PcAppStatusTickerStore,
  type PcAppWorkArea,
} from './status-ticker-core.js';

export const WIN_STATUS_PILL_WIDTH = 348;
export const WIN_STATUS_PILL_HEIGHT = 34;
export const WIN_STATUS_PILL_ACTION_ORIGIN = 'https://imcodes-status-pill.local';

export interface CreateWinStatusPillWindowOptions {
  x: number;
  y: number;
  width: number;
  height: number;
  frame: false;
  transparent: true;
  focusable: false;
  alwaysOnTop: true;
  skipTaskbar: true;
  resizable: false;
  movable: true;
  minimizable: false;
  maximizable: false;
  closable: false;
  hasShadow: false;
  show: false;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
  };
}

export interface WinStatusPillWebContentsLike {
  isLoading?(): boolean;
  once?(event: string, listener: () => void): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: 'deny' }): void;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface WinStatusPillWindowLike {
  loadURL(url: string): Promise<void> | void;
  showInactive?(): void;
  show?(): void;
  hide?(): void;
  close?(): void;
  destroy?(): void;
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  on?(event: string, listener: () => void): void;
  getBounds?(): { x: number; y: number; width: number; height: number };
  setBounds?(bounds: { x: number; y: number; width: number; height: number }): void;
  setAlwaysOnTop?(flag: boolean, level?: string): void;
  webContents: WinStatusPillWebContentsLike;
}

export interface PcAppWinStatusPillDeps {
  platform: NodeJS.Platform;
  store: PcAppStatusTickerStore;
  iconPath?: string | null;
  getLocale: () => string;
  getWorkArea: () => PcAppWorkArea | null;
  createWindow: (options: CreateWinStatusPillWindowOptions) => WinStatusPillWindowLike | null;
  onFocusMainWindow: () => void;
  onEnabledChanged?: (enabled: boolean) => void;
}

export interface PcAppWinStatusPillController {
  start(): void;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  setSnapshot(snapshot: PcAppDesktopStatusSnapshot): void;
  setLocale(locale: string): void;
  setAvoidRect(rect: PcAppWorkArea | null): void;
  repositionForDisplayChange(): void;
  getLastPosition(): PcAppStatusTickerPosition | undefined;
  dispose(): void;
}

function buildPillIconUrl(iconPath: string | null | undefined): string {
  if (iconPath && existsSync(iconPath)) {
    try {
      const ext = path.extname(iconPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.ico' ? 'image/x-icon' : '';
      if (mime) {
        return `data:${mime};base64,${readFileSync(iconPath).toString('base64')}`;
      }
    } catch {
      // Fallback to inline SVG icon below.
    }
  }
  return (
    'data:image/svg+xml;utf8,'
    + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1e293b"/><circle cx="11" cy="15" r="2.5" fill="#22d3ee"/><circle cx="21" cy="15" r="2.5" fill="#22d3ee"/><rect x="10" y="21" width="12" height="2" rx="1" fill="#94a3b8"/></svg>',
    )
  );
}

/**
 * Build the self-contained data-URI UI for the Windows always-on-top compact status pill.
 * Renders all dynamic text exclusively via `textContent` (zero HTML injection / XSS risk)
 * and uses CSS / rAF horizontal marquee only when content exceeds the visible track.
 */
export function buildWinStatusPillDataUri(iconPath?: string | null): string {
  const imgUrl = buildPillIconUrl(iconPath);
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: transparent; overflow: hidden; user-select: none;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  .pill {
    width: 100%; height: 100%;
    display: flex; align-items: center; gap: 6px;
    padding: 0 8px 0 9px;
    border-radius: 9999px;
    background: rgba(15, 23, 42, 0.90);
    backdrop-filter: blur(12px);
    border: 1px solid rgba(148, 163, 184, 0.24);
    color: #f1f5f9;
  }
  .grip {
    display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
    -webkit-app-region: drag; cursor: grab;
  }
  .grip-dots {
    font-size: 11px; line-height: 1; letter-spacing: -1px;
    color: rgba(148, 163, 184, 0.65);
  }
  .logo { width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0; object-fit: cover; }
  .dot { width: 7px; height: 7px; border-radius: 9999px; flex-shrink: 0; background: #34d399; }
  .dot.blocked, .dot.error { background: #ef4444; }
  .dot.decision, .dot.waiting { background: #f59e0b; }
  .dot.rework { background: #fb923c; }
  .dot.audit { background: #a78bfa; }
  .dot.running { background: #22d3ee; }
  .dot.passed { background: #34d399; }
  .dot.queued, .dot.idle { background: #64748b; }
  .badge {
    display: none; align-items: center; justify-content: center;
    min-width: 16px; height: 16px; padding: 0 4px;
    border-radius: 9999px;
    background: rgba(56, 189, 248, 0.20);
    border: 1px solid rgba(56, 189, 248, 0.35);
    color: #bae6fd; font-size: 10px; font-weight: 700; flex-shrink: 0;
  }
  .badge.visible { display: inline-flex; }
  .viewport {
    flex: 1 1 auto; min-width: 0; overflow: hidden;
    height: 100%; display: flex; align-items: center;
    -webkit-app-region: no-drag; cursor: pointer;
  }
  .viewport.static-mode .track {
    display: block; width: 100%;
    overflow: hidden; text-overflow: ellipsis;
    transform: none !important;
  }
  .track {
    display: inline-block; white-space: nowrap;
    font-size: 11.5px; line-height: 16px; font-weight: 500;
    color: #f8fafc; will-change: transform;
  }
  .close-btn {
    width: 18px; height: 18px; border-radius: 9999px; border: 0; padding: 0;
    background: transparent; color: rgba(148, 163, 184, 0.85);
    font-size: 13px; line-height: 18px; text-align: center;
    cursor: pointer; flex-shrink: 0; -webkit-app-region: no-drag;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .close-btn:hover { background: rgba(148, 163, 184, 0.20); color: #f8fafc; }
</style>
</head>
<body>
  <div id="pill" class="pill">
    <div id="grip" class="grip">
      <span class="grip-dots" aria-hidden="true">&#8942;&#8942;</span>
      <img class="logo" src="${imgUrl}" alt="" />
      <span id="dot" class="dot idle"></span>
      <span id="badge" class="badge"></span>
    </div>
    <div id="viewport" class="viewport">
      <span id="track" class="track"></span>
    </div>
    <button id="close-btn" class="close-btn" type="button">&times;</button>
  </div>
  <script>
    const ACTION_ORIGIN = ${JSON.stringify(WIN_STATUS_PILL_ACTION_ORIGIN)};
    const viewportEl = document.getElementById('viewport');
    const trackEl = document.getElementById('track');
    const dotEl = document.getElementById('dot');
    const badgeEl = document.getElementById('badge');
    const closeBtn = document.getElementById('close-btn');
    const pillEl = document.getElementById('pill');

    let currentText = '';
    let currentModeKey = '';
    let allowScroll = false;
    let rafId = null;
    let lastTs = 0;
    let offsetPx = 0;
    let maxOffsetPx = 0;
    let pauseMs = 0;
    let moveRafId = null;
    let pendingMoveCoords = null;

    function sendAction(pathAndQuery) {
      try {
        window.location.replace(ACTION_ORIGIN + pathAndQuery);
      } catch {}
    }

    function stopScroll() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      offsetPx = 0;
      pauseMs = 0;
      lastTs = 0;
      trackEl.style.transform = 'translate3d(0px, 0, 0)';
    }

    function stepScroll(ts) {
      if (!allowScroll || maxOffsetPx <= 0) {
        stopScroll();
        return;
      }
      if (lastTs === 0) lastTs = ts;
      const dt = Math.min(80, Math.max(0, ts - lastTs));
      lastTs = ts;
      if (pauseMs > 0) {
        pauseMs = Math.max(0, pauseMs - dt);
      } else {
        offsetPx += (dt * 34) / 1000;
        if (offsetPx >= maxOffsetPx) {
          offsetPx = 0;
          pauseMs = 1400;
        }
        trackEl.style.transform = 'translate3d(' + (-offsetPx).toFixed(1) + 'px, 0, 0)';
      }
      rafId = requestAnimationFrame(stepScroll);
    }

    function refreshMarquee(resetOffset) {
      if (!allowScroll) {
        maxOffsetPx = 0;
        stopScroll();
        return;
      }
      const overflow = Math.ceil(trackEl.scrollWidth - viewportEl.clientWidth);
      if (overflow <= 2) {
        maxOffsetPx = 0;
        stopScroll();
        return;
      }
      maxOffsetPx = overflow + 18;
      if (resetOffset || rafId === null) {
        offsetPx = 0;
        pauseMs = 1200;
        lastTs = 0;
        trackEl.style.transform = 'translate3d(0px, 0, 0)';
      } else if (offsetPx > maxOffsetPx) {
        offsetPx = maxOffsetPx;
      }
      if (rafId === null) {
        rafId = requestAnimationFrame(stepScroll);
      }
    }

    let dragState = null;
    viewportEl.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      dragState = {
        pointerId: ev.pointerId,
        startScreenX: ev.screenX,
        startScreenY: ev.screenY,
        startWinX: window.screenX,
        startWinY: window.screenY,
        dragged: false,
      };
      try { viewportEl.setPointerCapture(ev.pointerId); } catch {}
    });

    viewportEl.addEventListener('pointermove', function (ev) {
      if (!dragState || ev.pointerId !== dragState.pointerId) return;
      const dx = ev.screenX - dragState.startScreenX;
      const dy = ev.screenY - dragState.startScreenY;
      if (!dragState.dragged && Math.hypot(dx, dy) > 4) {
        dragState.dragged = true;
      }
      if (!dragState.dragged) return;
      pendingMoveCoords = {
        x: Math.round(dragState.startWinX + dx),
        y: Math.round(dragState.startWinY + dy),
      };
      if (moveRafId === null) {
        moveRafId = requestAnimationFrame(function () {
          moveRafId = null;
          if (!pendingMoveCoords) return;
          const coords = pendingMoveCoords;
          pendingMoveCoords = null;
          sendAction('/move?x=' + coords.x + '&y=' + coords.y);
        });
      }
    });

    function finishPointer(ev, cancelled) {
      if (!dragState || ev.pointerId !== dragState.pointerId) return;
      const wasDragged = dragState.dragged;
      const dx = ev.screenX - dragState.startScreenX;
      const dy = ev.screenY - dragState.startScreenY;
      const endX = Math.round(dragState.startWinX + dx);
      const endY = Math.round(dragState.startWinY + dy);
      dragState = null;
      if (moveRafId !== null) {
        cancelAnimationFrame(moveRafId);
        moveRafId = null;
      }
      pendingMoveCoords = null;
      if (wasDragged) {
        sendAction('/move-end?x=' + endX + '&y=' + endY);
      } else if (!cancelled) {
        sendAction('/focus');
      }
    }

    viewportEl.addEventListener('pointerup', function (ev) { finishPointer(ev, false); });
    viewportEl.addEventListener('pointercancel', function (ev) { finishPointer(ev, true); });

    closeBtn.addEventListener('pointerdown', function (ev) {
      ev.stopPropagation();
    });
    closeBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      sendAction('/close');
    });

    window.__imcodesStatusPillUpdate = function (state) {
      if (!state || typeof state !== 'object') return;
      const nextText = typeof state.text === 'string' ? state.text : '';
      const nextModeKey = typeof state.modeKey === 'string' ? state.modeKey : '';
      const nextAllowScroll = state.allowScroll !== false;
      const modeChanged = nextModeKey !== currentModeKey || nextAllowScroll !== allowScroll;
      const resetScroll = state.resetScroll === true || modeChanged;
      const textChanged = nextText !== currentText;
      currentText = nextText;
      currentModeKey = nextModeKey;
      allowScroll = nextAllowScroll;
      viewportEl.className = allowScroll ? 'viewport' : 'viewport static-mode';
      if (textChanged) {
        trackEl.textContent = nextText;
      }
      if (typeof state.tooltip === 'string') {
        pillEl.title = state.tooltip;
      }
      if (typeof state.closeLabel === 'string') {
        closeBtn.title = state.closeLabel;
        closeBtn.setAttribute('aria-label', state.closeLabel);
      }
      const badge = typeof state.badge === 'string' ? state.badge : '';
      badgeEl.textContent = badge;
      badgeEl.className = badge ? 'badge visible' : 'badge';
      const dot = typeof state.dot === 'string' ? state.dot : 'idle';
      dotEl.className = 'dot ' + dot;
      if (!allowScroll) {
        maxOffsetPx = 0;
        stopScroll();
      } else if (textChanged || modeChanged) {
        requestAnimationFrame(function () { refreshMarquee(resetScroll); });
      }
    };
  </script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

interface WinPillRenderPayload {
  text: string;
  modeKey: string;
  allowScroll: boolean;
  resetScroll: boolean;
  tooltip: string;
  badge: string;
  dot: PcAppStatusDotKind;
  closeLabel: string;
}

/**
 * Windows (`win32`) always-on-top compact floating status bar:
 * - non-focusable (`focusable: false`, `showInactive()`)
 * - draggable & click-to-focus main window & one-click hide (`×`)
 * - coordinates persisted and clamped inside current display `workArea`
 */
export function createPcAppWinStatusPill(
  deps: PcAppWinStatusPillDeps,
): PcAppWinStatusPillController {
  const initialPersisted = deps.store.load();
  let enabled = initialPersisted?.enabled ?? true;
  let savedPosition: PcAppStatusTickerPosition | undefined = initialPersisted?.winPosition;
  let avoidRect: PcAppWorkArea | null = null;
  let applyingBoundsProgrammatically = false;
  let disposed = false;
  let win: WinStatusPillWindowLike | null = null;
  let currentLocale = normalizePcAppLocale(deps.getLocale());
  let currentSnapshot: PcAppDesktopStatusSnapshot = { target: null, activeTasks: [] };
  let pendingPayload: WinPillRenderPayload | null = null;
  let lastPushedJson = '';
  let lastModeKey = '';

  const persistState = (): void => {
    deps.store.save({
      enabled,
      ...(savedPosition ? { winPosition: savedPosition } : {}),
    });
  };

  const resolveClampedPosition = (): PcAppStatusTickerPosition => {
    const workArea = deps.getWorkArea();
    const base = savedPosition
      ? clampWinStatusPillPosition(
          savedPosition.x,
          savedPosition.y,
          WIN_STATUS_PILL_WIDTH,
          WIN_STATUS_PILL_HEIGHT,
          workArea,
        )
      : defaultWinStatusPillPosition(WIN_STATUS_PILL_WIDTH, WIN_STATUS_PILL_HEIGHT, workArea);
    return resolveNonOverlappingWinPillPosition(
      base,
      WIN_STATUS_PILL_WIDTH,
      WIN_STATUS_PILL_HEIGHT,
      workArea,
      avoidRect,
    );
  };

  const applyBounds = (pos: PcAppStatusTickerPosition): void => {
    if (!win || win.isDestroyed?.()) return;
    applyingBoundsProgrammatically = true;
    try {
      win.setBounds?.({
        x: pos.x,
        y: pos.y,
        width: WIN_STATUS_PILL_WIDTH,
        height: WIN_STATUS_PILL_HEIGHT,
      });
    } catch {
      // Ignore already destroyed window.
    } finally {
      applyingBoundsProgrammatically = false;
    }
  };

  const pushPayload = (targetWin: WinStatusPillWindowLike, payload: WinPillRenderPayload): void => {
    pendingPayload = payload;
    if (targetWin.isDestroyed?.() || targetWin.webContents.isLoading?.()) return;
    const json = JSON.stringify(payload);
    if (json === lastPushedJson) return;
    lastPushedJson = json;
    const script = `window.__imcodesStatusPillUpdate && window.__imcodesStatusPillUpdate(${json});`;
    void targetWin.webContents.executeJavaScript?.(script, true)?.catch(() => {});
  };

  const handleNavigationAction = (rawUrl: string): void => {
    if (!rawUrl.startsWith(WIN_STATUS_PILL_ACTION_ORIGIN)) return;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return;
    }
    if (parsed.pathname === '/focus') {
      deps.onFocusMainWindow();
      return;
    }
    if (parsed.pathname === '/close') {
      controller.setEnabled(false);
      return;
    }
    if (parsed.pathname === '/move' || parsed.pathname === '/move-end') {
      const rawX = Number(parsed.searchParams.get('x'));
      const rawY = Number(parsed.searchParams.get('y'));
      if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return;
      const workArea = deps.getWorkArea();
      const clamped = resolveNonOverlappingWinPillPosition(
        { x: rawX, y: rawY },
        WIN_STATUS_PILL_WIDTH,
        WIN_STATUS_PILL_HEIGHT,
        workArea,
        avoidRect,
      );
      savedPosition = clamped;
      applyBounds(clamped);
      if (parsed.pathname === '/move-end') {
        persistState();
      }
    }
  };

  const ensureWindow = (): WinStatusPillWindowLike | null => {
    if (disposed || !enabled || deps.platform !== 'win32') return null;
    if (win && !win.isDestroyed?.()) return win;

    const initialPos = resolveClampedPosition();
    const created = deps.createWindow({
      x: initialPos.x,
      y: initialPos.y,
      width: WIN_STATUS_PILL_WIDTH,
      height: WIN_STATUS_PILL_HEIGHT,
      frame: false,
      transparent: true,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      closable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (!created) return null;
    win = created;
    lastPushedJson = '';
    created.setAlwaysOnTop?.(true, 'screen-saver');
    created.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    created.webContents.on?.('will-navigate', (...args: unknown[]) => {
      const ev = args[0] as { preventDefault?: () => void } | undefined;
      const targetUrl = typeof args[1] === 'string' ? args[1] : '';
      ev?.preventDefault?.();
      handleNavigationAction(targetUrl);
    });
    created.on?.('moved', () => {
      if (disposed || applyingBoundsProgrammatically || win !== created || created.isDestroyed?.()) return;
      const bounds = created.getBounds?.();
      if (!bounds) return;
      const clamped = resolveNonOverlappingWinPillPosition(
        { x: bounds.x, y: bounds.y },
        WIN_STATUS_PILL_WIDTH,
        WIN_STATUS_PILL_HEIGHT,
        deps.getWorkArea(),
        avoidRect,
      );
      savedPosition = clamped;
      if (clamped.x !== bounds.x || clamped.y !== bounds.y) {
        applyBounds(clamped);
      }
      persistState();
    });
    created.webContents.once?.('did-finish-load', () => {
      if (pendingPayload && win === created && !created.isDestroyed?.()) {
        pushPayload(created, pendingPayload);
      }
    });
    void Promise.resolve(created.loadURL(buildWinStatusPillDataUri(deps.iconPath))).catch(() => {});
    if (typeof created.showInactive === 'function') {
      created.showInactive();
    } else {
      created.show?.();
    }
    return created;
  };

  const destroyWindow = (): void => {
    const activeWin = win;
    win = null;
    pendingPayload = null;
    lastPushedJson = '';
    lastModeKey = '';
    if (!activeWin || activeWin.isDestroyed?.()) return;
    try {
      activeWin.hide?.();
      if (activeWin.destroy) {
        activeWin.destroy();
      } else {
        activeWin.close?.();
      }
    } catch {
      // Ignore already destroyed window.
    }
  };

  const render = (): void => {
    if (disposed || deps.platform !== 'win32' || !enabled) return;
    const targetWin = ensureWindow();
    if (!targetWin) return;
    const formatted = formatPcAppStatusSnapshot(currentSnapshot, currentLocale);
    const resetScroll = formatted.modeKey !== lastModeKey;
    lastModeKey = formatted.modeKey;
    pushPayload(targetWin, {
      text: formatted.tickerText,
      modeKey: formatted.modeKey,
      allowScroll: formatted.allowScroll,
      resetScroll,
      tooltip: formatted.tooltipText,
      badge: formatted.badgeText,
      dot: formatted.dotKind,
      closeLabel: tPcApp(currentLocale, 'statusTicker.pill.closeTooltip'),
    });
  };

  const controller: PcAppWinStatusPillController = {
    start() {
      if (disposed || deps.platform !== 'win32' || !enabled) return;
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
        persistState();
        deps.onEnabledChanged?.(enabled);
      }
      if (!enabled) {
        destroyWindow();
        return;
      }
      if (deps.platform === 'win32') {
        render();
      }
    },

    setSnapshot(snapshot: PcAppDesktopStatusSnapshot) {
      currentSnapshot = {
        target: snapshot.target,
        activeTasks: Array.isArray(snapshot.activeTasks) ? snapshot.activeTasks : [],
      };
      if (!disposed && deps.platform === 'win32' && enabled) {
        render();
      }
    },

    setLocale(locale: string) {
      currentLocale = normalizePcAppLocale(locale);
      if (!disposed && deps.platform === 'win32' && enabled) {
        render();
      }
    },

    setAvoidRect(rect: PcAppWorkArea | null) {
      if (
        rect
        && Number.isFinite(rect.x)
        && Number.isFinite(rect.y)
        && Number.isFinite(rect.width)
        && Number.isFinite(rect.height)
        && rect.width > 0
        && rect.height > 0
      ) {
        avoidRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      } else {
        avoidRect = null;
      }
      if (!disposed && deps.platform === 'win32' && enabled && win && !win.isDestroyed?.()) {
        applyBounds(resolveClampedPosition());
      }
    },

    repositionForDisplayChange() {
      if (disposed || deps.platform !== 'win32' || !enabled) return;
      const workArea = deps.getWorkArea();
      if (savedPosition) {
        savedPosition = clampWinStatusPillPosition(
          savedPosition.x,
          savedPosition.y,
          WIN_STATUS_PILL_WIDTH,
          WIN_STATUS_PILL_HEIGHT,
          workArea,
        );
        persistState();
      }
      applyBounds(resolveClampedPosition());
    },

    getLastPosition() {
      return savedPosition;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      destroyWindow();
    },
  };

  return controller;
}
