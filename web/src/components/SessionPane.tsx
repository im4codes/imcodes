/**
 * SessionPane — renders the complete session view for a single session.
 * Encapsulates: ChatView / TerminalView rendering, SessionControls input bar,
 * useTimeline hook, UsageFooter, and terminal fit/scroll/focus ref management.
 *
 * Extracted from app.tsx as part of the sidebar-redesign refactor (task 1.5).
 */

import { recordPerfRender } from '../perf-render-debug.js';
import { isConstrainedMobileRuntime } from '../native-platform.js';
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { TerminalView } from './TerminalView.js';
import { createWsTerminalTransport } from '../ws-terminal-transport.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import { isSubSessionName } from '@shared/session-scope.js';
import { ChatView } from './ChatView.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { StableSessionControls as SessionControls } from './StableSessionControls.js';
import { UsageFooter } from './UsageFooter.js';
import { requestActiveTimelineRefreshAfterUserAction, useTimeline } from '../hooks/useTimeline.js';
import { usePendingDaemonModelSwitch } from '../hooks/usePendingDaemonModelSwitch.js';
import { collectHistoryAskQuestionSnapshot, type HistoryAskQuestionSnapshot, type TrailingAskQuestion } from '../find-pending-question.js';
import { getActiveThinkingTs, getActiveStatusText, getTailSessionStateInfo, hasActiveToolCall } from '../thinking-utils.js';
import { hasActiveTimelineTurn, hasPendingUserSend } from '../timeline-running.js';
import { recordCost, type CostTrackerScope } from '../cost-tracker.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { buildTargetAccountKey, resolveStickyTargetAccountUserId, type StickyTargetAccountEntry } from '../stores/auth-scope.js';
import { resolveAuthoritativeTimelineSignals, resolveTimelineBackedSessionState } from '../session-live-status.js';
import type { UseQuickDataResult } from './QuickInputPanel.js';
import { formatLabel } from '../format-label.js';
import type { WsClient } from '../ws-client.js';
import { dispatchSessionSend } from '../session-send-transport.js';
import {
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  hasPendingReconnectOutboxEntries,
  markReconnectOutboxEntryHttpAccepted,
  markReconnectOutboxEntryRetryable,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
} from '../util/reconnect-send-outbox.js';
import {
  formatSessionSendErrorMessage,
  isTerminalSessionSendError,
} from '../util/send-error-classification.js';
import type { SessionInfo, TerminalDiff } from '../types.js';
import { extractLatestUsage } from '../usage-data.js';
import { getLatestTransportActivityDetail } from '../transport-activity-status.js';
import { useExecutionRouting } from '../hooks/useExecutionRouting.js';
import { useExecutionCloneLaunch } from '../hooks/useExecutionCloneLaunch.js';
import { resolveSessionInfoRuntimeType } from '../runtime-type.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import { loadLegacyCodexModelPreferenceForModelessSession } from '../codex-model-preference.js';
import type { FileBrowserPreviewRequest, FileBrowserRevealRequest } from './file-browser-lazy.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import { doesTimelineEventMatchSessionInstance, type SessionSwitchBaseline, type SessionSwitchComparable } from '../session-state-updates.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import { canSharedActorControlSession, isMultiUserSharedSession, isShareScopedState } from '../tab-sharing-ui.js';
import { registerStarterPromptSender } from '../stores/starter-sender-store.js';
import { focusComposerElement } from '../keyboard-shortcuts.js';
import type { SessionSettingsOpenIntent } from '../session-settings-open-intent.js';
import type { ChatLocalWebPreviewOpenHandler } from './ChatLoopbackLink.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';
import { usePendingTaskQuote, type PendingTaskQuotePayload } from '../hooks/usePendingTaskQuote.js';
import type { PendingTaskPanelCollapseTarget } from '../task-pair-panel-state.js';
import type { MachineListItem } from '../api/machines.js';

