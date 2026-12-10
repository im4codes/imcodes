import { useState, useRef, useEffect, useMemo, useCallback } from 'preact/hooks';
import { memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type { SessionInfo } from '../types.js';
import { useSyncedPreference } from '../hooks/useSyncedPreference.js';
import { formatLabel } from '../format-label.js';
import { getAgentBadgeConfig } from '../agent-display.js';
import { SessionActionMenuIcon } from './SessionActionMenuIcon.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { isWorkingSessionState } from '@shared/session-activity-types.js';
import { recordPerfRender } from '../perf-render-debug.js';
import { appendMissingOrderIds, reorderOrderIdsPreservingHidden, sameOrderIds } from '../server-order.js';
import { readLegacyTabOrder, sortSessionsByTabOrder } from '../keyboard-shortcuts.js';
import { triggerHaptic } from '../util/haptics.js';

interface Props {
  sessions: SessionInfo[];
  activeSession: string | null;
  connected?: boolean;
  latencyMs?: number | null;
  /** Set of session names that just went idle — shows pulse alert on that tab */
  idleAlerts?: Set<string>;
  /** Set of sub-session labels participating in active P2P discussions. */
  p2pSessionLabels?: Set<string>;
  onAlertDismiss?: (sessionName: string) => void;
  onSelect: (name: string) => void;
  onNewSession?: () => void;
  onStopProject: (project: string) => void;
  /** Whole-project stop is owner/server-share authority, never tab-share authority. */
  canStopProject?: boolean;
  onRestartProject: (project: string, fresh?: boolean) => void;
  onCloneSession?: (session: SessionInfo) => void;
  canCloneSession?: (session: SessionInfo) => boolean;
  onOpenSessionSettings?: (session: SessionInfo) => void;
  onShareSession?: (session: SessionInfo) => void;
  /** When set to a session name, triggers inline rename */
  renameRequest?: string | null;
  onRenameHandled?: () => void;
  /** Called when user commits a rename — updates session label in D1 */
  onRenameSession?: (sessionName: string, nextLabel: string | null) => void;
  /** True once sessions have been loaded (from API or WS) */
  sessionsLoaded?: boolean;
  /** Pinned session names (lifted to app.tsx so Stop guards can read it) */
  pinned: Set<string>;
  /** Setter for the pinned array (server-synced via useSyncedPreference) */
  setPinnedArr: (value: string[] | ((prev: string[]) => string[])) => void;
  /** Optional lifted tab order array (synced via useSyncedPreference in app.tsx). */
  tabOrder?: string[];
  /** Optional setter for lifted tab order. */
  setTabOrder?: (value: string[] | ((prev: string[]) => string[])) => void;
  /** Whether lifted tabOrder has finished hydrating from the server. */
  tabOrderHydrated?: boolean;
}

interface CtxMenu { x: number; y: number; session: SessionInfo }

const TAB_LONG_PRESS_MS = 520;
const TAB_LONG_PRESS_MOVE_CANCEL_PX = 10;
const TAB_MOUSE_CLICK_MOVE_CANCEL_PX = 6;

interface LongPressState {
  timer: number;
  pointerId: number;
  startX: number;
  startY: number;
}

interface TouchPressState {
  sessionName: string;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  longPressTriggered: boolean;
}

interface MousePressState {
  sessionName: string;
  startX: number;
  startY: number;
}

type ControlledTabsProps = Omit<Props, 'tabOrder' | 'setTabOrder' | 'tabOrderHydrated'> & {
  tabOrder: string[];
  setTabOrder: (value: string[] | ((prev: string[]) => string[])) => void;
  tabOrderHydrated: boolean;
};

function SessionTabsControlled({ sessions, activeSession, idleAlerts, p2pSessionLabels, onAlertDismiss, onSelect, onNewSession, onStopProject, canStopProject = true, onRestartProject, onCloneSession, canCloneSession: canCloneSessionProp, onOpenSessionSettings, onShareSession, renameRequest, onRenameHandled, onRenameSession, sessionsLoaded, pinned, setPinnedArr, tabOrder, setTabOrder, tabOrderHydrated }: ControlledTabsProps) {
  recordPerfRender('SessionTabs');
  const { t } = useTranslation();
  const [ctx, setCtx] = useState<CtxMenu | null>(null);
  const [stopConfirmProject, setStopConfirmProject] = useState<string | null>(null);
  const [stopConfirmLevel, setStopConfirmLevel] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameVal, setRenameVal] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const longPressRef = useRef<LongPressState | null>(null);
  const touchPressRef = useRef<TouchPressState | null>(null);
  const mousePressRef = useRef<MousePressState | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressNextClickResetRef = useRef<number | null>(null);
  const viewedActiveIdleAlertsRef = useRef<Set<string>>(new Set());
  const prevActiveSessionRef = useRef<string | null>(activeSession);

  // Drag state
  const dragIdx = useRef<number | null>(null);
  const dragName = useRef<string | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // Merge visible sessions with persisted order without mutating entries belonging
  // to other servers or currently offline views.
  const orderedSessions = useMemo(
    () => sortSessionsByTabOrder(sessions, tabOrder, pinned),
    [sessions, tabOrder, pinned],
  );

  // Append newly discovered session names only once both sessions and the
  // synced tab_order preference are hydrated. Never strip entries from other
  // servers/views and never rewrite order simply because pinned tabs group first.
  useEffect(() => {
    if (!sessionsLoaded || !tabOrderHydrated || sessions.length === 0) return;
    const visibleNames = sessions.map((s) => s.name);
    const nextOrder = appendMissingOrderIds(visibleNames, tabOrder);
    if (sameOrderIds(nextOrder, tabOrder)) return;
    setTabOrder((prev) => {
      const merged = appendMissingOrderIds(visibleNames, prev);
      return sameOrderIds(merged, prev) ? prev : merged;
    });
  }, [sessions, sessionsLoaded, tabOrder, tabOrderHydrated, setTabOrder]);

  useEffect(() => {
    const prevActive = prevActiveSessionRef.current;
    prevActiveSessionRef.current = activeSession;
    if (prevActive && prevActive !== activeSession && idleAlerts?.has(prevActive)) {
      onAlertDismiss?.(prevActive);
    }
    if (activeSession && prevActive !== activeSession && idleAlerts?.has(activeSession)) {
      onAlertDismiss?.(activeSession);
    }
  }, [activeSession, idleAlerts, onAlertDismiss]);

  useEffect(() => {
    if (!ctx) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setCtx(null);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [ctx]);

  useEffect(() => {
    if (renaming) setTimeout(() => renameRef.current?.select(), 0);
  }, [renaming]);

  const clearLongPress = useCallback(() => {
    const state = longPressRef.current;
    if (!state) return;
    window.clearTimeout(state.timer);
    longPressRef.current = null;
  }, []);

  const suppressNextSyntheticClick = useCallback((resetAfterMs = 800) => {
    suppressNextClickRef.current = true;
    if (suppressNextClickResetRef.current !== null) {
      window.clearTimeout(suppressNextClickResetRef.current);
    }
    suppressNextClickResetRef.current = window.setTimeout(() => {
      suppressNextClickRef.current = false;
      suppressNextClickResetRef.current = null;
    }, resetAfterMs);
  }, []);

  useEffect(() => () => {
    clearLongPress();
    touchPressRef.current = null;
    mousePressRef.current = null;
    if (suppressNextClickResetRef.current !== null) {
      window.clearTimeout(suppressNextClickResetRef.current);
      suppressNextClickResetRef.current = null;
    }
  }, [clearLongPress]);

  useEffect(() => {
    if (!activeSession) return;
    const frame = requestAnimationFrame(() => {
      const tabBar = tabBarRef.current;
      const activeTab = tabBar?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
      if (!tabBar || !activeTab) return;
      // User report (image: ce683be95d350b6cda6852eae74bb320.png — "怎么往左偏这么多!"):
      // Element.scrollIntoView() walks the entire ancestor scroll chain and
      // scrolls EVERY scrollable ancestor — which on mobile included
      // `.chat-main` / the document, dragging the whole chat layout left.
      // Roll our own: only mutate this tab-bar's scrollLeft, never anything
      // outside it.
      const tabRect = activeTab.getBoundingClientRect();
      const barRect = tabBar.getBoundingClientRect();
      const desiredCenter = tabBar.scrollLeft + (tabRect.left - barRect.left)
        - (barRect.width / 2 - tabRect.width / 2);
      const maxScroll = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
      const target = Math.max(0, Math.min(desiredCenter, maxScroll));
      if (Math.abs(target - tabBar.scrollLeft) > 0.5) {
        tabBar.scrollLeft = target;
      }
    });
    return () => cancelAnimationFrame(frame);
  // Session activity updates replace the session objects frequently, but do
  // not affect which tab should be scrolled into view. Re-running this DOM
  // measurement for every status frame creates a cross-window layout pass;
  // only the active tab or tab-count change can require it.
  }, [activeSession, orderedSessions.length]);

  // Mouse-wheel → horizontal scroll for the tab bar. On Windows/Linux a plain
  // mouse wheel only emits vertical `deltaY`, and the browser will NOT translate
  // that into horizontal scroll for an `overflow-x` container — so when tabs
  // overflow the bar they're unreachable without a horizontal scroll device.
  // Translate vertical wheel intent into `scrollLeft` here. Registered as a
  // NON-passive listener so `preventDefault()` actually suppresses the page
  // from scrolling vertically instead. Trackpads (which already emit `deltaX`)
  // keep working — we pick whichever axis has the larger magnitude.
  useEffect(() => {
    const tabBar = tabBarRef.current;
    if (!tabBar) return;
    const onWheel = (event: WheelEvent) => {
      // Respect an explicit horizontal gesture (trackpad / shift+wheel) by
      // using whichever axis the user actually moved more.
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (delta === 0) return;
      const maxScroll = tabBar.scrollWidth - tabBar.clientWidth;
      if (maxScroll <= 0) return; // nothing overflowing — let the page scroll
      const atStart = tabBar.scrollLeft <= 0;
      const atEnd = tabBar.scrollLeft >= maxScroll - 0.5;
      // Don't trap the wheel at the edges — let the page scroll past the bar.
      if ((delta < 0 && atStart) || (delta > 0 && atEnd)) return;
      event.preventDefault();
      tabBar.scrollLeft += delta;
    };
    tabBar.addEventListener('wheel', onWheel, { passive: false });
    return () => tabBar.removeEventListener('wheel', onWheel);
  }, []);

  // External rename trigger (from ⋯ menu in SessionControls)
  useEffect(() => {
    if (!renameRequest) return;
    const session = sessions.find((s) => s.name === renameRequest);
    if (session) startRename(session);
    onRenameHandled?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameRequest]);

  const getLabel = (s: SessionInfo) => {
    if (s.label) return formatLabel(s.label);
    return s.role === 'brain' ? s.project : `W${s.name.split('_w')[1] ?? '?'}`;
  };

  const agentBadge = (agentType: string) => {
    const badge = getAgentBadgeConfig(agentType);
    if (!badge) return null;
    return <span class="agent-badge" aria-hidden="true" style={{ background: badge.color }}>{badge.label}</span>;
  };

  const openCtxAt = useCallback((x: number, y: number, session: SessionInfo) => {
    setCtx({ x, y, session });
  }, []);

  const openCtx = useCallback((e: MouseEvent, session: SessionInfo) => {
    e.preventDefault();
    openCtxAt(e.clientX, e.clientY, session);
  }, [openCtxAt]);

  const selectTab = useCallback((name: string) => {
    onSelect(name);
    if (idleAlerts?.has(name)) onAlertDismiss?.(name);
  }, [idleAlerts, onAlertDismiss, onSelect]);

  const onTabPointerDown = useCallback((e: PointerEvent, session: SessionInfo) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    if (e.pointerType === 'mouse') return;
    clearLongPress();

    const target = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    try { target.setPointerCapture?.(pointerId); } catch { /* best-effort on older WebViews */ }

    touchPressRef.current = {
      sessionName: session.name,
      pointerId,
      startX,
      startY,
      moved: false,
      longPressTriggered: false,
    };
    longPressRef.current = {
      pointerId,
      startX,
      startY,
      timer: window.setTimeout(() => {
        if (touchPressRef.current?.pointerId === pointerId) {
          touchPressRef.current.longPressTriggered = true;
        }
        longPressRef.current = null;
        suppressNextSyntheticClick();
        try { target.releasePointerCapture?.(pointerId); } catch { /* best-effort on older WebViews */ }
        openCtxAt(startX, startY, session);
        triggerHaptic('medium', 20);
      }, TAB_LONG_PRESS_MS),
    };
  }, [clearLongPress, openCtxAt, suppressNextSyntheticClick]);

  const onTabPointerMove = useCallback((e: PointerEvent) => {
    const touchState = touchPressRef.current;
    if (touchState && touchState.pointerId === e.pointerId) {
      const dx = e.clientX - touchState.startX;
      const dy = e.clientY - touchState.startY;
      if (Math.hypot(dx, dy) > TAB_LONG_PRESS_MOVE_CANCEL_PX) touchState.moved = true;
    }
    const state = longPressRef.current;
    if (state && state.pointerId === e.pointerId) {
      const dx = e.clientX - state.startX;
      const dy = e.clientY - state.startY;
      if (Math.hypot(dx, dy) > TAB_LONG_PRESS_MOVE_CANCEL_PX) clearLongPress();
    }
  }, [clearLongPress]);

  const onTabPointerUp = useCallback((e: PointerEvent) => {
    const state = longPressRef.current;
    if (state && state.pointerId === e.pointerId) clearLongPress();
    const touchState = touchPressRef.current;
    if (!touchState || touchState.pointerId !== e.pointerId) return;
    touchPressRef.current = null;
    try { (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId); } catch { /* best-effort on older WebViews */ }

    const dx = e.clientX - touchState.startX;
    const dy = e.clientY - touchState.startY;
    const movedOnRelease = Math.hypot(dx, dy) > TAB_LONG_PRESS_MOVE_CANCEL_PX;
    if (touchState.moved || movedOnRelease || touchState.longPressTriggered) return;

    suppressNextSyntheticClick(180);
    selectTab(touchState.sessionName);
  }, [clearLongPress, selectTab, suppressNextSyntheticClick]);

  const onTabPointerCancel = useCallback((e: PointerEvent) => {
    const state = longPressRef.current;
    if (state && state.pointerId === e.pointerId) clearLongPress();
    const touchState = touchPressRef.current;
    if (touchState?.pointerId === e.pointerId) touchPressRef.current = null;
    try { (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId); } catch { /* best-effort on older WebViews */ }
  }, [clearLongPress]);

  const onTabMouseDown = useCallback((e: MouseEvent, session: SessionInfo) => {
    if (e.button !== 0) return;
    mousePressRef.current = {
      sessionName: session.name,
      startX: e.clientX,
      startY: e.clientY,
    };
  }, []);

  const onTabMouseMove = useCallback((e: MouseEvent) => {
    const mouseState = mousePressRef.current;
    if (!mouseState) return;
    const dx = e.clientX - mouseState.startX;
    const dy = e.clientY - mouseState.startY;
    if (Math.hypot(dx, dy) > TAB_MOUSE_CLICK_MOVE_CANCEL_PX) {
      mousePressRef.current = null;
    }
  }, []);

  const onTabMouseEnd = useCallback((e: MouseEvent) => {
    const mouseState = mousePressRef.current;
    if (!mouseState) return;
    mousePressRef.current = null;
    if (suppressNextClickRef.current) return;
    const dx = e.clientX - mouseState.startX;
    const dy = e.clientY - mouseState.startY;
    if (Math.hypot(dx, dy) > TAB_MOUSE_CLICK_MOVE_CANCEL_PX) return;
    suppressNextSyntheticClick(180);
    selectTab(mouseState.sessionName);
  }, [selectTab, suppressNextSyntheticClick]);

  const startRename = (s: SessionInfo) => {
    setCtx(null);
    setRenameVal(s.label ?? '');
    setRenaming(s.name);
  };

  const commitRename = () => {
    if (!renaming) return;
    const trimmed = (renameRef.current?.value ?? renameVal).trim();
    onRenameSession?.(renaming, trimmed || null);
    setRenaming(null);
  };

  const togglePin = useCallback((name: string) => {
    setPinnedArr((prev) => {
      const set = new Set(prev);
      if (set.has(name)) set.delete(name); else set.add(name);
      return [...set];
    });
    setCtx(null);
  }, [setPinnedArr]);

  // Drag handlers — reorder only within the same group (pinned or unpinned),
  // surgically moving the dragged name inside persisted tab_order so other
  // servers' IDs and unrelated/pinned entries keep their exact slots.
  const onDragStart = useCallback((e: DragEvent, idx: number) => {
    mousePressRef.current = null;
    dragIdx.current = idx;
    dragName.current = orderedSessions[idx]?.name ?? null;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(idx));
    }
    (e.currentTarget as HTMLElement).classList.add('tab-dragging');
  }, [orderedSessions]);

  const onDragEnd = useCallback((e: DragEvent) => {
    dragIdx.current = null;
    dragName.current = null;
    setDragOverIdx(null);
    (e.currentTarget as HTMLElement).classList.remove('tab-dragging');
  }, []);

  const onDragOver = useCallback((e: DragEvent, idx: number) => {
    e.preventDefault();
    const fromName = dragName.current ?? (dragIdx.current !== null ? orderedSessions[dragIdx.current]?.name ?? null : null);
    const toName = orderedSessions[idx]?.name ?? null;
    if (!fromName || !toName) return;
    // Only allow drag within the same group.
    if (pinned.has(fromName) !== pinned.has(toName)) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      return;
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    setDragOverIdx(idx);
  }, [pinned, orderedSessions]);

  const onDrop = useCallback((e: DragEvent, dropIdx: number) => {
    e.preventDefault();
    const fallbackIdx = dragIdx.current;
    const capturedName = dragName.current;
    setDragOverIdx(null);
    dragIdx.current = null;
    dragName.current = null;

    const fromName = capturedName ?? (fallbackIdx !== null ? orderedSessions[fallbackIdx]?.name ?? null : null);
    const toName = orderedSessions[dropIdx]?.name ?? null;
    if (!fromName || !toName || fromName === toName) return;

    const currentFromIdx = orderedSessions.findIndex((s) => s.name === fromName);
    if (currentFromIdx === -1 || currentFromIdx === dropIdx) return;

    // Enforce same-group constraint without mutating tab_order.
    if (pinned.has(fromName) !== pinned.has(toName)) return;

    const visibleNames = orderedSessions.map((s) => s.name);
    const insertAfter = currentFromIdx < dropIdx;
    setTabOrder((prev) => {
      const next = reorderOrderIdsPreservingHidden(prev, visibleNames, fromName, toName, insertAfter);
      return sameOrderIds(next, prev) ? prev : next;
    });
  }, [orderedSessions, pinned, setTabOrder]);

  const menuX = ctx ? Math.min(ctx.x, window.innerWidth - 160) : 0;
  const menuY = ctx ? Math.min(ctx.y, window.innerHeight - 260) : 0;

  return (
    <div ref={tabBarRef} class="tab-bar" role="tablist">
      {sessions.length === 0 && sessionsLoaded && (
        <span class="tab-empty">No active sessions</span>
      )}

      {orderedSessions.map((s, idx) => {
        const isActive = s.name === activeSession;
        const isBrain = s.role === 'brain';
        const isPinned = pinned.has(s.name);
        const alertInProp = s.state === 'idle' && (idleAlerts?.has(s.name) ?? false);
        if (!alertInProp) {
          viewedActiveIdleAlertsRef.current.delete(s.name);
        } else if (isActive) {
          viewedActiveIdleAlertsRef.current.add(s.name);
        }
        // A completion pulse is meaningful only while the session is still idle
        // and has not already been viewed as active. Suppressing stale alerts on
        // deactivation avoids switching `.tab.alert.active` -> `.tab.alert` and
        // replaying the 6-blink red flash when leaving an already-stopped tab.
        const hasAlert = alertInProp && (isActive || !viewedActiveIdleAlertsRef.current.has(s.name));
        const stateClass = isWorkingSessionState(s.state) ? 'busy' : s.state === 'idle' ? 'idle' : '';
        const classes = ['tab', isBrain ? 'brain' : '', s.incognito ? 'incognito' : '', isActive ? 'active' : '', stateClass, hasAlert ? 'alert' : '', isPinned ? 'pinned' : ''].filter(Boolean).join(' ');
        const isDragOver = dragOverIdx === idx;

        return (
          <div
            key={s.name}
            class={`tab-wrap${isDragOver ? ' tab-drop-target' : ''}`}
            draggable
            onDragStart={(e) => onDragStart(e as DragEvent, idx)}
            onDragEnd={(e) => onDragEnd(e as DragEvent)}
            onDragOver={(e) => onDragOver(e as DragEvent, idx)}
            onDrop={(e) => onDrop(e as DragEvent, idx)}
          >
            {renaming === s.name ? (
              <input
                ref={renameRef}
                class="tab-rename-input"
                autoFocus
                value={renameVal}
                onInput={(e) => setRenameVal((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
                  if (e.key === 'Escape') setRenaming(null);
                }}
                onBlurCapture={commitRename}
                onBlur={commitRename}
                onFocusOut={commitRename}
              />
            ) : (
              <button
                class={classes}
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  if (suppressNextClickRef.current) {
                    suppressNextClickRef.current = false;
                    if (suppressNextClickResetRef.current !== null) {
                      window.clearTimeout(suppressNextClickResetRef.current);
                      suppressNextClickResetRef.current = null;
                    }
                    return;
                  }
                  selectTab(s.name);
                }}
                onContextMenu={(e) => openCtx(e, s)}
                onPointerDown={(e) => onTabPointerDown(e as PointerEvent, s)}
                onPointerMove={(e) => onTabPointerMove(e as PointerEvent)}
                onPointerUp={(e) => onTabPointerUp(e as PointerEvent)}
                onPointerCancel={(e) => onTabPointerCancel(e as PointerEvent)}
                onPointerLeave={(e) => onTabPointerCancel(e as PointerEvent)}
                onMouseDown={(e) => onTabMouseDown(e as MouseEvent, s)}
                onMouseMove={(e) => onTabMouseMove(e as MouseEvent)}
                onMouseUp={(e) => onTabMouseEnd(e as MouseEvent)}
                onMouseLeave={(e) => onTabMouseEnd(e as MouseEvent)}
                title={`${s.agentType}${s.agentVersion ? ` ${s.agentVersion}` : ''} — ${s.state}${isPinned ? ' (pinned)' : ''}`}
              >
                <span class="tab-top-left-badges">
                  <sup
                    class="session-tab-seq"
                    data-testid={`session-tab-seq-${s.name}`}
                    aria-hidden="true"
                  >
                    {idx + 1}
                  </sup>
                  {agentBadge(s.agentType)}
                  <SharedStateIndicator state={s.sharedState} compact iconOnly />
                </span>
                {isPinned && <span class="tab-pin" aria-hidden="true">📌</span>}
                {getLabel(s)}
                {s.state === 'error' && (
                  <span
                    class="tab-session-error"
                    role="img"
                    aria-label={s.error ?? t('session.state_error')}
                    title={s.error ?? t('session.state_error')}
                  >
                    ⚠️
                  </span>
                )}
                {p2pSessionLabels?.has(s.name) && <span class="p2p-tag">{t('session.p2p_tag')}</span>}
                {/* tool call indicator removed — too flashy */}
              </button>
            )}
          </div>
        );
      })}

      {onNewSession && (
        <button class="tab-add-btn" onClick={onNewSession} title={t('session.new_btn', 'New session')}>＋</button>
      )}

      {ctx && (() => {
        // Pinned tabs can't be stopped — user must unpin first. Check both the
        // right-clicked session and any sibling sessions of the same project,
        // since `Stop` terminates the whole project (all its tmux processes).
        const projectHasPinned = sessions.some((s) => s.project === ctx.session.project && pinned.has(s.name));
        const canCloneSession = ctx.session.role === 'brain'
          && !ctx.session.name.startsWith('deck_sub_')
          && ctx.session.userCreated !== false
          && (!canCloneSessionProp || canCloneSessionProp(ctx.session));
        return (
        <div ref={menuRef} class="tab-context-menu" style={{ left: menuX, top: menuY }}>
          <button class="menu-item session-action-menu-item" onClick={() => togglePin(ctx.session.name)}>
            <SessionActionMenuIcon kind={pinned.has(ctx.session.name) ? 'unpin' : 'pin'} />
            <span class="session-action-menu-label">{pinned.has(ctx.session.name) ? t('session.unpin_plain', 'Unpin') : t('session.pin_plain', 'Pin')}</span>
          </button>
          <div class="menu-divider" />
          <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctx.session.project); setCtx(null); }}>
            <SessionActionMenuIcon kind="restart" />
            <span class="session-action-menu-label">{t('session.restart_plain', 'Restart')}</span>
          </button>
          <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctx.session.project, true); setCtx(null); }}>
            <SessionActionMenuIcon kind="new" />
            <span class="session-action-menu-label">{t('session.start_fresh', 'Start fresh')}</span>
          </button>
          <button class="menu-item session-action-menu-item" onClick={() => startRename(ctx.session)}>
            <SessionActionMenuIcon kind="rename" />
            <span class="session-action-menu-label">{t('session.rename_plain', 'Rename')}</span>
          </button>
          {onOpenSessionSettings && (
            <button class="menu-item session-action-menu-item" onClick={() => { onOpenSessionSettings(ctx.session); setCtx(null); }}>
              <SessionActionMenuIcon kind="settings" />
              <span class="session-action-menu-label">{t('session.settings', 'Settings')}</span>
            </button>
          )}
          {onCloneSession && canCloneSession && (
            <button class="menu-item session-action-menu-item" onClick={() => { onCloneSession(ctx.session); setCtx(null); }}>
              <SessionActionMenuIcon kind="clone" />
              <span class="session-action-menu-label">{t('session.clone.menu', 'Copy session')}</span>
            </button>
          )}
          {onShareSession && (
            <button class="menu-item session-action-menu-item" onClick={() => { onShareSession(ctx.session); setCtx(null); }}>
              <SessionActionMenuIcon kind="share" />
              <span class="session-action-menu-label">{t('share.menu.shareTab')}</span>
            </button>
          )}
          {canStopProject && (
            <>
              <div class="menu-divider" />
              <button
                class="menu-item session-action-menu-item menu-item-danger"
                disabled={projectHasPinned}
                title={projectHasPinned ? t('session.unpin_to_stop') : undefined}
                onClick={() => {
                  if (projectHasPinned) return;
                  setStopConfirmProject(ctx.session.project);
                  setStopConfirmLevel(0);
                  setCtx(null);
                }}
              >
                <SessionActionMenuIcon kind={projectHasPinned ? 'unpin' : 'stop'} />
                <span class="session-action-menu-label">{projectHasPinned ? t('session.unpin_to_stop') : t('session.stop_plain', 'Stop')}</span>
              </button>
            </>
          )}
        </div>
        );
      })()}
      {stopConfirmProject && (
        <div class="ask-dialog-overlay" onClick={() => { setStopConfirmProject(null); setStopConfirmLevel(0); }}>
          <div class="ask-dialog stop-session-dialog" onClick={(e) => e.stopPropagation()}>
            <div class="stop-session-dialog-icon">⚠</div>
            <div class="stop-session-dialog-title">{t('session.stop_main_title', 'Stop main session?')}</div>
            <div class="stop-session-dialog-body">
              {t(
                'session.stop_main_body',
                '{{project}} is a main session. Stopping it will terminate all its tmux processes. This cannot be undone.',
                { project: stopConfirmProject },
              )}
            </div>
            <div class="ask-actions">
              <button class="ask-btn-cancel" onClick={() => { setStopConfirmProject(null); setStopConfirmLevel(0); }}>{t('common.cancel', 'Cancel')}</button>
              <button
                class={`ask-btn-submit stop-session-confirm-btn${stopConfirmLevel >= 1 ? ' menu-item-danger' : ''}`}
                onClick={() => {
                  if (stopConfirmLevel < 2) {
                    setStopConfirmLevel((n) => n + 1);
                    return;
                  }
                  onStopProject(stopConfirmProject);
                  setStopConfirmProject(null);
                  setStopConfirmLevel(0);
                }}
              >
                {stopConfirmLevel >= 2 ? t('session.really_stop_project', '⚠ REALLY stop {{project}}?', { project: stopConfirmProject })
                  : stopConfirmLevel === 1 ? t('session.confirm_stop', 'Confirm stop?')
                  : t('session.stop_session', 'Stop session')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function sameTabSessions(a: SessionInfo[], b: SessionInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left.name !== right.name
      || left.project !== right.project
      || left.role !== right.role
      || left.state !== right.state
      || left.label !== right.label
      || left.agentType !== right.agentType
      || left.runtimeType !== right.runtimeType
      || left.sharedState?.effectiveRole !== right.sharedState?.effectiveRole
      || left.sharedState?.status !== right.sharedState?.status
      || left.sharedState?.targetKind !== right.sharedState?.targetKind
      || !!left.incognito !== !!right.incognito) return false;
  }
  return true;
}

function SessionTabsWithOwnPref(props: Props) {
  const [tabOrder, setTabOrder, tabOrderHydrated] = useSyncedPreference<string[]>(
    'tab_order',
    readLegacyTabOrder(),
    0,
  );
  return (
    <SessionTabsControlled
      {...props}
      tabOrder={tabOrder}
      setTabOrder={setTabOrder}
      tabOrderHydrated={tabOrderHydrated}
    />
  );
}

function SessionTabsImpl(props: Props) {
  if (props.tabOrder !== undefined && props.setTabOrder !== undefined) {
    return (
      <SessionTabsControlled
        {...props}
        tabOrder={props.tabOrder}
        setTabOrder={props.setTabOrder}
        tabOrderHydrated={props.tabOrderHydrated ?? true}
      />
    );
  }
  return <SessionTabsWithOwnPref {...props} />;
}

export const SessionTabs = memo(SessionTabsImpl, (prev, next) => (
  sameTabSessions(prev.sessions, next.sessions)
  && prev.activeSession === next.activeSession
  && prev.connected === next.connected
  && prev.latencyMs === next.latencyMs
  && prev.idleAlerts === next.idleAlerts
  && prev.p2pSessionLabels === next.p2pSessionLabels
  && prev.canStopProject === next.canStopProject
  && prev.canCloneSession === next.canCloneSession
  && prev.renameRequest === next.renameRequest
  && prev.sessionsLoaded === next.sessionsLoaded
  && prev.pinned === next.pinned
  && prev.setPinnedArr === next.setPinnedArr
  && prev.tabOrder === next.tabOrder
  && prev.tabOrderHydrated === next.tabOrderHydrated
));
