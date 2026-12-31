import { normalizePcAppLocale, tPcApp } from './i18n.js';
import {
  createPcAppStatusPopover,
  type CreateStatusPopoverWindowOptions,
  type PcAppStatusPopoverController,
  type StatusPopoverWindowLike,
} from './status-popover.js';
import {
  buildPcAppStatusIconUrl,
  clampWinStatusPillPosition,
  defaultWinStatusPillPosition,
  formatPcAppStatusSnapshot,
  parseTrustedNavigationActionUrl,
  resolveNonOverlappingWinPillPosition,
  type PcAppActiveTaskSummary,
  type PcAppDesktopStatusSnapshot,
  type PcAppStatusTickerPosition,
  type PcAppStatusTickerStore,
  type PcAppTaskCounts,
  type PcAppWorkArea,
} from './status-ticker-core.js';

export const WIN_STATUS_PILL_WIDTH = 364;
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
  getWorkArea: (anchorBounds?: PcAppWorkArea) => PcAppWorkArea | null;
  createWindow: (options: CreateWinStatusPillWindowOptions) => WinStatusPillWindowLike | null;
  createPopoverWindow?: (options: CreateStatusPopoverWindowOptions) => StatusPopoverWindowLike | null;
  onFocusMainWindow: () => void;
  onOpenLocalAutomation?: () => void;
  onFocusTask?: (task: PcAppActiveTaskSummary) => void;
  onEnabledChanged?: (enabled: boolean) => void;
  now?: () => number;
  clickDebounceMs?: number;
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

/**
 * Build the self-contained data-URI UI for the Windows always-on-top compact status pill.
 * Renders the 5 #2-style cross-machine task count pills with tabular numeric counts updated
 * exclusively via `textContent` (zero `innerHTML` / XSS risk) and zero scrolling marquee timers.
 */