function isExecutionCloneTemplateLike(sub: { executionCloneKind?: string | null; parentRunId?: string | null }): boolean {
  return sub.executionCloneKind === EXECUTION_CLONE_KIND || typeof sub.parentRunId === 'string';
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

export interface SessionPaneProps {
  serverId: string;
  serverName?: string | null;
  /** Target external relay origin (`null` for primary relay), independent of live WS readiness. */
  externalRelayOrigin?: string | null;
  onOpenRemoteDesktop?: (machine: MachineListItem) => void;
  /** Report the trailing pending ask.question (or null) so the app can
   *  re-surface it in the dedicated question dialog from history. */
  onPendingQuestion?: (sessionName: string, q: TrailingAskQuestion | null) => void;
  /** Reconcile the full history snapshot of pending questions for this session. */
  onReconcilePendingQuestions?: (sessionName: string, snapshot: HistoryAskQuestionSnapshot) => void;
  /** Submit an inline timeline answer for a trailing ask.question event. */
  onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
  session: SessionInfo;
  sessions: SessionInfo[];
  subSessions: Array<{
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
  ws: WsClient | null;
  connected: boolean;
  /** Whether this pane is the currently active session (controls show/hide). */
  isActive: boolean;
  /** Keep ChatView DOM and SessionControls draft mounted while inactive (aggregate LRU resident panes). */
  keepAlive?: boolean;
  /** Mount ChatView eagerly while hidden for bounded prewarmed cross-server aggregate residents. */
  prewarmMount?: boolean;
  /** Current view mode for this session. */
  viewMode: ViewMode;
  /** For future split-view focus highlighting. */
  focused?: boolean;
  /** Whether this pane is the active target for window-level shortcuts. */
  keyboardActive?: boolean;
  quickData: UseQuickDataResult;
  detectedModel?: string;

  // ── Ref-registration callbacks ─────────────────────────────────────────────
  /** Called with the terminal fit function so app.tsx can call it on resize/reconnect. */
  onFitFn?: (fn: () => void) => void | (() => void);
  /** Called with the terminal scroll-to-bottom function. */
  onScrollBottomFn?: (fn: () => void) => void | (() => void);
  /** Called with the terminal focus function. */
  onFocusFn?: (fn: () => void) => void | (() => void);
  /** Called with the chat scroll-to-bottom function. */
  onChatScrollFn?: (fn: (opts?: { passive?: boolean }) => boolean | void) => void | (() => void);
  /** Called with the chat input element ref so app.tsx can route keystrokes to it. */
  onInputRef?: (el: HTMLDivElement | null) => void;
  /** Called with the terminal diff applier for this session. */
  onDiff?: (apply: (diff: TerminalDiff) => void) => void | (() => void);
  /** Called with the terminal history applier for this session. */
  onHistory?: (apply: (content: string) => void) => void | (() => void);
  /** Stable pane key used to register this main pane's gated starter-prompt sender. */
  starterSenderKey?: string | null;

  // ── Action callbacks ────────────────────────────────────────────────────────
  onStopProject?: (project: string) => void;
  /** Restart this session when terminal recovery is exhausted. */
  onRestart?: () => void;
  onRenameSession?: () => void;
  onSettings?: (intent?: SessionSettingsOpenIntent) => void;
  onShareSession?: (session: SessionInfo, subSessionId?: string | null) => void;
  sessionPinned?: boolean;
  stopBlockedByPinned?: boolean;
  onToggleSessionPin?: (sessionName: string) => void;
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
  /** Called after shortcut/action button clicks — use to restore xterm focus. */
  onAfterAction?: () => void;
  /** Open a file preview in the shared floating preview host. */
  onPreviewFile?: (request: FileBrowserPreviewRequest) => void;
  /** Open a loopback URL in the shared local-web-preview host. */
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  /** Open a Cloud Docs preview by document ID. */
  onCloudDocClick?: (docId: string) => void;
  /** Open a Remote Desktop window by nodeId or serverId. */
  onRemoteDesktopClick?: (targetId: string) => void;
  /** Jump to the source server and project session from a cross-machine collab card. */
  onCollabJump?: (target: CollabJumpTarget) => void;
  /** Mobile: whether the file browser overlay is open. */
  mobileFileBrowserOpen?: boolean;
  /** Mobile: optional starting directory when revealing a deliverable folder. */
  mobileFileBrowserInitialPath?: string | null;
  /** Mobile: called when the file browser overlay requests close. */
  onMobileFileBrowserClose?: () => void;
  /** Reveal a deliverable file or directory in a standalone file browser window. */
  onRevealDirectory?: (request: FileBrowserRevealRequest) => void;
  /** Open Controlled Nodes management (forwarded to SessionControls -> FileBrowser -> DocShareDialog). */
  onOpenNodeGroups?: () => void;
  /** Text to prefill into the input when a navigation action carries a quote. */
  pendingPrefillText?: string | null;
  /** Called after pendingPrefillText has been consumed by the input. */
  onPendingPrefillApplied?: () => void;
  /** Task-jump quote card to attach above the composer when arriving from Task Mode. */
  pendingTaskQuote?: PendingTaskQuotePayload | null;
  /** Called after pendingTaskQuote has been attached to the composer. */
  onPendingTaskQuoteConsumed?: (nonce: number) => void;
  /** Pending shared files/text from external app share target modal. */
  pendingSharedUpload?: PendingSharedSessionUpload | null;
  /** Called after pendingSharedUpload has been consumed by the target session composer. */
  onPendingSharedUploadConsumed?: (id: string) => void;
  /** Nonce for a native Pro voice intent targeting this session pane. */
  pendingVoiceOpenNonce?: number | null;
  /** Called once pendingVoiceOpenNonce is consumed. */
  onPendingVoiceOpenConsumed?: (nonce: number) => void;
  /** Gate version-sensitive panels when the loaded frontend is stale. */
  onVersionSensitiveAction?: (featureLabel: string, action: () => void) => void;
  /** Pass down task navigation overlay collapse intent to target session panel. */
  pendingCollapseOverlay?: PendingTaskPanelCollapseTarget | boolean | null;
  /** Notified when target session panel consumes pending collapse intent. */
  onPendingCollapseConsumed?: (nonce?: number) => void;
  /** Allow opening DocShare controls from embedded FileBrowser instances (false for shared-in callers). */
  canManageFileShares?: boolean;
  /** Non-blocking error toast callback from App shell. */
  onErrorToast?: (message: string) => void;
  /** Non-blocking success toast callback from App shell. */
  onSuccessToast?: (message: string) => void;
  /** Open/focus the Task Console from session controls. */
  onOpenTaskConsole?: () => void;
}

export function SessionPane({
  serverId,
  serverName,
  externalRelayOrigin,
  onOpenRemoteDesktop,
  onPendingQuestion,
  onReconcilePendingQuestions,
  onAskAnswer,
  session,
  sessions,
  subSessions,
  ws,
  connected,
  isActive,
  keepAlive = false,
  prewarmMount = false,
  keyboardActive,
  viewMode,
  quickData,
  detectedModel,
  onFitFn,
  onScrollBottomFn,
  onFocusFn,
  onChatScrollFn,
  onInputRef,
  onDiff,
  onHistory,
  starterSenderKey,
  onStopProject,
  onRestart,
  onRenameSession,
  onSettings,
  onShareSession,
  sessionPinned,
  stopBlockedByPinned,
  onToggleSessionPin,
  onViewRepo,
  onTransportConfigSaved,
  onSessionSaved,
  getLatestSession,
  onSessionSwitchCommit,
  onOpenCcPresetManager,
  onAfterAction,
  onPreviewFile,
  onOpenLocalWebPreview,
  onCloudDocClick,
  onRemoteDesktopClick,
  onCollabJump,
  mobileFileBrowserOpen,
  mobileFileBrowserInitialPath,
  onMobileFileBrowserClose,
  onRevealDirectory,
  onOpenNodeGroups,
  pendingPrefillText,
  onPendingPrefillApplied,
  pendingTaskQuote,
  onPendingTaskQuoteConsumed,
  pendingSharedUpload,
  onPendingSharedUploadConsumed,
  pendingVoiceOpenNonce,
  onPendingVoiceOpenConsumed,
  onVersionSensitiveAction,
  pendingCollapseOverlay,
  onPendingCollapseConsumed,
  canManageFileShares = true,
  onErrorToast,
  onSuccessToast,
  onOpenTaskConsole,
}: SessionPaneProps) {
  recordPerfRender(isActive ? 'SessionPane:active' : 'SessionPane:hidden');
  const effectiveCanManageFileShares = canManageFileShares && !isShareScopedState(session.sharedState);
  const { t } = useTranslation();
  const sessionName = session.name;
  const hasChatTimeline = session.agentType !== 'shell' && session.agentType !== 'script';
  const [composerText, setComposerText] = useState('');
  const [quickCollabOpenNonce, setQuickCollabOpenNonce] = useState(0);
  const handleOpenQuickCollabManager = useCallback(() => {
    setQuickCollabOpenNonce((n) => n + 1);
  }, []);
  const executionRouting = useExecutionRouting(serverId ?? null);
  const {
    state: executionCloneLaunchState,
    launch: launchExecutionClones,
  } = useExecutionCloneLaunch({
    ws,
    connected,
    sessionName,
    ownerSessionName: sessionName,
  });

  // ── Timeline ────────────────────────────────────────────────────────────────
  const {
    events: timelineEvents,
    loading: timelineLoading,
    refreshing: timelineRefreshing,
    historyStatus: timelineHistoryStatus,
    loadingOlder: timelineLoadingOlder,
    hasOlderHistory: timelineHasOlderHistory,
    addOptimisticUserMessage,
    markOptimisticFailed,
    removeOptimisticMessage,
    retryOptimisticMessage,
    loadOlderEvents,
    historyGap: timelineHistoryGap,
    loadMessageContext,
    loadedTimelineRanges,
    forceRefresh: timelineForceRefresh,
  } = useTimeline(sessionName, ws, serverId, {
    ...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {}),
    incognito: session.incognito,
    // A focused sub-session window owns keyboard/recovery focus while it is
    // open. Keep this main pane mounted and subscribed, but do not let it join
    // the same global resume broadcast and double the foreground work.
    isActiveSession: keyboardActive ?? isActive,
    isVisible: isActive,
    subscriptionMode: isActive ? 'full' : 'summary',
    bootstrapWhenVisible: true,
    disableHistory: !hasChatTimeline,
    authoritativeSessionState: session.state,
    ...(session.authoritativeIdleAt !== undefined ? { authoritativeIdleAt: session.authoritativeIdleAt } : {}),
    ...(session.sessionInstanceId !== undefined ? { sessionInstanceId: session.sessionInstanceId } : {}),
    ...(session.runtimeEpoch !== undefined ? { runtimeEpoch: session.runtimeEpoch } : {}),
  });
  const historyStatus = timelineHistoryStatus ?? IDLE_HISTORY_STATUS;

  // Re-surface a still-pending agent question in the dedicated dialog from
  // timeline history (e.g. opened from a push notification / after reload).
  useEffect(() => {
    if (!isActive || (!onPendingQuestion && !onReconcilePendingQuestions)) return;
    const snapshot = collectHistoryAskQuestionSnapshot(timelineEvents, { nowMs: Date.now() });
    if (onReconcilePendingQuestions) {
      onReconcilePendingQuestions(sessionName, snapshot);
      return;
    }
    onPendingQuestion?.(sessionName, snapshot.trailing);
    for (const question of snapshot.asyncQuestions) onPendingQuestion?.(sessionName, question);
  }, [isActive, onPendingQuestion, onReconcilePendingQuestions, sessionName, timelineEvents]);

  // ── Quotes ────────────────────────────────────────────────────────────────
  const [quotes, setQuotes] = useState<string[]>([]);
  const [taskQuote, setTaskQuote] = useState<string | null>(null);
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
  const removeQuote = useCallback((index: number) => {
    setQuotes((prev) => prev.filter((_, i) => i !== index));
  }, []);
  const clearTaskQuote = useCallback(() => {
    setTaskQuote(null);
  }, []);

  // ── Retry failed send ─────────────────────────────────────────────────────
  // Reads the failed optimistic bubble from the timeline cache (it stores the
  // original text + extras), dispatches a fresh session.send with a new
  // commandId, and updates the existing bubble in place.
  const timelineEventsRef = useRef(timelineEvents);
  timelineEventsRef.current = timelineEvents;
  const handleResendFailed = useCallback((commandId: string, text: string) => {
    if (!ws && !serverId) return;
    const failedEvent = timelineEventsRef.current.find(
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
    const scopedWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOrigin);
    const retryScope = {
      externalRelayOrigin,
      accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOrigin),
      serverId,
      sessionName,
    };
    try {
      // Retry replays the ORIGINAL send verbatim: `resendExtra` already carries
      // the alias A′ map resolved when the user first composed it, so we must
      // NOT re-resolve here (Cx1-2/Cx1-3) — re-resolving against the current
      // list could change or leak values.
      dispatchSessionSend(ws, serverId, {
        sessionName,
        text,
        ...(resendExtra ?? {}),
        commandId: newCommandId,
      }, (err) => {
        markOptimisticFailed(newCommandId, formatSessionSendErrorMessage(err));
      }, () => {
        markReconnectOutboxEntryHttpAccepted(retryScope, newCommandId, scopedWs);
      }, {
        ...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {}),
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
  }, [externalRelayOrigin, markOptimisticFailed, retryOptimisticMessage, serverId, sessionName, ws]);

  // ── Usage & thinking state ──────────────────────────────────────────────────
  const effectiveSession = usePendingDaemonModelSwitch(session, timelineEvents);
  const matchingUsageEvents = useMemo(
    () => timelineEvents.filter((e) => e.type === 'usage.update' && doesTimelineEventMatchSessionInstance(e, effectiveSession)),
    [effectiveSession, timelineEvents],
  );
  const lastUsage = useMemo(() => extractLatestUsage(matchingUsageEvents), [matchingUsageEvents]);

  const lastCostEvent = useMemo(() => {
    for (let i = timelineEvents.length - 1; i >= 0; i--) {
      if (timelineEvents[i].type === 'usage.update' && timelineEvents[i].payload.costUsd) {
        return {
          eventId: timelineEvents[i].eventId,
          costUsd: (timelineEvents[i].payload as { costUsd: number }).costUsd,
        };
      }
    }
    return null;
  }, [timelineEvents]);

  const normalizedPropRelayOrigin = externalRelayOrigin !== undefined
    ? (externalRelayOrigin ? normalizeRelayOrigin(externalRelayOrigin) : null)
    : undefined;
  const matchedWs = ws && doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin) ? ws : null;
  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin?.() ?? null) : null);
  const costTargetKey = buildTargetAccountKey(resolvedExternalRelayOrigin, serverId, sessionName);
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
    serverId,
    externalRelayOrigin: resolvedExternalRelayOrigin,
    ...(resolvedAccountUserId !== undefined ? { accountUserId: resolvedAccountUserId } : {}),
  }), [resolvedAccountUserId, resolvedExternalRelayOrigin, serverId]);

  useEffect(() => {
    if (!lastCostEvent?.costUsd) return;
    if (!costAccountResolved) return;
    if (ws && !matchedWs) return;
    const dedupeKey = `${costTargetKey}\0${resolvedAccountUserId ?? '__primary__'}\0${lastCostEvent.eventId}\0${lastCostEvent.costUsd}`;
    if (lastRecordedCostKeyRef.current === dedupeKey) return;
    lastRecordedCostKeyRef.current = dedupeKey;
    recordCost(sessionName, lastCostEvent.costUsd, costScope);
  }, [costAccountResolved, costScope, costTargetKey, lastCostEvent?.costUsd, lastCostEvent?.eventId, matchedWs, resolvedAccountUserId, sessionName, ws]);

  const rawActiveThinkingTs = useMemo(() => getActiveThinkingTs(timelineEvents), [timelineEvents]);
  const rawStatusText = useMemo(() => getActiveStatusText(timelineEvents), [timelineEvents]);
  const rawActiveToolCall = useMemo(() => hasActiveToolCall(timelineEvents), [timelineEvents]);
  const pendingUserSend = useMemo(() => hasPendingUserSend(timelineEvents), [timelineEvents]);
  const transportActivityDetail = useMemo(() => getLatestTransportActivityDetail(timelineEvents), [timelineEvents]);
  const timelineSessionStateInfo = useMemo(() => getTailSessionStateInfo(timelineEvents), [timelineEvents]);
  const timelineLastEventTs =
    timelineEvents.length > 0 ? (timelineEvents[timelineEvents.length - 1]?.ts ?? null) : null;
  const rawActiveTimelineTurn = useMemo(() => hasActiveTimelineTurn(timelineEvents), [timelineEvents]);
  const {
    activeThinkingTs,
    activeToolCall,
    activeTimelineTurn,
    statusText,
  } = useMemo(() => resolveAuthoritativeTimelineSignals({
    sessionState: session.state,
    authoritativeIdleAt: session.authoritativeIdleAt,
    timelineLastEventTs,
    activeThinkingTs: rawActiveThinkingTs,
    activeToolCall: rawActiveToolCall,
    activeTimelineTurn: rawActiveTimelineTurn,
    statusText: rawStatusText,
  }), [rawActiveThinkingTs, rawActiveTimelineTurn, rawActiveToolCall, rawStatusText, session.authoritativeIdleAt, session.state, timelineLastEventTs]);
  const timelineSessionState = timelineSessionStateInfo.state;
  const liveSessionState = useMemo(
    () => resolveTimelineBackedSessionState({
      timelineState: timelineSessionState,
      sessionState: session.state,
      activeThinking: !!activeThinkingTs,
      activeToolCall,
      activeTransportTurn: activeTimelineTurn,
      authoritativeIdleAt: session.authoritativeIdleAt,
      timelineStateTs: timelineSessionStateInfo.ts,
      timelineLastEventTs,
    }),
    [activeThinkingTs, activeTimelineTurn, activeToolCall, session.authoritativeIdleAt, session.state, timelineLastEventTs, timelineSessionState, timelineSessionStateInfo.ts],
  );
  // shell / script sessions have no agent state, no token usage, no quota —
  // suppress the footer entirely so they don't see misleading "Agent
  // working..." text when raw bytes flow (idle detection fires session.state
  // 'running' on any pipe-pane output, not just real agent activity).
  const isAgentlessSession = session.agentType === 'shell' || session.agentType === 'script';
  const shouldShowFooter = !isAgentlessSession;

  // Effective view mode: transport sessions are always chat
  const effectiveRuntimeType = resolveSessionInfoRuntimeType(session);
  const isTransportSession = effectiveRuntimeType === 'transport';
  const effectiveViewMode: ViewMode = isTransportSession ? 'chat' : viewMode;
  const controlsSession = useMemo<SessionInfo>(() => {
    if (!isTransportSession || !liveSessionState || liveSessionState === effectiveSession.state) return effectiveSession;
    return { ...effectiveSession, state: liveSessionState as SessionInfo['state'] };
  }, [effectiveSession, isTransportSession, liveSessionState]);

  // ── Chat scroll + input ref ─────────────────────────────────────────────────
  const chatScrollFnRef = useRef<((opts?: { passive?: boolean }) => boolean | void) | null>(null);
  const setChatScrollFn = useCallback((fn: (opts?: { passive?: boolean }) => boolean | void) => {
    chatScrollFnRef.current = fn;
    return onChatScrollFn?.(fn);
  }, [onChatScrollFn]);

  // Terminal scroll fn (populated by TerminalView, also forwarded to app.tsx via onScrollBottomFn prop)
  const termScrollFnRef = useRef<(() => void) | null>(null);
  const handleTermScrollFn = useCallback((fn: () => void) => {
    termScrollFnRef.current = fn;
    return onScrollBottomFn?.(fn);
  }, [onScrollBottomFn]);

  // inputRef for SessionControls — expose to app.tsx via onInputRef
  const inputRef = useRef<HTMLDivElement>(null);
  usePendingTaskQuote(isActive, pendingTaskQuote, onPendingTaskQuoteConsumed, setTaskQuote, inputRef);
  const onInputRefRef = useRef(onInputRef);
  onInputRefRef.current = onInputRef;
  const fileDropTargetRef = useRef<HTMLDivElement>(null);
  // Re-register with app.tsx when session becomes active/inactive
  useEffect(() => {
    if (isActive) {
      if (inputRef.current && inputRef.current.isConnected) {
        onInputRefRef.current?.(inputRef.current);
        return undefined;
      }
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(() => {
          const el = inputRef.current;
          onInputRefRef.current?.(el && el.isConnected ? el : null);
        });
        return () => cancelAnimationFrame(id);
      }
      return undefined;
    }
    onInputRefRef.current?.(null);
    return undefined;
  }, [isActive]);
  useEffect(() => () => {
    onInputRefRef.current?.(null);
  }, []);

  // ── Scroll to bottom in whichever view is active ────────────────────────────
  const scrollToBottom = useCallback(() => {
    if (effectiveViewMode === 'chat') {
      chatScrollFnRef.current?.();
    } else {
      termScrollFnRef.current?.();
    }
  }, [effectiveViewMode]);

  const executionTemplateDisplayName = useMemo(() => {
    const template = executionRouting.templateSessionName;
    if (!template) return null;
    const sub = subSessions.find((item) => item.sessionName === template);
    if (sub && !isExecutionCloneTemplateLike(sub)) return sub.label || sub.sessionName.split('_').pop() || sub.sessionName;
    return null;
  }, [executionRouting.templateSessionName, subSessions]);
  const hasValidExecutionTemplate = Boolean(
    executionRouting.enabled
    && executionRouting.templateSessionName
    && executionTemplateDisplayName
    && executionRouting.templateSessionName !== sessionName,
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
    launchExecutionClones({
      text,
      templateSessionName: executionRouting.templateSessionName,
      ...executionRouting.limits,
    });
  }, [composerText, connected, executionRouting.limits, executionRouting.templateSessionName, hasValidExecutionTemplate, launchExecutionClones, ws]);

  const terminalVisible = isActive && effectiveViewMode === 'terminal';
  const chatVisible = isActive && effectiveViewMode === 'chat';
  const hasOpenedChatRef = useRef(chatVisible);
  if (chatVisible && hasChatTimeline) {
    hasOpenedChatRef.current = true;
  }
  const allowPrewarmMount = prewarmMount && !isConstrainedMobileRuntime();
  const keepChatResident = keepAlive && (hasOpenedChatRef.current || (allowPrewarmMount && effectiveViewMode === 'chat')) && hasChatTimeline;
  const shouldMountChat = chatVisible || keepChatResident;
  const shouldMountControls = isActive || keepChatResident;
  const isShellLike = session.agentType === 'shell' || session.agentType === 'script';
  const [ptyResetGen, setPtyResetGen] = useState(0);
  const shellTransport = useMemo(
    () => (isShellLike && ws ? createWsTerminalTransport(ws, sessionName, () => setPtyResetGen((g) => g + 1)) : undefined),
    [isShellLike, sessionName, ws],
  );
  const isShellTerminal = terminalVisible && isShellLike;
  const isShareScopedSession = isShareScopedState(session.sharedState);
  const terminalReadOnly = isShareScopedSession
    && session.sharedState?.effectiveRole !== 'participant';
  const canControlStarter = canSharedActorControlSession(session.sharedState);
  const isStarterAllowed = hasChatTimeline && !isShellLike && !isSubSessionName(sessionName) && canControlStarter;
  const starterSendInFlightRef = useRef(false);
  const starterTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (starterTimerRef.current !== null) {
      window.clearTimeout(starterTimerRef.current);
      starterTimerRef.current = null;
    }
  }, []);
  const handleStarterPrompt = useCallback((prompt: string): boolean => {
    const trimmed = prompt.trim();
    if (!trimmed || !isStarterAllowed || ((!connected || !ws) && !serverId) || starterSendInFlightRef.current) return false;
    starterSendInFlightRef.current = true;
    const commandId = globalThis.crypto?.randomUUID?.()
      ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const scopedWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOrigin);
    if (!serverId && !scopedWs) return false;
    const starterScope = {
      externalRelayOrigin,
      accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOrigin),
      serverId,
      sessionName,
    };
    try {
      if (!ws || !ws.connected || hasPendingReconnectOutboxEntries(starterScope, scopedWs)) {
        enqueueReconnectOutboxEntry({
          scope: starterScope,
          commandId,
          text: trimmed,
          initialNextRetryAtMs: Date.now(),
          ws: scopedWs,
          onTerminalError: (id, termErr) => markOptimisticFailed(id, formatSessionSendErrorMessage(termErr)),
        });
        if (ws?.connected || serverId) {
          void flushReconnectOutboxForScope(starterScope, { ws: scopedWs });
        }
      } else {
        dispatchSessionSend(ws, serverId, {
          sessionName,
          text: trimmed,
          commandId,
        }, (err) => {
          markOptimisticFailed(commandId, formatSessionSendErrorMessage(err));
        }, () => {
          markReconnectOutboxEntryHttpAccepted(starterScope, commandId, scopedWs);
        }, {
          ...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {}),
          onTransientHttpFailure: () => {
            markReconnectOutboxEntryRetryable(starterScope, commandId, undefined, scopedWs);
          },
        });
      }
      addOptimisticUserMessage(trimmed, commandId);
      requestActiveTimelineRefreshAfterUserAction();
      scrollToBottom();
      if (starterTimerRef.current !== null) window.clearTimeout(starterTimerRef.current);
      starterTimerRef.current = window.setTimeout(() => {
        starterTimerRef.current = null;
        starterSendInFlightRef.current = false;
      }, 600);
      return true;
    } catch (err) {
      if (isTerminalSessionSendError(err)) {
        addOptimisticUserMessage(trimmed, commandId);
        markOptimisticFailed(commandId, formatSessionSendErrorMessage(err));
        scrollToBottom();
        if (starterTimerRef.current !== null) {
          window.clearTimeout(starterTimerRef.current);
          starterTimerRef.current = null;
        }
        starterSendInFlightRef.current = false;
        return false;
      }
      enqueueReconnectOutboxEntry({
        scope: starterScope,
        commandId,
        text: trimmed,
        ws: scopedWs,
        onTerminalError: (id, termErr) => markOptimisticFailed(id, formatSessionSendErrorMessage(termErr)),
      });
      addOptimisticUserMessage(trimmed, commandId);
      scrollToBottom();
      if (starterTimerRef.current !== null) window.clearTimeout(starterTimerRef.current);
      starterTimerRef.current = window.setTimeout(() => {
        starterTimerRef.current = null;
        starterSendInFlightRef.current = false;
      }, 600);
      return true;
    }
  }, [addOptimisticUserMessage, connected, externalRelayOrigin, isStarterAllowed, markOptimisticFailed, scrollToBottom, serverId, sessionName, ws]);
  const starterSenderImplRef = useRef(handleStarterPrompt);
  starterSenderImplRef.current = handleStarterPrompt;
  const stableStarterSender = useCallback((prompt: string): boolean => starterSenderImplRef.current(prompt), []);
  const hasWs = Boolean(ws);
  const canReachStarterTarget = hasWs || Boolean(serverId);
  useLayoutEffect(() => {
    if (!starterSenderKey) return undefined;
    return registerStarterPromptSender(
      starterSenderKey,
      isStarterAllowed && canReachStarterTarget ? stableStarterSender : null,
    );
  }, [canReachStarterTarget, isStarterAllowed, stableStarterSender, starterSenderKey]);
  const legacyCodexModel = loadLegacyCodexModelPreferenceForModelessSession(effectiveSession, detectedModel, lastUsage?.model);
  const effectiveDetectedModel = detectedModel ?? legacyCodexModel ?? undefined;

  useEffect(() => {
    if (!terminalVisible || !connected || !ws) return;
    try { ws.sendSnapshotRequest(sessionName); } catch { /* ignore */ }
  }, [terminalVisible, connected, ws, sessionName]);

  useEffect(() => {
    if (isActive) return;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && fileDropTargetRef.current?.contains(activeEl)) {
      activeEl.blur();
    }
  }, [isActive]);


  return (
    <div
      ref={fileDropTargetRef}
      class={`session-pane${isActive ? '' : ' session-pane-inactive'}${isShellTerminal ? ' shell-terminal-pane' : ''}`}
    >
      {/* Terminal view: kept alive, shown/hidden via CSS display */}
      <div
        key={`term-${serverId}:${sessionName}`}
        style={{ display: terminalVisible ? 'flex' : 'none', flex: 1, overflow: 'hidden' }}
      >
        {terminalVisible && <TerminalView
            key={`term-view-${ptyResetGen}`}
            sessionName={sessionName}
            ws={ws}
            connected={connected}
            transport={shellTransport}
            active={terminalVisible}
            onDiff={onDiff ? (apply) => onDiff(apply) : undefined}
            onHistory={onHistory ? (apply) => onHistory(apply) : undefined}
            onFocusFn={onFocusFn}
            onFitFn={onFitFn}
            onScrollBottomFn={handleTermScrollFn}
            mobileInput={isShellLike && !terminalReadOnly}
            desktopPasteShortcut={isShellLike && !terminalReadOnly}
            readOnly={terminalReadOnly}
            onRestart={onRestart}
          />}
      </div>

      {/* Chat view: kept mounted (hidden via display:none) for keepAlive aggregate residents */}
      {shouldMountChat && (
        <div style={{ display: chatVisible ? 'contents' : 'none' }}>
        <ChatView
          visible={chatVisible}
          preserveScrollOnReveal={keepAlive}
          events={timelineEvents}
          loading={timelineLoading}
          refreshing={timelineRefreshing}
          onForceSync={timelineForceRefresh}
          historyStatus={historyStatus}
          loadingOlder={timelineLoadingOlder}
          hasOlderHistory={timelineHasOlderHistory}
          onLoadOlder={loadOlderEvents}
          historyGap={timelineHistoryGap}
          onLoadMessageContext={loadMessageContext}
          loadedTimelineRanges={loadedTimelineRanges}
          sessionId={sessionName}
          incognito={isIncognitoSession(session)}
          sharedSession={isMultiUserSharedSession(session)}
          sessions={sessions}
          sessionState={liveSessionState ?? undefined}
          onScrollBottomFn={setChatScrollFn}
          workdir={session.projectDir}
          onViewRepo={onViewRepo}
          onPreviewFile={onPreviewFile}
          onRevealDirectory={onRevealDirectory}
          onOpenLocalWebPreview={onOpenLocalWebPreview}
          onCloudDocClick={onCloudDocClick}
          onRemoteDesktopClick={onRemoteDesktopClick}
          onCollabJump={onCollabJump}
          ws={connected ? ws : null}
          serverId={serverId}
          {...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {})}
          onOpenQuickCollabManager={handleOpenQuickCollabManager}
          scopeFilesToSession={!!session.sharedState && session.sharedState.targetKind !== 'server'}
          readOnlyFiles={!!session.sharedState && session.sharedState.effectiveRole !== 'participant'}
          canManageFileShares={effectiveCanManageFileShares}
          onQuote={addQuote}
          agentType={session.agentType}
          onResendFailed={handleResendFailed}
          onStarterPrompt={isStarterAllowed ? handleStarterPrompt : undefined}
          starterDisabled={!canReachStarterTarget}
          onAskAnswer={onAskAnswer}
          messagePinsEnabled
          pendingCollapseOverlay={pendingCollapseOverlay}
          onPendingCollapseConsumed={onPendingCollapseConsumed}
        />
        </div>
      )}

      {/* Usage footer: shown only when active */}
      {isActive && shouldShowFooter && (
        <UsageFooter
          usage={lastUsage ?? { inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
          sessionName={sessionName}
          serverId={serverId}
          externalRelayOrigin={resolvedExternalRelayOrigin}
          {...(resolvedAccountUserId !== undefined ? { accountUserId: resolvedAccountUserId } : {})}
          sessionState={liveSessionState}
          agentType={session.agentType}
          wsClient={ws}
          connected={connected}
          modelOverride={resolveEffectiveSessionModel(effectiveSession, effectiveDetectedModel, lastUsage?.model)}
          planLabel={session.planLabel}
          quotaLabel={session.quotaLabel}
          quotaUsageLabel={session.quotaUsageLabel}
          quotaMeta={session.quotaMeta}
          codexCreditsBalance={session.codexCreditsBalance}
          codexCreditsUnlimited={session.codexCreditsUnlimited}
          showCost={Boolean(lastCostEvent) && costAccountResolved}
          activeThinkingTs={activeThinkingTs}
          statusText={statusText}
          activeToolCall={activeToolCall}
          activeTimelineTurn={activeTimelineTurn}
          pendingUserSend={pendingUserSend}
          transportActivityDetail={transportActivityDetail}
          sessionError={session.error}
          visible={isActive}
          {...(effectiveSession.sessionInstanceId !== undefined ? { sessionInstanceId: effectiveSession.sessionInstanceId } : {})}
          {...(effectiveSession.runtimeEpoch !== undefined ? { runtimeEpoch: effectiveSession.runtimeEpoch } : {})}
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

      {/* Session controls: kept mounted for keepAlive aggregate residents to preserve input drafts */}
      {shouldMountControls && (
        <SessionControls
          ws={ws}
          connected={connected}
          {...(externalRelayOrigin !== undefined ? { externalRelayOrigin } : {})}
          quickCollabOpenNonce={quickCollabOpenNonce}
          activeSession={controlsSession}
          inputRef={inputRef}
          onAfterAction={onAfterAction}
          onSend={(_name, text, meta) => {
            // Always inject the optimistic user bubble for normal chat sends.
            // Transport echoes reconcile by commandId, and queued sends are
            // removed from the timeline once the daemon emits queued state.
            //
            // EXCEPT for P2P commands: `@@all(discuss) xxx` / `@@label(audit) xxx`
            // is a command to start a P2P run — not a chat message to the
            // main session's agent. Injecting an optimistic bubble leaves a
            // stray user message in the main session's timeline (the real
            // conversation lives in .imc/discussions/<run>.md). Detect via
            // the payload extras the composer attaches for structured P2P
            // dispatch (p2pAtTargets / p2pMode / p2pSessionConfig). Skip
            // bubble injection entirely; the daemon emits `p2p.run_started`
            // which the discussions UI surfaces as its own run card.
            const extras = meta?.extra as Record<string, unknown> | undefined;
            const isP2pSend = !!extras && (
              Array.isArray(extras.p2pAtTargets) && extras.p2pAtTargets.length > 0
              || (typeof extras.p2pMode === 'string' && extras.p2pMode.length > 0)
              || (extras.p2pSessionConfig != null && typeof extras.p2pSessionConfig === 'object')
            );
            if (isP2pSend) return;
            if (!hasChatTimeline) return;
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
          onStopProject={onStopProject}
          onRenameSession={onRenameSession}
          onSettings={onSettings}
          onShareSession={onShareSession}
          sessionPinned={sessionPinned}
          stopBlockedByPinned={stopBlockedByPinned}
          onToggleSessionPin={onToggleSessionPin}
          onTransportConfigSaved={onTransportConfigSaved}
          onSessionSaved={onSessionSaved}
          getLatestSession={getLatestSession}
          onSessionSwitchCommit={onSessionSwitchCommit}
          onOpenCcPresetManager={onOpenCcPresetManager}
          sessionDisplayName={session.label ? formatLabel(session.label) : (session.project ?? null)}
          quickData={quickData}
          detectedModel={effectiveDetectedModel}
          hideShortcuts={false}
          activeThinking={!!activeThinkingTs}
          activeTransportTurn={activeTimelineTurn}
          transportTimelineEvents={timelineEvents}
          keyboardActive={isActive ? (keyboardActive ?? isActive) : false}
          mobileFileBrowserOpen={mobileFileBrowserOpen}
          mobileFileBrowserInitialPath={mobileFileBrowserInitialPath}
          onMobileFileBrowserClose={onMobileFileBrowserClose}
          onOpenNodeGroups={onOpenNodeGroups}
          sessions={sessions}
          subSessions={subSessions}
          serverId={serverId}
          serverName={serverName}
          onOpenRemoteDesktop={onOpenRemoteDesktop}
          fileDropTargetRef={fileDropTargetRef}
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
          canManageFileShares={effectiveCanManageFileShares}
          onErrorToast={onErrorToast}
          onSuccessToast={onSuccessToast}
          onOpenTaskConsole={onOpenTaskConsole}
          onCollabJump={onCollabJump}
        />
      )}
    </div>
  );
}
