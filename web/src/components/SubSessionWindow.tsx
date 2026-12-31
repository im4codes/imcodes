/**
 * SubSessionWindow — floating, draggable/resizable window for a sub-session.
 * Uses the full SessionControls for input (same as the main session).
 */
import { recordPerfRender } from '../perf-render-debug.js';
import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { getActiveThinkingTs, getActiveStatusText, getTailSessionStateInfo, hasActiveToolCall } from '../thinking-utils.js';
import { recordCost, type CostTrackerScope } from '../cost-tracker.js';
import { resolveAuthoritativeTimelineSignals, resolveTimelineBackedSessionState } from '../session-live-status.js';
import { formatLabel } from '../format-label.js';
import { TerminalView } from './TerminalView.js';
import { createWsTerminalTransport } from '../ws-terminal-transport.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import { ChatView } from './ChatView.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { SubSessionTaskTitle } from './SubSessionTaskTitle.js';
import { FileBrowser, type FileBrowserPreviewRequest, type FileBrowserRevealRequest } from './FileBrowser.js';
import { useNodeGroupsNav } from './node-groups-nav.js';
import { StableSessionControls as SessionControls } from './StableSessionControls.js';
import { UsageFooter } from './UsageFooter.js';
import { FloatingPanel } from './FloatingPanel.js';
import { DesktopWindowMaximizeButton } from './DesktopWindowMaximizeButton.js';
import { DaemonRemoteDesktopControl } from './DaemonRemoteDesktopControl.js';
import type { MachineListItem } from '../api/machines.js';
import { requestActiveTimelineRefreshAfterUserAction, useTimeline } from '../hooks/useTimeline.js';
import { usePendingDaemonModelSwitch } from '../hooks/usePendingDaemonModelSwitch.js';
import { useTerminalRawHold } from '../hooks/useTerminalRawHold.js';
import { collectHistoryAskQuestionSnapshot, type HistoryAskQuestionSnapshot, type TrailingAskQuestion } from '../find-pending-question.js';
import { hasActiveTimelineTurn, hasPendingUserSend } from '../timeline-running.js';
import { getLatestTransportActivityDetail } from '../transport-activity-status.js';
import { useSwipeBack } from '../hooks/useSwipeBack.js';
import { getActiveCssZoom, UI_SCALE_EVENT } from '../ui-scale.js';
import { useQuickData } from './QuickInputPanel.js';
import { useSharedGitChangesCount } from '../git-status-store.js';
import type { WsClient } from '../ws-client.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { buildTargetAccountKey, resolveStickyTargetAccountUserId, type StickyTargetAccountEntry } from '../stores/auth-scope.js';
import { dispatchSessionSend } from '../session-send-transport.js';
import {
  markReconnectOutboxEntryHttpAccepted,
  markReconnectOutboxEntryRetryable,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
} from '../util/reconnect-send-outbox.js';
import {
  formatSessionSendErrorMessage,
  isTerminalSessionSendError,
} from '../util/send-error-classification.js';
import type { TerminalDiff, SessionInfo } from '../types.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import { doesTimelineEventMatchSessionInstance, type SessionSwitchBaseline, type SessionSwitchComparable } from '../session-state-updates.js';
import { isShareScopedState, type SharedStateSummary } from '../tab-sharing-ui.js';
import type { SubSession } from '../hooks/useSubSessions.js';
import { extractLatestUsage } from '../usage-data.js';
import { IdleFlashLayer } from './IdleFlashLayer.js';
import { useIdleFlashPlayback } from '../hooks/useIdleFlashPlayback.js';
import { useExecutionRouting } from '../hooks/useExecutionRouting.js';
import { useExecutionCloneLaunch } from '../hooks/useExecutionCloneLaunch.js';
import { resolveSubSessionRuntimeType } from '../runtime-type.js';
import { shouldSuppressSubSessionBarForKeyboard } from '../mobile-keyboard.js';
import { DESKTOP_WINDOW_IDS } from '../window-stack.js';
import { focusComposerElement } from '../util/composer-focus.js';
import { startFloatingWindowDrag, startFloatingWindowResize } from './window-drag.js';
import {
  clampGeometryFullyIntoWorkspace,
  clampGeometryToWorkspace,
  isWindowChromeDoubleClickTarget,
  normalizeWindowGeometry,
  reserveWorkspaceBottom,
  resolveSessionTabsBottom,
  shouldPersistGeometry,
  viewportWorkspaceBelowSessionTabs,
  type WindowGeometry,
  type WorkspaceBounds,
} from '../desktop-window-maximize.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import { loadLegacyCodexModelPreferenceForModelessSession } from '../codex-model-preference.js';
import { DEFAULT_SUBSESSION_ACCENT_COLOR } from '../subsession-accent-colors.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import type { SessionSettingsOpenIntent } from '../session-settings-open-intent.js';
import { usePendingTaskQuote, type PendingTaskQuotePayload } from '../hooks/usePendingTaskQuote.js';
import type { PendingTaskPanelCollapseTarget } from '../task-pair-panel-state.js';
import { useStableCallback } from '../hooks/useStableCallback.js';
import type { ChatLocalWebPreviewOpenHandler } from './ChatLoopbackLink.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';
import { RESIZE_DIRS, resizeHandleClass, resizeHandleHoverEvents, type ResizeDir } from './window-resize.js';

function isExecutionCloneTemplateLike(sub: { executionCloneKind?: string | null; parentRunId?: string | null }): boolean {
  return sub.executionCloneKind === EXECUTION_CLONE_KIND || typeof sub.parentRunId === 'string';
}

type GetMaximizeBounds = () => WorkspaceBounds | null;

interface Props {
  sub: SubSession;
  ws: WsClient | null;
  connected: boolean;
  /** Whether this is the focused/topmost visible sub-session window. */
  active: boolean;
  /** False while its owning main-session tab is hidden; the mounted window and
   * chat state are retained so returning to the tab never rebuilds a blank pane. */
  visible?: boolean;
  /** Split executor visit: start collapsed without changing session filtering or saved preferences. */
  taskPairPanelVisitKey?: string;
  /** Render task-pair details in this window; split pairs show them only on the auditor side. */
  showTaskPairPanel?: boolean;
  /** Pair split metadata; absent for ordinary sub-session windows. */
  pairTaskTitle?: string | null;
  pairRole?: 'executor' | 'auditor' | null;
  /** Report the trailing pending ask.question (or null) for dialog re-surface. */
  onPendingQuestion?: (sessionName: string, q: TrailingAskQuestion | null) => void;
  /** Reconcile the full history snapshot of pending questions for this session. */
  onReconcilePendingQuestions?: (sessionName: string, snapshot: HistoryAskQuestionSnapshot) => void;
  /** Submit an inline timeline answer for a trailing ask.question event. */
  onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
  /** Notify parent when this sub-session window switches between chat and terminal mode. */
  onViewModeChange?: (sessionName: string, viewMode: 'chat' | 'terminal') => void;
  idleFlashToken?: number;
  onDiff: (sessionName: string, apply: (d: TerminalDiff) => void) => void | (() => void);
  onHistory: (sessionName: string, apply: (c: string) => void) => void;
  onMinimize: () => void;
  /** Leave this task's paired layout without stopping either session. */
  onClosePairSplit?: () => void;
  onClose: () => void;
  maximized?: boolean;
  onToggleMaximized?: () => void;
  onRestoreBeforeClose?: () => void;
  getMaximizeBounds?: GetMaximizeBounds;
  desktopLayoutCapable?: boolean;
  onRestart: () => void;
  onRename: () => void;
  onSettings?: (intent?: SessionSettingsOpenIntent) => void;
  onShareSession?: (session: SessionInfo, subSessionId?: string | null) => void;
  onErrorToast?: (message: string) => void;
  onSuccessToast?: (message: string) => void;
  onViewRepo?: () => void;
  onTransportConfigSaved?: (transportConfig: Record<string, unknown> | null) => void;
  onSessionSaved?: (fields: { type?: string; requestedModel?: string | null; activeModel?: string | null; modelDisplay?: string | null; ccPreset?: string | null }) => void;
  getLatestSession?: () => SessionSwitchComparable | null | undefined;
  onSessionSwitchCommit?: (
    sessionName: string,
    baseline: SessionSwitchBaseline | null,
    applied: AppliedSessionRestartState | null,
  ) => void;
  /** Open the standalone CC Preset manager dialog (undefined for restricted shared actors). */
  onOpenCcPresetManager?: () => void;
  onLiveSessionStateChange?: (state: SubSession['state']) => void;
  /** Open a file preview in the shared floating preview host. */
  onPreviewFile?: (request: FileBrowserPreviewRequest) => void;
  /** Open a deliverable file or directory in a standalone file browser window. */
  onRevealDirectory?: (request: FileBrowserRevealRequest) => void;
  /** Open a loopback URL in the shared local-web-preview host. */
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  /** Open a Cloud Docs preview by document ID. */
  onCloudDocClick?: (docId: string) => void;
  /** Open a Remote Desktop window by nodeId or serverId. */
  onRemoteDesktopClick?: (targetId: string) => void;
  /** Jump to the source server and project session from a cross-machine collab card. */
  onCollabJump?: (target: CollabJumpTarget) => void;
  zIndex: number;
  onFocus: () => void;
  /**
   * Owner-child stack integration for the delegated desktop file-browser
   * window owned by this sub-session. When supplied (desktop only), the
   * child file-browser sources its z-index from the shared stack and
   * notifies open/focus/close transitions so banded ordering keeps the
   * child above its owner while a newer unrelated peer can still sit
   * above the entire owner-child group.
   *
   * Mobile renders an inline overlay and ignores these props.
   */
  desktopFileBrowserZIndex?: number;
  onDesktopFileBrowserOpen?: () => void;
  onDesktopFileBrowserFocus?: () => void;
  onDesktopFileBrowserClose?: () => void;
  /** Optional: register this sub-session's composer `.controls-input` element with app.tsx. */
  onInputRef?: (el: HTMLDivElement | null) => void;
  /** Optional: register this sub-session's chat scroll-to-bottom callback with app.tsx. */
  onChatScrollFn?: (fn: (opts?: { passive?: boolean }) => boolean | void) => void;
  /** Whether this sub-session is currently pinned in the sub-session bar. */
  sessionPinned?: boolean;
  /** Whether pinning also excludes this sub-session from Task Pairs. */
  pinExcludesPairs?: boolean;
  /** Toggle pin state for this sub-session (receives `sub.sessionName`). */
  onToggleSessionPin?: (sessionName: string) => void;
  /** Optional: called to pin this sub-session to the sidebar. Passes current viewMode. */
  onPin?: (viewMode: 'terminal' | 'chat') => void;
  sessions?: SessionInfo[];
  subSessions?: Array<{
    sessionName: string;
    type: string;
    label?: string | null;
    state: string;
    parentSession?: string | null;
    executionCloneKind?: string | null;
    parentRunId?: string | null;
    executionTemplateEligible?: boolean;
    executionTemplateIneligibleReason?: string;
  }>;
  serverId?: string;
  externalRelayOrigin?: string | null;
  pendingPrefillText?: string | null;
  onPendingPrefillApplied?: () => void;
  pendingSharedUpload?: PendingSharedSessionUpload | null;
  onPendingSharedUploadConsumed?: (id: string) => void;
  pendingTaskQuote?: PendingTaskQuotePayload | null;
  onPendingTaskQuoteConsumed?: (nonce: number) => void;
  pendingVoiceOpenNonce?: number | null;
  onPendingVoiceOpenConsumed?: (nonce: number) => void;
  onVersionSensitiveAction?: (featureLabel: string, action: () => void) => void;
  detectedModelHint?: string;
  /** Whether this sub-session is participating in an active P2P discussion. */
  inP2p?: boolean;
  sharedState?: SharedStateSummary | null;
  accentColor?: string;
  /**
   * Whether the daemon behind `serverId` is currently reachable. Gates the
   * remote-desktop quick-open/install button placed to the left of this
   * window's own file-browser toggle — same machine `serverId` and the
   * nested FileBrowser already target, same signal the main-session toolbar
   * uses for its own DaemonRemoteDesktopControl.
   */
  daemonOnline?: boolean;
  /** Opens the remote-desktop workspace for a machine. Same callback the main-session toolbar passes to its own DaemonRemoteDesktopControl. */
  onOpenRemoteDesktop?: (machine: MachineListItem) => void;
  /** This user owns the daemon: its remote-desktop button may offer setup. */
  remoteDesktopCanSetUp?: boolean;
  /** Allow opening DocShare controls from embedded FileBrowser instances (false for shared-in callers). */
  canManageFileShares?: boolean;
  /** Explicit account scope for capability cache isolation (omitted = unauthenticated/unscoped). */
  accountScope?: string;
  /** Pass down task navigation overlay collapse intent to target session panel. */
  pendingCollapseOverlay?: PendingTaskPanelCollapseTarget | boolean | null;
  /** Notified when target session panel consumes pending collapse intent. */
  onPendingCollapseConsumed?: (nonce?: number) => void;
}

