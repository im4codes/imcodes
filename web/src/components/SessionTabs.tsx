import { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback } from 'preact/hooks';
import { isNavDebugEnabled, recordNavDebug } from '../nav-debug.js';
import { memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type { SessionInfo } from '../types.js';
import { useSyncedPreference } from '../hooks/useSyncedPreference.js';
import { formatLabel } from '../format-label.js';
import { getAgentBadgeConfig } from '../agent-display.js';
import { SessionActionMenuIcon } from './SessionActionMenuIcon.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { canSharedActorManageServer } from '../tab-sharing-ui.js';
import { formatImcodesSendCommand } from '@shared/imcodes-send.js';
import { copyToClipboard } from '../util/clipboard.js';
import { isWorkingSessionState } from '@shared/session-activity-types.js';
import { recordPerfRender } from '../perf-render-debug.js';
import { appendMissingOrderIds, reorderOrderIdsPreservingHidden, sameOrderIds } from '../server-order.js';
import { readLegacyTabOrder, sortSessionsByTabOrder } from '../keyboard-shortcuts.js';
import { triggerHaptic } from '../util/haptics.js';
import {
  getMobileSwipePreviewTab,
  isMobileSwipePreviewActive,
  subscribeMobileSwipePreviewTab,
  type MobileSwipePreviewTabState,
} from '../mobile-swipe-tab-preview.js';
import {
  formatWorkspaceAggregateServerBadge,
  hasWorkspaceAggregateItem,
  resolveWorkspaceAggregateServerColors,
  type ResolvedWorkspaceAggregateTab,
  type WorkspaceAggregateItem,
  type WorkspaceAggregateItemInput,
} from '../workspace-aggregate.js';

export interface WorkspaceAggregateTabsProps {
  tabs: ResolvedWorkspaceAggregateTab[];
  activeServerId: string | null;
  activeRelayUrl?: string | null;
  onSelectTab: (tab: ResolvedWorkspaceAggregateTab) => void;
  onReorder: (fromTabId: string, toTabId: string, insertAfter: boolean) => void;
  onRemoveTab: (tab: ResolvedWorkspaceAggregateTab) => void;
  onJumpToServer: (tab: ResolvedWorkspaceAggregateTab) => void;
  onOpenPicker: () => void;
}

function formatRelayBadgeHost(relayUrl?: string, relayLabel?: string): string {
  const trimmedLabel = relayLabel?.trim();
  if (trimmedLabel) return trimmedLabel;
  if (!relayUrl) return '';
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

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
  onSuccessToast?: (message: string) => void;
  onErrorToast?: (message: string) => void;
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
  /** Aggregate Workspace mode props when viewing cross-server pinned main sessions. */
  workspaceAggregateMode?: WorkspaceAggregateTabsProps | null;
  /** Current real server ID/name and synced items for normal-mode context menu add/remove toggle. */
  workspaceAggregateServerId?: string | null;
  workspaceAggregateServerName?: string | null;
  workspaceAggregateItems?: readonly WorkspaceAggregateItem[];
  onToggleWorkspaceAggregate?: (input: WorkspaceAggregateItemInput) => void;
}

interface CtxMenu {
  x: number;
  y: number;
  sessionName: string;
  aggregateTabId?: string;
}

interface RenderTabItem {
  tabKey: string;
  session: SessionInfo;
  aggregateTab?: ResolvedWorkspaceAggregateTab;
}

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

interface PointerDragState {
  sessionName: string;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  cancelled: boolean;
}

type SuppressClickReason = 'touch' | 'mouse';

// Module-level so synthetic compatibility mouse/click suppression and tab-bar
// scroll restoration survive <SessionTabs> remounts triggered by the parent
// layout's `key={selectedServerId ?? ''}` on cross-server switches.
const COMPAT_CLICK_RADIUS_PX = 24;
let nextTabBarInstanceId = 0;
interface SharedSuppressClickState {
  reason: SuppressClickReason;
  until: number;
  x: number;
  y: number;
  altX?: number;
  altY?: number;
  instanceId: number;
}
let sharedSuppressClick: SharedSuppressClickState | null = null;
const MAX_TAB_BAR_SCROLL_SCOPES = 32;
const sharedTabBarScrollByScope = new Map<string, number>();

function getEventFiresTouch(e: Event): boolean {
  return (e as Event & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities?.firesTouchEvents === true;
}

function isNearPoint(cx: number, cy: number, px: number, py: number): boolean {
  return Math.hypot(cx - px, cy - py) <= COMPAT_CLICK_RADIUS_PX;
}

function getActiveSuppressClickState(): SharedSuppressClickState | null {
  if (!sharedSuppressClick) return null;
  if (Date.now() >= sharedSuppressClick.until) {
    sharedSuppressClick = null;
    return null;
  }
  return sharedSuppressClick;
}

function setSharedSuppressClick(
  reason: SuppressClickReason,
  durationMs: number,
  instanceId: number,
  coords?: { x: number; y: number; altX?: number; altY?: number },
): void {
  sharedSuppressClick = {
    reason,
    until: Date.now() + durationMs,
    x: coords?.x ?? 0,
    y: coords?.y ?? 0,
    instanceId,
    ...(coords?.altX !== undefined && coords?.altY !== undefined ? { altX: coords.altX, altY: coords.altY } : {}),
  };
}

function clearSharedSuppressClick(): void {
  sharedSuppressClick = null;
}

function shouldSuppressCompatMouseEvent(
  e: MouseEvent,
  phase: 'mousedown' | 'mouseup' | 'click',
  instanceId: number,
): SuppressClickReason | null {
  const state = getActiveSuppressClickState();
  if (!state) return null;
  const sameInstance = state.instanceId === instanceId;
  if (state.reason === 'touch') {
    if (getEventFiresTouch(e)) return 'touch';
    // On the same mounted instance, preserve legacy duplicate-click suppression
    // (including synthetic `click` events dispatched by tests with detail === 0).
    // Across a remount, never block keyboard/detail===0 clicks without firesTouchEvents.
    if (sameInstance && phase === 'click') return 'touch';
    if (phase === 'click' && e.detail === 0) return null;
    if (
      isNearPoint(e.clientX, e.clientY, state.x, state.y)
      || (state.altX !== undefined && state.altY !== undefined && isNearPoint(e.clientX, e.clientY, state.altX, state.altY))
    ) {
      return 'touch';
    }
    return null;
  }
  // `reason === 'mouse'` blocks only the duplicate click synthesized after onTabMouseEnd/drag.
  if (sameInstance && phase === 'click') return 'mouse';
  if (phase === 'click' && e.detail === 0) return null;
  if (
    phase !== 'click'
    || isNearPoint(e.clientX, e.clientY, state.x, state.y)
    || (state.altX !== undefined && state.altY !== undefined && isNearPoint(e.clientX, e.clientY, state.altX, state.altY))
  ) {
    return 'mouse';
  }
  return null;
}

function saveTabBarScrollLeft(scopeKey: string | null, tabBar: HTMLDivElement | null): void {
  if (!scopeKey || !tabBar) return;
  if (tabBar.scrollWidth <= tabBar.clientWidth) return;
  sharedTabBarScrollByScope.delete(scopeKey);
  sharedTabBarScrollByScope.set(scopeKey, tabBar.scrollLeft);
  while (sharedTabBarScrollByScope.size > MAX_TAB_BAR_SCROLL_SCOPES) {
    const oldest = sharedTabBarScrollByScope.keys().next().value;
    if (oldest === undefined) break;
    sharedTabBarScrollByScope.delete(oldest);
  }
}

export function resetSessionTabsTransientStateForTests(): void {
  sharedSuppressClick = null;
  sharedTabBarScrollByScope.clear();
}

interface DragIndicator {
  idx: number;
  position: 'before' | 'after';
}

interface ResolvedDropTarget {
  toName: string;
  targetIdx: number;
  insertAfter: boolean;
}

type ControlledTabsProps = Omit<Props, 'tabOrder' | 'setTabOrder' | 'tabOrderHydrated'> & {
  tabOrder: string[];
  setTabOrder: (value: string[] | ((prev: string[]) => string[])) => void;
  tabOrderHydrated: boolean;
};

function syntheticAggregateSession(tab: ResolvedWorkspaceAggregateTab): SessionInfo {
  return {
    name: tab.sessionName,
    project: tab.project,
    role: tab.sessionName.endsWith('_brain') ? 'brain' : 'w1',
    agentType: tab.agentType,
    state: tab.state,
    error: tab.error ?? null,
    label: tab.displayLabel,
    runtimeType: tab.runtimeType,
    sharedState: tab.sharedState,
    incognito: tab.incognito,
  };
}

function SessionTabsControlled({ sessions, activeSession, idleAlerts, p2pSessionLabels, onAlertDismiss, onSelect, onNewSession, onStopProject, canStopProject = true, onRestartProject, onCloneSession, canCloneSession: canCloneSessionProp, onOpenSessionSettings, onShareSession, onSuccessToast, onErrorToast, renameRequest, onRenameHandled, onRenameSession, sessionsLoaded, pinned, setPinnedArr, tabOrder, setTabOrder, tabOrderHydrated, workspaceAggregateMode, workspaceAggregateServerId, workspaceAggregateServerName, workspaceAggregateItems, onToggleWorkspaceAggregate }: ControlledTabsProps) {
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
  const instanceIdRef = useRef<number>(0);
  if (instanceIdRef.current === 0) {
    instanceIdRef.current = ++nextTabBarInstanceId;
  }
  const viewedActiveIdleAlertsRef = useRef<Set<string>>(new Set());
  const scrollScopeKey = workspaceAggregateMode
    ? 'workspace-aggregate'
    : (workspaceAggregateServerId ? `server:${workspaceAggregateServerId}` : null);
  const scrollScopeKeyRef = useRef<string | null>(scrollScopeKey);
  scrollScopeKeyRef.current = scrollScopeKey;
  const prevActiveSessionRef = useRef<string | null>(activeSession);

  // Drag state
  const dragIdx = useRef<number | null>(null);
  const dragName = useRef<string | null>(null);
  const pointerDragRef = useRef<PointerDragState | null>(null);
  const pointerDragCleanupRef = useRef<(() => void) | null>(null);
  const [draggingSession, setDraggingSession] = useState<string | null>(null);
  const [dragIndicator, setDragIndicator] = useState<DragIndicator | null>(null);

  // Merge visible sessions with persisted order without mutating entries belonging
  // to other servers or currently offline views.
  const orderedSessions = useMemo(
    () => sortSessionsByTabOrder(sessions, tabOrder, pinned),
    [sessions, tabOrder, pinned],
  );
  const renderItems = useMemo<RenderTabItem[]>(() => {
    if (workspaceAggregateMode) {
      return workspaceAggregateMode.tabs.map((tab) => ({
        tabKey: tab.tabId,
        session: tab.liveSession ?? syntheticAggregateSession(tab),
        aggregateTab: tab,
      }));
    }
    return orderedSessions.map((s) => ({
      tabKey: s.name,
      session: s,
    }));
  }, [orderedSessions, workspaceAggregateMode]);
  const renderItemsRef = useRef(renderItems);
  renderItemsRef.current = renderItems;
  const workspaceAggregateModeRef = useRef(workspaceAggregateMode ?? null);
  workspaceAggregateModeRef.current = workspaceAggregateMode ?? null;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const setTabOrderRef = useRef(setTabOrder);
  setTabOrderRef.current = setTabOrder;
  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;

  // Append newly discovered session names only once both sessions and the
  // synced tab_order preference are hydrated. Never strip entries from other
  // servers/views and never rewrite order simply because pinned tabs group first.
  useEffect(() => {
    if (workspaceAggregateMode) return;
    if (!sessionsLoaded || !tabOrderHydrated || sessions.length === 0) return;
    const visibleNames = sessions.map((s) => s.name);
    const nextOrder = appendMissingOrderIds(visibleNames, tabOrder);
    if (sameOrderIds(nextOrder, tabOrder)) return;
    setTabOrder((prev) => {
      const merged = appendMissingOrderIds(visibleNames, prev);
      return sameOrderIds(merged, prev) ? prev : merged;
    });
  }, [sessions, sessionsLoaded, tabOrder, tabOrderHydrated, setTabOrder, workspaceAggregateMode]);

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
    if (ctx.aggregateTabId) {
      if (!workspaceAggregateMode || !workspaceAggregateMode.tabs.some((tab) => tab.tabId === ctx.aggregateTabId)) {
        setCtx(null);
      }
      return;
    }
    if (!sessions.some((s) => s.name === ctx.sessionName)) {
      setCtx(null);
    }
  }, [ctx, sessions, workspaceAggregateMode]);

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

  const clearSuppressNextClick = useCallback(() => {
    clearSharedSuppressClick();
  }, []);

  const suppressNextSyntheticClick = useCallback((
    reason: SuppressClickReason,
    resetAfterMs = 800,
    coords?: { x: number; y: number; altX?: number; altY?: number },
  ) => {
    setSharedSuppressClick(reason, resetAfterMs, instanceIdRef.current, coords);
  }, []);

  const cleanupPointerDrag = useCallback(() => {
    pointerDragCleanupRef.current?.();
    pointerDragCleanupRef.current = null;
    pointerDragRef.current = null;
    setDraggingSession(null);
    setDragIndicator(null);
  }, []);

  useEffect(() => () => {
    clearLongPress();
    cleanupPointerDrag();
    touchPressRef.current = null;
    mousePressRef.current = null;
  }, [cleanupPointerDrag, clearLongPress]);

  useEffect(() => {
    const pointerState = pointerDragRef.current;
    if (pointerState && !renderItems.some((item) => item.tabKey === pointerState.sessionName)) {
      pointerState.cancelled = true;
      mousePressRef.current = null;
      setDraggingSession(null);
      setDragIndicator(null);
    }
    const htmlDragName = dragName.current;
    if (htmlDragName && !renderItems.some((item) => item.tabKey === htmlDragName)) {
      dragIdx.current = null;
      dragName.current = null;
      setDraggingSession(null);
      setDragIndicator(null);
    }
  }, [renderItems]);

  const previewScrollRestoreUntilRef = useRef(0);
  const previewCommitHoldUntilRef = useRef(0);
  const previewStateRef = useRef<{
    tabKey: string | null;
    savedScrollLeft: number | null;
    prevBtn: HTMLButtonElement | null;
    hasScrolled: boolean;
  }>({ tabKey: null, savedScrollLeft: null, prevBtn: null, hasScrolled: false });

  useEffect(() => {
    const tabBar = tabBarRef.current;
    if (!tabBar) return;
    const onScroll = () => {
      if (!isMobileSwipePreviewActive() && Date.now() >= previewScrollRestoreUntilRef.current) {
        saveTabBarScrollLeft(scrollScopeKeyRef.current, tabBar);
      }
      if (tabBar.scrollLeft !== 0 || !isNavDebugEnabled()) return;
      const idx = renderItems.findIndex((item) => (
        item.aggregateTab
          ? (
              workspaceAggregateMode?.activeServerId === item.aggregateTab.serverId
              && (workspaceAggregateMode?.activeRelayUrl ?? null) === (item.aggregateTab.relayUrl ?? null)
              && activeSession === item.aggregateTab.sessionName
            )
          : item.session.name === activeSession
      ));
      if (idx > 0) {
        recordNavDebug({
          event: 'tabbar.scroll_reset',
          source: 'SessionTabs',
          toServerId: workspaceAggregateMode?.activeServerId ?? workspaceAggregateServerId ?? null,
          toSession: activeSession ?? null,
          scrollLeft: tabBar.scrollLeft,
          activeTabIndex: idx,
        });
      }
    };
    tabBar.addEventListener('scroll', onScroll, { passive: true });
    return () => tabBar.removeEventListener('scroll', onScroll);
  }, [activeSession, renderItems, workspaceAggregateMode?.activeServerId, workspaceAggregateServerId]);

  useEffect(() => {
    const findTabButtonByKey = (tabBar: HTMLDivElement, tabKey: string): HTMLButtonElement | null => {
      for (const child of Array.from(tabBar.children)) {
        if (child instanceof HTMLElement && child.dataset.tabKey === tabKey) {
          return child.querySelector<HTMLButtonElement>('[role="tab"]');
        }
      }
      return null;
    };

    const clearBtnHighlight = (btn: HTMLButtonElement | null) => {
      if (!btn) return;
      btn.classList.remove('tab-swipe-preview', 'tab-swipe-preview-armed');
      btn.removeAttribute('data-swipe-preview');
      btn.removeAttribute('data-swipe-preview-armed');
    };

    const clearStaleHighlights = (tabBar: HTMLDivElement) => {
      for (const el of Array.from(tabBar.querySelectorAll<HTMLButtonElement>('[data-swipe-preview="true"]'))) {
        clearBtnHighlight(el);
      }
    };

    const scrollTabBarTo = (tabBar: HTMLDivElement, left: number, behavior: ScrollBehavior = 'smooth'): boolean => {
      const maxScroll = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
      const target = Math.max(0, Math.min(left, maxScroll));
      if (behavior !== 'instant' && Math.abs(target - tabBar.scrollLeft) <= 0.5) return false;
      if (typeof tabBar.scrollTo === 'function') {
        tabBar.scrollTo({ left: target, behavior });
      } else {
        tabBar.scrollLeft = target;
      }
      return true;
    };

    const stopPreviewSmoothScroll = (tabBar: HTMLDivElement, targetLeft: number) => {
      scrollTabBarTo(tabBar, targetLeft, 'instant');
    };

    const applyPreview = (preview: MobileSwipePreviewTabState) => {
      const tabBar = tabBarRef.current;
      const state = previewStateRef.current;
      if (!tabBar) {
        clearBtnHighlight(state.prevBtn);
        state.tabKey = null;
        state.savedScrollLeft = null;
        state.prevBtn = null;
        state.hasScrolled = false;
        return;
      }

      if (preview.tabKey === null) {
        clearBtnHighlight(state.prevBtn);
        clearStaleHighlights(tabBar);
        if (preview.committed) {
          previewCommitHoldUntilRef.current = Date.now() + 600;
        } else if (state.savedScrollLeft !== null) {
          const target = state.savedScrollLeft;
          const needsRestore = Math.abs(target - tabBar.scrollLeft) > 0.5;
          if (needsRestore) {
            previewScrollRestoreUntilRef.current = Date.now() + 600;
            if (!scrollTabBarTo(tabBar, target, 'smooth') && state.hasScrolled) {
              stopPreviewSmoothScroll(tabBar, target);
            }
          } else if (state.hasScrolled) {
            // Abort any queued native smooth scroll even before frame 1 changed scrollLeft.
            previewScrollRestoreUntilRef.current = Date.now() + 120;
            stopPreviewSmoothScroll(tabBar, target);
          }
        }
        state.tabKey = null;
        state.savedScrollLeft = null;
        state.prevBtn = null;
        state.hasScrolled = false;
        return;
      }

      const btn = findTabButtonByKey(tabBar, preview.tabKey);
      if (state.prevBtn && state.prevBtn !== btn) {
        clearBtnHighlight(state.prevBtn);
      }
      if (!btn) {
        state.prevBtn = null;
        state.tabKey = preview.tabKey;
        return;
      }

      btn.classList.add('tab-swipe-preview');
      btn.setAttribute('data-swipe-preview', 'true');
      if (preview.armed) {
        btn.classList.add('tab-swipe-preview-armed');
        btn.setAttribute('data-swipe-preview-armed', 'true');
      } else {
        btn.classList.remove('tab-swipe-preview-armed');
        btn.removeAttribute('data-swipe-preview-armed');
      }

      const enteringPreview = state.savedScrollLeft === null;
      if (enteringPreview) {
        state.savedScrollLeft = tabBar.scrollLeft;
      }

      // Only measure and scroll when the previewed target tab actually changes
      // (zero getBoundingClientRect/scrollTo churn across 120Hz same-target touchmove).
      if (state.tabKey !== preview.tabKey) {
        const barRect = tabBar.getBoundingClientRect();
        const tabRect = btn.getBoundingClientRect();
        const edgePad = 12;
        if (barRect.width > 0 && (tabRect.left < barRect.left + edgePad || tabRect.right > barRect.right - edgePad)) {
          // Never use Element.scrollIntoView(): on mobile it drags `.chat-main` / document sideways.
          const desiredCenter = tabBar.scrollLeft + (tabRect.left - barRect.left)
            - (barRect.width / 2 - tabRect.width / 2);
          if (scrollTabBarTo(tabBar, desiredCenter, 'smooth')) {
            state.hasScrolled = true;
          } else if (state.hasScrolled) {
            // Clamped target equals current scrollLeft while a prior smooth scroll is still in flight:
            // explicitly stop at current scrollLeft so the stale animation cannot drag this tab off-screen.
            stopPreviewSmoothScroll(tabBar, tabBar.scrollLeft);
            state.hasScrolled = false;
          }
        } else if (state.hasScrolled) {
          // Replace any in-flight smooth scroll to an earlier offscreen tab so the newly visible target stays in view.
          stopPreviewSmoothScroll(tabBar, tabBar.scrollLeft);
          state.hasScrolled = false;
        }
      }

      state.tabKey = preview.tabKey;
      state.prevBtn = btn;
    };

    applyPreview(getMobileSwipePreviewTab());
    const unsubscribe = subscribeMobileSwipePreviewTab(applyPreview);
    return () => {
      unsubscribe();
      const state = previewStateRef.current;
      clearBtnHighlight(state.prevBtn);
      if (tabBarRef.current) clearStaleHighlights(tabBarRef.current);
      state.tabKey = null;
      state.savedScrollLeft = null;
      state.prevBtn = null;
      state.hasScrolled = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (!activeSession && !workspaceAggregateMode) return;
    const alignActiveTab = (tabBar: HTMLDivElement): boolean => {
      const skipSavedRestore = Date.now() < previewCommitHoldUntilRef.current;
      const saved = !skipSavedRestore && scrollScopeKeyRef.current
        ? sharedTabBarScrollByScope.get(scrollScopeKeyRef.current)
        : undefined;
      if (saved !== undefined && saved > 0 && Math.abs(tabBar.scrollLeft - saved) > 0.5) {
        const maxSaved = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
        if (maxSaved > 0) {
          tabBar.scrollLeft = Math.max(0, Math.min(saved, maxSaved));
        }
      }
      const activeTab = tabBar.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
      if (!activeTab) return false;
      const tabRect = activeTab.getBoundingClientRect();
      const barRect = tabBar.getBoundingClientRect();
      if (barRect.width <= 0) return false;
      // After a swipe preview commit, keep the scrolled-in position intact if the
      // newly active tab is already inside the viewport instead of snapping abruptly.
      if (skipSavedRestore) {
        previewCommitHoldUntilRef.current = 0;
        const edgePad = 12;
        if (tabRect.left >= barRect.left + edgePad && tabRect.right <= barRect.right - edgePad) {
          saveTabBarScrollLeft(scrollScopeKeyRef.current, tabBar);
          return true;
        }
      }
      // User report (image: ce683be95d350b6cda6852eae74bb320.png — "怎么往左偏这么多!"):
      // Element.scrollIntoView() walks the entire ancestor scroll chain and
      // scrolls EVERY scrollable ancestor — which on mobile included
      // `.chat-main` / the document, dragging the whole chat layout left.
      // Roll our own: only mutate this tab-bar's scrollLeft, never anything
      // outside it.
      const desiredCenter = tabBar.scrollLeft + (tabRect.left - barRect.left)
        - (barRect.width / 2 - tabRect.width / 2);
      const maxScroll = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
      const target = Math.max(0, Math.min(desiredCenter, maxScroll));
      if (Math.abs(target - tabBar.scrollLeft) > 0.5) {
        tabBar.scrollLeft = target;
      }
      saveTabBarScrollLeft(scrollScopeKeyRef.current, tabBar);
      return true;
    };
    const tabBarNow = tabBarRef.current;
    if (tabBarNow && alignActiveTab(tabBarNow)) {
      if (tabBarNow.scrollLeft === 0 && isNavDebugEnabled()) {
        const idx = renderItems.findIndex((item) => (
          item.aggregateTab
            ? (
                workspaceAggregateMode?.activeServerId === item.aggregateTab.serverId
                && (workspaceAggregateMode?.activeRelayUrl ?? null) === (item.aggregateTab.relayUrl ?? null)
                && activeSession === item.aggregateTab.sessionName
              )
            : item.session.name === activeSession
        ));
        if (idx > 0) {
          recordNavDebug({
            event: 'tabbar.mount_or_change_zero',
            source: 'SessionTabs',
            toServerId: workspaceAggregateMode?.activeServerId ?? workspaceAggregateServerId ?? null,
            toSession: activeSession ?? null,
            scrollLeft: tabBarNow.scrollLeft,
            activeTabIndex: idx,
          });
        }
      }
      return;
    }
    const frame = requestAnimationFrame(() => {
      const tabBar = tabBarRef.current;
      if (!tabBar) return;
      alignActiveTab(tabBar);
    });
    return () => cancelAnimationFrame(frame);
  // Session activity updates replace the session objects frequently, but do
  // not affect which tab should be scrolled into view. Re-running this DOM
  // measurement for every status frame creates a cross-window layout pass;
  // only the active tab or tab-count change can require it.
  }, [activeSession, workspaceAggregateMode?.activeServerId, workspaceAggregateMode?.activeRelayUrl, renderItems.length]);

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
    const matchedItem = renderItems.find((it) => (
      it.session.name === renameRequest
      && (
        !it.aggregateTab
        || (
          it.aggregateTab.serverId === workspaceAggregateMode?.activeServerId
          && (it.aggregateTab.relayUrl ?? null) === (workspaceAggregateMode?.activeRelayUrl ?? null)
        )
      )
    ));
    if (matchedItem) startRename(matchedItem.session, matchedItem.tabKey);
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

  const openCtxAt = useCallback((x: number, y: number, item: RenderTabItem) => {
    setCtx({ x, y, sessionName: item.session.name, aggregateTabId: item.aggregateTab?.tabId });
  }, []);

  const openCtx = useCallback((e: MouseEvent, item: RenderTabItem) => {
    e.preventDefault();
    openCtxAt(e.clientX, e.clientY, item);
  }, [openCtxAt]);

  const selectTab = useCallback((tabKey: string) => {
    saveTabBarScrollLeft(scrollScopeKeyRef.current, tabBarRef.current);
    const aggMode = workspaceAggregateModeRef.current;
    if (aggMode) {
      const targetItem = renderItemsRef.current.find((it) => it.tabKey === tabKey);
      if (targetItem?.aggregateTab) {
        if (targetItem.aggregateTab.externalRelayUnsupported) {
          return;
        }
        aggMode.onSelectTab(targetItem.aggregateTab);
        if (
          targetItem.aggregateTab.serverId === aggMode.activeServerId
          && (targetItem.aggregateTab.relayUrl ?? null) === (aggMode.activeRelayUrl ?? null)
          && idleAlerts?.has(targetItem.aggregateTab.sessionName)
        ) {
          onAlertDismiss?.(targetItem.aggregateTab.sessionName);
        }
      }
      return;
    }
    onSelect(tabKey);
    if (idleAlerts?.has(tabKey)) onAlertDismiss?.(tabKey);
  }, [idleAlerts, onAlertDismiss, onSelect]);

  const resolveTabDropTarget = useCallback((clientX: number, fromKey: string): ResolvedDropTarget | null => {
    const currentItems = renderItemsRef.current;
    const isAgg = Boolean(workspaceAggregateModeRef.current);
    const currentPinned = pinnedRef.current;
    const bar = tabBarRef.current;
    const fromIdx = currentItems.findIndex((item) => item.tabKey === fromKey);
    if (fromIdx === -1 || !bar) return null;

    const wraps = Array.from(bar.querySelectorAll<HTMLElement>('.tab-wrap'));
    const fromPinned = isAgg ? false : currentPinned.has(fromKey);
    const sameGroup: Array<{ idx: number; name: string; rect: DOMRect }> = [];
    const otherGroup: Array<{ idx: number; name: string; rect: DOMRect }> = [];

    for (let i = 0; i < currentItems.length; i += 1) {
      const item = currentItems[i];
      const el = wraps.find((w) => w.dataset.tabKey === item.tabKey) ?? wraps[i];
      if (!el) continue;
      const entry = { idx: i, name: item.tabKey, rect: el.getBoundingClientRect() };
      const itemPinned = isAgg ? false : currentPinned.has(item.tabKey);
      if (itemPinned === fromPinned) sameGroup.push(entry);
      else otherGroup.push(entry);
    }

    if (sameGroup.length <= 1) return null;

    const hasMeasuredRects = sameGroup.some((entry) => entry.rect.width > 0);
    let candidate: ResolvedDropTarget | null = null;

    if (hasMeasuredRects) {
      // Reject cross-group drops when cursor moves into the opposite group.
      if (otherGroup.length > 0) {
        if (fromPinned && clientX >= otherGroup[0].rect.left) return null;
        if (!fromPinned && clientX <= otherGroup[otherGroup.length - 1].rect.right) return null;
      }

      for (let i = 0; i < sameGroup.length; i += 1) {
        const item = sameGroup[i];
        const mid = item.rect.left + item.rect.width / 2;
        if (clientX < mid) {
          candidate = { toName: item.name, targetIdx: item.idx, insertAfter: false };
          break;
        }
        if (i === sameGroup.length - 1) {
          candidate = { toName: item.name, targetIdx: item.idx, insertAfter: true };
        }
      }
    } else {
      // Fallback for unmeasured layouts (e.g. synthetic jsdom drops on .tab-bar).
      const target = clientX <= 0 ? sameGroup[0] : sameGroup[sameGroup.length - 1];
      candidate = { toName: target.name, targetIdx: target.idx, insertAfter: clientX > 0 };
    }

    if (!candidate) return null;
    const insertPos = candidate.insertAfter ? candidate.targetIdx + 1 : candidate.targetIdx;
    if (insertPos === fromIdx || insertPos === fromIdx + 1) return null;
    return candidate;
  }, []);

  const commitTabReorder = useCallback((fromKey: string, toKey: string, insertAfter: boolean) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    const aggMode = workspaceAggregateModeRef.current;
    if (aggMode) {
      aggMode.onReorder(fromKey, toKey, insertAfter);
      return;
    }
    const currentItems = renderItemsRef.current;
    const currentPinned = pinnedRef.current;
    if (currentPinned.has(fromKey) !== currentPinned.has(toKey)) return;
    const currentFromIdx = currentItems.findIndex((s) => s.tabKey === fromKey);
    const currentToIdx = currentItems.findIndex((s) => s.tabKey === toKey);
    if (currentFromIdx === -1 || currentToIdx === -1 || currentFromIdx === currentToIdx) return;

    const visibleNames = currentItems.map((s) => s.tabKey);
    const visibleSet = new Set(visibleNames);
    setTabOrderRef.current((prev) => {
      const base = appendMissingOrderIds(visibleNames, prev);
      const visibleSlots: number[] = [];
      const visibleInPrevOrder: string[] = [];
      for (let i = 0; i < base.length; i += 1) {
        const id = base[i];
        if (visibleSet.has(id)) {
          visibleSlots.push(i);
          visibleInPrevOrder.push(id);
        }
      }
      const reorderedVisible = reorderOrderIdsPreservingHidden(
        visibleInPrevOrder,
        visibleNames,
        fromKey,
        toKey,
        insertAfter,
      );
      const next = [...base];
      for (let i = 0; i < visibleSlots.length; i += 1) {
        next[visibleSlots[i]] = reorderedVisible[i];
      }
      return sameOrderIds(next, prev) ? prev : next;
    });
  }, []);

  const startWindowPointerDrag = useCallback((opts: {
    pointerId: number;
    startX: number;
    startY: number;
    targetEl: HTMLElement | null;
    item: RenderTabItem;
    thresholdPx: number;
    suppressReason: SuppressClickReason;
    onActivate?: () => void;
  }) => {
    const { pointerId, startX, startY, targetEl, item, thresholdPx, suppressReason, onActivate } = opts;
    if (renaming === item.tabKey) return;
    cleanupPointerDrag();
    if (targetEl) {
      try { targetEl.setPointerCapture?.(pointerId); } catch { /* best-effort on older WebViews */ }
    }
    pointerDragRef.current = {
      sessionName: item.tabKey,
      pointerId,
      startX,
      startY,
      active: false,
      cancelled: false,
    };

    const onWindowPointerMove = (moveEvent: PointerEvent) => {
      const state = pointerDragRef.current;
      if (!state || moveEvent.pointerId !== state.pointerId || state.cancelled) return;
      if (!state.active) {
        if (Math.hypot(moveEvent.clientX - state.startX, moveEvent.clientY - state.startY) <= thresholdPx) {
          return;
        }
        state.active = true;
        mousePressRef.current = null;
        onActivate?.();
        suppressNextSyntheticClick(suppressReason, 400, {
          x: state.startX,
          y: state.startY,
          altX: moveEvent.clientX,
          altY: moveEvent.clientY,
        });
        window.getSelection?.()?.removeAllRanges();
        setDraggingSession(state.sessionName);
      }
      const target = resolveTabDropTarget(moveEvent.clientX, state.sessionName);
      setDragIndicator(target ? { idx: target.targetIdx, position: target.insertAfter ? 'after' : 'before' } : null);
    };

    const onWindowTouchMove = (touchMoveEvent: TouchEvent) => {
      const state = pointerDragRef.current;
      if (!state || state.cancelled || suppressReason !== 'touch') return;
      if (touchMoveEvent.cancelable) touchMoveEvent.preventDefault();
    };

    const onWindowPointerUp = (upEvent: PointerEvent) => {
      const state = pointerDragRef.current;
      if (!state || upEvent.pointerId !== state.pointerId) return;
      const shouldSuppressClick = state.active || state.cancelled;
      const shouldCommit = state.active && !state.cancelled;
      const fromName = state.sessionName;
      const target = shouldCommit ? resolveTabDropTarget(upEvent.clientX, fromName) : null;
      cleanupPointerDrag();
      if (shouldSuppressClick) {
        mousePressRef.current = null;
        suppressNextSyntheticClick(suppressReason, 400, {
          x: upEvent.clientX,
          y: upEvent.clientY,
          altX: state.startX,
          altY: state.startY,
        });
      }
      if (target) {
        commitTabReorder(fromName, target.toName, target.insertAfter);
      }
    };

    const onWindowPointerCancel = (cancelEvent: PointerEvent) => {
      const state = pointerDragRef.current;
      if (!state || cancelEvent.pointerId !== state.pointerId) return;
      if (state.active || state.cancelled) {
        suppressNextSyntheticClick(suppressReason, 400, {
          x: cancelEvent.clientX,
          y: cancelEvent.clientY,
          altX: state.startX,
          altY: state.startY,
        });
      }
      mousePressRef.current = null;
      cleanupPointerDrag();
    };

    const onWindowKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return;
      const state = pointerDragRef.current;
      if (!state || state.cancelled) return;
      keyEvent.preventDefault();
      state.cancelled = true;
      mousePressRef.current = null;
      setDraggingSession(null);
      setDragIndicator(null);
      if (state.active) {
        suppressNextSyntheticClick(suppressReason, 400, { x: state.startX, y: state.startY });
      }
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    window.addEventListener('keydown', onWindowKeyDown);
    if (suppressReason === 'touch') {
      window.addEventListener('touchmove', onWindowTouchMove, { passive: false });
    }
    pointerDragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      window.removeEventListener('keydown', onWindowKeyDown);
      if (suppressReason === 'touch') {
        window.removeEventListener('touchmove', onWindowTouchMove);
      }
      if (targetEl) {
        try { targetEl.releasePointerCapture?.(pointerId); } catch { /* best-effort */ }
      }
    };
  }, [cleanupPointerDrag, commitTabReorder, renaming, resolveTabDropTarget, suppressNextSyntheticClick]);

  const onTabPointerDown = useCallback((e: PointerEvent, item: RenderTabItem) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    if (!(getEventFiresTouch(e) && e.pointerType !== 'touch')) {
      clearSuppressNextClick();
    }
    if (e.pointerType !== 'touch') {
      startWindowPointerDrag({
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        targetEl: null,
        item,
        thresholdPx: TAB_MOUSE_CLICK_MOVE_CANCEL_PX,
        suppressReason: 'mouse',
      });
      return;
    }
    clearLongPress();

    const target = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    try { target.setPointerCapture?.(pointerId); } catch { /* best-effort on older WebViews */ }

    touchPressRef.current = {
      sessionName: item.tabKey,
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
        suppressNextSyntheticClick('touch', 800, { x: startX, y: startY });
        openCtxAt(startX, startY, item);
        triggerHaptic('medium', 20);
        const currentAgg = workspaceAggregateModeRef.current;
        const canTouchDragReorder = Boolean(
          item.aggregateTab
            && currentAgg
            && currentAgg.tabs.length > 1
            && renamingRef.current !== item.tabKey
            && currentAgg.tabs.some((tab) => tab.tabId === item.tabKey),
        );
        if (!canTouchDragReorder) {
          try { target.releasePointerCapture?.(pointerId); } catch { /* best-effort on older WebViews */ }
          return;
        }
        // After stationary long-press in aggregate mode, sliding the finger horizontally
        // transitions directly into tab-reorder drag (dismissing the context menu) while quick
        // horizontal swipes (<520ms) cancel the timer and scroll .tab-bar natively.
        startWindowPointerDrag({
          pointerId,
          startX,
          startY,
          targetEl: target,
          item,
          thresholdPx: TAB_LONG_PRESS_MOVE_CANCEL_PX,
          suppressReason: 'touch',
          onActivate: () => setCtx(null),
        });
      }, TAB_LONG_PRESS_MS),
    };
  }, [clearLongPress, clearSuppressNextClick, openCtxAt, startWindowPointerDrag, suppressNextSyntheticClick]);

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

    suppressNextSyntheticClick('touch', 400, {
      x: e.clientX,
      y: e.clientY,
      altX: touchState.startX,
      altY: touchState.startY,
    });
    selectTab(touchState.sessionName);
  }, [clearLongPress, selectTab, suppressNextSyntheticClick]);

  const onTabPointerCancel = useCallback((e: PointerEvent) => {
    const state = longPressRef.current;
    if (state && state.pointerId === e.pointerId) clearLongPress();
    const touchState = touchPressRef.current;
    if (touchState?.pointerId === e.pointerId) touchPressRef.current = null;
    try { (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId); } catch { /* best-effort on older WebViews */ }
  }, [clearLongPress]);

  const onTabPointerLeave = useCallback((e: PointerEvent) => {
    if (pointerDragRef.current?.pointerId === e.pointerId) return;
    onTabPointerCancel(e);
  }, [onTabPointerCancel]);

  const onTabMouseDown = useCallback((e: MouseEvent, item: RenderTabItem) => {
    if (e.button !== 0) return;
    if (shouldSuppressCompatMouseEvent(e, 'mousedown', instanceIdRef.current) === 'touch') return;
    clearSuppressNextClick();
    mousePressRef.current = {
      sessionName: item.tabKey,
      startX: e.clientX,
      startY: e.clientY,
    };
  }, [clearSuppressNextClick]);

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
    if (
      pointerDragRef.current?.active
      || pointerDragRef.current?.cancelled
      || shouldSuppressCompatMouseEvent(e, 'mouseup', instanceIdRef.current) !== null
    ) {
      return;
    }
    const dx = e.clientX - mouseState.startX;
    const dy = e.clientY - mouseState.startY;
    if (Math.hypot(dx, dy) > TAB_MOUSE_CLICK_MOVE_CANCEL_PX) return;
    suppressNextSyntheticClick('mouse', 180, {
      x: e.clientX,
      y: e.clientY,
      altX: mouseState.startX,
      altY: mouseState.startY,
    });
    selectTab(mouseState.sessionName);
  }, [selectTab, suppressNextSyntheticClick]);

  const onTabMouseLeave = useCallback(() => {
    mousePressRef.current = null;
  }, []);

  const renamingSessionNameRef = useRef<string | null>(null);

  const startRename = (s: SessionInfo, tabKey = s.name) => {
    setCtx(null);
    renamingSessionNameRef.current = s.name;
    setRenameVal(s.label ?? '');
    setRenaming(tabKey);
  };

  const commitRename = () => {
    if (!renaming) return;
    const targetName = renamingSessionNameRef.current ?? renaming;
    const trimmed = (renameRef.current?.value ?? renameVal).trim();
    onRenameSession?.(targetName, trimmed || null);
    renamingSessionNameRef.current = null;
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
    if (pointerDragRef.current !== null || renaming !== null) {
      e.preventDefault();
      return;
    }
    mousePressRef.current = null;
    dragIdx.current = idx;
    dragName.current = renderItems[idx]?.tabKey ?? null;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(idx));
    }
    setDraggingSession(dragName.current);
  }, [renderItems, renaming]);

  const onDragEnd = useCallback(() => {
    dragIdx.current = null;
    dragName.current = null;
    setDraggingSession(null);
    setDragIndicator(null);
  }, []);

  const onDragOver = useCallback((e: DragEvent, idx: number) => {
    e.preventDefault();
    e.stopPropagation();
    const fromName = dragName.current ?? (dragIdx.current !== null ? renderItems[dragIdx.current]?.tabKey ?? null : null);
    const toName = renderItems[idx]?.tabKey ?? null;
    if (!fromName || !toName) return;
    // Only allow drag within the same group (normal mode).
    if (!workspaceAggregateMode && pinned.has(fromName) !== pinned.has(toName)) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      setDragIndicator(null);
      return;
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const currentFromIdx = renderItems.findIndex((s) => s.tabKey === fromName);
    if (currentFromIdx === -1 || currentFromIdx === idx) {
      setDragIndicator(null);
      return;
    }
    setDragIndicator({ idx, position: currentFromIdx < idx ? 'after' : 'before' });
  }, [pinned, renderItems, workspaceAggregateMode]);

  const onDrop = useCallback((e: DragEvent, dropIdx: number) => {
    e.preventDefault();
    e.stopPropagation();
    const fallbackIdx = dragIdx.current;
    const capturedName = dragName.current;
    setDragIndicator(null);
    setDraggingSession(null);
    dragIdx.current = null;
    dragName.current = null;

    const fromName = capturedName ?? (fallbackIdx !== null ? renderItems[fallbackIdx]?.tabKey ?? null : null);
    const toName = renderItems[dropIdx]?.tabKey ?? null;
    if (!fromName || !toName || fromName === toName) return;

    const currentFromIdx = renderItems.findIndex((s) => s.tabKey === fromName);
    if (currentFromIdx === -1 || currentFromIdx === dropIdx) return;
    commitTabReorder(fromName, toName, currentFromIdx < dropIdx);
  }, [renderItems, commitTabReorder]);

  const onBarDragOver = useCallback((e: DragEvent) => {
    const fromName = dragName.current ?? (dragIdx.current !== null ? renderItems[dragIdx.current]?.tabKey ?? null : null);
    if (!fromName) return;
    e.preventDefault();
    const target = resolveTabDropTarget(e.clientX, fromName);
    if (!target) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      setDragIndicator(null);
      return;
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    setDragIndicator({ idx: target.targetIdx, position: target.insertAfter ? 'after' : 'before' });
  }, [renderItems, resolveTabDropTarget]);

  const onBarDrop = useCallback((e: DragEvent) => {
    const fallbackIdx = dragIdx.current;
    const capturedName = dragName.current;
    const fromName = capturedName ?? (fallbackIdx !== null ? renderItems[fallbackIdx]?.tabKey ?? null : null);
    if (!fromName) return;
    e.preventDefault();
    setDragIndicator(null);
    setDraggingSession(null);
    dragIdx.current = null;
    dragName.current = null;
    const target = resolveTabDropTarget(e.clientX, fromName);
    if (!target) return;
    commitTabReorder(fromName, target.toName, target.insertAfter);
  }, [renderItems, resolveTabDropTarget, commitTabReorder]);

  const aggregateServerColorMap = useMemo(() => (
    workspaceAggregateMode
      ? resolveWorkspaceAggregateServerColors(
          workspaceAggregateMode.tabs.map((tab) => (tab.relayUrl ? `${tab.relayUrl}\0${tab.serverId}` : tab.serverId)),
        )
      : null
  ), [workspaceAggregateMode]);

  const menuX = ctx ? Math.min(ctx.x, window.innerWidth - 160) : 0;
  const menuY = ctx ? Math.min(ctx.y, window.innerHeight - 260) : 0;

  return (
    <>
    <div
      ref={tabBarRef}
      class={`tab-bar${draggingSession ? ' is-tab-dragging' : ''}${workspaceAggregateMode ? ' is-workspace-aggregate' : ''}`}
      role="tablist"
      onDragOver={(e) => onBarDragOver(e as DragEvent)}
      onDrop={(e) => onBarDrop(e as DragEvent)}
    >
      {workspaceAggregateMode ? (
        workspaceAggregateMode.tabs.length === 0 && (
          <span class="tab-empty workspace-tab-empty" data-testid="workspace-tab-empty">
            {t('workspace.empty_bar_hint')}
          </span>
        )
      ) : (
        sessions.length === 0 && sessionsLoaded && (
          <span class="tab-empty">No active sessions</span>
        )
      )}

      {renderItems.map((item, idx) => {
        const s = item.session;
        const aggTab = item.aggregateTab;
        const isActive = aggTab
          ? (
              workspaceAggregateMode?.activeServerId === aggTab.serverId
              && (workspaceAggregateMode?.activeRelayUrl ?? null) === (aggTab.relayUrl ?? null)
              && activeSession === aggTab.sessionName
            )
          : s.name === activeSession;
        const isBrain = s.role === 'brain';
        const isPinned = aggTab ? false : pinned.has(s.name);
        const effectiveState = aggTab ? aggTab.state : s.state;
        const alertAllowed = !aggTab || (
          workspaceAggregateMode?.activeServerId === aggTab.serverId
          && (workspaceAggregateMode?.activeRelayUrl ?? null) === (aggTab.relayUrl ?? null)
        );
        const alertInProp = alertAllowed && effectiveState === 'idle' && (idleAlerts?.has(s.name) ?? false);
        const alertKey = item.tabKey;
        if (!alertInProp) {
          viewedActiveIdleAlertsRef.current.delete(alertKey);
        } else if (isActive) {
          viewedActiveIdleAlertsRef.current.add(alertKey);
        }
        // A completion pulse is meaningful only while the session is still idle
        // and has not already been viewed as active. Suppressing stale alerts on
        // deactivation avoids switching `.tab.alert.active` -> `.tab.alert` and
        // replaying the 6-blink red flash when leaving an already-stopped tab.
        const hasAlert = alertInProp && (isActive || !viewedActiveIdleAlertsRef.current.has(alertKey));
        const stateClass = isWorkingSessionState(effectiveState) ? 'busy' : effectiveState === 'idle' ? 'idle' : '';
        const offlineClass = aggTab && (!aggTab.serverOnline || aggTab.serverMissing || aggTab.sessionMissing)
          ? 'tab-workspace-offline'
          : '';
        const unsupportedClass = aggTab?.externalRelayUnsupported ? 'tab-workspace-unsupported' : '';
        const aggStatusKind = aggTab
          ? (aggTab.externalRelayUnsupported || aggTab.serverMissing || aggTab.sessionMissing || !aggTab.serverOnline)
              ? 'offline'
              : isWorkingSessionState(aggTab.state)
                ? 'busy'
                : aggTab.state === 'idle'
                  ? 'idle'
                  : aggTab.state === 'error'
                    ? 'error'
                    : 'stopped'
          : null;
        const classes = ['tab', isBrain ? 'brain' : '', s.incognito ? 'incognito' : '', isActive ? 'active' : '', stateClass, hasAlert ? 'alert' : '', isPinned ? 'pinned' : '', offlineClass, unsupportedClass].filter(Boolean).join(' ');
        const dropClass = dragIndicator?.idx === idx
          ? (dragIndicator.position === 'after' ? ' tab-drop-target-after' : ' tab-drop-target')
          : '';
        const draggingClass = draggingSession === item.tabKey ? ' tab-dragging' : '';
        const aggRelayBadgeText = aggTab?.isExternalRelay
          ? formatRelayBadgeHost(aggTab.relayUrl, aggTab.relayLabel)
          : '';
        const tabTitle = aggTab
          ? aggTab.externalRelayUnsupported
            ? `${aggRelayBadgeText || aggTab.relayUrl || aggTab.serverName} · ${t('workspace.externalRelayNativeOnly')}`
            : `${aggRelayBadgeText ? `${aggRelayBadgeText} · ` : ''}${aggTab.serverName} · ${s.agentType}${s.agentVersion ? ` ${s.agentVersion}` : ''} — ${aggTab.serverMissing ? t('workspace.server_missing') : aggTab.sessionMissing ? t('workspace.session_missing') : !aggTab.serverOnline ? t('workspace.server_offline') : aggTab.state}`
          : `${s.agentType}${s.agentVersion ? ` ${s.agentVersion}` : ''} — ${s.state}${isPinned ? ' (pinned)' : ''}`;
        const aggServerBadgeText = aggTab ? formatWorkspaceAggregateServerBadge(aggTab.serverName) : '';
        const aggColorKey = aggTab ? (aggTab.relayUrl ? `${aggTab.relayUrl}\0${aggTab.serverId}` : aggTab.serverId.trim()) : '';
        const aggServerColor = aggTab && aggregateServerColorMap
          ? aggregateServerColorMap.get(aggColorKey) ?? null
          : null;
        const aggBadgeStyle = aggServerColor
          ? ({
              '--agg-server-rgb': aggServerColor.rgb,
              '--agg-server-badge-fg': aggServerColor.badgeFg,
              '--agg-server-active-fg': aggServerColor.activeFg,
            } as Record<string, string>)
          : undefined;

        return (
          <div
            key={item.tabKey}
            data-session-name={s.name}
            data-tab-key={item.tabKey}
            data-server-id={aggTab?.serverId}
            class={`tab-wrap${draggingClass}${dropClass}`}
            draggable={renaming !== item.tabKey}
            onDragStart={(e) => onDragStart(e as DragEvent, idx)}
            onDragEnd={() => onDragEnd()}
            onDragOver={(e) => onDragOver(e as DragEvent, idx)}
            onDrop={(e) => onDrop(e as DragEvent, idx)}
          >
            {renaming === item.tabKey ? (
              <input
                ref={renameRef}
                class="tab-rename-input"
                autoFocus
                value={renameVal}
                onInput={(e) => setRenameVal((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
                  if (e.key === 'Escape') { renamingSessionNameRef.current = null; setRenaming(null); }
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
                aria-disabled={aggTab?.externalRelayUnsupported ? 'true' : undefined}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    clearSuppressNextClick();
                  }
                }}
                onClick={(e) => {
                  const suppressReason = shouldSuppressCompatMouseEvent(e as MouseEvent, 'click', instanceIdRef.current);
                  if (suppressReason !== null) {
                    if (suppressReason !== 'touch') {
                      clearSuppressNextClick();
                    }
                    return;
                  }
                  if (aggTab?.externalRelayUnsupported) return;
                  selectTab(item.tabKey);
                }}
                onContextMenu={(e) => openCtx(e, item)}
                onPointerDown={(e) => onTabPointerDown(e as PointerEvent, item)}
                onPointerMove={(e) => onTabPointerMove(e as PointerEvent)}
                onPointerUp={(e) => onTabPointerUp(e as PointerEvent)}
                onPointerCancel={(e) => onTabPointerCancel(e as PointerEvent)}
                onPointerLeave={(e) => onTabPointerLeave(e as PointerEvent)}
                onMouseDown={(e) => onTabMouseDown(e as MouseEvent, item)}
                onMouseMove={(e) => onTabMouseMove(e as MouseEvent)}
                onMouseUp={(e) => onTabMouseEnd(e as MouseEvent)}
                onMouseLeave={onTabMouseLeave}
                title={tabTitle}
              >
                <span class="tab-top-left-badges">
                  <sup
                    class="session-tab-seq"
                    data-testid={aggTab ? `workspace-tab-seq-${aggTab.tabId}` : `session-tab-seq-${s.name}`}
                    aria-hidden="true"
                  >
                    {idx + 1}
                  </sup>
                  {agentBadge(s.agentType)}
                  {aggTab && (
                    <span
                      class={`tab-server-badge${aggTab.serverOnline && !aggTab.serverMissing ? '' : ' is-offline'}`}
                      data-testid={`workspace-tab-server-${aggTab.tabId}`}
                      data-server-color-slot={aggServerColor?.id}
                      style={aggBadgeStyle}
                    >
                      {aggServerBadgeText}
                    </span>
                  )}
                  {aggTab?.isExternalRelay && (
                    <span
                      class={`tab-relay-badge${aggTab.externalRelayUnsupported ? ' is-unsupported' : ''}`}
                      data-testid={`workspace-tab-relay-${aggTab.tabId}`}
                      title={aggTab.externalRelayUnsupported ? t('workspace.externalRelayNativeOnly') : (aggTab.relayUrl ?? aggRelayBadgeText)}
                    >
                      {aggTab.externalRelayUnsupported
                        ? t('workspace.externalRelayNativeOnly')
                        : t('workspace.multiRelay.sourceBadge', { relay: aggRelayBadgeText })}
                    </span>
                  )}
                  <SharedStateIndicator state={s.sharedState} compact iconOnly />
                </span>
                {isPinned && <span class="tab-pin" aria-hidden="true">📌</span>}
                {aggTab ? (
                  <span class="tab-agg-main">
                    {aggStatusKind && (
                      <span
                        class={`tab-status-dot is-${aggStatusKind}`}
                        data-testid={`workspace-tab-status-${aggTab.tabId}`}
                        aria-hidden="true"
                      />
                    )}
                    <span class="tab-label-text">{aggTab.displayLabel}</span>
                    {effectiveState === 'error' && (
                      <span
                        class="tab-session-error"
                        role="img"
                        aria-label={s.error ?? t('session.state_error')}
                        title={s.error ?? t('session.state_error')}
                      >
                        ⚠️
                      </span>
                    )}
                  </span>
                ) : (
                  <>
                    <span class="tab-label-text">{getLabel(s)}</span>
                    {effectiveState === 'error' && (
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
                  </>
                )}
                {/* tool call indicator removed — too flashy */}
              </button>
            )}
          </div>
        );
      })}

      {workspaceAggregateMode ? (
        <button
          type="button"
          class="tab-add-btn workspace-tab-add-btn"
          data-testid="workspace-add-session-btn"
          onClick={workspaceAggregateMode.onOpenPicker}
          title={t('workspace.add_sessions')}
          aria-label={t('workspace.add_sessions')}
        >
          ＋
        </button>
      ) : (
        onNewSession && (
          <button class="tab-add-btn" onClick={onNewSession} title={t('session.new_btn', 'New session')}>＋</button>
        )
      )}
    </div>

      {ctx && (() => {
        if (ctx.aggregateTabId) {
          if (!workspaceAggregateMode) return null;
          const ctxAgg = workspaceAggregateMode.tabs.find((tab) => tab.tabId === ctx.aggregateTabId) ?? null;
          if (!ctxAgg) return null;
          const ctxSession = ctxAgg.liveSession ?? null;
          const isLiveActiveServer = Boolean(
            ctxSession
            && !ctxAgg.isExternalRelay
            && !ctxAgg.externalRelayUnsupported
            && workspaceAggregateMode.activeServerId === ctxAgg.serverId
            && !ctxAgg.serverMissing
            && !ctxAgg.sessionMissing,
          );
          const projectHasPinned = Boolean(
            isLiveActiveServer
            && ctxSession
            && sessions.some((s) => s.project === ctxSession.project && pinned.has(s.name)),
          );
          const canCloneSession = Boolean(
            isLiveActiveServer
            && ctxSession
            && ctxSession.role === 'brain'
            && !ctxSession.name.startsWith('deck_sub_')
            && ctxSession.userCreated !== false
            && (!canCloneSessionProp || canCloneSessionProp(ctxSession)),
          );
          const canCopySendCommand = Boolean(
            isLiveActiveServer
            && ctxSession?.name?.trim()
            && canSharedActorManageServer(ctxSession.sharedState),
          );
          return (
            <div ref={menuRef} class="tab-context-menu" style={{ left: menuX, top: menuY }}>
              <button
                class="menu-item session-action-menu-item"
                data-testid={`tab-ctx-workspace-remove-${ctxAgg.tabId}`}
                onClick={() => {
                  workspaceAggregateMode.onRemoveTab(ctxAgg);
                  setCtx(null);
                }}
              >
                <SessionActionMenuIcon kind="workspace-remove" />
                <span class="session-action-menu-label">{t('workspace.remove_from')}</span>
              </button>
              {!ctxAgg.isExternalRelay && !ctxAgg.externalRelayUnsupported && !ctxAgg.serverMissing && (
                <button
                  class="menu-item session-action-menu-item"
                  data-testid={`tab-ctx-workspace-jump-${ctxAgg.tabId}`}
                  onClick={() => {
                    workspaceAggregateMode.onJumpToServer(ctxAgg);
                    setCtx(null);
                  }}
                >
                  <SessionActionMenuIcon kind="jump-server" />
                  <span class="session-action-menu-label">{t('workspace.jump_to_server')}</span>
                </button>
              )}
              {isLiveActiveServer && ctxSession && (
                <>
                  <div class="menu-divider" />
                  <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctxSession.project); setCtx(null); }}>
                    <SessionActionMenuIcon kind="restart" />
                    <span class="session-action-menu-label">{t('session.restart_plain', 'Restart')}</span>
                  </button>
                  <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctxSession.project, true); setCtx(null); }}>
                    <SessionActionMenuIcon kind="new" />
                    <span class="session-action-menu-label">{t('session.start_fresh', 'Start fresh')}</span>
                  </button>
                  <button class="menu-item session-action-menu-item" onClick={() => startRename(ctxSession, ctxAgg.tabId)}>
                    <SessionActionMenuIcon kind="rename" />
                    <span class="session-action-menu-label">{t('session.rename_plain', 'Rename')}</span>
                  </button>
                  {onOpenSessionSettings && (
                    <button class="menu-item session-action-menu-item" onClick={() => { onOpenSessionSettings(ctxSession); setCtx(null); }}>
                      <SessionActionMenuIcon kind="settings" />
                      <span class="session-action-menu-label">{t('session.settings', 'Settings')}</span>
                    </button>
                  )}
                  {onCloneSession && canCloneSession && (
                    <button class="menu-item session-action-menu-item" onClick={() => { onCloneSession(ctxSession); setCtx(null); }}>
                      <SessionActionMenuIcon kind="clone" />
                      <span class="session-action-menu-label">{t('session.clone.menu', 'Copy session')}</span>
                    </button>
                  )}
                  {canCopySendCommand && (
                    <button
                      class="menu-item session-action-menu-item"
                      data-testid="tab-ctx-copy-send-command"
                      onClick={() => {
                        const command = formatImcodesSendCommand(ctxSession.name);
                        setCtx(null);
                        if (!command) return;
                        copyToClipboard(
                          command,
                          () => onSuccessToast?.(t('session.copy_send_command_copied', { command })),
                          () => onErrorToast?.(t('session.copy_send_command_failed')),
                        );
                      }}
                    >
                      <SessionActionMenuIcon kind="copy-command" />
                      <span class="session-action-menu-label">{t('session.copy_send_command')}</span>
                    </button>
                  )}
                  {onShareSession && (
                    <button class="menu-item session-action-menu-item" onClick={() => { onShareSession(ctxSession); setCtx(null); }}>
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
                          setStopConfirmProject(ctxSession.project);
                          setStopConfirmLevel(0);
                          setCtx(null);
                        }}
                      >
                        <SessionActionMenuIcon kind={projectHasPinned ? 'unpin' : 'stop'} />
                        <span class="session-action-menu-label">{projectHasPinned ? t('session.unpin_to_stop') : t('session.stop_plain', 'Stop')}</span>
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          );
        }
        const ctxSession = sessions.find((s) => s.name === ctx.sessionName) ?? null;
        if (!ctxSession) return null;
        // Pinned tabs can't be stopped — user must unpin first. Check both the
        // right-clicked session and any sibling sessions of the same project,
        // since `Stop` terminates the whole project (all its tmux processes).
        const projectHasPinned = sessions.some((s) => s.project === ctxSession.project && pinned.has(s.name));
        const canCloneSession = ctxSession.role === 'brain'
          && !ctxSession.name.startsWith('deck_sub_')
          && ctxSession.userCreated !== false
          && (!canCloneSessionProp || canCloneSessionProp(ctxSession));
        const inWorkspaceAggregate = Boolean(
          workspaceAggregateServerId
          && hasWorkspaceAggregateItem(workspaceAggregateItems ?? [], workspaceAggregateServerId, ctxSession.name),
        );
        const canToggleWorkspaceAggregate = Boolean(
          onToggleWorkspaceAggregate
          && workspaceAggregateServerId
          && !ctxSession.name.startsWith('deck_sub_'),
        );
        const canCopySendCommand = Boolean(
          ctxSession.name?.trim()
          && canSharedActorManageServer(ctxSession.sharedState),
        );
        return (
        <div ref={menuRef} class="tab-context-menu" style={{ left: menuX, top: menuY }}>
          <button class="menu-item session-action-menu-item" onClick={() => togglePin(ctxSession.name)}>
            <SessionActionMenuIcon kind={pinned.has(ctxSession.name) ? 'unpin' : 'pin'} />
            <span class="session-action-menu-label">{pinned.has(ctxSession.name) ? t('session.unpin_plain', 'Unpin') : t('session.pin_plain', 'Pin')}</span>
          </button>
          {canToggleWorkspaceAggregate && (
            <button
              class="menu-item session-action-menu-item"
              data-testid={`tab-ctx-workspace-toggle-${ctxSession.name}`}
              onClick={() => {
                onToggleWorkspaceAggregate!({
                  serverId: workspaceAggregateServerId!,
                  serverName: workspaceAggregateServerName ?? undefined,
                  sessionName: ctxSession.name,
                  label: ctxSession.label ?? undefined,
                  project: ctxSession.project,
                  agentType: ctxSession.agentType,
                });
                setCtx(null);
              }}
            >
              <SessionActionMenuIcon kind={inWorkspaceAggregate ? 'workspace-remove' : 'workspace-add'} />
              <span class="session-action-menu-label">
                {inWorkspaceAggregate ? t('workspace.remove_from') : t('workspace.add_to')}
              </span>
            </button>
          )}
          <div class="menu-divider" />
          <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctxSession.project); setCtx(null); }}>
            <SessionActionMenuIcon kind="restart" />
            <span class="session-action-menu-label">{t('session.restart_plain', 'Restart')}</span>
          </button>
          <button class="menu-item session-action-menu-item" onClick={() => { onRestartProject(ctxSession.project, true); setCtx(null); }}>
            <SessionActionMenuIcon kind="new" />
            <span class="session-action-menu-label">{t('session.start_fresh', 'Start fresh')}</span>
          </button>
          <button class="menu-item session-action-menu-item" onClick={() => startRename(ctxSession)}>
            <SessionActionMenuIcon kind="rename" />
            <span class="session-action-menu-label">{t('session.rename_plain', 'Rename')}</span>
          </button>
          {onOpenSessionSettings && (
            <button class="menu-item session-action-menu-item" onClick={() => { onOpenSessionSettings(ctxSession); setCtx(null); }}>
              <SessionActionMenuIcon kind="settings" />
              <span class="session-action-menu-label">{t('session.settings', 'Settings')}</span>
            </button>
          )}
          {onCloneSession && canCloneSession && (
            <button class="menu-item session-action-menu-item" onClick={() => { onCloneSession(ctxSession); setCtx(null); }}>
              <SessionActionMenuIcon kind="clone" />
              <span class="session-action-menu-label">{t('session.clone.menu', 'Copy session')}</span>
            </button>
          )}
          {canCopySendCommand && (
            <button
              class="menu-item session-action-menu-item"
              data-testid="tab-ctx-copy-send-command"
              onClick={() => {
                const command = formatImcodesSendCommand(ctxSession.name);
                setCtx(null);
                if (!command) return;
                copyToClipboard(
                  command,
                  () => onSuccessToast?.(t('session.copy_send_command_copied', { command })),
                  () => onErrorToast?.(t('session.copy_send_command_failed')),
                );
              }}
            >
              <SessionActionMenuIcon kind="copy-command" />
              <span class="session-action-menu-label">{t('session.copy_send_command')}</span>
            </button>
          )}
          {onShareSession && (
            <button class="menu-item session-action-menu-item" onClick={() => { onShareSession(ctxSession); setCtx(null); }}>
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
                  setStopConfirmProject(ctxSession.project);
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
    </>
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
      || !!left.sharedState?.outgoing !== !!right.sharedState?.outgoing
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

function sameAggregateMode(
  a: WorkspaceAggregateTabsProps | null | undefined,
  b: WorkspaceAggregateTabsProps | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.activeServerId === b.activeServerId
    && (a.activeRelayUrl ?? null) === (b.activeRelayUrl ?? null)
    && a.tabs === b.tabs
    && a.onSelectTab === b.onSelectTab
    && a.onReorder === b.onReorder
    && a.onRemoveTab === b.onRemoveTab
    && a.onJumpToServer === b.onJumpToServer
    && a.onOpenPicker === b.onOpenPicker;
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
  && prev.onSuccessToast === next.onSuccessToast
  && prev.onErrorToast === next.onErrorToast
  && prev.renameRequest === next.renameRequest
  && prev.sessionsLoaded === next.sessionsLoaded
  && prev.pinned === next.pinned
  && prev.setPinnedArr === next.setPinnedArr
  && prev.tabOrder === next.tabOrder
  && prev.setTabOrder === next.setTabOrder
  && prev.tabOrderHydrated === next.tabOrderHydrated
  && sameAggregateMode(prev.workspaceAggregateMode, next.workspaceAggregateMode)
  && prev.workspaceAggregateServerId === next.workspaceAggregateServerId
  && prev.workspaceAggregateServerName === next.workspaceAggregateServerName
  && prev.workspaceAggregateItems === next.workspaceAggregateItems
  && prev.onToggleWorkspaceAggregate === next.onToggleWorkspaceAggregate
));
