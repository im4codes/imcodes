/**
 * FloatingPanel — reusable draggable/resizable floating window.
 * Used for RepoPage, DiscussionsPage, and other full-page overlays
 * that should behave like floating windows on desktop.
 */
import { useState, useRef, useCallback, useEffect } from 'preact/hooks';
import { type ComponentChildren } from 'preact';
import { useTranslation } from 'react-i18next';
import { FloatingPanelMinimizedContext, useFloatingPanelMinimized } from './floating-panel-context.js';

export { FloatingPanelMinimizedContext, useFloatingPanelMinimized };
import { DesktopWindowMaximizeButton } from './DesktopWindowMaximizeButton.js';
import {
  clampGeometryFullyIntoWorkspace,
  geometryFromWorkspace,
  isWindowChromeDoubleClickTarget,
  normalizeWindowGeometry,
  reserveWorkspaceBottom,
  shouldPersistGeometry,
  viewportWorkspaceBelowSessionTabs,
  type WorkspaceBounds,
  type WindowGeometry,
} from '../desktop-window-maximize.js';
import { RESIZE_DIRS, RESIZE_EDGE_PX, resizeHandleClass, resizeHandleHoverEvents, type ResizeDir } from './window-resize.js';
import { startFloatingWindowDrag, startFloatingWindowResize } from './window-drag.js';
import { resolveMobileFloatingPanelZIndex } from '../window-stack.js';

interface Props {
  id: string;
  title: string;
  children: ComponentChildren;
  onClose: () => void;
  onMinimize?: (event: MouseEvent) => void;
  /** Keep mounted with intact geometry while hidden and non-interactive. */
  minimized?: boolean;
  zIndex?: number;
  onFocus?: () => void;
  onPin?: () => void;
  pinTooltip?: string;
  onOpenNewWindow?: () => void;
  openNewWindowTooltip?: string;
  defaultW?: number;
  defaultH?: number;
  minW?: number;
  minH?: number;
  getDefaultGeometry?: () => WindowGeometry | null;
  defaultVersion?: number;
  enableMaximize?: boolean;
  isMaximized?: boolean;
  onToggleMaximized?: () => void;
  getMaximizeBounds?: () => WorkspaceBounds | null;
  maximizeFullViewport?: boolean;
  desktopLayoutCapable?: boolean;
  geometryRequest?: { version: number; geometry: WindowGeometry } | null;
  className?: string;
  /** Override mobile shell detection so host layout and FloatingPanel stay aligned. */
  isMobile?: boolean;
  /** Keep resize/window geometry chrome but let the child render its titlebar. */
  hideTitleBar?: boolean;
  /** Descendant selector that acts as the drag handle when the titlebar is hidden. */
  dragHandleSelector?: string;
}

const MIN_W = 360;
const MIN_H = 280;

function currentViewportBounds(
  minW = MIN_W,
  minH = MIN_H,
  fitSmallViewport = false,
): WorkspaceBounds {
  const raw = reserveWorkspaceBottom(viewportWorkspaceBelowSessionTabs({
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    minW: fitSmallViewport ? 1 : minW,
    minH: fitSmallViewport ? 1 : minH,
  }));
  if (!fitSmallViewport) return raw;
  return {
    x: raw.x,
    y: raw.y,
    w: Math.max(1, raw.w),
    h: Math.max(1, raw.h),
  };
}

function effectiveMinimumSize(
  bounds: WorkspaceBounds,
  minW: number,
  minH: number,
  fitSmallViewport: boolean,
): { minW: number; minH: number } {
  if (!fitSmallViewport) return { minW, minH };
  return {
    minW: Math.max(1, Math.min(minW, bounds.w)),
    minH: Math.max(1, Math.min(minH, bounds.h)),
  };
}

function clampGeomToViewport(
  geom: WindowGeometry,
  minW = MIN_W,
  minH = MIN_H,
  fitSmallViewport = false,
): WindowGeometry {
  const bounds = currentViewportBounds(minW, minH, fitSmallViewport);
  const eff = effectiveMinimumSize(bounds, minW, minH, fitSmallViewport);
  return clampGeometryFullyIntoWorkspace(geom, bounds, eff);
}

interface StoredWindowGeometry extends WindowGeometry {
  _dv?: number;
}