type ViewMode = 'terminal' | 'chat';

const IDLE_HISTORY_STATUS = {
  phase: 'idle',
  steps: {
    cache: 'skipped',
    textTail: 'skipped',
    daemon: 'skipped',
    http: 'skipped',
    older: 'skipped',
  },
} as const;

const LOCAL_KEY = (id: string) => `rcc_subsession_${id}`;
const DEFAULT_W = 1120;
const DEFAULT_H = 860;
const MIN_W = 600;
const MIN_H = 400;
const MOBILE_WINDOW_VERTICAL_INSET_PX = 2;
// Mobile sub-session windows should only clear the bottom sub-session
// launcher/card area. Parent usage footers and composers can sit behind
// the overlay; counting them pushes the window too high.
const MOBILE_SUBSESSION_BAR_SELECTORS = [
  '.subcard-bar',
] as const;

function resolveMobileSessionTabsBottom(doc: Document = document): number {
  const sharedBottom = resolveSessionTabsBottom(doc);
  const tabBar = doc.querySelector<HTMLElement>('.tab-bar');
  const outerBottom = tabBar ? Math.max(0, Number(tabBar.getBoundingClientRect().bottom) || 0) : 0;
  return Math.ceil(Math.max(sharedBottom, outerBottom));
}

function getExternalMobileSubSessionBarElements(doc: Document = document): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const candidates: HTMLElement[] = [];
  for (const selector of MOBILE_SUBSESSION_BAR_SELECTORS) {
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(selector))) {
      if (seen.has(el)) continue;
      if (el.closest('.subsession-window')) continue;
      seen.add(el);
      candidates.push(el);
    }
  }
  return candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
}

export function measureMobileSubSessionBarHeight(
  doc: Document = document,
  viewportHeight = window.visualViewport?.height ?? window.innerHeight,
): number {
  const elements = getExternalMobileSubSessionBarElements(doc);
  if (elements.length === 0) return 0;

  const visibleTops = elements
    .map((el) => el.getBoundingClientRect())
    .filter((rect) => rect.height > 0 && rect.bottom > 0 && rect.top < viewportHeight)
    .map((rect) => Math.max(0, rect.top));
  if (visibleTops.length > 0) {
    return Math.ceil(Math.max(0, viewportHeight - Math.min(...visibleTops)));
  }

  return Math.ceil(elements.reduce((total, el) => total + Math.max(0, el.offsetHeight), 0));
}

function isMobileSubSessionBarSuppressed(doc: Document = document): boolean {
  return shouldSuppressSubSessionBarForKeyboard(doc);
}

function getInitialMobileSubSessionBarHeight(isMobile: boolean): number {
  if (!isMobile || typeof document === 'undefined') return 0;
  if (isMobileSubSessionBarSuppressed()) return 0;
  return measureMobileSubSessionBarHeight();
}

function currentDesktopBounds(): WorkspaceBounds {
  return reserveWorkspaceBottom(viewportWorkspaceBelowSessionTabs({
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    minW: MIN_W,
    minH: MIN_H,
  }));
}

function clampDesktopGeom(geom: WindowGeometry, options?: { minW?: number; minH?: number }): WindowGeometry {
  const bounds = currentDesktopBounds();
  return clampGeometryFullyIntoWorkspace(geom, bounds, {
    minW: options?.minW ?? MIN_W,
    minH: options?.minH ?? MIN_H,
  });
}

function clampMaximizedGeom(bounds: WorkspaceBounds): WindowGeometry {
  const workspace = currentDesktopBounds();
  const minW = Math.min(MIN_W, workspace.w);
  const minH = Math.min(MIN_H, workspace.h);
  return clampGeometryToWorkspace({
    x: bounds.x,
    y: bounds.y,
    w: Math.max(bounds.w, minW),
    h: Math.max(bounds.h, minH),
  }, workspace, {
    minW,
    minH,
    visibleMargin: 0,
  });
}

function loadLocal(id: string): { geom: WindowGeometry; viewMode: ViewMode } {
  const bounds = currentDesktopBounds();
  const defaultW = Math.min(DEFAULT_W, Math.max(MIN_W, bounds.w));
  const defaultH = Math.min(DEFAULT_H, Math.max(MIN_H, bounds.h));
  const fallback = {
    x: bounds.x + Math.max(0, Math.round((bounds.w - defaultW) / 2)),
    y: bounds.y + Math.max(0, Math.round((bounds.h - defaultH) / 2)),
    w: defaultW,
    h: defaultH,
  };
  try {
    const raw = localStorage.getItem(LOCAL_KEY(id));
    if (raw) {
      const parsed = JSON.parse(raw) as { geom?: unknown; viewMode?: unknown; isSplit?: boolean };
      const isSplit = Boolean(parsed.isSplit || (parsed.geom as { isSplit?: boolean } | undefined)?.isSplit);
      const minW = isSplit ? Math.min(MIN_W, Math.max(200, (parsed.geom as { w?: number } | undefined)?.w ?? MIN_W)) : MIN_W;
      const minH = isSplit ? Math.min(MIN_H, Math.max(150, (parsed.geom as { h?: number } | undefined)?.h ?? MIN_H)) : MIN_H;
      return {
        geom: clampDesktopGeom(normalizeWindowGeometry(parsed.geom, fallback), { minW, minH }),
        viewMode: parsed.viewMode === 'terminal' || parsed.viewMode === 'chat' ? parsed.viewMode : 'chat',
      };
    }
  } catch { /* ignore */ }
  return { geom: clampDesktopGeom(fallback), viewMode: 'chat' };
}

function saveLocal(id: string, geom: WindowGeometry, viewMode: ViewMode) {
  try {
    localStorage.setItem(LOCAL_KEY(id), JSON.stringify({ geom, viewMode }));
  } catch { /* ignore */ }
}