export function buildWinStatusPillDataUri(iconPath?: string | null): string {
  const imgUrl = buildPcAppStatusIconUrl(iconPath);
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
    display: flex; align-items: center; gap: 4px;
    padding: 0 5px 0 6px;
    border-radius: 9999px;
    background: rgba(15, 23, 42, 0.94);
    backdrop-filter: blur(12px);
    border: 1px solid rgba(148, 163, 184, 0.24);
    color: #f1f5f9;
  }
  .grip {
    display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
    -webkit-app-region: drag; cursor: grab;
  }
  .grip-dots {
    font-size: 11px; line-height: 1; letter-spacing: -1px;
    color: rgba(148, 163, 184, 0.65);
  }
  .logo { width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0; object-fit: cover; }
  .viewport {
    flex: 1 1 auto; min-width: 0; overflow: hidden;
    height: 100%; display: flex; align-items: center; justify-content: center;
    -webkit-app-region: no-drag; cursor: pointer;
  }
  .pills-group {
    display: inline-flex; align-items: center; gap: 3px;
    white-space: nowrap; transform-origin: center center;
  }
  .count-pill {
    display: inline-flex; align-items: center; gap: 2.5px;
    padding: 3px 5px; border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: #0f172a;
    color: #cbd5e1;
    font-size: 10.5px; line-height: 1; white-space: nowrap; flex-shrink: 0;
  }
  .count-icon {
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .count-icon svg {
    width: 10px; height: 10px; display: block;
  }
  .count-pill[data-filter="all"] .count-icon { color: #94a3b8; }
  .count-pill[data-filter="attention"] .count-icon { color: #94a3b8; }
  .count-pill[data-filter="attention"].has-attention {
    border-color: rgba(251, 191, 36, 0.45);
  }
  .count-pill[data-filter="attention"].has-attention .count-icon { color: #fbbf24; }
  .count-pill[data-filter="working"] .count-icon { color: #38bdf8; }
  .count-pill[data-filter="audit"] .count-icon { color: #c084fc; }
  .count-pill[data-filter="done"] .count-icon { color: #34d399; }
  .count-num {
    font-size: 10.5px; font-weight: 700; color: #e2e8f0;
    font-variant-numeric: tabular-nums;
  }
  .viewport.is-dense .pills-group { gap: 2px; }
  .viewport.is-dense .count-pill { padding: 2px 3.5px; gap: 2px; }
  .viewport.is-dense .count-icon svg { width: 9px; height: 9px; }
  .viewport.is-dense .count-num { font-size: 9.5px; }
  .close-btn, .expand-btn {
    width: 16px; height: 16px; border-radius: 9999px; border: 0; padding: 0;
    background: transparent; color: rgba(148, 163, 184, 0.85);
    font-size: 13px; line-height: 16px; text-align: center;
    cursor: pointer; flex-shrink: 0; -webkit-app-region: no-drag;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .close-btn:hover, .expand-btn:hover { background: rgba(148, 163, 184, 0.20); color: #f8fafc; }
  .expand-btn svg { transition: transform 140ms ease; }
  .expand-btn.is-open { color: #38bdf8; background: rgba(56, 189, 248, 0.14); }
  .expand-btn.is-open svg { transform: rotate(180deg); }
</style>
</head>
<body>
  <div id="pill" class="pill">
    <div id="grip" class="grip">
      <span class="grip-dots" aria-hidden="true">&#8942;&#8942;</span>
      <img class="logo" src="${imgUrl}" alt="" />
    </div>
    <div id="viewport" class="viewport">
      <div id="pills-group" class="pills-group">
        <span id="pill-all" class="count-pill" data-filter="all">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2" fill="currentColor"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg></span>
          <span id="num-all" class="count-num">0</span>
        </span>
        <span id="pill-attention" class="count-pill" data-filter="attention">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>
          <span id="num-attention" class="count-num">0</span>
        </span>
        <span id="pill-working" class="count-pill" data-filter="working">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></span>
          <span id="num-working" class="count-num">0</span>
        </span>
        <span id="pill-audit" class="count-pill" data-filter="audit">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg></span>
          <span id="num-audit" class="count-num">0</span>
        </span>
        <span id="pill-done" class="count-pill" data-filter="done">
          <span class="count-icon" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/></svg></span>
          <span id="num-done" class="count-num">0</span>
        </span>
      </div>
    </div>
    <button id="expand-btn" class="expand-btn" type="button" aria-expanded="false">
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
    </button>
    <button id="close-btn" class="close-btn" type="button">&times;</button>
  </div>
  <script>
    const ACTION_ORIGIN = ${JSON.stringify(WIN_STATUS_PILL_ACTION_ORIGIN)};
    const viewportEl = document.getElementById('viewport');
    const pillsGroupEl = document.getElementById('pills-group');
    const pillAttentionEl = document.getElementById('pill-attention');
    const numAllEl = document.getElementById('num-all');
    const numAttentionEl = document.getElementById('num-attention');
    const numWorkingEl = document.getElementById('num-working');
    const numAuditEl = document.getElementById('num-audit');
    const numDoneEl = document.getElementById('num-done');
    const expandBtn = document.getElementById('expand-btn');
    const closeBtn = document.getElementById('close-btn');
    const pillEl = document.getElementById('pill');

    let moveRafId = null;
    let pendingMoveCoords = null;

    function sendAction(pathAndQuery) {
      try {
        window.location.replace(ACTION_ORIGIN + pathAndQuery);
      } catch {}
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

    expandBtn.addEventListener('pointerdown', function (ev) {
      ev.stopPropagation();
    });
    expandBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      sendAction('/popover');
    });

    closeBtn.addEventListener('pointerdown', function (ev) {
      ev.stopPropagation();
    });
    closeBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      sendAction('/close');
    });

    pillEl.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      sendAction('/popover');
    });

    function toCountStr(n) {
      return typeof n === 'number' && isFinite(n) && n >= 0 ? String(Math.floor(n)) : '0';
    }

    function fitPillsToViewport() {
      viewportEl.classList.remove('is-dense');
      pillsGroupEl.style.transform = '';
      var avail = viewportEl.clientWidth;
      if (avail <= 0) return;
      var needed = pillsGroupEl.scrollWidth;
      if (needed > avail) {
        viewportEl.classList.add('is-dense');
        needed = pillsGroupEl.scrollWidth;
      }
      if (needed > avail) {
        var scale = Math.max(0.6, (avail - 1) / needed);
        pillsGroupEl.style.transform = 'scale(' + scale.toFixed(4) + ')';
      }
    }

    window.addEventListener('resize', fitPillsToViewport);

    window.__imcodesStatusPillUpdate = function (state) {
      if (!state || typeof state !== 'object') return;
      const counts = state.counts && typeof state.counts === 'object' ? state.counts : {};
      const attention = typeof counts.attention === 'number' && isFinite(counts.attention) && counts.attention > 0
        ? Math.floor(counts.attention)
        : 0;
      numAllEl.textContent = toCountStr(counts.all);
      numAttentionEl.textContent = String(attention);
      numWorkingEl.textContent = toCountStr(counts.working);
      numAuditEl.textContent = toCountStr(counts.audit);
      numDoneEl.textContent = toCountStr(counts.done);
      pillAttentionEl.className = attention > 0 ? 'count-pill has-attention' : 'count-pill';
      if (typeof state.tooltip === 'string') {
        pillEl.title = state.tooltip;
      }
      if (typeof state.closeLabel === 'string') {
        closeBtn.title = state.closeLabel;
        closeBtn.setAttribute('aria-label', state.closeLabel);
      }
      if (typeof state.expandLabel === 'string') {
        expandBtn.title = state.expandLabel;
        expandBtn.setAttribute('aria-label', state.expandLabel);
      }
      var isPopoverOpen = Boolean(state.popoverOpen);
      expandBtn.classList.toggle('is-open', isPopoverOpen);
      expandBtn.setAttribute('aria-expanded', isPopoverOpen ? 'true' : 'false');
      fitPillsToViewport();
    };
  </script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

interface WinPillRenderPayload {
  counts: PcAppTaskCounts;
  tooltip: string;
  closeLabel: string;
  expandLabel: string;
  popoverOpen: boolean;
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
  let isWindowLoaded = false;
  const hasPopoverSupport = typeof deps.createPopoverWindow === 'function';
  let popover: PcAppStatusPopoverController | null = null;

  const currentPillAnchorBounds = (): PcAppWorkArea => {
    const b = win?.getBounds?.();
    if (
      b
      && Number.isFinite(b.x)
      && Number.isFinite(b.y)
      && Number.isFinite(b.width)
      && Number.isFinite(b.height)
    ) {
      return {
        x: Math.round(b.x),
        y: Math.round(b.y),
        width: Math.max(1, Math.round(b.width)),
        height: Math.max(1, Math.round(b.height)),
      };
    }
    const pos = resolveClampedPosition();
    return { x: pos.x, y: pos.y, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT };
  };

  const ensurePopover = (): PcAppStatusPopoverController | null => {
    if (!hasPopoverSupport || disposed) return null;
    if (!popover) {
      popover = createPcAppStatusPopover({
        surface: 'win32',
        iconPath: deps.iconPath,
        getLocale: () => currentLocale,
        getWorkArea: deps.getWorkArea,
        getAvoidRect: () => avoidRect,
        createWindow: deps.createPopoverWindow!,
        onFocusMainWindow: deps.onFocusMainWindow,
        onOpenLocalAutomation: deps.onOpenLocalAutomation,
        onFocusTask: deps.onFocusTask,
        onSetEnabled: (nextEnabled) => controller.setEnabled(nextEnabled),
        onVisibilityChanged: () => {
          if (!disposed && deps.platform === 'win32' && enabled && win && !win.isDestroyed?.()) {
            render();
          }
        },
        now: deps.now,
        clickDebounceMs: deps.clickDebounceMs,
      });
    }
    return popover;
  };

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

  const pushPayload = (
    targetWin: WinStatusPillWindowLike,
    payload: WinPillRenderPayload,
    force = false,
  ): void => {
    pendingPayload = payload;
    if (targetWin.isDestroyed?.() || (!force && !isWindowLoaded && targetWin.webContents.isLoading?.())) return;
    const json = JSON.stringify(payload);
    if (json === lastPushedJson) return;
    lastPushedJson = json;
    const script = `window.__imcodesStatusPillUpdate && window.__imcodesStatusPillUpdate(${json});`;
    void targetWin.webContents.executeJavaScript?.(script, true)?.catch(() => {});
  };

  const handleNavigationAction = (rawUrl: string): void => {
    const parsed = parseTrustedNavigationActionUrl(rawUrl, WIN_STATUS_PILL_ACTION_ORIGIN);
    if (!parsed) return;
    if (parsed.pathname === '/focus') {
      popover?.hide();
      deps.onFocusMainWindow();
      return;
    }
    if (parsed.pathname === '/popover') {
      const activePopover = ensurePopover();
      if (!activePopover) return;
      activePopover.updateState({
        snapshot: currentSnapshot,
        locale: currentLocale,
        enabled,
      });
      activePopover.toggle(currentPillAnchorBounds());
      return;
    }
    if (parsed.pathname === '/close') {
      controller.setEnabled(false);
      return;
    }
    if (parsed.pathname === '/move' || parsed.pathname === '/move-end') {
      popover?.hide();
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
    isWindowLoaded = false;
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
      if (win === created && !created.isDestroyed?.()) {
        isWindowLoaded = true;
        if (pendingPayload) {
          pushPayload(created, pendingPayload, true);
        }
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
    popover?.dispose();
    popover = null;
    const activeWin = win;
    win = null;
    pendingPayload = null;
    lastPushedJson = '';
    isWindowLoaded = false;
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
    popover?.updateState({
      snapshot: currentSnapshot,
      locale: currentLocale,
      enabled,
    });
    pushPayload(targetWin, {
      counts: formatted.taskCounts,
      tooltip: formatted.tooltipText,
      closeLabel: tPcApp(currentLocale, 'statusTicker.pill.closeTooltip'),
      expandLabel: tPcApp(currentLocale, 'statusTicker.pill.expandTooltip'),
      popoverOpen: Boolean(popover?.isVisible()),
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
        ...(snapshot.taskCounts ? { taskCounts: snapshot.taskCounts } : {}),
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
        const nextPos = resolveClampedPosition();
        applyBounds(nextPos);
        if (popover?.isVisible()) {
          popover.reposition({
            x: nextPos.x,
            y: nextPos.y,
            width: WIN_STATUS_PILL_WIDTH,
            height: WIN_STATUS_PILL_HEIGHT,
          });
        }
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
      const nextPos = resolveClampedPosition();
      applyBounds(nextPos);
      if (popover?.isVisible()) {
        popover.reposition({
          x: nextPos.x,
          y: nextPos.y,
          width: WIN_STATUS_PILL_WIDTH,
          height: WIN_STATUS_PILL_HEIGHT,
        });
      }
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