function resolveDefaultGeometry(
  dw: number,
  dh: number,
  getDefaultGeometry?: () => WindowGeometry | null,
): WindowGeometry {
  const fallback: WindowGeometry = {
    x: Math.max(0, (window.innerWidth - dw) / 2),
    y: Math.max(0, (window.innerHeight - dh) / 2 - 40),
    w: dw,
    h: dh,
  };
  try {
    const custom = getDefaultGeometry?.();
    if (custom) return normalizeWindowGeometry(custom, fallback);
  } catch { /* ignore */ }
  return fallback;
}

function loadGeom(
  id: string,
  dw: number,
  dh: number,
  minW = MIN_W,
  minH = MIN_H,
  getDefaultGeometry?: () => WindowGeometry | null,
  defaultVersion?: number,
): WindowGeometry {
  const fitSmallViewport = Boolean(getDefaultGeometry || defaultVersion !== undefined);
  const computedDefault = resolveDefaultGeometry(dw, dh, getDefaultGeometry);
  try {
    const raw = localStorage.getItem(`rcc_float_${id}`);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      const parsedObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const versionMatches = defaultVersion === undefined || (parsedObj !== null && parsedObj._dv === defaultVersion);
      if (versionMatches) {
        return clampGeomToViewport(
          normalizeWindowGeometry(parsed, computedDefault), minW, minH, fitSmallViewport,
        );
      }
    }
  } catch { /* ignore */ }
  return clampGeomToViewport(computedDefault, minW, minH, fitSmallViewport);
}

function saveGeom(id: string, geom: WindowGeometry, defaultVersion?: number) {
  const payload: StoredWindowGeometry = defaultVersion !== undefined
    ? { ...geom, _dv: defaultVersion }
    : geom;
  try { localStorage.setItem(`rcc_float_${id}`, JSON.stringify(payload)); } catch { /* ignore */ }
}

function fallbackMaximizedGeometry(
  minW: number,
  minH: number,
  fitSmallViewport = false,
): WindowGeometry {
  return geometryFromWorkspace(currentViewportBounds(minW, minH, fitSmallViewport));
}