export function SubSessionWindow({
  sub, ws, connected, active, visible = true, taskPairPanelVisitKey, showTaskPairPanel = true, pairTaskTitle = null, pairRole = null, onPendingQuestion, onReconcilePendingQuestions, onAskAnswer, onViewModeChange, idleFlashToken, onDiff, onHistory, onMinimize, onClosePairSplit, onClose, maximized = false, onToggleMaximized, onRestoreBeforeClose, getMaximizeBounds, desktopLayoutCapable = true, onRestart, onRename, onSettings, onShareSession, onErrorToast, onSuccessToast, onViewRepo, onTransportConfigSaved, onSessionSaved, getLatestSession, onSessionSwitchCommit, onOpenCcPresetManager, onLiveSessionStateChange, onPreviewFile, onRevealDirectory, onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onCollabJump, zIndex, onFocus, onChatScrollFn, desktopFileBrowserZIndex, onDesktopFileBrowserOpen, onDesktopFileBrowserFocus, onDesktopFileBrowserClose, onInputRef, sessionPinned = false, pinExcludesPairs = false, onToggleSessionPin, onPin, sessions, subSessions, serverId, externalRelayOrigin: externalRelayOriginProp, pendingPrefillText, onPendingPrefillApplied, pendingSharedUpload, onPendingSharedUploadConsumed, pendingTaskQuote, onPendingTaskQuoteConsumed, pendingVoiceOpenNonce, onPendingVoiceOpenConsumed, onVersionSensitiveAction, detectedModelHint, inP2p, sharedState, accentColor = DEFAULT_SUBSESSION_ACCENT_COLOR, daemonOnline, onOpenRemoteDesktop, remoteDesktopCanSetUp = true, canManageFileShares = true, accountScope, pendingCollapseOverlay, onPendingCollapseConsumed,
}: Props) {
  recordPerfRender(visible ? 'SubSessionWindow:visible' : 'SubSessionWindow:hidden');
  const effectiveCostServerId = serverId ?? sub.serverId ?? null;
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const matchedWs = ws && doesWsMatchTarget(ws, effectiveCostServerId ?? undefined, normalizedPropRelayOrigin) ? ws : null;
  const [quickCollabOpenNonce, setQuickCollabOpenNonce] = useState(0);
  const handleOpenQuickCollabManager = useCallback(() => {
    setQuickCollabOpenNonce((n) => n + 1);
  }, []);
  const effectiveCanManageFileShares = canManageFileShares && !isShareScopedState(sharedState);
  const { t } = useTranslation();
  const activeIdleFlashToken = useIdleFlashPlayback(idleFlashToken, visible);
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  const isDesktopMaximized = desktopLayoutCapable && maximized;
  const swipeBackRef = useSwipeBack(isMobile ? onMinimize : null);

  // ── Shared git-changes cache for the 📁 badge ─────────────────────────────
  // Uses the same git-status-store as the main session and FileBrowser.
  // When no FileBrowser list consumer is mounted, sends lightweight summaryOnly
  // count requests; when cwd matches FileBrowser, shares/reuses its updates.
  // Gated on `visible` so hidden/minimized retained windows don't poll every 30s.
  const gitChangesCount = useSharedGitChangesCount(matchedWs, visible ? (sub.cwd ?? null) : null, { serverId });

  // Always pass sessionName + ws so useTimeline keeps its cache warm.
  // active flag is only for rendering — timeline state should persist across minimize/restore.
  const {
    events,
    refreshing,
    historyStatus: timelineHistoryStatus,
    addOptimisticUserMessage,
    markOptimisticFailed,
    removeOptimisticMessage,
    retryOptimisticMessage,
    forceRefresh: timelineForceRefresh,
    loadingOlder,
    hasOlderHistory,
    loadOlderEvents,
    historyGap,
    loadMessageContext,
    loadedTimelineRanges,
  } = useTimeline(sub.sessionName, ws, serverId, {
    ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
    // Exactly one focused/topmost window owns opportunistic recovery. Other
    // visible windows stay subscribed and cache-warm, but must not all launch
    // HTTP/IDB work together when the browser resumes after sleep.
    isActiveSession: active,
    isVisible: visible,
    subscriptionMode: visible ? 'full' : 'summary',
    // Keep visible inactive windows live-subscribed, but defer their expensive
    // history/IDB bootstrap until focus. This preserves the full live stream
    // contract without issuing N large history reads during startup.
    // On-screen windows must paint their local cache and obtain one bounded
    // tail/delta even before focus; hidden windows defer bootstrap entirely.
    bootstrapWhenVisible: visible,
    incognito: sub.incognito,
    authoritativeSessionState: sub.state,
    ...(sub.authoritativeIdleAt !== undefined ? { authoritativeIdleAt: sub.authoritativeIdleAt } : {}),
    ...(sub.sessionInstanceId !== undefined ? { sessionInstanceId: sub.sessionInstanceId } : {}),
    ...(sub.runtimeEpoch !== undefined ? { runtimeEpoch: sub.runtimeEpoch } : {}),
  });

  // Re-surface a still-pending question in the dedicated dialog from history
  // (only the focused window, to avoid multiple windows racing the app dialog).
  useEffect(() => {
    if (!active || (!onPendingQuestion && !onReconcilePendingQuestions)) return;
    const snapshot = collectHistoryAskQuestionSnapshot(events, { nowMs: Date.now() });
    if (onReconcilePendingQuestions) {
      onReconcilePendingQuestions(sub.sessionName, snapshot);
      return;
    }
    onPendingQuestion?.(sub.sessionName, snapshot.trailing);
    for (const question of snapshot.asyncQuestions) onPendingQuestion?.(sub.sessionName, question);
  }, [active, onPendingQuestion, onReconcilePendingQuestions, sub.sessionName, events]);
  const historyStatus = timelineHistoryStatus ?? IDLE_HISTORY_STATUS;
  const quickData = useQuickData();

  // Earliest ts of the current continuous thinking sequence (shared logic).
  const rawActiveThinkingTs = useMemo(() => getActiveThinkingTs(events), [events]);

  // Extract active agent status (e.g. "Reading file...")
  const rawStatusText = useMemo(() => getActiveStatusText(events), [events]);
  const rawActiveToolCall = useMemo(() => hasActiveToolCall(events), [events]);
  const pendingUserSend = useMemo(() => hasPendingUserSend(events), [events]);
  const transportActivityDetail = useMemo(() => getLatestTransportActivityDetail(events), [events]);
  const timelineSessionStateInfo = useMemo(() => getTailSessionStateInfo(events), [events]);
  const timelineLastEventTs = events.length > 0 ? (events[events.length - 1]?.ts ?? null) : null;
  const rawActiveTimelineTurn = useMemo(() => hasActiveTimelineTurn(events), [events]);
  const {
    staleByAuthoritativeIdle,
    activeThinkingTs,
    activeToolCall,
    activeTimelineTurn,
    statusText,
  } = useMemo(() => resolveAuthoritativeTimelineSignals({
    sessionState: sub.state,
    authoritativeIdleAt: sub.authoritativeIdleAt,
    timelineLastEventTs,
    activeThinkingTs: rawActiveThinkingTs,
    activeToolCall: rawActiveToolCall,
    activeTimelineTurn: rawActiveTimelineTurn,
    statusText: rawStatusText,
  }), [rawActiveThinkingTs, rawActiveTimelineTurn, rawActiveToolCall, rawStatusText, sub.authoritativeIdleAt, sub.state, timelineLastEventTs]);
  const timelineSessionState = timelineSessionStateInfo.state;
  const liveSessionState = useMemo(
    () => resolveTimelineBackedSessionState({
      timelineState: timelineSessionState,
      sessionState: sub.state,
      activeThinking: !!activeThinkingTs,
      activeToolCall,
      activeTransportTurn: activeTimelineTurn,
      authoritativeIdleAt: sub.authoritativeIdleAt,
      timelineStateTs: timelineSessionStateInfo.ts,
      timelineLastEventTs,
    }),
    [activeThinkingTs, activeTimelineTurn, activeToolCall, sub.authoritativeIdleAt, sub.state, timelineLastEventTs, timelineSessionState, timelineSessionStateInfo.ts],
  );

  const handleLiveSessionStateChange = useStableCallback((state: SubSession['state']) => {
    onLiveSessionStateChange?.(state);
  });

  const hasNewerActiveEvidence = !staleByAuthoritativeIdle && (!!activeThinkingTs || activeToolCall || activeTimelineTurn);
  useEffect(() => {
    if (!liveSessionState || liveSessionState === sub.state) return;
    if (liveSessionState === 'idle' && hasNewerActiveEvidence) return;
    if (liveSessionState === 'running' || liveSessionState === 'idle' || liveSessionState === 'queued') {
      handleLiveSessionStateChange(liveSessionState as SubSession['state']);
    }
  }, [liveSessionState, sub.state, hasNewerActiveEvidence, handleLiveSessionStateChange]);

  // Dedicated per-sub-session file browser state. Each sub-session has its own
  // cwd, so opening 📁 here should browse THIS sub-session's working directory
  // (not the parent main session's). The mobile overlay is portaled to body so
  // the sub-session's lower stacking context cannot trap it below app chrome.
  const [showFileBrowser, setShowFileBrowser] = useState(false);
  const baseOpenNodeGroups = useNodeGroupsNav();
  const handleOpenNodeGroupsFromBrowser = useCallback(() => {
    if (isMobile) setShowFileBrowser(false);
    baseOpenNodeGroups?.();
  }, [isMobile, baseOpenNodeGroups]);

  // Sync the desktop child file-browser open/close into the shared window
  // stack via the parent-supplied callbacks. Mobile is a no-op (it renders
  // a portaled full-screen overlay, not a managed floating window).
  useEffect(() => {
    if (isMobile || !visible) return;
    if (showFileBrowser) {
      onDesktopFileBrowserOpen?.();
    } else {
      onDesktopFileBrowserClose?.();
    }
  }, [showFileBrowser, isMobile, onDesktopFileBrowserOpen, onDesktopFileBrowserClose]);

  const [quotes, setQuotes] = useState<string[]>([]);
  const [taskQuote, setTaskQuote] = useState<string | null>(null);
  const [composerText, setComposerText] = useState('');
  const executionRouting = useExecutionRouting(serverId ?? null);
  const {
    state: executionCloneLaunchState,
    launch: launchExecutionClones,
  } = useExecutionCloneLaunch({
    ws,
    connected,
    sessionName: sub.sessionName,
    ownerSessionName: sub.parentSession ?? sub.sessionName,
  });
  const addQuote = useCallback((text: string) => {
    setQuotes((prev) => [...prev, text]);
    const focusNow = () => {
      focusComposerElement(inputRef.current);
    };
    focusNow();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusNow);
    }
  }, []);
  const removeQuote = useCallback((i: number) => setQuotes((prev) => prev.filter((_, j) => j !== i)), []);
  const clearTaskQuote = useCallback(() => setTaskQuote(null), []);

  // ── Retry failed send ─────────────────────────────────────────────────────
  // Mirrors the main-session SessionPane handler so optimistic-UX behavior is
  // uniform: locate the failed bubble in the timeline cache, dispatch a fresh
  // session.send with a new commandId, and update the existing bubble in place.
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const handleResendFailed = useCallback((commandId: string, text: string) => {
    if (!ws && !serverId) return;
    const failedEvent = eventsRef.current.find(
      (e) => e.type === 'user.message'
        && e.payload.failed === true
        && e.payload.commandId === commandId,
    );
    const resendExtra = failedEvent && typeof failedEvent.payload._resendExtra === 'object'
      ? (failedEvent.payload._resendExtra as Record<string, unknown>)
      : undefined;
    const attachmentsFromFailure = failedEvent && Array.isArray(failedEvent.payload.attachments)
      ? (failedEvent.payload.attachments as Array<Record<string, unknown>>)
      : undefined;
    const newCommandId = globalThis.crypto?.randomUUID?.()
      ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
      const retryScope = {
        externalRelayOrigin: normalizedPropRelayOrigin,
        accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
        serverId,
        sessionName: sub.sessionName,
      };
      // Retry replays the ORIGINAL send verbatim: `resendExtra` already carries
      // the alias A′ map resolved when the user first composed it, so we do NOT
      // re-resolve here (Cx1-2/Cx1-3).
      dispatchSessionSend(ws, serverId, {
        sessionName: sub.sessionName,
        text,
        ...(resendExtra ?? {}),
        commandId: newCommandId,
      }, (err) => {
        markOptimisticFailed(newCommandId, formatSessionSendErrorMessage(err));
      }, () => {
        markReconnectOutboxEntryHttpAccepted(retryScope, newCommandId, scopedWs);
      }, {
        ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
        onTransientHttpFailure: () => {
          markReconnectOutboxEntryRetryable(retryScope, newCommandId, undefined, scopedWs);
        },
      });
      requestActiveTimelineRefreshAfterUserAction();
    } catch {
      return;
    }
    retryOptimisticMessage(commandId, newCommandId, text, {
      ...(attachmentsFromFailure ? { attachments: attachmentsFromFailure } : {}),
      ...(resendExtra ? { resendExtra } : {}),
    });
  }, [markOptimisticFailed, normalizedPropRelayOrigin, retryOptimisticMessage, serverId, sub.sessionName, ws]);

  const isShell = sub.type === 'shell' || sub.type === 'script';
  /** Transport-backed sessions have no tmux terminal — chat only */
  const effectiveRuntimeType = resolveSubSessionRuntimeType(sub);
  const isTransport = effectiveRuntimeType === 'transport';
  const initial = loadLocal(sub.id);
  const [geom, setGeom] = useState<WindowGeometry>(initial.geom);

  useEffect(() => {
    if (isMobile) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.serverId && serverId && detail.serverId !== serverId) return;
      if (detail?.subId === sub.id && detail?.geom) {
        setGeom(clampDesktopGeom(detail.geom, {
          minW: Math.min(MIN_W, Math.max(200, detail.geom.w)),
          minH: Math.min(MIN_H, Math.max(150, detail.geom.h)),
        }));
      }
    };
    window.addEventListener('deck:subsession-geom', handler);
    return () => window.removeEventListener('deck:subsession-geom', handler);
  }, [isMobile, serverId, sub.id]);
  const [viewMode, setViewMode] = useState<ViewMode>(isShell ? 'terminal' : isTransport ? 'chat' : initial.viewMode);
  useLayoutEffect(() => {
    onViewModeChange?.(sub.sessionName, viewMode);
  }, [onViewModeChange, sub.sessionName, viewMode]);
  const [maximizeBoundsVersion, setMaximizeBoundsVersion] = useState(0);
  // confirmClose removed — × now minimizes instead of terminating

  const inputRef = useRef<HTMLDivElement>(null);
  usePendingTaskQuote(visible, pendingTaskQuote, onPendingTaskQuoteConsumed, setTaskQuote, inputRef);
  const onInputRefRef = useRef(onInputRef);
  onInputRefRef.current = onInputRef;
  useEffect(() => {
    if (!visible) {
      onInputRefRef.current?.(null);
      return;
    }
    if (inputRef.current && inputRef.current.isConnected) {
      onInputRefRef.current?.(inputRef.current);
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => {
        const el = inputRef.current;
        onInputRefRef.current?.(el && el.isConnected ? el : null);
      });
      return () => cancelAnimationFrame(id);
    }
    return undefined;
  }, [visible, active, viewMode]);
  useEffect(() => () => {
    onInputRefRef.current?.(null);
  }, []);
  const fileDropTargetRef = useRef<HTMLDivElement>(null);
  const termFitFnRef = useRef<(() => void) | null>(null);
  const geomRef = useRef(geom);
  geomRef.current = geom;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const termScrollRef = useRef<(() => void) | null>(null);
  const chatScrollRef = useRef<((opts?: { passive?: boolean }) => boolean | void) | null>(null);
  const onChatScrollFnRef = useRef(onChatScrollFn);
  onChatScrollFnRef.current = onChatScrollFn;
  const onTermScrollBottomFn = useCallback((fn: () => void) => { termScrollRef.current = fn; }, []);
  const onChatScrollBottomFn = useCallback((fn: (opts?: { passive?: boolean }) => boolean | void) => {
    chatScrollRef.current = fn;
    onChatScrollFnRef.current?.(fn);
  }, []);

  // Scroll sub-session chat to bottom whenever this window becomes visible & active
  // (e.g. opened, restored from retained/minimized state, or focused via shortcut).
  const prevActiveVisibleChatRef = useRef(false);
  useEffect(() => {
    const isActiveVisibleChat = Boolean(visible && active && viewMode === 'chat');
    const becameActiveVisible = isActiveVisibleChat && !prevActiveVisibleChatRef.current;
    prevActiveVisibleChatRef.current = isActiveVisibleChat;
    if (!becameActiveVisible) return undefined;
    if (chatScrollRef.current) {
      chatScrollRef.current();
    }
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => {
        chatScrollRef.current?.({ passive: true });
      });
      return () => cancelAnimationFrame(id);
    }
    return undefined;
  }, [visible, active, viewMode]);

  const effectiveSub = usePendingDaemonModelSwitch(sub, events);

  // SessionInfo shape for SessionControls — read metadata from sub-session object directly
  const sessionInfo: SessionInfo = {
    name: effectiveSub.sessionName,
    project: effectiveSub.label ?? effectiveSub.type,
    role: 'w1',
    agentType: effectiveSub.type,
    state:
      effectiveSub.state === 'queued'
        ? 'queued'
        : effectiveSub.state === 'running'
          ? 'running'
        : effectiveSub.state === 'stopped'
          ? 'stopped'
          : effectiveSub.state === 'stopping'
            ? 'stopping'
            : effectiveSub.state === 'error'
              ? 'error'
              : 'idle',
    projectDir: effectiveSub.cwd ?? undefined,
    ccPreset: effectiveSub.ccPresetId ?? undefined,
    qwenModel: effectiveSub.qwenModel ?? undefined,
    qwenAuthType: effectiveSub.qwenAuthType ?? undefined,
    qwenAvailableModels: effectiveSub.qwenAvailableModels ?? undefined,
    codexAvailableModels: effectiveSub.codexAvailableModels ?? undefined,
    requestedModel: effectiveSub.requestedModel ?? undefined,
    activeModel: effectiveSub.activeModel ?? undefined,
    modelDisplay: effectiveSub.modelDisplay ?? undefined,
    planLabel: effectiveSub.planLabel ?? undefined,
    quotaLabel: effectiveSub.quotaLabel ?? undefined,
    quotaUsageLabel: effectiveSub.quotaUsageLabel ?? undefined,
    quotaMeta: effectiveSub.quotaMeta ?? undefined,
    codexCreditsBalance: effectiveSub.codexCreditsBalance ?? undefined,
    codexCreditsUnlimited: effectiveSub.codexCreditsUnlimited ?? undefined,
    effort: effectiveSub.effort ?? undefined,
    runtimeType: effectiveRuntimeType,
    sessionInstanceId: effectiveSub.sessionInstanceId ?? undefined,
    runtimeEpoch: effectiveSub.runtimeEpoch ?? undefined,
    providerId: effectiveSub.providerId ?? undefined,
    transportConfig: effectiveSub.transportConfig ?? undefined,
    supervisionMode: effectiveSub.supervisionMode ?? undefined,
    supervisionHeartbeat: effectiveSub.supervisionHeartbeat ?? undefined,
    transportPendingMessages: effectiveSub.transportPendingMessages ?? undefined,
    transportPendingMessageEntries: effectiveSub.transportPendingMessageEntries ?? undefined,
    transportPendingMessageVersion: effectiveSub.transportPendingMessageVersion ?? undefined,
    sharedState,
    incognito: effectiveSub.incognito,
  };
  // Keep the controls' working sweep on the same reconciled live state as the
  // footer. Transport sub-session metadata can lag the authoritative timeline
  // idle edge; passing the stale outer `sub.state` made the footer show idle
  // while SessionControls continued rendering its running scan indefinitely.
  const controlsSessionInfo: SessionInfo = isTransport
    && liveSessionState
    && liveSessionState !== sessionInfo.state
    ? { ...sessionInfo, state: liveSessionState as SessionInfo['state'] }
    : sessionInfo;

  useEffect(() => {
    if (!shouldPersistGeometry(isDesktopMaximized)) return;
    saveLocal(sub.id, geom, viewMode);
  }, [sub.id, geom, viewMode, isDesktopMaximized]);

  useEffect(() => {
    if (isMobile || !visible) return;
    const onResize = () => {
      if (isDesktopMaximized) {
        setMaximizeBoundsVersion((v) => v + 1);
      } else {
        setGeom((g) => {
          const next = clampDesktopGeom(g);
          return next.x === g.x && next.y === g.y && next.w === g.w && next.h === g.h ? g : next;
        });
      }
    };
    window.addEventListener('resize', onResize);
    // Cancel on unmount: a frame firing after the window closed would set
    // state on an unmounted component and schedule a render nobody owns.
    const frame = requestAnimationFrame(onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
    };
  }, [isMobile, isDesktopMaximized, visible]);

  // Scroll to bottom whenever switching to chat view;
  // force fit + full terminal refresh when switching to terminal view.
  useEffect(() => {
    if (!visible) return undefined;
    if (viewMode === 'chat') {
      const timer = setTimeout(() => chatScrollRef.current?.(), 50);
      return () => clearTimeout(timer);
    }
    if (viewMode === 'terminal') {
      const frame = requestAnimationFrame(() => {
        termFitFnRef.current?.();
        if (matchedWs && connected && active) {
          try { matchedWs.sendSnapshotRequest(sub.sessionName); } catch { /* ignore */ }
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [viewMode, matchedWs, connected, active, sub.sessionName, visible]);

  // Shell/script window: hold the raw PTY stream for the window's ENTIRE
  // visible lifetime — NOT just while focused. Users often keep one at the
  // side to observe, so it must keep updating regardless of focus. Hidden
  // retained windows release the stream without discarding their UI state.
  // (Previously this bailed with
  // `if (isShell && !active) return` and unsubscribed on focus loss, which froze
  // an open-but-unfocused shell window.) Ref-counted hold — see useTerminalRawHold.
  useTerminalRawHold(matchedWs, connected, visible && isShell && !isTransport, sub.sessionName);
  const [ptyResetGen, setPtyResetGen] = useState(0);
  const shellTransport = useMemo(
    () => (isShell && !isTransport && matchedWs
      ? createWsTerminalTransport(matchedWs, sub.sessionName, () => setPtyResetGen((g) => g + 1))
      : undefined),
    [isShell, isTransport, sub.sessionName, matchedWs],
  );

  // These arrive from app.tsx as inline arrows and would otherwise change
  // identity on every timeline event, defeating ChatView's memo boundary.
  const stableOnViewRepo = useStableCallback(onViewRepo);
  const stableOnPreviewFile = useStableCallback(onPreviewFile);
  const stableOnRevealDirectory = useStableCallback(onRevealDirectory);
  const stableOnOpenLocalWebPreview = useStableCallback(onOpenLocalWebPreview);
  const stableOnCloudDocClick = useStableCallback(onCloudDocClick);
  const stableOnRemoteDesktopClick = useStableCallback(onRemoteDesktopClick);
  const stableOnCollabJump = useStableCallback(onCollabJump);

  // Non-shell window: subscribe raw only while focused (full-fidelity view); when
  // unfocused it falls back to the passive (non-raw) subscription app.tsx keeps.
  // Re-subscribe on mount/restore so the server sends a fresh snapshot.
  useEffect(() => {
    if (!visible || !matchedWs || !connected || isTransport || isShell) return;
    const raw = active;
    try { matchedWs.subscribeTerminal(sub.sessionName, raw); } catch { /* ignore */ }
    if (!raw) return;
    return () => {
      if (!doesWsMatchTarget(matchedWs, serverId, normalizedPropRelayOrigin)) return;
      try { matchedWs.subscribeTerminal(sub.sessionName, false); } catch { /* ignore */ }
    };
  }, [matchedWs, connected, sub.sessionName, active, visible, isTransport, isShell, serverId, normalizedPropRelayOrigin]);

  const scrollToBottom = useCallback(() => {
    setTimeout(() => {
      if (viewModeRef.current === 'chat') chatScrollRef.current?.();
      else termScrollRef.current?.();
    }, 50);
  }, []);
  const executionTemplateDisplayName = useMemo(() => {
    const template = executionRouting.templateSessionName;
    if (!template) return null;
    const candidateSub = subSessions?.find((item) => item.sessionName === template);
    if (candidateSub && !isExecutionCloneTemplateLike(candidateSub)) return candidateSub.label || candidateSub.sessionName.split('_').pop() || candidateSub.sessionName;
    return null;
  }, [executionRouting.templateSessionName, subSessions]);
  const hasValidExecutionTemplate = Boolean(
    executionRouting.enabled
    && executionRouting.templateSessionName
    && executionTemplateDisplayName
    && executionRouting.templateSessionName !== sub.sessionName,
  );
  const executionCloneCount = executionRouting.limits.maxParallelClones;
  const runExecutionClonesTitle = !connected || !ws
    ? t('chat.execution_clone_run_offline')
    : !hasValidExecutionTemplate
      ? t('chat.execution_clone_run_no_template')
      : !(composerText.trim() || inputRef.current?.textContent?.trim())
        ? t('chat.execution_clone_run_empty')
        : t('chat.execution_clone_run_with_template', {
            count: executionCloneCount,
            name: executionTemplateDisplayName,
          });
  const handleRunExecutionClones = useCallback(() => {
    const text = (inputRef.current?.textContent ?? composerText).trim();
    if (!ws || !connected || !hasValidExecutionTemplate || !executionRouting.templateSessionName || !text) return;
    // Alias A′ scope boundary (Cx1-2): the composer text is wrapped into a
    // generated worker prompt (buildGenericExecutionCloneWorkerPrompt) and
    // dispatched through the delegation path, not the direct human
    // handleSend path, so — like P2P / agent send_message — it deliberately
    // carries NO resolvedAliases.
    launchExecutionClones({
      text,
      templateSessionName: executionRouting.templateSessionName,
      ...executionRouting.limits,
    });
  }, [composerText, connected, executionRouting.limits, executionRouting.templateSessionName, hasValidExecutionTemplate, launchExecutionClones, ws]);

  // ── Dragging ──────────────────────────────────────────────────────────────
  const activeInteractionCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    activeInteractionCleanupRef.current?.();
    activeInteractionCleanupRef.current = null;
  }, []);

  const clampPos = useCallback((x: number, y: number, w: number, h = geomRef.current.h) => {
    const clamped = clampDesktopGeom({ x, y, w, h });
    return { x: clamped.x, y: clamped.y, w: clamped.w, h: clamped.h };
  }, []);

  const startDrag = useCallback((e: MouseEvent) => {
    if (isDesktopMaximized) {
      onFocus();
      return;
    }
    if ((e.target as HTMLElement).closest('button, input, textarea, [contenteditable]')) return;
    e.preventDefault();
    activeInteractionCleanupRef.current?.();
    onFocus();
    const cancel = startFloatingWindowDrag({
      element: swipeBackRef.current,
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
  }, [isDesktopMaximized, onFocus, clampPos, swipeBackRef]);

  const onHeaderMouseDown = startDrag;

  // ── Resizing ──────────────────────────────────────────────────────────────
  // Which edge is being dragged, or null. Drives the lit affordance: a resize
  // routinely drags the pointer off the 6px strip, so `:hover` alone would blink
  // the indicator out mid-gesture.
  const [resizingDir, setResizingDir] = useState<ResizeDir | null>(null);

  const onResizeMouseDown = useCallback((dir: ResizeDir) => (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (isDesktopMaximized) return;
    activeInteractionCleanupRef.current?.();
    onFocus();
    setResizingDir(dir);
    const startG = { ...geomRef.current };
    const cancel = startFloatingWindowResize({
      startX: e.clientX,
      startY: e.clientY,
      computeGeometry: (dx, dy) => {
        let { x, y, w, h } = { ...startG };
        if (dir.includes('e')) w = Math.max(MIN_W, startG.w + dx);
        if (dir.includes('s')) h = Math.max(MIN_H, startG.h + dy);
        if (dir.includes('w')) { w = Math.max(MIN_W, startG.w - dx); x = startG.x + (startG.w - w); }
        if (dir.includes('n')) {
          const bounds = currentDesktopBounds();
          const startBottom = startG.y + startG.h;
          y = Math.max(bounds.y, Math.min(startG.y + dy, startBottom - MIN_H));
          h = startBottom - y;
        }
        return clampDesktopGeom({ x, y, w, h });
      },
      onUpdate: (next) => setGeom(next),
      onEnd: () => {
        activeInteractionCleanupRef.current = null;
        setResizingDir(null);
      },
    });
    activeInteractionCleanupRef.current = cancel;
  }, [isDesktopMaximized, onFocus]);

  const agentTag = sub.type === 'shell' ? (sub.shellBin?.split(/[/\\]/).pop() ?? 'shell') : sub.type;
  const typeLabel = sub.label ? `${formatLabel(sub.label)} · ${agentTag}` : agentTag;
  const pairWindow = pairTaskTitle !== null && pairRole !== null;
  const titleText = pairWindow ? (pairTaskTitle || t('taskPair.panel_untitled')) : typeLabel;
  const subtitleText = pairWindow ? (typeLabel || sub.sessionName || agentTag) : null;

  // Only non-terminal (chat) sub-sessions can be pinned to sidebar
  const isPinnable = !!onPin;

  // HTML5 drag-to-pin: set dataTransfer so sidebar can read panel type + id
  const handleDragStart = useCallback((e: DragEvent) => {
    if (isDesktopMaximized) { e.preventDefault(); return; }
    if (!isPinnable) { e.preventDefault(); return; }
    e.dataTransfer?.setData('application/x-pinpanel', JSON.stringify({ type: 'subsession', id: sub.id }));
    e.dataTransfer?.setData('text/plain', sub.id); // fallback
  }, [isPinnable, isDesktopMaximized, sub.id]);

  const handleToggleMaximized = useCallback(() => {
    onFocus();
    onToggleMaximized?.();
  }, [onFocus, onToggleMaximized]);

  // Double-click on the header toggles the same in-window maximize as the
  // header button (not browser/OS fullscreen). Header controls keep their own
  // behaviour: only the bare chrome (drag icon, title text, empty space) counts.
  const handleHeaderDoubleClick = useCallback((event: MouseEvent) => {
    if (!desktopLayoutCapable || !onToggleMaximized) return;
    if (!isWindowChromeDoubleClickTarget(event.target)) return;
    event.preventDefault();
    handleToggleMaximized();
  }, [desktopLayoutCapable, handleToggleMaximized, onToggleMaximized]);

  const restoreBeforeClosing = useCallback(() => {
    if (maximized) onRestoreBeforeClose?.();
  }, [maximized, onRestoreBeforeClose]);

  const focusOnlyWindowCommandRef = useRef(false);
  const focusInactiveDesktopWindow = useCallback((
    event?: Pick<Event, 'preventDefault' | 'stopPropagation'>,
    options?: { suppressFollowingClick?: boolean },
  ) => {
    if (!desktopLayoutCapable || isMobile || active) return false;
    if (options?.suppressFollowingClick) focusOnlyWindowCommandRef.current = true;
    event?.preventDefault();
    event?.stopPropagation();
    onFocus();
    return true;
  }, [active, desktopLayoutCapable, isMobile, onFocus]);

  const consumeFocusOnlyWindowCommandClick = useCallback((event: Pick<Event, 'preventDefault' | 'stopPropagation'>) => {
    if (!focusOnlyWindowCommandRef.current) return false;
    focusOnlyWindowCommandRef.current = false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }, []);

  const handleMinimize = useCallback(() => {
    if (focusInactiveDesktopWindow()) return;
    restoreBeforeClosing();
    onMinimize();
  }, [focusInactiveDesktopWindow, onMinimize, restoreBeforeClosing]);

  const handleClose = useCallback(() => {
    if (focusInactiveDesktopWindow()) return;
    restoreBeforeClosing();
    onClose();
  }, [focusInactiveDesktopWindow, onClose, restoreBeforeClosing]);

  // Usage tracking
  const matchingUsageEvents = useMemo(
    () => events.filter((e) => e.type === 'usage.update' && doesTimelineEventMatchSessionInstance(e, effectiveSub)),
    [effectiveSub, events],
  );
  const lastUsage = useMemo(() => extractLatestUsage(matchingUsageEvents), [matchingUsageEvents]);

  // Model may appear in any usage.update event — not only ones with inputTokens
  const detectedModel = useMemo(() => {
    for (let i = matchingUsageEvents.length - 1; i >= 0; i--) {
      if (matchingUsageEvents[i].payload.model) {
        return String(matchingUsageEvents[i].payload.model);
      }
    }
    return undefined;
  }, [matchingUsageEvents]);
  const legacyCodexModel = loadLegacyCodexModelPreferenceForModelessSession(effectiveSub, detectedModel, detectedModelHint, lastUsage?.model);
  const effectiveDetectedModel = detectedModel ?? detectedModelHint ?? legacyCodexModel ?? undefined;

  const lastCostEvent = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'usage.update' && events[i].payload.costUsd) {
        return {
          eventId: events[i].eventId,
          costUsd: (events[i].payload as { costUsd: number }).costUsd,
        };
      }
    }
    return null;
  }, [events]);

  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin?.() ?? null) : null);
  const costTargetKey = buildTargetAccountKey(resolvedExternalRelayOrigin, effectiveCostServerId, sub.sessionName);
  const lastMatchedCostAccountRef = useRef<StickyTargetAccountEntry | null>(null);
  const lastRecordedCostKeyRef = useRef<string>('');
  const {
    accountUserId: resolvedAccountUserId,
    resolved: costAccountResolved,
  } = resolveStickyTargetAccountUserId(lastMatchedCostAccountRef, {
    targetKey: costTargetKey,
    ws,
    matchedWs,
  });
  const costScope = useMemo<CostTrackerScope>(() => ({
    serverId: effectiveCostServerId,
    externalRelayOrigin: resolvedExternalRelayOrigin,
    ...(resolvedAccountUserId !== undefined ? { accountUserId: resolvedAccountUserId } : {}),
  }), [effectiveCostServerId, resolvedAccountUserId, resolvedExternalRelayOrigin]);

  // Record cost delta to ledger whenever costUsd increases
  useEffect(() => {
    if (!lastCostEvent?.costUsd) return;
    if (!costAccountResolved) return;
    if (ws && !matchedWs) return;
    const dedupeKey = `${costTargetKey}\0${resolvedAccountUserId ?? '__primary__'}\0${lastCostEvent.eventId}\0${lastCostEvent.costUsd}`;
    if (lastRecordedCostKeyRef.current === dedupeKey) return;
    lastRecordedCostKeyRef.current = dedupeKey;
    recordCost(sub.sessionName, lastCostEvent.costUsd, costScope);
  }, [costAccountResolved, costScope, costTargetKey, lastCostEvent?.costUsd, lastCostEvent?.eventId, matchedWs, resolvedAccountUserId, sub.sessionName, ws]);

  const [vvh, setVvh] = useState(() => window.visualViewport?.height ?? window.innerHeight);
  const [, setUiZoomTick] = useState(0);
  useEffect(() => {
    if (!isMobile) return;
    const vv = window.visualViewport;
    const update = () => {
      setVvh(( window.visualViewport?.height ?? window.innerHeight));
      setUiZoomTick((n) => n + 1);
    };
    vv?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    window.addEventListener(UI_SCALE_EVENT, update);
    return () => {
      vv?.removeEventListener('resize', update);
      window.removeEventListener('resize', update);
      window.removeEventListener(UI_SCALE_EVENT, update);
    };
  }, [isMobile]);

  const [subSessionBarHeight, setSubSessionBarHeight] = useState(() => getInitialMobileSubSessionBarHeight(isMobile));
  const [sessionTabsBottom, setSessionTabsBottom] = useState(() => (
    isMobile && typeof document !== 'undefined' ? resolveMobileSessionTabsBottom(document) : 0
  ));
  useLayoutEffect(() => {
    if (!isMobile || !visible) return undefined;
    let raf = 0;
    let ro: ResizeObserver | null = null;
    const observedEls = new Set<HTMLElement>();
    const vv = window.visualViewport;

    const update = () => {
      const measuredTabsBottom = resolveMobileSessionTabsBottom(document);
      setSessionTabsBottom((prev) => (prev === measuredTabsBottom ? prev : measuredTabsBottom));

      const measured = measureMobileSubSessionBarHeight();
      if (measured <= 0) {
        if (isMobileSubSessionBarSuppressed()) {
          setSubSessionBarHeight((prev) => (prev === 0 ? prev : 0));
        }
        return;
      }
      setSubSessionBarHeight((prev) => (prev === measured ? prev : measured));
    };
    const observeTargets = () => {
      if (typeof ResizeObserver === 'undefined') return;
      const desired = new Set<HTMLElement>();
      for (const el of getExternalMobileSubSessionBarElements()) {
        desired.add(el);
      }
      const tabBar = document.querySelector<HTMLElement>('.tab-bar');
      if (tabBar) desired.add(tabBar);
      // Observe the content column too. When the tab bar is missing at this
      // moment nothing else would ever re-measure, and the window stays pinned
      // to the top of the viewport with its title bar under the app header.
      const mainContent = document.querySelector<HTMLElement>('.main');
      if (mainContent) desired.add(mainContent);

      if (!ro) {
        ro = new ResizeObserver(scheduleUpdate);
      }
      for (const el of observedEls) {
        if (!el.isConnected || !desired.has(el)) {
          ro.unobserve(el);
          observedEls.delete(el);
        }
      }
      for (const el of desired) {
        if (!observedEls.has(el)) {
          ro.observe(el);
          observedEls.add(el);
        }
      }
    };
    const handleViewportOrFocusChange = () => {
      observeTargets();
      update();
    };
    const scheduleUpdate = () => {
      if (typeof requestAnimationFrame !== 'function') {
        handleViewportOrFocusChange();
        return;
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        handleViewportOrFocusChange();
      });
    };

    observeTargets();
    update();

    const mo = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => {
        scheduleUpdate();
      });
    mo?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
    });
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    window.addEventListener('resize', handleViewportOrFocusChange);
    window.addEventListener(UI_SCALE_EVENT, handleViewportOrFocusChange);
    document.addEventListener('focusin', handleViewportOrFocusChange, true);
    document.addEventListener('focusout', handleViewportOrFocusChange, true);
    vv?.addEventListener('resize', handleViewportOrFocusChange);
    vv?.addEventListener('scroll', handleViewportOrFocusChange);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      observedEls.clear();
      mo?.disconnect();
      window.removeEventListener('resize', handleViewportOrFocusChange);
      window.removeEventListener(UI_SCALE_EVENT, handleViewportOrFocusChange);
      document.removeEventListener('focusin', handleViewportOrFocusChange, true);
      document.removeEventListener('focusout', handleViewportOrFocusChange, true);
      vv?.removeEventListener('resize', handleViewportOrFocusChange);
      vv?.removeEventListener('scroll', handleViewportOrFocusChange);
    };
  }, [isMobile, visible]);

  const displayGeom = useMemo(() => {
    if (!isDesktopMaximized || isMobile) return geom;
    const bounds = getMaximizeBounds?.();
    if (!bounds) return clampDesktopGeom(geom);
    return clampMaximizedGeom(bounds);
  }, [geom, getMaximizeBounds, isMobile, isDesktopMaximized, maximizeBoundsVersion]);

  const cssZoom = getActiveCssZoom();
  const scaledVvh = cssZoom === 1 ? vvh : Math.round(vvh / cssZoom);
  const scaledBarHeight = cssZoom === 1 ? subSessionBarHeight : Math.round(subSessionBarHeight / cssZoom);
  const scaledTabsBottom = cssZoom === 1 ? sessionTabsBottom : Math.round(sessionTabsBottom / cssZoom);
  const minRemainCss = cssZoom === 1 ? 120 : Math.round(120 / cssZoom);
  const mobileSubSessionBarHeight = Math.max(0, Math.min(scaledBarHeight, Math.max(0, scaledVvh - minRemainCss)));
  const mobileBottomInset = Math.min(
    MOBILE_WINDOW_VERTICAL_INSET_PX,
    Math.max(0, scaledVvh - mobileSubSessionBarHeight - minRemainCss),
  );
  const mobileWindowBottomPx = mobileSubSessionBarHeight + mobileBottomInset;
  const measuredMobileWindowTop = Math.max(
    0,
    Math.min(scaledTabsBottom, Math.max(0, scaledVvh - mobileWindowBottomPx - minRemainCss)),
  );
  const mobileTopInset = Math.min(
    MOBILE_WINDOW_VERTICAL_INSET_PX,
    Math.max(0, scaledVvh - mobileWindowBottomPx - measuredMobileWindowTop - minRemainCss),
  );
  const mobileWindowTop = measuredMobileWindowTop > 0
    ? `${measuredMobileWindowTop + mobileTopInset}px`
    : mobileTopInset > 0
      ? `calc(var(--sat, 0px) + ${mobileTopInset}px)`
      : 'var(--sat, 0px)';
  const mobileWindowBottom = `${mobileWindowBottomPx}px`;
  const mobileWindowHeight = measuredMobileWindowTop > 0
    ? `calc(${scaledVvh}px - ${measuredMobileWindowTop + mobileTopInset}px - ${mobileWindowBottomPx}px)`
    : mobileTopInset > 0
      ? `calc(${scaledVvh}px - var(--sat, 0px) - ${mobileTopInset}px - ${mobileWindowBottomPx}px)`
      : `calc(${scaledVvh}px - var(--sat, 0px) - ${mobileWindowBottomPx}px)`;

  const style: Record<string, string | number> = isMobile
    ? {
        '--subsession-accent-color': accentColor,
        position: 'fixed',
        top: mobileWindowTop,
        left: 4,
        right: 4,
        width: 'calc(var(--imcodes-ui-vw, 100%) - 8px)',
        maxWidth: 'calc(var(--imcodes-ui-vw, 100%) - 8px)',
        bottom: mobileWindowBottom,
        height: mobileWindowHeight,
        maxHeight: mobileWindowHeight,
        minHeight: 0,
        boxSizing: 'border-box',
        zIndex,
      }
    : { '--subsession-accent-color': accentColor, position: 'fixed', left: displayGeom.x, top: displayGeom.y, width: displayGeom.w, height: displayGeom.h, zIndex };
  const rootClass = [
    'subsession-window',
    sub.incognito ? 'incognito' : '',
    isDesktopMaximized ? 'subsession-window-maximized' : '',
    desktopLayoutCapable && !isMobile && active ? 'subsession-window-active' : '',
    resizingDir ? 'is-resizing' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={swipeBackRef}
      class={rootClass}
      data-subsession-id={sub.id}
      data-view-mode={viewMode}
      style={style}
      // Capture phase: an inner widget (xterm with mouse reporting on, a
      // canvas, a future third-party embed) may stopPropagation on the way up,
      // which used to leave a background window unraisable depending on where
      // you happened to click. Capture runs before any of them. `onMouseDown`
      // stays for environments without pointer events; raising twice is a
      // no-op because the stack ignores an already-frontmost window.
      onPointerDownCapture={onFocus}
      onMouseDown={onFocus}
    >
      {activeIdleFlashToken ? <IdleFlashLayer key={`subwindow-idle-${activeIdleFlashToken}`} variant="frame" /> : null}
      {/* Header */}
      <div
        class="subsession-header"
        onMouseDown={onHeaderMouseDown}
        onDblClick={handleHeaderDoubleClick}
        draggable={!!isPinnable && !isDesktopMaximized}
        onDragStart={handleDragStart}
      >
        <span class="subsession-drag-icon">⠿</span>
        {pairWindow ? (
          <>
            <div class={`subsession-title-group is-pair`}>
              <span class="subsession-title" title={titleText}>{titleText}</span>
              {subtitleText && <small class="subsession-subtitle" title={subtitleText}>{subtitleText}</small>}
            </div>
            <span class={`subsession-pair-role is-${pairRole}`} title={t(pairRole === 'executor' ? 'taskPair.panel_executor' : 'taskPair.panel_auditor')} aria-label={t(pairRole === 'executor' ? 'taskPair.panel_executor' : 'taskPair.panel_auditor')}>
              {t(pairRole === 'executor' ? 'taskPair.panel_executor' : 'taskPair.panel_auditor')}
            </span>
          </>
        ) : (
          <span class="subsession-title"><SubSessionTaskTitle sessionName={sub.sessionName} serverId={serverId ?? sub.serverId} fallback={typeLabel} /></span>
        )}
        {inP2p && <span class="p2p-tag">{t('session.p2p_tag')}</span>}
        {sub.ccPresetId && <span style={{ fontSize: 11, color: 'var(--light-warn, #f59e0b)' }} title={`Custom API: ${sub.ccPresetId}`}>◉</span>}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 10 }}>
          {!isMobile && onClosePairSplit && <button
            type="button"
            class="subsession-minimize-btn subsession-close-split-btn"
            title={t('taskPair.panel_close_split')}
            aria-label={t('taskPair.panel_close_split')}
            onMouseDown={(event) => { focusInactiveDesktopWindow(event, { suppressFollowingClick: true }); }}
            onClick={(event) => {
              event.stopPropagation();
              if (!consumeFocusOnlyWindowCommandClick(event) && !focusInactiveDesktopWindow(event)) onClosePairSplit();
            }}
          ><span aria-hidden="true">◫×</span></button>}
          {!isShell && !isTransport && <button class="subsession-mode-btn" onClick={() => { const next = viewMode === 'chat' ? 'terminal' : 'chat'; setViewMode(next); if (next === 'chat') requestAnimationFrame(() => chatScrollRef.current?.()); }} title={viewMode === 'chat' ? 'Switch to terminal' : 'Switch to chat'}>{viewMode === 'chat' ? '⌨' : '💬'}</button>}
          {/* Left of the file-manager button, on purpose — same convention
              as the main-session toolbar's DaemonRemoteDesktopControl: it
              targets the exact same `serverId` (and so the exact same
              machine) this window's own FileBrowser below is rooted on. */}
          <div class="subsession-hidden-actions" hidden style={{ display: 'none' }}>
          <DaemonRemoteDesktopControl
            compact
            offerLoginScreenSetup={false}
            ws={ws}
            serverId={serverId ?? null}
            daemonOnline={daemonOnline ?? false}
            accountScope={accountScope}
            onOpen={(machine) => onOpenRemoteDesktop?.(machine)}
            canSetUp={remoteDesktopCanSetUp}
          />
          {/* File browser — placed to the LEFT of the pin button in the
              sub-session window header. Each sub-session owns its own
              FileBrowser instance rooted at sub.cwd, so selected paths land
              in THIS sub-session's input (not the parent main session's).
              The overlay/panel is rendered at zIndex > this window's zIndex
              so it isn't hidden behind the window itself. */}
          <button
            class="subsession-minimize-btn"
            onClick={() => setShowFileBrowser((o) => !o)}
            title={t('picker.files')}
            aria-label={t('picker.files')}
            style={{ position: 'relative' }}
          >
            <span aria-hidden="true">{'\u{1F4C1}'}</span>
            {(gitChangesCount ?? 0) > 0 && <span class="file-badge">{gitChangesCount}</span>}
          </button>
          </div>
          {isPinnable && (
            <button
              type="button"
              class="subsession-minimize-btn"
              onClick={() => onPin?.(viewMode)}
              title={t('sidebar.pin_to_sidebar')}
              aria-label={t('sidebar.pin_to_sidebar')}
            >📌</button>
          )}
          {desktopLayoutCapable && onToggleMaximized && (
            <DesktopWindowMaximizeButton
              maximized={isDesktopMaximized}
              onClick={(event) => {
                if (focusInactiveDesktopWindow(event)) return;
                handleToggleMaximized();
              }}
            />
          )}
          <button
            class="subsession-minimize-btn"
            onMouseDown={(event) => { focusInactiveDesktopWindow(event, { suppressFollowingClick: true }); }}
            onClick={(event) => { if (!consumeFocusOnlyWindowCommandClick(event) && !focusInactiveDesktopWindow(event)) handleMinimize(); }}
            title={t('window.minimize')}
            aria-label={t('window.minimize')}
            hidden style={{ display: 'none' }}
          >▾</button>
          <button
            class="subsession-close-btn"
            onMouseDown={(event) => { focusInactiveDesktopWindow(event, { suppressFollowingClick: true }); }}
            onClick={(event) => { if (!consumeFocusOnlyWindowCommandClick(event) && !focusInactiveDesktopWindow(event)) handleMinimize(); }}
            title={t('window.hide')}
            aria-label={t('window.hide')}
          >×</button>
        </div>
      </div>

      <div ref={fileDropTargetRef} class="subsession-session-surface">
      {/* Content */}
      <div class="subsession-content">
        <div style={{ display: viewMode === 'terminal' ? 'flex' : 'none', flex: 1, overflow: 'hidden' }}>
          {visible && viewMode === 'terminal' && (() => {
            const isShareScoped = !!sharedState && sharedState.outgoing !== true;
            const terminalReadOnly = isShareScoped && sharedState?.effectiveRole !== 'participant';
            return (
              <TerminalView
                key={`term-view-${ptyResetGen}`}
                sessionName={sub.sessionName}
                ws={matchedWs}
                connected={connected}
                serverId={serverId}
                {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
                transport={shellTransport}
                active={visible && viewMode === 'terminal'}
                focused={active && viewMode === 'terminal'}
                autoFocus={active && viewMode === 'terminal'}
                onDiff={(apply) => onDiff(sub.sessionName, apply)}
                onHistory={(apply) => onHistory(sub.sessionName, apply)}
                onFitFn={(fn) => { termFitFnRef.current = fn; }}
                onScrollBottomFn={onTermScrollBottomFn}
                mobileInput={isShell && !terminalReadOnly}
                desktopPasteShortcut={isShell && !terminalReadOnly}
                readOnly={terminalReadOnly}
                onRestart={onRestart}
              />
            );
          })()}
        </div>
        {visible && viewMode === 'chat' && (
          <ChatView
            visible={visible}
            events={events}
            loading={false}
            refreshing={refreshing}
            historyStatus={historyStatus}
            loadingOlder={loadingOlder}
            hasOlderHistory={hasOlderHistory}
            onLoadOlder={loadOlderEvents}
            historyGap={historyGap}
            onLoadMessageContext={loadMessageContext}
            loadedTimelineRanges={loadedTimelineRanges}
            sessionId={sub.sessionName}
            incognito={isIncognitoSession(effectiveSub)}
            onForceSync={timelineForceRefresh}
            onScrollBottomFn={onChatScrollBottomFn}
            ws={ws}
            workdir={sub.cwd ?? null}
            onViewRepo={stableOnViewRepo}
            onPreviewFile={stableOnPreviewFile}
            onRevealDirectory={onRevealDirectory ? stableOnRevealDirectory : undefined}
            onOpenLocalWebPreview={onOpenLocalWebPreview ? stableOnOpenLocalWebPreview : undefined}
            onCloudDocClick={onCloudDocClick ? stableOnCloudDocClick : undefined}
            onRemoteDesktopClick={onRemoteDesktopClick ? stableOnRemoteDesktopClick : undefined}
            onCollabJump={onCollabJump ? stableOnCollabJump : undefined}
            serverId={serverId}
            {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
            onOpenQuickCollabManager={handleOpenQuickCollabManager}
            scopeTaskPairs={showTaskPairPanel}
            hideTaskPairPanel={!showTaskPairPanel}
            taskPairPanelVisitKey={taskPairPanelVisitKey}
            canManageFileShares={effectiveCanManageFileShares}
            onQuote={addQuote}
            agentType={sessionInfo?.agentType ?? sub.type}
            onResendFailed={handleResendFailed}
            onAskAnswer={onAskAnswer}
            messagePinsEnabled
            pendingCollapseOverlay={pendingCollapseOverlay}
            onPendingCollapseConsumed={onPendingCollapseConsumed}
          />
        )}
      </div>

      {/* Usage footer — shared component */}
      {!isShell && (
        <UsageFooter
          usage={lastUsage ?? { inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
          sessionName={sub.sessionName}
          serverId={effectiveCostServerId}
          externalRelayOrigin={resolvedExternalRelayOrigin}
          {...(resolvedAccountUserId !== undefined ? { accountUserId: resolvedAccountUserId } : {})}
          sessionState={liveSessionState}
          agentType={sessionInfo?.agentType}
          wsClient={ws}
          connected={connected}
          modelOverride={resolveEffectiveSessionModel(sessionInfo, effectiveDetectedModel, lastUsage?.model)}
          planLabel={sessionInfo?.planLabel}
          quotaLabel={sessionInfo?.quotaLabel}
          quotaUsageLabel={(sessionInfo?.agentType === 'codex' || sessionInfo?.agentType === 'codex-sdk') ? undefined : sessionInfo?.quotaUsageLabel}
          quotaMeta={sessionInfo?.quotaMeta}
          codexCreditsBalance={sessionInfo?.codexCreditsBalance}
          codexCreditsUnlimited={sessionInfo?.codexCreditsUnlimited}
          showCost={Boolean(lastCostEvent) && costAccountResolved}
          activeThinkingTs={activeThinkingTs}
          statusText={statusText}
          activeToolCall={activeToolCall}
          activeTimelineTurn={activeTimelineTurn}
          pendingUserSend={pendingUserSend}
          transportActivityDetail={transportActivityDetail}
          sessionError={sessionInfo?.error}
          visible={Boolean(visible && active)}
          {...(effectiveSub.sessionInstanceId !== undefined ? { sessionInstanceId: effectiveSub.sessionInstanceId } : {})}
          {...(effectiveSub.runtimeEpoch !== undefined ? { runtimeEpoch: effectiveSub.runtimeEpoch } : {})}
          onRunExecutionClones={handleRunExecutionClones}
          runExecutionClonesBusy={executionCloneLaunchState.phase === 'pending'}
          runExecutionClonesDisabled={
            executionCloneLaunchState.phase === 'pending'
            || !connected
            || !ws
            || !hasValidExecutionTemplate
            || !(composerText.trim() || inputRef.current?.textContent?.trim())
          }
          runExecutionClonesTitle={runExecutionClonesTitle}
          runExecutionClonesCount={executionCloneCount}
          runExecutionClonesFeedback={executionCloneLaunchState}
        />
      )}

      {/* Full SessionControls — with sub-session action overrides. Keep the
          composer mounted for every visible desktop window, not just the
          frontmost one: an unfocused sub-session is still an independent
          conversation and its input must remain visible for draft review and
          direct interaction. `keyboardActive` gates only global keyboard
          handling (for example Escape cancellation), while the existing
          connected/shared-state guards keep genuinely read-only sessions
          disabled. Hidden windows (an inactive main-session tab) retain their
          timeline state but defer this expensive control tree until shown. */}
      {visible ? <SessionControls
        ws={ws}
        connected={connected}
        {...(externalRelayOriginProp !== undefined ? { externalRelayOrigin: externalRelayOriginProp } : {})}
        activeSession={controlsSessionInfo}
        inputRef={inputRef}
        quickData={quickData}
        hideShortcuts={false}
        keyboardActive={active}
        quickCollabOpenNonce={quickCollabOpenNonce}
        onSend={(_name, text, meta) => {
          // Inject the optimistic "sending" bubble so the user sees the
          // message with a spinner immediately, instead of waiting for the
          // daemon's echoed user.message (transport) or the JSONL scrape lag
          // (process). Uses the same contract as SessionPane — bubble keyed
          // by commandId, reconciled when the authoritative echo arrives.
          //
          // Exception: P2P command sends (`@@all(...) ...`, structured
          // p2pMode / p2pAtTargets). Those belong to a discussion file, not
          // the sub-session's own chat. Matches the SessionPane guard.
          const extras = meta?.extra as Record<string, unknown> | undefined;
          const isP2pSend = !!extras && (
            Array.isArray(extras.p2pAtTargets) && extras.p2pAtTargets.length > 0
            || (typeof extras.p2pMode === 'string' && extras.p2pMode.length > 0)
            || (extras.p2pSessionConfig != null && typeof extras.p2pSessionConfig === 'object')
          );
          if (isP2pSend) return;
          addOptimisticUserMessage(text, meta?.commandId, {
            ...(meta?.attachments ? { attachments: meta.attachments } : {}),
            ...(meta?.extra ? { resendExtra: meta.extra } : {}),
            ...(meta?.queueAppend ? { queueAppend: true } : {}),
          });
          if (meta?.commandId && meta.localFailure && isTerminalSessionSendError(meta.localFailure)) {
            markOptimisticFailed(meta.commandId, meta.localFailure);
          }
          scrollToBottom();
        }}
        onRemoveOptimisticMessage={removeOptimisticMessage}
        onSendFailed={markOptimisticFailed}
        onSubRestart={onRestart}
        onSubNew={onRestart}
        onSubStop={handleClose}
        onRenameSession={onRename}
        sessionPinned={sessionPinned}
        pinExcludesPairs={pinExcludesPairs}
        onToggleSessionPin={onToggleSessionPin}
        onSettings={onSettings}
        onShareSession={onShareSession}
        onErrorToast={onErrorToast}
        onSuccessToast={onSuccessToast}
        subSessionId={sub.id}
        hideWorkflowControls
        canManageFileShares={effectiveCanManageFileShares}
        onTransportConfigSaved={onTransportConfigSaved}
        onSessionSaved={onSessionSaved}
        getLatestSession={getLatestSession}
        onSessionSwitchCommit={onSessionSwitchCommit}
        onOpenCcPresetManager={onOpenCcPresetManager}
        sessionDisplayName={sub.label ? formatLabel(sub.label) : agentTag}
        activeThinking={!!activeThinkingTs}
        activeTransportTurn={activeTimelineTurn}
        transportTimelineEvents={events}
        sessions={sessions}
        subSessions={subSessions}
        serverId={serverId}
        fileDropTargetRef={fileDropTargetRef}
        detectedModel={effectiveDetectedModel ?? lastUsage?.model}
        quotes={quotes}
        onRemoveQuote={removeQuote}
        taskQuote={taskQuote}
        onRemoveTaskQuote={clearTaskQuote}
        pendingPrefillText={pendingPrefillText}
        onPendingPrefillApplied={onPendingPrefillApplied}
        pendingSharedUpload={pendingSharedUpload}
        onPendingSharedUploadConsumed={onPendingSharedUploadConsumed}
        pendingVoiceOpenNonce={pendingVoiceOpenNonce}
        onPendingVoiceOpenConsumed={onPendingVoiceOpenConsumed}
        onVersionSensitiveAction={onVersionSensitiveAction}
        onComposerTextChange={setComposerText}
        onCollabJump={onCollabJump ? stableOnCollabJump : undefined}
      /> : null}
      </div>

      {/* Keep resize hit surfaces in a final sibling layer.  The composer,
          usage footer, task panel, and SDK panels may each create their own
          stacking context; placing handles after the content and giving them
          the shared raised z-index prevents any of those descendants from
          stealing the bottom edge/corner hit test. */}
      {!isMobile && !isDesktopMaximized && (
        <div class="resize-handle-layer" aria-hidden="true">
          {RESIZE_DIRS.map((dir) => (
            <div key={dir} class={resizeHandleClass(dir, resizingDir)} {...resizeHandleHoverEvents} onMouseDown={onResizeMouseDown(dir)} />
          ))}
        </div>
      )}

      {/* Per-sub-session file browser. Mobile: full-screen overlay.
          Desktop: floating panel layered via the shared desktop window stack
          using parent-child banded ordering — `desktopFileBrowserZIndex` is
          supplied by the parent and is always above this sub-session's
          `zIndex` within the band, while a newer unrelated peer can still
          sit above the entire owner-child group. */}
      {showFileBrowser && ws && (
        isMobile ? createPortal(
          <div class="mobile-fb-overlay">
            <div class="mobile-fb-header">
              <span style={{ fontSize: 13, fontWeight: 600 }}>📁 {t('picker.files')}</span>
              <button class="fb-close" onClick={() => setShowFileBrowser(false)}>✕</button>
            </div>
            <FileBrowser
              ws={ws}
              serverId={serverId}
              sessionName={sub.sessionName}
              scopeToSessionRoot={sharedState?.status === 'active' && sharedState.targetKind !== 'server'}
              readOnly={sharedState?.status === 'active' && sharedState.effectiveRole === 'viewer'}
              canShare={effectiveCanManageFileShares}
              mode="file-multi"
              layout="panel"
              initialPath={sub.cwd ?? '~'}
              changesRootPath={sub.cwd ?? undefined}
              hideFooter={false}
              onConfirm={(paths) => {
                const cwd = sub.cwd ?? null;
                const rel = cwd
                  ? paths.map((p) => '@' + (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p) + ' ')
                  : paths.map((p) => '@' + p + ' ');
                const inputEl = inputRef.current;
                if (inputEl) {
                  inputEl.textContent = (inputEl.textContent || '') + rel.join('');
                  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                  focusComposerElement(inputEl, { moveCursorToEnd: true });
                }
                setShowFileBrowser(false);
              }}
              onClose={() => setShowFileBrowser(false)}
              onOpenNodeGroups={baseOpenNodeGroups ? handleOpenNodeGroupsFromBrowser : undefined}
            />
          </div>,
          document.body,
        ) : (
          <FloatingPanel
            id={DESKTOP_WINDOW_IDS.subsessionFileBrowser(sub.id)}
            title={`📁 ${t('picker.files')}`}
            onClose={() => setShowFileBrowser(false)}
            zIndex={desktopFileBrowserZIndex ?? zIndex + 1}
            onFocus={onDesktopFileBrowserFocus}
            defaultW={420}
            defaultH={500}
          >
            <FileBrowser
              ws={ws}
              serverId={serverId}
              sessionName={sub.sessionName}
              scopeToSessionRoot={sharedState?.status === 'active' && sharedState.targetKind !== 'server'}
              readOnly={sharedState?.status === 'active' && sharedState.effectiveRole === 'viewer'}
              canShare={effectiveCanManageFileShares}
              mode="file-multi"
              layout="panel"
              initialPath={sub.cwd ?? '~'}
              changesRootPath={sub.cwd ?? undefined}
              hideFooter={false}
              onConfirm={(paths) => {
                const cwd = sub.cwd ?? null;
                const rel = cwd
                  ? paths.map((p) => '@' + (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p) + ' ')
                  : paths.map((p) => '@' + p + ' ');
                const inputEl = inputRef.current;
                if (inputEl) {
                  inputEl.textContent = (inputEl.textContent || '') + rel.join('');
                  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                  focusComposerElement(inputEl, { moveCursorToEnd: true });
                }
              }}
              onClose={() => setShowFileBrowser(false)}
              onOpenNodeGroups={baseOpenNodeGroups ? handleOpenNodeGroupsFromBrowser : undefined}
            />
          </FloatingPanel>
        )
      )}
    </div>
  );
}