export function FloatingPanel({
  id,
  title,
  children,
  onClose,
  onMinimize,
  minimized = false,
  zIndex = 2000,
  onFocus,
  onPin,
  pinTooltip,
  onOpenNewWindow,
  openNewWindowTooltip,
  defaultW = 700,
  defaultH = 520,
  minW = MIN_W,
  minH = MIN_H,
  getDefaultGeometry,
  defaultVersion,
  enableMaximize = false,
  isMaximized = false,
  onToggleMaximized,
  getMaximizeBounds,
  maximizeFullViewport = false,
  desktopLayoutCapable = true,
  geometryRequest = null,
  className,
  isMobile: isMobileProp,
  hideTitleBar = false,
  dragHandleSelector,
}: Props) {
  const { t } = useTranslation();
  const isMobile = isMobileProp ?? /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  const canUseDesktopMaximize = enableMaximize && desktopLayoutCapable;
  const isDesktopMaximized = canUseDesktopMaximize && isMaximized;
  const fitSmallViewport = Boolean(getDefaultGeometry || defaultVersion !== undefined);
  const [geom, setGeom] = useState(() => loadGeom(
    id, defaultW, defaultH, minW, minH, getDefaultGeometry, defaultVersion,
  ));
  const [, forceWorkspaceRender] = useState(0);
  const geomRef = useRef(geom);
  geomRef.current = geom;
  const lastAppliedGeometryVersionRef = useRef<number | null>(null);

  useEffect(() => {
    if (shouldPersistGeometry(isDesktopMaximized)) saveGeom(id, geom, defaultVersion);
  }, [id, geom, isDesktopMaximized, defaultVersion]);

  useEffect(() => {
    if (!geometryRequest) return;
    if (lastAppliedGeometryVersionRef.current === geometryRequest.version) return;
    lastAppliedGeometryVersionRef.current = geometryRequest.version;
    setGeom(clampGeomToViewport(geometryRequest.geometry, minW, minH, fitSmallViewport));
  }, [fitSmallViewport, geometryRequest, minH, minW]);
  useEffect(() => {
    const onResize = () => {
      if (isDesktopMaximized) {
        forceWorkspaceRender((n) => n + 1);
        return;
      }
      setGeom((g) => clampGeomToViewport(g, minW, minH, fitSmallViewport));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fitSmallViewport, isDesktopMaximized, minH, minW]);

  // ── Drag ─────────────────────────────────────────────────────────────────
  const panelElRef = useRef<HTMLDivElement | null>(null);
  const activeInteractionCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    activeInteractionCleanupRef.current?.();
    activeInteractionCleanupRef.current = null;
  }, []);

  useEffect(() => {
    if (!minimized) return;
    activeInteractionCleanupRef.current?.();
    activeInteractionCleanupRef.current = null;
    setResizingDir(null);
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active instanceof HTMLElement && panelElRef.current?.contains(active)) {
      active.blur();
    }
  }, [minimized]);

  const clampPos = useCallback((x: number, y: number, w: number, h = geomRef.current.h) => {
    const clamped = clampGeomToViewport({ x, y, w, h }, minW, minH, fitSmallViewport);
    return { x: clamped.x, y: clamped.y };
  }, [fitSmallViewport, minH, minW]);

  const startDrag = useCallback((e: MouseEvent) => {
    if (minimized) return;
    if (isDesktopMaximized) {
      onFocus?.();
      return;
    }
    if ((e.target as HTMLElement).closest('button, input, textarea, [contenteditable], a')) return;
    e.preventDefault();
    activeInteractionCleanupRef.current?.();
    onFocus?.();
    const cancel = startFloatingWindowDrag({
      element: panelElRef.current,
      startX: e.clientX,
      startY: e.clientY,
      origin: geomRef.current,
      clampPos: (x, y, w, h) => clampPos(x, y, w, h),
      onCommit: (x, y) => {
        activeInteractionCleanupRef.current = null;
        setGeom((g) => (g.x === x && g.y === y ? g : { ...g, x, y }));
      },
    });
    activeInteractionCleanupRef.current = cancel;
  }, [isDesktopMaximized, onFocus, clampPos]);

  // ── Resize ───────────────────────────────────────────────────────────────

  // Which edge is being dragged, or null — see resizeHandleClass().
  const [resizingDir, setResizingDir] = useState<ResizeDir | null>(null);

  const onResizeMouseDown = useCallback((dir: ResizeDir) => (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (minimized || isDesktopMaximized) return;
    activeInteractionCleanupRef.current?.();
    onFocus?.();
    setResizingDir(dir);
    const startG = { ...geomRef.current };
    const cancel = startFloatingWindowResize({
      startX: e.clientX,
      startY: e.clientY,
      computeGeometry: (dx, dy) => {
        const bounds = currentViewportBounds(minW, minH, fitSmallViewport);
        const eff = effectiveMinimumSize(bounds, minW, minH, fitSmallViewport);
        let { x, y, w, h } = { ...startG };
        const startRight = startG.x + startG.w;
        const startBottom = startG.y + startG.h;
        if (dir.includes('e')) w = Math.max(eff.minW, startG.w + dx);
        if (dir.includes('s')) h = Math.max(eff.minH, startG.h + dy);
        if (dir.includes('w')) {
          const desiredX = startG.x + dx;
          x = Math.min(desiredX, startRight - eff.minW);
          w = startRight - x;
        }
        if (dir.includes('n')) {
          const desiredY = startG.y + dy;
          y = Math.max(bounds.y, Math.min(desiredY, startBottom - eff.minH));
          h = startBottom - y;
        }
        return clampGeomToViewport({ x, y, w, h }, minW, minH, fitSmallViewport);
      },
      onUpdate: (next) => setGeom(next),
      onEnd: () => {
        activeInteractionCleanupRef.current = null;
        setResizingDir(null);
      },
    });
    activeInteractionCleanupRef.current = cancel;
  }, [fitSmallViewport, isDesktopMaximized, minH, minW, onFocus]);

  const onMaximizeClick = useCallback(() => {
    onFocus?.();
    onToggleMaximized?.();
  }, [onFocus, onToggleMaximized]);

  // Double-click on the window chrome (the visible title bar, or the declared
  // drag handle when the title bar is hidden) toggles the same in-window
  // maximize as the button. It is not browser/OS fullscreen.
  const onChromeDoubleClick = useCallback((event: MouseEvent) => {
    if (!canUseDesktopMaximize || !onToggleMaximized) return;
    if (!isWindowChromeDoubleClickTarget(event.target)) return;
    event.preventDefault();
    onFocus?.();
    onToggleMaximized();
  }, [canUseDesktopMaximize, onFocus, onToggleMaximized]);

  const onPanelDoubleClick = useCallback((event: MouseEvent) => {
    if (!dragHandleSelector) return;
    const target = event.target as Element | null;
    if (!target?.closest?.(dragHandleSelector)) return;
    onChromeDoubleClick(event);
  }, [dragHandleSelector, onChromeDoubleClick]);

  const onPanelMouseDown = useCallback((event: MouseEvent) => {
    if (minimized) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, select, textarea, [role="button"]')) {
      onFocus?.();
      return;
    }
    if (dragHandleSelector && target.closest(dragHandleSelector)) {
      startDrag(event);
      return;
    }
    onFocus?.();
  }, [dragHandleSelector, onFocus, startDrag]);

  // Mobile: fullscreen with title bar
  if (isMobile) {
    const mobileZIndex = resolveMobileFloatingPanelZIndex(zIndex);
    const isCloudDocsShell = id === 'cloud-docs' || Boolean(className?.includes('cloud-docs-floating-panel'));
    return (
      <div
        ref={panelElRef}
        className={['floating-panel', 'is-mobile', minimized ? 'is-minimized' : '', className].filter(Boolean).join(' ')}
        data-testid={`floating-panel-${id}`}
        aria-hidden={minimized ? 'true' : undefined}
        inert={minimized || undefined}
        style={{
          position: 'fixed',
          inset: 0,
          width: isCloudDocsShell ? '100%' : 'var(--imcodes-ui-vw, 100%)',
          height: isCloudDocsShell ? 'var(--vvh, 100%)' : 'var(--vvh, var(--imcodes-ui-dvh))',
          maxHeight: isCloudDocsShell ? 'var(--vvh, 100%)' : 'var(--vvh, var(--imcodes-ui-dvh))',
          boxSizing: 'border-box',
          zIndex: minimized ? -1 : mobileZIndex,
          background: 'var(--chrome-panel, #12161c)',
          display: 'flex',
          flexDirection: 'column',
          ...(minimized ? { visibility: 'hidden' as const, opacity: 0, pointerEvents: 'none' as const } : {}),
        }}
      >
        <div className="floating-panel-safe-area" style={{ height: 'max(var(--sat, 0px), var(--safe-area-inset-top, 0px), env(safe-area-inset-top, 0px))', flexShrink: 0, background: 'var(--chrome-panel, #12161c)' }} />
        {!hideTitleBar && <div className="floating-panel-titlebar" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 10px', minHeight: 28, background: 'var(--chrome-panel-2, #181c22)', borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))', flexShrink: 0 }}>
          <span
            title={title}
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 12,
              lineHeight: 1.2,
              color: 'var(--light-text-muted, #94a3b8)',
              fontWeight: 600,
            }}
          >
            {title}
          </span>
          {onMinimize && (
            <button
              type="button"
              onClick={onMinimize}
              data-testid={`floating-minimize-${id}`}
              title={t('window.minimize')}
              aria-label={t('window.minimize')}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--light-text-muted, #94a3b8)',
                cursor: 'pointer',
                fontSize: 15,
                lineHeight: 1.1,
                padding: '2px 6px',
                minWidth: 28,
                minHeight: 22,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >▾</button>
          )}
          <button
            onClick={onClose}
            title={t('window.close')}
            aria-label={t('window.close')}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--light-text-muted, #94a3b8)',
              cursor: 'pointer',
              fontSize: 15,
              lineHeight: 1.1,
              padding: '2px 6px',
              minWidth: 28,
              minHeight: 22,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >✕</button>
        </div>}
        <div className="floating-panel-content" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <FloatingPanelMinimizedContext.Provider value={minimized}>
            {children}
          </FloatingPanelMinimizedContext.Provider>
        </div>
      </div>
    );
  }

  // Desktop: floating window
  const isFullViewportMaximized = isDesktopMaximized && maximizeFullViewport;
  const displayGeom = isDesktopMaximized && !maximizeFullViewport
    ? geometryFromWorkspace(
      getMaximizeBounds?.() ?? fallbackMaximizedGeometry(minW, minH, fitSmallViewport),
    )
    : geom;
  return (
    <div
      ref={panelElRef}
      className={['floating-panel', minimized ? 'is-minimized' : '', isFullViewportMaximized ? 'is-full-viewport-maximized' : '', resizingDir ? 'is-resizing' : '', className].filter(Boolean).join(' ')}
      data-testid={`floating-panel-${id}`}
      aria-hidden={minimized ? 'true' : undefined}
      inert={minimized || undefined}
      style={{
        position: 'fixed',
        ...(isFullViewportMaximized
          ? {
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              width: '100%',
              height: 'var(--vvh, 100%)',
              maxHeight: 'var(--vvh, 100%)',
            }
          : {
              left: displayGeom.x,
              top: displayGeom.y,
              width: displayGeom.w,
              height: displayGeom.h,
            }),
        zIndex: minimized ? -1 : (isFullViewportMaximized ? Math.max(zIndex, 9990) : zIndex),
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--chrome-panel, #12161c)',
        borderWidth: isFullViewportMaximized ? 0 : isDesktopMaximized ? '2px' : '1px',
        borderStyle: isFullViewportMaximized ? 'none' : 'solid',
        borderColor: isFullViewportMaximized
          ? 'transparent'
          : isDesktopMaximized
            ? 'var(--light-border-strong, rgba(255, 255, 255, 0.36))'
            : 'var(--light-border, rgba(255, 255, 255, 0.16))',
        borderRadius: isFullViewportMaximized ? 0 : 14,
        boxShadow: isFullViewportMaximized
          ? 'none'
          : isDesktopMaximized
            ? 'var(--light-shadow-lg, 0 0 0 1px rgba(255, 255, 255, 0.12), 0 14px 44px rgba(0, 0, 0, 0.56))'
            : 'var(--light-shadow-lg, 0 12px 40px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.05))',
        overflow: 'hidden',
        boxSizing: 'border-box',
        ...(minimized ? { visibility: 'hidden' as const, opacity: 0, pointerEvents: 'none' as const } : {}),
      }}
      // See SubSessionWindow: capture phase so an inner widget that stops
      // propagation cannot make this window unraisable.
      onPointerDownCapture={() => { if (!minimized) onFocus?.(); }}
      onMouseDown={onPanelMouseDown}
      onDblClick={hideTitleBar ? onPanelDoubleClick : undefined}
    >
      {/* Title bar — draggable */}
      {!hideTitleBar && <div
        className="floating-panel-titlebar"
        onMouseDown={startDrag}
        onDblClick={onChromeDoubleClick}
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '6px 12px', background: 'var(--chrome-panel-2, #181c22)', cursor: isDesktopMaximized ? 'default' : 'grab',
          borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))', flexShrink: 0, userSelect: 'none', WebkitUserSelect: 'none',
        }}
      >
        <span
          title={title}
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: 12,
            color: 'var(--light-text-muted, #94a3b8)',
            fontWeight: 600,
          }}
        >
          {title}
        </span>
        {onPin && (
          <button
            onClick={onPin}
            class="subsession-minimize-btn"
            title={pinTooltip ?? t('sidebar.pin_to_sidebar')}
          >📌</button>
        )}
        {onOpenNewWindow && (
          <button
            type="button"
            onClick={onOpenNewWindow}
            class="subsession-minimize-btn"
            data-testid="floating-open-new-window"
            title={openNewWindowTooltip ?? t('cloud_docs.open_new_window')}
            aria-label={openNewWindowTooltip ?? t('cloud_docs.open_new_window')}
          >↗</button>
        )}
        {canUseDesktopMaximize && onToggleMaximized && (
          <DesktopWindowMaximizeButton
            data-testid="floating-maximize-toggle"
            onClick={onMaximizeClick}
            maximized={isDesktopMaximized}
          />
        )}
        <button
          onClick={onMinimize ?? onClose}
          class="subsession-minimize-btn"
          data-testid={`floating-minimize-${id}`}
          title={t('window.minimize')}
          aria-label={t('window.minimize')}
        >▾</button>
        <button
          onClick={onClose}
          class="subsession-close-btn"
          title={t('window.close')}
          aria-label={t('window.close')}
        >×</button>
      </div>}

      {/* Content */}
      <div className="floating-panel-content" style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <FloatingPanelMinimizedContext.Provider value={minimized}>
          {children}
        </FloatingPanelMinimizedContext.Provider>
      </div>

      {/* Resize handles */}
      {!isDesktopMaximized && (
        <>
          <div className="resize-handle-layer" aria-hidden="true">
            {RESIZE_DIRS.map((dir) => (
              <div
                key={dir}
                data-testid={`floating-resize-${dir}`}
                className={resizeHandleClass(dir, resizingDir)}
                {...resizeHandleHoverEvents}
                onMouseDown={onResizeMouseDown(dir)}
              />
            ))}
          </div>
          {!dragHandleSelector && (
            <div
              data-testid="floating-bottom-drag"
              onMouseDown={startDrag}
              style={{ position: 'absolute', left: 24, right: 24, bottom: RESIZE_EDGE_PX, height: 14, cursor: 'grab', zIndex: 2 }}
            />
          )}
        </>
      )}
    </div>
  );
}
