import { createTimelineDisplayProjectionCache } from '../timeline/display-projection-cache.js';
import {
  initialSdkAgentsAutoOpen,
  resolveEffectiveSdkAgentsAutoOpen,
  resolveSdkAgentsTimerAction,
  SDK_AGENTS_AUTO_CLOSE_GRACE_MS,
  SDK_AGENTS_AUTO_OPEN_DELAY_MS,
  type SdkAgentsAutoOpenState,
} from '../timeline/sdk-agents-panel-stability.js';
import {
  computeRawSourceRevealLimit,
  computeRevealRenderItemLimit,
  createFallbackLocateState,
  decideFallbackLocateAction,
  viewItemMatchesEventId,
  type FallbackLocateState,
} from '../timeline/locate-anchor.js';
import { isHoverPreviewSuppressed, onHoverPreviewSuppressed } from '../hover-preview-gate.js';
import { scheduleAfterForegroundPaint } from '../app-resume-refresh.js';
import { itemKeysUnchanged, snapshotItemKeys, type ItemKeySnapshot } from './chat-view-item-keys.js';
import { HISTORY_GAP_MARKER_KEY, insertHistoryGapMarker, placeHistoryGapMarker } from './chat-history-gap.js';
import {
  isNeverRenderedTimelineEventType,
  projectAssistantTextForDisplay,
  isGuaranteedVisibleTimelineEvent,
} from '../../../src/shared/timeline/types.js';
import {
  SUPERVISION_AUTOMATION_KIND_PREFIX,
  SUPERVISION_AUDIT_HEARTBEAT_AUTOMATION_KIND,
  SUPERVISION_EXECUTION_STATES,
  SUPERVISION_IMPLEMENTATION_HEARTBEAT_AUTOMATION_KIND,
  SUPERVISION_USER_PROMPT_LABEL_KEYS,
  SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND,
  type SupervisionExecutionState,
} from '@shared/supervision-config.js';
import { SUPERVISION_HEARTBEAT_GLYPH } from '@shared/supervision-heartbeat.js';
import {
  CRON_COMPLETION_POLICY,
  CRON_RUN_TIMELINE,
  readCronRunTimelineProjection,
  type CronRunTimelineProjection,
} from '@shared/cron-types.js';
import type { DaemonUserNoticeCode } from '@shared/daemon-user-notices.js';
import { localizeDaemonUserNoticeEvent, readAuthenticatedDaemonNoticeCode } from '../daemon-user-notice-i18n.js';
import { isSessionLifecycleBoundaryStateEvent, resolveAssistantNoticeTransition, shouldFlushBeforeTaskPairNotification, shouldFlushToolsBeforeEvent } from '../lib/chat-timeline-boundaries.js';
import { recordPerfRender } from '../perf-render-debug.js';
import { localizeChatDownloadError } from '../chat-download-error.js';
import { copyToClipboard } from '../util/clipboard.js';
import {
  clearTouchHapticTriggered,
  markTouchHapticTriggered,
  triggerHaptic,
} from '../util/haptics.js';
import { WEB_UNLOCK_COALESCE_MS } from '@shared/scale-limits.js';
import { isPreviewHandleRefreshableFailure } from '@shared/direct-file-transfer.js';
import {
  forgetAttachmentPreview,
  getAttachmentPreview,
  getAttachmentPreviewMeta,
  type AttachmentPreviewScope,
} from '../attachment-preview-cache.js';
import { CopiedIcon, CopyIcon, QuoteIcon } from './ActionIcons.js';
import { ConfirmButton } from './ConfirmButton.js';
import {
  computeTimelineItemErrorResetKey,
  TimelineItemErrorBoundary,
  TimelineItemRenderSlot,
} from './TimelineItemErrorBoundary.js';
import { isAutoLoginCapableAgentType, type AutoLoginCapableAgentType } from '@shared/provider-auth.js';
import { PROVIDER_ERROR_CODES } from '@shared/provider-error-codes.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { buildTargetAccountKey, getCurrentAuthScope, getCurrentAuthUserId, resolveStickyTargetAccountUserId, type StickyTargetAccountEntry } from '../stores/auth-scope.js';
/**
 * ChatView — renders TimelineEvent[] as a chat-style view.
 * Merges consecutive streaming assistant.text events into single blocks.
 * Supports basic Markdown rendering (code blocks, inline code, bold).
 */
import { loadFsLocalImagePreview } from '../fs-local-image-preview.js';
import {
  downloadPreviewWithDirectFallback,
  isDirectFileTransferStaleHandleError,
  isFileUploadCanceled,
  selectPreviewDownloadDestination,
  type DirectPreviewDownloadDestination,
} from '../direct-file-transfer.js';
import {
  beginDownloadTransfer,
  failDownloadTransfer,
  isDownloadTransferPaused,
  setDownloadTransferRetry,
} from '../download-transfer-store.js';
import { createDownloadTransferWiring } from '../download-transfer-wiring.js';
import {
  isMobileNavigationGestureActive,
  MOBILE_NAV_GESTURE_ACTIVE_EVENT,
  wasMobileNavigationGestureRecentlyActive,
} from '../mobile-navigation-gestures.js';
import { h, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback, useContext } from 'preact/hooks';
import {
  AskQuestionDismissContext,
  findAskQuestionResolvedRecord,
  getPendingQuestionClosureDisposition,
  getPendingQuestionMapValue,
  hasPendingQuestionIdentity,
  resolveAskQuestionDismissalForServer,
} from '../ask-question-dismiss.js';
import {
  collectSeenContextSubmittedAskIds,
  mergeSubmittedAskAnswersAcrossHistory,
  resolveHistoricalAskAnswerMap,
} from '../timeline/ask-question-view-helpers.js';
import { useCoalescedFrame } from '../hooks/useCoalescedFrame.js';
import { memo, createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type {
  TimelineEvent,
  WsClient,
  MemoryContextTimelinePayload,
  MemoryContextTimelineItem,
  MemoryContextTimelinePreferenceItem,
} from '../ws-client.js';
import type { FileChangeBatch, FileChangePatch } from '@shared/file-change.js';
import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';
import { isHttpFileRelayDisabledError, isInsufficientCapacityError } from '../upload-error.js';
import { attachmentDisplayName, attachmentDownloadId, isAbsoluteAttachmentPath } from '../attachment-refs.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { getDomRectToLayoutScale, UI_SCALE_EVENT } from '../ui-scale.js';
import { getChatTopActionsReserve } from '../chat-top-actions-reserve.js';
import { formatToolDuration, getContainedDurationWidth } from '../util/tool-duration.js';
import {
  SDK_SUBAGENT_DIAGNOSTIC,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_STATUS,
  SDK_SUBAGENT_TASK_TYPES,
} from '@shared/sdk-subagent-status.js';
import { parseUnifiedDiff } from '@shared/unified-diff.js';

import { isHtmlPreviewPath, type HtmlPreviewViewMode } from '@shared/html-preview.js';
import { canonicalizeChatFilePath } from '@shared/chat-local-path.js';
import { formatReadableSessionDisplayName } from '@shared/sanitize-project-name.js';
import { FileBrowser, type FileBrowserPreviewRequest, type FileBrowserRevealRequest } from './file-browser-lazy.js';
import { ChatMarkdown } from './ChatMarkdown.js';
import type { ChatLocalWebPreviewOpenHandler } from './ChatLoopbackLink.js';
import { AgentTodoList } from './AgentTodoList.js';
import { DelegationClaimBadge, readDelegationClaimMetadata } from './DelegationClaimBadge.js';
import { DelegationReplyInstructionCardView, DelegationSenderCardView } from './DelegationProtocolCard.js';
import { AskQuestionClearButton, AskQuestionOption, AskQuestionPagerControls, buildAskQuestionAnswer, localizeAskQuestionItem, useAskQuestionFormState, useHorizontalPager, type AskQuestionItem } from './AskQuestionDialog.js';
import {
  extractAskQuestionsFromToolCallPayload,
  extractToolResultIdentity,
  getAskQuestionSignature,
  isAskQuestionToolCallPayload,
  isFailedToolResultPayload,
  isMcpSurfacedAskResultPayload,
  normalizeAskQuestionsPayload,
  readAnsweredNativeAskToolResultText,
  resolveAskQuestionEventToolUseId,
} from '@shared/ask-question-normalize.js';
import { isInteractiveNonBlockingAskEvent, resolveAskQuestionAnswerMap } from '../find-pending-question.js';
import { parseDelegationProtocolMessage } from '@shared/agent-delegation-markers.js';
import { parseCollabInboundMessage, type CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import {
  parseOrgDispatchDeliveryMessage,
  parseOrgDispatchReportMessage,
} from '@shared/org-dispatches.js';
import { parseQuickCollabInboundMessage } from '@shared/quick-collab-agents.js';
import { CHAT_MESSAGE_ORIGINS, classifyUserMessageOrigin } from '@shared/chat-message-origin.js';
import { CollabMessageCard } from './CollabMessageCard.js';
import { QuickCollabInboundCard } from './QuickCollabInboundCard.js';
import { OrgDispatchInboundCard } from './opc/OrgDispatchInboundCard.js';
import {
  OrgDepartmentReplySlot,
  OrgDispatchReportCard,
} from './opc/OrgDispatchReportCard.js';
import { extractOrgDispatchPreviewFromMessage } from './opc/org-dispatch-display.js';
import { formatChatDateTime, formatChatMediumDateTime, formatChatMonthDayTime, resolveI18nLocale } from '../util/chat-datetime.js';
import { ChatVisibilityContext, createMessageImagePathMatcher } from '../util/chat-visibility-context.js';
import { isConstrainedMobileRuntime } from '../native-platform.js';
import { renderedUserMessageExceedsLineLimit, useMessageLineFold } from '../util/message-fold.js';
import { extractQuoteSummaryLine, splitLeadingUserQuotes } from '../user-quoted-message.js';
export { formatChatDateTime, renderedUserMessageExceedsLineLimit };
import { TIMELINE_DELETE_ERROR_CODES } from '@shared/timeline-protocol.js';
import { requestTimelineMessageDelete, resolveTimelineDeleteTargets, timelineDeleteErrorKey, TimelineDeleteError } from '../timeline-delete.js';
import {
  getTtsAutoReadEnabled,
  getTtsState,
  isTtsSupported,
  isTtsVoiceCaptureActive,
  prepareTextForTts,
  setTtsAutoReadEnabled,
  speakText,
  stopSpeaking,
  subscribeTtsPreferences,
  subscribeTtsState,
  type TtsPlaybackState,
} from '../tts.js';
import { formatTaskPairTtsAnnouncement } from '../task-pair-tts.js';
import { TtsQuickSettingsPopover } from './TtsQuickSettingsPopover.js';
import { claimRunKey } from './chat-run-keys.js';
import {
  advanceReaderRetentionState,
  computeBlankTopGapRecovery,
  computeHeadTrimHeightDelta,
  computeMeasuredScrollCorrection,
  computeReaderAnchorDelta,
  computeVisualViewportReaderTargetTop,
  isVirtualSliceCompletelyOffscreen,
  pickReaderAnchor,
  READER_WINDOW_EXTRA_LIMIT_CAP,
  reconcileTopOffset,
  resolveLoadOlderTopDistance,
  shouldClearZeroScrollReaderState,
  topOffsetStyle,
  type ReaderAnchor,
  type ReaderRetentionState,
  type VisibilityHideSnapshot,
} from '../chat-scroll-anchoring.js';
import {
  classifyFollowingScrollEvent,
  classifyTouchMoveDirection,
  isFollowingViewportLagging,
  PASSIVE_FOLLOW_TRANSITION_MS,
  shouldIgnorePointerScrollbarIntent,
  shouldSuppressBannerToggleRepin,
  shouldSwallowProgrammaticPinScroll,
  type TouchMoveDirection,
} from '../chat-scroll-follow-guard.js';
import {
  extractUnreadHeadBoundaryIds,
  findPrependedPrefixEndIndex,
  getFinalUnreadTextEntries,
} from '../chat-unread-count.js';
import { ExpandableTaskObjective } from './ExpandableTaskObjective.js';
import {
  CHAT_MOUNT_SETTLE_MS,
  CHAT_MOUNT_SETTLE_TICK_MS,
  CHAT_USER_SCROLL_UP_HOLD_MS,
  computeFollowThresholds,
} from './chat-follow-thresholds.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import {
  __chatLocalImagePreviewCacheInternals,
  __clearChatLocalImagePreviewCacheForTests,
  buildChatImageCacheKey,
  getCachedChatLocalImagePreview,
  getSubscribedChatImagePathsForScope,
  markChatLocalImagePreviewLoaded,
  peekCachedChatLocalImagePreview,
  revalidateCachedChatLocalImagePreview,
  subscribeChatLocalImagePreview,
} from '../chat-image-preview-cache.js';
import {
  ChatLocalImagePreview,
  type ChatLocalImagePreviewLoader,
} from './ChatLocalImagePreview.js';
import { HtmlFullscreenPreview, openHtmlPreviewInNewWindow, type HtmlFullscreenPreviewState } from './HtmlFullscreenPreview.js';
import {
  findNonLocalReferenceRanges,
  isImagePreviewPath,
  isLocalChatPath,
  renderChatPathActions,
  renderQuickCollabRefAction,
  splitTextWithCloudDocsAndUrls,
  ChatDeliverableBookmarkContext,
  ChatQuickCollabHostContext,
  type ChatDeliverableBookmarkTarget,
  type ChatPathDownloadHandler,
  type ChatRemoteDesktopActionLabels,
} from '../chat-path-actions.js';
import {
  extractTaggedAttachmentSpans,
  findPlainTextPathMatches,
  isCompactBadgePath,
} from '../util/chat-plain-path-matcher.js';
import {
  QUICK_COLLAB_SEND_STATUS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabOriginMirrorBanner,
  formatQuickCollabAliasDisplayName,
  formatQuickCollabSessionDisplayName,
  type QuickCollabMirrorReplyPayload,
  type QuickCollabOutboundPayload,
} from '@shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_VOTE_WS_MSG,
  hasRenderableQuickCollabVotePayload,
  type QuickCollabVoteUpdatedFrame,
} from '@shared/quick-collab-votes.js';
import { QuickCollabVoteCard } from './QuickCollabVoteCard.js';
import { setQuickCollabVoteUpdate } from '../stores/quick-collab-vote-store.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  hasRenderableQuickCollabAddApprovalPayload,
  type QuickCollabAddApprovalUpdatedFrame,
} from '@shared/quick-collab-approvals.js';
import { QuickCollabAddApprovalCard } from './QuickCollabAddApprovalCard.js';
import {
  ADVISORY_COUNCIL_WIRE_MSG,
} from '@shared/advisory-council.js';
import {
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  hasRenderableDriftAlertPayload,
} from '@shared/advisory-council-drift.js';
import {
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  hasRenderableVoiceSummaryPayload,
} from '@shared/live-control-voice-summary.js';
import {
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  hasRenderableImportantMemoryReceiptPayload,
} from '@shared/important-memory.js';
import { isMultiUserSharedSession, type SharedStateSummary } from '../tab-sharing-ui.js';
import { MemoryReceiptCapsule } from './memory-center/MemoryReceiptCapsule.js';
import { AdvisoryCouncilDriftAlertPill } from './AdvisoryCouncilDriftAlertPill.js';
import { LiveChatVoiceTrigger } from './LiveChatVoiceTrigger.js';
import { LiveVoiceSummaryCard } from './LiveVoiceSummaryCard.js';
import { OrgDispatchChatStrip } from './opc/OrgDispatchChatStrip.js';
import { setAdvisoryCouncilDriftAlertUpdate } from '../stores/advisory-council-store.js';
import { setQuickCollabAddApprovalUpdate } from '../stores/quick-collab-add-approval-store.js';
import { closeQuickCollabThread } from '../api/quick-collab.js';
import {
  markQuickCollabThreadClosed,
  useQuickCollabThreadClosed,
} from '../hooks/useQuickCollabAgents.js';
import { resolveDeliverableRevealPaths } from '../util/deliverable-file-reveal.js';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_SOURCES,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import { useDeliverables } from '../hooks/useDeliverables.js';
import { DeliverablesBar } from './DeliverablesBar.js';
import { DeliverableInlineCapsules } from './DeliverableInlineCapsules.js';
import {
  isTimestampCoveredByRanges,
  matchDeliverablesToTimelineItems,
  resolveDeliverableAnchorTarget,
  type LoadedTimelineRange,
} from '../deliverable-capsule-matching.js';
import {
  clearPendingDeliverableSourceJump,
  isLatestDeliverableSourceJumpRequest,
  peekPendingDeliverableSourceJump,
  requestDeliverableOpenRemote,
  requestDeliverableSourceJump,
  resolveDeliverableSessionTarget,
  subscribeDeliverableActionNotice,
  subscribeDeliverableSourceJump,
} from '../deliverable-navigation.js';
import { toggleDeliverableBookmarkFromMessage } from '../util/deliverable-bookmark-toggle.js';
import {
  formatDeliverableItemQuote,
  formatDeliverableQuote,
} from '../util/deliverable-quote.js';
import { ChatMachinePresenceContext } from '../chat-machine-presence.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { FontPrefsDropdown, useFontPrefs, DEFAULT_CHAT_FONT } from './FontPrefsDropdown.js';
import { APP_THEME_MODE, RESOLVED_APP_THEME } from '@shared/theme.js';
import { useAppTheme } from '../theme.js';
import { scaledCssFontPx, CHAT_FONT_SIZE_VAR } from '../global-font.js';
const CHAT_FONT_FAMILY_VAR = '--imcodes-chat-font-family';
import { markFirstContentReady, shouldUseIosMacTextScale } from '../native-platform.js';
import { subscribeDeviceLayoutChange } from '../mobile-device.js';
import { SessionRepoBranchSummary } from './SessionRepoBranchSummary.js';
import { usePref, parseBooleanish } from '../hooks/usePref.js';
import { useNonDeveloperMode } from '../hooks/useNonDeveloperMode.js';
import { isSubSessionName } from '@shared/session-scope.js';
import { isViewItemsEligibleForChatStarter } from './chat-starter-prompts.js';
import { OpcChatEmptyStarterGate } from './opc/OpcChatEmptyStarterGate.js';
import { buildPaneSessionKey } from '../aggregate-ws-pool.js';
import { PREF_KEY_MESSAGE_PIN_PREVIEW_MODE, PREF_KEY_SHOW_TOOL_CALLS } from '../constants/prefs.js';
import type { TimelineHistoryStatus, TimelineHistoryStepKey } from '../hooks/useTimeline.js';
import { positionChatActionMenu } from '../chat-action-menu-position.js';
import {
  CHAT_INITIAL_RENDER_ITEM_LIMIT,
  CHAT_RENDER_ITEM_INCREMENT,
  PREVIEW_EVENT_TAIL_LIMIT,
  PREVIEW_RENDER_ITEM_LIMIT,
  shouldSkipRichTextEnhancement,
  toolFoldDisplayText,
} from '../chat-render-limits.js';
import { domNodeToPlainText, selectionToPlainText } from '../util/dom-to-text.js';
import { selectionSignature } from '../util/selection-signature.js';
import { ZoomedTextDialog } from './ZoomedTextDialog.js';
import { formatSharedActorLabel } from '../tab-sharing-ui.js';
import { deriveSessionLiveStatus } from '../session-live-status.js';
import { getSessionStatePayloadDetail, isVisibleSessionStatePayload } from '@shared/session-activity-types.js';
import {
  PEER_AUDIT_VERDICTS,
  isPeerAuditRound,
  isPeerAuditRuntimeDisposition,
  isPeerAuditVerdict,
} from '@shared/peer-audit.js';
import {
  AGENT_DELEGATION_REPLY_TIMELINE_EVENT,
  readAgentDelegationSupervisionTaskProjection,
} from '@shared/agent-delegation.js';
import { mayContainInlineReferenceToken } from '../util/inline-reference-tokens.js';
import { stripHiddenPromptDirectives } from '@shared/hidden-prompt-directives.js';
import { parseTimelineDisplayText } from '../timeline-display-text.js';
import { isTaskPairAggregateId, TASK_PAIR_AUTOMATION_KIND, TASK_PAIR_HEARTBEAT_AUTOMATION_KIND, TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import { TaskPairStatusPanelHost } from './TaskPairStatusPanel.js';
import type { PendingTaskPanelCollapseTarget } from '../task-pair-panel-state.js';
import { TaskPairEventChip, type TaskPairMergedEventEntry } from './TaskPairEventChip.js';
import { parseTaskPairNotification, taskPairNotificationKey } from '@shared/task-pair-notification.js';
import { normalizeTaskPairEventVerb } from '../task-pair-event-action.js';
import {
  MESSAGE_PIN_LIMITS,
  isMessagePinEventType,
  type MessagePin,
  type MessagePinEventType,
} from '@shared/message-pins.js';
import { useMessagePins } from '../hooks/useMessagePins.js';
import { MessagePinsBar, type MessagePinPreviewMode } from './MessagePinsBar.js';
import { SessionUsagePanel } from './SessionUsagePanel.js';
import {
  clearPendingMessagePin,
  getPendingMessagePin,
  requestMessagePinNavigation,
  subscribeMessagePinNavigation,
} from '../message-pin-navigation.js';
import {
  deriveSdkSubagentStatusRows,
  type SdkSubagentAggregationResult,
  type SdkSubagentDiagnostic,
  type SdkSubagentStatusRow,
} from '../timeline/sdk-subagent-aggregator.js';
import type { LiveAssignmentStatus } from '../timeline/supervision-assignment-status.js';
import {
  evaluateTimelineHistorySignals,
  TIMELINE_TOOL_LIKE_EVENT_TYPES,
  type TimelineHistorySignals,
} from '../timeline/timeline-history-signals.js';
import { resizeHandleHoverEvents } from './window-resize.js';

interface Props {
  events: TimelineEvent[];
  loading: boolean;
  /** True while gap-filling new events after a cache hit */
  refreshing?: boolean;
  /** Per-session force-sync for the chat ↻ button — a visible HTTP backfill of
   *  THIS session's timeline. Provided by the parent that owns the useTimeline
   *  hook (main pane, sub-session window/card). The button only renders when
   *  this is provided. */
  onForceSync?: () => void;
  /** Visible history-fetch progress shown as a non-layout overlay. */
  historyStatus?: TimelineHistoryStatus | null;
  /** True while loading older events via backward pagination */
  loadingOlder?: boolean;
  /** False when no more history is available */
  hasOlderHistory?: boolean;
  /** The hole between a stale local cache and the newest block, while it is still being filled newest→oldest. */
  historyGap?: { lowerTs: number; upperTs: number | null } | null;
  /** Called when user wants to load older messages */
  onLoadOlder?: () => void;
  sessionState?: string;
  sessionId?: string | null;
  /** Explicit incognito flag from the owning session/sub-session model. */
  incognito?: boolean;
  /** True when the session is shared so memory receipts/panel never read user-private rows. */
  sharedSession?: boolean;
  /** Session labels used by task-pair status rows when the event omits one. */
  sessions?: readonly {
    name: string;
    label?: string | null;
    project?: string | null;
    projectName?: string | null;
    contextNamespace?: { projectId?: string | null; scope?: string | null } | null;
    sharedState?: SharedStateSummary | null;
    parentSession?: string | null;
    activeModel?: string | null;
    requestedModel?: string | null;
    effort?: string | null;
  }[];
  /** Receives a function that forces the chat list to scroll to the bottom. */
  onScrollBottomFn?: (fn: (opts?: { passive?: boolean }) => boolean | void) => void | (() => void);
  /** When true, render as a non-interactive preview (no scroll button, no status bar) */
  preview?: boolean;
  /** False for retained/collapsed windows: keep data cached but pause all chat timers. */
  visible?: boolean;
  /** When true (e.g. aggregate LRU keep-alive panes), keep follow state & scrollTop intact across visible false -> true. */
  preserveScrollOnReveal?: boolean;
  /** When provided, clicking file paths opens the shared floating preview host. */
  onPreviewFile?: (request: FileBrowserPreviewRequest) => void;
  /** Optional standalone file browser reveal handler for deliverables. */
  onRevealDirectory?: (request: FileBrowserRevealRequest) => void;
  /** When provided, clicking Cloud Doc links/chips opens that document in Cloud Docs. */
  onCloudDocClick?: (docId: string) => void;
  /** When provided, clicking Remote Desktop citation chips opens that Remote Desktop window. */
  onRemoteDesktopClick?: (targetId: string) => void;
  /** When provided, clicking cross-machine collab card target header jumps to that server/session. */
  onCollabJump?: (target: CollabJumpTarget) => void;
  /** When provided, the right-side file panel is available. */
  ws?: WsClient | null;
  /** Called when user inserts a path via the FileBrowser opened from a chat message */
  onInsertPath?: (path: string) => void;
  /** Session working directory — used to resolve relative paths clicked in chat */
  workdir?: string | null;
  /** Opens the repository view for this session/project. */
  onViewRepo?: () => void;
  /** Called when user quotes selected text. */
  onQuote?: (text: string) => void;
  agentType?: string | null;
  /** Server ID for file transfer download API. */
  serverId?: string;
  /** Explicit external relay origin (null = primary relay) independent of WS connected state. */
  externalRelayOrigin?: string | null;
  /** Optional owning-pane callback invoked when clicking an `@all` quick-collab capsule. */
  onOpenQuickCollabManager?: () => void;
  /** Opens loopback HTTP links in the shared local-web-preview window. */
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  /** Shared viewers may browse/preview/download but cannot mutate files. */
  readOnlyFiles?: boolean;
  /** Constrain file operations to this session's canonical project root. */
  scopeFilesToSession?: boolean;
  /** Allow opening DocShare controls from the embedded file panel (false for shared-in callers). */
  canManageFileShares?: boolean;
  /** Retry a failed optimistic send — called with the original commandId and text. */
  onResendFailed?: (commandId: string, text: string) => void;
  /** Send a one-click starter prompt from the empty main-session welcome screen. */
  onStarterPrompt?: (prompt: string) => void | boolean | Promise<void | boolean>;
  /** Disable starter action cards (e.g. while disconnected). */
  starterDisabled?: boolean;
  /** Load the bounded timeline window around an old PostgreSQL-backed pin. */
  onLoadMessageContext?: (
    eventId: string | null,
    eventTs: number,
    options?: { shouldCommit?: () => boolean; allowTimestampFallback?: boolean },
  ) => Promise<boolean>;
  /** Proven contiguous timestamp ranges when disjoint context windows have been merged. */
  loadedTimelineRanges?: readonly LoadedTimelineRange[];
  /** Compact pinned panels reuse ChatView but intentionally omit message-pin chrome. */
  messagePinsEnabled?: boolean;
  /** Independently enable deliverables chrome & inline capsules (defaults to messagePinsEnabled). */
  deliverablesEnabled?: boolean;
  /** Sub-session windows scope the task-pair panel to their own assignments. */
  scopeTaskPairs?: boolean;
  /** Isolated split-executor visit; independent of the canonical session filter. */
  taskPairPanelVisitKey?: string;
  /** Compact floating panels hide the split file-panel toggle so narrow views stay unobstructed. */
  hideFilePanel?: boolean;
  /** Compact floating mini chats hide the docked task-pair status bar. */
  hideTaskPairPanel?: boolean;
  /** Pass down task navigation overlay collapse intent to target session panel. */
  pendingCollapseOverlay?: PendingTaskPanelCollapseTarget | boolean | null;
  /** Notified when target session panel consumes pending collapse intent. */
  onPendingCollapseConsumed?: (nonce?: number) => void;
  /** Submit an inline timeline answer for a trailing pending ask.question event. */
  onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
}

function parseMessagePinPreviewMode(raw: unknown): MessagePinPreviewMode | null {
  return raw === 'rendered' || raw === 'text' ? raw : null;
}

/**
 * Invokes an upstream inline answer handler, always forwarding a non-empty `eventId`
 * so dual-ID `(toolUseId, eventId)` submissions preserve exact question identity.
 */
function forwardAskAnswer(
  onAskAnswer: (toolUseId: string, answer: string, eventId?: string) => boolean | void,
  toolUseId: string,
  answer: string,
  eventId?: string,
): boolean | void {
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  return trimmedEventId.length > 0
    ? onAskAnswer(toolUseId, answer, trimmedEventId)
    : onAskAnswer(toolUseId, answer);
}

const { projectAssistantEventForDisplay } = createTimelineDisplayProjectionCache(
  projectAssistantTextForDisplay, isGuaranteedVisibleTimelineEvent,
);

/** A merged view item — a single event, assistant text, or a tool presentation. */
interface ViewItem {
  key: string;
  type: 'event' | 'assistant-block' | 'tool-group' | 'tool-activity' | 'supervision-status-run' | 'history-gap';
  event?: TimelineEvent;
  /** Merged text for assistant-block */
  text?: string;
  /** Source event ids represented by an assistant block (for old-pin locate). */
  eventIds?: string[];
  assistantAutomation?: boolean;
  assistantStreaming?: boolean;
  /** Active final execution marker from a completed source event. */
  executionState?: SupervisionExecutionState;
  /** Metadata record of the block's completed assistant message, when it
   *  carries the structured delegation-claim projection. Passed through by
   *  reference so the memoized AssistantBlock keeps a stable prop identity. */
  delegationMetadata?: Record<string, unknown>;
  /** Daemon-authored task creation/lifecycle notice projected as the same card. */
  taskPairNotification?: Record<string, unknown>;
  /** Chronological entries when multiple events for the same taskId merged into one card. */
  taskPairMergedEvents?: TaskPairMergedEventEntry[];
  providerErrorCode?: string;
  providerErrorAgentId?: string;
  /** Set only when every source event in an assistant-block is the same authenticated daemon notice. */
  daemonNoticeCode?: DaemonUserNoticeCode;
  /** All events in a collapsed tool group (first, middle..., last) */
  toolEvents?: TimelineEvent[];
  /** memory.context events linked to this event via relatedToEventId */
  linkedEvents?: TimelineEvent[];
  /** Original presentation items represented by a repeated supervision-status row. */
  statusItems?: ViewItem[];
  heartbeatCount?: number;
  waitingCount?: number;
  ts?: number;
  lastTs?: number;
}

type ChatHtmlFullscreenPreviewState =
  | (HtmlFullscreenPreviewState & { status: 'loading'; requestId: string })
  | Extract<HtmlFullscreenPreviewState, { status: 'ok' | 'error' }>;

interface AssistantBlockProps {
  text: string;
  automation?: boolean;
  streaming?: boolean;
  executionState?: SupervisionExecutionState;
  ts: number;
  /** Completed assistant message metadata carrying the delegation-claim
   *  projection, when the runtime attached one. */
  delegationMetadata?: Record<string, unknown>;
  taskPairNotification?: Record<string, unknown>;
  taskPairMergedEvents?: readonly TaskPairMergedEventEntry[];
  serverId?: string;
  /** Session directory used to fill model names omitted by older task payloads. */
  sessions?: readonly { name: string; activeModel?: string | null; requestedModel?: string | null; effort?: string | null }[];
  /** Daemon-announced per-assignment lifecycle status for the dispatch card. */
  liveAssignmentStatuses?: ReadonlyMap<string, LiveAssignmentStatus>;
  /** Stable identifier for this merged block. Wired through to a
   *  `data-event-id` attribute so the mobile double-tap detector can pair
   *  taps by event id instead of HTMLElement reference — DOM nodes are
   *  recycled by Preact when the merged block grows, which would otherwise
   *  break a `===` comparison between consecutive taps. */
  eventId?: string;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  ttsSpeaking?: boolean;
  onToggleSpeak?: (messageId: string, rawText: string) => void;
  providerErrorCode?: string;
  providerErrorAgentId?: AutoLoginCapableAgentType;
  onSignInProvider?: (agentId: AutoLoginCapableAgentType) => void;
  embeddedDeliverables?: ComponentChildren;
}

const USER_MESSAGE_COLLAPSE_LINE_LIMIT = 10;
const AGENT_MESSAGE_COLLAPSE_LINE_LIMIT = 7;

export {
  __chatLocalImagePreviewCacheInternals,
  __clearChatLocalImagePreviewCacheForTests,
};

/** Extract a chat event's visible text while preserving block/list/code
 *  formatting. Uses `domNodeToPlainText` rather than `textContent` so that
 *  copying a multi-paragraph assistant message keeps its paragraph and list
 *  structure — `textContent` would flatten "foo\n\nbar" into "foobar". The
 *  ignore-list inside `dom-to-text.ts` already drops timestamps, copy
 *  buttons, and other UI chrome so we don't need to scrub them here. */
function extractChatEventText(target: HTMLElement): string {
  return domNodeToPlainText(target);
}

function isAbsolutePreviewPath(path: string): boolean {
  return path.startsWith('/') || path === '~' || path.startsWith('~/') || path.startsWith('~\\') || /^[A-Za-z]:[/\\]/.test(path);
}

export function resolvePreviewPath(path: string, workdir: string | null | undefined): string {
  const cleaned = path.replace(/^`+|`+$/g, '');
  if (isAbsolutePreviewPath(cleaned)) return canonicalizeChatFilePath(cleaned) ?? cleaned;
  const root = (workdir && workdir.trim()) || '~';
  const joined = `${root.replace(/[/\\]+$/, '')}/${cleaned.replace(/^[/\\]+/, '')}`;
  return canonicalizeChatFilePath(joined) ?? joined;
}

function formatMemoryContextScore(score: number | undefined): string | null {
  if (typeof score !== 'number' || Number.isNaN(score)) return null;
  return score >= 1 ? score.toFixed(2) : score.toFixed(3);
}

function formatMemoryContextTimestamp(ts: number | undefined, locale?: string): string | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  return formatChatMonthDayTime(ts, locale);
}

const PINNED_MEMORY_SUMMARY_PREVIEW_MAX = 240;
const MEMORY_PROBLEM_HEADING_RE = /^#{1,6}\s*(?:user\s+problem|problem|issue|问题|問題)\s*[:：]?\s*$/i;
const MEMORY_PROBLEM_INLINE_RE = /^(?:user\s+problem|problem|issue|问题|問題)\s*[:：]\s*(.+)$/i;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+/;

function compactMemorySummaryPreview(text: string): string | null {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .split('\n')
    .map((line) => line.trim().replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, ''))
    .filter(Boolean)
    .join(' · ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > PINNED_MEMORY_SUMMARY_PREVIEW_MAX
    ? `${cleaned.slice(0, PINNED_MEMORY_SUMMARY_PREVIEW_MAX - 1).trimEnd()}…`
    : cleaned;
}

function extractMemoryProblemPreview(summary: string): string | null {
  const normalized = summary.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return null;
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const inline = MEMORY_PROBLEM_INLINE_RE.exec(line);
    if (inline?.[1]?.trim()) return compactMemorySummaryPreview(inline[1]);
    if (!MEMORY_PROBLEM_HEADING_RE.test(line)) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j].trim();
      if (MARKDOWN_HEADING_RE.test(nextLine)) break;
      body.push(lines[j]);
    }
    const preview = compactMemorySummaryPreview(body.join('\n'));
    if (preview) return preview;
  }
  return compactMemorySummaryPreview(
    lines.filter((line) => !MARKDOWN_HEADING_RE.test(line.trim())).join('\n'),
  );
}

function getLatestRecentMemoryProblemPreview(
  events: TimelineEvent[],
  sessionId: string | null | undefined,
  relatedToEventId: string | null | undefined,
  minSearchIndex = 0,
  maxSearchIndex?: number,
): string | null {
  if (!sessionId || !relatedToEventId) return null;
  const floorIndex = Math.max(0, minSearchIndex);
  const startIndex = maxSearchIndex !== undefined
    ? Math.min(events.length - 1, maxSearchIndex)
    : events.length - 1;
  for (let i = startIndex; i >= floorIndex; i--) {
    const event = events[i];
    if (event.type !== 'memory.context') continue;
    const payload = event.payload as unknown as Partial<MemoryContextTimelinePayload>;
    if (payload.relatedToEventId !== relatedToEventId) continue;
    if (!Array.isArray(payload.items)) continue;
    for (const item of payload.items) {
      if (item?.projectionClass !== 'recent_summary') continue;
      if (item.sourceSessionName !== sessionId) continue;
      const preview = extractMemoryProblemPreview(String(item.summary ?? ''));
      if (preview) return preview;
    }
  }
  return null;
}

type MemoryContextSection =
  | {
    key: string;
    titleKey: string;
    preferenceItems: MemoryContextTimelinePreferenceItem[];
    items?: never;
  }
  | {
    key: string;
    titleKey: string;
    items: MemoryContextTimelineItem[];
    preferenceItems?: never;
  };

function normalizeMemoryContextPreferenceItems(
  payload: MemoryContextTimelinePayload,
): MemoryContextTimelinePreferenceItem[] {
  if (!Array.isArray(payload.preferenceItems)) return [];
  return payload.preferenceItems
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id.trim() ? item.id : `preference-${index + 1}`,
      text: typeof item.text === 'string' ? item.text.trim() : '',
    }))
    .filter((item) => item.text);
}

function getMemoryContextSections(
  items: MemoryContextTimelineItem[],
  preferenceItems: MemoryContextTimelinePreferenceItem[],
): MemoryContextSection[] {
  const sections: MemoryContextSection[] = [];
  if (preferenceItems.length > 0) {
    sections.push({
      key: 'preferences',
      titleKey: 'chat.memory_context_section_preferences',
      preferenceItems,
    });
  }

  const durable = items.filter((item) => item.projectionClass === 'durable_memory_candidate');
  const recent = items.filter((item) => item.projectionClass === 'recent_summary');
  const master = items.filter((item) => item.projectionClass === 'master_summary');
  const other = items.filter((item) => {
    const projectionClass = item.projectionClass;
    return !projectionClass
      || (
        projectionClass !== 'durable_memory_candidate'
        && projectionClass !== 'recent_summary'
        && projectionClass !== 'master_summary'
      );
  });
  const buckets: Array<[string, string, MemoryContextTimelineItem[]]> = [
    ['durable', 'chat.memory_context_section_durable', durable],
    ['recent', 'chat.memory_context_section_recent', recent],
    ['master', 'chat.memory_context_section_master', master],
    ['other', 'chat.memory_context_section_other', other],
  ];
  for (const [key, titleKey, bucketItems] of buckets) {
    if (bucketItems.length > 0) sections.push({ key, titleKey, items: bucketItems });
  }
  return sections;
}

function getMemoryContextStatusSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  payload: MemoryContextTimelinePayload,
  itemCount: number,
): string {
  switch (payload.status) {
    case 'no_matches':
      return t('chat.memory_context_status_no_matches');
    case 'deduped_recently':
      return t('chat.memory_context_status_deduped_recently', { count: payload.matchedCount ?? 0 });
    case 'skipped_template_prompt':
      return t('chat.memory_context_status_skipped_template_prompt');
    case 'skipped_short_prompt':
      return t('chat.memory_context_status_skipped_short_prompt');
    case 'skipped_control_message':
      return t('chat.memory_context_status_skipped_control_message');
    case 'failed':
      return t('chat.memory_context_status_failed');
    default:
      return t('chat.memory_context_summary', { count: itemCount });
  }
}

function getMemoryContextStatusDetail(
  t: (key: string, options?: Record<string, unknown>) => string,
  payload: MemoryContextTimelinePayload,
): string | null {
  switch (payload.status) {
    case 'deduped_recently':
      return t('chat.memory_context_status_deduped_recently_detail', {
        count: payload.matchedCount ?? 0,
        deduped: payload.dedupedCount ?? payload.matchedCount ?? 0,
      });
    case 'skipped_template_prompt':
      return t('chat.memory_context_status_skipped_template_prompt_detail');
    case 'skipped_short_prompt':
      return t('chat.memory_context_status_skipped_short_prompt_detail');
    case 'skipped_control_message':
      return t('chat.memory_context_status_skipped_control_message_detail');
    case 'failed':
      return t('chat.memory_context_status_failed_detail');
    default:
      return null;
  }
}

const TOOL_INPUT_SUMMARY_KEYS = [
  'query',
  'command',
  'cmd',
  'path',
  'file_path',
  'filePath',
  'url',
  'input',
  'text',
  'prompt',
  'objective',
  'description',
  'name',
] as const;

const TOOL_SEARCH_INPUT_KEYS = [
  'query',
  'queries',
  'search_query',
  'searchQuery',
  'search_term',
  'searchTerm',
  'keyword',
  'keywords',
  'pattern',
  'q',
  'search',
] as const;

const TOOL_SECONDARY_INPUT_KEYS = [
  'command',
  'cmd',
  'path',
  'file_path',
  'filePath',
  'url',
  'input',
  'text',
  'prompt',
  'objective',
  'description',
  'name',
] as const;

const TOOL_ALL_SUMMARY_INPUT_KEY_SET = new Set<string>([
  ...TOOL_SEARCH_INPUT_KEYS,
  ...TOOL_SECONDARY_INPUT_KEYS,
]);

type GroupedFileChange = {
  filePath: string;
  patches: FileChangePatch[];
};

function isFileChangeEvent(event: TimelineEvent): event is TimelineEvent & { payload: { batch?: FileChangeBatch } } {
  return event.type === 'file.change' && !!event.payload && typeof event.payload === 'object';
}

function getFileChangeBatch(event: TimelineEvent): FileChangeBatch | null {
  if (!isFileChangeEvent(event)) return null;
  const batch = event.payload.batch;
  if (!batch || typeof batch !== 'object') return null;
  const payload = batch as FileChangeBatch;
  if (!Array.isArray(payload.patches)) return null;
  return payload;
}

/** Full-fidelity value for the tool card's single-line horizontal scroller (outputs keep baseline keys/nulls). */
function formatToolPayloadValue(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((item) => formatToolPayloadValue(item)).filter(Boolean);
    if (parts.length === 0) return '';
    return parts.join(', ');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === 0) return '';
    for (const key of TOOL_INPUT_SUMMARY_KEYS) {
      const candidate = record[key];
      if (candidate === undefined) continue;
      const formatted = formatToolPayloadValue(candidate);
      if (formatted) return formatted;
    }
    const entries = Object.entries(record);
    if (entries.length === 1) {
      return formatToolPayloadValue(entries[0][1]);
    }
    try {
      return JSON.stringify(record);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

type ToolInputSummaryResult = {
  text: string;
  isSearch: boolean;
  skippedGeneric: boolean;
};

const EMPTY_TOOL_INPUT_SUMMARY: ToolInputSummaryResult = {
  text: '',
  isSearch: false,
  skippedGeneric: false,
};

/** Single-pass O(N) extractor for tool inputs: prioritizes search terms over secondary params and excludes boolean search/blank/placeholders. */
function extractToolInputSummary(
  value: unknown,
  skipGenericWebSearch: boolean,
  inSearchKey = false,
): ToolInputSummaryResult {
  if (value == null) return EMPTY_TOOL_INPUT_SUMMARY;
  if (typeof value === 'string') {
    if (!value.trim()) return EMPTY_TOOL_INPUT_SUMMARY;
    if (skipGenericWebSearch && isGenericWebSearchLabel(value)) {
      return { text: '', isSearch: false, skippedGeneric: true };
    }
    return { text: value, isSearch: inSearchKey, skippedGeneric: false };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { text: String(value), isSearch: inSearchKey, skippedGeneric: false };
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    let anySearch = false;
    let sawSkippedGeneric = false;
    for (const item of value) {
      const res = extractToolInputSummary(item, skipGenericWebSearch, inSearchKey);
      if (res.text) {
        parts.push(res.text);
        if (res.isSearch) anySearch = true;
      } else if (res.skippedGeneric) {
        sawSkippedGeneric = true;
      }
    }
    if (parts.length === 0) {
      return { text: '', isSearch: false, skippedGeneric: sawSkippedGeneric };
    }
    return { text: parts.join(', '), isSearch: anySearch, skippedGeneric: false };
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === 0) return EMPTY_TOOL_INPUT_SUMMARY;
    let sawSkippedGeneric = false;
    for (const key of TOOL_SEARCH_INPUT_KEYS) {
      const candidate = record[key];
      if (candidate == null) continue;
      if (key === 'search' && typeof candidate === 'boolean') continue;
      const res = extractToolInputSummary(candidate, skipGenericWebSearch, true);
      if (res.text) return { text: res.text, isSearch: true, skippedGeneric: false };
      if (res.skippedGeneric) sawSkippedGeneric = true;
    }
    for (const key of TOOL_SECONDARY_INPUT_KEYS) {
      const candidate = record[key];
      if (candidate == null) continue;
      const res = extractToolInputSummary(candidate, skipGenericWebSearch, false);
      if (res.text) return { text: res.text, isSearch: false, skippedGeneric: false };
      if (res.skippedGeneric) sawSkippedGeneric = true;
    }
    if (sawSkippedGeneric) {
      return { text: '', isSearch: false, skippedGeneric: true };
    }
    const usable: Array<[string, unknown, ToolInputSummaryResult]> = [];
    for (const [key, candidate] of Object.entries(record)) {
      if (candidate == null) continue;
      if (key === 'search' && typeof candidate === 'boolean') continue;
      if (TOOL_ALL_SUMMARY_INPUT_KEY_SET.has(key)) continue;
      const res = extractToolInputSummary(candidate, skipGenericWebSearch, false);
      if (res.text) {
        usable.push([key, candidate, res]);
      } else if (res.skippedGeneric) {
        sawSkippedGeneric = true;
      }
    }
    if (usable.length === 0) {
      return { text: '', isSearch: false, skippedGeneric: sawSkippedGeneric };
    }
    if (usable.length === 1) {
      // Reuse pre-computed result directly without a second recursive pass.
      return usable[0][2];
    }
    try {
      return {
        text: JSON.stringify(Object.fromEntries(usable.map(([k, v]) => [k, v]))),
        isSearch: false,
        skippedGeneric: false,
      };
    } catch {
      return { text: String(value), isSearch: false, skippedGeneric: false };
    }
  }
  return { text: String(value), isSearch: inSearchKey, skippedGeneric: false };
}

function summarizeToolInputEntry(
  input: unknown,
  detail: unknown,
  toolName?: string,
): ToolInputSummaryResult {
  const skipGenericWebSearch = toolName === 'WebSearch';
  let bestFallback: ToolInputSummaryResult | null = null;
  const record = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : null;
  const rawRecord = record?.raw && typeof record.raw === 'object'
    ? (record.raw as Record<string, unknown>)
    : null;
  const candidates: unknown[] = [input];
  if (record && record.input !== undefined && record.input !== input) {
    candidates.push(record.input);
  }
  if (rawRecord) {
    if (rawRecord.args !== undefined) candidates.push(rawRecord.args);
    if (rawRecord.input !== undefined && rawRecord.input !== rawRecord.args) {
      candidates.push(rawRecord.input);
    }
  }
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const res = extractToolInputSummary(candidate, skipGenericWebSearch);
    if (!res.text) continue;
    if (res.isSearch) return res;
    if (!bestFallback) bestFallback = res;
  }
  return bestFallback ?? EMPTY_TOOL_INPUT_SUMMARY;
}

function summarizeToolCommand(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): string {
  if (!value || depth > 5 || typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const command = summarizeToolCommand(item, depth + 1, seen);
      if (command) return command;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  for (const key of ['command', 'cmd'] as const) {
    const command = formatToolCommandValue(record[key]);
    if (command) return command;
  }
  for (const key of ['input', 'args', 'raw', 'detail', '_callDetail', '_resultDetail'] as const) {
    const command = summarizeToolCommand(record[key], depth + 1, seen);
    if (command) return command;
  }
  return '';
}

function formatToolCommandArgument(value: string | number): string {
  const argument = String(value);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)) return argument;
  return `'${argument.replace(/'/g, "'\"'\"'")}'`;
}

function formatToolCommandValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (!Array.isArray(value) || value.length === 0) return '';
  const argumentsList: Array<string | number> = [];
  for (const argument of value) {
    if (typeof argument === 'string') {
      argumentsList.push(argument);
      continue;
    }
    if (typeof argument === 'number' && Number.isFinite(argument)) {
      argumentsList.push(argument);
      continue;
    }
    return '';
  }
  return argumentsList.map(formatToolCommandArgument).join(' ');
}

function isGenericWebSearchLabel(value: string | undefined): boolean {
  if (!value) return false;
  return /^\((?:other|open_page|find_in_page|search|web_search)\)$/i.test(value.trim());
}

function shouldPreferResultInput(
  toolName: string,
  callRes: ToolInputSummaryResult,
  resultRes: ToolInputSummaryResult,
): boolean {
  if (!resultRes.text) return false;
  if (!callRes.text) return true;
  if (toolName === 'WebSearch' && isGenericWebSearchLabel(callRes.text)) return true;
  // A real search term in the result supersedes a secondary-only call fallback (e.g. `{ query: "(other)", path: "/src" }`).
  return resultRes.isSearch && !callRes.isSearch;
}

function pickMergedToolInput(
  toolName: string,
  callRes: ToolInputSummaryResult,
  resultRes: ToolInputSummaryResult,
): string {
  if (toolName === 'WebSearch') {
    const callGeneric = !callRes.text || isGenericWebSearchLabel(callRes.text);
    const resultGeneric = !resultRes.text || isGenericWebSearchLabel(resultRes.text);
    // Reasoning-model web search sometimes reports `action: { type: 'other' }`
    // with an empty query — codex/OpenAI withholds the actual query, so there
    // is nothing to show. Drop the cryptic "(other)" token and render a bare
    // "WebSearch" row instead of leaking the raw enum to the user.
    if (callGeneric && resultGeneric) return '';
    if (shouldPreferResultInput(toolName, callRes, resultRes)) return resultRes.text;
    return callRes.text;
  }
  if (shouldPreferResultInput(toolName, callRes, resultRes)) return resultRes.text;
  return callRes.text || resultRes.text;
}

function pickMergedToolDetailInput(
  toolName: string,
  callDetail: unknown,
  resultDetail: unknown,
): unknown {
  const callRes = summarizeToolInputEntry(undefined, callDetail, toolName);
  const resultRes = summarizeToolInputEntry((resultDetail as any)?.input, resultDetail, toolName);
  if (shouldPreferResultInput(toolName, callRes, resultRes)) return (resultDetail as any)?.input;
  return (callDetail as any)?.input ?? (resultDetail as any)?.input;
}

function pickMergedToolDetailMeta(
  toolName: string,
  callDetail: unknown,
  resultDetail: unknown,
): unknown {
  const callRes = summarizeToolInputEntry(undefined, callDetail, toolName);
  const resultRes = summarizeToolInputEntry((resultDetail as any)?.input, resultDetail, toolName);
  if (shouldPreferResultInput(toolName, callRes, resultRes)) return (resultDetail as any)?.meta ?? (callDetail as any)?.meta;
  return (callDetail as any)?.meta ?? (resultDetail as any)?.meta;
}

function formatToolDetailJson(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * Full-fidelity single-line output preview.
 *
 * Keep a one-field object readable (and preserve path-link detection), while
 * serializing every field for compound values. Expanded details use the
 * pretty-printed formatter above.
 */
function formatToolOutputPreview(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      return formatToolPayloadValue(entries[0][1]) || formatToolDetailJson(value);
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function splitToolFoldPreview(text: string | null | undefined): {
  firstLine: string;
  remainingLines: string | null;
} {
  if (!text) return { firstLine: text ?? '', remainingLines: null };
  const newlineIndex = text.indexOf('\n');
  if (newlineIndex < 0) return { firstLine: text, remainingLines: null };
  return {
    firstLine: text.slice(0, newlineIndex),
    remainingLines: text.slice(newlineIndex + 1),
  };
}

function ToolDetailSection({
  label,
  value,
}: {
  label: string;
  value: unknown;
}) {
  const text = formatToolDetailJson(value);
  if (!text) return null;
  return (
    <div class="chat-tool-detail-section">
      <div class="chat-tool-detail-label">{label}</div>
      <pre class="chat-tool-detail-pre">{text}</pre>
    </div>
  );
}

function MergedToolDetailPanel({
  toolName,
  callDetail,
  resultDetail,
  callPayloadInput,
  resultPayloadOutput,
}: {
  toolName: string;
  callDetail: unknown;
  resultDetail: unknown;
  callPayloadInput: unknown;
  resultPayloadOutput: unknown;
}) {
  const { t } = useTranslation();
  const detailInput = pickMergedToolDetailInput(toolName, callDetail, resultDetail) ?? callPayloadInput;
  const detailOutput = (resultDetail as any)?.output ?? resultPayloadOutput;
  const detailMeta = pickMergedToolDetailMeta(toolName, callDetail, resultDetail);
  const rawDetail = (callDetail as any)?.raw ?? (resultDetail as any)?.raw;
  return (
    <div class="chat-tool-detail">
      <ToolDetailSection label={t('chat.tool_detail_input')} value={detailInput} />
      <ToolDetailSection label={t('chat.tool_detail_output')} value={detailOutput} />
      <ToolDetailSection label={t('chat.tool_detail_meta')} value={detailMeta} />
      <ToolDetailSection label={t('chat.tool_detail_raw')} value={rawDetail} />
    </div>
  );
}

function ToolResultDetailPanel({ detail, payloadOutput }: { detail: unknown; payloadOutput: unknown }) {
  const { t } = useTranslation();
  return (
    <div class="chat-tool-detail">
      <ToolDetailSection label={t('chat.tool_detail_output')} value={(detail as any)?.output ?? payloadOutput} />
      <ToolDetailSection label={t('chat.tool_detail_meta')} value={(detail as any)?.meta} />
      <ToolDetailSection label={t('chat.tool_detail_raw')} value={(detail as any)?.raw} />
    </div>
  );
}

/** Merge consecutive assistant.text events into blocks for display.
 *  Also:
 *  - Merge consecutive tool.call + tool.result pairs into compact single lines
 *  - Deduplicate consecutive session.state events with same state (keep last)
 */
/**
 * Event types that the show_tool_calls preference governs.
 *
 * When the preference is off (Simple view), the chat keeps natural-language
 * turn content plus a one-line aggregate for tool activity. Detailed entries
 * in this set are debug/work-in-progress content that a non-dev user does not
 * want to see by default:
 *
 *   - `tool.call` / `tool.result` — detailed Bash/Read/etc. rows become one
 *                                  compact activity rail per user turn.
 *   - `file.change`              — the file-diff cards rendered for
 *                                  apply_patch / file_change events.
 *   - `memory.context`           — "Related history" recall results that
 *                                  appear above user messages; useful for
 *                                  agent introspection, noisy in casual
 *                                  chat.
 *   - `assistant.thinking`       — reasoning/progress details. The wrench
 *                                  defaults OFF when unset, and a click turns
 *                                  these details on.
 */
const TOOL_LIKE_EVENT_TYPES = TIMELINE_TOOL_LIKE_EVENT_TYPES;

/**
 * Types that reach `ChatEvent` and always come back as `null`:
 * `assistant.thinking` returns null outright, and the `transport.queue.*`
 * family has no case at all and falls through to `default`.
 *
 * They must not become ViewItems. A ViewItem that draws nothing still counts
 * towards `viewItems.length`, which gates BOTH the "load earlier messages"
 * button and the suppression of the empty-state placeholder — so a window made
 * only of these rendered as a button floating above an empty scroller, with no
 * spinner and no "no messages" text.
 *
 * They are deliberately NOT removed by `isVisibleChatTimelineEvent`: they still
 * have to flow through `buildViewItems`, where `assistant.thinking` is a
 * grouping boundary that flushes pending text and tool runs. Filtering them out
 * earlier would silently merge assistant blocks that are currently separate.
 * Only the item PUSH is suppressed; every grouping side effect still happens.
 */


function isVisibleChatTimelineEvent(event: TimelineEvent, showToolCalls: boolean): boolean {
  // Filter out transient/noisy event types that don't belong in the chat log:
  // - agent.status, usage.update: stats, not chat content
  // - mode.state: shown elsewhere (tabs/header)
  // - command.ack, terminal.snapshot: internal plumbing
  // - session.state running/idle/queued: live status belongs in footer/header/queue UI, not chat history
  // - TOOL_LIKE_EVENT_TYPES: optional developer details — hidden unless the user
  //   turns the wrench preference on (`true`). buildViewItems retains only
  //   tool.call/result long enough to replace their detail rows with a compact
  //   activity rail. Unset (`null`) defaults to OFF without showing a chooser.
  return (
    !event.hidden &&
    event.type !== 'agent.status' &&
    event.type !== 'usage.update' &&
    event.type !== 'mode.state' &&
    event.type !== 'command.ack' &&
    event.type !== 'terminal.snapshot' &&
    (event.type !== 'session.state' || isVisibleSessionStatePayload(event.payload)) &&
    (event.type !== QUICK_COLLAB_VOTE_TIMELINE_EVENT || hasRenderableQuickCollabVotePayload(event.payload)) &&
    (event.type !== QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT || hasRenderableQuickCollabAddApprovalPayload(event.payload)) &&
    (event.type !== ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT || hasRenderableDriftAlertPayload(event.payload)) &&
    (event.type !== LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT || hasRenderableVoiceSummaryPayload(event.payload)) &&
    (event.type !== IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT || hasRenderableImportantMemoryReceiptPayload(event.payload)) &&
    (showToolCalls || !TOOL_LIKE_EVENT_TYPES.has(event.type) || isAskQuestionToolCallEvent(event))
  );
}

function getSessionStateDetail(event: TimelineEvent): string {
  if (event.type !== 'session.state') return '';
  return getSessionStatePayloadDetail(event.payload);
}

/**
 * Reference cache for merged call+result events.
 *
 * `buildViewItems` re-runs on every incoming event, and the merge below built a
 * fresh object each time (`{ ...ev, payload: { ... } }`). Every already-merged
 * tool call in the history therefore got a NEW identity on every streamed token,
 * which defeated the `ChatEvent` memo for the entire visible list. Measured in a
 * throttled browser: one incoming event re-executed ~120 ChatEvent bodies while
 * producing only 3 DOM mutations — the output was identical, so the DOM was
 * spared, but the JS cost was paid in full and saturated a slow CPU.
 *
 * Keyed on the two source OBJECTS, not on their eventIds.
 *
 * An eventId-keyed cache is wrong here, and wrong in the direction that silently
 * stops output from updating: a tool result keeps its eventId while its payload
 * changes — streaming output grows under the same id, and the detail-hydration
 * path replaces a truncated payload with the full one under the same id. Keyed
 * by id, the first (shortest) merge wins forever and the real output never
 * reaches the screen.
 *
 * `useTimeline` updates events immutably (`{ ...existing, payload }`), so a new
 * object IS the signal that content changed. Keying on identity therefore gives
 * both properties at once: unchanged inputs return the same merged object (the
 * memo holds), and any payload change misses the cache (no staleness). A WeakMap
 * pair also needs no size cap or eviction — entries die with their events.
 */
const mergedToolEventCache = new WeakMap<TimelineEvent, WeakMap<TimelineEvent, TimelineEvent>>();

// Stable source identities let the incremental view-model preserve unaffected
// items across an append/update. The expensive group is rebuilt only when one
// of its source event objects changes; Preact then skips those unchanged rows.
const incrementalViewItemCache = new Map<string, ViewItem>();
function sameViewItem(left: ViewItem, right: ViewItem): boolean {
  const keys = Object.keys(left) as Array<keyof ViewItem>;
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => {
    const a = left[key];
    const b = right[key];
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    if (key === 'taskPairMergedEvents') {
      return (a as TaskPairMergedEventEntry[]).every((entry, index) => {
        const other = (b as TaskPairMergedEventEntry[])[index];
        return entry.eventId === other.eventId && entry.payload === other.payload && entry.ts === other.ts;
      });
    }
    // Compare source references/small id lists without copying a potentially
    // megabyte-sized text into a new signature on every unrelated update.
    return a.every((value, index) => value === b[index]);
  });
}
const INCREMENTAL_VIEW_ITEM_CACHE_LIMIT = 4096;
const INCREMENTAL_VIEW_ITEM_MOBILE_CACHE_LIMIT = 512;
const HIDDEN_UNMEASURED_TAIL_WINDOW = 12;

export function trimIncrementalViewItemCache(maxEntries: number): void {
  const limit = Math.max(0, Math.floor(maxEntries));
  while (incrementalViewItemCache.size > limit) {
    const first = incrementalViewItemCache.keys().next().value;
    if (first === undefined) break;
    incrementalViewItemCache.delete(first);
  }
}

export function __getIncrementalViewModelCacheSizeForTests(): number {
  return incrementalViewItemCache.size;
}

if (typeof window !== 'undefined') {
  window.addEventListener('imcodes:background-trim', () => {
    if (isConstrainedMobileRuntime()) trimIncrementalViewItemCache(256);
  });
  window.addEventListener('imcodes:memory-warning', () => {
    if (isConstrainedMobileRuntime()) trimIncrementalViewItemCache(0);
  });
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && isConstrainedMobileRuntime()) {
      trimIncrementalViewItemCache(256);
    }
  });
}

function stabilizeViewItems(items: ViewItem[]): ViewItem[] {
  const next = items.map((item) => {
    const cached = incrementalViewItemCache.get(item.key);
    if (cached && sameViewItem(cached, item)) return cached;
    incrementalViewItemCache.set(item.key, item);
    return item;
  });
  trimIncrementalViewItemCache(
    isConstrainedMobileRuntime()
      ? INCREMENTAL_VIEW_ITEM_MOBILE_CACHE_LIMIT
      : INCREMENTAL_VIEW_ITEM_CACHE_LIMIT,
  );
  return next;
}

export function __resetIncrementalViewModelCacheForTests(): void {
  incrementalViewItemCache.clear();
}

function cacheMergedToolEvent(
  call: TimelineEvent,
  result: TimelineEvent,
  build: () => TimelineEvent,
): TimelineEvent {
  let byResult = mergedToolEventCache.get(call);
  if (!byResult) {
    byResult = new WeakMap<TimelineEvent, TimelineEvent>();
    mergedToolEventCache.set(call, byResult);
  }
  const hit = byResult.get(result);
  if (hit) return hit;
  const built = build();
  byResult.set(result, built);
  return built;
}

export function __resetMergedToolEventCacheForTests(): void {
  // Identity-keyed entries cannot outlive their events, so there is nothing to
  // clear; kept as a no-op so tests read the same either way.
}

/**
 * Test seam for the identity invariant. Render-count proxies turned out to be
 * unreliable here (the count moves for unrelated reasons and stays flat when the
 * memo does miss), so the property is asserted directly on the objects.
 */
/**
 * Presentation items for the tail of a conversation, derived from a bounded
 * window of events.
 *
 * `buildViewItems` is O(events) and runs on every update — a streamed chunk, a
 * new message. In an 8,000-row session that was measured at 3.0ms per update
 * and rising linearly, which is most of what made a long session feel worse
 * than a short one. Almost all of it is waste: the renderer only ever shows the
 * last `wantItems` of what it derives.
 *
 * The window is grown until it yields enough items or reaches the beginning, so
 * the caller always gets at least what it asked for when the history can supply
 * it. `windowStartIndex` tells the caller whether anything was left out, which
 * is what "there is more to show locally" is decided from.
 *
 * Boundary effects are real and deliberately tolerated: a tool result whose
 * call fell outside the window cannot merge with it, and an assistant block cut
 * by the window edge starts short. Both land in the OLDEST items of the window,
 * and the caller renders the newest `wantItems` — so the margin below is what
 * keeps them off screen.
 */
interface DerivedViewTail {
  items: ViewItem[];
  /** Where the window started in `events`; 0 means the whole history. */
  windowStartIndex: number;
  /** Sliced (and optionally localized) events for `windowStartIndex..events.length`. */
  windowEvents: TimelineEvent[];
}

/** Extra items derived beyond what the caller shows, absorbing window-edge artefacts. */
const VIEW_TAIL_MARGIN_ITEMS = 24;
/** First guess at events-per-item. Tool groups collapse many events into one. */
const VIEW_TAIL_EVENTS_PER_ITEM = 4;

/**
 * Passes before giving up and deriving everything.
 *
 * Each pass quadruples the window, so four billion events are covered in
 * sixteen. Reaching this cap means the arithmetic below is wrong, and the
 * correct response is a slow full derivation rather than another pass.
 */
const VIEW_TAIL_MAX_WIDENING_PASSES = 16;

function buildViewItemsTail(
  events: TimelineEvent[],
  showToolCalls: boolean,
  wantItems: number,
  localizeEvent?: (event: TimelineEvent) => TimelineEvent,
  nonDeveloperMode = false,
): DerivedViewTail {
  // Every exit below is a numeric comparison, and every comparison against NaN
  // is false — a non-finite want would therefore loop forever, on the main
  // thread, wedging the tab past the point where even a reload can run. The
  // callers pass finite numbers today; this does not depend on them continuing
  // to.
  const want = Number.isFinite(wantItems) && wantItems > 0
    ? Math.floor(wantItems)
    : CHAT_INITIAL_RENDER_ITEM_LIMIT;
  const target = want + VIEW_TAIL_MARGIN_ITEMS;
  let windowSize = Math.min(events.length, Math.max(target * VIEW_TAIL_EVENTS_PER_ITEM, 200));
  for (let pass = 0; pass < VIEW_TAIL_MAX_WIDENING_PASSES; pass += 1) {
    const startIndex = Math.max(0, events.length - windowSize);
    const rawSlice = startIndex === 0 ? events : events.slice(startIndex);
    const windowEvents = localizeEvent ? rawSlice.map(localizeEvent) : rawSlice;
    const items = buildViewItems(windowEvents, showToolCalls, nonDeveloperMode);
    // A folded run touching the left edge may have started before this window.
    // Widen until the first visible item is not foldable (or history begins),
    // otherwise a 700-row restored run would display only the last 200 count.
    const foldRunTouchesWindowStart = startIndex > 0
      && items.length > 0
      && (items[0].type === 'supervision-status-run' || supervisionStatusCandidate(items[0]) !== null);
    // Enough, or there is nothing older to widen into.
    if ((items.length >= target && !foldRunTouchesWindowStart) || startIndex === 0) {
      return { items, windowStartIndex: startIndex, windowEvents };
    }
    // A tool-heavy stretch can collapse hundreds of events into a handful of
    // items, so widening by a constant factor rather than a constant count.
    windowSize = Math.min(events.length, windowSize * 4);
  }
  const windowEvents = localizeEvent ? events.map(localizeEvent) : events;
  return { items: buildViewItems(windowEvents, showToolCalls, nonDeveloperMode), windowStartIndex: 0, windowEvents };
}

/** Test seam for the windowed derivation; production goes through the memo. */
export function __buildViewItemsTailForTests(
  events: TimelineEvent[],
  showToolCalls: boolean,
  wantItems: number,
  localizeEvent?: (event: TimelineEvent) => TimelineEvent,
  nonDeveloperMode = false,
): { items: ViewItem[]; windowStartIndex: number; windowEvents: TimelineEvent[] } {
  return buildViewItemsTail(events, showToolCalls, wantItems, localizeEvent, nonDeveloperMode);
}



export function __buildViewItemsForTests(
  events: TimelineEvent[],
  showToolCalls: boolean,
  nonDeveloperMode = false,
): ViewItem[] {
  return buildViewItems(events, showToolCalls, nonDeveloperMode);
}

const TASK_PAIR_LIFECYCLE_REPLAY_VERBS = new Set([
  'DISPATCH',
  'QUEUE',
  'STARTED',
  'WORKING',
  'READY_FOR_AUDIT',
  'PASS',
  'REWORK',
  'DONE',
  'BLOCKED',
  'NEEDS_INPUT',
  'CANCEL',
  '',
]);

function normalizeTaskPairRound(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeTaskPairComparableNote(payload: Record<string, unknown>): string {
  const notice = typeof payload.noticeText === 'string' ? payload.noticeText.trim() : '';
  if (notice) return notice;
  const blocked = typeof payload.blockedNote === 'string' ? payload.blockedNote.trim() : '';
  if (blocked) return blocked;
  const audit = payload.auditDetails && typeof payload.auditDetails === 'object'
    ? payload.auditDetails as Record<string, unknown>
    : undefined;
  const summary = typeof audit?.summary === 'string' ? audit.summary.trim() : '';
  if (summary) return summary;
  const reason = typeof audit?.reason === 'string' ? audit.reason.trim() : '';
  return reason;
}

function isSameTaskPairOccurrence(
  existing: { sourceKind: 'structured' | 'text'; eventId: string; payload: Record<string, unknown> },
  candidate: { sourceKind: 'structured' | 'text'; eventId: string; payload: Record<string, unknown> },
  lifecycleKey: string | undefined,
): boolean {
  if (existing.eventId === candidate.eventId) return true;
  if (!lifecycleKey) return false;
  const verbA = normalizeTaskPairEventVerb(existing.payload.verb) ?? '';
  const verbB = normalizeTaskPairEventVerb(candidate.payload.verb) ?? '';
  const roundA = normalizeTaskPairRound(existing.payload.round);
  const roundB = normalizeTaskPairRound(candidate.payload.round);
  if (roundA !== undefined && roundB !== undefined && roundA !== roundB) return false;
  const delivA = normalizeTaskPairRound(existing.payload.deliveryRound);
  const delivB = normalizeTaskPairRound(candidate.payload.deliveryRound);
  if (delivA !== undefined && delivB !== undefined && delivA !== delivB) return false;
  const fromA = typeof existing.payload.fromStatus === 'string' ? existing.payload.fromStatus.trim().toLowerCase() : '';
  const fromB = typeof candidate.payload.fromStatus === 'string' ? candidate.payload.fromStatus.trim().toLowerCase() : '';
  if (fromA && fromB && fromA !== fromB) return false;

  if (existing.sourceKind !== candidate.sourceKind) {
    // Cross-source echo suppression within the current contiguous status occurrence:
    // structured event supersedes a matching text notice for the same verb/notice.
    return !verbA || !verbB || verbA === verbB || verbA === 'NOTICE' || verbB === 'NOTICE';
  }

  // Same-source replay collapse applies only to idempotent lifecycle transitions with matching identity metadata.
  if (!TASK_PAIR_LIFECYCLE_REPLAY_VERBS.has(verbA) || !TASK_PAIR_LIFECYCLE_REPLAY_VERBS.has(verbB)) return false;
  if (verbA !== verbB) return false;
  const writerA = typeof existing.payload.writer === 'string' ? existing.payload.writer.trim() : '';
  const writerB = typeof candidate.payload.writer === 'string' ? candidate.payload.writer.trim() : '';
  if (writerA && writerB && writerA !== writerB) return false;
  const effectA = typeof existing.payload.effect === 'string' ? existing.payload.effect.trim().toLowerCase() : '';
  const effectB = typeof existing.payload.effect === 'string' ? existing.payload.effect.trim().toLowerCase() : '';
  if (effectA && effectB && effectA !== effectB) return false;
  const noteA = normalizeTaskPairComparableNote(existing.payload);
  const noteB = normalizeTaskPairComparableNote(candidate.payload);
  if (noteA && noteB && noteA !== noteB && !noteB.startsWith(noteA) && !noteA.startsWith(noteB)) {
    return false;
  }
  return true;
}

function mergeableTaskPairId(payload: Record<string, unknown>): string | undefined {
  const taskId = typeof payload.taskId === 'string' ? payload.taskId.trim() : '';
  if (!taskId || payload.aggregate === true || isTaskPairAggregateId(taskId)) return undefined;
  if (taskPairNotificationKey(payload)) return taskId;
  const rawVerb = typeof payload.verb === 'string' ? payload.verb.trim().toUpperCase() : '';
  if (rawVerb === 'PAUSE' || rawVerb === 'RESUME') return taskId;
  return undefined;
}

function extractTaskPairEntryFromViewItem(item: ViewItem): {
  taskId: string;
  sourceKind: 'structured' | 'text';
  eventId: string;
  payload: Record<string, unknown>;
  ts: number | undefined;
  eventIds: string[];
} | undefined {
  if (item.type === 'assistant-block' && item.taskPairNotification) {
    const taskId = mergeableTaskPairId(item.taskPairNotification);
    if (!taskId) return undefined;
    const eventIds = item.eventIds?.length ? item.eventIds : [item.key];
    return {
      taskId,
      sourceKind: 'text',
      eventId: eventIds[eventIds.length - 1],
      payload: item.taskPairNotification,
      ts: item.lastTs ?? item.ts,
      eventIds,
    };
  }
  if (item.type === 'event' && item.event?.type === TASK_PAIR_TIMELINE_EVENT && (item.linkedEvents?.length ?? 0) === 0) {
    const taskId = mergeableTaskPairId(item.event.payload);
    if (!taskId) return undefined;
    return {
      taskId,
      sourceKind: 'structured',
      eventId: item.event.eventId,
      payload: item.event.payload,
      ts: item.event.ts,
      eventIds: [item.event.eventId],
    };
  }
  return undefined;
}

function deduplicateTaskPairViewItems(items: ViewItem[]): ViewItem[] {
  type GroupMember = {
    originalIndex: number;
    sourceKind: 'structured' | 'text';
    item: ViewItem;
    eventId: string;
    payload: Record<string, unknown>;
    ts: number | undefined;
    eventIds: string[];
  };
  const groups = new Map<string, GroupMember[]>();
  const itemTaskId = new Map<number, string>();
  for (let i = 0; i < items.length; i += 1) {
    const extracted = extractTaskPairEntryFromViewItem(items[i]);
    if (!extracted) continue;
    itemTaskId.set(i, extracted.taskId);
    const list = groups.get(extracted.taskId) ?? [];
    list.push({
      originalIndex: i,
      sourceKind: extracted.sourceKind,
      item: items[i],
      eventId: extracted.eventId,
      payload: extracted.payload,
      ts: extracted.ts,
      eventIds: extracted.eventIds,
    });
    groups.set(extracted.taskId, list);
  }

  const mergedByTargetIndex = new Map<number, ViewItem>();
  for (const [taskId, members] of groups) {
    const stableKey = `task-pair:${taskId}`;
    // Order oldest -> newest by timestamp (fallback to timeline order).
    const sorted = members.length <= 1
      ? members
      : [...members].sort((a, b) => {
        const aTs = typeof a.ts === 'number' && Number.isFinite(a.ts) ? a.ts : Number.NEGATIVE_INFINITY;
        const bTs = typeof b.ts === 'number' && Number.isFinite(b.ts) ? b.ts : Number.NEGATIVE_INFINITY;
        if (aTs !== bTs) return aTs - bTs;
        return a.originalIndex - b.originalIndex;
      });
    // Reconcile replay/cross-source echoes within each contiguous lifecycle occurrence
    // while keeping distinct same-status actions (e.g. DISPATCH vs STARTED) and later revisits.
    const canonical: GroupMember[] = [];
    let currentStatusKey: string | undefined;
    let currentRunStart = 0;
    for (const member of sorted) {
      const memberKey = taskPairNotificationKey(member.payload);
      if (memberKey) {
        if (memberKey !== currentStatusKey) {
          currentStatusKey = memberKey;
          currentRunStart = canonical.length;
        }
        let matchIndex = -1;
        for (let idx = canonical.length - 1; idx >= currentRunStart; idx -= 1) {
          const existing = canonical[idx];
          if (taskPairNotificationKey(existing.payload) === memberKey && isSameTaskPairOccurrence(existing, member, memberKey)) {
            matchIndex = idx;
            break;
          }
        }
        if (matchIndex >= 0) {
          const existing = canonical[matchIndex];
          const combinedEventIds = [...new Set([...existing.eventIds, ...member.eventIds])];
          const winner = existing.sourceKind !== member.sourceKind
            ? (member.sourceKind === 'structured' ? member : existing)
            : member;
          canonical[matchIndex] = {
            ...winner,
            eventIds: combinedEventIds,
          };
          continue;
        }
      } else {
        // Scheduling projections (PAUSE / RESUME) bound distinct occurrences so
        // same-status events on opposite sides of a pause/resume never collapse.
        currentStatusKey = undefined;
        const exactIdx = canonical.findIndex((existing) => existing.eventId === member.eventId);
        if (exactIdx >= 0) {
          const existing = canonical[exactIdx];
          const winner = existing.sourceKind !== member.sourceKind
            ? (member.sourceKind === 'structured' ? member : existing)
            : member;
          canonical[exactIdx] = {
            ...winner,
            eventIds: [...new Set([...existing.eventIds, ...member.eventIds])],
          };
          currentRunStart = canonical.length;
          continue;
        }
        canonical.push(member);
        currentRunStart = canonical.length;
        continue;
      }
      canonical.push(member);
    }
    // Re-order retained canonical entries chronologically after in-place occurrence
    // replacement so history timestamps stay monotonic and latest reflects newest winner.
    if (canonical.length > 1) {
      canonical.sort((a, b) => {
        const aTs = typeof a.ts === 'number' && Number.isFinite(a.ts) ? a.ts : Number.NEGATIVE_INFINITY;
        const bTs = typeof b.ts === 'number' && Number.isFinite(b.ts) ? b.ts : Number.NEGATIVE_INFINITY;
        if (aTs !== bTs) return aTs - bTs;
        return a.originalIndex - b.originalIndex;
      });
    }
    const latest = canonical[canonical.length - 1];
    const priorEventIds = canonical.slice(0, -1).flatMap((m) => m.eventIds).filter((id) => !latest.eventIds.includes(id));
    const allEventIds = [...new Set([...priorEventIds, ...latest.eventIds])];
    const mergedEntries: TaskPairMergedEventEntry[] = canonical.map((m) => ({
      eventId: m.eventId,
      payload: m.payload,
      ts: m.ts,
    }));
    const targetOriginalIndex = Math.max(...canonical.map((m) => m.originalIndex));
    mergedByTargetIndex.set(targetOriginalIndex, {
      ...latest.item,
      key: stableKey,
      eventIds: allEventIds,
      ...(mergedEntries.length > 1 ? { taskPairMergedEvents: mergedEntries } : {}),
    });
  }

  const result: ViewItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (!itemTaskId.has(i)) {
      result.push(items[i]);
      continue;
    }
    const merged = mergedByTargetIndex.get(i);
    if (merged) result.push(merged);
  }
  return result;
}

const taskNoticeProjectionCache = new WeakMap<object, {
  text: unknown; value: ReturnType<typeof parseTaskPairNotification>;
}>();
function parseTaskPairEventNotification(event: TimelineEvent) {
  const text = event.payload.text;
  const cached = taskNoticeProjectionCache.get(event.payload);
  if (cached && cached.text === text) return cached.value;
  const value = parseTaskPairNotification(text);
  taskNoticeProjectionCache.set(event.payload, { text, value });
  return value;
}

function buildViewItems(events: TimelineEvent[], showToolCalls: boolean, nonDeveloperMode = false): ViewItem[] {
  // Structured file.change counts apply ONLY in Non-Developer Mode (when showToolCalls is forced false).
  // Developer Mode with the wrench preference turned OFF keeps file.change hidden.
  const includeStructuredFileChanges = nonDeveloperMode && !showToolCalls;
  const visible = events.filter((event) => (
    isVisibleChatTimelineEvent(event, showToolCalls)
    || (!showToolCalls
      && !event.hidden
      && (event.type === 'tool.call'
        || event.type === 'tool.result'
        || (includeStructuredFileChanges && event.type === 'file.change')))
  ));

  // Pre-pass: merge tool.call+tool.result pairs, dedup session.state,
  // and dedup stable-eventId streaming events (keep last occurrence only)
  const consolidated: TimelineEvent[] = [];
  // Track tool.result eventIds that have been consumed by a preceding tool.call merge
  const consumedIds = new Set<string>();

  // Dedup: for events sharing a stable eventId (streaming deltas), keep only the last
  const lastByEventId = new Map<string, number>();
  for (let i = 0; i < visible.length; i++) {
    lastByEventId.set(visible[i].eventId, i);
  }

  // toolCallId -> result indices, in order. Built once over the WHOLE list:
  // a correlation id makes the ten-event adjacency window meaningless, and a
  // result can legitimately arrive far later than its call. Each index is
  // handed out at most once, so a reused/duplicate id cannot let two calls
  // consume the same result.
  const resultsByToolCallId = new Map<string, number[]>();
  const toolCallIds = new Set<string>();
  const nativeAskQuestionIds = new Set<string>();
  const mcpAskQuestionIds = new Set<string>();
  for (let i = 0; i < visible.length; i++) {
    const candidate = visible[i];
    if (candidate.type === 'tool.call') {
      const id = typeof candidate.payload.toolCallId === 'string' ? candidate.payload.toolCallId : '';
      if (id) toolCallIds.add(id);
      continue;
    }
    if (candidate.type === 'ask.question') {
      const id = resolveAskQuestionEventToolUseId(candidate);
      if (id) {
        if (candidate.payload?.mcpAskUser === true) mcpAskQuestionIds.add(id);
        else nativeAskQuestionIds.add(id);
      }
      continue;
    }
    if (candidate.type !== 'tool.result') continue;
    const id = typeof candidate.payload.toolCallId === 'string' ? candidate.payload.toolCallId : '';
    if (!id) continue;
    const bucket = resultsByToolCallId.get(id);
    if (bucket) bucket.push(i);
    else resultsByToolCallId.set(id, [i]);
  }
  for (let i = 0; i < visible.length; i++) {
    const candidate = visible[i];
    if (candidate.type !== 'tool.result') continue;
    const id = extractToolResultIdentity(candidate.payload);
    if (!id || toolCallIds.has(id)) continue;
    if (nativeAskQuestionIds.has(id) && readAnsweredNativeAskToolResultText(candidate.payload).length > 0) {
      consumedIds.add(candidate.eventId);
    } else if ((mcpAskQuestionIds.has(id) || nativeAskQuestionIds.has(id)) && isMcpSurfacedAskResultPayload(candidate.payload)) {
      consumedIds.add(candidate.eventId);
    }
  }

  for (let i = 0; i < visible.length; i++) {
    const ev = visible[i];

    // Skip earlier occurrences of duplicate eventIds (streaming delta updates — keep last only)
    if (lastByEventId.get(ev.eventId) !== i) continue;

    // Skip already-consumed tool.result events
    if (consumedIds.has(ev.eventId)) continue;

    // Merge tool.call with its matching tool.result.
    // Scan forward up to 10 events to find the tool.result — user.message /
    // command.ack etc. can land between them during a long-running tool.
    if (ev.type === 'tool.call') {
      let resultIdx = -1;
      const callId = typeof ev.payload.toolCallId === 'string' ? ev.payload.toolCallId : '';
      // Prefer the correlation id. Concurrent tools interleave as
      // callA, callB, resultA, resultB — the adjacency scan below stops at the
      // next call, so A never merged and B took A's result, giving the wrong
      // arguments, the wrong duration, and a call stuck "running" forever.
      if (callId) {
        const bucket = resultsByToolCallId.get(callId);
        while (bucket && bucket.length > 0) {
          const next = bucket.shift()!;
          // Only results AFTER this call. Anything an earlier adjacency merge
          // consumed necessarily sits before it, so this also covers the
          // double-consume case without a separate `consumedIds` check —
          // verified by mutation: adding one changed no test.
          if (next <= i) continue;
          // Skip indices dropped by the streaming-delta dedup above.
          if (lastByEventId.get(visible[next].eventId) !== next) continue;
          resultIdx = next;
          break;
        }
      }
      // Adjacency fallback. Runs when the call has no id (older events, providers
      // that omit it) AND when the call HAS an id but the correlation lookup came
      // up empty — a result that carries no id of its own lands in no bucket, so
      // an id-bearing call could never pair with it and stayed "running" forever
      // with the peek stuck on "waiting for output".
      //
      // When the call is id-bearing the fallback is deliberately narrower: only a
      // result with NO id may match. A result carrying a DIFFERENT non-empty id
      // belongs to another call, and accepting it would reintroduce exactly the
      // concurrent-tool cross-talk the correlation path above exists to prevent.
      if (resultIdx === -1) {
        for (let j = i + 1; j <= Math.min(i + 10, visible.length - 1); j++) {
          if (visible[j].type === 'tool.result') {
            const resultId = typeof visible[j].payload.toolCallId === 'string'
              ? visible[j].payload.toolCallId
              : '';
            // Fail closed on either side carrying an id: an id-bearing result
            // has declared which call owns it, and an id-bearing call must only
            // pair through the correlation map. Adjacency is the fallback for
            // events that carry no identity at all.
            if (resultId) break;
            resultIdx = j;
            break;
          }
          if (visible[j].type === 'tool.call') break; // another call started, stop
        }
      }
      if (resultIdx !== -1) {
        const next = visible[resultIdx];
        consumedIds.add(next.eventId); // mark tool.result as consumed
        const toolName = String(ev.payload.tool ?? 'tool');
        // tool.call from transport SDK may have no input yet (streamed incrementally).
        // Fall back to the result's detail.input which has the complete args.
        const callInput = summarizeToolInputEntry(ev.payload.input, ev.payload.detail, toolName);
        const resultInput = summarizeToolInputEntry((next.payload.detail as any)?.input, next.payload.detail, toolName);
        const inputText = pickMergedToolInput(toolName, callInput, resultInput);
        const input = inputText ? ` ${inputText}` : '';
        const status = next.payload.error ? `✗ ${String(next.payload.error)}` : '✓';
        const output = !next.payload.error
          ? formatToolOutputPreview(next.payload.output)
            ?? formatToolOutputPreview((next.payload.detail as any)?.output)
            ?? undefined
          : undefined;
        // Same two source events must yield the SAME object every render, or the
        // whole visible list loses its memo on every incoming token.
        consolidated.push(cacheMergedToolEvent(ev, next, () => ({
          ...ev,
          type: 'tool.call',
          payload: {
            ...ev.payload,
            tool: toolName,
            input: `${input} ${status}`.trim(),
            _merged: true,
            _toolFailed: Boolean(next.payload.error),
            // The failure text only survived inside the composed `input` string
            // (as "✗ <error>"), so anything wanting the real reason had to parse
            // it back out. Keep it verbatim for the hover peek.
            ...(next.payload.error ? { _toolError: String(next.payload.error) } : {}),
            // The merged event keeps the CALL's ts (so ordering is unchanged);
            // the result's ts is the only record of when the tool finished, and
            // without it a completed tool has no computable duration.
            ...(typeof next.ts === 'number' ? { _resultTs: next.ts } : {}),
            _callPayloadInput: ev.payload.input,
            _resultPayloadOutput: next.payload.output,
            ...(output ? { _output: output } : {}),
            ...(ev.payload.detail ? { _callDetail: ev.payload.detail } : {}),
            ...(next.payload.detail ? { _resultDetail: next.payload.detail } : {}),
          },
        })));
        continue;
      }
    }

    // Deduplicate consecutive session.state events with the same state — keep last
    if (ev.type === 'session.state') {
      const next = visible[i + 1];
      if (next && next.type === 'session.state' && String(next.payload.state) === String(ev.payload.state)) {
        continue; // skip — keep the next (checked again on next iteration)
      }
    }

    consolidated.push(ev);
  }

  const linkedMemoryEvents = new Map<string, TimelineEvent[]>();
  const attachableEventIds = new Set(
    consolidated
      .filter((event) => event.type === 'user.message')
      .map((event) => event.eventId),
  );
  const renderable = consolidated.filter((event) => {
    if (event.type !== 'memory.context') return true;
    const relatedToEventId = typeof event.payload.relatedToEventId === 'string'
      ? event.payload.relatedToEventId
      : undefined;
    if (!relatedToEventId || !attachableEventIds.has(relatedToEventId)) return true;
    const group = linkedMemoryEvents.get(relatedToEventId) ?? [];
    group.push(event);
    linkedMemoryEvents.set(relatedToEventId, group);
    return false;
  });

  // Canonical ask.question events are authoritative over duplicate raw tool.call
  // ask_question events carrying the same non-empty toolUseId.
  const canonicalAskQuestionToolUseIds = new Set(
    renderable
      .filter((event) => event.type === 'ask.question' && normalizeAskQuestionsPayload(event.payload?.questions).length > 0)
      .map((event) => resolveAskQuestionEventToolUseId(event))
      .filter(Boolean),
  );

  // Main pass: merge assistant.text blocks + group consecutive tool.call runs
  const items: ViewItem[] = [];
  let pendingText: string[] = [];
  let pendingFirstTs = 0;
  let pendingLastTs = 0;
  let pendingKey = '';
  let pendingEventIds: string[] = [];
  let pendingAssistantAutomation = false;
  let pendingAssistantStreaming = false;
  let pendingExecutionState: SupervisionExecutionState | undefined;
  let pendingDelegationMetadata: Record<string, unknown> | undefined;
  let pendingTaskPairNotification: Record<string, unknown> | undefined;
  let pendingProviderErrorCode: string | undefined;
  let pendingProviderErrorAgentId: string | undefined;
  let pendingDaemonNoticeCode: DaemonUserNoticeCode | null | undefined;
  let pendingTools: TimelineEvent[] = [];
  let deferredEvents: TimelineEvent[] = [];

  // Keys claimed by merged runs in this derivation (see chat-run-keys.ts).
  const usedRunKeys = new Set<string>();

  const flushPending = () => {
    if (pendingEventIds.length > 0) {
      const pendingTextValue = pendingText.join('\n');
      const notification = pendingTaskPairNotification
        ? { payload: pendingTaskPairNotification, taskId: pendingTaskPairNotification.taskId as string }
        : parseTaskPairNotification(pendingTextValue);
      const blockDaemonNoticeCode = pendingDaemonNoticeCode
        && !pendingAssistantAutomation
        && !pendingAssistantStreaming
        && !pendingExecutionState
        && !pendingDelegationMetadata
        && !notification
        && !pendingProviderErrorCode
        ? pendingDaemonNoticeCode
        : undefined;
      items.push({
        key: claimRunKey('assistant-block', pendingKey, pendingEventIds, usedRunKeys),
        type: 'assistant-block',
        text: pendingTextValue,
        eventIds: [...pendingEventIds],
        assistantAutomation: pendingAssistantAutomation,
        assistantStreaming: pendingAssistantStreaming,
        ...(pendingExecutionState ? { executionState: pendingExecutionState } : {}),
        ...(pendingDelegationMetadata ? { delegationMetadata: pendingDelegationMetadata } : {}),
        ...(notification ? { taskPairNotification: notification.payload } : {}),
        ...(pendingProviderErrorCode ? { providerErrorCode: pendingProviderErrorCode } : {}),
        ...(pendingProviderErrorAgentId ? { providerErrorAgentId: pendingProviderErrorAgentId } : {}),
        ...(blockDaemonNoticeCode ? { daemonNoticeCode: blockDaemonNoticeCode } : {}),
        ts: pendingFirstTs,
        lastTs: pendingLastTs,
      });
      pendingText = [];
      pendingEventIds = [];
      pendingAssistantAutomation = false;
      pendingAssistantStreaming = false;
      pendingExecutionState = undefined;
      pendingDelegationMetadata = undefined;
      pendingTaskPairNotification = undefined;
      pendingProviderErrorCode = undefined;
      pendingProviderErrorAgentId = undefined;
      pendingDaemonNoticeCode = undefined;
    }
  };

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    if (!showToolCalls) {
      items.push({
        key: claimRunKey('tool-activity', `ta_${pendingTools[0].eventId}`, pendingTools.map((tool) => tool.eventId), usedRunKeys),
        type: 'tool-activity',
        toolEvents: [...pendingTools],
      });
    } else if (pendingTools.length === 1) {
      items.push({ key: pendingTools[0].eventId, type: 'event', event: pendingTools[0] });
    } else {
      // 2+ consecutive tool events → collapsible group
      items.push({
        key: claimRunKey('tool-group', `tg_${pendingTools[0].eventId}`, pendingTools.map((tool) => tool.eventId), usedRunKeys),
        type: 'tool-group',
        toolEvents: [...pendingTools],
      });
    }
    pendingTools = [];
    // Flush any session.state events that were deferred to avoid breaking the group
    for (const ev of deferredEvents) {
      if (isNeverRenderedTimelineEventType(ev.type)) continue;
      items.push({ key: ev.eventId, type: 'event', event: ev });
    }
    deferredEvents = [];
  };

  for (const event of renderable) {
    if (event.type === 'assistant.text') {
      // Developer view preserves exact chronology. Simple view holds tool
      // events until the next user turn (or the tail) so one turn produces a
      // single live activity rail instead of many tiny rows.
      if (showToolCalls) flushTools();
      // Trim and collapse 3+ consecutive blank lines to 1 (CC output often has many trailing newlines)
      const rawNotification = parseTaskPairEventNotification(event);
      const projection = projectAssistantEventForDisplay(event);
      const text = projection.text;
      const executionState = event.payload.streaming === true || event.payload.pending === true
        ? null
        : projection.executionState;
      if (!text && !executionState && !rawNotification) continue;
      const assistantAutomation = event.payload.automation === true;
      if (pendingEventIds.length > 0 && shouldFlushBeforeTaskPairNotification(pendingTaskPairNotification, rawNotification?.payload)) flushPending();
      if (pendingEventIds.length > 0 && pendingAssistantAutomation !== assistantAutomation) flushPending();
      const eventNoticeCode = event.payload.streaming === true || event.payload.pending === true ? null : readAuthenticatedDaemonNoticeCode(event);
      const noticeTx = resolveAssistantNoticeTransition({ event, eventNoticeCode, pendingEventCount: pendingEventIds.length, pendingDaemonNoticeCode });
      if (noticeTx.flushPending) flushPending();
      if (noticeTx.flushTools) flushTools();
      if (pendingEventIds.length === 0) {
        pendingKey = event.eventId;
        pendingFirstTs = event.ts;
        pendingAssistantAutomation = assistantAutomation;
      }
      pendingDaemonNoticeCode = noticeTx.nextNoticeCode;
      // The newest event is authoritative: a terminal assistant.text must
      // clear streaming even when earlier deltas in this merged block were
      // marked streaming/pending. This lets the markdown renderer finalize
      // immediately and freeze its parsed AST.
      pendingAssistantStreaming = event.payload.streaming === true || event.payload.pending === true;
      // Only the turn's completed message carries the delegation-claim
      // projection, so the newest event that has one wins for the block.
      const delegationMetadata = readDelegationClaimMetadata(event.payload);
      if (delegationMetadata) pendingDelegationMetadata = delegationMetadata;
      if (executionState) pendingExecutionState = executionState;
      if (rawNotification) pendingTaskPairNotification = rawNotification.payload;
      if (typeof event.payload.providerErrorCode === 'string') {
        pendingProviderErrorCode = event.payload.providerErrorCode;
      }
      if (typeof event.payload.providerId === 'string') {
        pendingProviderErrorAgentId = event.payload.providerId;
      }
      pendingLastTs = event.ts;
      if (text) pendingText.push(text);
      pendingEventIds.push(event.eventId);
    } else if (event.type === 'tool.call' && isAskQuestionToolCallEvent(event) && canonicalAskQuestionToolUseIds.has(resolveAskQuestionEventToolUseId(event))) {
      // Canonical ask.question event already renders the interactive timeline card.
      continue;
    } else if ((event.type === 'tool.call' && !isAskQuestionToolCallEvent(event))
      || event.type === 'tool.result'
      || (includeStructuredFileChanges && event.type === 'file.change')) {
      flushPending();
      pendingTools.push(event);
    } else if (event.type === 'assistant.thinking' && pendingTools.length > 0) {
      // Thinking events between tool calls — defer to render after the tool group
      deferredEvents.push(event);
    } else if (event.type === 'session.state' && pendingTools.length > 0 && !isSessionLifecycleBoundaryStateEvent(event)) {
      // Non-boundary session.state hooks can fire between tool calls (e.g. CC notification hook).
      // Defer: render after the tool group closes.
      deferredEvents.push(event);
    } else if (event.type === 'user.message'
      && event.payload.automation === true
      && event.payload.automationKind === TASK_PAIR_AUTOMATION_KIND) {
      // Daemon task-pair notices are delivered as automation user.message
      // rows (the dispatch path intentionally suppresses a provider echo).
      // Treat only that trusted automation kind as a task notification; user
      // prose or code examples must remain ordinary message events.
      flushPending();
      flushTools();
      const notificationText = typeof event.payload.text === 'string' ? event.payload.text : undefined;
      const notification = parseTaskPairNotification(notificationText);
      if (notification && notificationText !== undefined) {
        items.push({
          key: claimRunKey('assistant-block', event.eventId, [event.eventId], usedRunKeys),
          type: 'assistant-block',
          text: notificationText,
          eventIds: [event.eventId],
          assistantAutomation: true,
          taskPairNotification: notification.payload,
          ts: event.ts,
          lastTs: event.ts,
        });
      } else if (!notification) {
        // Not every trusted task-pair automation row is a lifecycle notice.
        // Keep ordinary automation prose visible instead of silently dropping
        // it when it does not match the task-notification grammar.
        if (!isNeverRenderedTimelineEventType(event.type)) {
          items.push({
            key: event.eventId,
            type: 'event',
            event,
            ...(linkedMemoryEvents.has(event.eventId)
              ? { linkedEvents: linkedMemoryEvents.get(event.eventId) }
              : {}),
          });
        }
      }
    } else {
      flushPending();
      const isAskQuestionEvent = event.type === 'ask.question' || isAskQuestionToolCallEvent(event);
      if (shouldFlushToolsBeforeEvent(event, showToolCalls, isAskQuestionEvent)) flushTools();
      // Flushing above is the grouping contract and still runs; only the
      // unrenderable item itself is withheld.
      if (isNeverRenderedTimelineEventType(event.type)) continue;
      items.push({
        key: event.eventId,
        type: 'event',
        event,
        ...(event.type === 'user.message' && linkedMemoryEvents.has(event.eventId)
          ? { linkedEvents: linkedMemoryEvents.get(event.eventId) }
          : {}),
      });
    }
  }
  flushPending();
  flushTools();

  return stabilizeViewItems(foldSupervisionStatusRuns(deduplicateTaskPairViewItems(items)));
}

type SupervisionStatusCandidate = {
  kind: 'heartbeat' | 'waiting';
  count: number;
};

/**
 * Identify only the two machine-only rows authorized for compact presentation.
 * Real assistant text, NEEDS_INPUT, audit/implementation heartbeats and every
 * other visible row deliberately return null and therefore break the run.
 */
function supervisionStatusCandidate(item: ViewItem): SupervisionStatusCandidate | null {
  if (
    item.type === 'event'
    && item.event?.type === 'user.message'
    && (item.linkedEvents?.length ?? 0) === 0
    && item.event.payload.automation === true
    && item.event.payload.automationKind === SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND
  ) {
    return { kind: 'heartbeat', count: 1 };
  }
  if (
    item.type === 'assistant-block'
    && item.executionState === SUPERVISION_EXECUTION_STATES.WAITING
    && (item.text ?? '').trim().length === 0
  ) {
    return { kind: 'waiting', count: Math.max(1, item.eventIds?.length ?? 0) };
  }
  return null;
}

function foldSupervisionStatusRuns(items: ViewItem[]): ViewItem[] {
  const folded: ViewItem[] = [];
  let run: ViewItem[] = [];
  let heartbeatCount = 0;
  let waitingCount = 0;

  const flush = () => {
    const sourceCount = heartbeatCount + waitingCount;
    if (sourceCount < 2) {
      folded.push(...run);
    } else {
      const first = run[0];
      const last = run[run.length - 1];
      folded.push({
        // The first source event owns the run identity. A live append changes
        // the summary revision/count but not its key, so Preact preserves the
        // disclosure node, focus and expanded state without a flicker.
        key: `supervision-status-run:${first.key}`,
        type: 'supervision-status-run',
        statusItems: run,
        heartbeatCount,
        waitingCount,
        ts: first.ts ?? first.event?.ts ?? 0,
        lastTs: last.lastTs ?? last.ts ?? last.event?.ts ?? 0,
      });
    }
    run = [];
    heartbeatCount = 0;
    waitingCount = 0;
  };

  for (const item of items) {
    const candidate = supervisionStatusCandidate(item);
    if (!candidate) {
      flush();
      folded.push(item);
      continue;
    }
    run.push(item);
    if (candidate.kind === 'heartbeat') heartbeatCount += candidate.count;
    else waitingCount += candidate.count;
  }
  flush();
  return folded;
}

/** Return the source text represented by a pinnable timeline event.
 *
 * Assistant rows can merge several consecutive `assistant.text` events into
 * one visible bubble. In that case the first event id is attached to the DOM,
 * so reading only that event's payload would truncate the pinned message. The
 * merged ViewItem is still source data (including Markdown), unlike text read
 * back from the rendered DOM, which also contains interactive link controls. */
function messagePinSourceText(event: TimelineEvent, viewItems: ViewItem[]): string | null {
  if (event.type === 'assistant.text') {
    const block = viewItems.find((item) => (
      item.type === 'assistant-block'
      && (item.key === event.eventId || item.eventIds?.includes(event.eventId))
    ));
    if (typeof block?.text === 'string' && block.text.trim()) {
      const cleaned = stripHiddenPromptDirectives(block.text);
      return cleaned.trim() ? cleaned : null;
    }
  }
  const text = event.payload.text;
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = stripHiddenPromptDirectives(text);
  return cleaned.trim() ? cleaned : null;
}

function hashRevStr(hash: number, value: string): number {
  let h = hash;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h;
}

function hashRevText(h1: number, h2: number, text: string | undefined): [number, number] {
  const value = text ?? '';
  const len = value.length;
  h1 ^= len;
  h1 = Math.imul(h1, 16777619);
  h2 ^= Math.imul(len, 2654435761);
  h2 = Math.imul(h2, 2246822507);
  if (len > 0) {
    const tailStart = Math.max(0, len - 48);
    for (let i = tailStart; i < len; i += 1) {
      const c = value.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619);
    }
    const headEnd = Math.min(len, 32);
    for (let i = 0; i < headEnd; i += 1) {
      const c = value.charCodeAt(i);
      h2 ^= c;
      h2 = Math.imul(h2, 2246822507);
    }
  }
  return [h1, h2];
}

function hashEventRevision(h1: number, h2: number, event: TimelineEvent): [number, number] {
  h1 = hashRevStr(h1, event.eventId);
  h2 = hashRevStr(h2, event.type);
  h1 ^= (event.ts | 0) ^ Math.imul(event.seq | 0, 31);
  h1 = Math.imul(h1, 16777619);
  const p = event.payload;
  const flags = (p.streaming === true ? 1 : 0)
    | (p.pending === true ? 2 : 0)
    | (p.queued === true ? 4 : 0)
    | (p.failed === true ? 8 : 0);
  h2 ^= flags;
  h2 = Math.imul(h2, 2246822507);
  if (typeof p.state === 'string') h2 = hashRevStr(h2, p.state);
  if (typeof p.text === 'string') [h1, h2] = hashRevText(h1, h2, p.text);
  h1 ^= 0x9e3779b9;
  h1 = Math.imul(h1, 16777619);
  return [h1, h2];
}

function hashViewItemRevision(h1: number, h2: number, item: ViewItem): [number, number] {
  h1 = hashRevStr(h1, item.key);
  h2 = hashRevStr(h2, item.type);
  if (item.type === 'history-gap') {
    h1 ^= 1;
    h1 = Math.imul(h1, 16777619);
    return [h1, h2];
  }
  if (item.type === 'supervision-status-run') {
    h1 ^= Math.imul(item.heartbeatCount ?? 0, 37) ^ Math.imul(item.waitingCount ?? 0, 131);
    h1 = Math.imul(h1, 16777619);
    const statusItems = item.statusItems;
    if (statusItems) {
      for (let i = 0; i < statusItems.length; i += 1) {
        [h1, h2] = hashViewItemRevision(h1, h2, statusItems[i]!);
      }
    }
    return [h1, h2];
  }
  if (item.type === 'assistant-block') {
    h1 ^= ((item.ts ?? 0) | 0) ^ Math.imul((item.lastTs ?? 0) | 0, 17) ^ (item.assistantAutomation === true ? 0x100 : 0);
    h1 = Math.imul(h1, 16777619);
    if (item.executionState) h2 = hashRevStr(h2, item.executionState);
    if (item.providerErrorCode) h1 = hashRevStr(h1, item.providerErrorCode);
    if (item.providerErrorAgentId) h2 = hashRevStr(h2, item.providerErrorAgentId);
    [h1, h2] = hashRevText(h1, h2, item.text);
    const merged = item.taskPairMergedEvents;
    if (merged) {
      for (let i = 0; i < merged.length; i += 1) {
        h1 = hashRevStr(h1, merged[i]!.eventId);
      }
    }
    return [h1, h2];
  }
  if (item.type === 'tool-group' || item.type === 'tool-activity') {
    const toolEvents = item.toolEvents;
    if (toolEvents) {
      for (let i = 0; i < toolEvents.length; i += 1) {
        [h1, h2] = hashEventRevision(h1, h2, toolEvents[i]!);
      }
    }
    return [h1, h2];
  }
  if (item.event) [h1, h2] = hashEventRevision(h1, h2, item.event);
  const linked = item.linkedEvents;
  if (linked) {
    for (let i = 0; i < linked.length; i += 1) {
      [h1, h2] = hashEventRevision(h1, h2, linked[i]!);
    }
  }
  const merged = item.taskPairMergedEvents;
  if (merged) {
    for (let i = 0; i < merged.length; i += 1) {
      h1 = hashRevStr(h1, merged[i]!.eventId);
    }
  }
  return [h1, h2];
}

function getRenderedViewRevision(items: ViewItem[]): string {
  let h1 = 2166136261;
  let h2 = 2246822507;
  for (let i = 0; i < items.length; i += 1) {
    [h1, h2] = hashViewItemRevision(h1, h2, items[i]!);
    h2 ^= 0x85ebca6b;
    h2 = Math.imul(h2, 2246822507);
  }
  return `${items.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

interface SelectionMenu {
  x: number;
  y: number;
  anchorClientX: number;
  anchorClientY: number;
  text: string;
  /** eventId of the message the menu was opened on, if any — enables "Delete message". */
  eventId?: string;
}

const FILE_PANEL_MIN = 220;
const FILE_PANEL_MAX_RATIO = 0.6; // 60% of viewport width
const FILE_PANEL_DEFAULT = 340;
/** Two short taps within this many ms on the same chat bubble open the zoom
 *  modal. 500ms is wider than the strict iOS double-click window because
 *  fingers on a phone are slower than mouse buttons, and we want this to
 *  feel forgiving — single taps still don't pair because the chat view
 *  has no other tap action that would accidentally satisfy the predicate. */
const DOUBLE_TAP_THRESHOLD_MS = 500;
/** A touch this much movement (px) from the start point still counts as a
 *  tap (rather than a scroll). 15px gives finger-tremor headroom; smaller
 *  values miss double-taps where the second tap drifted slightly. */
const TAP_MOVE_TOLERANCE_PX = 15;
const TOUCH_GESTURE_MEDIA_QUERY = '(pointer: coarse)';

/** Track whether the current primary pointer is coarse so chat gestures
 *  (long-press menu, double-tap zoom) flip on/off when the input mode changes.
 *  Do not include viewport width here: desktop users can run narrow windows,
 *  and they still expect native selection plus the Copy/Quote popup.
 *  Falls back to plain `'ontouchstart' in window` when matchMedia isn't
 *  available (older browsers / non-DOM test environments). */
function useTouchChatGestures(): boolean {
  const compute = (): boolean => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(TOUCH_GESTURE_MEDIA_QUERY).matches;
    }
    return 'ontouchstart' in window;
  };
  const [isMobile, setIsMobile] = useState(compute);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(TOUCH_GESTURE_MEDIA_QUERY);
    const onChange = () => setIsMobile(mq.matches);
    // Safari < 14 only supports the legacy `addListener` API.
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);
  return isMobile;
}
/** Long-press timer for the mobile Copy/Quote context menu. Matches the
 *  iOS callout heuristic so users with muscle memory from native chat
 *  apps see the menu at the expected moment. */
const LONG_PRESS_MS = 400;
const panelWidthKey = (id: string | null | undefined, serverId?: string | null) =>
  serverId ? `chatFilePanelWidth:${serverId}:${id ?? '_'}` : `chatFilePanelWidth:${id ?? '_'}`;
const panelOpenKey = (id: string | null | undefined, serverId?: string | null) =>
  serverId ? `chatFilePanelOpen:${serverId}:${id ?? '_'}` : `chatFilePanelOpen:${id ?? '_'}`;
// SDK agents panel toggle. GLOBAL within a device class — one switch shared by
// every chat window + tab, synced live — but SEPARATE for touch/phone vs desktop
// (the key is suffixed by platform) so "手机开关手机, 电脑开关电脑". Default OPEN
// until the user closes it; only an explicit '0' counts as closed.
const SDK_AGENTS_OPEN_KEY = 'chatSdkAgentsPanelOpen';
const SDK_AGENTS_OPEN_EVENT = 'deck:sdk-agents-panel-open-changed';
function sdkAgentsOpenKey(): string {
  let platform = 'desktop';
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia(TOUCH_GESTURE_MEDIA_QUERY).matches) {
      platform = 'mobile';
    }
  } catch { /* ignore — fall back to desktop */ }
  return `${SDK_AGENTS_OPEN_KEY}:${platform}`;
}

function readPanelWidth(id: string | null | undefined, serverId?: string | null): number {
  try { return parseInt(localStorage.getItem(panelWidthKey(id, serverId)) ?? String(FILE_PANEL_DEFAULT), 10); } catch { return FILE_PANEL_DEFAULT; }
}
function readPanelOpen(id: string | null | undefined, serverId?: string | null): boolean {
  try { return localStorage.getItem(panelOpenKey(id, serverId)) === '1'; } catch { return false; }
}
function readSdkAgentsOpen(): boolean {
  // Default OPEN when never set; only an explicit '0' means the user closed it.
  try { return localStorage.getItem(sdkAgentsOpenKey()) !== '0'; } catch { return true; }
}
function writeSdkAgentsOpen(next: boolean): void {
  try { localStorage.setItem(sdkAgentsOpenKey(), next ? '1' : '0'); } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent(SDK_AGENTS_OPEN_EVENT)); } catch { /* ignore */ }
}

/** Find a chat event element by its eventId without relying on CSS.escape —
 *  our eventIds contain `:` and `-` chars that are illegal in CSS selectors,
 *  and `CSS.escape` isn't polyfilled in jsdom so `querySelector` blows up in
 *  tests. A direct DOM walk with `dataset.eventId` comparison is trivially
 *  fast for the few dozen elements involved. */
function resolvePresentationDomEventId(
  item: Pick<ViewItem, 'key' | 'type' | 'event' | 'eventIds' | 'taskPairNotification'>,
): string {
  if (item.type === 'assistant-block') {
    return item.taskPairNotification
      ? (item.eventIds?.[item.eventIds.length - 1] ?? item.key)
      : (item.eventIds?.[0] ?? item.key);
  }
  return item.event?.eventId ?? item.eventIds?.[0] ?? item.key;
}

function findTurnStartIndexForTimestamp(
  events: readonly TimelineEvent[],
  anchorTs: number,
): number {
  let lastAtOrBefore = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.ts > anchorTs) continue;
    if (lastAtOrBefore < 0) lastAtOrBefore = i;
    const isTurnBoundary = ev.type === 'user.message'
      && !(ev.payload?.automation === true && ev.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND);
    if (isTurnBoundary) return i;
  }
  return lastAtOrBefore >= 0 ? lastAtOrBefore : 0;
}

function findEventElement(root: ParentNode, eventId: string): HTMLElement | null {
  const candidates = root.querySelectorAll('[data-event-id]');
  for (const el of Array.from(candidates)) {
    if ((el as HTMLElement).dataset.eventId === eventId) return el as HTMLElement;
  }
  return null;
}

/** Center a message inside the chat's own scroll viewport. `scrollIntoView`
 * also scrolls every eligible ancestor, which can move a floating chat window
 * and push its titlebar (including the pin control) out of view. */
function computeLocateTargetTop(
  container: HTMLElement,
  target: HTMLElement,
): { desiredTop: number; targetTopInContent: number; targetHeight: number } {
  const rectScale = getDomRectToLayoutScale(container);
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetTopInContent = container.scrollTop + (targetRect.top - containerRect.top) / rectScale;
  const targetHeight = targetRect.height / rectScale;
  const centerOffset = Math.max(0, (container.clientHeight - targetHeight) / 2);
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const desiredTop = Math.min(maxTop, Math.max(0, targetTopInContent - centerOffset));
  return { desiredTop, targetTopInContent, targetHeight };
}

function scrollEventWithinChat(container: HTMLElement, target: HTMLElement, behavior: ScrollBehavior): void {
  const { desiredTop: top } = computeLocateTargetTop(container, target);
  if (typeof container.scrollTo === 'function') {
    container.scrollTo({ top, behavior });
  } else {
    container.scrollTop = top;
  }
}

/** Walk up the DOM from `start` and return the nearest ancestor that actually
 *  scrolls (overflow-y is `auto` or `scroll` AND the element has extra scroll
 *  height beyond its clientHeight). Used by the pinned-last-sent banner to
 *  find the real scroll viewport — in the sub-session card, `.chat-view` is
 *  nested inside `.subcard-preview` which holds the scrollbar, and observing
 *  `.chat-view` there would never fire "out of viewport". Returns the
 *  starting element if no scrolling ancestor exists (fallback to the
 *  component's own bounds). */
function findScrollParent(start: HTMLElement): HTMLElement {
  let node: HTMLElement | null = start;
  while (node) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    const isScrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    // Ignore ancestors that declare scrollability but don't actually have
    // scroll height (e.g. an overflow:auto container that always fits its
    // content). Otherwise we'd incorrectly pick a sibling that never scrolls.
    if (isScrollable && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
    node = node.parentElement;
  }
  return start;
}

type ChatTranslate = (key: string, options?: Record<string, unknown>) => string;

function sdkAgentsProviderLabel(t: ChatTranslate, row: Pick<SdkSubagentStatusRow | SdkSubagentDiagnostic, 'provider'>): string {
  switch (row.provider) {
    case SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK:
      return t('chat.sdk_agents_provider_claude');
    case SDK_SUBAGENT_PROVIDERS.CODEX_SDK:
      return t('chat.sdk_agents_provider_codex');
    case SDK_SUBAGENT_PROVIDERS.QWEN:
      return t('chat.sdk_agents_provider_qwen');
    case SDK_SUBAGENT_PROVIDERS.GROK_SDK:
      return t('chat.sdk_agents_provider_grok');
    case SDK_SUBAGENT_PROVIDERS.AGY_SDK:
      return t('chat.sdk_agents_provider_agy');
    case SDK_SUBAGENT_PROVIDERS.MUSE_CODE_SDK:
      return t('chat.sdk_agents_provider_muse');
    default:
      return t('chat.sdk_agents_provider_unknown');
  }
}

function sdkAgentsTaskKindLabel(t: ChatTranslate, row: SdkSubagentStatusRow): string {
  if (row.taskType === SDK_SUBAGENT_TASK_TYPES.LOCAL_BASH) return t('chat.sdk_agents_task_bash');
  if (row.taskType === SDK_SUBAGENT_TASK_TYPES.LOCAL_AGENT || row.taskType === SDK_SUBAGENT_TASK_TYPES.AGENT) {
    return t('chat.sdk_agents_task_agent');
  }
  switch (row.providerKind) {
    case SDK_SUBAGENT_PROVIDER_KINDS.CODEX_RUNTIME_SHELL:
      return t('chat.sdk_agents_task_bash');
    case SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.CODEX_COLLAB_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.CODEX_RUNTIME_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.QWEN_RUNTIME_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.GROK_RUNTIME_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.AGY_RUNTIME_AGENT:
    case SDK_SUBAGENT_PROVIDER_KINDS.MUSE_RUNTIME_AGENT:
      return t('chat.sdk_agents_task_agent');
    default:
      return t('chat.sdk_agents_task_background');
  }
}

function sdkAgentsStatusLabel(t: ChatTranslate, status: SdkSubagentStatusRow['normalizedStatus'] | SdkSubagentDiagnostic['normalizedStatus']): string {
  switch (status) {
    case SDK_SUBAGENT_STATUS.PENDING:
      return t('chat.sdk_agents_status_pending');
    case SDK_SUBAGENT_STATUS.RUNNING:
      return t('chat.sdk_agents_status_running');
    case SDK_SUBAGENT_STATUS.COMPLETE:
      return t('chat.sdk_agents_status_complete');
    case SDK_SUBAGENT_STATUS.ERROR:
      return t('chat.sdk_agents_status_error');
    case SDK_SUBAGENT_STATUS.INTERRUPTED:
      return t('chat.sdk_agents_status_interrupted');
    case SDK_SUBAGENT_STATUS.STALE:
      return t('chat.sdk_agents_status_stale');
    case SDK_SUBAGENT_STATUS.UNKNOWN:
    default:
      return t('chat.sdk_agents_status_unknown');
  }
}

function sdkAgentsDiagnosticLabel(t: ChatTranslate, diagnostic: SdkSubagentDiagnostic): string {
  switch (diagnostic.diagnosticCode) {
    case SDK_SUBAGENT_DIAGNOSTIC.UNSUPPORTED_RUNTIME:
      return t('chat.sdk_agents_diagnostic_unsupported_runtime');
    case SDK_SUBAGENT_DIAGNOSTIC.UNKNOWN_RUNTIME_SUPPORT:
      return t('chat.sdk_agents_diagnostic_unknown_runtime_support');
    case SDK_SUBAGENT_DIAGNOSTIC.MALFORMED_PAYLOAD:
      return t('chat.sdk_agents_diagnostic_malformed_payload');
    case SDK_SUBAGENT_DIAGNOSTIC.MISSING_ID:
      return t('chat.sdk_agents_diagnostic_missing_id');
    case SDK_SUBAGENT_DIAGNOSTIC.UNKNOWN_STATE:
      return t('chat.sdk_agents_diagnostic_unknown_state');
    case SDK_SUBAGENT_DIAGNOSTIC.STALE_WITHOUT_TERMINAL:
      return t('chat.sdk_agents_diagnostic_stale_without_terminal');
    case SDK_SUBAGENT_DIAGNOSTIC.SNAPSHOT_ONLY:
      return t('chat.sdk_agents_diagnostic_snapshot_only');
    default:
      return t('chat.sdk_agents_diagnostic_generic');
  }
}

function sdkAgentsRowSummary(row: SdkSubagentStatusRow): string {
  return row.summary
    || row.agentName
    || row.childStatusSummary
    || row.rawStatus
    || row.agentPath
    || row.receiverThreadId
    || row.taskId
    || row.parentItemId
    || row.canonicalKey;
}

function sdkAgentsDiagnosticSummary(diagnostic: SdkSubagentDiagnostic): string | null {
  return diagnostic.summary || diagnostic.childStatusSummary || diagnostic.rawStatus || diagnostic.canonicalKey || null;
}

function sdkAgentsStatusClass(status: SdkSubagentStatusRow['normalizedStatus'] | SdkSubagentDiagnostic['normalizedStatus']): string {
  switch (status) {
    case SDK_SUBAGENT_STATUS.PENDING:
      return 'pending';
    case SDK_SUBAGENT_STATUS.RUNNING:
      return 'running';
    case SDK_SUBAGENT_STATUS.COMPLETE:
      return 'complete';
    case SDK_SUBAGENT_STATUS.ERROR:
      return 'error';
    case SDK_SUBAGENT_STATUS.INTERRUPTED:
      return 'interrupted';
    case SDK_SUBAGENT_STATUS.STALE:
      return 'stale';
    default:
      return 'unknown';
  }
}

function formatSdkAgentClockTime(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatSdkAgentDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatSdkAgentTokenCount(tokens: number): string {
  return new Intl.NumberFormat().format(Math.max(0, Math.floor(tokens)));
}

function SdkAgentsGlyph() {
  return (
    <svg
      class="chat-sdk-agents-glyph"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 7.5v3.2" />
      <path d="M7.7 14.2l2.8-2" />
      <path d="M16.3 14.2l-2.8-2" />
      <circle cx="12" cy="5.2" r="2.4" />
      <circle cx="5.8" cy="16" r="2.4" />
      <circle cx="18.2" cy="16" r="2.4" />
      <path d="M9.1 20.4h5.8" />
    </svg>
  );
}

function SdkAgentsPanel({
  rows,
  diagnostics,
  runningCount,
  now,
  onClose,
}: {
  rows: SdkSubagentStatusRow[];
  diagnostics: SdkSubagentDiagnostic[];
  runningCount: number;
  now: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const activeRows = rows.filter((row) => row.active);
  const terminalRows = rows.filter((row) => !row.active);
  return (
    <div class="chat-sdk-agents-panel" role="region" aria-label={t('chat.sdk_agents_panel_title')}>
      <div class="chat-sdk-agents-header">
        <div class="chat-sdk-agents-heading">
          <span class="chat-sdk-agents-title">{t('chat.sdk_agents_panel_title')}</span>
          <span class="chat-sdk-agents-subtitle">{t('chat.sdk_agents_running_count', { count: runningCount })}</span>
        </div>
        <button
          type="button"
          class="chat-sdk-agents-close"
          onClick={onClose}
          aria-label={t('chat.sdk_agents_close')}
          title={t('chat.sdk_agents_close')}
        >
          ×
        </button>
      </div>
      <div class="chat-sdk-agents-body">
        {/* No "Active" title — running agents are the panel's default; the
            header subtitle already shows the running count. Saves a row. */}
        {activeRows.length > 0 && (
          <section class="chat-sdk-agents-section" aria-label={t('chat.sdk_agents_active_section')}>
            {activeRows.map((row) => (
              <SdkAgentsRow key={row.canonicalKey} row={row} now={now} />
            ))}
          </section>
        )}
        {terminalRows.length > 0 && (
          <section class="chat-sdk-agents-section" aria-label={t('chat.sdk_agents_recent_section')}>
            <div class="chat-sdk-agents-section-title">{t('chat.sdk_agents_recent_section')}</div>
            {terminalRows.map((row) => (
              <SdkAgentsRow key={row.canonicalKey} row={row} now={now} />
            ))}
          </section>
        )}
        {diagnostics.length > 0 && (
          <section class="chat-sdk-agents-section" aria-label={t('chat.sdk_agents_diagnostics_section')}>
            <div class="chat-sdk-agents-section-title">{t('chat.sdk_agents_diagnostics_section')}</div>
            {diagnostics.map((diagnostic) => (
              <SdkAgentsDiagnosticRow key={diagnostic.id} diagnostic={diagnostic} />
            ))}
          </section>
        )}
      </div>
    </div>
  );
}

function SdkAgentsRow({ row, now }: { row: SdkSubagentStatusRow; now: number }) {
  const { t } = useTranslation();
  const statusClass = sdkAgentsStatusClass(row.normalizedStatus);
  const statusLabel = sdkAgentsStatusLabel(t, row.normalizedStatus);
  const summary = sdkAgentsRowSummary(row);
  const durationMs = row.active ? now - row.startTs : row.ts - row.startTs;
  return (
    <div class={`chat-sdk-agent-row ${row.active ? 'active' : 'terminal'} status-${statusClass}`}>
      <div class="chat-sdk-agent-row-top">
        <span class="chat-sdk-agent-provider">{sdkAgentsProviderLabel(t, row)}</span>
        <span class="chat-sdk-agent-task-kind">{sdkAgentsTaskKindLabel(t, row)}</span>
        <span class="chat-sdk-agent-status">{statusLabel}</span>
      </div>
      <div class="chat-sdk-agent-summary">{summary}</div>
      {/* Short stats flow inline and wrap (use the width) instead of one tall
          full-width row each. */}
      <div class="chat-sdk-agent-stats">
        {(row.agentPath || row.taskId || row.parentItemId) && (
          <div class="chat-sdk-agent-detail chat-sdk-agent-stat">
            <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_id')}</span>
            <span class="chat-sdk-agent-detail-value">{row.agentPath || row.taskId || row.parentItemId}</span>
          </div>
        )}
        {row.model && (
          <div class="chat-sdk-agent-detail chat-sdk-agent-stat">
            <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_model')}</span>
            <span class="chat-sdk-agent-detail-value">{row.model}</span>
          </div>
        )}
        <div class="chat-sdk-agent-detail chat-sdk-agent-stat">
          <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_started_at')}</span>
          <span class="chat-sdk-agent-detail-value">{formatSdkAgentClockTime(row.startTs)}</span>
        </div>
        <div class="chat-sdk-agent-detail chat-sdk-agent-stat">
          <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_duration')}</span>
          <span class="chat-sdk-agent-detail-value">{formatSdkAgentDuration(durationMs)}</span>
        </div>
        {typeof row.usageTotalTokens === 'number' && Number.isFinite(row.usageTotalTokens) && (
          <div class="chat-sdk-agent-detail chat-sdk-agent-stat">
            <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_tokens')}</span>
            <span class="chat-sdk-agent-detail-value">{formatSdkAgentTokenCount(row.usageTotalTokens)}</span>
          </div>
        )}
      </div>
      {row.description && (
        <div class="chat-sdk-agent-detail">
          <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_prompt')}</span>
          <span class="chat-sdk-agent-detail-value">{row.description}</span>
        </div>
      )}
      {row.output && row.terminal && (
        <div class="chat-sdk-agent-detail">
          <span class="chat-sdk-agent-detail-label">{t('chat.sdk_agents_result')}</span>
          <span class="chat-sdk-agent-detail-value">{row.output}</span>
        </div>
      )}
      <div class="chat-sdk-agent-meta">
        {row.active && typeof row.runningChildCount === 'number' && (
          <span>{t('chat.sdk_agents_running_children', { count: row.runningChildCount })}</span>
        )}
        {typeof row.receiverCount === 'number' && (
          <span>{t('chat.sdk_agents_receiver_count', { count: row.receiverCount })}</span>
        )}
      </div>
    </div>
  );
}

function SdkAgentsDiagnosticRow({ diagnostic }: { diagnostic: SdkSubagentDiagnostic }) {
  const { t } = useTranslation();
  const statusClass = sdkAgentsStatusClass(diagnostic.normalizedStatus);
  const summary = sdkAgentsDiagnosticSummary(diagnostic);
  return (
    <div class={`chat-sdk-agent-row diagnostic status-${statusClass}`}>
      <div class="chat-sdk-agent-row-top">
        <span class="chat-sdk-agent-provider">{sdkAgentsProviderLabel(t, diagnostic)}</span>
        <span class="chat-sdk-agent-status">{sdkAgentsDiagnosticLabel(t, diagnostic)}</span>
      </div>
      {summary && <div class="chat-sdk-agent-summary">{summary}</div>}
    </div>
  );
}

export function __computeVirtualChatRangeForTests(
  heights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 6,
): { start: number; end: number; totalHeight: number; topSpacer: number; bottomSpacer: number } {
  const offsets = new Array<number>(heights.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < heights.length; i += 1) offsets[i + 1] = offsets[i] + Math.max(1, heights[i] || 0);
  // A foreground restore can briefly retain the old scrollTop while the
  // cache-backed list is replaced with a shorter tail. Clamp before choosing
  // a range; otherwise start can equal length and the virtualizer renders only
  // spacers, producing the empty black chat region reported on iOS.
  const maxScrollTop = Math.max(0, offsets[heights.length] - Math.max(1, viewportHeight));
  const top = Math.min(maxScrollTop, Math.max(0, scrollTop));
  const bottom = top + Math.max(1, viewportHeight);
  let start = 0;
  while (start < heights.length && offsets[start + 1] < top) start += 1;
  let end = start;
  while (end < heights.length && offsets[end] < bottom) end += 1;
  const rangeStart = Math.max(0, start - overscan);
  const rangeEnd = Math.min(heights.length, end + overscan);
  return {
    start: rangeStart,
    end: rangeEnd,
    totalHeight: offsets[heights.length],
    topSpacer: offsets[rangeStart],
    bottomSpacer: Math.max(0, offsets[heights.length] - offsets[rangeEnd]),
  };
}

/** Return the measured/estimated scroll offset needed to reveal an item. */
export function __computeVirtualChatRevealScrollTopForTests(
  heights: readonly number[],
  index: number,
): number {
  const end = Math.max(0, Math.min(heights.length, Math.floor(index)));
  let offset = 0;
  for (let i = 0; i < end; i += 1) offset += Math.max(1, heights[i] ?? 72);
  return offset;
}

/** Tail size required to include an event-backed presentation item. */
export function __computeRevealRenderItemLimitForTests(
  items: ReadonlyArray<{
    key: string;
    event?: { eventId: string };
    eventIds?: readonly string[];
    toolEvents?: readonly { eventId: string }[];
    linkedEvents?: readonly { eventId: string }[];
  }>,
  eventId: string,
  currentLimit: number,
): number {
  return computeRevealRenderItemLimit(items, eventId, currentLimit);
}

interface VirtualizedViewItemsProps {
  items: ViewItem[];
  contentRevision?: string;
  scrollRef: { current: HTMLDivElement | null };
  enabled: boolean;
  /** False when the pane is hidden (e.g. keepAlive display:none); caps unmeasured render to a small tail window. */
  visible?: boolean;
  /** A pinned/search target that must be mounted before its caller locates it. */
  revealKey?: string;
  /**
   * Called after every commit / row measurement. The virtualizer only reports
   * that layout may have changed; ChatView remains the single owner of scroll
   * policy (re-pin a follower, re-align a reader's anchor row).
   */
  onMeasuredLayout?: (root: HTMLDivElement, wasAtBottom: boolean) => void;
  /**
   * Filled by the virtualizer: absorbs a layout shift ABOVE the reader into its top
   * offset (no scrollTop write) and returns the part it could not absorb (all of it
   * when the list is not virtualized). See `topOffsetStyle`.
   */
  absorbTopShiftRef?: { current: ((delta: number) => number) | null };
  /** After the idle reconcile moved content (ChatView re-records its reader anchor). */
  onTopOffsetReconciled?: () => void;
  /** Identity of the conversation shown; a change drops the recorded offset/anchor. */
  resetKey?: string;
  /** True while the viewport follows the tail: pin writes own scrollTop then, so the idle reconcile stands down. */
  isFollowing?: () => boolean;
  /** False while active touch or explicit user scroll intent forbids passive auto-pinning. */
  canPassivePin?: () => boolean;
  /** Notify parent before writing scrollTop so handleScroll treats it as programmatic. */
  onProgrammaticScroll?: (kind?: 'pin' | 'reader', expectedTop?: number) => void;
  /** Optional check to defer scrollTop writes while active touch or touch-scroll intent owns the scroller. */
  isTouchInteracting?: () => boolean;
  /** Optional check returning true while post-touchend momentum is still active. */
  isTouchMomentumActive?: () => boolean;
  /** Optional callback invoked when idle reconcile or scrollend finishes touch momentum. */
  onTouchMomentumEnd?: () => void;
  /** Optional fallback anchor lookup when prepending older items before viewportAnchorRef is populated. */
  onResolveReaderAnchor?: () => { id: string; visualTop: number } | null;
  /** Optional handle filled to materialize negative top bias when an upward wheel/scroll approaches scrollTop=0. */
  flushNegativeBiasRef?: { current: (() => void) | null };
  /** Called after virtual rows commit so observers can re-bind replaced DOM nodes. */
  onRowsRendered?: () => void;
  /** Optional ref filled with a fast scroll-position sync trigger when ChatView updates scrollTop programmatically. */
  syncScrollPositionRef?: { current: (() => void) | null };
  /** Flush any pending pre-frame layout adjustment (e.g. MutationObserver reader shift) before sampling DOM viewport anchors. */
  onBeforeViewportAnchorCapture?: () => void;
  /** Returns true while an explicit smooth locate scroll owns the scroller. */
  isLocateSmoothActive?: () => boolean;
  /** Preserve the hidden viewport/anchor snapshot across keep-alive tab switches. */
  preserveScrollOnReveal?: boolean;
  /** Filled with a reset hook for touch/momentum refs (e.g. long-press cancel / tab hide). */
  resetTouchStateRef?: { current: (() => void) | null };
  /** Filled with a read-only snapshot getter for logical load-older gating. */
  getScrollMetricsRef?: { current: (() => { bias: number; atTop: boolean }) | null };
  renderItem: (item: ViewItem) => h.JSX.Element;
}

/** How long the scroller must be still (no scroll events, no finger) before the
 * virtual list may move its content with a single compensated scrollTop write. */
const VIRTUAL_IDLE_RECONCILE_MS = 160;
/** Unmeasured rows are estimated below the measured mean on purpose: a low
 * estimate only hides content above the scroll origin (invisible, reconciled when
 * idle), a high one would show a blank gap. */
const VIRTUAL_ESTIMATE_FLOOR = 72;
const VIRTUAL_ESTIMATE_MEAN_FACTOR = 0.75;
const VIRTUAL_ESTIMATE_CEIL = 1200;
const VIRTUAL_ESTIMATE_MIN_SAMPLES = 6;

/**
 * Viewport virtualization for the chat list. Heights are measured after mount
 * and retained by stable item key; unknown rows use a conservative estimate.
 * The top/bottom spacers preserve the scroll range, while the parent ChatView
 * remains the owner of follow/anchor policy and therefore streaming and history
 * prepend semantics stay unchanged.
 */
function VirtualizedViewItems({ items, contentRevision, scrollRef, enabled, visible = true, revealKey, onMeasuredLayout, absorbTopShiftRef, onTopOffsetReconciled, resetKey, isFollowing, canPassivePin, onProgrammaticScroll, isTouchInteracting, isTouchMomentumActive, onTouchMomentumEnd, onResolveReaderAnchor, flushNegativeBiasRef, onRowsRendered, syncScrollPositionRef, onBeforeViewportAnchorCapture, isLocateSmoothActive, preserveScrollOnReveal = false, resetTouchStateRef, getScrollMetricsRef, renderItem }: VirtualizedViewItemsProps) {
  const heightsRef = useRef(new Map<string, number>());
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [scrollRenderVersion, setScrollRenderVersion] = useState(0);
  const scrollTopRef = useRef(0);
  const viewportRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const wasAtBottomRef = useRef(true);
  const wasVirtualizedRef = useRef(false);
  const itemKeysRef = useRef<ItemKeySnapshot | null>(null);
  const resumeSnapshotRef = useRef<{ scrollTop: number; atBottom: boolean } | null>(null);
  const visibilityHideSnapshotRef = useRef<VisibilityHideSnapshot | null>(null);
  const visiblePropRef = useRef(visible);
  visiblePropRef.current = visible;
  const preserveScrollOnRevealRef = useRef(preserveScrollOnReveal);
  preserveScrollOnRevealRef.current = preserveScrollOnReveal;
  const prevVisiblePropRef = useRef(visible);
  const [resumeGeneration, setResumeGeneration] = useState(0);
  // Height of a row nobody has measured yet. Starts at the floor and follows the
  // measured mean (re-derived each time the sample count doubles, so it does not
  // churn the offsets on every commit).
  const estimateRef = useRef(VIRTUAL_ESTIMATE_FLOOR);
  const measuredSumRef = useRef(0);
  const nextEstimateAtRef = useRef(VIRTUAL_ESTIMATE_MIN_SAMPLES);
  const getHeight = (item: ViewItem) => heightsRef.current.get(item.key) ?? estimateRef.current;
  // Layout shifts above the reader are absorbed here instead of by scrollTop: the
  // rendered top offset is `range.topSpacer + biasRef.current`.
  const biasRef = useRef(0);
  const topSpacerElRef = useRef<HTMLDivElement | null>(null);
  const topSpacerBaseRef = useRef(0);
  const atTopRef = useRef(false);
  const itemsLengthRef = useRef(items.length);
  itemsLengthRef.current = items.length;
  const collapsedDuringRoRef = useRef(false);
  const projectedBottomFromTopRef = useRef(false);
  const forceBottomProjectionRef = useRef(false);
  const lastDomMaxScrollTopRef = useRef(0);
  const suppressBottomProjectionForZeroScrollRef = useRef(false);
  const lastRenderScrollVersionRef = useRef(0);
  const lastRenderNonScrollKeyRef = useRef('');
  // Which mounted row sits at the viewport top, and where. The mounted range is
  // derived from THIS (DOM truth) rather than from scrollTop, so absorbing a layout
  // shift into `biasRef` can never move the range and flip a boundary row in and
  // out of the DOM (which would shift the layout again and loop).
  const viewportAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const viewportAnchorDirtyRef = useRef(false);
  const lastRenderedWindowRef = useRef<{
    start: number;
    end: number;
    topSpacer: number;
    bottomSpacer: number;
    bias: number;
    viewportHeight: number;
    heights: number[];
  } | null>(null);
  const resetKeyRef = useRef(resetKey);
  const touchingRef = useRef(false);
  const touchMomentumRef = useRef(false);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTopOffsetReconciledRef = useRef(onTopOffsetReconciled);
  onTopOffsetReconciledRef.current = onTopOffsetReconciled;
  const isFollowingRef = useRef(isFollowing);
  isFollowingRef.current = isFollowing;
  const canPassivePinRef = useRef(canPassivePin);
  canPassivePinRef.current = canPassivePin;
  const onProgrammaticScrollRef = useRef(onProgrammaticScroll);
  onProgrammaticScrollRef.current = onProgrammaticScroll;
  const onRowsRenderedRef = useRef(onRowsRendered);
  onRowsRenderedRef.current = onRowsRendered;
  const onBeforeViewportAnchorCaptureRef = useRef(onBeforeViewportAnchorCapture);
  onBeforeViewportAnchorCaptureRef.current = onBeforeViewportAnchorCapture;
  const isTouchInteractingRef = useRef(isTouchInteracting);
  isTouchInteractingRef.current = isTouchInteracting;
  const isTouchMomentumActiveRef = useRef(isTouchMomentumActive);
  isTouchMomentumActiveRef.current = isTouchMomentumActive;
  const onTouchMomentumEndRef = useRef(onTouchMomentumEnd);
  onTouchMomentumEndRef.current = onTouchMomentumEnd;
  const onResolveReaderAnchorRef = useRef(onResolveReaderAnchor);
  onResolveReaderAnchorRef.current = onResolveReaderAnchor;
  const isLocateSmoothActiveRef = useRef(isLocateSmoothActive);
  isLocateSmoothActiveRef.current = isLocateSmoothActive;
  const canPinWithoutUserControl = () => (
    (canPassivePinRef.current?.() ?? true)
    && !touchingRef.current
    && !touchMomentumRef.current
    && !isTouchInteractingRef.current?.()
    && !isTouchMomentumActiveRef.current?.()
    && !isLocateSmoothActiveRef.current?.()
  );
  const pendingPrependBiasRef = useRef(false);
  const lastHeadTrimPrevSnapshotRef = useRef<ItemKeySnapshot | null>(null);
  const preCommitClampInfoRef = useRef<{ preTop: number; domTopAfterCommit: number } | null>(null);
  const pendingBiasTargetTopRef = useRef<number | null>(null);

  const resetVirtualizerStateForScope = (resetScrollTop: boolean) => {
    resetKeyRef.current = resetKey;
    heightsRef.current.clear();
    measuredSumRef.current = 0;
    estimateRef.current = VIRTUAL_ESTIMATE_FLOOR;
    nextEstimateAtRef.current = VIRTUAL_ESTIMATE_MIN_SAMPLES;
    biasRef.current = 0;
    pendingPrependBiasRef.current = false;
    lastHeadTrimPrevSnapshotRef.current = null;
    preCommitClampInfoRef.current = null;
    pendingBiasTargetTopRef.current = null;
    viewportAnchorRef.current = null;
    viewportAnchorDirtyRef.current = false;
    lastRenderedWindowRef.current = null;
    itemKeysRef.current = null;
    resumeSnapshotRef.current = null;
    visibilityHideSnapshotRef.current = null;
    wasAtBottomRef.current = true;
    wasVirtualizedRef.current = false;
    collapsedDuringRoRef.current = false;
    projectedBottomFromTopRef.current = false;
    forceBottomProjectionRef.current = false;
    lastDomMaxScrollTopRef.current = 0;
    suppressBottomProjectionForZeroScrollRef.current = false;
    lastCommitSignatureRef.current = '';
    lastExternalSignatureRef.current = '';
    if (resetScrollTop) scrollTopRef.current = 0;
  };

  const computeIsFollowingOrNearBottom = (root: HTMLElement) => (
    isFollowingRef.current
      ? Boolean(isFollowingRef.current())
      : root.scrollHeight - root.scrollTop - root.clientHeight < 24
  );
  const readEffectiveFollowing = () => (
    isFollowingRef.current ? Boolean(isFollowingRef.current()) : wasAtBottomRef.current
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const root = scrollRef.current;
    if (!root) return undefined;
    if (readEffectiveFollowing() && (canPassivePinRef.current?.() ?? true) && root.scrollTop === 0 && root.scrollHeight > root.clientHeight) {
      onProgrammaticScrollRef.current?.();
      root.scrollTop = root.scrollHeight;
      wasAtBottomRef.current = true;
    }
    scrollTopRef.current = root.scrollTop;
    viewportRef.current = root.clientHeight;
    setLayoutVersion((v) => v + 1);
    const onScroll = () => {
      if (!visiblePropRef.current || root.clientHeight <= 0) return;
      if (Math.abs(root.scrollTop - scrollTopRef.current) > 1) {
        absorbPassCountRef.current = 0;
      }
      if (touchingRef.current) {
        touchMomentumRef.current = true;
      }
      scrollTopRef.current = root.scrollTop;
      viewportRef.current = root.clientHeight;
      const following = Boolean(isFollowingRef.current?.());
      wasAtBottomRef.current = computeIsFollowingOrNearBottom(root);
      if (following) {
        viewportAnchorRef.current = null;
        viewportAnchorDirtyRef.current = false;
      } else {
        viewportAnchorDirtyRef.current = true;
        if (
          !touchingRef.current
          && !touchMomentumRef.current
          && !isTouchInteractingRef.current?.()
          && !isTouchMomentumActiveRef.current?.()
          && root.scrollTop <= 16
          && biasRef.current < 0
          && topSpacerBaseRef.current > 0
        ) {
          flushNegativeTopBias(root);
        }
      }
      scheduleIdleReconcile();
      if (itemsLengthRef.current <= 24 && viewportRef.current > 0 && topSpacerElRef.current) {
        return;
      }
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const prev = lastRenderedWindowRef.current;
        if (
          prev
          && prev.viewportHeight === viewportRef.current
          && prev.bias === biasRef.current
        ) {
          const nextRange = __computeVirtualChatRangeForTests(
            prev.heights,
            scrollTopRef.current - biasRef.current,
            viewportRef.current,
          );
          if (
            nextRange.start === prev.start
            && nextRange.end === prev.end
            && nextRange.topSpacer === prev.topSpacer
            && nextRange.bottomSpacer === prev.bottomSpacer
          ) {
            // Keep viewportAnchorDirtyRef=true without scanning the DOM: render ignores
            // dirty anchors and falls back to fresh scrollTopRef - biasRef, while idle
            // reconciliation captures the exact DOM anchor once scrolling settles.
            return;
          }
        }
        if (viewportAnchorDirtyRef.current && !isFollowingRef.current?.()) {
          onBeforeViewportAnchorCaptureRef.current?.();
          if (viewportAnchorDirtyRef.current && !isFollowingRef.current?.()) {
            viewportAnchorDirtyRef.current = false;
            captureViewportAnchor();
          }
        }
        setScrollRenderVersion((v) => v + 1);
      });
    };
    const onTouchStart = () => {
      touchingRef.current = true;
    };
    const onTouchEnd = () => {
      touchingRef.current = false;
      scheduleIdleReconcile();
    };
    const onWheel = () => {
      if (!touchingRef.current) {
        touchMomentumRef.current = false;
      }
    };
    const onScrollEnd = () => {
      if (touchingRef.current) return;
      touchMomentumRef.current = false;
      onTouchMomentumEndRef.current?.();
      if (biasRef.current !== 0 && !isFollowingRef.current?.()) {
        if (idleTimerRef.current !== null) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
        reconcileIdle();
      }
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchend', onTouchEnd, { passive: true });
    root.addEventListener('touchcancel', onTouchEnd, { passive: true });
    root.addEventListener('wheel', onWheel, { passive: true });
    root.addEventListener('scrollend', onScrollEnd, { passive: true });
    return () => {
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', onTouchEnd);
      root.removeEventListener('wheel', onWheel);
      root.removeEventListener('scrollend', onScrollEnd);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
      touchingRef.current = false;
      touchMomentumRef.current = false;
    };
  }, [enabled, scrollRef]);

  const captureViewportAnchor = (shiftDelta = 0) => {
    viewportAnchorDirtyRef.current = false;
    const root = scrollRef.current;
    if (!root || !visiblePropRef.current || root.clientHeight <= 0) return;
    const rectScale = getDomRectToLayoutScale(root);
    const rootTop = root.getBoundingClientRect().top;
    viewportAnchorRef.current = null;
    for (const node of root.querySelectorAll<HTMLElement>('[data-virtual-key]')) {
      const rect = node.getBoundingClientRect();
      if ((rect.bottom - rootTop) / rectScale - shiftDelta <= 1) continue;
      const key = node.dataset.virtualKey;
      if (key) viewportAnchorRef.current = { key, top: (rect.top - rootTop) / rectScale - shiftDelta };
      break;
    }
  };

  const patchTopSpacer = (x: number) => {
    const el = topSpacerElRef.current;
    if (!el) return;
    const style = topOffsetStyle(x);
    el.style.height = `${style.height}px`;
    el.style.marginTop = `${style.marginTop}px`;
  };
  const flushNegativeTopBias = (root: HTMLDivElement): boolean => {
    if (!visiblePropRef.current || root.clientHeight <= 0 || biasRef.current >= 0) {
      if (biasRef.current >= 0) pendingPrependBiasRef.current = false;
      return false;
    }
    const scrollTopDelta = -biasRef.current;
    const nextX = topSpacerBaseRef.current;
    const expectedTop = root.scrollTop + scrollTopDelta;
    biasRef.current = 0;
    pendingPrependBiasRef.current = false;
    patchTopSpacer(nextX);
    onProgrammaticScrollRef.current?.('reader', expectedTop);
    root.scrollTop = expectedTop;
    scrollTopRef.current = root.scrollTop;
    captureViewportAnchor();
    setLayoutVersion((v) => v + 1);
    onTopOffsetReconciledRef.current?.();
    return true;
  };
  // A shift the top offset absorbed can leave content above the scroll origin (or a
  // gap above the first row). Once the viewport is idle - no finger, no scroll event
  // for a moment, so there is no momentum to cancel - move it back with ONE write
  // that is exactly compensated in the same task, so nothing moves on screen.
  const reconcileIdle = () => {
    idleTimerRef.current = null;
    const root = scrollRef.current;
    if (!root || !visiblePropRef.current || root.clientHeight <= 0) return;
    if (touchingRef.current || isTouchInteractingRef.current?.()) { scheduleIdleReconcile(); return; }
    touchMomentumRef.current = false;
    onTouchMomentumEndRef.current?.();
    // A follower's scrollTop belongs to the pin (rows keep growing at the tail); clear
    // any leftover reader bias so following never renders with a stale offset.
    if (isFollowingRef.current?.()) {
      pendingPrependBiasRef.current = false;
      if (biasRef.current !== 0) {
        biasRef.current = 0;
        patchTopSpacer(topSpacerBaseRef.current);
        setLayoutVersion((v) => v + 1);
      }
      return;
    }
    if ((pendingPrependBiasRef.current || biasRef.current < 0) && flushNegativeTopBias(root)) {
      return;
    }
    const x = topSpacerBaseRef.current + biasRef.current;
    const result = reconcileTopOffset(x, atTopRef.current, root.scrollTop)
      ?? computeBlankTopGapRecovery({
        x,
        atTop: atTopRef.current,
        scrollTop: root.scrollTop,
        clientHeight: root.clientHeight,
      });
    if (!result) {
      // Repair imperative style desync (e.g. Preact skipped resetting height after biasRef cleared to 0).
      const spacerEl = topSpacerElRef.current;
      if (spacerEl) {
        const expected = topOffsetStyle(x);
        const domHeight = Number.parseFloat(spacerEl.style.height || '0') || 0;
        const domMarginTop = Number.parseFloat(spacerEl.style.marginTop || '0') || 0;
        if (domHeight !== expected.height || domMarginTop !== expected.marginTop) {
          patchTopSpacer(x);
          captureViewportAnchor();
          onTopOffsetReconciledRef.current?.();
          return;
        }
      }
      if (viewportAnchorDirtyRef.current && !isFollowingRef.current?.()) {
        captureViewportAnchor();
      }
      return;
    }
    biasRef.current += result.x - x;
    patchTopSpacer(result.x);
    if (result.scrollTopDelta !== 0) {
      onProgrammaticScrollRef.current?.('reader', root.scrollTop + result.scrollTopDelta);
      root.scrollTop += result.scrollTopDelta;
    }
    scrollTopRef.current = root.scrollTop;
    captureViewportAnchor();
    setLayoutVersion((v) => v + 1);
    onTopOffsetReconciledRef.current?.();
  };
  const scheduleIdleReconcile = () => {
    if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(reconcileIdle, VIRTUAL_IDLE_RECONCILE_MS);
  };

  useEffect(() => {
    if (!flushNegativeBiasRef || !enabled) return undefined;
    flushNegativeBiasRef.current = () => {
      const root = scrollRef.current;
      if (!root || touchingRef.current || touchMomentumRef.current || isTouchInteractingRef.current?.() || isTouchMomentumActiveRef.current?.()) return;
      if (isFollowingRef.current?.()) return;
      if (root.scrollTop <= 16 && biasRef.current < 0 && topSpacerBaseRef.current > 0) {
        flushNegativeTopBias(root);
      }
    };
    return () => { flushNegativeBiasRef.current = null; };
  }, [enabled, flushNegativeBiasRef, scrollRef]);

  useEffect(() => {
    if (!resetTouchStateRef) return undefined;
    resetTouchStateRef.current = () => {
      touchingRef.current = false;
      touchMomentumRef.current = false;
    };
    return () => { resetTouchStateRef.current = null; };
  }, [resetTouchStateRef]);

  useEffect(() => {
    if (!getScrollMetricsRef) return undefined;
    getScrollMetricsRef.current = () => ({ bias: biasRef.current, atTop: atTopRef.current });
    return () => { getScrollMetricsRef.current = null; };
  }, [getScrollMetricsRef]);

  useEffect(() => {
    if (!syncScrollPositionRef || !enabled) return undefined;
    syncScrollPositionRef.current = () => {
      const root = scrollRef.current;
      if (!root || !visiblePropRef.current || root.clientHeight <= 0) return;
      const nextWasAtBottom = computeIsFollowingOrNearBottom(root);
      const moved = (
        Math.abs(root.scrollTop - scrollTopRef.current) > 1
        || Math.abs(root.clientHeight - viewportRef.current) > 1
      );
      scrollTopRef.current = root.scrollTop;
      viewportRef.current = root.clientHeight;
      wasAtBottomRef.current = nextWasAtBottom;
      if (moved) {
        if (!isFollowingRef.current?.()) {
          // Programmatic reader scroll moves invalidate any stale anchor captured before reveal/restore.
          viewportAnchorRef.current = null;
          viewportAnchorDirtyRef.current = true;
        }
        setScrollRenderVersion((v) => v + 1);
      }
    };
    return () => { syncScrollPositionRef.current = null; };
  }, [enabled, scrollRef, syncScrollPositionRef]);

  useEffect(() => {
    if (!absorbTopShiftRef || !enabled) return undefined;
    absorbTopShiftRef.current = (delta: number) => {
      if (!topSpacerElRef.current) return delta;
      const touchOrMomentumActive = (
        touchingRef.current
        || touchMomentumRef.current
        || Boolean(isTouchInteractingRef.current?.())
        || Boolean(isTouchMomentumActiveRef.current?.())
      );
      if (itemsLengthRef.current <= 24 && !touchOrMomentumActive) {
        // On non-touch short lists, apply the single exact reader-anchor scrollTop write immediately.
        return delta;
      }
      if (absorbPassCountRef.current >= MAX_VIRTUAL_ABSORB_PASSES) {
        return touchOrMomentumActive ? 0 : delta;
      }
      if (viewportAnchorDirtyRef.current && !isFollowingRef.current?.() && itemsLengthRef.current > 24) {
        captureViewportAnchor(delta);
      }
      absorbPassCountRef.current += 1;
      biasRef.current -= delta;
      patchTopSpacer(topSpacerBaseRef.current + biasRef.current);
      scheduleIdleReconcile();
      if (inSyncLayoutEffectRef.current) {
        didAbsorbThisPassRef.current = true;
      } else {
        setLayoutVersion((v) => v + 1);
      }
      return 0;
    };
    return () => { absorbTopShiftRef.current = null; };
  }, [enabled, absorbTopShiftRef]);

  // iOS may reset the nested scrollTop while the WebView is backgrounded,
  // without a useful scroll event when it becomes visible again. Capture the
  // logical position before hiding and reconcile it on pageshow/visibility
  // resume, rather than letting the old virtual range point at empty space.
  useEffect(() => {
    if (!enabled) return undefined;
    let lastResumeAt = 0;
    let cancelPendingResume: (() => void) | null = null;
    const capture = () => {
      if (document.visibilityState !== 'hidden') return;
      cancelPendingResume?.();
      cancelPendingResume = null;
      resumeSnapshotRef.current = {
        scrollTop: scrollTopRef.current,
        atBottom: readEffectiveFollowing() || wasAtBottomRef.current,
      };
    };
    const resume = (ev?: Event) => {
      if (document.visibilityState === 'hidden') return;
      // Ignore non-persisted initial pageshow when we never captured a hidden snapshot.
      if (ev && ev.type === 'pageshow' && 'persisted' in ev && !(ev as PageTransitionEvent).persisted && !resumeSnapshotRef.current) {
        return;
      }
      // Coalesce duplicate visible/pageshow triggers in the same visible cycle without
      // consuming the throttle timestamp until setResumeGeneration actually commits.
      const root = scrollRef.current;
      const effectiveTopOffset = topSpacerBaseRef.current + biasRef.current;
      const followCanPin = readEffectiveFollowing() && canPinWithoutUserControl();
      const viewportInTopSpacer = Boolean(
        root
        && root.clientHeight > 0
        && effectiveTopOffset > 0
        && (root.scrollTop <= 1 || root.scrollTop + root.clientHeight <= effectiveTopOffset + 1),
      );
      const followLagging = Boolean(
        root
        && followCanPin
        && isFollowingViewportLagging(root.scrollHeight, root.scrollTop, root.clientHeight, 2),
      );
      if (viewportInTopSpacer || followLagging) {
        cancelPendingResume?.();
        cancelPendingResume = null;
        if (followCanPin && root && root.scrollHeight > root.clientHeight) {
          onProgrammaticScrollRef.current?.('pin');
          root.scrollTop = root.scrollHeight;
          onProgrammaticScrollRef.current?.('pin', root.scrollTop);
          scrollTopRef.current = root.scrollTop;
          wasAtBottomRef.current = true;
        }
        lastResumeAt = Date.now();
        setResumeGeneration((generation) => generation + 1);
        return;
      }
      if (cancelPendingResume !== null) return;
      const now = Date.now();
      if (now - lastResumeAt < WEB_UNLOCK_COALESCE_MS) return;
      if (!resumeSnapshotRef.current) {
        if (root) resumeSnapshotRef.current = {
          scrollTop: scrollTopRef.current,
          atBottom: readEffectiveFollowing() || wasAtBottomRef.current,
        };
      }
      cancelPendingResume = scheduleAfterForegroundPaint(() => {
        cancelPendingResume = null;
        lastResumeAt = Date.now();
        setResumeGeneration((generation) => generation + 1);
      });
    };
    document.addEventListener('visibilitychange', capture);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      cancelPendingResume?.();
      cancelPendingResume = null;
      document.removeEventListener('visibilitychange', capture);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [enabled, scrollRef]);

  // Resume/cache replay can replace the children without dispatching a scroll
  // event. Reconcile the real viewport before the next paint: keep a viewer
  // who was following at the bottom, and clamp an old offset if the restored
  // content became shorter. This prevents a stale high scrollTop from making
  // the computed virtual range empty while preserving readers' numeric anchor.
  useLayoutEffect(() => {
    if (!enabled) return;
    const root = scrollRef.current;
    if (!root) return;
    const scopeChanged = resetKeyRef.current !== resetKey;
    if (scopeChanged) {
      resetVirtualizerStateForScope(false);
    }
    const hideSnapshot = preserveScrollOnRevealRef.current ? visibilityHideSnapshotRef.current : null;
    if (!visible) {
      if (!preserveScrollOnRevealRef.current) {
        visibilityHideSnapshotRef.current = null;
      }
      return;
    }
    const becameMeasurable = root.clientHeight > 0 && (viewportRef.current <= 0 || lastCommitClientHeightRef.current <= 0);
    if (!scopeChanged && !becameMeasurable && !hideSnapshot && itemKeysUnchanged(itemKeysRef.current, resumeGeneration, items)) return;
    itemKeysRef.current = snapshotItemKeys(resumeGeneration, items);
    const maxScrollTop = Math.max(0, root.scrollHeight - root.clientHeight);
    const resumeSnapshot = resumeSnapshotRef.current;
    const activeSnapshot = resumeSnapshot ?? hideSnapshot;
    const allowPassivePin = canPinWithoutUserControl();
    if (scopeChanged || becameMeasurable || root.scrollTop > 0 || activeSnapshot) {
      suppressBottomProjectionForZeroScrollRef.current = false;
    }
    if (scopeChanged) {
      onProgrammaticScrollRef.current?.();
      root.scrollTop = root.scrollHeight;
      wasAtBottomRef.current = true;
      biasRef.current = 0;
    } else if (activeSnapshot?.atBottom || (!activeSnapshot && readEffectiveFollowing())) {
      if (allowPassivePin) {
        onProgrammaticScrollRef.current?.();
        root.scrollTop = root.scrollHeight;
        wasAtBottomRef.current = true;
        if (isFollowingRef.current?.()) biasRef.current = 0;
      } else {
        wasAtBottomRef.current = computeIsFollowingOrNearBottom(root);
        scrollTopRef.current = root.scrollTop;
      }
    } else {
      if (activeSnapshot) {
        if (hideSnapshot && !resumeSnapshot) {
          biasRef.current = hideSnapshot.bias;
        }
        const preferredTop = activeSnapshot.scrollTop;
        if (preferredTop > maxScrollTop && !touchingRef.current && allowPassivePin) {
          onProgrammaticScrollRef.current?.('reader', maxScrollTop);
          root.scrollTop = maxScrollTop;
        } else if (Math.abs(root.scrollTop - preferredTop) > 1 && allowPassivePin) {
          onProgrammaticScrollRef.current?.('reader', preferredTop);
          root.scrollTop = preferredTop;
        } else if (!allowPassivePin) {
          scrollTopRef.current = root.scrollTop;
        }
        if (biasRef.current < 0) {
          scheduleIdleReconcile();
        }
      } else {
        // Only record a real browser clamp observed right after DOM commit (and never during touch/locate).
        const touchActive = (
          touchingRef.current
          || touchMomentumRef.current
          || Boolean(isTouchInteractingRef.current?.())
          || Boolean(isTouchMomentumActiveRef.current?.())
        );
        preCommitClampInfoRef.current = (
          !touchActive
          && !isLocateSmoothActiveRef.current?.()
          && root.scrollTop < scrollTopRef.current - 0.5
          && maxScrollTop < scrollTopRef.current - 0.5
          && Math.abs(root.scrollTop - maxScrollTop) <= 1
        )
          ? { preTop: scrollTopRef.current, domTopAfterCommit: root.scrollTop }
          : null;
      }
    }
    const prevAnchor = viewportAnchorRef.current;
    const restoredAnchor = (!resumeSnapshot && hideSnapshot && hideSnapshot.anchorKey !== null && hideSnapshot.anchorTop !== null)
      ? { key: hideSnapshot.anchorKey, top: hideSnapshot.anchorTop }
      : prevAnchor;
    resumeSnapshotRef.current = null;
    visibilityHideSnapshotRef.current = null;
    viewportAnchorRef.current = (!scopeChanged && !resumeSnapshot && !readEffectiveFollowing() && restoredAnchor && items.some((i) => i.key === restoredAnchor.key))
      ? restoredAnchor
      : null;
    scrollTopRef.current = root.scrollTop;
    viewportRef.current = root.clientHeight;
    wasAtBottomRef.current = computeIsFollowingOrNearBottom(root);
    setLayoutVersion((version) => version + 1);
  }, [enabled, items, scrollRef, resumeGeneration, resetKey, visible]);

  // Pin/search navigation can target an item outside the mounted overscan
  // range. Move the real scroll viewport to its measured offset first; the
  // next render then mounts the target and the existing locator can highlight
  // it without rendering the entire history.
  useEffect(() => {
    if (!enabled || !revealKey) return undefined;
    const root = scrollRef.current;
    const index = items.findIndex((item) => (
      item.key === revealKey || item.event?.eventId === revealKey || item.eventIds?.includes(revealKey)
    ));
    if (!root || index < 0) return undefined;
    const heights = items.map(getHeight);
    const targetTop = __computeVirtualChatRevealScrollTopForTests(heights, index) + biasRef.current;
    if (Math.abs(root.scrollTop - targetTop) > 1) root.scrollTop = targetTop;
    scrollTopRef.current = targetTop;
    viewportAnchorRef.current = null;
    setLayoutVersion((v) => v + 1);
    return undefined;
  }, [enabled, revealKey, items, scrollRef]);

  // One measurement rule for both the synchronous post-commit pass and the
  // ResizeObserver, so they can never disagree (a disagreement would make every
  // render flip a row between two heights). Reports whether any row changed;
  // ChatView (the single scroll owner) decides what to do about the viewport.
  const commitMeasuredRows = (nodes: Iterable<HTMLElement>): boolean => {
    let changed = false;
    const root = scrollRef.current;
    const nodeList = Array.isArray(nodes) ? nodes : Array.from(nodes);
    const rectScale = getDomRectToLayoutScale(root, nodeList);
    for (const node of nodeList) {
      const key = node.dataset.virtualKey;
      if (!key) continue;
      // A ResizeObserver also reports rows that were just unmounted (their box
      // collapses to 0x0). Measuring a detached node would overwrite the row's
      // real height with the 1px floor, so its spacer share would vanish and the
      // list below would jump by the whole row every time it left the window.
      if (!node.isConnected) continue;
      const height = Math.max(1, Math.ceil(node.getBoundingClientRect().height / rectScale));
      const known = heightsRef.current.get(key);
      if (known === height) continue;
      // First sight of a row is recorded (it feeds the estimate) even when it happens
      // to match the estimate; only a real difference is a layout change.
      if ((known ?? estimateRef.current) !== height) changed = true;
      heightsRef.current.set(key, height);
      measuredSumRef.current += height - (known ?? 0);
    }
    if (readEffectiveFollowing() && heightsRef.current.size >= nextEstimateAtRef.current) {
      nextEstimateAtRef.current = heightsRef.current.size * 2;
      const mean = measuredSumRef.current / heightsRef.current.size;
      const next = Math.min(VIRTUAL_ESTIMATE_CEIL, Math.max(VIRTUAL_ESTIMATE_FLOOR, Math.round(mean * VIRTUAL_ESTIMATE_MEAN_FACTOR)));
      if (next !== estimateRef.current) {
        estimateRef.current = next;
        forceBottomProjectionRef.current = true;
        changed = true;
      }
    }
    return changed;
  };

  // Post-commit, PRE-PAINT pass. A commit can change the scroll range without
  // any ResizeObserver delivery yet (new/streaming rows, a range swap that
  // trades estimated spacer heights for measured rows). Measuring the mounted
  // rows here - and re-pinning a pinned viewport in the same task, after the
  // layout that the commit produced - means the browser never paints the
  // stale range. The previous flow measured in a ResizeObserver AFTER the
  // paint, re-rendered in a later task and never re-pinned after that render:
  // that frame showed a 15-42px gap/reverse jump.
  const lastCommitSignatureRef = useRef('');
  const lastExternalSignatureRef = useRef('');
  const lastCommitClientHeightRef = useRef(0);
  const syncLayoutPassCountRef = useRef(0);
  const offscreenRecoveryPassRef = useRef(0);
  const rafRetryCountRef = useRef(0);
  const resizeObserverPassCountRef = useRef(0);
  const roOffscreenRecoveryPassRef = useRef(0);
  const absorbPassCountRef = useRef(0);
  const inSyncLayoutEffectRef = useRef(false);
  const didAbsorbThisPassRef = useRef(false);
  const pendingLayoutRafRef = useRef<number | null>(null);
  const MAX_VIRTUAL_SYNC_LAYOUT_PASSES = 3;
  const MAX_VIRTUAL_OFFSCREEN_RECOVERY_PASSES = 2;
  const MAX_VIRTUAL_LAYOUT_RAF_RETRIES = 2;
  const MAX_VIRTUAL_RESIZE_OBSERVER_PASSES = 6;
  const MAX_VIRTUAL_ABSORB_PASSES = 6;
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedNodesRef = useRef<Set<HTMLElement>>(new Set());
  const latestLayoutHandlersRef = useRef({
    commitMeasuredRows,
    captureViewportAnchor,
    onMeasuredLayout,
  });
  latestLayoutHandlersRef.current = {
    commitMeasuredRows,
    captureViewportAnchor,
    onMeasuredLayout,
  };

  const [scaleGeneration, setScaleGeneration] = useState(0);
  const pendingScaleAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const pendingScaleFollowPinRef = useRef(false);

  useEffect(() => {
    if (!enabled) return undefined;
    const onScaleChange = () => {
      if (idleTimerRef.current !== null) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (pendingLayoutRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingLayoutRafRef.current);
        pendingLayoutRafRef.current = null;
      }
      const following = readEffectiveFollowing();
      onProgrammaticScrollRef.current?.();
      if (following) {
        viewportAnchorRef.current = null;
        pendingScaleAnchorRef.current = null;
        pendingScaleFollowPinRef.current = true;
        wasAtBottomRef.current = true;
      } else {
        if (viewportAnchorDirtyRef.current || !viewportAnchorRef.current) captureViewportAnchor();
        const savedAnchor = viewportAnchorRef.current;
        pendingScaleAnchorRef.current = savedAnchor;
        pendingScaleFollowPinRef.current = false;
        wasAtBottomRef.current = false;
      }
      heightsRef.current.clear();
      measuredSumRef.current = 0;
      estimateRef.current = VIRTUAL_ESTIMATE_FLOOR;
      nextEstimateAtRef.current = VIRTUAL_ESTIMATE_MIN_SAMPLES;
      biasRef.current = 0;
      syncLayoutPassCountRef.current = 0;
      offscreenRecoveryPassRef.current = 0;
      rafRetryCountRef.current = 0;
      resizeObserverPassCountRef.current = 0;
      roOffscreenRecoveryPassRef.current = 0;
      absorbPassCountRef.current = 0;
      setScaleGeneration((g) => g + 1);
    };
    window.addEventListener(UI_SCALE_EVENT, onScaleChange);
    return () => {
      window.removeEventListener(UI_SCALE_EVENT, onScaleChange);
      if (pendingLayoutRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingLayoutRafRef.current);
        pendingLayoutRafRef.current = null;
      }
    };
  }, [enabled]);

  useLayoutEffect(() => {
    if (!enabled) {
      syncLayoutPassCountRef.current = 0;
      offscreenRecoveryPassRef.current = 0;
      rafRetryCountRef.current = 0;
      resizeObserverPassCountRef.current = 0;
      roOffscreenRecoveryPassRef.current = 0;
      absorbPassCountRef.current = 0;
      lastExternalSignatureRef.current = '';
      forceBottomProjectionRef.current = false;
      lastDomMaxScrollTopRef.current = 0;
      if (pendingLayoutRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingLayoutRafRef.current);
        pendingLayoutRafRef.current = null;
      }
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const clientHeight = root.clientHeight;
    const clientWidth = root.clientWidth;
    const externalSignature = `${items.length}:${items[0]?.key ?? ''}:${items[items.length - 1]?.key ?? ''}:${clientHeight}:${clientWidth}:${scaleGeneration}:${resetKey ?? ''}:${resumeGeneration}:${revealKey ?? ''}:${contentRevision ?? ''}`;
    if (externalSignature !== lastExternalSignatureRef.current) {
      lastExternalSignatureRef.current = externalSignature;
      syncLayoutPassCountRef.current = 0;
      offscreenRecoveryPassRef.current = 0;
      rafRetryCountRef.current = 0;
      resizeObserverPassCountRef.current = 0;
      roOffscreenRecoveryPassRef.current = 0;
      absorbPassCountRef.current = 0;
    }
    const isDocumentHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    // Hidden/collapsed panes report 0px row rects, which commitMeasuredRows would
    // clamp to 1px and poison already-measured heights when returning from background.
    // Still allow the very first unmeasured commit when visible so an initial layout
    // establishes its baseline signature before any non-rendered update arrives.
    if (isDocumentHidden || (clientHeight <= 0 && (lastCommitClientHeightRef.current > 0 || heightsRef.current.size > 0))) {
      if (clientHeight <= 0) {
        if (preserveScrollOnRevealRef.current && !visibilityHideSnapshotRef.current && (scrollTopRef.current > 0 || wasAtBottomRef.current || biasRef.current !== 0 || viewportAnchorRef.current !== null)) {
          visibilityHideSnapshotRef.current = {
            scrollTop: scrollTopRef.current,
            atBottom: readEffectiveFollowing() || wasAtBottomRef.current,
            anchorKey: viewportAnchorRef.current?.key ?? null,
            anchorTop: viewportAnchorRef.current?.top ?? null,
            bias: biasRef.current,
            wasVirtualized: wasVirtualizedRef.current,
          };
        }
        touchingRef.current = false;
        touchMomentumRef.current = false;
        if (idleTimerRef.current !== null) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        lastCommitClientHeightRef.current = 0;
        collapsedDuringRoRef.current = true;
        projectedBottomFromTopRef.current = false;
        forceBottomProjectionRef.current = false;
        lastDomMaxScrollTopRef.current = 0;
        suppressBottomProjectionForZeroScrollRef.current = false;
      }
      return;
    }
    collapsedDuringRoRef.current = false;
    const wasAtBottom = wasAtBottomRef.current;
    const changed = commitMeasuredRows(root.querySelectorAll<HTMLElement>('[data-virtual-key]'));
    // Only a commit that can have changed the scroll range acts: a row height
    // changed, the row set changed (first/last key, length), the viewport itself
    // resized (or became measurable again after display:none -> visible), a bottom
    // projection needs scrollTop pinned synchronously, or this render was our own
    // layout re-render. A pure scroll commit above y=0 leaves the viewport alone.
    const prevCommitClientHeight = lastCommitClientHeightRef.current;
    const prevViewport = viewportRef.current;
    const viewportBecameMeasurable = clientHeight > 0 && (prevViewport <= 0 || prevCommitClientHeight <= 0);
    const viewportResized = prevCommitClientHeight > 0 && clientHeight !== prevCommitClientHeight;
    if (clientHeight > 0 && viewportRef.current !== clientHeight) {
      viewportRef.current = clientHeight;
      suppressBottomProjectionForZeroScrollRef.current = false;
    }
    if (root.scrollTop > 0) {
      suppressBottomProjectionForZeroScrollRef.current = false;
    }
    lastCommitClientHeightRef.current = clientHeight;
    const canPinNow = canPinWithoutUserControl();
    const effectiveTopOffset = topSpacerBaseRef.current + biasRef.current;
    const isMountedSliceOffscreen = () => {
      if (clientHeight <= 0 || !wasVirtualizedRef.current) return false;
      const offset = topSpacerBaseRef.current + biasRef.current;
      // Unmounted leading rows at scroll origin (including fractional Retina offsets)
      // or a topOffset covering the entire viewport are unconditionally blank/misaligned.
      // A small positive bias with topSpacerBase === 0 (rows [0..] already mounted) is an
      // intentional reader gap preserved by reconcileTopOffset.
      if (root.scrollTop <= 1 && topSpacerBaseRef.current > 0 && offset > 0) {
        return true;
      }
      if (isVirtualSliceCompletelyOffscreen({
        clientHeight,
        scrollTop: root.scrollTop,
        effectiveTopOffset: offset,
        firstRowTop: 0,
        lastRowBottom: clientHeight,
        hasMountedRows: false,
      })) {
        return true;
      }
      if (
        topSpacerBaseRef.current === 0
        && root.scrollTop <= 1
        && offset >= 0
        && offset < clientHeight
        && Math.abs(root.scrollTop - scrollTopRef.current) <= 1
      ) {
        return false;
      }
      if (root.scrollTop >= offset - 1 && Math.abs(root.scrollTop - scrollTopRef.current) <= 1) {
        return false;
      }
      const mountedNodes = root.querySelectorAll<HTMLElement>('[data-virtual-key]');
      if (mountedNodes.length === 0) return false;
      const rectScale = getDomRectToLayoutScale(root, mountedNodes);
      const rootTop = root.getBoundingClientRect().top;
      const firstTop = (mountedNodes[0].getBoundingClientRect().top - rootTop) / rectScale;
      const lastBottom = (mountedNodes[mountedNodes.length - 1].getBoundingClientRect().bottom - rootTop) / rectScale;
      // Ignore unmocked all-zero jsdom rects when the top spacer does not cover the viewport.
      const hasRealRect = firstTop !== 0 || lastBottom !== 0;
      return isVirtualSliceCompletelyOffscreen({
        clientHeight,
        scrollTop: root.scrollTop,
        effectiveTopOffset: offset,
        firstRowTop: firstTop,
        lastRowBottom: lastBottom,
        hasMountedRows: hasRealRect,
      });
    };
    const hasOffscreenMountedMismatch = isMountedSliceOffscreen();
    const didRestoreViewport = clientHeight > 0 && prevViewport <= 0 && items.length > 24 && !wasVirtualizedRef.current;
    const signature = `${layoutVersion}:${items.length}:${items[0]?.key ?? ''}:${items[items.length - 1]?.key ?? ''}`;
    const layoutMayHaveChanged = changed || viewportResized || viewportBecameMeasurable || Boolean(pendingScaleAnchorRef.current) || signature !== lastCommitSignatureRef.current;
    lastCommitSignatureRef.current = signature;
    const followPinActive = readEffectiveFollowing() && canPinNow;
    const shouldCheckDomBounds = (
      layoutMayHaveChanged
      || (followPinActive && (root.scrollTop <= 1 || root.scrollTop + clientHeight <= effectiveTopOffset + 1))
    );
    const domScrollHeight = shouldCheckDomBounds ? root.scrollHeight : 0;
    const domMaxScrollTop = shouldCheckDomBounds ? Math.max(0, domScrollHeight - clientHeight) : lastDomMaxScrollTopRef.current;
    const prevDomMaxScrollTop = lastDomMaxScrollTopRef.current;
    if (shouldCheckDomBounds) {
      lastDomMaxScrollTopRef.current = domMaxScrollTop;
    }
    const domShrankWhileFollowing = (
      shouldCheckDomBounds
      && followPinActive
      && !suppressBottomProjectionForZeroScrollRef.current
      && (
        (prevDomMaxScrollTop > 0 && domMaxScrollTop < prevDomMaxScrollTop - 1)
        || root.scrollTop > domMaxScrollTop + 1
      )
    );
    if (domShrankWhileFollowing) {
      forceBottomProjectionRef.current = true;
    }
    const needsFollowTopPinRecovery = (
      clientHeight > 0
      && followPinActive
      && domScrollHeight > clientHeight
      && (
        (
          (projectedBottomFromTopRef.current || effectiveTopOffset > 0)
          && (root.scrollTop <= 1 || root.scrollTop + clientHeight <= effectiveTopOffset + 1)
        )
        || (
          layoutMayHaveChanged
          && !suppressBottomProjectionForZeroScrollRef.current
          && isFollowingViewportLagging(domScrollHeight, root.scrollTop, clientHeight, 2)
        )
      )
    );
    const resetOffscreenSlice = () => {
      projectedBottomFromTopRef.current = false;
      if (root.scrollTop <= 1) {
        suppressBottomProjectionForZeroScrollRef.current = true;
      }
      const prevBias = biasRef.current;
      const touchActive = (
        touchingRef.current
        || touchMomentumRef.current
        || Boolean(isTouchInteractingRef.current?.())
        || Boolean(isTouchMomentumActiveRef.current?.())
      );
      const locateActive = Boolean(isLocateSmoothActiveRef.current?.());
      const useEmergencyBudget = syncLayoutPassCountRef.current >= MAX_VIRTUAL_SYNC_LAYOUT_PASSES;
      const shouldScheduleReslice = !useEmergencyBudget
        || offscreenRecoveryPassRef.current < MAX_VIRTUAL_OFFSCREEN_RECOVERY_PASSES;
      const consumeResliceBudget = () => {
        if (useEmergencyBudget) {
          offscreenRecoveryPassRef.current += 1;
        } else {
          syncLayoutPassCountRef.current += 1;
        }
      };
      if (touchActive || locateActive) {
        // During active touch, momentum, or locate smooth-scroll, keep bias intact and never
        // write scrollTop or stage a stale target; re-slice around the live position only.
        pendingBiasTargetTopRef.current = null;
        scrollTopRef.current = root.scrollTop;
        viewportAnchorRef.current = null;
        if (shouldScheduleReslice) {
          consumeResliceBudget();
          setLayoutVersion((v) => v + 1);
        }
        return;
      }
      const targetTop = Math.max(0, root.scrollTop - prevBias);
      if (!isFollowingRef.current?.() && prevBias < 0 && !shouldScheduleReslice) {
        // Never wipe negative bias uncompensated when reslice budget is exhausted.
        biasRef.current = prevBias;
        pendingBiasTargetTopRef.current = null;
        scrollTopRef.current = root.scrollTop;
        scheduleIdleReconcile();
        return;
      }
      biasRef.current = 0;
      if (shouldScheduleReslice && !isFollowingRef.current?.() && prevBias !== 0 && (root.scrollTop > 0 || prevBias < 0)) {
        // Store the absolute pre-conversion logical scrollTop strictly for the next
        // spacer commit so positive-bias shrink clamping cannot double-subtract prevBias
        // and negative-bias expansion is never clipped (including when scrollTop === 0).
        pendingBiasTargetTopRef.current = targetTop;
      } else {
        pendingBiasTargetTopRef.current = null;
      }
      scrollTopRef.current = targetTop;
      viewportAnchorRef.current = null;
      if (shouldScheduleReslice) {
        consumeResliceBudget();
        setLayoutVersion((v) => v + 1);
      }
    };
    if (pendingBiasTargetTopRef.current !== null) {
      const targetTop = pendingBiasTargetTopRef.current;
      // Strictly one-shot: consume on the next layout commit so a staged target can
      // never leak across locate, touch, or follow ownership takeovers.
      pendingBiasTargetTopRef.current = null;
      const touchActive = (
        touchingRef.current
        || touchMomentumRef.current
        || Boolean(isTouchInteractingRef.current?.())
        || Boolean(isTouchMomentumActiveRef.current?.())
      );
      if (!touchActive && !isFollowingRef.current?.() && !isLocateSmoothActiveRef.current?.()) {
        const maxTopNow = Math.max(0, root.scrollHeight - clientHeight);
        const nextTop = Math.min(maxTopNow, Math.max(0, targetTop));
        if (Math.abs(nextTop - root.scrollTop) > 0.5) {
          onProgrammaticScrollRef.current?.('reader', nextTop);
          root.scrollTop = nextTop;
        }
        scrollTopRef.current = root.scrollTop;
      }
    }
    if (hasOffscreenMountedMismatch && !needsFollowTopPinRecovery && !layoutMayHaveChanged && !domShrankWhileFollowing) {
      // Actual DOM viewport sits outside the mounted slice while passive pin is blocked or inactive:
      // resolve synchronously before paint by rendering the actual scrollTop slice without calling measured-layout.
      resetOffscreenSlice();
      return;
    }
    if (!layoutMayHaveChanged && !needsFollowTopPinRecovery && !didRestoreViewport && !domShrankWhileFollowing) {
      syncLayoutPassCountRef.current = 0;
      rafRetryCountRef.current = 0;
      if (!isFollowingRef.current?.()) {
        onTopOffsetReconciledRef.current?.();
      }
      scrollTopRef.current = root.scrollTop;
      return;
    }
    inSyncLayoutEffectRef.current = true;
    didAbsorbThisPassRef.current = false;
    const beforeRestoreTop = root.scrollTop;
    try {
      onMeasuredLayout?.(root, canPinNow && (wasAtBottom || projectedBottomFromTopRef.current || needsFollowTopPinRecovery));
    } finally {
      inSyncLayoutEffectRef.current = false;
    }
    const anchorWroteDelta = root.scrollTop - beforeRestoreTop;
    if (preCommitClampInfoRef.current !== null) {
      const clampInfo = preCommitClampInfoRef.current;
      preCommitClampInfoRef.current = null;
      const touchActive = (
        touchingRef.current
        || touchMomentumRef.current
        || Boolean(isTouchInteractingRef.current?.())
        || Boolean(isTouchMomentumActiveRef.current?.())
      );
      // Only undo the browser clamp when restoreReaderAnchor did NOT intentionally write scrollTop
      // and no smooth locate animation owns the scroller.
      if (
        !isFollowingRef.current?.()
        && !touchActive
        && !isLocateSmoothActiveRef.current?.()
        && Math.abs(anchorWroteDelta) <= 0.5
      ) {
        const postMaxTop = Math.max(0, root.scrollHeight - clientHeight);
        if (root.scrollTop <= clampInfo.domTopAfterCommit + 0.5 && clampInfo.preTop > root.scrollTop + 0.5 && postMaxTop > root.scrollTop + 0.5) {
          const restoredTop = Math.min(clampInfo.preTop, postMaxTop);
          onProgrammaticScrollRef.current?.('reader', restoredTop);
          root.scrollTop = restoredTop;
          scrollTopRef.current = root.scrollTop;
        }
      }
    }
    if (!didAbsorbThisPassRef.current && isMountedSliceOffscreen()) {
      // Never leave the DOM with an offscreen mounted slice or blank topSpacer before paint.
      resetOffscreenSlice();
      return;
    }
    projectedBottomFromTopRef.current = false;
    scrollTopRef.current = root.scrollTop;
    const pendingScaleAnchor = pendingScaleAnchorRef.current;
    if (pendingScaleAnchor && (!changed || syncLayoutPassCountRef.current >= MAX_VIRTUAL_SYNC_LAYOUT_PASSES)) {
      pendingScaleAnchorRef.current = null;
      const targetNode = Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]'))
        .find((n) => n.dataset.virtualKey === pendingScaleAnchor.key);
      if (targetNode) {
        const rectScale = getDomRectToLayoutScale(root);
        const rootTop = root.getBoundingClientRect().top;
        const actualTop = (targetNode.getBoundingClientRect().top - rootTop) / rectScale;
        const adjust = actualTop - pendingScaleAnchor.top;
        if (Math.abs(adjust) > 0.5) {
          const nextTop = Math.max(0, root.scrollTop + adjust);
          onProgrammaticScrollRef.current?.('reader', nextTop);
          root.scrollTop = nextTop;
        }
      }
      scrollTopRef.current = root.scrollTop;
      captureViewportAnchor();
      onTopOffsetReconciledRef.current?.();
      scheduleIdleReconcile();
      syncLayoutPassCountRef.current = 0;
      rafRetryCountRef.current = 0;
      return;
    }
    if (isFollowingRef.current?.()) {
      viewportAnchorRef.current = null;
      if (pendingScaleFollowPinRef.current && !changed) {
        pendingScaleFollowPinRef.current = false;
      }
    } else if (!pendingScaleAnchor) {
      captureViewportAnchor();
    }
    if (!changed && !didAbsorbThisPassRef.current && !didRestoreViewport && !domShrankWhileFollowing) {
      syncLayoutPassCountRef.current = 0;
      rafRetryCountRef.current = 0;
      return;
    }
    // Bound both synchronous pre-paint re-renders (including reader-anchor shift
    // absorption) and cross-frame rAF retries so oscillating row heights or
    // un-converging anchors cannot lock the main thread in a tight loop or 60Hz spin.
    syncLayoutPassCountRef.current += 1;
    if (syncLayoutPassCountRef.current <= MAX_VIRTUAL_SYNC_LAYOUT_PASSES) {
      setLayoutVersion((v) => v + 1);
      return;
    }
    if (changed && rafRetryCountRef.current < MAX_VIRTUAL_LAYOUT_RAF_RETRIES && pendingLayoutRafRef.current === null) {
      if (typeof requestAnimationFrame === 'function') {
        rafRetryCountRef.current += 1;
        pendingLayoutRafRef.current = requestAnimationFrame(() => {
          pendingLayoutRafRef.current = null;
          syncLayoutPassCountRef.current = 0;
          setLayoutVersion((v) => v + 1);
        });
      }
    }
  });

  useEffect(() => {
    if (!enabled || typeof ResizeObserver === 'undefined') return undefined;
    const root = scrollRef.current;
    if (!root) return undefined;
    const observed = observedNodesRef.current;
    observed.clear();
    const observer = new ResizeObserver((entries) => {
      if (root.clientHeight <= 0) {
        if (preserveScrollOnRevealRef.current && !visibilityHideSnapshotRef.current && (scrollTopRef.current > 0 || wasAtBottomRef.current || biasRef.current !== 0 || viewportAnchorRef.current !== null)) {
          visibilityHideSnapshotRef.current = {
            scrollTop: scrollTopRef.current,
            atBottom: readEffectiveFollowing() || wasAtBottomRef.current,
            anchorKey: viewportAnchorRef.current?.key ?? null,
            anchorTop: viewportAnchorRef.current?.top ?? null,
            bias: biasRef.current,
            wasVirtualized: wasVirtualizedRef.current,
          };
        }
        lastCommitClientHeightRef.current = 0;
        collapsedDuringRoRef.current = true;
        projectedBottomFromTopRef.current = false;
        forceBottomProjectionRef.current = false;
        lastDomMaxScrollTopRef.current = 0;
        suppressBottomProjectionForZeroScrollRef.current = false;
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (itemsLengthRef.current <= 24) return;
      const wasCollapsed = collapsedDuringRoRef.current || lastCommitClientHeightRef.current <= 0 || viewportRef.current <= 0;
      const rootViewportChanged = root.clientHeight !== viewportRef.current;
      if (wasCollapsed || rootViewportChanged) {
        collapsedDuringRoRef.current = false;
        resizeObserverPassCountRef.current = 0;
        roOffscreenRecoveryPassRef.current = 0;
      }
      const canPinNow = canPinWithoutUserControl();
      const effectiveTopOffset = topSpacerBaseRef.current + biasRef.current;
      const needsTopRecovery = (
        readEffectiveFollowing()
        && canPinNow
        && root.scrollHeight > root.clientHeight
        && (
          root.scrollTop <= 1
          || (effectiveTopOffset > 0 && root.scrollTop + root.clientHeight <= effectiveTopOffset + 1)
          || (
            (wasCollapsed || rootViewportChanged)
            && isFollowingViewportLagging(root.scrollHeight, root.scrollTop, root.clientHeight, 2)
          )
        )
      );
      // Bound ResizeObserver-driven re-layout per external signature/items epoch so
      // oscillating row heights (CSS zoom, subpixel rounding, scrollbar toggles)
      // after background resume settle instead of spinning layoutVersion forever.
      // Allow a small independent emergency budget when the viewport is blanked above topSpacer.
      const usingEmergencyRoBudget = resizeObserverPassCountRef.current >= MAX_VIRTUAL_RESIZE_OBSERVER_PASSES;
      if (usingEmergencyRoBudget && (!needsTopRecovery || roOffscreenRecoveryPassRef.current >= MAX_VIRTUAL_OFFSCREEN_RECOVERY_PASSES)) {
        return;
      }
      const { commitMeasuredRows: commitRows, captureViewportAnchor: captureAnchor, onMeasuredLayout: handleMeasured } =
        latestLayoutHandlersRef.current;
      const wasAtBottom = wasAtBottomRef.current;
      const changed = commitRows(entries.map((entry) => entry.target as HTMLElement));
      const viewportChanged = wasCollapsed || rootViewportChanged;
      // Do not infer pin state from the post-growth geometry: with
      // `overflow-anchor: none`, a row growing at the bottom makes the current
      // distance non-zero even though the user was pinned immediately before
      // the measurement. That used to classify a pinned stream as a reader
      // anchor, then fight ChatView's follow pass on the next frame.
      if (!changed && !viewportChanged && !needsTopRecovery) return;
      if (viewportChanged) {
        viewportRef.current = root.clientHeight;
        if (canPinNow) {
          suppressBottomProjectionForZeroScrollRef.current = false;
        }
      }
      if (usingEmergencyRoBudget) {
        roOffscreenRecoveryPassRef.current += 1;
      } else {
        resizeObserverPassCountRef.current += 1;
      }
      if (!canPinNow && root.scrollTop <= 1) {
        scrollTopRef.current = root.scrollTop;
        if (!isFollowingRef.current?.() && biasRef.current < 0) {
          scheduleIdleReconcile();
        } else {
          viewportAnchorRef.current = null;
          biasRef.current = 0;
        }
      } else {
        handleMeasured?.(root, canPinNow && (wasAtBottom || needsTopRecovery));
        scrollTopRef.current = root.scrollTop;
        if (isFollowingRef.current?.()) {
          viewportAnchorRef.current = null;
        } else if (!pendingScaleAnchorRef.current) {
          captureAnchor();
        }
      }
      setLayoutVersion((v) => v + 1);
    });
    observer.observe(root);
    resizeObserverRef.current = observer;
    return () => {
      observer.disconnect();
      if (resizeObserverRef.current === observer) resizeObserverRef.current = null;
      observed.clear();
    };
  }, [enabled, scrollRef]);

  useEffect(() => {
    const observer = resizeObserverRef.current;
    const root = scrollRef.current;
    if (!enabled || !observer || !root) return;
    const observed = observedNodesRef.current;
    const current = new Set(root.querySelectorAll<HTMLElement>('[data-virtual-key]'));
    for (const node of observed) {
      if (!node.isConnected || !current.has(node)) {
        observer.unobserve(node);
        observed.delete(node);
      }
    }
    for (const node of current) {
      if (!observed.has(node)) {
        observer.observe(node);
        observed.add(node);
      }
    }
  }, [enabled, items, layoutVersion, scrollRenderVersion, scrollRef]);

  useEffect(() => {
    if (!enabled) return;
    onRowsRenderedRef.current?.();
  }, [enabled, items, layoutVersion, scrollRenderVersion]);

  // Hidden/jsdom panes have no measurable viewport; do not drop rows until a
  // real viewport exists, preserving deterministic rendering and accessibility.
  if (resetKeyRef.current !== resetKey) {
    // A different conversation: nothing recorded about the previous one applies.
    resetVirtualizerStateForScope(true);
  }
  const visibleJustHidden = prevVisiblePropRef.current && !visible;
  const visibleJustRevealed = !prevVisiblePropRef.current && visible;
  prevVisiblePropRef.current = visible;
  if (visibleJustHidden) {
    touchingRef.current = false;
    touchMomentumRef.current = false;
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (preserveScrollOnReveal && (scrollTopRef.current > 0 || wasAtBottomRef.current || biasRef.current !== 0 || viewportAnchorRef.current !== null)) {
      visibilityHideSnapshotRef.current = {
        scrollTop: scrollTopRef.current,
        atBottom: readEffectiveFollowing() || wasAtBottomRef.current,
        anchorKey: viewportAnchorRef.current?.key ?? null,
        anchorTop: viewportAnchorRef.current?.top ?? null,
        bias: biasRef.current,
        wasVirtualized: wasVirtualizedRef.current,
      };
    } else if (!preserveScrollOnReveal) {
      visibilityHideSnapshotRef.current = null;
    }
  } else if (visibleJustRevealed && !preserveScrollOnReveal) {
    visibilityHideSnapshotRef.current = null;
  }
  const renderIsolatedItem = (item: ViewItem) => (
    <TimelineItemErrorBoundary
      key={item.key}
      itemKey={item.key}
      resetKey={computeTimelineItemErrorResetKey(item)}
      eventType={item.event?.type ?? item.type}
    >
      <TimelineItemRenderSlot item={item} renderItem={renderItem} />
    </TimelineItemErrorBoundary>
  );
  const followingNow = Boolean(isFollowingRef.current?.());
  const prevSnapshot = itemKeysRef.current;
  const prevKeys = prevSnapshot?.keys;
  const prevFirstKey = prevKeys?.[0];
  const itemsPrepended = Boolean(
    !followingNow
    && prevFirstKey
    && items[0]?.key !== prevFirstKey
    && items.some((item) => item.key === prevFirstKey),
  );
  // Pre-compensate overlapping head trims BEFORE the `items.length <= 24` short-list
  // branch so 30 -> 22 transitions never drop the evicted prefix or top spacer without bias.
  // Dedup is bound to the exact committed `prevSnapshot` object so A -> B -> A -> B
  // within the same resumeGeneration compensates both real trims exactly once.
  let headTrimAppliedThisCommit = false;
  if (
    enabled
    && viewportRef.current > 0
    && !followingNow
    && prevSnapshot
    && prevSnapshot !== lastHeadTrimPrevSnapshotRef.current
    && prevKeys
    && prevKeys.length > 0
    && items.length > 0
    && prevFirstKey
    && items[0]!.key !== prevFirstKey
    && !itemsPrepended
  ) {
    const evictedHeight = computeHeadTrimHeightDelta(
      prevKeys,
      items.map((item) => item.key),
      (k) => heightsRef.current.get(k) ?? estimateRef.current,
    );
    if (evictedHeight > 0) {
      biasRef.current += evictedHeight;
      lastHeadTrimPrevSnapshotRef.current = prevSnapshot;
      headTrimAppliedThisCommit = true;
    }
  }
  if (!enabled || items.length <= 24 || viewportRef.current <= 0) {
    wasVirtualizedRef.current = false;
    collapsedDuringRoRef.current = false;
    projectedBottomFromTopRef.current = false;
    forceBottomProjectionRef.current = false;
    lastDomMaxScrollTopRef.current = 0;
    topSpacerBaseRef.current = 0;
    atTopRef.current = true;
    viewportAnchorRef.current = null;
    viewportAnchorDirtyRef.current = false;
    lastRenderedWindowRef.current = null;
    if (!enabled) {
      // Preview / disabled panes have no top-offset spacer.
      biasRef.current = 0;
      pendingPrependBiasRef.current = false;
      return <>{items.map(renderIsolatedItem)}</>;
    }
    if (viewportRef.current <= 0 || followingNow) {
      biasRef.current = 0;
      pendingPrependBiasRef.current = false;
    }
    const shortTopStyle = topOffsetStyle(biasRef.current);
    const fallbackItems = (viewportRef.current <= 0 && !visible && items.length > 24)
      ? items.slice(-HIDDEN_UNMEASURED_TAIL_WINDOW)
      : items;
    return <>
      <div key="__virtual_top_spacer" aria-hidden="true" data-virtual-spacer="true" ref={topSpacerElRef} style={{ height: `${shortTopStyle.height}px`, marginTop: `${shortTopStyle.marginTop}px`, flexShrink: 0 }} />
      {fallbackItems.map(renderIsolatedItem)}
    </>;
  }
  // Keep the arithmetic local and deterministic; no O(n) DOM work occurs.
  const nonScrollKey = `${items.length}:${items[0]?.key ?? ''}:${items[items.length - 1]?.key ?? ''}:${viewportRef.current}:${layoutVersion}:${scaleGeneration}:${resetKey ?? ''}:${resumeGeneration}:${revealKey ?? ''}:${contentRevision ?? ''}`;
  const isPureScrollCommit = (
    scrollRenderVersion !== lastRenderScrollVersionRef.current
    && nonScrollKey === lastRenderNonScrollKeyRef.current
  );
  lastRenderScrollVersionRef.current = scrollRenderVersion;
  lastRenderNonScrollKeyRef.current = nonScrollKey;
  const heights = items.map(getHeight);
  const canPinNow = canPassivePinRef.current?.() ?? true;
  const rootEl = scrollRef.current;
  const hasMeasuredRoot = Boolean(rootEl && rootEl.clientHeight > 0);
  const domScrollTop = rootEl?.scrollTop ?? 0;
  if (followingNow) {
    // Follow mode belongs to the bottom pin; never retain stale reader shift bias.
    biasRef.current = 0;
    pendingPrependBiasRef.current = false;
  }
  const resolvedReaderAnchorForPrepends = itemsPrepended && !viewportAnchorRef.current
    ? onResolveReaderAnchorRef.current?.()
    : null;
  const hasAnchoredPrepend = itemsPrepended && Boolean(viewportAnchorRef.current || resolvedReaderAnchorForPrepends);
  if (hasAnchoredPrepend) {
    pendingPrependBiasRef.current = true;
  }
  const canProjectBottomAtZero = (
    readEffectiveFollowing()
    && canPinNow
    && !isPureScrollCommit
    && !suppressBottomProjectionForZeroScrollRef.current
  );
  if (hasMeasuredRoot) {
    const activeHideSnap = preserveScrollOnReveal && visible ? visibilityHideSnapshotRef.current : null;
    if (activeHideSnap && !activeHideSnap.atBottom && !followingNow) {
      scrollTopRef.current = activeHideSnap.scrollTop;
      biasRef.current = activeHideSnap.bias;
      if (activeHideSnap.anchorKey !== null && activeHideSnap.anchorTop !== null) {
        viewportAnchorRef.current = { key: activeHideSnap.anchorKey, top: activeHideSnap.anchorTop };
        viewportAnchorDirtyRef.current = false;
      }
    } else if (domScrollTop > 0 && (scrollTopRef.current === 0 || (followingNow && !canPinNow))) {
      scrollTopRef.current = domScrollTop;
      if (followingNow) viewportAnchorRef.current = null;
    } else if (domScrollTop === 0 && (!followingNow || !canProjectBottomAtZero)) {
      if (
        shouldClearZeroScrollReaderState({
          followingNow,
          hasAnchoredPrepend,
          headTrimAppliedThisCommit,
          bias: biasRef.current,
          viewportHeight: viewportRef.current,
          scrollTopRef: scrollTopRef.current,
          viewportAnchorPresent: viewportAnchorRef.current !== null,
          pendingPrependBias: pendingPrependBiasRef.current,
          hasPendingBiasTarget: pendingBiasTargetTopRef.current !== null,
          hasVisibilityHideSnapshot: Boolean(activeHideSnap),
        })
      ) {
        scrollTopRef.current = 0;
        viewportAnchorRef.current = null;
        biasRef.current = 0;
      }
    }
  }
  let projectedBottom = false;
  if (!wasVirtualizedRef.current) {
    wasVirtualizedRef.current = true;
    if (scrollTopRef.current === 0 && domScrollTop === 0 && canProjectBottomAtZero) {
      const totalHeight = heights.reduce((sum, height) => sum + height, 0);
      scrollTopRef.current = Math.max(0, totalHeight - viewportRef.current);
      viewportAnchorRef.current = null;
      projectedBottom = scrollTopRef.current > 0;
    }
  }
  const shouldForceBottomProjection = forceBottomProjectionRef.current;
  forceBottomProjectionRef.current = false;
  const itemsChangedThisCommit = !itemKeysUnchanged(itemKeysRef.current, resumeGeneration, items);
  const totalEstimatedHeight = heights.reduce((sum, height) => sum + height, 0);
  const maxEstimatedTop = Math.max(0, totalEstimatedHeight - viewportRef.current);
  let viewportTop = scrollTopRef.current - biasRef.current;
  const viewportAnchor = viewportAnchorDirtyRef.current ? null : viewportAnchorRef.current;
  if (viewportAnchor) {
    const anchorIndex = items.findIndex((item) => item.key === viewportAnchor.key);
    if (anchorIndex >= 0) {
      let offset = 0;
      for (let i = 0; i < anchorIndex; i += 1) offset += Math.max(1, heights[i] || 0);
      viewportTop = offset - viewportAnchor.top;
    }
  } else if (resolvedReaderAnchorForPrepends) {
    const resolvedIndex = items.findIndex((item) => (
      item.key === resolvedReaderAnchorForPrepends.id
      || item.event?.eventId === resolvedReaderAnchorForPrepends.id
      || item.eventIds?.includes(resolvedReaderAnchorForPrepends.id)
    ));
    if (resolvedIndex >= 0) {
      let offset = 0;
      for (let i = 0; i < resolvedIndex; i += 1) offset += Math.max(1, heights[i] || 0);
      viewportTop = Math.max(0, offset - resolvedReaderAnchorForPrepends.visualTop);
    }
  } else if (
    followingNow
    && canPinNow
    && !isPureScrollCommit
    && !suppressBottomProjectionForZeroScrollRef.current
    && (domScrollTop === 0 || itemsChangedThisCommit || shouldForceBottomProjection)
  ) {
    // Non-scroll commit (e.g. reload, newest-first chunked prepend, post-commit
    // compaction shrink signal, or domScrollTop=0 while following): project
    // directly to the bottom slice so the matching layout effect pins scrollTop
    // before paint without transiently mounting older history rows or forcing
    // a render-phase scrollHeight read.
    scrollTopRef.current = maxEstimatedTop;
    viewportTop = maxEstimatedTop - biasRef.current;
    projectedBottom = maxEstimatedTop > 0;
  }
  projectedBottomFromTopRef.current = projectedBottom;
  const range = __computeVirtualChatRangeForTests(heights, viewportTop, viewportRef.current);
  topSpacerBaseRef.current = range.topSpacer;
  atTopRef.current = range.start === 0;
  lastRenderedWindowRef.current = {
    start: range.start,
    end: range.end,
    topSpacer: range.topSpacer,
    bottomSpacer: range.bottomSpacer,
    bias: biasRef.current,
    viewportHeight: viewportRef.current,
    heights,
  };
  const topStyle = topOffsetStyle(range.topSpacer + biasRef.current);
  return <>
    <div key="__virtual_top_spacer" aria-hidden="true" data-virtual-spacer="true" ref={topSpacerElRef} style={{ height: `${topStyle.height}px`, marginTop: `${topStyle.marginTop}px`, flexShrink: 0 }} />
    {items.slice(range.start, range.end).map((item) => (
      <div class="chat-virtual-item" data-virtual-key={item.key} key={item.key}>
        {renderIsolatedItem(item)}
      </div>
    ))}
    <div aria-hidden="true" data-virtual-spacer="true" style={{ height: `${range.bottomSpacer}px`, flexShrink: 0 }} />
  </>;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_LIVE_ASSIGNMENT_STATUSES: ReadonlyMap<string, LiveAssignmentStatus> = new Map();
const EMPTY_SDK_SUBAGENT_STATUS: SdkSubagentAggregationResult = {
  rows: [],
  runningCount: 0,
  diagnostics: [],
};

const EMPTY_SUBMITTED_ASK_ANSWERS: Readonly<Record<string, string>> = {};

interface DockedPendingAskEntry {
  event: TimelineEvent;
  toolUseId: string;
  questionsOverride?: AskQuestionItem[];
  toolUseIdOverride?: string;
}

function ChatViewImpl({ events: eventsProp, loading, refreshing = false, historyStatus, loadingOlder, hasOlderHistory = true, historyGap, onLoadOlder, sessionState, sessionId, incognito, sharedSession: sharedSessionProp, sessions, onScrollBottomFn, preview, visible = true, preserveScrollOnReveal = false, onPreviewFile, onRevealDirectory, onCloudDocClick, onRemoteDesktopClick, onCollabJump, ws, onInsertPath, workdir, onViewRepo, serverId, externalRelayOrigin: externalRelayOriginProp, onOpenQuickCollabManager, onOpenLocalWebPreview, readOnlyFiles = false, scopeFilesToSession = false, canManageFileShares = true, scopeTaskPairs = false, taskPairPanelVisitKey, onQuote, onResendFailed, onStarterPrompt, starterDisabled = false, onForceSync, onLoadMessageContext, loadedTimelineRanges, messagePinsEnabled = false, deliverablesEnabled: deliverablesEnabledProp, hideFilePanel = false, hideTaskPairPanel = false, pendingCollapseOverlay, onPendingCollapseConsumed, onAskAnswer, agentType }: Props) {
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const matchedWs = ws && doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin) ? ws : null;
  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin()) : null);
  const accountTargetKey = buildTargetAccountKey(resolvedExternalRelayOrigin, serverId, sessionId);
  const resolvedSharedSession = useMemo(() => {
    if (sharedSessionProp) return true;
    const current = sessions?.find((s) => s.name === sessionId);
    const parent = current?.parentSession
      ? sessions?.find((s) => s.name === current.parentSession)
      : undefined;
    return isMultiUserSharedSession(current, parent);
  }, [sharedSessionProp, sessions, sessionId]);
  const lastMatchedAccountRef = useRef<StickyTargetAccountEntry | null>(null);
  const {
    accountUserId: resolvedAccountUserId,
    resolved: resolvedAccountReady,
  } = resolveStickyTargetAccountUserId(lastMatchedAccountRef, {
    targetKey: accountTargetKey,
    ws,
    matchedWs,
  });
  recordPerfRender('ChatView');
  const { t, i18n } = useTranslation();
  const locale = resolveI18nLocale(i18n);
  // Optimistic delete: ids the user just deleted are hidden at once, before the daemon
  // answers. A failed delete removes them again (message restored + visible error).
  const [locallyDeletedIds, setLocallyDeletedIds] = useState<ReadonlySet<string>>(EMPTY_ID_SET);
  const [deleteErrorKey, setDeleteErrorKey] = useState<string | null>(null);
  const events = useMemo(
    () => (locallyDeletedIds.size === 0 ? eventsProp : eventsProp.filter((event) => !locallyDeletedIds.has(event.eventId))),
    [eventsProp, locallyDeletedIds],
  );
  const historySignalsRef = useRef<TimelineHistorySignals | null>(null);
  const historySignals = useMemo(() => {
    const next = evaluateTimelineHistorySignals(historySignalsRef.current, sessionId, events);
    historySignalsRef.current = next;
    return next;
  }, [sessionId, events]);
  const askQuestionDismissal = useContext(AskQuestionDismissContext);
  const scopedDismissal = resolveAskQuestionDismissalForServer(
    askQuestionDismissal,
    serverId,
    resolvedAccountUserId,
  );
  const closedQuestions = scopedDismissal?.closedQuestions;
  const contextSubmittedAnswers = scopedDismissal?.submittedAnswers;
  const authoritativeQuestions = scopedDismissal?.authoritativeQuestions;
  const resolvedAskRecords = scopedDismissal?.resolvedRecords;
  const askScopeKey = `${serverId ?? ''}\0${sessionId ?? ''}`;
  const starterSkipScopeKey = sessionId
    ? buildPaneSessionKey(serverId, sessionId, resolvedExternalRelayOrigin)
    : '';
  const seenContextSubmittedRef = useRef(new Map<string, { sessionName: string; eventId?: string; toolUseId?: string }>());
  const [submittedAskState, setSubmittedAskState] = useState<{ scopeKey: string; answers: Record<string, string> }>(() => ({
    scopeKey: askScopeKey,
    answers: {},
  }));
  const submittedAskAnswers = submittedAskState.scopeKey === askScopeKey
    ? submittedAskState.answers
    : EMPTY_SUBMITTED_ASK_ANSWERS;
  useEffect(() => {
    seenContextSubmittedRef.current.clear();
    setSubmittedAskState((prev) => (prev.scopeKey === askScopeKey ? prev : { scopeKey: askScopeKey, answers: {} }));
  }, [askScopeKey]);
  const recordSubmittedAskAnswer = useCallback((eventId: string | undefined, toolUseId: string, answer: string) => {
    setSubmittedAskState((prev) => {
      const base = prev.scopeKey === askScopeKey ? prev.answers : {};
      const next = { ...base };
      if (eventId) next[eventId] = answer;
      else if (toolUseId) next[toolUseId] = answer;
      return { scopeKey: askScopeKey, answers: next };
    });
  }, [askScopeKey]);
  const handleDockedAskAnswer = useCallback((toolUseId: string, answer: string, eventId?: string) => {
    if (!onAskAnswer) return false;
    const result = forwardAskAnswer(onAskAnswer, toolUseId, answer, eventId);
    if (result !== false) {
      recordSubmittedAskAnswer(eventId, toolUseId, answer);
    }
    return result;
  }, [onAskAnswer, recordSubmittedAskAnswer]);
  const handleTimelineAskAnswer = useMemo(() => (
    onAskAnswer
      ? (toolUseId: string, answer: string, eventId?: string) => {
          const result = forwardAskAnswer(onAskAnswer, toolUseId, answer, eventId);
          if (result !== false) {
            recordSubmittedAskAnswer(eventId, toolUseId, answer);
          }
          return result;
        }
      : undefined
  ), [onAskAnswer, recordSubmittedAskAnswer]);
  useEffect(() => {
    if (!deleteErrorKey) return undefined;
    const timer = setTimeout(() => setDeleteErrorKey(null), 8_000);
    return () => clearTimeout(timer);
  }, [deleteErrorKey]);
  // Sent on every chatFileReference:true request (path click, preview, download).
  // The daemon needs the viewed session's identity to find its own in-project
  // root and its own assistant-published grants (session-file-read-grants.ts);
  // without it every chat file link is refused as forbidden_path, even ones the
  // session itself just published. This is unrelated to scopeFilesToSession,
  // which restricts *unscoped* file-browser access for shared/guest viewers --
  // that stays wired separately into the embedded FileBrowser panel below.
  const fileScopeSessionName = sessionId ?? undefined;
  const attachmentPreviewScope = useMemo<AttachmentPreviewScope>(() => ({
    externalRelayOrigin: resolvedExternalRelayOrigin,
    ...(resolvedAccountUserId !== undefined ? { accountUserId: resolvedAccountUserId } : {}),
    serverId: serverId ?? null,
    sessionName: fileScopeSessionName ?? null,
  }), [fileScopeSessionName, resolvedAccountUserId, resolvedExternalRelayOrigin, serverId]);
  const [syncDisabled, setSyncDisabled] = useState(false);
  const handleForceSync = useCallback(() => {
    if (syncDisabled || !onForceSync) return;
    // Per-session visible backfill: sets `refreshing` → the refreshing overlay
    // (full views) / button spin (compact cards) is the feedback, so no toast
    // is needed. 10s cooldown prevents spam.
    onForceSync();
    setSyncDisabled(true);
    setTimeout(() => setSyncDisabled(false), 10000);
  }, [syncDisabled, onForceSync]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [selMenu, setSelMenu] = useState<SelectionMenu | null>(null);
  const selMenuRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [copiedExternalUrl, setCopiedExternalUrl] = useState<string | null>(null);
  const [htmlFullscreenPreview, setHtmlFullscreenPreview] = useState<ChatHtmlFullscreenPreviewState | null>(null);
  const [highlightEl, setHighlightEl] = useState<HTMLElement | null>(null);
  const highlightElRef = useRef(highlightEl);
  highlightElRef.current = highlightEl;
  const [ctxMenu, setCtxMenu] = useState<SelectionMenu | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const [pendingPinnedLocate, setPendingPinnedLocate] = useState<MessagePin | null>(null);
  // The virtualizer uses this key to mount and scroll an offscreen navigation
  // target before the locator/highlighter inspects the DOM.
  const [virtualRevealKey, setVirtualRevealKey] = useState<string | undefined>();
  const pendingPinnedLocateIdRef = useRef<string | null>(null);
  const timelineEventsRef = useRef(events);
  timelineEventsRef.current = events;
  const [pinnedLocateError, setPinnedLocateError] = useState(false);
  const [revealingOlder, setRevealingOlder] = useState(false);
  const revealingOlderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Scroll anchor preservation: pre-prepend scrollHeight + boundary keys, restored
  // only when older items actually reveal/prepend (never cleared by intermediate tail
  // streaming while an async loadOlder request is still in flight).
  const scrollAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    firstEventId: string | null;
    firstDisplayKey: string | null;
    prevLimit: number;
    wasVirtualized: boolean;
    sawLoadingOlder: boolean;
    createdAt: number;
  } | null>(null);
  const readerAnchorCompensatedRef = useRef(false);
  const lastLoadOlderAttemptRef = useRef<{ frontierKey: string; at: number } | null>(null);
  // Timestamp when ctx menu was opened — clicks within 400ms are synthetic (from long-press release)
  const menuOpenedAtRef = useRef(0);
  // Zoomed text modal — opened by double-tap on a chat bubble on touch devices.
  // The chat view sets `user-select: none` on mobile so that long-press fires
  // our custom Copy/Quote menu rather than the native callout; this modal
  // gives users a place to re-enable native selection and pick out exactly
  // the portion they want to copy.
  const [zoomText, setZoomText] = useState<string | null>(null);
  const [renderItemLimit, setRenderItemLimit] = useState(CHAT_INITIAL_RENDER_ITEM_LIMIT);
  const [sessionUsageOpen, setSessionUsageOpen] = useState(false);
  useEffect(() => {
    setSessionUsageOpen(false);
  }, [sessionId, preview]);
  const pinsEnabled = messagePinsEnabled && !preview && !!serverId && !!sessionId;
  const messagePins = useMessagePins(serverId, sessionId, pinsEnabled);
  const machinePresence = useContext(ChatMachinePresenceContext);
  const deliverablesEnabled = (deliverablesEnabledProp ?? messagePinsEnabled) && !preview && !!serverId && !!sessionId;
  const [headerPopover, setHeaderPopover] = useState<'pins' | 'deliverables' | null>(null);
  const [focusDeliverableId, setFocusDeliverableId] = useState<string | null>(null);
  const [deliverableActionNotice, setDeliverableActionNotice] = useState<{ message: string; tone: 'info' | 'error' } | null>(null);
  const deliverableNoticeTimerRef = useRef<number | null>(null);
  const showDeliverableNotice = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    if (deliverableNoticeTimerRef.current !== null) {
      window.clearTimeout(deliverableNoticeTimerRef.current);
      deliverableNoticeTimerRef.current = null;
    }
    setDeliverableActionNotice({ message, tone });
    if (tone === 'info') {
      deliverableNoticeTimerRef.current = window.setTimeout(() => {
        deliverableNoticeTimerRef.current = null;
        setDeliverableActionNotice((prev) => (prev?.message === message ? null : prev));
      }, 2_600);
    }
  }, []);
  useEffect(() => () => {
    if (deliverableNoticeTimerRef.current !== null) window.clearTimeout(deliverableNoticeTimerRef.current);
  }, []);
  useEffect(() => {
    if (!deliverablesEnabled) return undefined;
    return subscribeDeliverableActionNotice((detail) => {
      if (detail.serverId && detail.serverId !== serverId) return;
      if (detail.sessionName && detail.sessionName !== sessionId) return;
      showDeliverableNotice(detail.message, detail.tone ?? 'error');
    });
  }, [deliverablesEnabled, serverId, sessionId, showDeliverableNotice]);
  const [pendingDeliverableLocate, setPendingDeliverableLocate] = useState<{
    requestId?: string;
    eventId?: string | null;
    eventTs?: number | null;
    fallbackEventId?: string | null;
    fallbackEventTs?: number | null;
    allowTimestampFallback?: boolean;
    record?: DeliverableRecord;
    deliverableId?: string;
    source?: DeliverableRecord['source'];
    recordCreatedAt?: number;
  } | null>(null);
  const pendingDeliverableLocateRef = useRef(pendingDeliverableLocate);
  pendingDeliverableLocateRef.current = pendingDeliverableLocate;
  const [tsLocateRevision, setTsLocateRevision] = useState(0);
  const nextLocalDeliverableLocateIdRef = useRef(1);
  const mountedRef = useRef(true);
  const activeLocateScopeRef = useRef<{ requestId: string; sessionScope: string } | null>(null);
  const fallbackLocateStateRef = useRef<FallbackLocateState | null>(null);
  const tsLocateLoadAttemptRef = useRef<{
    requestId: string;
    sessionScope: string;
    status: 'loading' | 'done' | 'failed';
    promise: Promise<boolean>;
  } | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeLocateScopeRef.current = null;
      fallbackLocateStateRef.current = null;
      tsLocateLoadAttemptRef.current = null;
    };
  }, []);
  useEffect(() => {
    setHeaderPopover(null);
    setFocusDeliverableId(null);
    setDeliverableActionNotice(null);
    setPendingDeliverableLocate(null);
    pendingDeliverableLocateRef.current = null;
    activeLocateScopeRef.current = null;
    fallbackLocateStateRef.current = null;
    tsLocateLoadAttemptRef.current = null;
  }, [sessionId, serverId]);
  const deliverableRefreshSignal = useMemo(() => {
    if (!deliverablesEnabled) return '';
    const list = eventsProp;
    const start = Math.max(0, list.length - 40);
    const parts: string[] = [String(list.length)];
    for (let i = start; i < list.length; i += 1) {
      const ev = list[i]!;
      if (ev.type === 'tool.result') {
        const p = ev.payload ?? {};
        const status = typeof p.status === 'string' ? p.status : '';
        const isErr = p.isError === true || p.error ? '1' : '0';
        const output = typeof p.output === 'string'
          ? p.output.length
          : (typeof p.result === 'string' ? p.result.length : (typeof p.text === 'string' ? p.text.length : 0));
        const pending = p.pending === true || p.streaming === true ? 'p' : 'd';
        parts.push(`r:${ev.eventId}:${status}:${isErr}:${pending}:${output}`);
      } else if (ev.type === 'assistant.text') {
        const p = ev.payload ?? {};
        if (!p.streaming && !p.pending) {
          const textLen = typeof p.text === 'string' ? p.text.length : 0;
          parts.push(`a:${ev.eventId}:${textLen}`);
        }
      }
    }
    return parts.join('|');
  }, [deliverablesEnabled, eventsProp]);
  const deliverables = useDeliverables({
    serverId,
    sessionName: sessionId,
    projectDir: workdir ?? null,
    enabled: deliverablesEnabled,
    refreshSignal: deliverableRefreshSignal,
  });
  const deliverableServers = useMemo(() => {
    const map = new Map<string, { id: string; name?: string; online?: boolean }>();
    for (const s of machinePresence.servers) {
      map.set(s.id, { id: s.id, name: s.name, online: s.status !== 'offline' });
    }
    for (const m of machinePresence.machines) {
      if (!map.has(m.serverId)) {
        map.set(m.serverId, { id: m.serverId, name: m.displayName, online: m.online });
      }
    }
    return Array.from(map.values());
  }, [machinePresence.machines, machinePresence.servers]);

  const [ttsState, setTtsState] = useState<TtsPlaybackState>(() => getTtsState());
  const [ttsAutoRead, setTtsAutoRead] = useState<boolean>(() => getTtsAutoReadEnabled());
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState(false);
  const ttsControlRef = useRef<HTMLDivElement>(null);
  const handleCloseTtsSettings = useCallback(() => {
    setTtsSettingsOpen(false);
  }, []);
  const ttsSupported = isTtsSupported();
  const ttsOwnedSessionRef = useRef(false);
  useEffect(() => {
    setTtsSettingsOpen(false);
  }, [sessionId, preview]);
  useEffect(() => subscribeTtsState(setTtsState), []);
  useEffect(() => subscribeTtsPreferences(() => setTtsAutoRead(getTtsAutoReadEnabled())), []);
  useEffect(() => {
    return () => {
      if (ttsOwnedSessionRef.current) {
        ttsOwnedSessionRef.current = false;
        void stopSpeaking();
      }
    };
  }, [sessionId]);
  const handleToggleSpeak = useCallback((messageId: string, rawText: string) => {
    const current = getTtsState();
    if (current.status === 'speaking' && current.activeMessageId === messageId) {
      ttsOwnedSessionRef.current = false;
      void stopSpeaking();
      return;
    }
    ttsOwnedSessionRef.current = true;
    void speakText(rawText, { messageId, lang: locale });
  }, [locale]);

  const autoScrollRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const lastScrollTopRef = useRef(0);
  // Y of the active touch's start, for detecting an explicit finger-down
  // (content scrolls up) gesture that should pause follow-mode immediately.
  const touchingChatRef = useRef(false);
  const touchStartXRef = useRef(0);
  const touchAnchorXRef = useRef(0);
  const touchStartYRef = useRef(0);
  const touchMinYRef = useRef(0);
  const touchScrollUpActiveRef = useRef(false);
  const touchGestureClassRef = useRef<TouchMoveDirection>('none');
  const touchNavSuppressedRef = useRef(false);
  // Epoch ms of the last "LAST SENT" pin-banner show/hide. The banner is a
  // flow sibling of `.chat-view`, so toggling it resizes the scroll area by
  // ~60px and fires the ResizeObserver — which must NOT re-pin to bottom (the
  // banner only appears because the user scrolled UP). Used to suppress that
  // observer's re-pin for a short window after a banner toggle, so the height
  // oscillation can't snap the user back to the bottom (works for any input
  // method, including scrollbar drag that emits no wheel/touch).
  const bannerToggleAtRef = useRef(0);
  const bannerToggleJustMountedRef = useRef(false);
  const viewportTransitionUntilRef = useRef(0);
  const passiveTransitionUntilRef = useRef(0);
  const userScrollIntentSeqRef = useRef(0);
  const programmaticIgnoreCountRef = useRef(0);
  const programmaticIgnoreUntilRef = useRef(0);
  const programmaticPinExpectedTopRef = useRef<number | null>(null);
  const programmaticReaderTargetRef = useRef<{ expectedTop: number; until: number } | null>(null);
  const clearProgrammaticScrollGuards = () => {
    programmaticIgnoreCountRef.current = 0;
    programmaticIgnoreUntilRef.current = 0;
    programmaticPinExpectedTopRef.current = null;
    programmaticReaderTargetRef.current = null;
  };
  const invalidateKeyboardTransition = () => {
    viewportTransitionUntilRef.current = 0;
    passiveTransitionUntilRef.current = 0;
    clearProgrammaticScrollGuards();
    userScrollIntentSeqRef.current += 1;
  };
  const suppressLoadOlderUntilRef = useRef(Date.now() + 1200);
  // ── Programmatic-scroll guard ────────────────────────────────────────────
  // `scrollToBottom` writes `el.scrollTop` directly, which fires a synthetic
  // `scroll` event. Without disambiguation, `handleScroll` sees that synthetic
  // event and recomputes `autoScrollRef.current = atBottom`, which usually
  // happens to be true and is harmless — but during in-flight user scrolling
  // the synthetic event can race against the user's real scroll, causing the
  // follow state to flip in ways the user did not request. The guard ignores
  // exactly ONE synthetic scroll event after a programmatic write, with a
  // 200 ms watchdog so a missed/throttled event never swallows real input.
  // ── New-message counter while paused ──────────────────────────────────────
  // When the user has scrolled up and follow is paused, the floating "↓"
  // button surfaces an unread count so the paused state stays observable.
  // Resets to 0 on re-engagement (manual click, scroll back near bottom,
  // session switch).
  const newSinceUnfollowRef = useRef(0);
  const [newSinceUnfollow, setNewSinceUnfollow] = useState(0);
  const countedFinalEventIdsRef = useRef<Set<string>>(new Set());
  // Leading eventIds of the previous window so prepends/widenings absorb only older prefixes.
  const previousUnreadHeadIdsRef = useRef<string[]>([]);

  // ── Pinned last-sent user message (appears only when scrolled off top) ──
  // When the user scrolls back through a long chat we want them to see what
  // they last said without hunting for it. But while the real bubble is still
  // on screen we don't want a redundant banner — so the pin flips on only
  // when an IntersectionObserver says the bubble has left the viewport by
  // the TOP edge (i.e. pushed upward by new content), and flips off as soon
  // as the bubble comes back into view.
  const [pinnedAboveViewport, setPinnedAboveViewport] = useState(false);
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  // Mobile task status is portaled into this titlebar so its collapsed strip
  // shares the pinned-message row instead of overlaying the conversation.
  const chatTitlebarRef = useRef<HTMLDivElement>(null);
  const chatTopActionsRef = useRef<HTMLDivElement>(null);
  const lastSentUserMessage = useMemo(() => {
    const match = historySignals.lastUserMessage;
    if (!match) return null;
    const p = match.event.payload as Record<string, unknown>;
    return {
      eventId: match.event.eventId,
      text: typeof p.text === 'string' ? p.text : '',
      ts: match.event.ts,
      index: match.index,
      actorLabel: formatSharedActorLabel(t, p.sharedActor),
    };
  }, [historySignals.lastUserMessage, t]);
  const recentMemoryProblemPreview = useMemo(() => {
    const minIndex = lastSentUserMessage?.index ?? 0;
    if (historySignals.latestMemoryContextIndex < minIndex) return null;
    return getLatestRecentMemoryProblemPreview(
      events,
      sessionId,
      lastSentUserMessage?.eventId,
      minIndex,
      historySignals.latestMemoryContextIndex,
    );
  }, [events, sessionId, lastSentUserMessage?.eventId, lastSentUserMessage?.index, historySignals.latestMemoryContextIndex]);
  const lastSentDisplayText = useMemo(() => {
    const raw = lastSentUserMessage?.text ?? '';
    if (!raw) return '';
    const dispatchPreview = extractOrgDispatchPreviewFromMessage(raw);
    if (dispatchPreview) return dispatchPreview;
    const { prose } = parseDelegationProtocolMessage(raw);
    const split = splitLeadingUserQuotes(prose);
    if (split.quotes.length > 0) {
      return parseTimelineDisplayText(split.replyBody);
    }
    return parseTimelineDisplayText(raw);
  }, [lastSentUserMessage?.text]);
  const pinnedPreviewText = recentMemoryProblemPreview ?? lastSentDisplayText;
  const pinnedCompactPreviewText = useMemo(() => {
    const compact = pinnedPreviewText.replace(/\s+/g, ' ').trim();
    return compact.length > 180 ? `${compact.slice(0, 177)}…` : compact;
  }, [pinnedPreviewText]);
  const pinnedPreviewUsesMemory = !!recentMemoryProblemPreview;
  // Reset the expand state whenever the pinned target/summary changes so a new
  // message never inherits the expanded state of an older one.
  useEffect(() => { setPinnedExpanded(false); }, [lastSentUserMessage?.eventId, recentMemoryProblemPreview]);

  const suppressLoadOlder = useCallback((durationMs = 1200) => {
    suppressLoadOlderUntilRef.current = Date.now() + durationMs;
  }, []);

  // Track tool.call and normalized file.change events to trigger file panel refresh
  const [filePanelRefreshTrigger, setFilePanelRefreshTrigger] = useState(0);
  const lastToolCallTsRef = useRef(0);
  useEffect(() => {
    if (historySignals.latestToolOrFileTs > lastToolCallTsRef.current) {
      lastToolCallTsRef.current = historySignals.latestToolOrFileTs;
      const id = setTimeout(() => setFilePanelRefreshTrigger((n) => n + 1), 1000);
      return () => clearTimeout(id);
    }
  }, [historySignals.latestToolOrFileTs]);

  // Split-screen file panel — width and open state are per-(serverId, sessionId)
  const [showFilePanel, setShowFilePanel] = useState(() => readPanelOpen(sessionId, serverId));
  const [filePanelWidth, setFilePanelWidth] = useState(() => readPanelWidth(sessionId, serverId));
  // GLOBAL toggle (not per-session): defaults open, synced across windows/tabs.
  const [desiredAgentsOpen, setDesiredAgentsOpen] = useState(readSdkAgentsOpen);
  // Explicit manual inspection of recent terminal/diagnostic rows when runningCount === 0.
  // Keyed to sessionId so switching tabs/servers resets inspection synchronously on render 1 (no 1-frame flash).
  const [inspectRecentAgentsState, setInspectRecentAgentsState] = useState<{ sessionId: string | null | undefined; open: boolean }>(() => ({
    sessionId,
    open: false,
  }));
  const inspectRecentAgentsOpen = inspectRecentAgentsState.sessionId === sessionId && inspectRecentAgentsState.open;
  const setInspectRecentAgentsOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setInspectRecentAgentsState((current) => {
      const prevOpen = current.sessionId === sessionId && current.open;
      const resolved = typeof next === 'function' ? next(prevOpen) : next;
      return current.sessionId === sessionId && current.open === resolved
        ? current
        : { sessionId, open: resolved };
    });
  }, [sessionId]);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const filePanelWidthRef = useRef(filePanelWidth);
  filePanelWidthRef.current = filePanelWidth;
  // Keep this window's toggle in sync when the global switch flips elsewhere
  // (another open chat window, or another browser tab).
  useEffect(() => {
    const onChange = () => setDesiredAgentsOpen(readSdkAgentsOpen());
    window.addEventListener(SDK_AGENTS_OPEN_EVENT, onChange);
    window.addEventListener('storage', onChange);
    return () => {
      window.removeEventListener(SDK_AGENTS_OPEN_EVENT, onChange);
      window.removeEventListener('storage', onChange);
    };
  }, []);

  // Re-load per-session values when (serverId, sessionId) changes
  const panelScopeKey = `${serverId ?? ''}\0${sessionId ?? ''}`;
  const prevPanelScopeKeyRef = useRef(panelScopeKey);
  useEffect(() => {
    if (panelScopeKey === prevPanelScopeKeyRef.current) return;
    prevPanelScopeKeyRef.current = panelScopeKey;
    setShowFilePanel(readPanelOpen(sessionId, serverId));
    setFilePanelWidth(readPanelWidth(sessionId, serverId));
    setInspectRecentAgentsOpen(false);
  }, [panelScopeKey, serverId, sessionId]);

  const toggleFilePanel = useCallback(() => {
    setShowFilePanel((v) => {
      const next = !v;
      try { localStorage.setItem(panelOpenKey(sessionId, serverId), next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, [serverId, sessionId]);

  const setDesiredAgentsPanelOpen = useCallback((next: boolean) => {
    // Persist + broadcast; every window's listener (incl. this one) updates state.
    writeSdkAgentsOpen(next);
  }, []);

  const onDragStart = useCallback((e: MouseEvent) => {
    e.preventDefault();
    dragStateRef.current = { startX: e.clientX, startWidth: filePanelWidthRef.current };
    const onMove = (ev: MouseEvent) => {
      if (!dragStateRef.current) return;
      const delta = dragStateRef.current.startX - ev.clientX;
      const maxW = Math.floor(window.innerWidth * FILE_PANEL_MAX_RATIO);
      const newW = Math.max(FILE_PANEL_MIN, Math.min(maxW, dragStateRef.current.startWidth + delta));
      setFilePanelWidth(newW);
    };
    const onUp = () => {
      try { localStorage.setItem(panelWidthKey(sessionId, serverId), String(filePanelWidthRef.current)); } catch { /* ignore */ }
      dragStateRef.current = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, [serverId, sessionId]);

  const openFilePreview = useCallback((
    path: string,
    preferDiff = false,
    previewViewMode?: HtmlPreviewViewMode,
  ) => {
    if (!onPreviewFile) return;
    const resolvedPath = resolvePreviewPath(path, workdir);
    const viewMode = previewViewMode ?? (preferDiff ? 'diff' : 'source');
    onPreviewFile({
      path: resolvedPath,
      sessionName: fileScopeSessionName,
      preferDiff: viewMode === 'diff' && preferDiff,
      previewViewMode: viewMode,
      preview: { status: 'loading', path: resolvedPath },
      rootPath: workdir ?? undefined,
      sourcePreviewLive: false,
    });
  }, [fileScopeSessionName, onPreviewFile, workdir]);

  const handlePathClick = useCallback((path: string) => {
    openFilePreview(path, false);
  }, [openFilePreview]);

  const handleFileChangeOpen = useCallback((path: string, preferDiff = false) => {
    openFilePreview(path, preferDiff);
  }, [openFilePreview]);

  const mapPreviewDispatchError = useCallback((err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('WebSocket not connected') || msg.includes('daemon_offline') || msg.includes('503')) {
      return t('upload.daemon_offline');
    }
    return t('file_browser.preview_error');
  }, [t]);

  const handleHtmlPreview = useCallback((path: string) => {
    if (!ws || typeof ws.fsReadFile !== 'function') {
      setHtmlFullscreenPreview({
        status: 'error',
        path,
        error: t('file_browser.preview_error'),
      });
      return;
    }
    try {
      const requestId = ws.fsReadFile(path, fileScopeSessionName, { chatFileReference: true });
      setHtmlFullscreenPreview({ status: 'loading', path, requestId });
    } catch (err) {
      setHtmlFullscreenPreview({
        status: 'error',
        path,
        error: mapPreviewDispatchError(err),
      });
    }
  }, [fileScopeSessionName, mapPreviewDispatchError, t, ws]);

  const closeHtmlFullscreenPreview = useCallback(() => {
    setHtmlFullscreenPreview(null);
  }, []);

  useEffect(() => {
    if (!ws || typeof ws.onMessage !== 'function' || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return undefined;
    return ws.onMessage((msg) => {
      if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
      if ((msg as { type?: unknown }).type === QUICK_COLLAB_WS_MSG.THREAD_CLOSED) {
        const tid = (msg as { threadId?: unknown }).threadId;
        if (typeof tid === 'string' && tid) markQuickCollabThreadClosed(tid);
        return;
      }
      if ((msg as { type?: unknown }).type === QUICK_COLLAB_VOTE_WS_MSG) {
        const vote = (msg as unknown as Partial<QuickCollabVoteUpdatedFrame>).vote;
        if (vote && typeof vote.id === 'string') {
          setQuickCollabVoteUpdate(vote, {
            serverId: serverId ?? vote.hostServerId,
            relayOrigin: normalizedPropRelayOrigin,
          });
        }
        return;
      }
      if ((msg as { type?: unknown }).type === ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED) {
        const alert = (msg as { alert?: unknown }).alert;
        if (alert && typeof alert === 'object') {
          setAdvisoryCouncilDriftAlertUpdate(alert as Parameters<typeof setAdvisoryCouncilDriftAlertUpdate>[0], {
            serverId,
            relayOrigin: normalizedPropRelayOrigin,
          });
        }
        return;
      }
      if ((msg as { type?: unknown }).type === QUICK_COLLAB_ADD_APPROVAL_WS_MSG) {
        if (!resolvedAccountReady) return;
        const approval = (msg as unknown as Partial<QuickCollabAddApprovalUpdatedFrame>).approval;
        if (approval && typeof approval.id === 'string') {
          setQuickCollabAddApprovalUpdate(approval, {
            serverId: serverId ?? approval.hostServerId,
            relayOrigin: resolvedExternalRelayOrigin,
            accountUserId: resolvedAccountUserId ?? null,
          });
        }
        return;
      }
      if (msg.type !== 'fs.read_response') return;
      setHtmlFullscreenPreview((current) => {
        if (!current || current.status !== 'loading' || current.requestId !== msg.requestId) return current;
        if (msg.status === 'error') {
          const error = msg.error === FS_READ_ERROR_CODES.FILE_TOO_LARGE
            ? t('chat.html_preview_too_large', 'HTML file is too large to render safely.')
            : t('file_browser.preview_error', 'Preview unavailable');
          return { status: 'error', path: current.path, error };
        }
        const next = { status: 'ok' as const, path: msg.resolvedPath ?? current.path, content: msg.content ?? '' };
        return openHtmlPreviewInNewWindow(next) ? null : next;
      });
    });
  }, [normalizedPropRelayOrigin, resolvedAccountReady, resolvedAccountUserId, resolvedExternalRelayOrigin, serverId, t, ws]);

  const handleUrlClick = useCallback((url: string) => {
    setCopiedExternalUrl(null);
    setPendingUrl(url);
  }, []);

  const mapDownloadError = useCallback((err: unknown, pathRequest = false): string => (
    localizeChatDownloadError(err, t, { pathRequest })
  ), [t]);

  const requestPathDownloadId = useCallback((path: string): Promise<{
    downloadId: string;
    resolvedPath: string;
    matchCount: number;
  }> => (
    new Promise((resolve, reject) => {
      if (!ws) {
        reject(new Error(t('upload.daemon_offline')));
        return;
      }
      let unsub: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        unsub?.();
      };
      try {
        const reqId = ws.fsReadFile(path, fileScopeSessionName, { chatFileReference: true });
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(t('upload.download_timeout')));
        }, 30_000);
        unsub = ws.onMessage((msg) => {
          if (msg.type !== 'fs.read_response' || msg.requestId !== reqId) return;
          cleanup();
          if (typeof msg.downloadId === 'string' && msg.downloadId.trim()) {
            resolve({
              downloadId: msg.downloadId,
              resolvedPath: typeof msg.resolvedPath === 'string' ? msg.resolvedPath : path,
              matchCount: typeof msg.resolutionMatchCount === 'number' ? msg.resolutionMatchCount : 1,
            });
            return;
          }
          if (msg.status === 'error') {
            const cause = Object.assign(new Error(String(msg.error ?? 'download_failed')), {
              attemptedLocations: msg.attemptedLocations,
            });
            reject(new Error(mapDownloadError(cause, true)));
            return;
          }
          reject(new Error(t('upload.download_failed')));
        });
      } catch (err) {
        cleanup();
        reject(new Error(mapDownloadError(err, true)));
      }
    })
  ), [fileScopeSessionName, mapDownloadError, t, ws]);

  const tailIncognito = events.length > 0 && isIncognitoSession(events[events.length - 1]?.payload);
  const isIncognitoChat = useMemo(
    () => !!incognito || isIncognitoSession(sessions?.find((s) => s.name === sessionId)) || tailIncognito,
    [incognito, sessionId, sessions, tailIncognito],
  );
  const imageCacheScope = useMemo(() => {
    const authScope = getCurrentAuthScope(resolvedExternalRelayOrigin, resolvedAccountUserId);
    const base = isIncognitoChat
      ? `incognito:${serverId ?? 'local'}:${sessionId ?? 'unknown'}`
      : (serverId ? `server:${serverId}` : `session:${sessionId ?? 'unknown'}`);
    const acctKey = resolvedAccountReady ? encodeURIComponent(authScope.userId ?? '') : '__unresolved__';
    return `${base}:relay:${encodeURIComponent(authScope.origin)}:acct:${acctKey}:sess:${encodeURIComponent(fileScopeSessionName ?? '')}`;
  }, [fileScopeSessionName, isIncognitoChat, resolvedAccountReady, resolvedAccountUserId, resolvedExternalRelayOrigin, serverId, sessionId]);

  // tsk_5rf: this used to carry its own copy of the fs.read_response loader and
  // accepted ONLY base64. After 6a169ad3c the daemon answers image previews with
  // metadata plus a download handle, so that copy rejected every streamed image
  // and the chat thumbnail vanished while FileBrowser (the other copy) kept
  // working. There is now one shared loader, so a contract change cannot fix one
  // surface and silently break the other.
  const attachmentGraceTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; scope: string }>>(new Map());
  const clearAttachmentGraceTimer = useCallback((path: string) => {
    const entry = attachmentGraceTimersRef.current.get(path);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      attachmentGraceTimersRef.current.delete(path);
    }
  }, []);
  const clearAttachmentGraceTimersForScope = useCallback((scope: string) => {
    for (const [path, entry] of [...attachmentGraceTimersRef.current.entries()]) {
      if (entry.scope === scope) {
        clearTimeout(entry.timer);
        attachmentGraceTimersRef.current.delete(path);
      }
    }
  }, []);

  const handleImagePreview = useMemo<ChatLocalImagePreviewLoader>(() => {
    const cacheScope = imageCacheScope;
    const scopeKey = `${cacheScope}:cwd:${workdir ?? ''}`;
    const resolveKey = (path: string) => buildChatImageCacheKey(cacheScope, path, workdir);
    const ATTACHMENT_PREVIEW_REVALIDATE_AFTER_MS = 10_000;
    const persist = !isIncognitoChat;
    const loader: ChatLocalImagePreviewLoader = (path: string) => {
      const cacheKey = resolveKey(path);
      const localPreviewUrl = getAttachmentPreview(path, attachmentPreviewScope);
      if (localPreviewUrl) {
        return Promise.resolve({
          dataUrl: localPreviewUrl,
          alt: path.split(/[/\\]/).pop() || path,
          onLoadFailed: () => {
            forgetAttachmentPreview(path, localPreviewUrl, attachmentPreviewScope);
          },
        });
      }
      return getCachedChatLocalImagePreview(
        cacheKey,
        () => {
          if (!matchedWs || typeof matchedWs.fsReadFile !== 'function' || typeof matchedWs.onMessage !== 'function') {
            return Promise.reject(new Error(t('file_browser.preview_error')));
          }
          return loadFsLocalImagePreview(matchedWs, path, {
            sessionName: fileScopeSessionName,
            serverId: serverId ?? undefined,
            chatFileReference: true,
            timeoutMs: 30_000,
            errorMessage: t('file_browser.preview_error'),
            timeoutMessage: t('upload.download_timeout'),
          });
        },
        Date.now(),
        {
          persist,
          materializeStream: true,
        },
      );
    };
    loader.scopeKey = scopeKey;
    loader.peek = (path: string) => {
      const localPreviewUrl = getAttachmentPreview(path, attachmentPreviewScope);
      if (localPreviewUrl) {
        return {
          result: {
            dataUrl: localPreviewUrl,
            alt: path.split(/[/\\]/).pop() || path,
            onLoadFailed: () => {
              forgetAttachmentPreview(path, localPreviewUrl, attachmentPreviewScope);
            },
          },
          isMaterialized: true,
          loaded: true,
        };
      }
      return peekCachedChatLocalImagePreview(resolveKey(path), Date.now(), { persist });
    };
    loader.markLoaded = (path: string) => {
      markChatLocalImagePreviewLoaded(resolveKey(path));
    };
    loader.revalidate = (path: string, opts?: { force?: boolean }) => {
      if (!matchedWs || typeof matchedWs.fsReadFile !== 'function' || typeof matchedWs.onMessage !== 'function') {
        return Promise.resolve({ status: 'error' });
      }
      const now = Date.now();
      const attachmentMeta = getAttachmentPreviewMeta(path, attachmentPreviewScope);
      // Avoid redundant round-trips for freshly uploaded composer attachments
      // unless explicitly forced (e.g. new message, foreground return, or manual retry)
      // or aged. Schedule one follow-up check when the grace window expires if still mounted.
      if (attachmentMeta && !opts?.force) {
        const elapsed = now - attachmentMeta.createdAt;
        if (elapsed < ATTACHMENT_PREVIEW_REVALIDATE_AFTER_MS) {
          const existingTimer = attachmentGraceTimersRef.current.get(path);
          if (!existingTimer || existingTimer.scope !== scopeKey) {
            if (existingTimer) clearTimeout(existingTimer.timer);
            const delay = Math.max(0, ATTACHMENT_PREVIEW_REVALIDATE_AFTER_MS - elapsed);
            const timer = setTimeout(() => {
              const live = attachmentGraceTimersRef.current.get(path);
              if (live?.timer === timer) attachmentGraceTimersRef.current.delete(path);
              const subscribed = getSubscribedChatImagePathsForScope(cacheScope);
              if (!subscribed.includes(path)) return;
              void loader.revalidate?.(path);
            }, delay);
            attachmentGraceTimersRef.current.set(path, { timer, scope: scopeKey });
          }
          return Promise.resolve({ status: 'skipped_cooldown' });
        }
      }
      clearAttachmentGraceTimer(path);
      const cacheKey = resolveKey(path);
      const capturedAttachmentUrl = attachmentMeta?.url;
      return revalidateCachedChatLocalImagePreview(
        cacheKey,
        (cachedVersion) => loadFsLocalImagePreview(matchedWs, path, {
          sessionName: fileScopeSessionName,
          serverId: serverId ?? undefined,
          chatFileReference: true,
          cachedVersion,
          timeoutMs: 30_000,
          errorMessage: t('file_browser.preview_error'),
          timeoutMessage: t('upload.download_timeout'),
        }),
        now,
        {
          force: opts?.force,
          persist,
          materializeStream: true,
          hasVisibleFallback: Boolean(capturedAttachmentUrl),
          onReplaced: capturedAttachmentUrl
            ? () => { forgetAttachmentPreview(path, capturedAttachmentUrl, attachmentPreviewScope); }
            : undefined,
          onDeleted: capturedAttachmentUrl
            ? () => { forgetAttachmentPreview(path, capturedAttachmentUrl, attachmentPreviewScope); }
            : undefined,
        },
      );
    };
    loader.subscribe = (path: string, listener) => (
      subscribeChatLocalImagePreview(resolveKey(path), listener)
    );
    return loader;
  }, [attachmentPreviewScope, clearAttachmentGraceTimer, fileScopeSessionName, imageCacheScope, isIncognitoChat, matchedWs, serverId, t, workdir]);

  // Coalesced foreground resume revalidation for currently mounted local images
  // (covers tab switches, app resume, and window focus without polling).
  const lastResumeImageRevalidateAtRef = useRef(0);
  useEffect(() => {
    const cacheScope = imageCacheScope;
    const onForegroundResume = () => {
      if (!visible) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastResumeImageRevalidateAtRef.current < 1_500) return;
      const subscribedPaths = getSubscribedChatImagePathsForScope(cacheScope);
      if (subscribedPaths.length === 0) return;
      lastResumeImageRevalidateAtRef.current = now;
      for (const targetPath of subscribedPaths) {
        void handleImagePreview.revalidate?.(targetPath, { force: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onForegroundResume);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onForegroundResume);
      window.addEventListener('pageshow', onForegroundResume);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onForegroundResume);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onForegroundResume);
        window.removeEventListener('pageshow', onForegroundResume);
      }
    };
  }, [handleImagePreview, imageCacheScope, visible]);

  // Clean up only the departing scope's upload grace timers on scope switch or unmount,
  // never wiping timers freshly registered by child effects in the active scope.
  useEffect(() => {
    const scope = handleImagePreview.scopeKey ?? '';
    return () => {
      clearAttachmentGraceTimersForScope(scope);
    };
  }, [clearAttachmentGraceTimersForScope, handleImagePreview.scopeKey]);

  // Force-revalidate currently mounted local image previews whenever a new
  // message (completed assistant.text or appended user.message with text/attachments)
  // references the same path or basename, ignoring prepended history pagination.
  // Scans strictly from the tail and tracked active streams in O(1) for streaming
  // updates and prepends so large virtualized chats never touch prefix slots.
  const seenMessageEventKeysRef = useRef<Set<string> | null>(null);
  const activeStreamingEventIndicesRef = useRef<Map<string, number>>(new Map());
  const lastSeenTailEventIdRef = useRef<string | null>(null);
  const lastSeenEventsLenRef = useRef(0);
  const maxSeenEventTsRef = useRef(0);
  const priorImagePathsRef = useRef<Set<string>>(new Set());
  const lastAssistantScopeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const extractAttachmentPaths = (payload: Record<string, unknown> | undefined): string[] => {
      const list = payload?.attachments;
      if (!Array.isArray(list)) return [];
      const out: string[] = [];
      for (const item of list) {
        const daemonPath = (item as { daemonPath?: unknown } | null)?.daemonPath;
        if (typeof daemonPath === 'string' && daemonPath.length > 0) out.push(daemonPath);
      }
      return out;
    };

    const scope = handleImagePreview.scopeKey ?? '';
    const cacheScope = imageCacheScope;

    if (lastAssistantScopeRef.current !== scope) {
      lastAssistantScopeRef.current = scope;
      const seen = new Set<string>();
      const streaming = new Map<string, number>();
      const priorPaths = new Set<string>(getSubscribedChatImagePathsForScope(cacheScope));
      let maxTs = 0;
      const len = events.length;
      for (let i = 0; i < len; i += 1) {
        const ev = events[i];
        if (typeof ev.ts === 'number' && ev.ts > maxTs) maxTs = ev.ts;
        const payload = ev.payload as Record<string, unknown> | undefined;
        if (ev.type === 'assistant.text') {
          if (payload?.streaming) {
            streaming.set(ev.eventId, i);
          } else {
            seen.add(ev.eventId);
          }
        } else if (ev.type === 'user.message') {
          seen.add(ev.eventId);
          for (const p of extractAttachmentPaths(payload)) priorPaths.add(p);
        }
      }
      seenMessageEventKeysRef.current = seen;
      activeStreamingEventIndicesRef.current = streaming;
      priorImagePathsRef.current = priorPaths;
      lastSeenTailEventIdRef.current = len > 0 ? events[len - 1].eventId : null;
      lastSeenEventsLenRef.current = len;
      maxSeenEventTsRef.current = maxTs;
      return;
    }

    const len = events.length;
    if (len === 0) {
      activeStreamingEventIndicesRef.current.clear();
      lastSeenTailEventIdRef.current = null;
      lastSeenEventsLenRef.current = 0;
      return;
    }

    const seen = seenMessageEventKeysRef.current ?? (seenMessageEventKeysRef.current = new Set());
    const streaming = activeStreamingEventIndicesRef.current;
    const priorPaths = priorImagePathsRef.current;
    const prevTailId = lastSeenTailEventIdRef.current;
    const prevLen = lastSeenEventsLenRef.current;
    const subscribedPaths = getSubscribedChatImagePathsForScope(cacheScope);
    const now = Date.now();
    const toRevalidate = new Set<string>();

    const inspectNewEvent = (ev: typeof events[number], isStreamingCompletion: boolean) => {
      if (ev.type !== 'assistant.text' && ev.type !== 'user.message') return;
      const payload = ev.payload as Record<string, unknown> | undefined;
      if (ev.type === 'assistant.text' && payload?.streaming) return;
      if (seen.has(ev.eventId)) return;
      seen.add(ev.eventId);
      if (typeof ev.ts === 'number' && ev.ts > maxSeenEventTsRef.current) {
        maxSeenEventTsRef.current = ev.ts;
      }
      const attachmentPaths = ev.type === 'user.message' ? extractAttachmentPaths(payload) : [];
      if (subscribedPaths.length > 0 && (isStreamingCompletion || ev.type === 'assistant.text' || ev.type === 'user.message')) {
        const text = typeof payload?.text === 'string' ? payload.text : '';
        const matchesMessageText = createMessageImagePathMatcher(text);
        for (const candidate of subscribedPaths) {
          const matchesText = matchesMessageText(candidate);
          const matchesAttachment = attachmentPaths.includes(candidate);
          if (!matchesText && !matchesAttachment) continue;
          if (ev.type === 'user.message') {
            const attachmentMeta = getAttachmentPreviewMeta(candidate, attachmentPreviewScope);
            const isFreshFirstUpload = !priorPaths.has(candidate)
              && Boolean(attachmentMeta)
              && now - (attachmentMeta?.createdAt ?? now) < 10_000;
            if (isFreshFirstUpload) continue;
          }
          toRevalidate.add(candidate);
        }
      }
      for (const p of attachmentPaths) priorPaths.add(p);
    };

    const tailEv = events[len - 1];
    let foundTailIdx = -1;
    if (prevTailId !== null && tailEv.eventId === prevTailId) {
      foundTailIdx = len - 1;
    } else if (prevTailId !== null) {
      const scanFloor = Math.max(0, len - 64);
      for (let i = len - 1; i >= scanFloor; i -= 1) {
        if (events[i].eventId === prevTailId) {
          foundTailIdx = i;
          break;
        }
      }
    }

    // Check every tracked active streaming event in BOTH tail-unchanged and tail-changed paths,
    // compensating for prepended history shifts without scanning unrelated prefix slots.
    const lengthShift = foundTailIdx >= 0
      ? (len - 1 - foundTailIdx >= 0 ? len - prevLen : 0)
      : len - prevLen;
    const findTrackedStreamingEvent = (evId: string, lastIdx: number): number => {
      if (lastIdx >= 0 && lastIdx < len && events[lastIdx]?.eventId === evId) return lastIdx;
      const shiftedIdx = lastIdx + lengthShift;
      if (shiftedIdx >= 0 && shiftedIdx < len && events[shiftedIdx]?.eventId === evId) return shiftedIdx;
      if (foundTailIdx >= 0) {
        // Compute exact shift from matched previous tail position when available.
        const exactShift = foundTailIdx - (prevLen - 1);
        const exactIdx = lastIdx + exactShift;
        if (exactIdx >= 0 && exactIdx < len && events[exactIdx]?.eventId === evId) return exactIdx;
      }
      const scanFloor = Math.max(0, len - 64);
      for (let i = len - 1; i >= scanFloor; i -= 1) {
        if (events[i].eventId === evId) return i;
      }
      return -1;
    };

    for (const [evId, idx] of [...streaming.entries()]) {
      const resolvedIdx = findTrackedStreamingEvent(evId, idx);
      if (resolvedIdx < 0) {
        streaming.delete(evId);
        continue;
      }
      const candidate = events[resolvedIdx];
      if (candidate.type === 'assistant.text' && (candidate.payload as { streaming?: boolean } | undefined)?.streaming) {
        streaming.set(evId, resolvedIdx);
      } else {
        streaming.delete(evId);
        inspectNewEvent(candidate, true);
      }
    }

    if (prevTailId !== null && tailEv.eventId === prevTailId) {
      if (tailEv.type === 'assistant.text' && (tailEv.payload as { streaming?: boolean } | undefined)?.streaming) {
        streaming.set(tailEv.eventId, len - 1);
      }
    } else {
      const startIdx = foundTailIdx >= 0 ? foundTailIdx + 1 : Math.max(0, len - 64);
      const prevMaxTs = maxSeenEventTsRef.current;
      for (let i = startIdx; i < len; i += 1) {
        const ev = events[i];
        const payload = ev.payload as Record<string, unknown> | undefined;
        if (ev.type === 'assistant.text' && payload?.streaming) {
          streaming.set(ev.eventId, i);
          continue;
        }
        const evTs = typeof ev.ts === 'number' ? ev.ts : 0;
        const wasStreaming = streaming.delete(ev.eventId);
        if (foundTailIdx >= 0 || wasStreaming || evTs > prevMaxTs) {
          inspectNewEvent(ev, wasStreaming);
        }
      }
    }
    lastSeenTailEventIdRef.current = tailEv.eventId;
    lastSeenEventsLenRef.current = len;

    for (const candidate of subscribedPaths) {
      priorPaths.add(candidate);
    }

    if (visible) {
      for (const targetPath of toRevalidate) {
        void handleImagePreview.revalidate?.(targetPath, { force: true });
      }
    }
  }, [attachmentPreviewScope, events, handleImagePreview, imageCacheScope, visible]);

  const handleDownload = useCallback<ChatPathDownloadHandler>(async (path: string) => {
    if (!serverId || !ws) throw new Error(t('upload.daemon_offline'));
    const fileName = path.replace(/:\d+(?::\d+)?$/, '').split(/[/\\]/).pop() || undefined;
    // The save dialog must open first, inside the click that asked for it; any
    // await in front of it lets the browser refuse the picker. Choosing where
    // the file goes is also what lets the finished row offer "Show in folder"
    // — the same path the file browser downloads through.
    let destination: DirectPreviewDownloadDestination | null;
    try {
      destination = await selectPreviewDownloadDestination(fileName);
    } catch (error) {
      if (isFileUploadCanceled(error)) return;
      throw new Error(t('upload.download_failed'));
    }
    const { downloadAttachment } = await import('../api.js');
    const transfer = beginDownloadTransfer(fileName ?? path);
    const attempt = async (downloadId: string, signal: AbortSignal) => {
      const wiring = createDownloadTransferWiring(transfer.id);
      await downloadPreviewWithDirectFallback({
        ws,
        serverId,
        previewHandle: downloadId,
        suggestedName: fileName,
        sessionName: fileScopeSessionName,
        destination,
        httpFallback: () => {
          const externalRelayOrigin = resolvedExternalRelayOrigin;
          const opts = { skipR2Fallback: true, ...(externalRelayOrigin ? { externalRelayOrigin } : {}) };
          return sessionId
            ? downloadAttachment(serverId, downloadId, sessionId, signal, opts)
            : downloadAttachment(serverId, downloadId, undefined, signal, opts);
        },
        signal,
        onSaveReady: wiring.onSaveReady,
        onProgress: wiring.onProgress,
        onMode: wiring.onMode,
      });
      wiring.complete(destination);
    };
    // requestPathDownloadId already rejects with a user-facing message; mapping
    // it again would turn e.g. a timeout into a generic failure.
    const alreadyMapped = new WeakSet<object>();
    const requestDownloadId = async () => {
      try {
        return await requestPathDownloadId(path);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        alreadyMapped.add(error);
        throw error;
      }
    };
    const isStaleHandle = (err: unknown) => isPreviewHandleRefreshableFailure(err, isDirectFileTransferStaleHandleError);
    // A retry requests a fresh path handle, but keeps the same destination and
    // the direct/HTTP resume prefix owned by the transfer operation.
    setDownloadTransferRetry(transfer.id, async (signal) => {
      const next = await requestDownloadId();
      await attempt(next.downloadId, signal);
    });
    try {
      try {
        const first = await requestDownloadId();
        await attempt(first.downloadId, transfer.signal);
        if (first.matchCount > 1) {
          return t('upload.download_resolved_multiple', {
            path: first.resolvedPath,
            count: first.matchCount,
          });
        }
        if (first.resolvedPath !== path) {
          return t('upload.download_resolved_to', { path: first.resolvedPath });
        }
      } catch (err) {
        // A preview handle can expire between the request and the transfer:
        // fetch a fresh one once, keeping the same chosen destination.
        if (!isStaleHandle(err) || transfer.signal.aborted) throw err;
        const retry = await requestDownloadId();
        await attempt(retry.downloadId, transfer.signal);
        if (retry.matchCount > 1) {
          return t('upload.download_resolved_multiple', {
            path: retry.resolvedPath,
            count: retry.matchCount,
          });
        }
        if (retry.resolvedPath !== path) return t('upload.download_resolved_to', { path: retry.resolvedPath });
      }
    } catch (err) {
      if (isDownloadTransferPaused(transfer.id)) return;
      const canceled = isFileUploadCanceled(err) || transfer.signal.aborted;
      failDownloadTransfer(transfer.id, canceled);
      if (canceled) return;
      if (err instanceof Error && alreadyMapped.has(err)) throw err;
      throw new Error(mapDownloadError(err));
    }
  }, [fileScopeSessionName, mapDownloadError, requestPathDownloadId, resolvedExternalRelayOrigin, serverId, sessionId, t, ws]);

  const pathClickHandler = ws && !preview ? handlePathClick : undefined;
  const cloudDocClickHandler = onCloudDocClick;
  const remoteDesktopClickHandler = !preview ? onRemoteDesktopClick : undefined;
  const remoteDesktopQuoteHandler = !preview ? onQuote : undefined;
  const collabJumpHandler = !preview ? onCollabJump : undefined;
  const htmlPreviewHandler = ws && typeof ws.fsReadFile === 'function' && !preview ? handleHtmlPreview : undefined;
  const imagePreviewHandler = matchedWs && typeof matchedWs.fsReadFile === 'function' && !preview ? handleImagePreview : undefined;
  const fileChangeOpenHandler = ws && !preview && onPreviewFile ? handleFileChangeOpen : undefined;
  const urlClickHandler = !preview ? handleUrlClick : undefined;
  const downloadHandler = serverId && ws ? handleDownload : undefined;

  // The presentation choice is account-scoped and shared by every mounted
  // chat window. Geometry remains device-local in ZoomedTextDialog.
  const messagePinPreviewModePref = usePref<MessagePinPreviewMode>(
    messagePinsEnabled ? PREF_KEY_MESSAGE_PIN_PREVIEW_MODE : null,
    { parse: parseMessagePinPreviewMode },
  );
  const messagePinPreviewMode: MessagePinPreviewMode = messagePinPreviewModePref.value === 'text'
    ? 'text'
    : 'rendered';
  const handleMessagePinPreviewModeChange = useCallback((mode: MessagePinPreviewMode) => {
    if (mode === messagePinPreviewMode) return;
    void messagePinPreviewModePref.save(mode).catch((error) => {
      console.warn('[message-pins] failed to save preview mode:', error);
    });
  }, [messagePinPreviewMode, messagePinPreviewModePref]);
  const renderPinnedMessagePreview = useCallback((text: string, closePreview: () => void) => (
    <ChatMarkdown
      text={parseTimelineDisplayText(text)}
      onPathClick={pathClickHandler}
      onCloudDocClick={cloudDocClickHandler ? (docId) => {
        closePreview();
        cloudDocClickHandler(docId);
      } : undefined}
      onRemoteDesktopClick={remoteDesktopClickHandler ? (targetId) => {
        closePreview();
        remoteDesktopClickHandler(targetId);
      } : undefined}
      onRemoteDesktopQuote={remoteDesktopQuoteHandler ? (citation) => {
        closePreview();
        remoteDesktopQuoteHandler(citation);
      } : undefined}
      onUrlClick={urlClickHandler ? (url) => {
        closePreview();
        urlClickHandler(url);
      } : undefined}
      onDownload={downloadHandler}
      onHtmlPreview={htmlPreviewHandler}
      onImagePreview={imagePreviewHandler}
      onOpenLocalWebPreview={onOpenLocalWebPreview ? (target) => {
        closePreview();
        onOpenLocalWebPreview(target);
      } : undefined}
    />
  ), [cloudDocClickHandler, downloadHandler, htmlPreviewHandler, imagePreviewHandler, onOpenLocalWebPreview, pathClickHandler, remoteDesktopClickHandler, remoteDesktopQuoteHandler, urlClickHandler]);

  // Tool-call/detail visibility preference (shared cache via usePref):
  //   value === true  → developer view, show tool/file/thinking rows
  //   value === false → simple chat, summarize tools and hide other details
  //   value === null  → unset; defaults OFF with no chooser banner.
  const { enabled: nonDeveloperMode, setEnabled: setNonDeveloperMode } = useNonDeveloperMode();
  const showToolCallsPref = usePref<boolean>(PREF_KEY_SHOW_TOOL_CALLS, { parse: parseBooleanish });
  const showToolCalls = showToolCallsPref.value === true;
  const effectiveShowToolCalls = nonDeveloperMode ? false : showToolCalls;
  const hasSdkAgentEvents = historySignals.hasSdkAgentEvents;
  // Keyed by content so assistant blocks re-render only when a status changes.
  const liveAssignmentStatusesSignature = historySignals.assignmentStatusesSignature;
  const liveAssignmentStatuses = useMemo(
    () => (historySignals.assignmentsMap && historySignals.assignmentsMap.size > 0
      ? historySignals.assignmentsMap
      : EMPTY_LIVE_ASSIGNMENT_STATUSES),
    [liveAssignmentStatusesSignature, historySignals.assignmentsMap],
  );
  const [sdkAgentsTickActive, setSdkAgentsTickActive] = useState(false);
  const sdkAgentsTickerNow = useNowTicker(visible && sdkAgentsTickActive);
  const sdkAgentsEventNowRef = useRef(sdkAgentsTickerNow);
  const prevSdkEventsRef = useRef<readonly TimelineEvent[] | null>(null);
  if (hasSdkAgentEvents && prevSdkEventsRef.current !== historySignals.sdkAgentEvents) {
    prevSdkEventsRef.current = historySignals.sdkAgentEvents;
    sdkAgentsEventNowRef.current = Date.now();
  } else if (!hasSdkAgentEvents) {
    prevSdkEventsRef.current = historySignals.sdkAgentEvents;
  }
  const sdkAgentsNow = visible && sdkAgentsTickActive ? sdkAgentsTickerNow : sdkAgentsEventNowRef.current;
  const sdkAgentsStatus = useMemo(
    () => (hasSdkAgentEvents ? deriveSdkSubagentStatusRows(historySignals.sdkAgentEvents, sdkAgentsNow) : EMPTY_SDK_SUBAGENT_STATUS),
    [historySignals.sdkAgentEvents, hasSdkAgentEvents, sdkAgentsNow],
  );
  const runningAgentsCount = sdkAgentsStatus.runningCount;
  const hasAgentsStatusRows = sdkAgentsStatus.rows.length > 0 || sdkAgentsStatus.diagnostics.length > 0;
  // Preview cards reuse the existing Agents panel when background work exists.
  // The aggregator only accepts sdkSubagent events, so ordinary Bash tool calls
  // never make this control or panel appear.
  const canShowAgentsControl = !preview || hasAgentsStatusRows;
  const [autoAgentsOpenState, setAutoAgentsOpenState] = useState<SdkAgentsAutoOpenState>(() => ({
    sessionId,
    open: initialSdkAgentsAutoOpen({
      sessionId,
      canShowAgentsControl,
      hasAgentsStatusRows,
      desiredAgentsOpen,
      runningAgentsCount,
    }),
  }));
  const autoAgentsTimerRef = useRef<{
    id: ReturnType<typeof setTimeout>;
    kind: 'open' | 'close';
    sessionId: string | null | undefined;
  } | null>(null);
  const clearAutoAgentsTimer = useCallback(() => {
    const active = autoAgentsTimerRef.current;
    if (!active) return;
    clearTimeout(active.id);
    autoAgentsTimerRef.current = null;
  }, []);
  const setAutoAgentsOpen = useCallback((nextOpen: boolean, targetSessionId: string | null | undefined = sessionId) => {
    setAutoAgentsOpenState((current) => (
      current.sessionId === targetSessionId && current.open === nextOpen
        ? current
        : { sessionId: targetSessionId, open: nextOpen }
    ));
  }, [sessionId]);
  const effectiveAutoAgentsOpen = resolveEffectiveSdkAgentsAutoOpen(autoAgentsOpenState, {
    sessionId,
    canShowAgentsControl,
    hasAgentsStatusRows,
    desiredAgentsOpen,
    runningAgentsCount,
  });

  useEffect(() => () => clearAutoAgentsTimer(), [clearAutoAgentsTimer]);

  useEffect(() => {
    const sessionChanged = autoAgentsOpenState.sessionId !== sessionId;
    if (sessionChanged) {
      clearAutoAgentsTimer();
      const nextOpen = initialSdkAgentsAutoOpen({
        sessionId,
        canShowAgentsControl,
        hasAgentsStatusRows,
        desiredAgentsOpen,
        runningAgentsCount,
      });
      setAutoAgentsOpenState({ sessionId, open: nextOpen });
      if ((runningAgentsCount > 0 || !hasAgentsStatusRows) && inspectRecentAgentsOpen) {
        setInspectRecentAgentsOpen(false);
      }
      return;
    }

    // If the user already had recent inspection open when a live agent starts
    // under desiredAgentsOpen, promote to auto-open seamlessly (zero gap flash).
    if (runningAgentsCount > 0 && inspectRecentAgentsOpen) {
      setInspectRecentAgentsOpen(false);
      if (canShowAgentsControl && hasAgentsStatusRows && desiredAgentsOpen) {
        clearAutoAgentsTimer();
        setAutoAgentsOpen(true);
        return;
      }
    } else if (!hasAgentsStatusRows && inspectRecentAgentsOpen) {
      setInspectRecentAgentsOpen(false);
    }

    const action = resolveSdkAgentsTimerAction(effectiveAutoAgentsOpen, {
      canShowAgentsControl,
      hasAgentsStatusRows,
      desiredAgentsOpen,
      runningAgentsCount,
    });
    if (action === 'cancel') {
      clearAutoAgentsTimer();
      if ((!canShowAgentsControl || !hasAgentsStatusRows || !desiredAgentsOpen) && autoAgentsOpenState.open) {
        setAutoAgentsOpen(false);
      }
      return;
    }
    if (action === 'schedule-open') {
      if (autoAgentsTimerRef.current?.kind === 'open' && autoAgentsTimerRef.current.sessionId === sessionId) {
        return;
      }
      clearAutoAgentsTimer();
      const scheduledSessionId = sessionId;
      const id = setTimeout(() => {
        autoAgentsTimerRef.current = null;
        setAutoAgentsOpen(true, scheduledSessionId);
      }, SDK_AGENTS_AUTO_OPEN_DELAY_MS);
      autoAgentsTimerRef.current = { id, kind: 'open', sessionId: scheduledSessionId };
      return;
    }
    if (action === 'schedule-close') {
      if (autoAgentsTimerRef.current?.kind === 'close' && autoAgentsTimerRef.current.sessionId === sessionId) {
        return;
      }
      clearAutoAgentsTimer();
      const scheduledSessionId = sessionId;
      const id = setTimeout(() => {
        autoAgentsTimerRef.current = null;
        setAutoAgentsOpen(false, scheduledSessionId);
      }, SDK_AGENTS_AUTO_CLOSE_GRACE_MS);
      autoAgentsTimerRef.current = { id, kind: 'close', sessionId: scheduledSessionId };
    }
  }, [
    autoAgentsOpenState.open,
    autoAgentsOpenState.sessionId,
    canShowAgentsControl,
    clearAutoAgentsTimer,
    desiredAgentsOpen,
    effectiveAutoAgentsOpen,
    hasAgentsStatusRows,
    inspectRecentAgentsOpen,
    runningAgentsCount,
    sessionId,
    setAutoAgentsOpen,
    setInspectRecentAgentsOpen,
  ]);

  const toggleAgentsPanel = useCallback(() => {
    clearAutoAgentsTimer();
    if (runningAgentsCount === 0 && hasAgentsStatusRows) {
      if (effectiveAutoAgentsOpen) {
        setAutoAgentsOpen(false);
        setInspectRecentAgentsOpen(false);
        return;
      }
      setInspectRecentAgentsOpen((open) => !open);
      return;
    }
    setInspectRecentAgentsOpen(false);
    const nextDesired = !desiredAgentsOpen;
    setDesiredAgentsPanelOpen(nextDesired);
    if (nextDesired && runningAgentsCount > 0 && canShowAgentsControl && hasAgentsStatusRows) {
      setAutoAgentsOpen(true);
    } else if (!nextDesired) {
      setAutoAgentsOpen(false);
    }
  }, [
    canShowAgentsControl,
    clearAutoAgentsTimer,
    desiredAgentsOpen,
    effectiveAutoAgentsOpen,
    hasAgentsStatusRows,
    runningAgentsCount,
    setAutoAgentsOpen,
    setDesiredAgentsPanelOpen,
    setInspectRecentAgentsOpen,
  ]);

  // Asymmetric hysteresis prevents 0->1->0 transient flash and 1->0->1
  // close/reopen jitter between sequential tasks, while keeping manual toggles
  // and tab/server switches immediate.
  const showAgentsPane = canShowAgentsControl
    && hasAgentsStatusRows
    && ((desiredAgentsOpen && effectiveAutoAgentsOpen) || inspectRecentAgentsOpen);
  useEffect(() => {
    const next = runningAgentsCount > 0 && showAgentsPane;
    setSdkAgentsTickActive((prev) => (prev === next ? prev : next));
  }, [runningAgentsCount, showAgentsPane]);
  const canShowFilePanel = !preview && !hideFilePanel && !!ws;
  useLayoutEffect(() => {
    const titlebar = chatTitlebarRef.current;
    if (!titlebar) return undefined;
    const actions = chatTopActionsRef.current;
    if (!actions) {
      titlebar.style.removeProperty('--chat-top-actions-reserve');
      return undefined;
    }
    const update = () => {
      const reserve = getChatTopActionsReserve(actions);
      if (reserve == null) {
        titlebar.style.removeProperty('--chat-top-actions-reserve');
      } else {
        titlebar.style.setProperty('--chat-top-actions-reserve', `${reserve}px`);
      }
    };
    update();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(actions);
    window.addEventListener('resize', update);
    window.addEventListener(UI_SCALE_EVENT, update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener(UI_SCALE_EVENT, update);
    };
  }, [canShowAgentsControl, canShowFilePanel, onForceSync]);

  // Preview cards (SubSessionCard) are small thumbnails; slice events to a
  // bounded tail BEFORE buildViewItems so it doesn't walk thousands of items
  // every time a sub-session card mounts/updates. Normal chat (the active
  // session pane / sub-session window) keeps the full list so "load older"
  // and infinite scroll-back continue to work — only the rendered slice is
  // capped further down (`renderedViewItems`).
  const rawSourceEvents = useMemo(
    () => (preview && events.length > PREVIEW_EVENT_TAIL_LIMIT
      ? events.slice(-PREVIEW_EVENT_TAIL_LIMIT)
      : events),
    [preview, events],
  );
  const localizeTimelineEvent = useCallback(
    (event: TimelineEvent) => localizeDaemonUserNoticeEvent(event, t),
    [t, i18n?.resolvedLanguage],
  );
  const readerRetentionScopeKey = sessionId ? `${serverId ?? ''}:${sessionId}` : (serverId ?? '');
  const readerRetentionScopeRef = useRef<string>(readerRetentionScopeKey);
  const readerRetentionStateRef = useRef<ReaderRetentionState>({
    extra: 0,
    lastTailKey: rawSourceEvents[rawSourceEvents.length - 1]?.eventId ?? null,
  });
  const rawTailKey = rawSourceEvents[rawSourceEvents.length - 1]?.eventId ?? null;
  if (readerRetentionScopeRef.current !== readerRetentionScopeKey) {
    readerRetentionScopeRef.current = readerRetentionScopeKey;
    readerRetentionStateRef.current = { extra: 0, lastTailKey: rawTailKey };
  } else {
    readerRetentionStateRef.current = advanceReaderRetentionState(readerRetentionStateRef.current, {
      active: !preview && !autoScrollRef.current,
      tailKey: rawTailKey,
      findIndexByKey: (key) => rawSourceEvents.findIndex((ev) => ev.eventId === key),
      length: rawSourceEvents.length,
      maxExtra: READER_WINDOW_EXTRA_LIMIT_CAP,
    });
  }
  const effectiveRenderLimit = preview
    ? PREVIEW_RENDER_ITEM_LIMIT
    : renderItemLimit + readerRetentionStateRef.current.extra;
  // Derived from a window of recent events, not the whole session: the renderer
  // only ever shows `effectiveRenderLimit` items, and deriving thousands to
  // discard all but a hundred was the largest per-update cost in a long
  // conversation. See `buildViewItemsTail`. Daemon notices are localized only
  // on the sliced window events rather than copying the full history on every chunk.
  const derivedTail = useMemo(
    () => buildViewItemsTail(rawSourceEvents, effectiveShowToolCalls, effectiveRenderLimit, localizeTimelineEvent, nonDeveloperMode),
    [rawSourceEvents, effectiveShowToolCalls, effectiveRenderLimit, localizeTimelineEvent, nonDeveloperMode],
  );
  const viewItems = derivedTail.items;
  const windowEvents = derivedTail.windowEvents;
  const prevMergedSubmittedAskAnswersRef = useRef<Readonly<Record<string, string>> | null>(null);
  const mergedSubmittedAskAnswers = useMemo(() => {
    const next = mergeSubmittedAskAnswersAcrossHistory(
      windowEvents,
      historySignals,
      submittedAskAnswers,
      contextSubmittedAnswers,
      authoritativeQuestions,
      sessionId,
      resolvedAskRecords,
      prevMergedSubmittedAskAnswersRef.current,
    );
    prevMergedSubmittedAskAnswersRef.current = next;
    return next;
  }, [windowEvents, historySignals.pendingAsyncAskEntries, historySignals.trailingAskEvent, submittedAskAnswers, contextSubmittedAnswers, authoritativeQuestions, sessionId, resolvedAskRecords]);
  useEffect(() => {
    if (!scopedDismissal) {
      seenContextSubmittedRef.current.clear();
      return;
    }
    const seen = seenContextSubmittedRef.current;
    for (const entry of collectSeenContextSubmittedAskIds(windowEvents, historySignals, contextSubmittedAnswers, sessionId, resolvedAskRecords)) {
      seen.set(entry.cardKey, {
        sessionName: entry.sessionName,
        ...(entry.eventId ? { eventId: entry.eventId } : {}),
        ...(entry.toolUseId ? { toolUseId: entry.toolUseId } : {}),
      });
    }
    const idsToClear: string[] = [];
    for (const [cardKey, ids] of [...seen.entries()]) {
      const stillPresent = resolvedAskRecords
        ? Boolean(findAskQuestionResolvedRecord(resolvedAskRecords, ids.sessionName, ids.toolUseId ?? '', ids.eventId)?.answer)
        : getPendingQuestionMapValue(contextSubmittedAnswers, ids.sessionName, ids.toolUseId ?? '', ids.eventId) !== undefined;
      if (!stillPresent) {
        seen.delete(cardKey);
        if (ids.eventId) idsToClear.push(ids.eventId);
        else if (ids.toolUseId) idsToClear.push(ids.toolUseId);
      }
    }
    if (idsToClear.length === 0) return;
    setSubmittedAskState((prev) => {
      if (prev.scopeKey !== askScopeKey) return prev;
      let changed = false;
      const next = { ...prev.answers };
      for (const id of idsToClear) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? { scopeKey: askScopeKey, answers: next } : prev;
    });
  }, [scopedDismissal, contextSubmittedAnswers, resolvedAskRecords, historySignals.pendingAsyncAskEntries, historySignals.trailingAskEvent, askScopeKey, sessionId]);
  const inlineDismissedPredicate = useMemo(
    () => (resolvedAskRecords || closedQuestions) && sessionId
      ? (eventId: string, toolUseId: string) => (
          getPendingQuestionClosureDisposition(closedQuestions, sessionId, toolUseId, eventId, resolvedAskRecords) === 'inline_dismissed'
        )
      : undefined,
    [closedQuestions, resolvedAskRecords, sessionId],
  );
  const windowAskAnswerMap = useMemo(
    () => resolveAskQuestionAnswerMap(windowEvents, mergedSubmittedAskAnswers, inlineDismissedPredicate),
    [windowEvents, mergedSubmittedAskAnswers, inlineDismissedPredicate],
  );
  const historicalAskAnswerMap = useMemo(
    () => resolveHistoricalAskAnswerMap(
      historySignals.askLifecycleEntries,
      historySignals.toolBoundaries,
      mergedSubmittedAskAnswers,
      inlineDismissedPredicate,
    ),
    [historySignals.askLifecycleEntries, historySignals.toolBoundaries, mergedSubmittedAskAnswers, inlineDismissedPredicate],
  );
  const askAnswerMap = useMemo(() => {
    if (historicalAskAnswerMap.size === 0) return windowAskAnswerMap;
    if (windowAskAnswerMap.size === 0) return historicalAskAnswerMap;
    const combined = new Map(historicalAskAnswerMap);
    for (const [eventId, answer] of windowAskAnswerMap.entries()) {
      combined.set(eventId, answer);
    }
    return combined;
  }, [windowAskAnswerMap, historicalAskAnswerMap]);
  const failedFallbackToolIds = useMemo(() => {
    const set = new Set<string>();
    for (const ev of windowEvents) {
      if (ev.type === 'tool.result' && isFailedToolResultPayload(ev.payload)) {
        const tid = extractToolResultIdentity(ev.payload);
        if (tid) set.add(tid);
      }
    }
    return set;
  }, [windowEvents]);
  const mergedViewEventById = useMemo(() => {
    const byId = new Map<string, TimelineEvent>();
    for (const item of viewItems) {
      if (item.type === 'event' && item.event?.eventId) {
        byId.set(item.event.eventId, item.event);
      }
    }
    return byId;
  }, [viewItems]);
  const dockedPendingAskEntries = useMemo<DockedPendingAskEntry[]>(() => {
    if (preview || !onAskAnswer) return [];
    const candidateEntries: Array<{
      index: number;
      event: TimelineEvent;
      questionsOverride?: AskQuestionItem[];
      toolUseIdOverride?: string;
    }> = [];
    for (const entry of historySignals.pendingAsyncAskEntries) {
      const ev = mergedViewEventById.get(entry.event.eventId) ?? entry.event;
      candidateEntries.push({ index: entry.index, event: ev });
    }
    if (historySignals.trailingAskQuestion && historySignals.trailingAskEvent) {
      const ev = mergedViewEventById.get(historySignals.trailingAskEvent.eventId) ?? historySignals.trailingAskEvent;
      candidateEntries.push({
        index: historySignals.trailingAskStopIndex >= 0 ? historySignals.trailingAskStopIndex : Number.MAX_SAFE_INTEGER,
        event: ev,
        ...(ev.type === 'tool.call'
          ? {
              questionsOverride: normalizeAskQuestionsPayload(historySignals.trailingAskQuestion.questions),
              toolUseIdOverride: historySignals.trailingAskQuestion.toolUseId,
            }
          : {}),
      });
    }
    if (candidateEntries.length === 0) return [];
    const resolved: Array<DockedPendingAskEntry & { index: number }> = [];
    const seenEventIds = new Set<string>();
    const seenToolIds = new Set<string>();
    for (const candidate of candidateEntries) {
      const ev = candidate.event;
      if (!ev.eventId || ev.hidden) continue;
      const tid = resolveAskQuestionEventToolUseId(ev);
      if (ev.type === 'tool.call' && tid && failedFallbackToolIds.has(tid)) continue;
      if (seenEventIds.has(ev.eventId)) continue;
      if (tid && seenToolIds.has(tid)) continue;
      const ownerSession = ev.sessionId || sessionId || '';
      const disposition = getPendingQuestionClosureDisposition(closedQuestions, ownerSession, tid, ev.eventId, resolvedAskRecords);
      if (disposition === 'answered' || disposition === 'inline_dismissed') continue;
      const hasContextAnswer = resolvedAskRecords
        ? Boolean(findAskQuestionResolvedRecord(resolvedAskRecords, ownerSession, tid, ev.eventId)?.answer)
        : getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId) !== undefined;
      if (
        askAnswerMap.has(ev.eventId)
        || Boolean(mergedSubmittedAskAnswers[ev.eventId])
        || (!ev.eventId && tid && Boolean(mergedSubmittedAskAnswers[tid]))
        || hasContextAnswer
      ) {
        continue;
      }
      seenEventIds.add(ev.eventId);
      if (tid) seenToolIds.add(tid);
      const questionsOverride = ev.type === 'tool.call'
        ? (candidate.questionsOverride ?? extractAskQuestionsFromToolCallPayload(ev.payload))
        : undefined;
      resolved.push({
        index: candidate.index,
        event: ev,
        toolUseId: tid,
        ...(ev.type === 'tool.call'
          ? {
              questionsOverride,
              toolUseIdOverride: candidate.toolUseIdOverride ?? tid,
            }
          : {}),
      });
    }
    resolved.sort((a, b) => a.index - b.index);
    return resolved.map(({ index: _index, ...entry }) => entry);
  }, [
    preview,
    onAskAnswer,
    historySignals.pendingAsyncAskEntries,
    historySignals.trailingAskQuestion,
    historySignals.trailingAskEvent,
    historySignals.trailingAskStopIndex,
    mergedViewEventById,
    failedFallbackToolIds,
    closedQuestions,
    resolvedAskRecords,
    askAnswerMap,
    mergedSubmittedAskAnswers,
    contextSubmittedAnswers,
    sessionId,
  ]);
  const isInlineTimelineAskPending = (ev: TimelineEvent): boolean => {
    if (dockedEventIdSet.has(ev.eventId)) return true;
    if (preview || !isInteractiveNonBlockingAskEvent(ev)) return false;
    const tid = resolveAskQuestionEventToolUseId(ev);
    if (ev.type === 'tool.call' && tid && failedFallbackToolIds.has(tid)) return false;
    if (askAnswerMap.has(ev.eventId)) return false;
    if (mergedSubmittedAskAnswers[ev.eventId] || (!ev.eventId && tid && mergedSubmittedAskAnswers[tid])) return false;
    const ownerSession = ev.sessionId || sessionId || '';
    const hasContextAnswer = resolvedAskRecords
      ? Boolean(findAskQuestionResolvedRecord(resolvedAskRecords, ownerSession, tid, ev.eventId)?.answer)
      : getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId) !== undefined;
    if (hasContextAnswer) return false;
    const disposition = getPendingQuestionClosureDisposition(closedQuestions, ownerSession, tid, ev.eventId, resolvedAskRecords);
    if (disposition === 'answered' || disposition === 'inline_dismissed') return false;
    return true;
  };
  const dockedEventIdSet = useMemo(
    () => new Set(dockedPendingAskEntries.map((entry) => entry.event.eventId)),
    [dockedPendingAskEntries],
  );
  const dockedToolUseIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const entry of dockedPendingAskEntries) {
      if (entry.toolUseId) set.add(entry.toolUseId);
    }
    return set;
  }, [dockedPendingAskEntries]);
  const assistantBlockTextById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of viewItems) {
      if (item.type === 'assistant-block' && !item.taskPairNotification && item.text) {
        const blockId = item.eventIds?.[0] ?? item.key;
        map.set(blockId, parseTimelineDisplayText(item.text));
      }
    }
    return map;
  }, [viewItems]);
  const autoReadStateRef = useRef<{ sessionKey: string; seeded: boolean; maxTs: number }>({
    sessionKey: sessionId ?? '',
    seeded: false,
    maxTs: 0,
  });
  const seenAutoReadKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentSessionKey = sessionId ?? '';
    if (autoReadStateRef.current.sessionKey !== currentSessionKey) {
      autoReadStateRef.current = { sessionKey: currentSessionKey, seeded: false, maxTs: 0 };
      seenAutoReadKeysRef.current.clear();
    }
    if (!ttsAutoRead || !ttsSupported || preview) {
      autoReadStateRef.current.seeded = false;
      seenAutoReadKeysRef.current.clear();
      return;
    }
    const recordSeenItem = (item: ViewItem) => {
      if (item.type !== 'assistant-block' || item.assistantStreaming) return;
      if (item.taskPairNotification) {
        const announcement = formatTaskPairTtsAnnouncement(t, item.taskPairNotification);
        if (announcement) {
          seenAutoReadKeysRef.current.add(`tp:${announcement.dedupKey}`);
        }
        const ts = item.lastTs ?? item.ts ?? 0;
        if (ts > autoReadStateRef.current.maxTs) autoReadStateRef.current.maxTs = ts;
        return;
      }
      if (item.eventIds && item.eventIds.length > 0) {
        for (const eid of item.eventIds) seenAutoReadKeysRef.current.add(eid);
      } else {
        seenAutoReadKeysRef.current.add(item.key);
      }
      const ts = item.lastTs ?? item.ts ?? 0;
      if (ts > autoReadStateRef.current.maxTs) autoReadStateRef.current.maxTs = ts;
    };
    const recordSeenTaskPairEvent = (ev: TimelineEvent) => {
      if (ev.type !== TASK_PAIR_TIMELINE_EVENT) return;
      const announcement = formatTaskPairTtsAnnouncement(t, ev.payload);
      if (announcement) {
        seenAutoReadKeysRef.current.add(`tp:${announcement.dedupKey}`);
      }
      const ts = ev.ts ?? 0;
      if (ts > autoReadStateRef.current.maxTs) autoReadStateRef.current.maxTs = ts;
    };
    if (loading || loadingOlder || refreshing || !!historyGap) {
      for (const item of viewItems) recordSeenItem(item);
      for (const ev of historySignals.taskPairEvents) recordSeenTaskPairEvent(ev);
      return;
    }
    if (!autoReadStateRef.current.seeded) {
      for (const item of viewItems) recordSeenItem(item);
      for (const ev of historySignals.taskPairEvents) recordSeenTaskPairEvent(ev);
      autoReadStateRef.current.seeded = true;
      return;
    }

    const windowEventById = new Map<string, TimelineEvent>();
    for (const ev of windowEvents) windowEventById.set(ev.eventId, ev);

    const previousMaxTs = autoReadStateRef.current.maxTs;
    let nextMaxTs = previousMaxTs;
    const queuedAnnouncements: Array<{ id: string; text: string; ts: number; order: number }> = [];
    let order = 0;

    for (const item of viewItems) {
      if (item.type !== 'assistant-block' || item.assistantStreaming) continue;
      if (item.taskPairNotification) {
        const announcement = formatTaskPairTtsAnnouncement(t, item.taskPairNotification);
        if (!announcement) continue;
        const tpKey = `tp:${announcement.dedupKey}`;
        const alreadySeen = seenAutoReadKeysRef.current.has(tpKey);
        seenAutoReadKeysRef.current.add(tpKey);
        const ts = item.lastTs ?? item.ts ?? 0;
        if (alreadySeen || ts < previousMaxTs) continue;
        if (ts > nextMaxTs) nextMaxTs = ts;
        if (visible && prepareTextForTts(announcement.text, locale).length > 0) {
          queuedAnnouncements.push({ id: item.key, text: announcement.text, ts, order: order++ });
        }
        continue;
      }
      if (item.assistantAutomation === true || !item.text) continue;
      const ids = item.eventIds && item.eventIds.length > 0 ? item.eventIds : [item.key];
      const tailSeen = seenAutoReadKeysRef.current.has(ids[ids.length - 1]);
      const unseenIds = ids.filter((eid) => !seenAutoReadKeysRef.current.has(eid));
      const hadSeenPrefix = unseenIds.length < ids.length;
      for (const eid of ids) seenAutoReadKeysRef.current.add(eid);
      if (tailSeen || unseenIds.length === 0) continue;
      const ts = item.lastTs ?? item.ts ?? 0;
      if (ts < previousMaxTs) continue;
      if (ts > nextMaxTs) nextMaxTs = ts;
      const rawText = hadSeenPrefix
        ? unseenIds
          .map((eid) => windowEventById.get(eid))
          .filter((ev): ev is TimelineEvent => !!ev)
          .map((ev) => projectAssistantEventForDisplay(ev).text)
          .filter(Boolean)
          .join('\n\n')
        : item.text;
      const displayText = parseTimelineDisplayText(rawText);
      const blockId = ids[0];
      if (visible && prepareTextForTts(displayText, locale).length > 0) {
        queuedAnnouncements.push({ id: blockId, text: displayText, ts, order: order++ });
      }
    }

    for (const ev of historySignals.taskPairEvents) {
      if (ev.type !== TASK_PAIR_TIMELINE_EVENT) continue;
      const announcement = formatTaskPairTtsAnnouncement(t, ev.payload);
      if (!announcement) continue;
      const tpKey = `tp:${announcement.dedupKey}`;
      const alreadySeen = seenAutoReadKeysRef.current.has(tpKey);
      seenAutoReadKeysRef.current.add(tpKey);
      const ts = ev.ts ?? 0;
      if (alreadySeen || ts < previousMaxTs) continue;
      if (ts > nextMaxTs) nextMaxTs = ts;
      if (visible && prepareTextForTts(announcement.text, locale).length > 0) {
        queuedAnnouncements.push({ id: ev.eventId, text: announcement.text, ts, order: order++ });
      }
    }

    autoReadStateRef.current.maxTs = nextMaxTs;

    if (queuedAnnouncements.length > 0 && visible && !isTtsVoiceCaptureActive()) {
      queuedAnnouncements.sort((a, b) => (a.ts - b.ts) || (a.order - b.order));
      ttsOwnedSessionRef.current = true;
      for (const entry of queuedAnnouncements) {
        void speakText(entry.text, { messageId: entry.id, lang: locale, queue: true });
      }
    }
  }, [viewItems, windowEvents, historySignals.taskPairEvents, sessionId, ttsAutoRead, ttsSupported, preview, loading, loadingOlder, refreshing, historyGap, visible, locale, t]);
  /** Loaded history the derivation window left out entirely. */
  const hasOlderOutsideWindow = derivedTail.windowStartIndex > 0;
  /**
   * Finalized visible assistant text entries, scanned over the same window.
   *
   * Each entry carries its latest chronological index so prepended older history
   * (from `onLoadOlder`, `revealHiddenOlderItems`, or `windowStartIndex` widening)
   * is absorbed strictly before the previous head boundary without swallowing
   * tail replies or streaming completions arriving in the same render batch.
   */
  const finalUnreadEntries = useMemo(
    () => getFinalUnreadTextEntries(windowEvents, {
      getDisplayText: (event) => projectAssistantEventForDisplay(event).text,
      isTaskPairNotification: (event) => Boolean(parseTaskPairEventNotification(event)),
    }),
    [windowEvents],
  );
  const finalVisibleEventIds = useMemo(
    () => finalUnreadEntries.map((entry) => entry.eventId),
    [finalUnreadEntries],
  );
  const syncCountedUnreadBaseline = () => {
    countedFinalEventIdsRef.current = new Set(finalVisibleEventIds);
    previousUnreadHeadIdsRef.current = extractUnreadHeadBoundaryIds(windowEvents);
  };
  // Items the reader could see but is not being shown: the ones the window
  // holds beyond the cap, plus — if the window itself stopped short — whatever
  // is older than it. The exact count of the latter is unknown by design; the
  // reveal path only needs to know whether there is more.
  const hiddenInsideWindow = Math.max(0, viewItems.length - effectiveRenderLimit);
  const hiddenRenderedItemCount = hasOlderOutsideWindow
    ? Math.max(1, hiddenInsideWindow)
    : hiddenInsideWindow;
  const renderedViewItems = useMemo(
    () => (hiddenRenderedItemCount > 0 ? viewItems.slice(-effectiveRenderLimit) : viewItems),
    [hiddenRenderedItemCount, effectiveRenderLimit, viewItems],
  );
  const visibleScrollViewItems = useMemo(
    () => (dockedEventIdSet.size > 0
      ? renderedViewItems.filter((item) => {
          if (item.type !== 'event' || !item.event) return true;
          if (dockedEventIdSet.has(item.event.eventId)) return false;
          if (
            dockedToolUseIdSet.size > 0
            && (item.event.type === 'ask.question' || isAskQuestionToolCallEvent(item.event))
          ) {
            const tid = resolveAskQuestionEventToolUseId(item.event);
            if (tid && dockedToolUseIdSet.has(tid)) return false;
          }
          return true;
        })
      : renderedViewItems),
    [renderedViewItems, dockedEventIdSet, dockedToolUseIdSet],
  );
  // The "earlier messages are still loading" row lives IN the list (between the older cached block and the
  // stitched newest block), so its arrival and removal take the same layout/anchor path as any other row.
  const historyGapPlacement = useMemo(
    () => (preview ? { kind: 'none' as const } : placeHistoryGapMarker(visibleScrollViewItems, historyGap)),
    [preview, visibleScrollViewItems, historyGap],
  );
  const displayViewItems = useMemo(
    () => insertHistoryGapMarker(visibleScrollViewItems, historyGapPlacement, { key: HISTORY_GAP_MARKER_KEY, type: 'history-gap' }) as ViewItem[],
    [visibleScrollViewItems, historyGapPlacement],
  );
  const fullDeliverableAnchorItems = useMemo(() => {
    if (!deliverablesEnabled || deliverables.sessionDeliverables.length === 0) {
      return [];
    }
    return viewItems.map((item) => ({
      key: item.key,
      type: item.type,
      eventId: item.event?.eventId,
      eventIds: item.eventIds ?? item.toolEvents?.map((te) => te.eventId),
      eventType: item.event?.type,
      isTaskPairAutomation: item.event?.type === 'user.message'
        && item.event.payload?.automation === true
        && item.event.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND,
      isTaskPairTimelineEvent: item.event?.type === TASK_PAIR_TIMELINE_EVENT,
      isTaskPairNotification: Boolean(item.taskPairNotification),
      hasLinkedEvents: Boolean(item.linkedEvents && item.linkedEvents.length > 0),
      ts: item.ts ?? item.event?.ts ?? item.toolEvents?.[0]?.ts,
      lastTs: item.lastTs ?? item.toolEvents?.[item.toolEvents.length - 1]?.ts,
    }));
  }, [deliverables.sessionDeliverables.length, deliverablesEnabled, viewItems]);
  // Use the bounded `windowEvents` slice (already maintained by `buildViewItemsTail`)
  // so tail streaming updates never read prefix slots even when session deliverables exist.
  const fullDeliverableEventRefs = useMemo(() => {
    if (!deliverablesEnabled || deliverables.sessionDeliverables.length === 0) {
      return [];
    }
    return windowEvents.map((ev) => ({
      eventId: ev.eventId,
      type: ev.type,
      ts: ev.ts,
      isTaskPairAutomation: ev.type === 'user.message'
        && ev.payload?.automation === true
        && ev.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND,
    }));
  }, [deliverables.sessionDeliverables.length, deliverablesEnabled, windowEvents]);
  const deliverablesByItemKey = useMemo(() => {
    if (!deliverablesEnabled || deliverables.sessionDeliverables.length === 0) {
      return new Map<string, DeliverableRecord[]>();
    }
    return matchDeliverablesToTimelineItems(
      deliverables.sessionDeliverables,
      fullDeliverableAnchorItems,
      serverId,
      sessionId,
      fullDeliverableEventRefs,
      {
        hasOlderEvents: hasOlderOutsideWindow || hasOlderHistory,
        coveredRanges: loadedTimelineRanges,
      },
    );
  }, [deliverables.sessionDeliverables, deliverablesEnabled, fullDeliverableAnchorItems, fullDeliverableEventRefs, hasOlderHistory, hasOlderOutsideWindow, loadedTimelineRanges, serverId, sessionId]);
  const resolveDeliverablePath = useCallback(
    (path: string) => resolvePreviewPath(path, workdir),
    [workdir],
  );
  const handleSaveDeliverableFromMessage = useCallback(async (
    target: ChatDeliverableBookmarkTarget,
    sourceEventId: string | undefined,
    sourceEventTs: number | undefined,
  ) => toggleDeliverableBookmarkFromMessage({
    target,
    sourceEventId,
    sourceEventTs,
    deliverablesEnabled,
    serverId,
    sessionId,
    workdir,
    fileScopeSessionName,
    ws,
    deliverables,
    resolvePath: resolveDeliverablePath,
    showNotice: showDeliverableNotice,
    t,
  }), [deliverables, deliverablesEnabled, fileScopeSessionName, resolveDeliverablePath, serverId, sessionId, showDeliverableNotice, t, workdir, ws]);
  const handleOpenDeliverableItem = useCallback((
    item: DeliverableItem,
    rec: DeliverableRecord,
    mode: 'preview' | 'reveal' | 'download',
  ) => {
    if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
      const url = item.targetUrl?.trim() ?? '';
      if (!isSafeDeliverableUrl(url)) {
        showDeliverableNotice(t('deliverables.invalidUrl'), 'error');
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
      if (item.cloudDocId) cloudDocClickHandler?.(item.cloudDocId);
      return;
    }
    const targetPath = item.targetPath?.trim();
    if (!targetPath) {
      showDeliverableNotice(t('deliverables.fileMissing'), 'error');
      return;
    }
    // Use the local item's own persisted serverId exclusively; never substitute
    // the parent deliverable's serverId or the current serverId when a sub-item's
    // machine was deleted.
    const targetServerId = item.serverId ?? null;
    if (!targetServerId) {
      showDeliverableNotice(t('deliverables.serverMissing'), 'error');
      return;
    }
    const serverInfo = deliverableServers.find((s) => s.id === targetServerId);
    // Only short-circuit when local presence explicitly knows this server is offline;
    // unknown IDs may be authorized shared/companion servers resolved by app.tsx.
    if (serverInfo && serverInfo.online === false) {
      showDeliverableNotice(t('deliverables.serverOffline', {
        server: serverInfo.name || item.serverName || targetServerId,
      }), 'error');
      return;
    }
    if (serverId && targetServerId !== serverId) {
      setHeaderPopover(null);
      requestDeliverableOpenRemote({ serverId: targetServerId, item, deliverable: rec, mode });
      return;
    }
    if (mode === 'download' && item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE) {
      if (!downloadHandler) {
        showDeliverableNotice(t('deliverables.serverOffline', { server: serverInfo?.name || rec.serverName || targetServerId }), 'error');
        return;
      }
      void Promise.resolve(downloadHandler(targetPath)).catch((err) => {
        showDeliverableNotice(err instanceof Error && err.message ? err.message : t('deliverables.downloadFailed'), 'error');
      });
      return;
    }
    if (mode === 'reveal' || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR) {
      const revealBaseDir = rec.projectDir ?? workdir ?? null;
      const resolved = resolveDeliverableRevealPaths(targetPath, item.kind, revealBaseDir);
      if (onRevealDirectory) {
        onRevealDirectory({
          dir: resolved.dir,
          highlightPath: resolved.highlightPath,
          sessionName: sessionId ?? undefined,
          rootPath: rec.projectDir ?? workdir ?? undefined,
          serverId: targetServerId,
          scopeToSessionRoot: scopeFilesToSession,
          readOnly: readOnlyFiles,
          canShare: canManageFileShares,
        });
      } else if (item.kind !== DELIVERABLE_ITEM_KINDS.LOCAL_DIR) {
        openFilePreview(resolved.resolvedPath, false);
      } else {
        showDeliverableNotice(t('deliverables.fileMissing'), 'error');
      }
      return;
    }
    openFilePreview(targetPath, false);
  }, [canManageFileShares, cloudDocClickHandler, deliverableServers, downloadHandler, onRevealDirectory, openFilePreview, readOnlyFiles, scopeFilesToSession, serverId, sessionId, showDeliverableNotice, t, workdir]);
  const handleJumpToDeliverableSource = useCallback((rec: DeliverableRecord) => {
    // Never substitute the current serverId for a deleted/missing server.
    if (!rec.serverId) {
      showDeliverableNotice(t('deliverables.serverMissing'), 'error');
      return;
    }
    const target = resolveDeliverableSessionTarget(rec);
    if (!target) return;
    if (target.serverId !== serverId) {
      const serverInfo = deliverableServers.find((s) => s.id === target.serverId);
      // Only short-circuit when the local presence snapshot explicitly knows this server is offline;
      // unknown IDs may be authorized shared/companion servers resolved by app.tsx.
      if (serverInfo && serverInfo.online === false) {
        showDeliverableNotice(t('deliverables.serverOffline', {
          server: serverInfo.name || rec.serverName || target.serverId,
        }), 'error');
        return;
      }
      requestDeliverableSourceJump({
        serverId: target.serverId,
        sessionName: target.sessionName,
        eventId: target.eventId,
        eventTs: target.eventTs,
        sourceSessionName: sessionId,
        deliverableId: rec.id,
        source: rec.source,
        recordCreatedAt: rec.createdAt,
      });
      return;
    }
    if (target.sessionName === sessionId) {
      if (!target.eventId && target.eventTs === null) return;
      invalidateKeyboardTransition();
      pendingVisibleScrollToBottomRef.current = false;
      pendingEngageFollowRef.current = false;
      pendingGrowthRepinRef.current = false;
      setPendingDeliverableLocate({
        requestId: `dloc_${nextLocalDeliverableLocateIdRef.current++}`,
        eventId: target.eventId,
        eventTs: target.eventTs,
        record: rec,
        deliverableId: rec.id,
        source: rec.source,
        recordCreatedAt: rec.createdAt,
      });
      return;
    }
    requestDeliverableSourceJump({
      serverId: target.serverId,
      sessionName: target.sessionName,
      eventId: target.eventId,
      eventTs: target.eventTs,
      sourceSessionName: sessionId,
      deliverableId: rec.id,
      source: rec.source,
      recordCreatedAt: rec.createdAt,
    });
  }, [deliverableServers, invalidateKeyboardTransition, serverId, sessionId, showDeliverableNotice, t]);
  const handleOpenDeliverableInPanel = useCallback((rec: DeliverableRecord) => {
    setFocusDeliverableId(rec.id);
    setHeaderPopover('deliverables');
  }, []);
  const deliverableQuoteCtx = useMemo(() => ({
    currentServerId: serverId,
    resolveServerName: (id: string) => deliverableServers.find((s) => s.id === id)?.name,
  }), [deliverableServers, serverId]);
  const handleQuoteDeliverable = useCallback((rec: DeliverableRecord) => {
    if (preview || !onQuote) return;
    const text = formatDeliverableQuote(rec, deliverableQuoteCtx);
    if (text) onQuote(text);
  }, [deliverableQuoteCtx, onQuote, preview]);
  const handleQuoteDeliverableItem = useCallback((item: DeliverableItem, rec: DeliverableRecord) => {
    if (preview || !onQuote) return;
    const text = formatDeliverableItemQuote(item, rec, deliverableQuoteCtx);
    if (text) onQuote(text);
  }, [deliverableQuoteCtx, onQuote, preview]);
  const renderedRevision = useMemo(
    () => `${getRenderedViewRevision(displayViewItems)}:${nonDeveloperMode ? 'nd' : 'dev'}:${showToolCalls ? 'tools' : 'notools'}`,
    [displayViewItems, nonDeveloperMode, showToolCalls],
  );
  const viewItemsRef = useRef(viewItems);
  viewItemsRef.current = viewItems;
  const isBootstrapInFlight = Boolean(
    historyStatus
    && historyStatus.phase === 'bootstrap'
    && (historyStatus.steps.cache === 'running' || historyStatus.steps.cache === 'pending'
      || historyStatus.steps.daemon === 'running' || historyStatus.steps.daemon === 'pending'
      || historyStatus.steps.http === 'running' || historyStatus.steps.http === 'pending'),
  );
  const shouldShowEmptyStarter =
    !isBootstrapInFlight
    && !loading
    && dockedPendingAskEntries.length === 0
    && !preview
    && Boolean(sessionId)
    && !isSubSessionName(sessionId!)
    && Boolean(onStarterPrompt)
    && hiddenRenderedItemCount === 0
    && isViewItemsEligibleForChatStarter(viewItems);
  useEffect(() => {
    if (!visible || preview) return;
    if (viewItems.length > 0 || dockedPendingAskEntries.length > 0 || (!loading && !isBootstrapInFlight)) {
      markFirstContentReady();
    }
  }, [visible, preview, viewItems.length, dockedPendingAskEntries.length, loading, isBootstrapInFlight]);
  const hasOlderOutsideWindowRef = useRef(hasOlderOutsideWindow);
  hasOlderOutsideWindowRef.current = hasOlderOutsideWindow;
  const windowStartIndexRef = useRef(derivedTail.windowStartIndex);
  windowStartIndexRef.current = derivedTail.windowStartIndex;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const isBootstrapInFlightRef = useRef(isBootstrapInFlight);
  isBootstrapInFlightRef.current = isBootstrapInFlight;
  const hasActiveExplicitLocate = () => Boolean(
    pendingPinnedLocateIdRef.current
    || activeLocateScopeRef.current
    || pendingDeliverableLocateRef.current,
  );
  const resolvePinnedMessageText = useCallback((pin: MessagePin): string => {
    if (pin.sessionName !== sessionId) return pin.text;
    const sourceEvent = timelineEventsRef.current.find((event) => event.eventId === pin.eventId);
    return sourceEvent
      ? (messagePinSourceText(sourceEvent, viewItemsRef.current) ?? stripHiddenPromptDirectives(pin.text))
      : stripHiddenPromptDirectives(pin.text);
  }, [sessionId]);

  /**
   * Reveal an event through the virtualizer and retry DOM lookup until the
   * measured target is mounted. All message-navigation entry points use this
   * helper so an offscreen target cannot leave a pending jump stuck.
   */
  const revealEvent = useCallback((
    eventId: string,
    onFound: (root: HTMLElement, target: HTMLElement) => void,
    onTimeout?: () => void,
    eventTs?: number,
    options?: { allowTimestampFallback?: boolean },
  ): (() => void) => {
    setVirtualRevealKey(eventId);
    let cancelled = false;
    let attempts = 0;
    let loadingContext = false;
    let contextAttempted = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = async () => {
      if (cancelled) return;
      const currentItems = viewItemsRef.current;
      const presentationItem = currentItems.find((item) => viewItemMatchesEventId(item, eventId));
      const presentationKey = presentationItem?.key ?? eventId;
      // Virtual list rows are keyed by stable presentationKey (`claimRunKey`), while
      // rendered assistant bubbles carry their current leading event id in `data-event-id`.
      const domEventId = presentationItem ? resolvePresentationDomEventId(presentationItem) : presentationKey;
      setVirtualRevealKey(presentationKey);
      const root = scrollRef.current;
      const target = root
        ? (findEventElement(root, domEventId) ?? (domEventId !== presentationKey ? findEventElement(root, presentationKey) : null))
        : null;
      if (root && target) {
        setVirtualRevealKey(undefined);
        onFound(root, target);
        return;
      }
      const rawEvents = timelineEventsRef.current;
      const sourceHasEvent = rawEvents.some((event) => event.eventId === eventId);
      if (!sourceHasEvent && (loadingRef.current || isBootstrapInFlightRef.current)) {
        timer = setTimeout(attempt, 16);
        return;
      }
      if (!sourceHasEvent && eventTs !== undefined && onLoadMessageContext && !loadingContext && !contextAttempted) {
        loadingContext = true;
        contextAttempted = true;
        try {
          await (options?.allowTimestampFallback
            ? onLoadMessageContext(eventId, eventTs, { allowTimestampFallback: true })
            : onLoadMessageContext(eventId, eventTs));
        } finally {
          loadingContext = false;
        }
        if (cancelled) return;
        timer = setTimeout(attempt, 16);
        return;
      }
      const latestItems = viewItemsRef.current;
      const latestRawEvents = timelineEventsRef.current;
      const itemLimit = computeRevealRenderItemLimit(latestItems, eventId, effectiveRenderLimit);
      const rawLimit = computeRawSourceRevealLimit(
        latestRawEvents,
        eventId,
        effectiveRenderLimit,
        windowStartIndexRef.current,
        CHAT_RENDER_ITEM_INCREMENT,
      );
      const requiredLimit = Math.max(itemLimit, rawLimit);
      if (requiredLimit > effectiveRenderLimit) {
        setRenderItemLimit(requiredLimit);
      } else if (hasOlderOutsideWindowRef.current && !latestItems.some((item) => viewItemMatchesEventId(item, eventId))) {
        setRenderItemLimit((current) => current + CHAT_RENDER_ITEM_INCREMENT);
      }
      if (attempts++ >= 30) {
        setVirtualRevealKey(undefined);
        onTimeout?.();
        return;
      }
      timer = setTimeout(attempt, 16);
    };
    timer = setTimeout(() => { void attempt(); }, 0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [effectiveRenderLimit, onLoadMessageContext]);

  const locatePinnedMessage = useCallback((pin: MessagePin) => {
    if (!sessionId || pin.sessionName !== sessionId) {
      requestMessagePinNavigation(pin, sessionId);
      return;
    }
    if (pendingPinnedLocateIdRef.current === pin.id) return;
    invalidateKeyboardTransition();
    pendingPinnedLocateIdRef.current = pin.id;
    pendingVisibleScrollToBottomRef.current = false;
    pendingEngageFollowRef.current = false;
    pendingGrowthRepinRef.current = false;
    setPinnedLocateError(false);
    setPendingPinnedLocate(pin);
  }, [sessionId]);

  useEffect(() => {
    if (!pinsEnabled || !sessionId) return undefined;
    const handleNavigation = (pin: MessagePin) => {
      if (pin.sessionName === sessionId) void locatePinnedMessage(pin);
    };
    const pending = getPendingMessagePin(sessionId);
    if (pending) void locatePinnedMessage(pending);
    return subscribeMessagePinNavigation(handleNavigation);
  }, [locatePinnedMessage, pinsEnabled, sessionId]);

  useEffect(() => {
    if (!pendingPinnedLocate) return undefined;
    return revealEvent(pendingPinnedLocate.eventId, (root, target) => {
      commitExplicitLocateScroll(root, target);
      target.classList.add('chat-pin-located');
      window.setTimeout(() => target.classList.remove('chat-pin-located'), 1_800);
      clearPendingMessagePin(pendingPinnedLocate.id);
      pendingPinnedLocateIdRef.current = null;
      setPendingPinnedLocate(null);
    }, () => {
      clearPendingMessagePin(pendingPinnedLocate.id);
      pendingPinnedLocateIdRef.current = null;
      setPendingPinnedLocate(null);
      setPinnedLocateError(true);
    }, pendingPinnedLocate.eventTs);
  }, [pendingPinnedLocate, revealEvent, renderedRevision]);

  useEffect(() => {
    // Wait until this kept-alive tab is visible before consuming a pending source jump;
    // hidden tabs have zero-height virtualizers and must not drop the jump prematurely.
    if (!deliverablesEnabled || !visible || !sessionId || !serverId) return undefined;
    const handleJump = (req: {
      requestId?: string;
      serverId: string;
      sessionName: string;
      eventId?: string | null;
      eventTs?: number | null;
      fallbackEventId?: string | null;
      fallbackEventTs?: number | null;
      allowTimestampFallback?: boolean;
      deliverableId?: string;
      source?: DeliverableRecord['source'];
      recordCreatedAt?: number;
    }) => {
      if (req.serverId === serverId && req.sessionName === sessionId) {
        const hasEventId = typeof req.eventId === 'string' && req.eventId.trim().length > 0;
        const hasEventTs = typeof req.eventTs === 'number' && Number.isFinite(req.eventTs) && req.eventTs > 0;
        const hasFallbackId = typeof req.fallbackEventId === 'string' && req.fallbackEventId.trim().length > 0;
        const hasFallbackTs = typeof req.fallbackEventTs === 'number' && Number.isFinite(req.fallbackEventTs) && req.fallbackEventTs > 0;
        if (!hasEventId && !hasEventTs && !hasFallbackId && !hasFallbackTs) {
          clearPendingDeliverableSourceJump(req.requestId);
          return;
        }
        invalidateKeyboardTransition();
        pendingVisibleScrollToBottomRef.current = false;
        pendingEngageFollowRef.current = false;
        pendingGrowthRepinRef.current = false;
        setPendingDeliverableLocate({
          requestId: req.requestId || `dloc_${nextLocalDeliverableLocateIdRef.current++}`,
          eventId: req.eventId ?? null,
          eventTs: req.eventTs,
          fallbackEventId: req.fallbackEventId ?? null,
          fallbackEventTs: req.fallbackEventTs ?? null,
          allowTimestampFallback: req.allowTimestampFallback === true,
          deliverableId: req.deliverableId,
          source: req.source,
          recordCreatedAt: req.recordCreatedAt,
        });
      } else {
        // A newer jump targeted a different session; immediately invalidate any local pending locate.
        activeLocateScopeRef.current = null;
        fallbackLocateStateRef.current = null;
        tsLocateLoadAttemptRef.current = null;
        pendingDeliverableLocateRef.current = null;
        setPendingDeliverableLocate(null);
      }
    };
    const pending = peekPendingDeliverableSourceJump();
    if (pending) handleJump(pending);
    return subscribeDeliverableSourceJump(handleJump);
  }, [deliverablesEnabled, serverId, sessionId, visible]);

  useEffect(() => {
    if (!pendingDeliverableLocate) {
      activeLocateScopeRef.current = null;
      return undefined;
    }
    const requestId = pendingDeliverableLocate.requestId
      ?? pendingDeliverableLocate.eventId
      ?? `dloc_${nextLocalDeliverableLocateIdRef.current++}`;
    const sessionScope = `${serverId ?? ''}\u0001${sessionId ?? ''}`;
    const clearKey = requestId;
    const clearLocalIfCurrent = () => {
      if (activeLocateScopeRef.current?.requestId === requestId) activeLocateScopeRef.current = null;
      if (fallbackLocateStateRef.current?.requestId === requestId) fallbackLocateStateRef.current = null;
      if (tsLocateLoadAttemptRef.current?.requestId === requestId) tsLocateLoadAttemptRef.current = null;
      if (pendingDeliverableLocateRef.current?.requestId === requestId) pendingDeliverableLocateRef.current = null;
      setPendingDeliverableLocate((cur) => (cur?.requestId === requestId ? null : cur));
    };
    const isRequestStillLatest = () => isLatestDeliverableSourceJumpRequest(requestId);
    if (!isRequestStillLatest()) {
      clearLocalIfCurrent();
      return undefined;
    }
    if (!visible) return undefined;
    activeLocateScopeRef.current = { requestId, sessionScope };
    const finishLocateSuccess = (root: HTMLElement, target: HTMLElement) => {
      if (!isRequestStillLatest()) {
        clearLocalIfCurrent();
        return;
      }
      commitExplicitLocateScroll(root, target);
      target.classList.add('chat-pin-located');
      window.setTimeout(() => target.classList.remove('chat-pin-located'), 1_800);
      clearLocalIfCurrent();
      clearPendingDeliverableSourceJump(clearKey);
    };
    const finishLocateFailure = () => {
      if (!isRequestStillLatest()) {
        clearLocalIfCurrent();
        return;
      }
      clearLocalIfCurrent();
      clearPendingDeliverableSourceJump(clearKey);
      showDeliverableNotice(t('deliverables.locateFailed'), 'error');
    };
    if (pendingDeliverableLocate.allowTimestampFallback === true) {
      let state = fallbackLocateStateRef.current;
      if (!state || state.requestId !== requestId || state.sessionScope !== sessionScope) {
        state = createFallbackLocateState(requestId, sessionScope);
        fallbackLocateStateRef.current = state;
      }
      const hasLoadedRangeInfo = Boolean(loadedTimelineRanges && loadedTimelineRanges.length > 0);
      const action = decideFallbackLocateAction({
        req: pendingDeliverableLocate,
        state,
        rawEvents: rawSourceEvents,
        viewItems,
        effectiveRenderLimit,
        windowStartIndex: derivedTail.windowStartIndex,
        hiddenRenderedItemCount,
        renderIncrement: CHAT_RENDER_ITEM_INCREMENT,
        loading: Boolean(loading),
        isBootstrapInFlight,
        hasOlderHistory,
        hasLoadedRangeInfo,
        canLoadContext: Boolean(onLoadMessageContext),
        isTimestampCovered: (ts) => Boolean(hasLoadedRangeInfo && isTimestampCoveredByRanges(ts, loadedTimelineRanges!)),
      });
      if (action.kind === 'wait') return undefined;
      if (action.kind === 'widen') {
        setRenderItemLimit(action.nextLimit);
        return undefined;
      }
      if (action.kind === 'fetch' && onLoadMessageContext) {
        const isCurrentFallback = () => (
          mountedRef.current
          && isRequestStillLatest()
          && activeLocateScopeRef.current?.requestId === requestId
          && activeLocateScopeRef.current?.sessionScope === sessionScope
          && fallbackLocateStateRef.current === state
        );
        state.inFlight = true;
        if (action.eventId) state.attemptedIds.add(action.eventId);
        state.attemptedTimestamps.add(action.eventTs);
        Promise.resolve()
          .then(() => onLoadMessageContext(action.eventId, action.eventTs, { shouldCommit: isCurrentFallback, allowTimestampFallback: true }))
          .then((loaded) => {
            if (!isCurrentFallback()) return;
            state!.inFlight = false;
            if (loaded) state!.loadedTimestamps.add(action.eventTs);
            setTsLocateRevision((n) => n + 1);
          }, () => {
            if (!isCurrentFallback()) return;
            state!.inFlight = false;
            setTsLocateRevision((n) => n + 1);
          });
        return undefined;
      }
      if (action.kind === 'reveal') {
        const isCurrentFallback = () => (
          mountedRef.current
          && isRequestStillLatest()
          && activeLocateScopeRef.current?.requestId === requestId
          && activeLocateScopeRef.current?.sessionScope === sessionScope
          && fallbackLocateStateRef.current === state
        );
        return revealEvent(
          action.eventId,
          finishLocateSuccess,
          () => {
            if (!isCurrentFallback()) return;
            state!.skippedRenderIds.add(action.eventId);
            setTsLocateRevision((n) => n + 1);
          },
          action.eventTs,
          { allowTimestampFallback: true },
        );
      }
      finishLocateFailure();
      return undefined;
    }
    const normalizedEventId = typeof pendingDeliverableLocate.eventId === 'string' && pendingDeliverableLocate.eventId.trim().length > 0
      ? pendingDeliverableLocate.eventId.trim()
      : null;
    const anchorRecord: DeliverableRecord | null = pendingDeliverableLocate.record
      ?? ((pendingDeliverableLocate.source || (!normalizedEventId && pendingDeliverableLocate.eventTs != null))
        ? {
          id: pendingDeliverableLocate.deliverableId ?? normalizedEventId ?? String(pendingDeliverableLocate.eventTs ?? ''),
          serverId: serverId ?? null,
          serverName: null,
          sessionName: sessionId ?? null,
          projectName: null,
          projectDir: workdir ?? null,
          sourceEventId: normalizedEventId,
          sourceEventTs: pendingDeliverableLocate.eventTs ?? null,
          title: '',
          summary: '',
          tags: [],
          dedupKey: null,
          source: pendingDeliverableLocate.source ?? DELIVERABLE_SOURCES.MCP,
          pinned: false,
          pinnedAt: null,
          createdAt: pendingDeliverableLocate.recordCreatedAt ?? pendingDeliverableLocate.eventTs ?? 0,
          updatedAt: pendingDeliverableLocate.recordCreatedAt ?? pendingDeliverableLocate.eventTs ?? 0,
          items: [],
        }
        : null);
    let anchorTarget = null;
    if (anchorRecord) {
      const locateItems = viewItems.map((item) => ({
        key: item.key,
        type: item.type,
        eventId: item.event?.eventId,
        eventIds: item.eventIds ?? item.toolEvents?.map((te) => te.eventId),
        eventType: item.event?.type,
        isTaskPairAutomation: item.event?.type === 'user.message'
          && item.event.payload?.automation === true
          && item.event.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND,
        isTaskPairTimelineEvent: item.event?.type === TASK_PAIR_TIMELINE_EVENT,
        isTaskPairNotification: Boolean(item.taskPairNotification),
        hasLinkedEvents: Boolean(item.linkedEvents && item.linkedEvents.length > 0),
        ts: item.ts ?? item.event?.ts ?? item.toolEvents?.[0]?.ts,
        lastTs: item.lastTs ?? item.toolEvents?.[item.toolEvents.length - 1]?.ts,
      }));
      const locateEventRefs = eventsProp.map((ev) => ({
        eventId: ev.eventId,
        type: ev.type,
        ts: ev.ts,
        isTaskPairAutomation: ev.type === 'user.message'
          && ev.payload?.automation === true
          && ev.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND,
      }));
      anchorTarget = resolveDeliverableAnchorTarget(
        anchorRecord,
        locateItems,
        serverId,
        sessionId,
        locateEventRefs,
        {
          hasOlderEvents: hasOlderOutsideWindow || hasOlderHistory,
          coveredRanges: loadedTimelineRanges,
        },
      );
    }
    const activeLoadForCurrent = tsLocateLoadAttemptRef.current
      && tsLocateLoadAttemptRef.current.requestId === requestId
      && tsLocateLoadAttemptRef.current.sessionScope === sessionScope
      ? tsLocateLoadAttemptRef.current
      : null;
    if (!normalizedEventId && activeLoadForCurrent?.status === 'loading') {
      // Do not prematurely latch onto a fragment merged by another request or
      // concurrent update while this timestamp-only request's own context load is in flight.
      return undefined;
    }
    const locateKey = anchorTarget?.eventId ?? anchorTarget?.itemKey ?? normalizedEventId;
    if (locateKey && (loading || isBootstrapInFlight) && !rawSourceEvents.some((ev) => ev.eventId === locateKey)) {
      return undefined;
    }
    if (!locateKey) {
      if (loading) return undefined;
      const anchorTs = pendingDeliverableLocate.eventTs
        ?? pendingDeliverableLocate.record?.sourceEventTs
        ?? pendingDeliverableLocate.record?.createdAt
        ?? null;
      if (typeof anchorTs !== 'number' || !Number.isFinite(anchorTs) || anchorTs <= 0) {
        tsLocateLoadAttemptRef.current = null;
        clearPendingDeliverableSourceJump(clearKey);
        setPendingDeliverableLocate(null);
        showDeliverableNotice(t('deliverables.locateFailed'), 'error');
        return undefined;
      }

      // First widen the bounded tail derivation window when rawSourceEvents already
      // contains events at or before anchorTs outside the current derived slice.
      const anchorCoveredByRanges = !loadedTimelineRanges
        || loadedTimelineRanges.length === 0
        || isTimestampCoveredByRanges(anchorTs, loadedTimelineRanges);
      if (anchorCoveredByRanges && derivedTail.windowStartIndex > 0 && rawSourceEvents.length > 0 && rawSourceEvents[0]!.ts <= anchorTs) {
        const targetStartIndex = findTurnStartIndexForTimestamp(rawSourceEvents, anchorTs);
        if (targetStartIndex < derivedTail.windowStartIndex) {
          const neededTailEvents = rawSourceEvents.length - targetStartIndex;
          const nextLimit = Math.min(
            rawSourceEvents.length,
            Math.max(
              effectiveRenderLimit + CHAT_RENDER_ITEM_INCREMENT,
              Math.ceil(neededTailEvents / VIEW_TAIL_EVENTS_PER_ITEM),
            ),
          );
          if (nextLimit > effectiveRenderLimit) {
            setRenderItemLimit(nextLimit);
            return undefined;
          }
        }
      }

      // Next, if history may hold the owning turn/reply, fetch timestamp-bounded context once per request.
      // Bind promise completion strictly to (requestId, sessionScope, mountedRef) rather than effect cleanup
      // so ordinary streaming rerenders never strand an in-flight locate request.
      if (onLoadMessageContext && (!anchorCoveredByRanges || hasOlderHistory || rawSourceEvents.length === 0 || rawSourceEvents[0]!.ts > anchorTs)) {
        const priorAttempt = tsLocateLoadAttemptRef.current;
        if (!priorAttempt || priorAttempt.requestId !== requestId || priorAttempt.sessionScope !== sessionScope) {
          const isCurrent = () => (
            mountedRef.current
            && isRequestStillLatest()
            && activeLocateScopeRef.current?.requestId === requestId
            && activeLocateScopeRef.current?.sessionScope === sessionScope
            && tsLocateLoadAttemptRef.current?.requestId === requestId
            && tsLocateLoadAttemptRef.current?.sessionScope === sessionScope
          );
          const finalizeFailure = () => {
            if (!isCurrent()) return;
            tsLocateLoadAttemptRef.current = null;
            activeLocateScopeRef.current = null;
            clearPendingDeliverableSourceJump(clearKey);
            setPendingDeliverableLocate((cur) => (cur?.requestId === requestId ? null : cur));
            showDeliverableNotice(t('deliverables.locateFailed'), 'error');
          };
          const promise = Promise.resolve().then(() => onLoadMessageContext(null, anchorTs, { shouldCommit: isCurrent }));
          tsLocateLoadAttemptRef.current = {
            requestId,
            sessionScope,
            status: 'loading',
            promise,
          };
          void promise.then((loaded) => {
            if (!isCurrent()) return;
            if (!loaded) {
              finalizeFailure();
              return;
            }
            tsLocateLoadAttemptRef.current = {
              requestId,
              sessionScope,
              status: 'done',
              promise,
            };
            setTsLocateRevision((n) => n + 1);
          }, () => {
            finalizeFailure();
          });
          return undefined;
        }
        if (priorAttempt.status === 'loading') return undefined;
      }

      tsLocateLoadAttemptRef.current = null;
      activeLocateScopeRef.current = null;
      clearPendingDeliverableSourceJump(clearKey);
      setPendingDeliverableLocate((cur) => (cur?.requestId === requestId ? null : cur));
      showDeliverableNotice(t('deliverables.locateFailed'), 'error');
      return undefined;
    }
    tsLocateLoadAttemptRef.current = null;
    return revealEvent(locateKey, finishLocateSuccess, finishLocateFailure, pendingDeliverableLocate.eventTs ?? undefined);
  }, [derivedTail.windowStartIndex, effectiveRenderLimit, eventsProp, hasOlderHistory, hasOlderOutsideWindow, hiddenRenderedItemCount, isBootstrapInFlight, loadedTimelineRanges, loading, onLoadMessageContext, pendingDeliverableLocate, rawSourceEvents, revealEvent, renderedRevision, serverId, sessionId, showDeliverableNotice, t, tsLocateRevision, visible, viewItems, workdir]);

  const scrollScopeKey = sessionId ? `${serverId ?? ''}:${sessionId}` : (serverId ?? '');
  const loadOlderSlotShownForScopeRef = useRef<{ scope: string; shown: boolean }>({ scope: scrollScopeKey, shown: false });
  if (loadOlderSlotShownForScopeRef.current.scope !== scrollScopeKey) {
    loadOlderSlotShownForScopeRef.current = { scope: scrollScopeKey, shown: false };
  }

  useEffect(() => {
    if (revealingOlderTimerRef.current) {
      clearTimeout(revealingOlderTimerRef.current);
      revealingOlderTimerRef.current = null;
    }
    setRevealingOlder(false);
    const pendingJump = peekPendingDeliverableSourceJump();
    const hasPendingJumpForScope = Boolean(
      pendingJump && pendingJump.serverId === serverId && pendingJump.sessionName === sessionId,
    );
    const hasPendingPinForScope = Boolean(sessionId && getPendingMessagePin(sessionId));
    if (!hasPendingJumpForScope && !hasPendingPinForScope) {
      setRenderItemLimit(CHAT_INITIAL_RENDER_ITEM_LIMIT);
    }
    pendingPinnedLocateIdRef.current = null;
    scrollAnchorRef.current = null;
    lastLoadOlderAttemptRef.current = null;
    touchMomentumActiveRef.current = false;
    setPendingPinnedLocate(null);
    setPinnedLocateError(false);
  }, [scrollScopeKey]);

  useEffect(() => () => {
    if (revealingOlderTimerRef.current) clearTimeout(revealingOlderTimerRef.current);
    if (pendingScrollFrameRef.current !== null) cancelAnimationFrame(pendingScrollFrameRef.current);
    clearActiveLocateSmooth();
  }, []);

  const markProgrammaticScroll = (kind: 'pin' | 'reader' = 'pin', expectedTop?: number) => {
    const now = Date.now();
    if (kind === 'reader' && typeof expectedTop === 'number') {
      programmaticReaderTargetRef.current = { expectedTop, until: now + 200 };
      return;
    }
    // Bounded one-shot: skip exactly one upcoming synthetic scroll event whose
    // position matches the bottom pin target (distance <= 1 or expectedTop +/- 1px).
    programmaticIgnoreCountRef.current = 1;
    programmaticPinExpectedTopRef.current = typeof expectedTop === 'number' ? expectedTop : null;
    // Watchdog: if the synthetic event is throttled or never fires, release
    // the guard after 200ms so legitimate user input never gets swallowed.
    programmaticIgnoreUntilRef.current = now + 200;
  };

  const revealHiddenOlderItems = () => {
    // Capture reader anchor + head boundary so virtualized stabilization handles
    // prepend smoothly without double scrollTop compensation or clearing on tail chunks.
    captureHistoryLoadAnchor(scrollRef.current);
    if (revealingOlderTimerRef.current) clearTimeout(revealingOlderTimerRef.current);
    setRevealingOlder(true);
    setRenderItemLimit((limit) => limit + CHAT_RENDER_ITEM_INCREMENT);
    revealingOlderTimerRef.current = setTimeout(() => {
      revealingOlderTimerRef.current = null;
      setRevealingOlder(false);
    }, 450);
  };

  // Pure motion + optional policy. Default `engageFollow=true` preserves the
  // public contract used by `onScrollBottomFn` parents (SessionPane,
  // SubSessionWindow), which intentionally call this after the user sends a
  // message and expect "force jump + re-engage".
  // Six independent effects call this (session change, mount, first-content,
  // new events, the resize observer, the height observer) and they all target
  // the same place: the bottom. Each call used to read `scrollHeight`, which
  // forces a synchronous layout of the entire message list.
  //
  // Measured on a 20x-CPU-throttled browser, 300 history events, no streaming:
  //
  //   1 window     5 calls   1.3s   inside a 4.9s  mount task
  //   4 windows   20 calls   3.8s   inside a 12.2s mount task
  //
  // It scales with window count because the windows mount in the same task, so
  // opening several sub-sessions on a slow machine produces one multi-second
  // block during which the tab cannot even process a reload. The redundant
  // flushes buy nothing — coalesce the DOM measure+write to one per frame. The
  // follow/suppress policy stays synchronous so ordering against callers that
  // set state right after is unchanged.
  const pendingScrollFrameRef = useRef<number | null>(null);
  const pendingEngageFollowRef = useRef(false);
  const pendingGrowthRepinRef = useRef(false);
  const pendingVisibleScrollToBottomRef = useRef(false);
  const activeLocateSmoothRef = useRef<{
    eventId: string | null;
    destTop: number;
    until: number;
    cleanup?: () => void;
  } | null>(null);
  const isMountedRef = useRef(true);
  const hasInitialPinCompletedRef = useRef(false);
  // Mirror `loadingOlder` into a ref so mount-settle and passive-pin guards read the CURRENT value.
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const lastVisibleTsRef = useRef(0);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // Single-flight frame for every "follow the bottom" request in this view.
  // These fire from timeline updates, scroll handling and ResizeObserver — all
  // of which keep running while the display is asleep and frames are not
  // produced. A raw rAF per request therefore builds an unbounded backlog that
  // the browser executes in one post-unlock frame. See useCoalescedFrame.
  const scheduleFollowFrame = useCoalescedFrame();

  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const userScrollUpUntilRef = useRef(0);
  const userPointerOrKeyScrollUntilRef = useRef(0);
  const pointerScrollActiveRef = useRef(false);
  const touchMomentumActiveRef = useRef(false);
  const touchDidScrollRef = useRef(false);
  const touchMomentumTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const virtualResetTouchStateRef = useRef<(() => void) | null>(null);
  const virtualScrollMetricsRef = useRef<(() => { bias: number; atTop: boolean }) | null>(null);
  const tabHideSnapshotRef = useRef<{ scrollTop: number; autoScroll: boolean; readerAnchor: ReaderAnchor | null } | null>(null);
  const clearTouchMomentumTimer = () => {
    if (touchMomentumTimerRef.current !== null) {
      clearTimeout(touchMomentumTimerRef.current);
      touchMomentumTimerRef.current = null;
    }
  };
  const armTouchMomentumFallback = () => {
    clearTouchMomentumTimer();
    touchMomentumTimerRef.current = setTimeout(() => {
      touchMomentumTimerRef.current = null;
      if (!touchingChatRef.current) {
        touchMomentumActiveRef.current = false;
      }
    }, 240);
  };
  const resetAllTouchState = (preserveActiveTouch = false) => {
    clearTouchMomentumTimer();
    touchDidScrollRef.current = false;
    touchMomentumActiveRef.current = false;
    if (!preserveActiveTouch) {
      touchingChatRef.current = false;
      touchScrollUpActiveRef.current = false;
      touchGestureClassRef.current = 'none';
      touchNavSuppressedRef.current = false;
      virtualResetTouchStateRef.current?.();
    }
  };
  useEffect(() => () => { clearTouchMomentumTimer(); }, []);
  const isTouchInteracting = () => touchingChatRef.current || touchScrollUpActiveRef.current;
  const isTouchOrMomentumActive = () => isTouchInteracting() || touchMomentumActiveRef.current;
  const hasActiveUserScrollIntent = () => (
    Date.now() < userScrollUpUntilRef.current
    || Date.now() < userPointerOrKeyScrollUntilRef.current
    || pointerScrollActiveRef.current
  );
  const hasPendingPrependAnchor = () => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return false;
    if (loadingOlderRef.current) {
      anchor.sawLoadingOlder = true;
      return true;
    }
    if (anchor.sawLoadingOlder) return false;
    return Date.now() - anchor.createdAt < 10_000;
  };
  const hasActiveScrollAnchorLock = () => Boolean(
    hasActiveExplicitLocate()
    || loadingOlderRef.current
    || hasPendingPrependAnchor(),
  );
  const canPassiveBottomFollow = () => (
    autoScrollRef.current
    && !isTouchInteracting()
    && !hasActiveUserScrollIntent()
    && !hasActiveScrollAnchorLock()
  );
  const hasActiveLocateSmooth = () => Boolean(
    activeLocateSmoothRef.current && Date.now() < activeLocateSmoothRef.current.until,
  );
  const clearActiveLocateSmooth = () => {
    const current = activeLocateSmoothRef.current;
    if (!current) return;
    activeLocateSmoothRef.current = null;
    current.cleanup?.();
  };
  const finishActiveLocateSmooth = (root: HTMLElement) => {
    const current = activeLocateSmoothRef.current;
    if (!current) return;
    activeLocateSmoothRef.current = null;
    current.cleanup?.();
    if (!autoScrollRef.current && current.eventId) {
      const target = findEventElement(root, current.eventId);
      if (target) {
        const { desiredTop, targetHeight } = computeLocateTargetTop(root, target);
        if (targetHeight > 0 && Math.abs(root.scrollTop - desiredTop) > 1) {
          markProgrammaticScroll();
          scrollEventWithinChat(root, target, 'auto');
          lastScrollTopRef.current = root.scrollTop;
          lastScrollHeightRef.current = root.scrollHeight;
          lastClientHeightRef.current = root.clientHeight;
        }
      }
    }
    if (!autoScrollRef.current) {
      captureReaderAnchor();
    }
  };

  const pinScrollToBottomNow = (el: HTMLDivElement, clampToBottom = false) => {
    markProgrammaticScroll();
    pendingGrowthRepinRef.current = false;
    el.scrollTop = clampToBottom && el.clientHeight > 0
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : el.scrollHeight;
    programmaticPinExpectedTopRef.current = el.scrollTop;
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
    lastClientHeightRef.current = el.clientHeight;
    if (!loadingRef.current && lastVisibleTsRef.current > 0 && el.clientHeight > 0 && el.scrollHeight > el.clientHeight) {
      hasInitialPinCompletedRef.current = true;
    }
    syncVirtualScrollPositionRef.current?.();
  };

  const scrollToBottom = (engageFollow: boolean = true) => {
    if (engageFollow) {
      clearActiveLocateSmooth();
      invalidateKeyboardTransition();
      userScrollUpUntilRef.current = 0;
      userPointerOrKeyScrollUntilRef.current = 0;
      pointerScrollActiveRef.current = false;
      touchingChatRef.current = false;
      touchScrollUpActiveRef.current = false;
      autoScrollRef.current = true;
      pendingEngageFollowRef.current = true;
      newSinceUnfollowRef.current = 0;
      setNewSinceUnfollow(0);
      syncCountedUnreadBaseline();
      setShowScrollBtn(false);
      suppressLoadOlder();
      readerRetentionStateRef.current = {
        extra: 0,
        lastTailKey: rawSourceEvents[rawSourceEvents.length - 1]?.eventId ?? null,
      };
      syncVirtualScrollPositionRef.current?.();
    }
    if (!visibleRef.current) {
      if (engageFollow) {
        pendingVisibleScrollToBottomRef.current = true;
      } else {
        pendingGrowthRepinRef.current = false;
      }
      return undefined;
    }
    const el = scrollRef.current;
    if (!el) {
      if (engageFollow) {
        pendingVisibleScrollToBottomRef.current = true;
      } else {
        pendingGrowthRepinRef.current = false;
      }
      return undefined;
    }
    if (!engageFollow) {
      suppressLoadOlder();
    }
    if (pendingScrollFrameRef.current !== null) return;
    pendingScrollFrameRef.current = requestAnimationFrame(() => {
      pendingScrollFrameRef.current = null;
      const shouldEngage = pendingEngageFollowRef.current;
      pendingEngageFollowRef.current = false;
      pendingGrowthRepinRef.current = false;
      if (!visibleRef.current) {
        if (shouldEngage) {
          pendingVisibleScrollToBottomRef.current = true;
        }
        return;
      }
      const node = scrollRef.current;
      if (!node) {
        if (shouldEngage) {
          pendingVisibleScrollToBottomRef.current = true;
        }
        return;
      }
      // A wheel/touch scroll-away can land between scheduling and this frame.
      // Follow intent is re-checked HERE (not only when scheduled) so a reader
      // is never snapped back down by a pin that was queued before they moved.
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      if (!shouldEngage && !preview) {
        if (!canPassiveBottomFollow()) return;
        if (isVirtualizedChatRef.current && node.scrollTop >= maxTop - 1) return;
      }
      if (isVirtualizedChatRef.current && node.clientHeight > 0 && Math.abs(node.scrollTop - maxTop) <= 1) {
        syncVirtualScrollPositionRef.current?.();
        return;
      }
      // Armed here rather than at call time: it is a 200ms one-shot guard
      // against the synthetic scroll event fired by the write below.
      pinScrollToBottomNow(node);
    });
  };
  const scrollToBottomRef = useRef(scrollToBottom);
  scrollToBottomRef.current = scrollToBottom;

  // The reading anchor: the first row that reaches into the viewport and where its
  // top edge sits in SCROLL-CONTENT coordinates (which do not change while the
  // reader scrolls, only when layout above the row changes). Recorded on every user
  // scroll event while the reader is NOT following. Whatever later changes layout
  // above it (virtual rows measured, a page of older history prepended, a banner
  // mounting, an image loading) is undone by moving that row back: the DOM position
  // is the truth, so there is no estimate to get wrong and no way to apply a
  // correction twice.
  //
  // HOW it is undone matters on a phone. A scrollTop write while a finger or its
  // momentum owns the scroller stops the momentum and jumps the content (iOS has no
  // scroll anchoring to lean on), so a virtualized list absorbs the shift in its top
  // offset instead (`absorbTopShiftRef`): nothing on screen moves and no write is
  // made. Only a list that is not virtualized falls back to scrollTop.
  const readerAnchorRef = useRef<ReaderAnchor | null>(null);
  const absorbTopShiftRef = useRef<((delta: number) => number) | null>(null);
  const syncVirtualScrollPositionRef = useRef<(() => void) | null>(null);
  const flushNegativeBiasRef = useRef<(() => void) | null>(null);
  const isVirtualizedChatRef = useRef(false);
  isVirtualizedChatRef.current = !preview && displayViewItems.length > 24;
  useEffect(() => {
    const onScaleChange = () => {
      if (isVirtualizedChatRef.current) {
        readerAnchorRef.current = null;
      }
    };
    window.addEventListener(UI_SCALE_EVENT, onScaleChange);
    return () => window.removeEventListener(UI_SCALE_EVENT, onScaleChange);
  }, []);
  const captureReaderAnchor = () => {
    const root = scrollRef.current;
    if (!root || !visibleRef.current || root.clientHeight <= 0) return;
    const rectScale = getDomRectToLayoutScale(root);
    const rootTop = root.getBoundingClientRect().top;
    // Stop at the first row that reaches into the viewport: rows above it are not
    // measured, so a long normal-flow list costs O(rows above the viewport) reads
    // of already-clean layout, not a scan of the whole history.
    const rows: Array<{ id: string; top: number; bottom: number }> = [];
    for (const node of root.querySelectorAll<HTMLElement>('[data-event-id]')) {
      const id = node.getAttribute('data-event-id');
      if (!id) continue;
      const rect = node.getBoundingClientRect();
      const top = (rect.top - rootTop) / rectScale;
      const bottom = (rect.bottom - rootTop) / rectScale;
      rows.push({ id, top, bottom });
      if (bottom > 1) break;
    }
    readerAnchorRef.current = pickReaderAnchor(rows, 0, root.scrollTop);
  };
  const resolveReaderAnchorForVirtualizer = () => {
    const anchor = readerAnchorRef.current;
    const root = scrollRef.current;
    if (!anchor || !root) return null;
    return {
      id: anchor.id,
      visualTop: anchor.contentTop - root.scrollTop,
    };
  };
  const captureHistoryLoadAnchor = (el: HTMLDivElement | null) => {
    readerAnchorCompensatedRef.current = false;
    if (!autoScrollRef.current && !hasActiveLocateSmooth()) {
      captureReaderAnchor();
    }
    if (el) {
      scrollAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstEventId: rawSourceEvents[0]?.eventId ?? null,
        firstDisplayKey: displayViewItems[0]?.key ?? null,
        prevLimit: renderItemLimit,
        wasVirtualized: isVirtualizedChatRef.current && el.clientHeight > 0,
        sawLoadingOlder: Boolean(loadingOlderRef.current),
        createdAt: Date.now(),
      };
    }
  };
  const restoreReaderAnchor = (): boolean => {
    const activeLocate = activeLocateSmoothRef.current;
    const root = scrollRef.current;
    if (!root) return false;
    if (activeLocate) {
      // Never write scrollTop mid-smooth-scroll (browsers abort native smooth
      // animations on programmatic scrollTop assignment); finishActiveLocateSmooth
      // reconciles directly around the located target by eventId once settled.
      if (Date.now() < activeLocate.until) return true;
      finishActiveLocateSmooth(root);
      return true;
    }
    const anchor = readerAnchorRef.current;
    if (!anchor) return false;
    // Attribute lookup by iteration: ids are opaque strings, and this avoids
    // building a selector from them (no escaping rules to get wrong).
    let node: HTMLElement | null = null;
    for (const candidate of root.querySelectorAll<HTMLElement>('[data-event-id]')) {
      if (candidate.getAttribute('data-event-id') === anchor.id) { node = candidate; break; }
    }
    // The anchor row left the DOM (virtualized out): pick the row now in view.
    if (!node) {
      captureReaderAnchor();
      return false;
    }
    const rectScale = getDomRectToLayoutScale(root);
    const contentTop = ((node.getBoundingClientRect().top - root.getBoundingClientRect().top) / rectScale) + root.scrollTop;
    const delta = computeReaderAnchorDelta(anchor.contentTop, contentTop);
    if (delta === 0) return true;
    readerAnchorCompensatedRef.current = true;
    const remainder = absorbTopShiftRef.current ? absorbTopShiftRef.current(delta) : delta;
    if (remainder === 0) return true; // absorbed: the row is back where it was, nothing was written
    if (isTouchOrMomentumActive()) return true;
    const prevScrollTop = root.scrollTop;
    const targetTop = prevScrollTop + remainder;
    markProgrammaticScroll('reader', targetTop);
    root.scrollTop = targetTop;
    if (programmaticReaderTargetRef.current) {
      programmaticReaderTargetRef.current.expectedTop = root.scrollTop;
    }
    const appliedDelta = root.scrollTop - prevScrollTop;
    // Content moved by `appliedDelta`, the viewport followed it: re-record the row.
    // Sync to actual contentTop when scrollTop clamped so a clamped container cannot oscillate.
    readerAnchorRef.current = {
      ...anchor,
      contentTop: Math.abs(appliedDelta - remainder) > 0.5 ? contentTop : anchor.contentTop + appliedDelta,
    };
    return true;
  };

  // Virtualized row measurements are the only layout correction that may
  // adjust the viewport outside the normal content-follow effects. Keep that
  // correction here so one owner decides whether the user is pinned or
  // reading an older anchor. In particular, use the pre-measurement pin bit:
  // after a streaming row grows, the post-growth distance is necessarily
  // non-zero when `overflow-anchor` is disabled and must not be mistaken for a
  // user scroll-away.
  // Single owner of the viewport after a commit / row measurement: a follower is
  // re-pinned using the PRE-change pin bit (after a row grows the post-growth
  // distance is non-zero even though the user was pinned - `overflow-anchor: none`
  // means nothing else compensates); a reader's anchor row is re-aligned.
  const applyMeasuredLayoutScroll = useCallback((root: HTMLDivElement, wasAtBottom: boolean) => {
    if (!autoScrollRef.current) {
      restoreReaderAnchor();
      return;
    }
    if (isTouchOrMomentumActive() || hasActiveUserScrollIntent() || hasActiveScrollAnchorLock() || hasActiveLocateSmooth()) {
      return;
    }
    if (!hasInitialPinCompletedRef.current) {
      const targetTop = Math.max(0, root.scrollHeight - root.clientHeight);
      if (Math.abs(root.scrollTop - targetTop) > 1) {
        markProgrammaticScroll();
        pendingGrowthRepinRef.current = false;
        root.scrollTop = targetTop;
        lastScrollTopRef.current = root.scrollTop;
        lastScrollHeightRef.current = root.scrollHeight;
        lastClientHeightRef.current = root.clientHeight;
      }
      if (!loadingRef.current && lastVisibleTsRef.current > 0 && root.clientHeight > 0 && root.scrollHeight > root.clientHeight) {
        hasInitialPinCompletedRef.current = true;
      }
      return;
    }
    const correction = computeMeasuredScrollCorrection({
      wasAtBottom: wasAtBottom || (root.scrollTop === 0 && root.scrollHeight > root.clientHeight),
      autoFollow: true,
      currentTop: root.scrollTop,
      scrollHeight: root.scrollHeight,
      clientHeight: root.clientHeight,
      anchorDelta: 0,
    });
    if (correction?.kind === 'pin') {
      markProgrammaticScroll();
      pendingGrowthRepinRef.current = false;
      root.scrollTop = correction.targetTop;
      lastScrollTopRef.current = root.scrollTop;
      lastScrollHeightRef.current = root.scrollHeight;
      lastClientHeightRef.current = root.clientHeight;
    }
  }, []);

  // (No `followIfEngaged` helper: the two callsites that need it are also
  // preview-aware, and inlining `if (preview || autoScrollRef.current)`
  // there reads more clearly than threading preview-awareness through a
  // helper that would otherwise have to capture the prop.)

  // On server or session change, reset scroll position to bottom before initial hydration runs.
  useEffect(() => {
    autoScrollRef.current = true;
    hasInitialScrolledRef.current = false;
    newSinceUnfollowRef.current = 0;
    setNewSinceUnfollow(0);
    syncCountedUnreadBaseline();
    setShowScrollBtn(false);
    suppressLoadOlder();
    // Force scroll to bottom on server/tab switch — the auto-scroll effect may not fire
    // if no new events arrived while this tab was inactive.
    scheduleFollowFrame(() => {
      if (!canPassiveBottomFollow()) return;
      scrollToBottom(false);
    });
  }, [scrollScopeKey, scheduleFollowFrame]);

  // On mobile: when keyboard opens, viewport shrinks across multiple frames (soft keyboard
  // animation, QuickType candidate bar, async `--vvh` settle, `.subcard-bar` hiding).
  // Keep following chats pinned to the exact bottom across all settle passes without
  // synchronous layout reads on `focusin`, while preserving scrolled-up reading offsets.
  useEffect(() => {
    if (preview) return undefined;
    const vv = window.visualViewport;
    if (!vv) return undefined;
    let savedVisibleBottom = 0;
    let savedWasNearBottom = true;
    let hasReaderSnapshot = false;
    let followEligibleOnFocus = false;
    let focusUserScrollSeq = userScrollIntentSeqRef.current;
    let lastClientHeightOnReconcile = scrollRef.current?.clientHeight ?? 0;
    let prevHeight = vv.height;
    let prevOffsetTop = vv.offsetTop ?? 0;
    let resizeRafId: number | null = null;
    let followUpRafId: number | null = null;
    let settleTimerId: ReturnType<typeof setTimeout> | null = null;

    const isPotentialKeyboardFocusTarget = (target: EventTarget | null): boolean => {
      if (!target || target === document || target === window) return true;
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT';
    };

    const canRestoreReaderSnapshot = (): boolean => (
      hasReaderSnapshot
      && !savedWasNearBottom
      && !followEligibleOnFocus
      && userScrollIntentSeqRef.current === focusUserScrollSeq
    );

    const clearFollowUps = () => {
      if (followUpRafId !== null) {
        cancelAnimationFrame(followUpRafId);
        followUpRafId = null;
      }
      if (settleTimerId !== null) {
        clearTimeout(settleTimerId);
        settleTimerId = null;
      }
    };

    const reconcile = (forceFollowCheck: boolean, viewportHeightChanged = false) => {
      const el = scrollRef.current;
      if (!el || !visibleRef.current || preview) return;
      if (isTouchInteracting() || hasActiveScrollAnchorLock()) return;
      if (autoScrollRef.current) {
        if (hasActiveUserScrollIntent()) return;
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (el.scrollTop < maxTop - 1) {
          pinScrollToBottomNow(el);
        } else if (forceFollowCheck) {
          syncVirtualScrollPositionRef.current?.();
        }
        lastClientHeightOnReconcile = el.clientHeight;
        return;
      }
      if (!canRestoreReaderSnapshot()) {
        hasReaderSnapshot = false;
        return;
      }
      const scrollHeight = el.scrollHeight;
      const clientHeight = el.clientHeight;
      const targetTop = computeVisualViewportReaderTargetTop({
        savedVisibleBottom,
        clientHeight,
        scrollHeight,
      });
      const clientHeightChanged = lastClientHeightOnReconcile > 0
        && Math.abs(clientHeight - lastClientHeightOnReconcile) > 0.5;
      if (viewportHeightChanged || clientHeightChanged || (forceFollowCheck && Math.abs(el.scrollTop - targetTop) > 0.5)) {
        lastClientHeightOnReconcile = clientHeight;
        if (Math.abs(el.scrollTop - targetTop) > 0.5) {
          markProgrammaticScroll();
          el.scrollTop = targetTop;
          lastScrollTopRef.current = targetTop;
          syncVirtualScrollPositionRef.current?.();
        }
        lastScrollHeightRef.current = scrollHeight;
        lastClientHeightRef.current = clientHeight;
      }
    };

    const scheduleSettlePass = () => {
      clearFollowUps();
      const scheduledSeq = focusUserScrollSeq;
      const runIfUninterrupted = () => {
        if (isTouchInteracting() || userScrollIntentSeqRef.current !== scheduledSeq) {
          hasReaderSnapshot = false;
          return;
        }
        reconcile(true);
      };
      followUpRafId = requestAnimationFrame(() => {
        followUpRafId = null;
        runIfUninterrupted();
      });
      settleTimerId = setTimeout(() => {
        settleTimerId = null;
        runIfUninterrupted();
      }, 240);
    };

    const onFocusIn = (e: FocusEvent) => {
      if (!isPotentialKeyboardFocusTarget(e.target)) return;
      suppressLoadOlder();
      viewportTransitionUntilRef.current = Date.now() + 600;
      focusUserScrollSeq = userScrollIntentSeqRef.current;
      followEligibleOnFocus = autoScrollRef.current;
      if (autoScrollRef.current) {
        savedVisibleBottom = 0;
        savedWasNearBottom = true;
        hasReaderSnapshot = false;
        // Skip synchronous scrollHeight reads when already auto-following.
        if (settleTimerId !== null) clearTimeout(settleTimerId);
        const scheduledSeq = focusUserScrollSeq;
        settleTimerId = setTimeout(() => {
          settleTimerId = null;
          if (!isTouchInteracting() && userScrollIntentSeqRef.current === scheduledSeq && autoScrollRef.current) {
            reconcile(true);
          }
        }, 240);
        return;
      }
      const el = scrollRef.current;
      if (!el) return;
      lastClientHeightOnReconcile = el.clientHeight;
      const currentBottomOffset = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
      savedVisibleBottom = Math.max(0, el.scrollTop + el.clientHeight);
      savedWasNearBottom = currentBottomOffset < 150;
      hasReaderSnapshot = !savedWasNearBottom;
    };

    const onViewportChange = (isResize: boolean) => {
      const nextHeight = vv.height;
      const nextOffsetTop = vv.offsetTop ?? 0;
      if (nextHeight === prevHeight && nextOffsetTop === prevOffsetTop) return;
      if (!isResize && isTouchInteracting() && nextHeight === prevHeight) {
        prevOffsetTop = nextOffsetTop;
        return;
      }
      suppressLoadOlder();
      if (!isTouchInteracting() && (autoScrollRef.current || canRestoreReaderSnapshot())) {
        viewportTransitionUntilRef.current = Date.now() + 600;
      }
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        const latestHeight = vv.height;
        const latestOffsetTop = vv.offsetTop ?? 0;
        const heightChanged = latestHeight !== prevHeight;
        const changed = heightChanged || latestOffsetTop !== prevOffsetTop;
        if (!changed) return;
        prevHeight = latestHeight;
        prevOffsetTop = latestOffsetTop;
        if (isTouchInteracting() && !heightChanged) return;
        reconcile(false, heightChanged);
        if (!isTouchInteracting() && (autoScrollRef.current || canRestoreReaderSnapshot())) {
          scheduleSettlePass();
        }
      });
    };

    const onResize = () => onViewportChange(true);
    const onViewportScroll = () => onViewportChange(false);

    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onViewportScroll);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId);
        resizeRafId = null;
      }
      clearFollowUps();
      vv.removeEventListener('resize', onResize);
      vv.removeEventListener('scroll', onViewportScroll);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [preview, scrollScopeKey]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Expose scroll-to-bottom fn to parent via stable ref delegate so retained/hidden
  // parents never invoke a stale closure after `visible` transitions false -> true.
  // Delayed settle calls pass `{ passive: true }` so an upward scroll/touch/wheel
  // landing between frames still wins over switch settle.
  useEffect(() => {
    const unregister = onScrollBottomFn?.((opts?: { passive?: boolean }) => {
      if (!isMountedRef.current) return false;
      const engageFollow = opts?.passive !== true;
      if (!engageFollow && !preview && !canPassiveBottomFollow()) {
        return true;
      }
      scrollToBottomRef.current(engageFollow);
      return true;
    });
    return () => {
      if (typeof unregister === 'function') unregister();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onScrollBottomFn]);

  // Scroll to bottom once on mount (e.g. when switching terminal→chat).
  // Keep separate from fn-registration so parent re-renders don't re-trigger.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (visibleRef.current && !hasActiveExplicitLocate()) {
      scrollToBottom(false);
    }
  }, []);

  // Track whether the last sent user bubble is above/below/inside the
  // viewport. Only "above" flips the pin on — that's when new assistant
  // output has pushed the user's last prompt off the top and they'd
  // otherwise have to scroll up to re-read it. Below / intersecting cases
  // both leave the pin hidden.
  const syncPinnedTargetRef = useRef<((forceIfConnected?: boolean) => void) | null>(null);

  useEffect(() => {
    // Preview mode (sub-session card) never renders the pinned banner — it
    // sits in `.chat-main`'s normal flow as a sibling of `.chat-view`, so its
    // appearance/disappearance shifts content height by ~60 px. Inside the
    // small preview card the user's last bubble can be just outside the
    // viewport top by ≤60 px; banner-shows pushes the bubble down into the
    // viewport, IO fires `isIntersecting=true`, banner-hides pulls the
    // bubble back above viewport, IO fires again — infinite oscillation
    // around ~50–100 px from bottom. Bail in preview so neither the banner
    // nor the observer can run.
    if (preview) {
      syncPinnedTargetRef.current = null;
      setPinnedAboveViewport(false);
      return;
    }
    if (!lastSentUserMessage) {
      syncPinnedTargetRef.current = null;
      setPinnedAboveViewport(false);
      return;
    }
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    // jsdom (unit tests) and a small long tail of old WebKit versions don't
    // ship IntersectionObserver. Bail before touching it — no pin is better
    // than a blow-up rendering any chat view at all.
    if (typeof IntersectionObserver === 'undefined') {
      syncPinnedTargetRef.current = null;
      setPinnedAboveViewport(false);
      return;
    }

    // In sub-session cards the .chat-view doesn't actually scroll — its
    // parent .subcard-preview holds the scrollbar and .chat-view just grows
    // with content. Observing .chat-view as root would therefore never fire
    // an above-viewport event. Detect the real scrolling ancestor and use
    // that instead. For main pane + sub-session window this naturally
    // resolves back to .chat-view itself.
    const root = findScrollParent(scrollEl);
    let observedTarget: HTMLElement | null = null;
    let syncRafId: number | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const evaluatePinnedGeometry = (
      activeTarget: HTMLElement,
      rect: { top: number; bottom: number; left?: number; right?: number; width?: number; height?: number },
      bounds: { top: number; bottom: number; width?: number; height?: number },
      isIntersectingHint?: boolean,
    ) => {
      if (!activeTarget.isConnected) return;
      const rectScale = getDomRectToLayoutScale(scrollEl);
      const showThreshold = bounds.top - 4 * rectScale;
      const hideThreshold = bounds.top + 8 * rectScale;
      const isAllZeroRect = rect.top === 0 && rect.bottom === 0
        && (rect.left ?? 0) === 0 && (rect.right ?? 0) === 0
        && (rect.width ?? 0) === 0 && (rect.height ?? 0) === 0;

      if (isIntersectingHint === false) {
        if (isAllZeroRect) return;
        if (rect.bottom <= showThreshold) {
          setPinnedAboveViewport(true);
          return;
        }
      } else if (isIntersectingHint === undefined && !isAllZeroRect && rect.bottom <= showThreshold) {
        setPinnedAboveViewport(true);
        return;
      }

      const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      if (scrollEl.scrollTop > maxTop + 2) {
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = null;
          scheduleSync();
        }, 180);
        return;
      }

      if (isIntersectingHint === true) {
        if (isAllZeroRect || rect.bottom >= hideThreshold) {
          setPinnedAboveViewport(false);
        }
      } else if (!isAllZeroRect && (rect.bottom >= hideThreshold || rect.top >= bounds.bottom)) {
        setPinnedAboveViewport(false);
      }
    };

    let ensureObservedTarget: () => HTMLElement | null = () => null;
    const syncPinnedFromGeometry = () => {
      const activeTarget = ensureObservedTarget();
      if (!activeTarget || !activeTarget.isConnected) return;
      if (scrollEl.clientHeight <= 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      const bounds = root.getBoundingClientRect();
      const rect = activeTarget.getBoundingClientRect();
      const hasRootSize = bounds.width > 0 || bounds.height > 0 || bounds.top !== 0 || bounds.bottom !== 0;
      const hasTargetSize = rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.bottom !== 0;
      if (!hasRootSize || !hasTargetSize) return;
      evaluatePinnedGeometry(activeTarget, rect, bounds);
    };

    const scheduleSync = () => {
      if (typeof requestAnimationFrame !== 'function') {
        syncPinnedFromGeometry();
        return;
      }
      if (syncRafId !== null) return;
      syncRafId = requestAnimationFrame(() => {
        syncRafId = null;
        syncPinnedFromGeometry();
      });
    };

    const observer = new IntersectionObserver((entries) => {
      const activeTarget = ensureObservedTarget();
      if (!activeTarget) return;
      for (const entry of entries) {
        if (entry.target !== activeTarget) continue;
        if (!activeTarget.isConnected || !entry.rootBounds) continue;
        evaluatePinnedGeometry(activeTarget, entry.boundingClientRect, entry.rootBounds, entry.isIntersecting);
      }
    }, { root, threshold: [0, 1] });

    ensureObservedTarget = () => {
      if (observedTarget && observedTarget.isConnected) {
        return observedTarget;
      }
      if (observedTarget) {
        observer.unobserve(observedTarget);
        observedTarget = null;
      }
      const next = findEventElement(scrollEl, lastSentUserMessage.eventId);
      if (next && next.isConnected) {
        observedTarget = next;
        observer.observe(next);
        return next;
      }
      return null;
    };

    if (!ensureObservedTarget()) {
      // Target not mounted yet (virtualization, pagination) — treat as above
      // viewport ONLY if the user isn't sitting at the bottom of the scroll
      // (i.e. they're reading older history). Otherwise keep the pin hidden
      // so a bubble that never actually rendered doesn't cause a ghost pin.
      const atBottom = Math.abs(scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop) < 40;
      setPinnedAboveViewport(!atBottom);
    }

    syncPinnedTargetRef.current = (forceIfConnected = false) => {
      if (!forceIfConnected && observedTarget && observedTarget.isConnected) return;
      syncPinnedFromGeometry();
    };
    root.addEventListener('scroll', scheduleSync, { passive: true });
    root.addEventListener('scrollend', scheduleSync, { passive: true });
    scrollEl.addEventListener('touchend', scheduleSync, { passive: true });
    scheduleSync();
    return () => {
      syncPinnedTargetRef.current = null;
      observer.disconnect();
      root.removeEventListener('scroll', scheduleSync);
      root.removeEventListener('scrollend', scheduleSync);
      scrollEl.removeEventListener('touchend', scheduleSync);
      if (syncRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(syncRafId);
      }
      if (settleTimer !== null) clearTimeout(settleTimer);
    };
  }, [lastSentUserMessage?.eventId, preview]);

  // Stamp when the pin banner toggles so the ResizeObserver can tell its own
  // ~60px height shift apart from a genuine viewport resize (sub-session bar,
  // keyboard) and skip re-pinning to bottom for the former. See bannerToggleAtRef.
  //
  // Compare against the previous value instead of just running on the dep change:
  // an effect keyed on `[pinnedAboveViewport]` ALSO runs on mount, which stamped a
  // 300ms suppression window over the most layout-unstable moment there is — the
  // first frames after a page refresh, when `--vvh` is applied from an effect, the
  // composer rehydrates its saved draft, and the sub-session bar runs its 200ms
  // max-height transition. Every one of those shrinks `.chat-view` while
  // `scrollTop` stays put (the list sets `overflow-anchor: none`, so the engine
  // never compensates), and the suppressed ResizeObserver consumed the change
  // without re-pinning — leaving the view permanently a little above the bottom
  // after every reload. Mount is not a toggle, so it must not stamp.
  const prevPinnedAboveViewportRef = useRef(pinnedAboveViewport);
  useEffect(() => {
    if (prevPinnedAboveViewportRef.current === pinnedAboveViewport) return;
    prevPinnedAboveViewportRef.current = pinnedAboveViewport;
    bannerToggleJustMountedRef.current = pinnedAboveViewport;
    bannerToggleAtRef.current = Date.now();
  }, [pinnedAboveViewport]);

  // Auto-scroll only on visible new events — agent.status / assistant.thinking / usage.update
  // events are filtered from the chat view but still part of `events`, so using the raw last ts
  // would trigger spurious scrolls while the agent is running without any new visible content.
  const lastVisibleTs = historySignals.lastVisibleTs;
  lastVisibleTsRef.current = lastVisibleTs;
  useEffect(() => {
    syncPinnedTargetRef.current?.(true);
  }, [renderedRevision, lastVisibleTs]);
  const prevVisibleTsRef = useRef(lastVisibleTs);
  const hasInitialScrolledRef = useRef(false);
  const layoutHandledVisibleTsRef = useRef(lastVisibleTs);
  const prevRenderedRevisionRef = useRef(renderedRevision);
  const latestRenderedRevisionRef = useRef(renderedRevision);
  latestRenderedRevisionRef.current = renderedRevision;
  const prevLoadingRef = useRef(loading);
  const renderScrollScopeRef = useRef<string>(scrollScopeKey);
  const renderVisibleRef = useRef(visible);
  const prevScrollScopeRef = useRef<string>(scrollScopeKey);
  const prevVisibleRef = useRef(visible);

  const resetFollowRefsForSwitch = (engageFollow: boolean) => {
    clearActiveLocateSmooth();
    autoScrollRef.current = true;
    pendingEngageFollowRef.current = engageFollow;
    pendingGrowthRepinRef.current = false;
    hasInitialScrolledRef.current = false;
    hasInitialPinCompletedRef.current = false;
    userScrollUpUntilRef.current = 0;
    userPointerOrKeyScrollUntilRef.current = 0;
    pointerScrollActiveRef.current = false;
    invalidateKeyboardTransition();
    lastScrollHeightRef.current = 0;
    lastClientHeightRef.current = 0;
    readerAnchorRef.current = null;
    newSinceUnfollowRef.current = 0;
    syncCountedUnreadBaseline();
  };

  const resetFollowUiStateForSwitch = () => {
    setNewSinceUnfollow(0);
    setShowScrollBtn(false);
    suppressLoadOlder();
  };

  // Synchronously reset follow/reader refs before child VirtualizedViewItems renders or
  // runs its child useLayoutEffect on scope change or visible: false -> true.
  if (renderScrollScopeRef.current !== scrollScopeKey) {
    renderScrollScopeRef.current = scrollScopeKey;
    pendingVisibleScrollToBottomRef.current = false;
    prevVisibleTsRef.current = 0;
    layoutHandledVisibleTsRef.current = 0;
    lastScrollTopRef.current = 0;
    resetFollowRefsForSwitch(false);
  }
  const renderBecameVisible = !preview && !renderVisibleRef.current && visible && !hasActiveExplicitLocate();
  renderVisibleRef.current = visible;
  const shouldKeepScrollOnReveal = preserveScrollOnReveal
    && !pendingVisibleScrollToBottomRef.current
    && (hasInitialScrolledRef.current || hasInitialPinCompletedRef.current || !autoScrollRef.current);
  if (renderBecameVisible && !shouldKeepScrollOnReveal) {
    resetFollowRefsForSwitch(pendingVisibleScrollToBottomRef.current);
  }

  // Clear React state + load-older timer synchronously in layout effect when (serverId, sessionId) changes.
  useLayoutEffect(() => {
    if (prevScrollScopeRef.current === scrollScopeKey) return;
    prevScrollScopeRef.current = scrollScopeKey;
    pendingVisibleScrollToBottomRef.current = false;
    prevVisibleTsRef.current = 0;
    layoutHandledVisibleTsRef.current = 0;
    lastScrollTopRef.current = 0;
    resetFollowRefsForSwitch(false);
    resetFollowUiStateForSwitch();
  }, [scrollScopeKey]);

  // Synchronous scroll-to-bottom BEFORE paint on initial history load or when a
  // retained ChatView becomes visible again (visible: false -> true).
  // useLayoutEffect runs after DOM mutation but before the browser paints,
  // so the user never sees content at the top position.
  useLayoutEffect(() => {
    const becameVisible = !prevVisibleRef.current && visible;
    const becameHidden = prevVisibleRef.current && !visible;
    prevVisibleRef.current = visible;
    if (becameHidden) {
      // Clear lingering momentum/timers on hide while preserving an active finger-down touch.
      resetAllTouchState(touchingChatRef.current);
      if (preserveScrollOnReveal) {
        const el = scrollRef.current;
        if (el && el.clientHeight > 0) {
          if (!autoScrollRef.current) captureReaderAnchor();
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
          lastClientHeightRef.current = el.clientHeight;
        }
        tabHideSnapshotRef.current = {
          scrollTop: lastScrollTopRef.current,
          autoScroll: autoScrollRef.current,
          readerAnchor: readerAnchorRef.current,
        };
      } else {
        tabHideSnapshotRef.current = null;
      }
      return;
    }
    if (!visible) return;
    const hasPendingVisibleScroll = pendingVisibleScrollToBottomRef.current && !hasActiveExplicitLocate();
    if (pendingVisibleScrollToBottomRef.current) {
      pendingVisibleScrollToBottomRef.current = false;
    }
    if (hasPendingVisibleScroll) {
      resetFollowRefsForSwitch(true);
      resetFollowUiStateForSwitch();
      if (scrollRef.current) {
        pinScrollToBottomNow(scrollRef.current);
      }
      scrollToBottom(true);
    }
    if (preview) return;
    if (becameVisible && !hasPendingVisibleScroll && !hasActiveExplicitLocate()) {
      if (preserveScrollOnReveal && (hasInitialScrolledRef.current || hasInitialPinCompletedRef.current || !autoScrollRef.current)) {
        const el = scrollRef.current;
        if (autoScrollRef.current && canPassiveBottomFollow() && !touchMomentumActiveRef.current && !hasActiveLocateSmooth()) {
          passiveTransitionUntilRef.current = Date.now() + PASSIVE_FOLLOW_TRANSITION_MS;
          if (el && isFollowingViewportLagging(el.scrollHeight, el.scrollTop, el.clientHeight, 1)) {
            pinScrollToBottomNow(el, true);
          }
          scrollToBottom(false);
        } else if (!autoScrollRef.current) {
          hasInitialScrolledRef.current = true;
          hasInitialPinCompletedRef.current = true;
          if (el) {
            const snap = tabHideSnapshotRef.current;
            tabHideSnapshotRef.current = null;
            if (snap?.readerAnchor && !readerAnchorRef.current) {
              readerAnchorRef.current = snap.readerAnchor;
            }
            const restoreTop = snap && snap.scrollTop > 1 ? snap.scrollTop : lastScrollTopRef.current;
            const canRestoreReaderPos = !isTouchOrMomentumActive() && !hasActiveScrollAnchorLock() && !hasActiveLocateSmooth();
            if (canRestoreReaderPos && el.scrollTop <= 1 && restoreTop > 1 && el.scrollHeight > el.clientHeight) {
              const targetTop = Math.min(restoreTop, Math.max(0, el.scrollHeight - el.clientHeight));
              markProgrammaticScroll('reader', targetTop);
              el.scrollTop = targetTop;
              lastScrollTopRef.current = el.scrollTop;
              syncVirtualScrollPositionRef.current?.();
            } else {
              lastScrollTopRef.current = el.scrollTop;
              syncVirtualScrollPositionRef.current?.();
            }
          }
        }
      } else {
        resetFollowRefsForSwitch(false);
        resetFollowUiStateForSwitch();
      }
      // Arm a unified short passive transition window after all becameVisible resets
      // and scrollToBottom(true) calls (which clear the window) so lagged mid-list
      // WebKit scroll events never disengage auto-follow across default, preserve=true
      // pending, or preserve=true non-pending reveal paths.
      if (autoScrollRef.current && canPassiveBottomFollow() && !touchMomentumActiveRef.current && !hasActiveLocateSmooth()) {
        passiveTransitionUntilRef.current = Date.now() + PASSIVE_FOLLOW_TRANSITION_MS;
      }
    }
    if (becameVisible && hasPendingVisibleScroll && !preview && !hasActiveExplicitLocate() && autoScrollRef.current && canPassiveBottomFollow() && !touchMomentumActiveRef.current && !hasActiveLocateSmooth()) {
      passiveTransitionUntilRef.current = Date.now() + PASSIVE_FOLLOW_TRANSITION_MS;
    }
    if (lastVisibleTs === 0) {
      // Clearing events to empty (e.g. server switch / refresh reset) must arm
      // initial pin again so delayed repopulation still pins synchronously.
      hasInitialScrolledRef.current = false;
      hasInitialPinCompletedRef.current = false;
      lastScrollHeightRef.current = 0;
      lastClientHeightRef.current = 0;
    } else if (!hasInitialScrolledRef.current) {
      hasInitialScrolledRef.current = true;
      // Pin synchronously before paint whenever initial content renders (both
      // pre-seeded and async-hydrated) so the first painted frame never sits
      // at scrollTop=0, and schedule a non-engaging rAF pass for post-paint settle.
      if (canPassiveBottomFollow()) {
        suppressLoadOlder();
        if (scrollRef.current) {
          pinScrollToBottomNow(scrollRef.current, true);
        }
        scrollToBottom(false);
      }
    }
  }, [lastVisibleTs, preserveScrollOnReveal, scrollScopeKey, visible]);

  // Any visible content update should follow IFF the user is currently
  // engaged with auto-follow. Preview mode keeps its existing "always follow"
  // contract because it is a tiny live monitor, not a reading surface.
  // Skip while prepending older history so anchor restoration can preserve position.
  const dockedAskKey = dockedPendingAskEntries.length > 0
    ? dockedPendingAskEntries.map((entry) => entry.event.eventId).join('\0')
    : null;
  const prevDockedAskKeyRef = useRef<string | null>(null);
  const prevUnreadWindowEventsRef = useRef<readonly TimelineEvent[] | null>(null);
  useLayoutEffect(() => {
    const revisionChanged = renderedRevision !== prevRenderedRevisionRef.current;
    const contentBecameVisible = prevLoadingRef.current && !loading;
    const dockedAskChanged = dockedAskKey !== prevDockedAskKeyRef.current && dockedAskKey !== null;
    const windowEventsChanged = windowEvents !== prevUnreadWindowEventsRef.current;
    prevRenderedRevisionRef.current = renderedRevision;
    prevLoadingRef.current = loading;
    prevDockedAskKeyRef.current = dockedAskKey;
    prevUnreadWindowEventsRef.current = windowEvents;
    if (!revisionChanged && !contentBecameVisible && !dockedAskChanged && !windowEventsChanged) return;
    const shouldFollow = preview || autoScrollRef.current;
    const prefixEnd = findPrependedPrefixEndIndex(windowEvents, previousUnreadHeadIdsRef.current);
    previousUnreadHeadIdsRef.current = extractUnreadHeadBoundaryIds(windowEvents);
    if (!shouldFollow) {
      // Absorb only prepended/widened older history strictly before the previous
      // window boundary, and count newly-finalized tail replies or streaming
      // completions even if they arrive while `loadingOlder` / `scrollAnchorRef`
      // is active so they are never swallowed or deferred into history backfill.
      let addedFinalEvents = 0;
      const nextCounted = new Set(countedFinalEventIdsRef.current);
      for (const entry of finalUnreadEntries) {
        if (entry.index < prefixEnd) {
          nextCounted.add(entry.eventId);
          continue;
        }
        if (nextCounted.has(entry.eventId)) continue;
        nextCounted.add(entry.eventId);
        addedFinalEvents += 1;
      }
      countedFinalEventIdsRef.current = nextCounted;
      if (addedFinalEvents > 0) {
        newSinceUnfollowRef.current += addedFinalEvents;
        setNewSinceUnfollow(newSinceUnfollowRef.current);
      }
      if (!loadingOlder && !scrollAnchorRef.current && (revisionChanged || contentBecameVisible || dockedAskChanged)) {
        layoutHandledVisibleTsRef.current = lastVisibleTs;
      }
      return;
    }
    // Keep the counted baseline current while following so switching into reader
    // mode later never treats already-displayed history as unread.
    for (const entry of finalUnreadEntries) {
      countedFinalEventIdsRef.current.add(entry.eventId);
    }
    if (!revisionChanged && !contentBecameVisible && !dockedAskChanged) return;
    if (loadingOlder || scrollAnchorRef.current) return;
    if (!preview && hasActiveScrollAnchorLock()) {
      layoutHandledVisibleTsRef.current = lastVisibleTs;
      return;
    }
    if (contentBecameVisible) {
      suppressLoadOlder();
    }
    const el = scrollRef.current;
    const hasExplicitUserScrollUp = hasActiveUserScrollIntent();
    const maxTop = el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
    if (
      !preview
      && el
      && el.scrollHeight > el.clientHeight
      && !hasExplicitUserScrollUp
      && !isTouchInteracting()
      && !hasActiveScrollAnchorLock()
      && Math.abs(el.scrollTop - maxTop) > 1
      && (
        !hasInitialPinCompletedRef.current
        || contentBecameVisible
        || dockedAskChanged
        || el.scrollTop === 0
        || el.scrollHeight !== lastScrollHeightRef.current
        || (lastClientHeightRef.current > 0 && el.clientHeight < lastClientHeightRef.current)
      )
    ) {
      if (!hasInitialPinCompletedRef.current || contentBecameVisible || el.scrollTop === 0 || el.scrollHeight < lastScrollHeightRef.current) {
        suppressLoadOlder();
      }
      pinScrollToBottomNow(el, true);
    } else if (
      !preview
      && el
      && visibleRef.current
      && el.clientHeight > 0
      && !hasExplicitUserScrollUp
      && !isTouchInteracting()
      && !hasActiveScrollAnchorLock()
      && Math.abs(el.scrollTop - maxTop) <= 1
    ) {
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      lastClientHeightRef.current = el.clientHeight;
    }
    scrollToBottom(false);
    layoutHandledVisibleTsRef.current = lastVisibleTs;
  }, [preview, renderedRevision, loading, loadingOlder, lastVisibleTs, windowEvents, finalUnreadEntries, dockedAskKey]);

  // Restore scroll position after Load Older / revealHiddenOlderItems prepends events
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    if (loadingOlder) {
      anchor.sawLoadingOlder = true;
    }
    const currentFirstEventId = rawSourceEvents[0]?.eventId ?? null;
    const currentFirstDisplayKey = displayViewItems[0]?.key ?? null;
    const didRevealOrPrepend = (
      currentFirstEventId !== anchor.firstEventId
      || currentFirstDisplayKey !== anchor.firstDisplayKey
      || renderItemLimit > anchor.prevLimit
    );
    if (!didRevealOrPrepend) {
      // Async onLoadOlder() is still pending and tail updates/loading switches occurred:
      // do not wipe scrollAnchorRef.current before older events actually prepend.
      if (loadingOlder) return;
      if (!anchor.sawLoadingOlder && Date.now() - anchor.createdAt < 10_000) return;
      scrollAnchorRef.current = null;
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      scrollAnchorRef.current = null;
      return;
    }
    // Single source of truth for measurable lists (both >24 virtualized and <=24 short lists):
    // use DOM position diff via restoreReaderAnchor() so tail streaming growth below the anchor
    // is never counted and prepend compensation executes at most once.
    if (!autoScrollRef.current && !hasActiveLocateSmooth() && el.clientHeight > 0) {
      const handled = restoreReaderAnchor();
      const domAnchorMoved = (
        readerAnchorCompensatedRef.current
        || Math.abs(el.scrollTop - anchor.scrollTop) > 1
        || isVirtualizedChatRef.current
      );
      readerAnchorCompensatedRef.current = false;
      if (handled && domAnchorMoved) {
        scrollAnchorRef.current = null;
        return;
      }
    }
    readerAnchorCompensatedRef.current = false;
    if (autoScrollRef.current || hasActiveLocateSmooth()) {
      scrollAnchorRef.current = null;
      return;
    }
    if (isTouchOrMomentumActive()) {
      // Do not write scrollTop while active touch/inertia owns the scroller (unmeasured JSDOM fallback).
      return;
    }
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      const targetTop = el.scrollTop + delta;
      markProgrammaticScroll('reader', targetTop);
      el.scrollTop = targetTop;
      if (programmaticReaderTargetRef.current) {
        programmaticReaderTargetRef.current.expectedTop = el.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      lastClientHeightRef.current = el.clientHeight;
      if (!autoScrollRef.current && !hasActiveLocateSmooth()) {
        captureReaderAnchor();
      }
    }
    scrollAnchorRef.current = null;
  }, [events, renderItemLimit, loadingOlder]);

  // Fallback for timestamp-based message additions. The layout effect above handles
  // streaming edits and other view changes that do not advance timestamps.
  useEffect(() => {
    const changed = lastVisibleTs !== prevVisibleTsRef.current;
    prevVisibleTsRef.current = lastVisibleTs;
    if (!changed && !preview) return;
    if (layoutHandledVisibleTsRef.current === lastVisibleTs) return;
    scheduleFollowFrame(() => {
      // Re-check inside the rAF callback so a state flip during the frame
      // window (e.g. a user scroll-up that lands between schedule and fire)
      // is honoured. Preview always follows by design.
      if (preview || canPassiveBottomFollow()) scrollToBottom(false);
    });
  }, [lastVisibleTs, preview, scheduleFollowFrame]);

  const lastScrollActivityRef = useRef(Date.now());
  // (Previously SCROLL_IDLE_RESUME_MS = 60_000 drove a setInterval that
  // unilaterally re-engaged auto-follow + snapped to bottom 60s after the
  // last scroll activity. That interval has been removed because it was
  // exactly the "auto-update fights scroll experience" complaint that
  // motivated this fix. Re-engagement now happens only via explicit user
  // intent: scrolling back near the bottom (`reengageThreshold`), clicking
  // the "↓" button, pressing the End key, switching sessions, or sending a
  // new message.)

  // Scroll auto-trigger for Load Older
  const lastLoadOlderAtRef = useRef(0);
  const LOAD_OLDER_COOLDOWN_MS = 1000;
  const LOAD_OLDER_SCROLL_THRESHOLD = 320;

  // Pause "stick to bottom" follow mode. Shared by handleScroll's distance
  // threshold and the explicit wheel/touch up-gesture handlers below.
  const disengageFollow = () => {
    pendingVisibleScrollToBottomRef.current = false;
    pendingEngageFollowRef.current = false;
    pendingGrowthRepinRef.current = false;
    if (!autoScrollRef.current) return;
    autoScrollRef.current = false;
    newSinceUnfollowRef.current = 0;
    setNewSinceUnfollow(0);
    syncCountedUnreadBaseline();
    setShowScrollBtn(true);
    lastScrollActivityRef.current = Date.now();
    captureReaderAnchor();
  };

  // Explicit message locate (pinned message or last-sent jump) takes scroll
  // ownership before native smooth scrolling begins: invalidate any queued
  // passive bottom-pin frame, pause follow mode so pending/new measurements
  // cannot snap back to the tail after pendingPinnedLocateIdRef clears, and
  // re-anchor around the locate target rather than the pre-jump bottom row.
  const commitExplicitLocateScroll = (root: HTMLElement, target: HTMLElement) => {
    clearActiveLocateSmooth();
    userScrollUpUntilRef.current = 0;
    userPointerOrKeyScrollUntilRef.current = 0;
    pointerScrollActiveRef.current = false;
    invalidateKeyboardTransition();
    pendingVisibleScrollToBottomRef.current = false;
    pendingEngageFollowRef.current = false;
    pendingGrowthRepinRef.current = false;
    if (pendingScrollFrameRef.current !== null) {
      cancelAnimationFrame(pendingScrollFrameRef.current);
      pendingScrollFrameRef.current = null;
    }
    if (autoScrollRef.current) {
      disengageFollow();
    }
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = reducedMotion ? 'auto' : 'smooth';
    const { desiredTop, targetTopInContent } = computeLocateTargetTop(root, target);
    const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
    if (desiredTop < root.scrollTop && maxTop - desiredTop > 1) {
      lastScrollTopRef.current = root.scrollTop;
      lastScrollHeightRef.current = root.scrollHeight;
      lastClientHeightRef.current = root.clientHeight;
    }
    const targetEventId = target.getAttribute('data-event-id')
      ?? target.closest<HTMLElement>('[data-event-id]')?.getAttribute('data-event-id')
      ?? null;
    if (targetEventId) {
      readerAnchorRef.current = { id: targetEventId, contentTop: targetTopInContent };
    }
    const asyncSmoothExpected = behavior === 'smooth'
      && typeof root.scrollTo === 'function'
      && Math.abs(root.scrollTop - desiredTop) > 1;
    if (asyncSmoothExpected) {
      const onScrollEnd = () => {
        finishActiveLocateSmooth(root);
      };
      root.addEventListener('scrollend', onScrollEnd, { once: true });
      const watchdogId = window.setTimeout(() => {
        finishActiveLocateSmooth(root);
      }, 900);
      activeLocateSmoothRef.current = {
        eventId: targetEventId,
        destTop: desiredTop,
        until: Date.now() + 900,
        cleanup: () => {
          root.removeEventListener('scrollend', onScrollEnd);
          window.clearTimeout(watchdogId);
        },
      };
    }
    scrollEventWithinChat(root, target, behavior);
    if (!asyncSmoothExpected) {
      clearActiveLocateSmooth();
      if (!targetEventId) {
        captureReaderAnchor();
      }
    }
  };

  // An explicit upward wheel/touch gesture is unambiguous "stop following"
  // intent. Honour it the instant it happens — BEFORE the next programmatic
  // `scrollToBottom` (streaming, ResizeObserver, the "LAST SENT" pin banner
  // toggling height) can re-pin the view. The distance-threshold path in
  // handleScroll loses this race at certain heights in Safari, where only a
  // large fast swipe escapes; this path makes a gentle scroll-up reliable.
  // These events are never synthesised by scrollToBottom, so they can't
  // false-trigger. Re-engagement stays distance-based (scroll back to bottom).
  const handleUserScrollUpIntent = () => {
    // Record the intent even when follow is already off: while the reader is
    // still dragging/wheeling toward older content, handleScroll must not
    // re-engage follow just because they are (briefly) still within the
    // re-engage band of the bottom - the next stream pin would snap them back.
    invalidateKeyboardTransition();
    userScrollUpUntilRef.current = Date.now() + CHAT_USER_SCROLL_UP_HOLD_MS;
    if (preview || !autoScrollRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.clientHeight < 8) return; // nothing to scroll into
    disengageFollow();
  };
  const handleWheel = (e: WheelEvent) => {
    clearActiveLocateSmooth();
    if (!touchingChatRef.current) {
      touchMomentumActiveRef.current = false;
    }
    if (e.deltaY < 0) {
      handleUserScrollUpIntent();
      const el = scrollRef.current;
      if (el && el.scrollTop <= 16 && !autoScrollRef.current && !isTouchOrMomentumActive()) {
        flushNegativeBiasRef.current?.();
      }
    } else if (e.deltaY > 0) {
      invalidateKeyboardTransition();
      userScrollUpUntilRef.current = 0;
      userPointerOrKeyScrollUntilRef.current = 0;
    }
  };
  const handleTouchStart = (e: TouchEvent) => {
    const doc = scrollRef.current?.ownerDocument;
    clearTouchMomentumTimer();
    touchDidScrollRef.current = false;
    if (e.touches.length > 1 || isMobileNavigationGestureActive(doc)) {
      touchingChatRef.current = true;
      touchNavSuppressedRef.current = true;
      touchStartXRef.current = 0;
      touchAnchorXRef.current = 0;
      touchStartYRef.current = 0;
      touchMinYRef.current = 0;
      touchScrollUpActiveRef.current = false;
      touchGestureClassRef.current = 'none';
      return;
    }
    if (e.touches.length === 1) {
      const x = e.touches[0]?.clientX ?? 0;
      const y = e.touches[0]?.clientY ?? 0;
      touchingChatRef.current = true;
      touchNavSuppressedRef.current = false;
      touchStartXRef.current = x;
      touchAnchorXRef.current = x;
      touchStartYRef.current = y;
      touchMinYRef.current = y;
      touchScrollUpActiveRef.current = false;
      touchGestureClassRef.current = 'none';
    }
  };
  const handleTouchMove = (e: TouchEvent) => {
    const doc = scrollRef.current?.ownerDocument;
    if (e.touches.length > 1 || isMobileNavigationGestureActive(doc)) {
      touchNavSuppressedRef.current = true;
      return;
    }
    if (touchNavSuppressedRef.current) return;
    if (highlightElRef.current || ctxMenu) return;
    const x = e.touches[0]?.clientX ?? 0;
    const y = e.touches[0]?.clientY ?? 0;
    const direction = classifyTouchMoveDirection({
      startX: touchStartXRef.current,
      startY: touchStartYRef.current,
      anchorX: touchAnchorXRef.current,
      minY: touchMinYRef.current,
      currentX: x,
      currentY: y,
      hadScrollUp: touchScrollUpActiveRef.current,
    });
    touchGestureClassRef.current = direction;
    if (direction === 'horizontal') return;
    if (y < touchMinYRef.current) {
      touchMinYRef.current = y;
    }
    if (direction === 'scroll-up') {
      clearActiveLocateSmooth();
      touchDidScrollRef.current = true;
      touchScrollUpActiveRef.current = true;
      handleUserScrollUpIntent();
    } else if (direction === 'scroll-down') {
      clearActiveLocateSmooth();
      touchDidScrollRef.current = true;
      invalidateKeyboardTransition();
      userScrollUpUntilRef.current = 0;
      userPointerOrKeyScrollUntilRef.current = 0;
    }
  };
  const handleTouchEndOrCancel = (e: TouchEvent) => {
    if (e.touches.length === 0) {
      const wasTouching = touchingChatRef.current;
      const hadScrollUp = touchScrollUpActiveRef.current;
      const didScroll = touchDidScrollRef.current;
      touchingChatRef.current = false;
      touchScrollUpActiveRef.current = false;
      touchGestureClassRef.current = 'none';
      touchNavSuppressedRef.current = false;
      touchDidScrollRef.current = false;
      if (!preview && didScroll) {
        touchMomentumActiveRef.current = true;
        armTouchMomentumFallback();
      } else {
        clearTouchMomentumTimer();
        touchMomentumActiveRef.current = false;
      }
      if (
        wasTouching
        && !hadScrollUp
        && !preview
        && autoScrollRef.current
        && !hasActiveUserScrollIntent()
      ) {
        const el = scrollRef.current;
        const maxTop = el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
        if (el && maxTop > 0 && el.scrollTop < maxTop - 1) {
          scrollToBottom(false);
        }
      }
      if (!touchMomentumActiveRef.current && !isVirtualizedChatRef.current && !readerAnchorRef.current && scrollAnchorRef.current && !loadingOlderRef.current) {
        const el = scrollRef.current;
        const anchor = scrollAnchorRef.current;
        const currentFirstEventId = rawSourceEvents[0]?.eventId ?? null;
        const currentFirstDisplayKey = displayViewItems[0]?.key ?? null;
        const didRevealOrPrepend = (
          currentFirstEventId !== anchor.firstEventId
          || currentFirstDisplayKey !== anchor.firstDisplayKey
          || renderItemLimit > anchor.prevLimit
        );
        if (el && didRevealOrPrepend) {
          const delta = el.scrollHeight - anchor.scrollHeight;
          if (delta > 0) {
            const targetTop = el.scrollTop + delta;
            markProgrammaticScroll('reader', targetTop);
            el.scrollTop = targetTop;
            if (programmaticReaderTargetRef.current) {
              programmaticReaderTargetRef.current.expectedTop = el.scrollTop;
            }
            lastScrollTopRef.current = el.scrollTop;
            lastScrollHeightRef.current = el.scrollHeight;
            lastClientHeightRef.current = el.clientHeight;
          }
          scrollAnchorRef.current = null;
        }
      }
    }
  };

  const clearPointerScrollbarIntent = useCallback(() => {
    if (!pointerScrollActiveRef.current) return;
    pointerScrollActiveRef.current = false;
    userPointerOrKeyScrollUntilRef.current = Math.max(
      userPointerOrKeyScrollUntilRef.current,
      Date.now() + CHAT_USER_SCROLL_UP_HOLD_MS,
    );
  }, []);

  useEffect(() => {
    if (preview || typeof window === 'undefined') return undefined;
    window.addEventListener('pointerup', clearPointerScrollbarIntent);
    window.addEventListener('pointercancel', clearPointerScrollbarIntent);
    window.addEventListener('blur', clearPointerScrollbarIntent);
    return () => {
      window.removeEventListener('pointerup', clearPointerScrollbarIntent);
      window.removeEventListener('pointercancel', clearPointerScrollbarIntent);
      window.removeEventListener('blur', clearPointerScrollbarIntent);
      pointerScrollActiveRef.current = false;
    };
  }, [clearPointerScrollbarIntent, preview]);

  const markPointerScrollbarIntent = (e: PointerEvent) => {
    if (preview) return;
    const el = scrollRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const rectScale = getDomRectToLayoutScale(el);
    const onScrollbarTrack = e.clientX >= rect.left + el.clientWidth * rectScale;
    if (shouldIgnorePointerScrollbarIntent({
      pointerType: e.pointerType ?? '',
      isOnScrollbarTrack: onScrollbarTrack,
      isTargetSelf: e.target === el,
    })) {
      return;
    }
    clearActiveLocateSmooth();
    invalidateKeyboardTransition();
    pointerScrollActiveRef.current = true;
    userPointerOrKeyScrollUntilRef.current = Date.now() + CHAT_USER_SCROLL_UP_HOLD_MS;
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el || !visibleRef.current || el.clientHeight <= 0) return;
    if (touchingChatRef.current && !preview && touchGestureClassRef.current !== 'horizontal') {
      touchDidScrollRef.current = true;
      touchMomentumActiveRef.current = true;
    } else if (touchMomentumActiveRef.current && !preview) {
      armTouchMomentumFallback();
    }
    const nowForGuard = Date.now();
    const hasExplicitUserScrollUpEarly = hasActiveUserScrollIntent();
    // Programmatic-scroll guard: swallow exactly one synthetic scroll event
    // when it matches the written target and no explicit user upward intent is active.
    const readerProgrammatic = programmaticReaderTargetRef.current;
    if (readerProgrammatic) {
      if (
        !hasExplicitUserScrollUpEarly
        && !touchScrollUpActiveRef.current
        && nowForGuard < readerProgrammatic.until
        && Math.abs(el.scrollTop - readerProgrammatic.expectedTop) <= 1
      ) {
        programmaticReaderTargetRef.current = null;
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
        lastClientHeightRef.current = el.clientHeight;
        if (!autoScrollRef.current && !hasActiveLocateSmooth()) {
          captureReaderAnchor();
        }
        return;
      }
      programmaticReaderTargetRef.current = null;
    }
    if (shouldSwallowProgrammaticPinScroll({
      ignoreCount: programmaticIgnoreCountRef.current,
      ignoreUntil: programmaticIgnoreUntilRef.current,
      nowMs: nowForGuard,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      expectedTop: programmaticPinExpectedTopRef.current,
      hasExplicitUserScrollUp: hasExplicitUserScrollUpEarly,
      touchScrollUpActive: touchScrollUpActiveRef.current,
      pointerScrollActive: pointerScrollActiveRef.current,
    })) {
      programmaticIgnoreCountRef.current -= 1;
      programmaticPinExpectedTopRef.current = null;
      return;
    }
    programmaticIgnoreCountRef.current = 0;
    programmaticPinExpectedTopRef.current = null;
    const scrollTop = el.scrollTop;
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    const wasAutoFollowing = autoScrollRef.current;
    const hasExplicitUserScrollUp = hasExplicitUserScrollUpEarly;
    const touchBusy = isTouchInteracting();
    // Separate live finger contact from post-touchend inertia so a large native
    // upward scroll with touchstart only (no touchmove) is not masked by the
    // momentum flag that handleScroll itself sets while touching.
    const postTouchMomentumActive = !touchBusy && touchMomentumActiveRef.current;
    const locateSmoothBusy = hasActiveLocateSmooth();
    const distance = scrollHeight - scrollTop - clientHeight;
    if (activeLocateSmoothRef.current) {
      if (Date.now() >= activeLocateSmoothRef.current.until) {
        finishActiveLocateSmooth(el);
        return;
      } else if (hasExplicitUserScrollUp || touchBusy) {
        clearActiveLocateSmooth();
      } else if (Math.abs(scrollTop - activeLocateSmoothRef.current.destTop) <= 2) {
        finishActiveLocateSmooth(el);
        return;
      }
    }
    const { disengageThreshold, reengageThreshold } = computeFollowThresholds(clientHeight, scrollHeight);
    if (wasAutoFollowing) {
      const anchorLocked = hasActiveScrollAnchorLock();
      const awaitingInitialPin = !hasInitialPinCompletedRef.current
        || pendingEngageFollowRef.current
        || pendingScrollFrameRef.current !== null;
      const nowMs = Date.now();
      const inPassiveTransitionWindow = nowMs < viewportTransitionUntilRef.current
        || nowMs < passiveTransitionUntilRef.current;
      const followAction = classifyFollowingScrollEvent({
        scrollTop,
        lastScrollTop: lastScrollTopRef.current,
        scrollHeight,
        lastScrollHeight: lastScrollHeightRef.current,
        clientHeight,
        lastClientHeight: lastClientHeightRef.current,
        disengageThreshold,
        hasExplicitUserScrollUp,
        touchInteracting: touchBusy,
        touchMomentumActive: postTouchMomentumActive,
        touchScrollUpActive: touchScrollUpActiveRef.current,
        touchGestureClass: touchGestureClassRef.current,
        pointerScrollActive: pointerScrollActiveRef.current,
        locateSmoothActive: locateSmoothBusy,
        anchorLocked,
        awaitingInitialPin,
        pendingGrowthRepin: pendingGrowthRepinRef.current,
        inPassiveTransitionWindow,
        preview: Boolean(preview),
      });
      if (followAction === 'disengage') {
        disengageFollow();
        setShowScrollBtn(true);
        lastScrollActivityRef.current = Date.now();
        captureReaderAnchor();
        lastScrollTopRef.current = scrollTop;
        lastScrollHeightRef.current = scrollHeight;
        lastClientHeightRef.current = clientHeight;
        return;
      }
      if (followAction === 'repin-sync' || followAction === 'repin') {
        if (followAction === 'repin-sync' && canPassiveBottomFollow() && !touchMomentumActiveRef.current && !hasActiveLocateSmooth()) {
          pinScrollToBottomNow(el, true);
        }
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
        lastClientHeightRef.current = el.clientHeight;
        setShowScrollBtn(false);
        pendingGrowthRepinRef.current = true;
        scheduleFollowFrame(() => {
          if (!canPassiveBottomFollow() || touchMomentumActiveRef.current || hasActiveLocateSmooth()) {
            pendingGrowthRepinRef.current = false;
            return;
          }
          scrollToBottom(false);
        });
        return;
      }
    }
    const previousDistance = lastScrollHeightRef.current > 0
      ? lastScrollHeightRef.current - lastScrollTopRef.current - clientHeight
      : 0;
    const scrolledDownToBottom = !touchScrollUpActiveRef.current
      && previousDistance > 2
      && distance <= 2
      && scrollTop > lastScrollTopRef.current + 2;
    if (
      !wasAutoFollowing
      && !hasActiveLocateSmooth()
      && distance < reengageThreshold
      && !touchScrollUpActiveRef.current
      && (
        scrolledDownToBottom
        || (
          !hasExplicitUserScrollUp
          && scrollTop >= lastScrollTopRef.current
        )
      )
    ) {
      userScrollUpUntilRef.current = 0;
      userPointerOrKeyScrollUntilRef.current = 0;
      autoScrollRef.current = true;
      newSinceUnfollowRef.current = 0;
      setNewSinceUnfollow(0);
      syncCountedUnreadBaseline();
    }
    setShowScrollBtn(!autoScrollRef.current);
    if (!autoScrollRef.current) {
      lastScrollActivityRef.current = Date.now();
      if (!hasActiveLocateSmooth()) {
        captureReaderAnchor();
      }
    }
    const prevRecordedScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    lastScrollHeightRef.current = scrollHeight;
    lastClientHeightRef.current = clientHeight;
    const effectiveTopDistance = resolveLoadOlderTopDistance(scrollTop, virtualScrollMetricsRef.current?.());
    if (effectiveTopDistance > LOAD_OLDER_SCROLL_THRESHOLD + 80) {
      lastLoadOlderAttemptRef.current = null;
    }
    // Auto-trigger load older smoothly when approaching top (pre-bounce threshold).
    // Gate on logical virtual distance so negative top bias collapsing topSpacer
    // mid-list never triggers premature older-history prepends.
    if (!preview && !autoScrollRef.current && effectiveTopDistance < LOAD_OLDER_SCROLL_THRESHOLD && (hiddenRenderedItemCount > 0 || (onLoadOlder && hasOlderHistory)) && !loadingOlder && !loading) {
      const frontierKey = `${rawSourceEvents[0]?.eventId ?? ''}:${displayViewItems[0]?.key ?? ''}:${hiddenRenderedItemCount > 0 ? 'hidden' : 'remote'}:${effectiveRenderLimit}`;
      const movedUp = scrollTop <= prevRecordedScrollTop;
      const sameFrontier = lastLoadOlderAttemptRef.current?.frontierKey === frontierKey;
      const now = Date.now();
      if (movedUp && !sameFrontier && now - lastLoadOlderAtRef.current >= LOAD_OLDER_COOLDOWN_MS) {
        lastLoadOlderAtRef.current = now;
        lastLoadOlderAttemptRef.current = { frontierKey, at: now };
        if (hiddenRenderedItemCount > 0) {
          revealHiddenOlderItems();
        } else {
          captureHistoryLoadAnchor(el);
          onLoadOlder?.();
        }
      }
    }
  };

  // (Removed: the 60-s idle-resume timer. See the comment near
  // `lastScrollActivityRef` above for rationale.)

  // Keep the active chat pinned to bottom when layout changes reduce available height
  // (for example, when the sub-session bar appears after tab switch).
  // Guard against delayed WebKit scroll events during background/foreground resume
  // and synchronously re-pin a following viewport whose scrollTop stayed stale.
  useEffect(() => {
    if (preview || typeof document === 'undefined' || typeof window === 'undefined') return undefined;
    let sawHidden = document.visibilityState === 'hidden';
    const onVisibilityOrPageShow = (ev?: Event) => {
      if (document.visibilityState === 'hidden') {
        sawHidden = true;
        return;
      }
      if (ev?.type === 'pageshow' && 'persisted' in ev && !(ev as PageTransitionEvent).persisted && !sawHidden) {
        return;
      }
      sawHidden = false;
      if (!visibleRef.current || !autoScrollRef.current) return;
      if (!canPassiveBottomFollow() || touchMomentumActiveRef.current || hasActiveLocateSmooth()) return;
      passiveTransitionUntilRef.current = Date.now() + PASSIVE_FOLLOW_TRANSITION_MS;
      const el = scrollRef.current;
      if (el) {
        if (isFollowingViewportLagging(el.scrollHeight, el.scrollTop, el.clientHeight, 2)) {
          pinScrollToBottomNow(el, true);
        } else {
          // Child VirtualizedViewItems.resume() may have already pinned el.scrollTop
          // in the same visibilitychange dispatch; sync ChatView's tracking refs so
          // a same-frame ArrowUp is compared against the real post-resume position.
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
          lastClientHeightRef.current = el.clientHeight;
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityOrPageShow);
    window.addEventListener('pageshow', onVisibilityOrPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityOrPageShow);
      window.removeEventListener('pageshow', onVisibilityOrPageShow);
    };
  }, [preview]);

  const syncNonVirtualResizeChildrenRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!visible) return undefined;
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;

    let prevClientHeight = el.clientHeight;
    let prevScrollHeight = el.scrollHeight;
    const observedChildren = new Set<Element>();
    const ro = new ResizeObserver((entries) => {
      const nextClientHeight = el.clientHeight;
      const nextScrollHeight = el.scrollHeight;
      const clientChanged = nextClientHeight !== prevClientHeight;
      const nonVirtualChildResized = entries.some((entry) => entry.target !== el);
      const scrollChanged = nonVirtualChildResized && nextScrollHeight !== prevScrollHeight;
      if (!clientChanged && !scrollChanged) return;
      prevClientHeight = nextClientHeight;
      prevScrollHeight = nextScrollHeight;
      if (preview) return;
      const nowMs = Date.now();
      const inViewportTransition = nowMs < viewportTransitionUntilRef.current;
      if (shouldSuppressBannerToggleRepin({
        inViewportTransition,
        sinceBannerToggleMs: nowMs - bannerToggleAtRef.current,
        bannerJustMounted: bannerToggleJustMountedRef.current,
        autoFollowing: autoScrollRef.current,
        hasExplicitUserScrollUp: hasActiveUserScrollIntent(),
        touchInteracting: isTouchInteracting(),
        scrollTop: el.scrollTop,
        lastScrollTop: lastScrollTopRef.current,
      })) return;
      // Re-check follow state INSIDE the rAF: a user scroll-up that disengages
      // during the frame gap must still win, or we'd snap them back against
      // their intent.
      scheduleFollowFrame(() => {
        if (!canPassiveBottomFollow() || !visibleRef.current) return;
        const node = scrollRef.current;
        if (!node) return;
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        if (node.scrollTop < maxTop - 1) {
          pinScrollToBottomNow(node);
        } else {
          syncVirtualScrollPositionRef.current?.();
        }
      });
    });

    const syncObservedChildren = () => {
      if (preview) return;
      const current = new Set<Element>();
      for (const child of Array.from(el.children)) {
        if (child.hasAttribute('data-virtual-spacer') || child.classList.contains('chat-virtual-item')) continue;
        current.add(child);
        if (!observedChildren.has(child)) {
          observedChildren.add(child);
          ro.observe(child);
        }
      }
      for (const prev of observedChildren) {
        if (!current.has(prev)) {
          observedChildren.delete(prev);
          ro.unobserve(prev);
        }
      }
    };
    syncNonVirtualResizeChildrenRef.current = syncObservedChildren;
    ro.observe(el);
    syncObservedChildren();
    return () => {
      syncNonVirtualResizeChildrenRef.current = null;
      observedChildren.clear();
      ro.disconnect();
    };
  }, [preview, scheduleFollowFrame, visible]);

  useEffect(() => {
    syncNonVirtualResizeChildrenRef.current?.();
  }, [displayViewItems.length, loading, preview, visible]);

  // Local DOM growth that no ChatView render owns (a tool card / thinking block
  // expanding, code block or image settling) changes scrollHeight in a commit
  // that never reaches the pin effects above. A MutationObserver callback is a
  // microtask, so it runs right after that commit and BEFORE the next animation
  // frame: pin here (only while follow is engaged) and the viewport is at the
  // bottom in the first frame that can observe the new height. Coalesced by the
  // browser per microtask checkpoint, reads scrollHeight once, no per-frame work.
  const flushPendingMutationAdjustmentRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!visible || preview) return undefined;
    const el = scrollRef.current;
    if (!el || typeof MutationObserver === 'undefined') return undefined;
    let frameId: number | null = null;
    const isSpacerElement = (node: Node | null): boolean =>
      Boolean(node && node.nodeType === 1 && (
        (node as Element).hasAttribute?.('data-virtual-spacer')
        || (node as Element).classList?.contains('chat-virtual-item')
      ));
    const isVirtualSpacerTarget = (node: Node | null): boolean => {
      if (!node) return false;
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
      return Boolean(element?.closest?.('[data-virtual-spacer="true"]'));
    };
    const isSpacerOnlyRecord = (record: MutationRecord): boolean => {
      if (isVirtualSpacerTarget(record.target)) return true;
      if (record.type === 'childList' && (record.addedNodes.length > 0 || record.removedNodes.length > 0)) {
        for (const node of Array.from(record.addedNodes)) {
          if (!isSpacerElement(node)) return false;
        }
        for (const node of Array.from(record.removedNodes)) {
          if (!isSpacerElement(node)) return false;
        }
        return true;
      }
      return false;
    };
    const runAdjustment = () => {
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
      frameId = null;
      flushPendingMutationAdjustmentRef.current = null;
      if (el.clientHeight <= 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      if (loadingOlderRef.current || scrollAnchorRef.current || hasActiveExplicitLocate()) return;
      // A reader's anchor row is re-aligned; only a follower is pinned.
      if (!autoScrollRef.current) { restoreReaderAnchor(); return; }
      if (isTouchInteracting() || hasActiveUserScrollIntent()) return;
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      if (target - el.scrollTop <= 1) return;
      markProgrammaticScroll();
      pendingGrowthRepinRef.current = false;
      el.scrollTop = target;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      lastClientHeightRef.current = el.clientHeight;
    };
    const observer = new MutationObserver((records) => {
      if (el.clientHeight <= 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      if (loadingOlderRef.current || scrollAnchorRef.current) return;
      if (records.every(isSpacerOnlyRecord)) return;
      if (typeof requestAnimationFrame === 'function') {
        if (frameId !== null) return;
        flushPendingMutationAdjustmentRef.current = runAdjustment;
        frameId = requestAnimationFrame(runAdjustment);
      } else {
        runAdjustment();
      }
    });
    observer.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'open', 'hidden', 'aria-expanded'] });
    return () => {
      flushPendingMutationAdjustmentRef.current = null;
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      observer.disconnect();
    };
  }, [preview, visible]);

  // Async media (<img> / <video>) load and error events do not bubble and are
  // invisible to MutationObserver and container ResizeObserver. Listen in capture
  // phase so late image decode preserves bottom follow or reader anchor cleanly.
  useEffect(() => {
    if (!visible || preview) return undefined;
    const el = scrollRef.current;
    if (!el) return undefined;
    const onMediaLayout = (ev: Event) => {
      const target = ev.target as Element | null;
      if (!target || (target.tagName !== 'IMG' && target.tagName !== 'VIDEO')) return;
      if (el.clientHeight <= 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      if (loadingOlderRef.current || scrollAnchorRef.current || hasActiveExplicitLocate()) return;
      if (!autoScrollRef.current) {
        restoreReaderAnchor();
        return;
      }
      if (isTouchInteracting() || hasActiveUserScrollIntent()) return;
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (targetTop - el.scrollTop > 1) {
        pinScrollToBottomNow(el, true);
      }
      scheduleFollowFrame(() => {
        if (!autoScrollRef.current || isTouchInteracting() || hasActiveUserScrollIntent()) return;
        scrollToBottom(false);
      });
    };
    el.addEventListener('load', onMediaLayout, true);
    el.addEventListener('error', onMediaLayout, true);
    return () => {
      el.removeEventListener('load', onMediaLayout, true);
      el.removeEventListener('error', onMediaLayout, true);
    };
  }, [preview, scheduleFollowFrame, visible]);

  // Hold the bottom through the post-mount layout settle.
  //
  // The ResizeObserver above only reacts to `clientHeight`, so anything that
  // changes CONTENT height after the initial pin is invisible to it — and the
  // blocks that mount ABOVE every message are the worst case, because growth
  // above the viewport with `scrollTop` frozen slides the whole log down and the
  // user ends up looking at older content: the reported "refresh 后上弹".
  // Culprits that need no images at all: the "Load older" row appearing when
  // `hasOlderHistory` flips after the first history response, the
  // `.chat-load-older-status` row, `AgentTodoList` (first child of the scroller),
  // and the tool-chooser banner gated on an async `usePref` fetch. None of them
  // change `renderedRevision`, so the content-update layout effect never re-pins
  // either, and `overflow-anchor: none` means the engine will not help.
  //
  // So for a bounded window after mount/session-change, re-assert the bottom
  // whenever total height changes. Deliberately narrow: it only acts while follow
  // is still engaged (a gentle scroll-up disengages it and this goes inert
  // immediately — the exact complaint behind the earlier Safari jitter fixes), it
  // never engages follow itself, it stays out of the way of the load-older anchor,
  // and it only fires on an actual height change so a quiet mount costs nothing.
  const isVirtualized = !preview && displayViewItems.length > 24;
  const hasInitialVisibleContent = lastVisibleTs > 0;
  useEffect(() => {
    if (!visible) return undefined;
    const el = scrollRef.current;
    if (!el) return;
    // Virtualized mode (!preview && >24 items) observes every rendered row via
    // ResizeObserver plus container/non-virtual child ResizeObserver, MutationObserver,
    // and capture media load/error — so once steady, the settle timer can stop early.
    // Short lists (<=24), preview mode (observers disabled), and environments lacking
    // ResizeObserver/MutationObserver retain the full bounded CHAT_MOUNT_SETTLE_MS window.
    const hasReliableContentObservers = (
      isVirtualized
      && typeof ResizeObserver !== 'undefined'
      && typeof MutationObserver !== 'undefined'
    );
    let lastScrollHeight = el.scrollHeight;
    let lastClientHeight = el.clientHeight;
    let seenRenderedRevision = latestRenderedRevisionRef.current;
    let steadyTicks = 0;
    const maxSteadyTicks = 6;
    const deadline = Date.now() + CHAT_MOUNT_SETTLE_MS;
    const timer = setInterval(() => {
      if (Date.now() > deadline) { clearInterval(timer); return; }
      if (el.clientHeight <= 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      const following = preview || autoScrollRef.current;
      if (!following) { clearInterval(timer); return; }
      if (!preview && (isTouchInteracting() || hasActiveUserScrollIntent())) return;
      if (loadingOlderRef.current || scrollAnchorRef.current || hasActiveExplicitLocate()) return;
      const nextScrollHeight = el.scrollHeight;
      const nextClientHeight = el.clientHeight;
      if (latestRenderedRevisionRef.current !== seenRenderedRevision) {
        seenRenderedRevision = latestRenderedRevisionRef.current;
        lastScrollHeight = nextScrollHeight;
        lastClientHeight = nextClientHeight;
        steadyTicks = 0;
        return;
      }
      const maxTop = Math.max(0, nextScrollHeight - nextClientHeight);
      const distance = maxTop - el.scrollTop;
      const layoutChanged = nextScrollHeight !== lastScrollHeight || nextClientHeight !== lastClientHeight;
      lastScrollHeight = nextScrollHeight;
      lastClientHeight = nextClientHeight;
      if (!layoutChanged && distance <= 1) {
        if (hasReliableContentObservers) {
          steadyTicks += 1;
          if (steadyTicks >= maxSteadyTicks) {
            clearInterval(timer);
          }
        }
        return;
      }
      steadyTicks = 0;
      scrollToBottom(false);
    }, CHAT_MOUNT_SETTLE_TICK_MS);
    return () => clearInterval(timer);
  }, [scrollScopeKey, preview, visible, hasInitialVisibleContent, isVirtualized]);

  // Touch gesture mode is based on pointer coarseness only. Narrow desktop
  // windows still need native selection and the Copy/Quote popup.
  const isTouchDevice = useTouchChatGestures();
  const renderMenuIcon = (kind: 'copy' | 'copied' | 'speak' | 'stop' | 'quote' | 'quoteAll' | 'pin' | 'unpin' | 'delete') => {
    const props = {
      class: 'chat-sel-btn-icon',
      viewBox: '0 0 24 24',
      width: '13',
      height: '13',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.9',
      'stroke-linecap': 'round' as const,
      'stroke-linejoin': 'round' as const,
      'aria-hidden': 'true' as const,
    };
    switch (kind) {
      case 'copied':
        return <CopiedIcon class="chat-sel-btn-icon" />;
      case 'copy':
        return <CopyIcon class="chat-sel-btn-icon" />;
      case 'speak':
        return <svg {...props}><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /></svg>;
      case 'stop':
        return <svg {...props}><rect x="6" y="6" width="12" height="12" rx="2" /></svg>;
      case 'quote':
        return <QuoteIcon class="chat-sel-btn-icon" />;
      case 'quoteAll':
        return <svg {...props}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
      case 'pin':
        return <svg {...props}><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>;
      case 'unpin':
        return <svg {...props}><line x1="2" y1="2" x2="22" y2="22" /><path d="M12 17v5" /><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h11" /><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" /></svg>;
      case 'delete':
        return <svg {...props}><polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6" /><path d="M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /></svg>;
    }
  };
  const getActionMenuContainerRect = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return null;
    const mainEl = container.closest('.chat-main') as HTMLElement | null;
    return (mainEl ?? container).getBoundingClientRect();
  }, []);

  useLayoutEffect(() => {
    if (!selMenu || !selMenuRef.current) return;
    const containerRect = getActionMenuContainerRect();
    if (!containerRect) return;
    const menuRect = selMenuRef.current.getBoundingClientRect();
    const next = positionChatActionMenu(
      selMenu.anchorClientX,
      selMenu.anchorClientY,
      containerRect,
      { width: menuRect.width, height: menuRect.height },
    );
    if (Math.abs(selMenu.x - next.x) < 0.5 && Math.abs(selMenu.y - next.y) < 0.5) return;
    setSelMenu({ ...selMenu, ...next });
  }, [getActionMenuContainerRect, selMenu]);

  useLayoutEffect(() => {
    if (!ctxMenu || !ctxMenuRef.current) return;
    const containerRect = getActionMenuContainerRect();
    if (!containerRect) return;
    const menuRect = ctxMenuRef.current.getBoundingClientRect();
    const next = positionChatActionMenu(
      ctxMenu.anchorClientX,
      ctxMenu.anchorClientY,
      containerRect,
      { width: menuRect.width, height: menuRect.height },
    );
    if (Math.abs(ctxMenu.x - next.x) < 0.5 && Math.abs(ctxMenu.y - next.y) < 0.5) return;
    setCtxMenu({ ...ctxMenu, ...next });
  }, [ctxMenu, getActionMenuContainerRect]);

  // Desktop: show selection popup menu when text is selected within the chat view
  useEffect(() => {
    if (isTouchDevice) return; // mobile uses long-press instead
    let lastSelectionSignature = '';
    const onSelChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        lastSelectionSignature = '';
        setSelMenu(null);
        return;
      }
      const signature = selectionSignature(sel);
      if (signature && signature === lastSelectionSignature) return;
      const range = sel.getRangeAt(0);
      const container = scrollRef.current;
      if (!container || !container.contains(range.commonAncestorContainer)) {
        lastSelectionSignature = '';
        setSelMenu(null);
        return;
      }
      lastSelectionSignature = signature;
      // Use our DOM-walker rather than `sel.toString()` so that the captured
      // text preserves paragraph/list/code-block boundaries. Browsers disagree
      // on what `Selection.toString()` does at block boundaries (Safari often
      // flattens), which is the bug that was dropping newlines from copied
      // multi-paragraph assistant messages.
      const text = selectionToPlainText(sel);
      if (!text) { setSelMenu(null); return; }
      const selRect = typeof range.getBoundingClientRect === 'function'
        ? range.getBoundingClientRect()
        : null;
      const mainEl = container.closest('.chat-main') as HTMLElement | null;
      const mainRect = (mainEl ?? container).getBoundingClientRect();
      const anchorClientX = selRect && selRect.width > 0
        ? selRect.left + selRect.width / 2
        : mainRect.left + mainRect.width / 2;
      const anchorClientY = selRect && selRect.height > 0
        ? selRect.top
        : mainRect.top + 12;
      const position = positionChatActionMenu(anchorClientX, anchorClientY, mainRect);
      setSelMenu({
        ...position,
        anchorClientX,
        anchorClientY,
        text,
      });
      setCopied(false);
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, [isTouchDevice]);

  useEffect(() => {
    const container = scrollRef.current;
    if (preview || !container) return;
    const doc = container.ownerDocument;
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !event.clipboardData) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      const selection = doc.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return;
      const range = selection.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      if (!container.contains(ancestor)) return;
      const ancestorEl = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor as Element : ancestor.parentElement;
      if (ancestorEl?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      const text = selectionToPlainText(selection);
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    };
    // Native Copy may target the focused element (including the page body)
    // while the range is in the chat, so scope it by the selection itself.
    doc.addEventListener('copy', onCopy);
    return () => doc.removeEventListener('copy', onCopy);
  }, [preview]);

  // Show custom context menu (Copy/Quote) at given position for given target element.
  const openCtxMenu = useCallback((target: HTMLElement, clientX: number, clientY: number): boolean => {
    if (highlightElRef.current) highlightElRef.current.classList.remove('chat-highlight');
    target.classList.add('chat-highlight');
    highlightElRef.current = target;
    setHighlightEl(target);
    const text = extractChatEventText(target);
    if (!text) return false;
    const mainRect = getActionMenuContainerRect();
    if (!mainRect) return false;
    const position = positionChatActionMenu(clientX, clientY, mainRect);
    menuOpenedAtRef.current = Date.now();
    // Resolve the message this menu was opened on so we can offer "Delete message".
    // The id lives on the `.chat-event` wrapper (user msgs) or a descendant (assistant block).
    const eventId = target.getAttribute('data-event-id')
      ?? target.querySelector('[data-event-id]')?.getAttribute('data-event-id')
      ?? undefined;
    setCtxMenu({
      ...position,
      anchorClientX: clientX,
      anchorClientY: clientY,
      text,
      eventId,
    });
    return true;
  }, [getActionMenuContainerRect]);

  // Desktop: right-click → contextmenu event → custom menu
  const handleContextMenu = useCallback((e: Event) => {
    if (preview) return;
    const rawTarget = e.target as HTMLElement | null;
    if (rawTarget?.closest?.('.ask-question-timeline-card-interactive, input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return;
    }
    e.preventDefault();
    const target = rawTarget?.closest?.('.chat-event') as HTMLElement | null;
    if (!target) return;
    const me = e as MouseEvent;
    openCtxMenu(target, me.clientX ?? 0, me.clientY ?? 0);
  }, [preview, openCtxMenu]);

  // Mobile: touch timer long-press → custom menu.
  // Native contextmenu doesn't fire on iOS when user-select:none + touch-callout:none are set.
  //
  // Double-tap on a `.chat-assistant` / `.chat-user` bubble opens the
  // ZoomedTextDialog so the user can re-enable native selection and copy a
  // specific portion. We detect the second tap on the synthetic `click`
  // event rather than `touchend` because:
  //   * iOS Safari reliably fires `click` on a short tap (viewport
  //     `user-scalable=no` removes the 300 ms double-tap probe delay);
  //   * if long-press fires, the one-shot `cancelEvent` on touchend
  //     `preventDefault`s, which suppresses the synthetic click;
  //   * pairing by `data-event-id` (a string) survives Preact re-renders
  //     of streaming assistant blocks — a DOM-ref `===` check would lose
  //     the pairing whenever the merged bubble grew between taps.
  useEffect(() => {
    if (!isTouchDevice || preview) return;
    const container = scrollRef.current;
    if (!container) return;
    const doc = container.ownerDocument;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let startX = 0, startY = 0;
    let startTarget: HTMLElement | null = null;
    let activeTouchId: number | null = null;
    let lastTapEventId = '';
    let lastTapTs = 0;

    const clearEndedTouches = (e?: TouchEvent) => {
      if (e?.changedTouches) {
        for (let i = 0; i < e.changedTouches.length; i++) {
          clearTouchHapticTriggered(doc, e.changedTouches[i]?.identifier);
        }
      }
      if (!e || e.touches.length === 0) {
        clearTouchHapticTriggered(doc, activeTouchId);
        activeTouchId = null;
      }
    };

    // Telegram pattern: eat the touchend + subsequent click after menu opens
    const cancelEvent = (e: Event) => {
      clearEndedTouches(e as TouchEvent);
      resetAllTouchState();
      e.preventDefault();
      e.stopPropagation();
    };

    const clearPendingLongPress = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const dismissTouchHighlightAndMenu = () => {
      if (highlightElRef.current) {
        highlightElRef.current.classList.remove('chat-highlight');
        highlightElRef.current = null;
      }
      container.querySelectorAll('.chat-highlight').forEach((el) => el.classList.remove('chat-highlight'));
      setHighlightEl(null);
      setCtxMenu(null);
    };

    const onNavGestureActive = (e: Event) => {
      const active = Boolean((e as CustomEvent<{ active?: boolean }>).detail?.active);
      if (!active) return;
      clearPendingLongPress();
      container.removeEventListener('touchend', cancelEvent, { capture: true } as EventListenerOptions);
      lastTapEventId = '';
      lastTapTs = 0;
      dismissTouchHighlightAndMenu();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1 || isMobileNavigationGestureActive(doc)) {
        // multi-touch or active mobile nav gesture → cancel any in-flight tap/long-press tracking
        clearPendingLongPress();
        return;
      }
      const t = e.touches[0];
      const touchId = t?.identifier ?? null;
      activeTouchId = touchId;
      clearTouchHapticTriggered(doc, touchId);
      startX = t.clientX; startY = t.clientY;
      startTarget = e.target as HTMLElement;
      clearPendingLongPress();
      if (startTarget?.closest?.('.ask-question-timeline-card-interactive')) return;
      timer = setTimeout(() => {
        timer = null;
        if (isMobileNavigationGestureActive(doc)) return;
        if (startTarget?.closest?.('.ask-question-timeline-card-interactive')) return;
        const chatEvent = startTarget?.closest?.('.chat-event') as HTMLElement | null;
        if (!chatEvent) return;
        if (!openCtxMenu(chatEvent, startX, startY)) return;
        markTouchHapticTriggered(doc, touchId);
        triggerHaptic('medium', 20);
        // One-shot: eat the touchend that follows to prevent synthetic click from closing menu
        container.addEventListener('touchend', cancelEvent, { once: true, capture: true });
      }, LONG_PRESS_MS);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (isMobileNavigationGestureActive(doc)) {
        clearPendingLongPress();
        return;
      }
      if (!timer) return;
      const t = e.touches[0];
      if (Math.abs(t.clientX - startX) > TAP_MOVE_TOLERANCE_PX || Math.abs(t.clientY - startY) > TAP_MOVE_TOLERANCE_PX) {
        clearPendingLongPress();
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      // Long-press fired or finger moved? clear timer; double-tap pairing
      // is handled in onClick (which won't fire if cancelEvent ran).
      clearPendingLongPress();
      clearEndedTouches(e);
    };

    const onClick = (e: MouseEvent) => {
      if (isMobileNavigationGestureActive(doc) || wasMobileNavigationGestureRecentlyActive(doc)) {
        lastTapEventId = ''; lastTapTs = 0;
        return;
      }
      const target = e.target as HTMLElement | null;
      const bubble = target?.closest?.('.chat-assistant, .chat-user') as HTMLElement | null;
      if (!bubble) {
        lastTapEventId = ''; lastTapTs = 0;
        return;
      }
      // Fall back to a positional fingerprint when data-event-id is absent
      // (defensive — both bubble flavours now carry it, but a stale build
      // or an unwired sub-component shouldn't break the zoom path).
      const id = bubble.dataset.eventId || `pos:${Math.round(bubble.getBoundingClientRect().top)}`;
      const now = Date.now();
      if (lastTapEventId === id && now - lastTapTs < DOUBLE_TAP_THRESHOLD_MS) {
        const text = extractChatEventText(bubble);
        if (text) setZoomText(text);
        lastTapEventId = ''; lastTapTs = 0;
      } else {
        lastTapEventId = id; lastTapTs = now;
      }
    };

    doc.addEventListener(MOBILE_NAV_GESTURE_ACTIVE_EVENT, onNavGestureActive);
    container.addEventListener('touchstart', onTouchStart, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: true });
    container.addEventListener('touchend', onTouchEnd, { passive: true });
    container.addEventListener('touchcancel', onTouchEnd, { passive: true });
    container.addEventListener('click', onClick);
    return () => {
      clearPendingLongPress();
      clearEndedTouches();
      doc.removeEventListener(MOBILE_NAV_GESTURE_ACTIVE_EVENT, onNavGestureActive);
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('touchcancel', onTouchEnd);
      container.removeEventListener('click', onClick);
      container.removeEventListener('touchend', cancelEvent, { capture: true } as EventListenerOptions);
    };
  }, [isTouchDevice, preview, openCtxMenu]);

  const hasRightPanel = showAgentsPane || (canShowFilePanel && showFilePanel);
  // Per-machine chat-window font preference (family + size). Stored in
  // localStorage under `imcodes_fontPrefs:chat`; not synced across devices,
  // because each machine's display, OS font availability, and viewing
  // distance differ. Surfaced via the title-bar dropdown on every platform
  // — phones included — so users can pick the font that reads best for them.
  const [iosMacTextScale, setIosMacTextScale] = useState(() => shouldUseIosMacTextScale());
  useEffect(() => {
    const sync = () => setIosMacTextScale(shouldUseIosMacTextScale());
    sync();
    return subscribeDeviceLayoutChange(sync, { includeResize: false });
  }, []);
  const effectiveDefaultChatFont = useMemo(
    () => (iosMacTextScale ? { ...DEFAULT_CHAT_FONT, size: 16 } : DEFAULT_CHAT_FONT),
    [iosMacTextScale],
  );
  const [chatFontPrefs, setChatFontPrefs] = useFontPrefs('chat', effectiveDefaultChatFont);
  const { resolved: resolvedTheme, setMode: setThemeMode } = useAppTheme();
  const scaledChatFontSize = scaledCssFontPx(chatFontPrefs.size);
  const chatFontStyle = !preview
    ? ({
        fontSize: scaledChatFontSize,
        fontFamily: chatFontPrefs.family,
        [CHAT_FONT_SIZE_VAR]: scaledChatFontSize,
        [CHAT_FONT_FAMILY_VAR]: chatFontPrefs.family,
      } as h.JSX.CSSProperties)
    : undefined;
  const historySteps = useMemo(() => {
    if (!historyStatus || historyStatus.phase === 'idle') return [];
    const order: TimelineHistoryStepKey[] = ['cache', 'textTail', 'daemon', 'http', 'older'];
    return order
      // `counts` is optional on the wire: a status built by an older caller (or
      // restored from a previous shape) has no such field, and indexing it
      // unguarded crashes the whole chat view rather than losing one number.
      .map((key) => ({ key, state: historyStatus.steps[key], count: historyStatus.counts?.[key] }))
      .filter((step) => step.state !== 'skipped')
      .map((step) => ({
        ...step,
        label: step.key === 'cache'
          ? t('session.history_step_cache')
          : step.key === 'textTail'
            ? t('session.history_step_text_tail')
            : step.key === 'daemon'
              ? t('session.history_step_daemon')
              : step.key === 'http'
                ? t('session.history_step_http')
                : t('session.history_step_older'),
      }));
  }, [historyStatus, t]);
  // `empty` is terminal like `done` — a cold local cache is not still working.
  const showHistoryProgress = !preview && historySteps.some((step) => step.state === 'pending' || step.state === 'running');
  const showRefreshOverlay = !preview && (showHistoryProgress || refreshing);
  // Delete = hide at once (optimistic), then ask the daemon. Every stored event of the
  // rendered block is named (assistant text segments merge into one bubble), and the
  // outcome is never silent: an error/timeout restores the message and shows why.
  const deleteMessage = (eventId: string, pin: MessagePin | undefined): void => {
    if (!ws || !sessionId) return;
    const targets = resolveTimelineDeleteTargets(viewItems, eventsProp, eventId);
    setLocallyDeletedIds((prev) => new Set([...prev, ...targets.eventIds]));
    requestTimelineMessageDelete(ws, sessionId, targets).then(
      () => {
        // A pinned message that is deleted for everyone must not linger as a ghost pin.
        if (pin) void messagePins.unpinMessage(pin);
      },
      (err: unknown) => {
        console.warn('delete timeline message failed', err);
        setLocallyDeletedIds((prev) => {
          const next = new Set(prev);
          for (const id of targets.eventIds) next.delete(id);
          return next;
        });
        setDeleteErrorKey(timelineDeleteErrorKey(err instanceof TimelineDeleteError ? err.code : TIMELINE_DELETE_ERROR_CODES.FAILED));
      },
    );
  };
  const contextMenuEvent = ctxMenu?.eventId
    ? events.find((event) => event.eventId === ctxMenu.eventId)
    : undefined;
  const contextMenuPinEvent: (TimelineEvent & { type: MessagePinEventType }) | undefined = contextMenuEvent
    && isMessagePinEventType(contextMenuEvent.type)
    ? contextMenuEvent as TimelineEvent & { type: MessagePinEventType }
    : undefined;
  const contextMenuPin = contextMenuPinEvent
    ? messagePins.pins.find((pin) => pin.sessionName === sessionId && pin.eventId === contextMenuPinEvent.eventId)
    : undefined;
  const contextMenuPinText = contextMenuPinEvent
    ? (messagePinSourceText(contextMenuPinEvent, viewItems) ?? '')
    : '';
  const quickCollabHostContext = useMemo(() => ({
    serverId,
    sessionName: sessionId ?? undefined,
    externalRelayOrigin: resolvedExternalRelayOrigin,
    onOpenManager: onOpenQuickCollabManager,
  }), [onOpenQuickCollabManager, resolvedExternalRelayOrigin, serverId, sessionId]);
  return (
    <ChatVisibilityContext.Provider value={visible}>
    <ChatQuickCollabHostContext.Provider value={quickCollabHostContext}>
    <div class={`chat-view-wrap${hasRightPanel ? ' chat-split' : ''}`}>
      {(canShowAgentsControl || onForceSync || canShowFilePanel || (!preview && !readOnlyFiles && Boolean(sessionId))) && (
        <div ref={chatTopActionsRef} class="chat-top-actions">
          {!preview && !readOnlyFiles && sessionId && (
            <LiveChatVoiceTrigger
              sessionId={sessionId}
              sessionLabel={sessions?.find((s) => s.name === sessionId)?.label || sessionId}
              serverId={serverId}
              externalRelayOrigin={resolvedExternalRelayOrigin}
              connected={Boolean(ws?.connected)}
              readOnly={readOnlyFiles}
            />
          )}
          {onForceSync && (
            <button
              class={`chat-panel-toggle chat-sync-btn${refreshing ? ' spinning' : ''}`}
              onClick={handleForceSync}
              disabled={syncDisabled}
              title={t('chat.sync_history')}
              aria-label={t('chat.sync_history')}
            >
              ↻
            </button>
          )}
          {canShowAgentsControl && (
            <button
              type="button"
              class={`chat-panel-toggle chat-sdk-agents-toggle${(desiredAgentsOpen || showAgentsPane) ? ' active' : ''}`}
              onClick={toggleAgentsPanel}
              title={t('chat.sdk_agents_toggle')}
              aria-label={t('chat.sdk_agents_toggle_aria', { count: sdkAgentsStatus.runningCount })}
              aria-expanded={showAgentsPane}
            >
              <SdkAgentsGlyph />
              {/* Always show the count badge — including 0 — so the toggle reads
                  as a status indicator (its green `.active` frame already shows
                  open/closed). The 0 state is muted so it doesn't imply running. */}
              <span
                class={`chat-sdk-agents-badge${sdkAgentsStatus.runningCount === 0 ? ' chat-sdk-agents-badge-zero' : ''}`}
                aria-label={t('chat.sdk_agents_badge_aria', { count: sdkAgentsStatus.runningCount })}
              >
                {sdkAgentsStatus.runningCount}
              </span>
            </button>
          )}
          {canShowFilePanel && (
            <button
              class={`chat-panel-toggle${showFilePanel ? ' active' : ''}`}
              onClick={toggleFilePanel}
              title={showFilePanel ? t('chat.hide_file_panel') : t('chat.show_file_panel')}
            >
              ⊞
            </button>
          )}
        </div>
      )}
      <div class="chat-main">
        {!preview && (
          <div
            ref={chatTitlebarRef}
            class="chat-titlebar"
            style={{
              display: 'flex',
              alignItems: 'center',
              // Left-align the font dropdown so it doesn't collide with the
              // absolutely-positioned `chat-panel-toggle` (⊞) at top:6/right:8.
              // The two controls now sit at opposite ends and never overlap.
              justifyContent: 'flex-start',
              minHeight: 30,
              flexShrink: 0,
              borderBottom: '1px solid var(--light-border, rgba(51,65,85,0.5))',
              background: 'var(--light-bg-subtle, rgba(15,23,42,0.35))',
            }}
          >
            <FontPrefsDropdown
              prefs={chatFontPrefs}
              onChange={setChatFontPrefs}
              variant="compact"
            />
            <button
              type="button"
              class="chat-theme-toggle-btn"
              data-testid="chat-theme-toggle-btn"
              title={resolvedTheme === RESOLVED_APP_THEME.LIGHT ? t('chat.theme_switch_to_dark') : t('chat.theme_switch_to_light')}
              aria-label={resolvedTheme === RESOLVED_APP_THEME.LIGHT ? t('chat.theme_switch_to_dark') : t('chat.theme_switch_to_light')}
              aria-pressed={resolvedTheme === RESOLVED_APP_THEME.DARK}
              onClick={() => setThemeMode(
                resolvedTheme === RESOLVED_APP_THEME.LIGHT ? APP_THEME_MODE.DARK : APP_THEME_MODE.LIGHT,
              )}
            >
              {resolvedTheme === RESOLVED_APP_THEME.LIGHT ? (
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2" />
                  <path d="M12 20v2" />
                  <path d="m4.93 4.93 1.41 1.41" />
                  <path d="m17.66 17.66 1.41 1.41" />
                  <path d="M2 12h2" />
                  <path d="M20 12h2" />
                  <path d="m6.34 17.66-1.41 1.41" />
                  <path d="m19.07 4.93-1.41 1.41" />
                </svg>
              )}
            </button>
            {!nonDeveloperMode && (
              <SessionRepoBranchSummary
                sessionId={sessionId}
                projectDir={workdir}
                serverId={serverId}
                onOpenRepo={onViewRepo}
                className="session-repo-branch-summary-chat-titlebar"
              />
            )}
            {pinsEnabled && sessionId && (
              <MessagePinsBar
                pins={messagePins.pins}
                currentSessionName={sessionId}
                loading={messagePins.loading}
                mutating={messagePins.mutating}
                error={messagePins.error}
                locateError={pinnedLocateError}
                expanded={headerPopover === 'pins'}
                onExpandedChange={(next) => setHeaderPopover(next ? 'pins' : (prev) => (prev === 'pins' ? null : prev))}
                onLocate={(pin) => { void locatePinnedMessage(pin); }}
                onQuote={onQuote}
                previewMode={messagePinPreviewMode}
                onPreviewModeChange={handleMessagePinPreviewModeChange}
                renderPreview={renderPinnedMessagePreview}
                resolvePinText={resolvePinnedMessageText}
                onUnpin={(pin) => { void messagePins.unpinMessage(pin); }}
                onDismissError={() => {
                  messagePins.clearError();
                  setPinnedLocateError(false);
                }}
              />
            )}
            {deliverablesEnabled && sessionId && (
              <DeliverablesBar
                expanded={headerPopover === 'deliverables'}
                onExpandedChange={(next) => setHeaderPopover(next ? 'deliverables' : (prev) => (prev === 'deliverables' ? null : prev))}
                items={deliverables.items}
                total={deliverables.total}
                page={deliverables.page}
                totalPages={deliverables.totalPages}
                counts={deliverables.counts}
                scope={deliverables.scope}
                category={deliverables.category}
                pinnedOnly={deliverables.pinnedOnly}
                query={deliverables.query}
                loading={deliverables.loading}
                mutating={deliverables.mutating}
                error={deliverables.error}
                actionNotice={deliverableActionNotice?.message ?? null}
                currentServerId={serverId}
                currentProjectDir={workdir ?? null}
                currentSessionName={sessionId}
                servers={deliverableServers}
                focusDeliverableId={focusDeliverableId}
                onClearFocus={() => setFocusDeliverableId(null)}
                onScopeChange={deliverables.setScope}
                onCategoryChange={deliverables.setCategory}
                onPinnedOnlyChange={deliverables.setPinnedOnly}
                onQueryChange={deliverables.setQuery}
                onPageChange={deliverables.setPage}
                onOpenItem={handleOpenDeliverableItem}
                onJumpToSource={handleJumpToDeliverableSource}
                onQuote={!preview ? onQuote : undefined}
                onUpdate={deliverables.update}
                onTogglePin={(rec) => deliverables.togglePin(rec)}
                onDelete={deliverables.remove}
                onRefresh={() => { void deliverables.refresh(); }}
                onDismissError={deliverables.clearError}
                onDismissNotice={() => setDeliverableActionNotice(null)}
              />
            )}
            {!nonDeveloperMode && sessionId && (
              <button
                type="button"
                class="chat-session-usage-btn"
                title={t('sessionUsage.open')}
                aria-label={t('sessionUsage.open')}
                onClick={() => setSessionUsageOpen(true)}
              >
                📊
              </button>
            )}
            {sessionId && !preview && ttsSupported && (
              <div ref={ttsControlRef} class="chat-tts-control-wrap">
                <div class="chat-tts-control-group" data-testid="chat-tts-control-group">
                  <button
                    type="button"
                    class={`chat-tts-autoread-btn${ttsAutoRead ? ' is-active' : ''}${ttsAutoRead && ttsState.status === 'speaking' ? ' is-speaking' : ''}`}
                    title={ttsAutoRead ? t('chat.tts_autoread_off') : t('chat.tts_autoread_on')}
                    aria-label={ttsAutoRead ? t('chat.tts_autoread_off') : t('chat.tts_autoread_on')}
                    aria-pressed={ttsAutoRead}
                    onClick={() => {
                      const next = !ttsAutoRead;
                      setTtsAutoReadEnabled(next);
                      setTtsAutoRead(next);
                      if (!next) {
                        void stopSpeaking();
                      }
                    }}
                  >
                    {ttsAutoRead ? (
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                        <line x1="22" y1="9" x2="16" y2="15" />
                        <line x1="16" y1="9" x2="22" y2="15" />
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    class={`chat-tts-settings-btn${ttsSettingsOpen ? ' is-open' : ''}`}
                    data-testid="chat-tts-settings-btn"
                    title={t('chat.tts_settings')}
                    aria-label={t('chat.tts_settings')}
                    aria-expanded={ttsSettingsOpen}
                    aria-haspopup="dialog"
                    onClick={() => setTtsSettingsOpen((prev) => !prev)}
                  >
                    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                  </button>
                </div>
                {ttsSettingsOpen && (
                  <TtsQuickSettingsPopover
                    anchorRef={ttsControlRef}
                    locale={locale}
                    onClose={handleCloseTtsSettings}
                  />
                )}
              </div>
            )}
          </div>
        )}
        {deliverablesEnabled && deliverableActionNotice && (
          <div
            class={`deliverables-chat-toast${deliverableActionNotice.tone === 'error' ? ' is-error' : ''}`}
            data-testid="deliverables-chat-toast"
            role={deliverableActionNotice.tone === 'error' ? 'alert' : 'status'}
          >
            <span>{deliverableActionNotice.message}</span>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={() => setDeliverableActionNotice(null)}
            >
              ✕
            </button>
          </div>
        )}
        {!!sessionId && !hideTaskPairPanel && (
          <TaskPairStatusPanelHost
            visible={visible}
            events={historySignals.taskPairEvents}
            sessions={sessions}
            serverId={serverId}
            scopeSessionId={scopeTaskPairs ? sessionId : undefined}
            collapsedVisitKey={taskPairPanelVisitKey}
            mobileAnchorRef={chatTitlebarRef}
            canCloseTasks={canManageFileShares}
            sessionName={sessionId}
            pendingCollapseOverlay={pendingCollapseOverlay}
            onPendingCollapseConsumed={onPendingCollapseConsumed}
          />
        )}
        {showRefreshOverlay && (
          <div
            class={`chat-history-overlay${showHistoryProgress ? ' has-steps' : ''}`}
            aria-label={t('chat.refreshing_history', 'Updating history')}
            title={t('chat.refreshing_history', 'Updating history')}
          >
            <span class="chat-refreshing-spinner" aria-hidden="true" />
            {showHistoryProgress && (
              <>
                <span class="chat-history-overlay-label">{t('session.history_loading_label')}</span>
                <span class="chat-history-overlay-steps">
                  {historySteps.map((step) => (
                    <span
                      key={step.key}
                      class={`chat-history-step ${step.state}`}
                      title={step.state === 'empty' ? t('session.history_step_empty_hint') : undefined}
                    >
                      <span class="chat-history-step-icon" aria-hidden="true">
                        {step.state === 'done' ? '✓' : step.state === 'empty' ? '∅' : step.state === 'running' ? '…' : '○'}
                      </span>
                      {step.label}
                      {step.count !== undefined && (
                        <span class="chat-history-step-count">{step.count}</span>
                      )}
                    </span>
                  ))}
                </span>
              </>
            )}
          </div>
        )}
        {!preview && pinnedAboveViewport && lastSentUserMessage && (
          <div
            class={`chat-pinned-last-sent${pinnedExpanded ? ' chat-pinned-expanded' : ''}`}
            role="button"
            tabIndex={0}
            aria-label={pinnedPreviewUsesMemory
              ? t('chat.pinned_recent_summary_aria', 'Show recent summary and jump to your last sent message')
              : t('chat.pinned_last_sent_aria', 'Jump to your last sent message')}
            onClick={() => {
              // Tap once → toggle 2-line clamp; tap again (while expanded)
              // behaves like a jump-to-message. Holds the expand state so a
              // long message can be read without hunting for it.
              if (!pinnedExpanded) { setPinnedExpanded(true); return; }
              // The last-sent bubble may be outside the virtualizer's mounted
              // range. Reveal it first, then perform the same centered jump.
              revealEvent(lastSentUserMessage.eventId, (root, target) => {
                commitExplicitLocateScroll(root, target);
              });
            }}
          >
            <span class="chat-pinned-last-sent-meta">
              <span class="chat-pinned-last-sent-label">
                {pinnedPreviewUsesMemory
                  ? t('chat.pinned_recent_summary_label', 'Recent summary')
                  : t('chat.pinned_last_sent_label', 'Last sent')}
              </span>
              {lastSentUserMessage.actorLabel && (
                <span class="chat-pinned-last-sent-actor">{lastSentUserMessage.actorLabel}</span>
              )}
              <span class="chat-pinned-last-sent-time">{formatChatDateTime(lastSentUserMessage.ts, Date.now(), locale)}</span>
            </span>
            <span class="chat-pinned-last-sent-text">{pinnedExpanded ? pinnedPreviewText : pinnedCompactPreviewText}</span>
          </div>
        )}
        {!preview && <OrgDispatchChatStrip serverId={serverId} sessionName={sessionId} />}
        <div class="chat-scroll-region">
        <div class={`chat-view${preview ? ' chat-view-preview' : ''}`} ref={scrollRef} style={chatFontStyle} onScroll={preview ? undefined : handleScroll}
          onWheel={preview ? undefined : handleWheel}
          onPointerDown={preview ? undefined : markPointerScrollbarIntent}
          onPointerUp={preview ? undefined : clearPointerScrollbarIntent}
          onPointerCancel={preview ? undefined : clearPointerScrollbarIntent}
          onTouchStart={preview ? undefined : handleTouchStart}
          onTouchMove={preview ? undefined : handleTouchMove}
          onTouchEnd={preview ? undefined : handleTouchEndOrCancel}
          onTouchCancel={preview ? undefined : handleTouchEndOrCancel}
          // Keyboard parity for the floating "↓" button: End force-engages
          // follow and jumps to bottom. tabIndex={-1} keeps it scriptable
          // without inserting it into the natural tab order.
          tabIndex={preview ? undefined : -1}
          onKeyDown={preview ? undefined : (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
            const target = e.target as HTMLElement | null;
            if (
              target
              && (
                target.tagName === 'INPUT'
                || target.tagName === 'TEXTAREA'
                || target.tagName === 'SELECT'
                || target.isContentEditable
                || Boolean(target.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]'))
              )
            ) return;
            if (e.key === 'End') {
              clearActiveLocateSmooth();
              e.preventDefault();
              scrollToBottom(true);
            } else if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) {
              clearActiveLocateSmooth();
              invalidateKeyboardTransition();
              userPointerOrKeyScrollUntilRef.current = Date.now() + CHAT_USER_SCROLL_UP_HOLD_MS;
            } else if (e.key === 'PageDown' || e.key === 'ArrowDown' || (e.key === ' ' && !e.shiftKey)) {
              clearActiveLocateSmooth();
              invalidateKeyboardTransition();
              userScrollUpUntilRef.current = 0;
              userPointerOrKeyScrollUntilRef.current = 0;
            }
          }}
          onContextMenu={!preview && !isTouchDevice ? handleContextMenu : undefined}
          onClick={(highlightEl || ctxMenu) ? () => {
            // Ignore synthetic click from long-press release (within 400ms of menu opening)
            if (Date.now() - menuOpenedAtRef.current < 400) return;
            if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
            setCtxMenu(null);
          } : undefined}
        >
          {!preview && <AgentTodoList events={historySignals.todoCandidateEvents} sessionState={sessionState} />}
          {/* The spinner is for an EMPTY pane only. It used to be an exclusive
           *  branch on `loading` alone, which — together with the `!loading`
           *  guard on the message list below — blanked a pane whose cached
           *  events were already in state, purely because a background
           *  refresh was in flight. Cached history must stay on screen while
           *  the network catches up. */}
          {loading && viewItems.length === 0 && dockedPendingAskEntries.length === 0 ? (
            <div class="chat-loading">{t('chat.loading')}</div>
          ) : viewItems.length === 0 && dockedPendingAskEntries.length === 0 ? (
            // Suppress the "no events" placeholder while history bootstrap
            // is in flight: SubSessionWindow forces `loading={false}` to
            // avoid flicker on minimize/restore, so when a freshly-opened
            // sub-session has no cached snapshot, this branch used to flash
            // "暂无消息" on top of the still-spinning 历史 → 本地缓存 → daemon
            // overlay. Defer the placeholder until the overlay has cleared.
            isBootstrapInFlight
              ? null
              : shouldShowEmptyStarter
                ? (
                  <OpcChatEmptyStarterGate
                    serverId={serverId}
                    sessionId={sessionId!}
                    starterSkipScopeKey={starterSkipScopeKey}
                    accountUserId={resolvedAccountUserId}
                    accountReady={resolvedAccountReady}
                    externalRelayOrigin={resolvedExternalRelayOrigin}
                    sessions={sessions}
                    nonDeveloperMode={nonDeveloperMode}
                    disabled={starterDisabled}
                    onSelectPrompt={onStarterPrompt!}
                    onSetNonDeveloperMode={setNonDeveloperMode}
                    fallback={
                      <div class="chat-loading" data-chat-empty="true">
                        {sessionState ? t('chat.session_state', { state: sessionState }) : t('chat.no_events')}
                      </div>
                    }
                  />
                )
                : (
                  <div class="chat-loading" data-chat-empty="true">
                    {sessionState ? t('chat.session_state', { state: sessionState }) : t('chat.no_events')}
                  </div>
                )
          ) : null}
          {/* The hole lies above everything rendered: the same marker as the inline one, as a plain row at the top
              (outside the virtualized list, so it is always in the DOM while the hole is open). */}
          {historyGapPlacement.kind === 'above' && (
            <div className="chat-history-gap-marker" role="status" data-testid="chat-history-gap-marker">
              <span className="chat-refreshing-spinner" aria-hidden="true" />
              <span>{t('chat.history_gap_loading')}</span>
            </div>
          )}
          {(() => {
            const canLoadOlder = !loading && !preview && viewItems.length > 0 && (hiddenRenderedItemCount > 0 || (onLoadOlder && hasOlderHistory));
            const showOlderStatus = !loading && !preview && viewItems.length > 0 && (loadingOlder || revealingOlder);
            if (canLoadOlder || showOlderStatus) {
              loadOlderSlotShownForScopeRef.current.shown = true;
            }
            const keepEmptySlot = !loading && !preview && viewItems.length > 0 && loadOlderSlotShownForScopeRef.current.shown;
            if (!canLoadOlder && !showOlderStatus && !keepEmptySlot) return null;
            const isEmptySlot = !canLoadOlder && !showOlderStatus;
            return (
              <div
                class="chat-load-older-slot"
                role={isEmptySlot ? 'presentation' : undefined}
                style={{
                  height: '40px',
                  minHeight: '40px',
                  maxHeight: '40px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  overflow: 'hidden',
                  pointerEvents: isEmptySlot ? 'none' : undefined,
                }}
              >
                {showOlderStatus ? (
                  <div
                    class="chat-load-older-status"
                    role="status"
                    aria-live="polite"
                    style={{ margin: 0 }}
                  >
                    <span class="chat-refreshing-spinner" aria-hidden="true" />
                    <span>{t('chat.loading_older')}</span>
                  </div>
                ) : canLoadOlder ? (
                  <button
                    class="btn btn-sm"
                    style={{ fontSize: 11, opacity: 0.7 }}
                    onClick={() => {
                      const el = scrollRef.current;
                      if (hiddenRenderedItemCount > 0) {
                        revealHiddenOlderItems();
                      } else {
                        captureHistoryLoadAnchor(el);
                        onLoadOlder?.();
                      }
                    }}
                  >
                    {t('chat.load_older')}
                  </button>
                ) : null}
              </div>
            );
          })()}
          {/* No `loading` guard: whatever is already restored renders now. */}
          <VirtualizedViewItems
            items={displayViewItems}
            contentRevision={renderedRevision}
            scrollRef={scrollRef}
            enabled={!preview}
            visible={visible}
            preserveScrollOnReveal={preserveScrollOnReveal}
            revealKey={virtualRevealKey}
            onMeasuredLayout={applyMeasuredLayoutScroll}
            absorbTopShiftRef={absorbTopShiftRef}
            syncScrollPositionRef={syncVirtualScrollPositionRef}
            flushNegativeBiasRef={flushNegativeBiasRef}
            resetTouchStateRef={virtualResetTouchStateRef}
            getScrollMetricsRef={virtualScrollMetricsRef}
            resetKey={scrollScopeKey || undefined}
            isFollowing={() => autoScrollRef.current}
            canPassivePin={() => !isTouchInteracting() && !hasActiveUserScrollIntent() && !hasActiveScrollAnchorLock()}
            isTouchInteracting={isTouchInteracting}
            isTouchMomentumActive={() => touchMomentumActiveRef.current}
            onTouchMomentumEnd={() => { touchMomentumActiveRef.current = false; }}
            onResolveReaderAnchor={resolveReaderAnchorForVirtualizer}
            onProgrammaticScroll={markProgrammaticScroll}
            onRowsRendered={() => { syncPinnedTargetRef.current?.(); }}
            onBeforeViewportAnchorCapture={() => { flushPendingMutationAdjustmentRef.current?.(); }}
            isLocateSmoothActive={hasActiveLocateSmooth}
            onTopOffsetReconciled={() => { if (!autoScrollRef.current && !hasActiveLocateSmooth()) captureReaderAnchor(); }}
            renderItem={(item) => {
            if (item.type === 'history-gap') {
              return (
                <div key={item.key} className="chat-history-gap-marker" role="status" data-testid="chat-history-gap-marker">
                  <span className="chat-refreshing-spinner" aria-hidden="true" />
                  <span>{t('chat.history_gap_loading')}</span>
                </div>
              );
            }
            if (item.type === 'supervision-status-run') {
              return <SupervisionStatusRun key={item.key} item={item} />;
            }
            if (item.type === 'assistant-block') {
              const blockId = resolvePresentationDomEventId(item);
              if (item.taskPairNotification) {
                return (
                  <TaskPairEventChip
                    key={item.key}
                    eventId={blockId}
                    payload={item.taskPairNotification}
                    timestamp={item.lastTs ?? item.ts ?? 0}
                    sessions={sessions}
                    mergedEvents={item.taskPairMergedEvents}
                    serverId={serverId}
                  />
                );
              }
              const resolvedSignInAgent = item.providerErrorAgentId ?? agentType ?? undefined;
              const signInAgentId = !readOnlyFiles && !scopeFilesToSession && ws && isAutoLoginCapableAgentType(resolvedSignInAgent)
                ? resolvedSignInAgent
                : undefined;
              const blockCapsules = deliverablesByItemKey.get(item.key);
              const blockBookmarkCtx = deliverablesEnabled && !item.assistantStreaming ? {
                serverId,
                savedItemKeys: deliverables.savedItemKeys,
                savedLocalPaths: deliverables.savedLocalPaths,
                resolvePath: resolveDeliverablePath,
                saveLabel: t('deliverables.saveToDeliverables'),
                savedLabel: t('deliverables.savedToDeliverables'),
                removeLabel: t('deliverables.removeFromDeliverables'),
                onSaveDeliverable: (target: ChatDeliverableBookmarkTarget) =>
                  handleSaveDeliverableFromMessage(target, blockId, item.lastTs ?? item.ts),
              } : null;
              const embeddedBlockDeliverables = blockCapsules && blockCapsules.length > 0 ? (
                <DeliverableInlineCapsules
                  deliverables={blockCapsules}
                  embedded
                  onOpenItem={handleOpenDeliverableItem}
                  onTogglePin={(rec) => { void deliverables.togglePin(rec); }}
                  onOpenInPanel={handleOpenDeliverableInPanel}
                  onQuoteDeliverable={!preview && onQuote ? handleQuoteDeliverable : undefined}
                  onQuoteItem={!preview && onQuote ? handleQuoteDeliverableItem : undefined}
                  mutating={deliverables.mutating}
                />
              ) : undefined;
              return (
                <ChatDeliverableBookmarkContext.Provider key={item.key} value={blockBookmarkCtx}>
                  <AssistantBlock
                    // The row key is stable across the run losing its oldest event; the DOM
                    // marker stays a real, current event id (the run's first or merged card's latest).
                    eventId={blockId}
                    text={item.text!}
                    automation={item.assistantAutomation === true}
                    streaming={item.assistantStreaming === true}
                    executionState={item.executionState}
                    delegationMetadata={item.delegationMetadata}
                    taskPairNotification={item.taskPairNotification}
                    taskPairMergedEvents={item.taskPairMergedEvents}
                    serverId={serverId}
                    sessions={sessions}
                    liveAssignmentStatuses={item.delegationMetadata ? liveAssignmentStatuses : undefined}
                    ts={item.lastTs ?? item.ts ?? 0}
                    onPathClick={pathClickHandler}
                    onCloudDocClick={cloudDocClickHandler}
                    onRemoteDesktopClick={remoteDesktopClickHandler}
                    onRemoteDesktopQuote={remoteDesktopQuoteHandler}
                    onCollabJump={collabJumpHandler}
                    onUrlClick={urlClickHandler}
                    onDownload={downloadHandler}
                    onHtmlPreview={htmlPreviewHandler}
                    onImagePreview={imagePreviewHandler}
                    onOpenLocalWebPreview={onOpenLocalWebPreview}
                    ttsSpeaking={ttsState.status === 'speaking' && ttsState.activeMessageId === blockId}
                    onToggleSpeak={!preview && ttsSupported ? handleToggleSpeak : undefined}
                    providerErrorCode={item.providerErrorCode}
                    providerErrorAgentId={signInAgentId}
                    onSignInProvider={signInAgentId && ws ? (id) => {
                      if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
                      ws.startProviderAuth(id, sessionId ?? undefined, 'manual');
                    } : undefined}
                    embeddedDeliverables={embeddedBlockDeliverables}
                  />
                </ChatDeliverableBookmarkContext.Provider>
              );
            }
            if (item.type === 'tool-group') {
              return <ToolCallGroup key={item.key} locateKey={item.key} events={item.toolEvents!} visible={visible} onPathClick={pathClickHandler} onCloudDocClick={cloudDocClickHandler} onRemoteDesktopClick={remoteDesktopClickHandler} onRemoteDesktopQuote={remoteDesktopQuoteHandler} onUrlClick={urlClickHandler} onDownload={downloadHandler} onHtmlPreview={htmlPreviewHandler} onImagePreview={imagePreviewHandler} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={resolvedExternalRelayOrigin} />;
            }
            if (item.type === 'tool-activity') {
              return <ToolActivitySummary key={item.key} locateKey={item.key} events={item.toolEvents!} visible={visible} nonDeveloperMode={nonDeveloperMode} onPathClick={pathClickHandler} onCloudDocClick={cloudDocClickHandler} onRemoteDesktopClick={remoteDesktopClickHandler} onRemoteDesktopQuote={remoteDesktopQuoteHandler} onUrlClick={urlClickHandler} onDownload={downloadHandler} onHtmlPreview={htmlPreviewHandler} onImagePreview={imagePreviewHandler} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={resolvedExternalRelayOrigin} chatFontSize={!preview ? scaledChatFontSize : undefined} chatFontFamily={!preview ? chatFontPrefs.family : undefined} />;
            }
            const linkedEvents = item.linkedEvents ?? [];
            if (linkedEvents.length === 0) {
              if (item.event?.type === TASK_PAIR_TIMELINE_EVENT) {
                return (
                  <TaskPairEventChip
                    key={item.key}
                    eventId={item.event.eventId}
                    payload={item.event.payload}
                    timestamp={item.event.ts}
                    sessions={sessions}
                    mergedEvents={item.taskPairMergedEvents}
                    serverId={serverId}
                  />
                );
              }
              const eventCapsules = deliverablesByItemKey.get(item.key);
              const eventBookmarkCtx = deliverablesEnabled && item.event!.type === 'user.message' ? {
                serverId,
                savedItemKeys: deliverables.savedItemKeys,
                savedLocalPaths: deliverables.savedLocalPaths,
                resolvePath: resolveDeliverablePath,
                saveLabel: t('deliverables.saveToDeliverables'),
                savedLabel: t('deliverables.savedToDeliverables'),
                removeLabel: t('deliverables.removeFromDeliverables'),
                onSaveDeliverable: (target: ChatDeliverableBookmarkTarget) =>
                  handleSaveDeliverableFromMessage(target, item.event!.eventId, item.event!.ts),
              } : null;
              const canEmbedInEventBubble = item.event!.type === 'user.message';
              const eventCapsuleNode = eventCapsules && eventCapsules.length > 0 ? (
                <DeliverableInlineCapsules
                  deliverables={eventCapsules}
                  embedded={canEmbedInEventBubble}
                  onOpenItem={handleOpenDeliverableItem}
                  onTogglePin={(rec) => { void deliverables.togglePin(rec); }}
                  onOpenInPanel={handleOpenDeliverableInPanel}
                  onQuoteDeliverable={!preview && onQuote ? handleQuoteDeliverable : undefined}
                  onQuoteItem={!preview && onQuote ? handleQuoteDeliverableItem : undefined}
                  mutating={deliverables.mutating}
                />
              ) : undefined;
              const eventNode = (
                <ChatDeliverableBookmarkContext.Provider value={eventBookmarkCtx}>
                  <ChatEvent event={item.event!} visible={visible} sessionName={sessionId ?? undefined} sessions={sessions} taskPairMergedEvents={item.taskPairMergedEvents} onPathClick={pathClickHandler} onCloudDocClick={cloudDocClickHandler} onRemoteDesktopClick={remoteDesktopClickHandler} onRemoteDesktopQuote={remoteDesktopQuoteHandler} onCollabJump={collabJumpHandler} onUrlClick={urlClickHandler} onFileChangeOpen={fileChangeOpenHandler} onDownload={downloadHandler} onHtmlPreview={htmlPreviewHandler} onImagePreview={imagePreviewHandler} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={resolvedExternalRelayOrigin} accountUserId={resolvedAccountUserId ?? null} accountReady={resolvedAccountReady} sharedSession={resolvedSharedSession} onResendFailed={onResendFailed} isPendingAskQuestion={isInlineTimelineAskPending(item.event!)} answeredText={askAnswerMap.get(item.event!.eventId)} onAskAnswer={handleTimelineAskAnswer} embeddedDeliverables={canEmbedInEventBubble ? eventCapsuleNode : undefined} />
                </ChatDeliverableBookmarkContext.Provider>
              );
              if (!canEmbedInEventBubble && eventCapsuleNode) {
                return (
                  <div key={item.key} class="chat-deliverable-host">
                    {eventNode}
                    {eventCapsuleNode}
                  </div>
                );
              }
              return (
                <ChatDeliverableBookmarkContext.Provider key={item.key} value={eventBookmarkCtx}>
                  <ChatEvent event={item.event!} visible={visible} sessionName={sessionId ?? undefined} sessions={sessions} taskPairMergedEvents={item.taskPairMergedEvents} onPathClick={pathClickHandler} onCloudDocClick={cloudDocClickHandler} onRemoteDesktopClick={remoteDesktopClickHandler} onRemoteDesktopQuote={remoteDesktopQuoteHandler} onCollabJump={collabJumpHandler} onUrlClick={urlClickHandler} onFileChangeOpen={fileChangeOpenHandler} onDownload={downloadHandler} onHtmlPreview={htmlPreviewHandler} onImagePreview={imagePreviewHandler} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={resolvedExternalRelayOrigin} accountUserId={resolvedAccountUserId ?? null} accountReady={resolvedAccountReady} sharedSession={resolvedSharedSession} onResendFailed={onResendFailed} isPendingAskQuestion={isInlineTimelineAskPending(item.event!)} answeredText={askAnswerMap.get(item.event!.eventId)} onAskAnswer={handleTimelineAskAnswer} embeddedDeliverables={canEmbedInEventBubble ? eventCapsuleNode : undefined} />
                </ChatDeliverableBookmarkContext.Provider>
              );
            }
            const linkedCapsules = deliverablesByItemKey.get(item.key);
            const canEmbedInLinkedBubble = item.event!.type === 'user.message';
            const linkedCapsuleNode = linkedCapsules && linkedCapsules.length > 0 ? (
              <DeliverableInlineCapsules
                deliverables={linkedCapsules}
                embedded={canEmbedInLinkedBubble}
                onOpenItem={handleOpenDeliverableItem}
                onTogglePin={(rec) => { void deliverables.togglePin(rec); }}
                onOpenInPanel={handleOpenDeliverableInPanel}
                onQuoteDeliverable={!preview && onQuote ? handleQuoteDeliverable : undefined}
                onQuoteItem={!preview && onQuote ? handleQuoteDeliverableItem : undefined}
                mutating={deliverables.mutating}
              />
            ) : undefined;
            const linkedBookmarkCtx = deliverablesEnabled && item.event!.type === 'user.message' ? {
              serverId,
              savedItemKeys: deliverables.savedItemKeys,
              savedLocalPaths: deliverables.savedLocalPaths,
              resolvePath: resolveDeliverablePath,
              saveLabel: t('deliverables.saveToDeliverables'),
              savedLabel: t('deliverables.savedToDeliverables'),
              removeLabel: t('deliverables.removeFromDeliverables'),
              onSaveDeliverable: (target: ChatDeliverableBookmarkTarget) =>
                handleSaveDeliverableFromMessage(target, item.event!.eventId, item.event!.ts),
            } : null;
            return (
              <div key={item.key} class="chat-linked-event-group">
                <ChatDeliverableBookmarkContext.Provider value={linkedBookmarkCtx}>
                  <ChatEvent event={item.event!} visible={visible} sessionName={sessionId ?? undefined} sessions={sessions} onPathClick={pathClickHandler} onCloudDocClick={cloudDocClickHandler} onRemoteDesktopClick={remoteDesktopClickHandler} onRemoteDesktopQuote={remoteDesktopQuoteHandler} onCollabJump={collabJumpHandler} onUrlClick={urlClickHandler} onFileChangeOpen={fileChangeOpenHandler} onDownload={downloadHandler} onHtmlPreview={htmlPreviewHandler} onImagePreview={imagePreviewHandler} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={resolvedExternalRelayOrigin} accountUserId={resolvedAccountUserId ?? null} accountReady={resolvedAccountReady} sharedSession={resolvedSharedSession} onResendFailed={onResendFailed} isPendingAskQuestion={isInlineTimelineAskPending(item.event!)} answeredText={askAnswerMap.get(item.event!.eventId)} onAskAnswer={handleTimelineAskAnswer} embeddedDeliverables={canEmbedInLinkedBubble ? linkedCapsuleNode : undefined} />
                </ChatDeliverableBookmarkContext.Provider>
                {linkedEventRows()}
              </div>
            );
            function linkedEventRows() {
              return (
                <>
                  {linkedEvents.map((linkedEvent) => (
                    <TimelineItemErrorBoundary
                      key={linkedEvent.eventId}
                      itemKey={linkedEvent.eventId}
                      resetKey={`${linkedEvent.seq}:${linkedEvent.ts}`}
                      eventType={linkedEvent.type}
                    >
                      <TimelineItemRenderSlot
                        item={linkedEvent}
                        renderItem={(le) => (
                          <ChatEvent
                            event={le}
                            visible={visible}
                            sessionName={sessionId ?? undefined}
                            sessions={sessions}
                            onPathClick={pathClickHandler}
                            onCloudDocClick={cloudDocClickHandler}
                            onRemoteDesktopClick={remoteDesktopClickHandler}
                            onRemoteDesktopQuote={remoteDesktopQuoteHandler}
                            onCollabJump={collabJumpHandler}
                            onUrlClick={urlClickHandler}
                            onFileChangeOpen={fileChangeOpenHandler}
                            onDownload={downloadHandler}
                            onHtmlPreview={htmlPreviewHandler}
                            onImagePreview={imagePreviewHandler}
                            onOpenLocalWebPreview={onOpenLocalWebPreview}
                            serverId={serverId}
                            externalRelayOrigin={resolvedExternalRelayOrigin}
                            onResendFailed={onResendFailed}
                            isPendingAskQuestion={isInlineTimelineAskPending(le)}
                            answeredText={askAnswerMap.get(le.eventId)}
                            onAskAnswer={handleTimelineAskAnswer}
                          />
                        )}
                      />
                    </TimelineItemErrorBoundary>
                  ))}
                  {!canEmbedInLinkedBubble && linkedCapsuleNode}
                </>
              );
            }
            }}
          />
          {viewItems.length > 0 && shouldShowEmptyStarter && (
            <OpcChatEmptyStarterGate
              serverId={serverId}
              sessionId={sessionId!}
              starterSkipScopeKey={starterSkipScopeKey}
              accountUserId={resolvedAccountUserId}
              accountReady={resolvedAccountReady}
              externalRelayOrigin={resolvedExternalRelayOrigin}
              sessions={sessions}
              nonDeveloperMode={nonDeveloperMode}
              disabled={starterDisabled}
              onSelectPrompt={onStarterPrompt!}
              onSetNonDeveloperMode={setNonDeveloperMode}
            />
          )}
          {dockedPendingAskEntries.length > 0 && (
            <div class="chat-pending-ask-dock" data-testid="chat-pending-ask-dock">
              {dockedPendingAskEntries.map((entry) => (
                <TimelineItemErrorBoundary
                  key={entry.event.eventId}
                  itemKey={entry.event.eventId}
                  resetKey={`${entry.event.seq}:${entry.event.ts}`}
                  eventType={entry.event.type}
                >
                  <TimelineItemRenderSlot
                    item={entry}
                    renderItem={(askEntry) => (
                      <AskQuestionTimelineCard
                        event={askEntry.event}
                        serverId={serverId}
                        accountUserId={resolvedAccountUserId}
                        showTime
                        isPending
                        onAskAnswer={handleDockedAskAnswer}
                        {...(askEntry.questionsOverride
                          ? {
                              questionsOverride: askEntry.questionsOverride,
                              toolUseIdOverride: askEntry.toolUseIdOverride,
                            }
                          : {})}
                      />
                    )}
                  />
                </TimelineItemErrorBoundary>
              ))}
            </div>
          )}
          {!loading && <div ref={bottomRef} />}
        </div>
        {!preview && showScrollBtn && (
          <button
            class="chat-scroll-btn"
            onClick={() => {
              setShowScrollBtn(false);
              scrollToBottom(true);
            }}
            aria-label={
              newSinceUnfollow > 0
                ? `Jump to bottom (${newSinceUnfollow} new)`
                : 'Jump to bottom'
            }
          >
            ↓{newSinceUnfollow > 0 ? ` ${newSinceUnfollow}` : ''}
          </button>
        )}
        </div>
        {selMenu && !preview && (
          <div
            ref={selMenuRef}
            class="chat-sel-menu"
            style={{ left: `${selMenu.x}px`, top: `${selMenu.y}px` }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <button
              class={`chat-sel-btn${copied ? ' copied' : ''}`}
              onClick={() => {
                navigator.clipboard.writeText(selMenu.text).then(() => {
                  setCopied(true);
                  setTimeout(() => {
                    setSelMenu(null);
                    setCopied(false);
                  }, 1000);
                });
              }}
            >
              {renderMenuIcon(copied ? 'copied' : 'copy')}
              {copied ? t('common.copied') : t('common.copy')}
            </button>
            {(() => {
              const menu = ctxMenu;
              if (!menu) return null;
              const ctxSpeakText = menu.eventId
                ? (assistantBlockTextById.get(menu.eventId) ?? menu.text)
                : menu.text;
              const ctxMessageId = menu.eventId ?? ctxSpeakText;
              const canSpeakCtx = ttsSupported && prepareTextForTts(ctxSpeakText).length > 0;
              const isCtxSpeaking = ttsState.status === 'speaking' && ttsState.activeMessageId === ctxMessageId;
              if (!canSpeakCtx) return null;
              return (
                <button
                  class="chat-sel-btn"
                  onClick={() => {
                    handleToggleSpeak(ctxMessageId, ctxSpeakText);
                    setCtxMenu(null);
                    if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                  }}
                >
                  {renderMenuIcon(isCtxSpeaking ? 'stop' : 'speak')}
                  {isCtxSpeaking ? t('chat.tts_stop') : t('chat.tts_speak')}
                </button>
              );
            })()}
            {onQuote && (
              <button
                class="chat-sel-btn"
                onClick={() => {
                  onQuote(selMenu.text);
                  setSelMenu(null);
                  window.getSelection()?.removeAllRanges();
                }}
              >
                {renderMenuIcon('quote')}
                {t('common.quote', 'Quote')}
              </button>
            )}
          </div>
        )}
        {ctxMenu && !preview && (
          <div
            ref={ctxMenuRef}
            class="chat-sel-menu"
            style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
            onMouseDown={(e) => e.preventDefault()}
            onTouchStart={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              class={`chat-sel-btn${copied ? ' copied' : ''}`}
              onClick={() => {
                navigator.clipboard.writeText(ctxMenu.text).then(() => {
                  setCopied(true);
                  setTimeout(() => { setCtxMenu(null); setCopied(false); if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); } }, 800);
                });
              }}
            >
              {renderMenuIcon(copied ? 'copied' : 'copy')}
              {copied ? t('common.copied') : t('common.copy')}
            </button>
            {(() => {
              const menu = ctxMenu;
              if (!menu) return null;
              const ctxSpeakText = menu.eventId
                ? (assistantBlockTextById.get(menu.eventId) ?? menu.text)
                : menu.text;
              const ctxMessageId = menu.eventId ?? ctxSpeakText;
              const canSpeakCtx = ttsSupported && prepareTextForTts(ctxSpeakText).length > 0;
              const isCtxSpeaking = ttsState.status === 'speaking' && ttsState.activeMessageId === ctxMessageId;
              if (!canSpeakCtx) return null;
              return (
                <button
                  class="chat-sel-btn"
                  onClick={() => {
                    handleToggleSpeak(ctxMessageId, ctxSpeakText);
                    setCtxMenu(null);
                    if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                  }}
                >
                  {renderMenuIcon(isCtxSpeaking ? 'stop' : 'speak')}
                  {isCtxSpeaking ? t('chat.tts_stop') : t('chat.tts_speak')}
                </button>
              );
            })()}
            {onQuote && (
              <>
              <button
                class="chat-sel-btn"
                onClick={() => {
                  onQuote(ctxMenu.text);
                  setCtxMenu(null);
                  if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                }}
              >
                {renderMenuIcon('quote')}
                {t('common.quote', 'Quote')}
              </button>
              <button
                class="chat-sel-btn"
                onClick={() => {
                  onQuote(ctxMenu.text);
                  setCtxMenu(null);
                  if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                }}
              >
                {renderMenuIcon('quoteAll')}
                {t('common.quote_block', 'Quote All')}
              </button>
              </>
            )}
            {contextMenuPinEvent && contextMenuPinText && (
              <button
                class="chat-sel-btn"
                disabled={messagePins.mutating}
                onClick={() => {
                  if (contextMenuPin) {
                    void messagePins.unpinMessage(contextMenuPin);
                  } else {
                    void messagePins.pinMessage({
                      eventId: contextMenuPinEvent.eventId,
                      eventTs: contextMenuPinEvent.ts,
                      eventType: contextMenuPinEvent.type,
                      text: contextMenuPinText.slice(0, MESSAGE_PIN_LIMITS.TEXT_CHARS),
                    });
                  }
                  setCtxMenu(null);
                  if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                }}
              >
                {renderMenuIcon(contextMenuPin ? 'unpin' : 'pin')}
                {contextMenuPin ? t('messagePins.unpin') : t('messagePins.pin')}
              </button>
            )}
            {ctxMenu.eventId && ws && sessionId && (
              <ConfirmButton
                className="chat-sel-btn chat-sel-btn-danger"
                confirmClassName="chat-sel-btn chat-sel-btn-danger"
                label={<>{renderMenuIcon('delete')}{t('chat.delete_message')}</>}
                confirmLabel={<>{renderMenuIcon('delete')}{t('chat.delete_message_confirm')}</>}
                resetKey={ctxMenu.eventId}
                onConfirm={() => {
                  const eid = ctxMenu.eventId;
                  if (!eid || !sessionId || !ws) return;
                  deleteMessage(eid, contextMenuPin);
                  setCtxMenu(null);
                  if (highlightEl) { highlightEl.classList.remove('chat-highlight'); setHighlightEl(null); }
                }}
              />
            )}
          </div>
        )}
      </div>
      {deleteErrorKey && (
        <div class="chat-toast chat-toast-error" role="alert" data-chat-delete-error>
          <span>{t(deleteErrorKey)}</span>
          <button type="button" class="chat-toast-close" aria-label={t('common.close')} onClick={() => setDeleteErrorKey(null)}>✕</button>
        </div>
      )}
      {showAgentsPane && (
        <SdkAgentsPanel
          rows={sdkAgentsStatus.rows}
          diagnostics={sdkAgentsStatus.diagnostics}
          runningCount={sdkAgentsStatus.runningCount}
          now={sdkAgentsNow}
          onClose={() => {
            clearAutoAgentsTimer();
            setAutoAgentsOpen(false);
            setInspectRecentAgentsOpen(false);
            if (runningAgentsCount > 0) {
              setDesiredAgentsPanelOpen(false);
            }
          }}
        />
      )}
      {canShowFilePanel && showFilePanel && ws && (
        <>
          <div class="chat-panel-drag resize-hover-surface" {...resizeHandleHoverEvents} onMouseDown={onDragStart} />
          <div class="chat-file-panel" style={{ width: `${filePanelWidth}px`, flexShrink: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', padding: '4px 8px', background: 'var(--light-bg-elevated, #1e293b)', borderBottom: '1px solid var(--light-border, #334155)' }}>
              <span style={{ flex: 1, fontSize: 11, color: 'var(--light-text-muted, #64748b)' }}>{t('picker.files')}</span>
              <button onClick={() => { setShowFilePanel(false); try { localStorage.setItem(panelOpenKey(sessionId, serverId), '0'); } catch { /* ignore */ } }} style={{ background: 'none', border: 'none', color: 'var(--light-text-muted, #64748b)', cursor: 'pointer', fontSize: 14, padding: '2px 6px' }}>✕</button>
            </div>
            <FileBrowser
              key={`${serverId ?? '_'}:${sessionId ?? '_'}`}
              ws={ws}
              serverId={serverId}
              sessionName={sessionId ?? undefined}
              scopeToSessionRoot={scopeFilesToSession}
              readOnly={readOnlyFiles}
              canShare={canManageFileShares}
              mode="file-single"
              layout="panel"
              initialPath={workdir ?? '~'}
              hideFooter
              changesRootPath={workdir ?? undefined}
              refreshTrigger={filePanelRefreshTrigger}
              onConfirm={(paths) => {
                if (paths[0]) onInsertPath?.(paths[0]);
              }}
              onInsertPath={onInsertPath}
              onPreviewFile={onPreviewFile ? (request) => onPreviewFile({
                ...request,
                rootPath: request.rootPath ?? workdir ?? undefined,
                sourcePreviewLive: false,
              }) : undefined}
            />
          </div>
        </>
      )}
      {/* Zoomed text dialog — opened by double-tap on a chat bubble on touch
          devices, so the user can re-enable native text selection and copy a
          specific portion. */}
      {zoomText && (
        <ZoomedTextDialog text={zoomText} onClose={() => setZoomText(null)} onQuote={onQuote} />
      )}
      {!preview && sessionId && sessionUsageOpen && (
        <SessionUsagePanel targetSessionName={sessionId} onClose={() => setSessionUsageOpen(false)} />
      )}
      <HtmlFullscreenPreview preview={htmlFullscreenPreview} onClose={closeHtmlFullscreenPreview} />
      {/* External link confirm dialog */}
      {pendingUrl && (
        <div class="dialog-overlay external-link-overlay" onClick={() => setPendingUrl(null)}>
          <div
            class="external-link-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="external-link-dialog-title"
            onClick={(e: Event) => e.stopPropagation()}
          >
            <div class="external-link-heading">
              <span class="external-link-icon" aria-hidden="true">↗</span>
              <div class="external-link-title" id="external-link-dialog-title">{t('chat.external_link_title')}</div>
            </div>
            <div class="external-link-url-row">
              <div class="external-link-url" title={pendingUrl}>{pendingUrl}</div>
              <button
                type="button"
                class={`external-link-copy${copiedExternalUrl === pendingUrl ? ' copied' : ''}`}
                title={t(copiedExternalUrl === pendingUrl ? 'common.copied' : 'common.copy')}
                aria-label={t(copiedExternalUrl === pendingUrl ? 'common.copied' : 'common.copy')}
                onClick={() => {
                  const url = pendingUrl;
                  copyToClipboard(url, () => setCopiedExternalUrl(url));
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  {copiedExternalUrl === pendingUrl
                    ? <path d="m5 12 4 4L19 6" />
                    : <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>}
                </svg>
              </button>
            </div>
            <div class="external-link-warning">{t('chat.external_link_warning')}</div>
            <div class="external-link-actions">
              <button class="external-link-btn" onClick={() => setPendingUrl(null)}>{t('chat.external_link_cancel')}</button>
              <button class="external-link-btn external-link-btn-primary" onClick={() => {
                window.open(pendingUrl, '_blank', 'noopener,noreferrer');
                setPendingUrl(null);
              }}>{t('chat.external_link_open')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
    </ChatQuickCollabHostContext.Provider>
    </ChatVisibilityContext.Provider>
  );
}

/**
 * Memoized so an open window costs nothing when its own session is quiet.
 *
 * Every mounted ChatView used to re-render on every timeline event, whatever
 * session that event belonged to, because the owner of the events state
 * re-renders and ChatView had no memo boundary. Measured over real components:
 * a window on an idle session re-rendered once per event delivered to a
 * DIFFERENT session, so per-event work scaled with the number of open windows.
 * The inner `ChatEvent` / `AssistantBlock` memos kept the DOM stable, which is
 * why this stayed invisible on fast machines — but the reconciliation still ran
 * N times, and on a low-spec machine with many sub-session windows and a live
 * token stream the queue stopped draining and the whole tab wedged.
 *
 * Default shallow prop comparison is what we want: `events` gets a new array
 * identity precisely when that session's timeline changed. It follows that the
 * CALLBACK props must be referentially stable at every call site — an inline
 * closure would defeat this entirely and silently restore the old cost.
 */
export const ChatView = memo(ChatViewImpl);

/** Tool shell: bounded collapsed preview, full-fidelity scrollable expansion. */
function ToolBlockFold({
  children,
}: {
  children: (
    expanded: boolean,
    toggleExpanded: () => void,
    action: string,
  ) => preact.ComponentChildren;
}) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation();
  const action = expanded ? t('chat.tool_fold_collapse') : t('chat.tool_detail_toggle');
  const toggleExpanded = () => setExpanded((value) => !value);

  return (
    <div class={`chat-tool-block-fold${expanded ? ' is-expanded' : ' is-collapsed'}`}>
      <div class="chat-tool-block-fold-content">
        {children(expanded, toggleExpanded, action)}
        {expanded && (
          <div class="chat-tool-fold-footer">
            <button
              type="button"
              class="chat-tool-fold-collapse"
              data-copy-ignore="true"
              aria-expanded={expanded}
              aria-label={action}
              title={action}
              onClick={toggleExpanded}
            >
              <span aria-hidden="true">▴</span>
              <span>{action}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function toggleToolFoldFromHeader(
  event: MouseEvent,
  toggleExpanded: () => void,
) {
  const target = event.target;
  if (
    target instanceof Element
    && target.closest('button, a, input, select, textarea, .chat-path-link, [role="button"], [role="link"]')
  ) {
    return;
  }
  toggleExpanded();
}

/**
 * Name + input for a `tool.call`, exactly as the full tool row derives them.
 *
 * Shared so the Simple-view chip really is a miniature of the detailed row: it
 * needs `pickMergedToolInput` (which prefers the result's complete args when a
 * streamed call arrived without input) rather than the raw payload, or a tool
 * like TodoWrite renders as a wall of JSON.
 */
function deriveToolCallDisplay(event: TimelineEvent): { toolName: string; toolInput: string } {
  const toolName = String(event.payload.tool ?? 'tool');
  const callDetail = event.payload._callDetail ?? event.payload.detail;
  const resultDetail = event.payload._resultDetail;
  const callPayloadInput = Object.prototype.hasOwnProperty.call(event.payload, '_callPayloadInput')
    ? event.payload._callPayloadInput
    : event.payload.input;
  // Fall back to result detail for input — transport SDK tool.call may arrive without input.
  const callInput = summarizeToolInputEntry(callPayloadInput, callDetail, toolName);
  const resultInput = summarizeToolInputEntry((resultDetail as any)?.input, resultDetail, toolName);
  return { toolName, toolInput: pickMergedToolInput(toolName, callInput, resultInput) };
}

function extractFileChangeCountMeta(event: TimelineEvent): {
  correlationIds: string[];
  sourceKey: string;
  failed: boolean;
} {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const batch = getFileChangeBatch(event);
  const ids = new Set<string>();
  const addId = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) ids.add(val.trim());
  };
  addId(payload.toolCallId);
  if (Array.isArray(batch?.sourceToolCallIds)) {
    for (const id of batch.sourceToolCallIds) addId(id);
  }
  if (Array.isArray(batch?.patches)) {
    for (const patch of batch.patches) addId(patch?.toolCallId);
  }
  const sourceKey = typeof batch?.sourceEventId === 'string' && batch.sourceEventId.trim()
    ? `src:${batch.sourceEventId.trim()}`
    : '';
  const failed = Boolean(payload.error || payload._toolFailed === true);
  return { correlationIds: [...ids], sourceKey, failed };
}

export function getToolActivityCounts(events: TimelineEvent[]) {
  const unmergedCallsById = new Map<string, number>();
  const countedToolCallIds = new Set<string>();
  const countedFileSources = new Set<string>();
  const entries: Array<{ completed: boolean; failed: boolean }> = [];

  for (const event of events) {
    if (event.type === 'file.change') {
      const { correlationIds, sourceKey, failed } = extractFileChangeCountMeta(event);
      let matchedAnyExisting = false;
      for (const id of correlationIds) {
        if (unmergedCallsById.has(id)) {
          const callIdx = unmergedCallsById.get(id)!;
          unmergedCallsById.delete(id);
          entries[callIdx] = { completed: true, failed: entries[callIdx].failed || failed };
          matchedAnyExisting = true;
        } else if (countedToolCallIds.has(id)) {
          matchedAnyExisting = true;
        }
      }
      if (sourceKey && countedFileSources.has(sourceKey)) {
        matchedAnyExisting = true;
      }
      for (const id of correlationIds) countedToolCallIds.add(id);
      if (sourceKey) countedFileSources.add(sourceKey);
      if (!matchedAnyExisting) {
        entries.push({ completed: true, failed });
      }
      continue;
    }

    const callId = typeof event.payload.toolCallId === 'string' && event.payload.toolCallId.trim()
      ? event.payload.toolCallId.trim()
      : '';
    const isResult = event.type === 'tool.result';
    const isCompleted = isResult || event.payload._merged === true;
    const isFailed = isCompleted && Boolean(event.payload.error || event.payload._toolFailed === true);

    if (isResult) {
      if (callId && unmergedCallsById.has(callId)) {
        const callIdx = unmergedCallsById.get(callId)!;
        unmergedCallsById.delete(callId);
        entries[callIdx] = { completed: true, failed: entries[callIdx].failed || isFailed };
        countedToolCallIds.add(callId);
        continue;
      }
      if (callId) countedToolCallIds.add(callId);
      entries.push({ completed: true, failed: isFailed });
      continue;
    }

    const idx = entries.length;
    entries.push({ completed: isCompleted, failed: isFailed });
    if (callId) {
      countedToolCallIds.add(callId);
      if (!isCompleted && !unmergedCallsById.has(callId)) {
        unmergedCallsById.set(callId, idx);
      }
    }
  }

  let completed = 0;
  let failed = 0;
  let running = 0;
  for (const entry of entries) {
    if (!entry.completed) {
      running++;
    } else if (entry.failed) {
      failed++;
    } else {
      completed++;
    }
  }
  return {
    total: entries.length,
    completed,
    failed,
    running,
  };
}

/**
 * What the newest tool in the group is doing, for the Simple-view chip.
 *
 * The counters alone answer "how many", not "what is it stuck on" — which is
 * the question during a long wait. A running tool reports live elapsed time; a
 * finished one reports how long it took.
 */
function getLastToolActivity(events: TimelineEvent[], nowMs: number): {
  startedAt: number | null;
  running: boolean;
  failed: boolean;
  durationMs: number | null;
  toolName: string;
  toolInput: string;
  /** Untruncated output of the finished call — null while it is still running. */
  toolOutput: string | null;
  /** Failure text when the call ended in an error. */
  toolError: string | null;
} | null {
  // Walk back to the newest `tool.call`. The last event in a group is often a
  // standalone `tool.result` (its call fell outside the merge window), and a
  // result carries no tool name and no start time — reading it directly is why
  // the chip showed a bare input dump with no name and no duration.
  let index = events.length - 1;
  while (index >= 0 && events[index].type !== 'tool.call') index -= 1;
  if (index < 0) return null;
  const call = events[index];

  const { toolName, toolInput } = deriveToolCallDisplay(call);

  const startedAt = typeof call.ts === 'number' && Number.isFinite(call.ts) ? call.ts : null;
  // Merging is what pairs a call with its result, so a merged event is finished
  // and carries the result's timestamp; anything unmerged is still in flight.
  // (An explicit "look for a trailing result" branch was tried here and removed:
  // the merge window scans forward by array position, so a result adjacent to
  // its call always merges, and no test could reach the branch.)
  const finishedAt = typeof call.payload._resultTs === 'number' ? call.payload._resultTs : null;
  const running = call.payload._merged !== true;

  let durationMs: number | null = null;
  if (startedAt !== null) {
    // Clock skew or a rehydrated event can put the start in the future; clamp
    // rather than render a negative age.
    if (running) durationMs = Math.max(0, nowMs - startedAt);
    else if (finishedAt !== null) durationMs = Math.max(0, finishedAt - startedAt);
  }

  // The hover peek shows the real result, so read the untruncated output the
  // merge step stashed rather than the one-line chip preview. `_output` is the
  // already-formatted string; fall back to the raw payload for events that were
  // merged before it existed (or whose output only became non-empty later).
  const failed = call.payload._toolFailed === true || Boolean(call.payload.error);
  const toolError = failed
    ? String(call.payload._toolError ?? call.payload.error ?? '') || null
    : null;
  const toolOutput = running
    ? null
    : (typeof call.payload._output === 'string' && call.payload._output)
      || formatToolOutputPreview(call.payload._resultPayloadOutput)
      || null;

  return { startedAt, running, failed, durationMs, toolName, toolInput, toolOutput, toolError };
}

let toolPeekIdCounter = 0;

/**
 * Hover peek for the Simple-view tool chip: the last full command and the
 * output it produced. Portalled to `document.body` because the chat scroller
 * clips overflow, so it is positioned from the chip's viewport rect. That rect
 * goes stale the moment anything scrolls, so the owner re-measures it on scroll
 * and resize — with a pointer the chip slides out from under the cursor and
 * `mouseleave` closes the panel anyway, but a keyboard-focused peek has no such
 * escape hatch and would otherwise sit stranded mid-screen.
 */
function ToolActivityPeek({
  anchor,
  peekId,
  toolName,
  command,
  output,
  error,
  running,
  failed,
  duration,
  startedAt,
  visible = true,
  startTime,
  chatContainerRect,
  chatFontSize,
  chatFontFamily,
}: {
  anchor: DOMRect;
  peekId: string;
  toolName: string;
  command: string;
  output: string | null;
  error: string | null;
  running: boolean;
  failed: boolean;
  duration: string | null;
  startedAt?: number | null;
  visible?: boolean;
  startTime?: string | null;
  chatContainerRect?: DOMRect | null;
  chatFontSize?: string;
  chatFontFamily?: string;
}) {
  const { t } = useTranslation();
  if (typeof document === 'undefined') return null;

  const margin = 8;
  const BASE_WIDTH = 560;

  const viewportWidth = (typeof window !== 'undefined' && window.innerWidth > 0)
    ? window.innerWidth
    : 1024;
  const hasContainer = Boolean(chatContainerRect && chatContainerRect.width > 0);
  const containerLeft = hasContainer ? chatContainerRect!.left : 0;
  const containerRight = hasContainer ? chatContainerRect!.right : viewportWidth;
  const containerWidth = hasContainer ? chatContainerRect!.width : viewportWidth;

  const minLeft = Math.max(margin, containerLeft + margin);
  const maxRight = Math.min(viewportWidth - margin, containerRight - margin);
  const maxAvailableWidth = Math.max(0, maxRight - minLeft);

  const targetWidth = Math.round(containerWidth * 0.6);
  // When chat container is narrow or 60% of chat width is less than base 560px,
  // adapt to full available width (leaving safe margins); otherwise use >=60% of chat width.
  const computedWidth = targetWidth < BASE_WIDTH
    ? maxAvailableWidth
    : Math.min(targetWidth, maxAvailableWidth);

  const minWidth = Math.min(280, maxAvailableWidth);
  const width = Math.min(maxAvailableWidth, Math.max(minWidth, computedWidth));

  const maxLeft = maxRight - width;
  const left = Math.min(
    Math.max(minLeft, anchor.left),
    Math.max(minLeft, maxLeft),
  );

  // Prefer above the chip (the chip sits under the reply text, so upward keeps
  // the message readable); flip below only when there is not enough room.
  const spaceAbove = anchor.top;
  const viewportHeight = (typeof window !== 'undefined' && window.innerHeight > 0)
    ? window.innerHeight
    : 768;
  const spaceBelow = viewportHeight - anchor.bottom;
  const placeBelow = spaceAbove < 280 && spaceBelow > spaceAbove;
  const availableSpace = (placeBelow ? spaceBelow : anchor.top) - margin * 2;
  if (availableSpace <= 0) return null;
  const maxHeight = availableSpace;
  const position = placeBelow
    ? { top: `${anchor.bottom + margin}px` }
    : { bottom: `${viewportHeight - anchor.top + margin}px` };

  const status = running
    ? t('chat.tool_peek_running')
    : failed
      ? t('chat.tool_peek_failed')
      : t('chat.tool_peek_done');

  return createPortal((
    <div
      id={peekId}
      class={`chat-tool-peek${running ? ' is-running' : ''}${failed ? ' is-failed' : ''}`}
      style={{ left: `${left}px`, width: `${width}px`, maxHeight: `${maxHeight}px`, ...position, [CHAT_FONT_SIZE_VAR]: chatFontSize, [CHAT_FONT_FAMILY_VAR]: chatFontFamily }}
      role="tooltip"
    >
      <div class="chat-tool-peek-frame" aria-hidden="true" />
      <div class="chat-tool-peek-head">
        <span class="chat-tool-peek-dot" aria-hidden="true" />
        <span class="chat-tool-peek-tool">{toolName}</span>
        <span class="chat-tool-peek-status">{status}</span>
        {startTime && <span class="chat-tool-peek-start-time">{startTime}</span>}
        {running && startedAt != null ? (
          <LiveToolActivityDuration
            startedAt={startedAt}
            fallbackDurationMs={null}
            running
            visible={visible}
            className="chat-tool-peek-duration"
          />
        ) : (
          duration && <span class="chat-tool-peek-duration">{duration}</span>
        )}
      </div>
      <div class="chat-tool-peek-body">
        <div class="chat-tool-peek-section">
          <span class="chat-tool-peek-label">{t('chat.tool_peek_command')}</span>
          <pre class="chat-tool-peek-pre">{command || t('chat.tool_peek_empty')}</pre>
        </div>
        <div class="chat-tool-peek-section">
          <span class="chat-tool-peek-label">{t('chat.tool_peek_output')}</span>
          {running ? (
            <div class="chat-tool-peek-pending">
              <span class="chat-tool-peek-pending-bar" aria-hidden="true" />
              {t('chat.tool_peek_waiting')}
            </div>
          ) : (
            <pre class={`chat-tool-peek-pre${failed ? ' is-failed' : ''}`}>
              {error || output || t('chat.tool_peek_empty')}
            </pre>
          )}
        </div>
      </div>
    </div>
  ), document.body);
}

/** Isolated 1Hz elapsed-time leaf so running tool timers never re-render ToolActivitySummary. */
function LiveToolActivityDuration({
  startedAt,
  fallbackDurationMs,
  running,
  visible,
  className,
  ariaHidden,
}: {
  startedAt: number | null;
  fallbackDurationMs: number | null;
  running: boolean;
  visible: boolean;
  className: string;
  ariaHidden?: boolean;
}) {
  const nowMs = useNowTicker(visible && running);
  const durationMs = running && startedAt !== null
    ? Math.max(0, nowMs - startedAt)
    : fallbackDurationMs;
  if (durationMs === null) return null;
  const text = formatToolDuration(durationMs);
  const width = running
    ? (className.includes('chat-tool-duration')
        ? getContainedDurationWidth(text.length, 7, 'ch', 1.1)
        : getContainedDurationWidth(text.length, 7, 'em', 0.8))
    : undefined;
  return (
    <span
      class={`${className}${running ? ' is-running' : ''}`}
      style={width ? { width } : undefined}
      {...(ariaHidden ? { 'aria-hidden': 'true' } : {})}
    >{text}</span>
  );
}

let toolActivitySummaryRenderProbe: (() => void) | null = null;
/** Test-only hook for asserting ToolActivitySummary does not re-render on 1Hz timer ticks. */
export function __setToolActivitySummaryRenderProbeForTests(probe: (() => void) | null): void {
  toolActivitySummaryRenderProbe = probe;
}

/** One-line live tool telemetry for Simple view; expands details on demand. */
function ToolActivitySummary({
  locateKey,
  events,
  visible = true,
  nonDeveloperMode = false,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  serverId,
  externalRelayOrigin,
  chatFontSize,
  chatFontFamily,
}: {
  locateKey?: string;
  events: TimelineEvent[];
  visible?: boolean;
  nonDeveloperMode?: boolean;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  serverId?: string;
  externalRelayOrigin?: string | null;
  chatFontSize?: string;
  chatFontFamily?: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = resolveI18nLocale(i18n);
  toolActivitySummaryRenderProbe?.();
  const [expanded, setExpanded] = useState(false);
  // Anchor rect, not a boolean: the peek is portalled out of the scroller, so it
  // needs the chip's viewport position. Re-measured on every open so scrolling
  // between hovers cannot leave it stranded.
  const [peekAnchor, setPeekAnchor] = useState<DOMRect | null>(null);
  const [chatContainerRect, setChatContainerRect] = useState<DOMRect | null>(null);
  // The element the peek is anchored to, kept so scroll/resize can re-measure it
  // rather than leaving the panel at a rect that is now wrong.
  const peekTriggerRef = useRef<HTMLElement | null>(null);
  // Stable per-instance id for `aria-describedby`. A plain counter rather than
  // `useId` so this does not depend on the Preact hooks version.
  const peekIdRef = useRef<string | null>(null);
  if (peekIdRef.current === null) peekIdRef.current = `chat-tool-peek-${++toolPeekIdCounter}`;
  const peekId = peekIdRef.current;
  const counts = getToolActivityCounts(events);
  // Keep 1Hz elapsed ticking isolated inside <LiveToolActivityDuration /> so
  // the summary card, stats, and sibling role="status" node never re-render at 1Hz.
  const last = getLastToolActivity(events, Date.now());
  // A completed group stops its elapsed ticker. Calendar labels must still
  // use the current day whenever rendering again (e.g. opening a peek tomorrow).
  const lastStartTime = last?.startedAt != null ? formatChatDateTime(last.startedAt, Date.now(), locale) : null;
  const lastDuration = last && !last.running && last.durationMs != null ? formatToolDuration(last.durationMs) : null;
  // Same one-line preview the full row shows, so this reads as a miniature of it
  // rather than a different rendering of the same data.
  const lastInput = last ? splitToolFoldPreview(toolFoldDisplayText(last.toolInput, false)).firstLine : null;
  const summary = t('chat.tool_activity_summary', counts);
  const action = expanded
    ? t('chat.tool_activity_collapse')
    : t('chat.tool_activity_expand');
  const openPeek = (element: HTMLElement | null) => {
    if (!last || !element) return;
    peekTriggerRef.current = element;
    setPeekAnchor(element.getBoundingClientRect());
    const container = (element.closest('.chat-view') ?? element.closest('.chat-view-wrap')) as HTMLElement | null;
    setChatContainerRect(container ? container.getBoundingClientRect() : null);
  };
  const closePeek = () => {
    peekTriggerRef.current = null;
    setPeekAnchor(null);
    setChatContainerRect(null);
  };
  // Pointer only. Touch clients report no hover, and opening the peek on a tap
  // would fight the expand toggle. Keyboard focus deliberately does NOT go
  // through this gate: a no-hover device can still have a keyboard, and gating
  // focus on hover capability made the panel unreachable for those users.
  const openPeekFromPointer = (element: HTMLElement | null) => {
    if (isHoverPreviewSuppressed()) return;
    if (typeof window !== 'undefined' && window.matchMedia
      && !window.matchMedia('(hover: hover)').matches) return;
    openPeek(element);
  };

  useEffect(() => onHoverPreviewSuppressed(closePeek), []);

  useEffect(() => {
    if (!nonDeveloperMode) return;
    setExpanded(false);
    closePeek();
  }, [nonDeveloperMode]);

  // The anchor is a viewport rect and the panel is `position: fixed`, so any
  // scroll invalidates it. Re-measure instead of drifting; drop the peek if the
  // chip has left the viewport entirely.
  useEffect(() => {
    if (!peekAnchor) return;
    const sync = () => {
      const element = peekTriggerRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      const offscreen = rect.bottom < 0 || rect.top > window.innerHeight
        || rect.right < 0 || rect.left > window.innerWidth;
      if (offscreen) { closePeek(); return; }
      setPeekAnchor(rect);
      const container = (element.closest('.chat-view') ?? element.closest('.chat-view-wrap')) as HTMLElement | null;
      setChatContainerRect(container ? container.getBoundingClientRect() : null);
    };
    // Capture phase so nested scrollers (the chat list itself) are observed too;
    // `scroll` does not bubble.
    window.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!peekAnchor]);

  if (counts.total === 0) return null;

  const chipStatusClass = `${counts.running > 0 ? ' is-running' : ''}${counts.failed > 0 ? ' has-error' : ''}`;
  const chipSummaryContent = (
    <>
      <span class="chat-tool-activity-core" aria-hidden="true" />
      <span class="chat-tool-activity-label">{t('chat.tool_activity_label')}</span>
      <span class="chat-tool-activity-total" aria-hidden="true">{counts.total}</span>
      <span class="chat-tool-activity-stats" aria-hidden="true">
        <span class="chat-tool-activity-stat is-complete">✓{counts.completed}</span>
        {counts.running > 0 && <span class="chat-tool-activity-stat is-running">●{counts.running}</span>}
        {counts.failed > 0 && <span class="chat-tool-activity-stat is-failed">×{counts.failed}</span>}
      </span>
      {/* A miniature tool call: which tool, and what it was called with. Shown
          on every client — "what is it doing" is the question during a wait
          regardless of screen size; the chip goes full width and this ellipses
          rather than being dropped. */}
      {last && (
        // No `title` on this span: the hover peek supersedes it, and a native
        // tooltip would render on top of the panel.
        <span class="chat-tool-activity-last" aria-hidden="true">
          <span class="chat-tool-activity-last-name">{last.toolName}</span>
          {lastInput && <span class="chat-tool-activity-last-input">{lastInput}</span>}
        </span>
      )}
      {lastStartTime && <span class="chat-tool-activity-start-time" aria-hidden="true">{lastStartTime}</span>}
      {last && (last.durationMs !== null || (last.running && last.startedAt !== null)) && (
        <LiveToolActivityDuration
          startedAt={last.startedAt}
          fallbackDurationMs={last.durationMs}
          running={last.running}
          visible={visible}
          className="chat-tool-activity-time"
          ariaHidden
        />
      )}
      <span class="chat-tool-activity-rail" aria-hidden="true">
        {counts.completed > 0 && (
          <span class="chat-tool-activity-segment is-complete" style={{ flexGrow: counts.completed }} />
        )}
        {counts.running > 0 && (
          <span class="chat-tool-activity-segment is-running" style={{ flexGrow: counts.running }} />
        )}
        {counts.failed > 0 && (
          <span class="chat-tool-activity-segment is-failed" style={{ flexGrow: counts.failed }} />
        )}
      </span>
    </>
  );

  if (nonDeveloperMode) {
    const nonDevText = counts.running > 0
      ? t('chat.tool_activity_nondev_running', { count: counts.total })
      : t('chat.tool_activity_nondev_done', { count: counts.total });
    const nonDevAriaLabel = last
      ? `${summary} — ${last.toolName}${lastInput ? `: ${lastInput}` : ''}`
      : nonDevText;
    return (
      <div class="chat-tool-activity-wrap is-nondev" data-event-id={locateKey}>
        <div
          class={`chat-tool-activity chat-tool-activity-nondev${chipStatusClass}`}
          data-testid="chat-tool-nondev-summary"
          role="status"
          aria-live="polite"
          aria-label={nonDevAriaLabel}
        >
          {chipSummaryContent}
        </div>
      </div>
    );
  }

  return (
    <div class={`chat-tool-activity-wrap${expanded ? ' is-expanded' : ''}`} data-event-id={locateKey}>
      <button
        type="button"
        class={`chat-tool-activity${chipStatusClass}`}
        aria-expanded={expanded}
        aria-label={`${summary}. ${action}`}
        {...(peekAnchor && last ? { 'aria-describedby': peekId } : {})}
        onMouseEnter={(e) => openPeekFromPointer(e.currentTarget as HTMLElement)}
        onMouseMove={(e) => { if (!peekAnchor) openPeekFromPointer(e.currentTarget as HTMLElement); }}
        onMouseLeave={closePeek}
        onFocus={(e) => openPeek(e.currentTarget as HTMLElement)}
        onBlur={closePeek}
        onClick={() => { closePeek(); setExpanded((value) => !value); }}
      >
        {chipSummaryContent}
        <span class="chat-tool-activity-chevron" aria-hidden="true">⌄</span>
      </button>
      {peekAnchor && last && (
        <ToolActivityPeek
          anchor={peekAnchor}
          peekId={peekId}
          toolName={last.toolName}
          command={last.toolInput}
          output={last.toolOutput}
          error={last.toolError}
          running={last.running}
          failed={last.failed}
          startTime={lastStartTime}
          duration={lastDuration}
          startedAt={last.startedAt}
          visible={visible}
          chatContainerRect={chatContainerRect}
          chatFontSize={chatFontSize}
          chatFontFamily={chatFontFamily}
        />
      )}
      <span class="chat-tool-activity-live" role="status" aria-live="polite" aria-atomic="true">{summary}</span>
      {expanded && (
        <>
          <div class="chat-tool-activity-details">
            {events.map((event) => (
              <ChatEvent
                key={event.eventId}
                event={event}
                onPathClick={onPathClick}
                onCloudDocClick={onCloudDocClick}
                onRemoteDesktopClick={onRemoteDesktopClick}
                onRemoteDesktopQuote={onRemoteDesktopQuote}
                onUrlClick={onUrlClick}
                onDownload={onDownload}
                onHtmlPreview={onHtmlPreview}
                onImagePreview={onImagePreview}
                onOpenLocalWebPreview={onOpenLocalWebPreview}
                serverId={serverId}
                externalRelayOrigin={externalRelayOrigin}
                showTime
              />
            ))}
          </div>
          <button
            type="button"
            class="chat-tool-activity chat-tool-activity-collapse-footer"
            data-copy-ignore="true"
            aria-expanded={expanded}
            aria-label={action}
            title={action}
            onClick={() => { closePeek(); setExpanded(false); }}
          >
            <span class="chat-tool-activity-core" aria-hidden="true" />
            <span class="chat-tool-activity-label">{t('chat.tool_activity_label')}</span>
            <span class="chat-tool-activity-collapse-label">{action}</span>
            <span class="chat-tool-activity-collapse-chevron" aria-hidden="true">⌃</span>
          </button>
        </>
      )}
    </div>
  );
}

/** Collapsible group of consecutive tool events. Shows first and last, folds middle. */
function ToolCallGroup({
  locateKey,
  events,
  visible = true,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  serverId,
  externalRelayOrigin,
}: {
  locateKey?: string;
  events: TimelineEvent[];
  visible?: boolean;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  serverId?: string;
  externalRelayOrigin?: string | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const first = events[0];
  const last = events.length > 1 ? events[events.length - 1] : null;
  const middle = events.slice(1, last ? -1 : undefined);

  // Defensive: an empty consolidated group would crash ChatEvent on
  // `event.type` and take the whole session pane down with it.
  if (!first) return null;

  return (
    <div class="chat-tool-group" data-event-id={locateKey}>
      <ChatEvent event={first} visible={visible} onPathClick={onPathClick} onCloudDocClick={onCloudDocClick} onRemoteDesktopClick={onRemoteDesktopClick} onRemoteDesktopQuote={onRemoteDesktopQuote} onUrlClick={onUrlClick} onDownload={onDownload} onHtmlPreview={onHtmlPreview} onImagePreview={onImagePreview} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={externalRelayOrigin} />
      <div class="chat-tool-group-indent">
        {middle.length > 0 && (
          expanded ? (
            middle.map((ev) => <ChatEvent key={ev.eventId} event={ev} visible={visible} onPathClick={onPathClick} onCloudDocClick={onCloudDocClick} onRemoteDesktopClick={onRemoteDesktopClick} onRemoteDesktopQuote={onRemoteDesktopQuote} onUrlClick={onUrlClick} onDownload={onDownload} onHtmlPreview={onHtmlPreview} onImagePreview={onImagePreview} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={externalRelayOrigin} />)
          ) : (
            <button type="button" class="chat-tool-fold-btn" data-copy-ignore="true" onClick={() => setExpanded(true)}>
              {t('chat.tool_group_more', { count: middle.length })}
            </button>
          )
        )}
        {last && <ChatEvent event={last} visible={visible} onPathClick={onPathClick} onCloudDocClick={onCloudDocClick} onRemoteDesktopClick={onRemoteDesktopClick} onRemoteDesktopQuote={onRemoteDesktopQuote} onUrlClick={onUrlClick} onDownload={onDownload} onHtmlPreview={onHtmlPreview} onImagePreview={onImagePreview} onOpenLocalWebPreview={onOpenLocalWebPreview} serverId={serverId} externalRelayOrigin={externalRelayOrigin} showTime />}
        {expanded && middle.length > 0 && (
          <button type="button" class="chat-tool-fold-btn" data-copy-ignore="true" onClick={() => setExpanded(false)}>
            {t('chat.tool_group_collapse')}
          </button>
        )}
      </div>
    </div>
  );
}

// Folded tool rows mount only a bounded preview. The complete stored payload
// is rendered on expansion (and in an explicitly opened hover peek).

const AssistantBlock = memo(function AssistantBlock({
  text,
  automation,
  streaming,
  executionState,
  ts,
  eventId,
  delegationMetadata,
  taskPairNotification,
  taskPairMergedEvents,
  serverId,
  sessions,
  liveAssignmentStatuses,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onCollabJump,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  ttsSpeaking,
  onToggleSpeak,
  providerErrorCode,
  providerErrorAgentId,
  onSignInProvider,
  embeddedDeliverables,
}: AssistantBlockProps) {
  const { t } = useTranslation();
  const status = executionState === SUPERVISION_EXECUTION_STATES.WAITING
    ? { className: 'waiting', glyph: SUPERVISION_HEARTBEAT_GLYPH.WAITING, label: t('chat.execution_status.waiting') }
    : executionState === SUPERVISION_EXECUTION_STATES.NEEDS_INPUT
      ? { className: 'needs-input', glyph: SUPERVISION_HEARTBEAT_GLYPH.NEEDS_INPUT, label: t('chat.execution_status.needs_input') }
      : null;
  const statusOnly = text.length === 0 && status !== null;
  if (taskPairNotification) {
    return <TaskPairEventChip eventId={eventId ?? 'task-pair-notice'} payload={taskPairNotification} timestamp={ts} sessions={sessions} mergedEvents={taskPairMergedEvents} serverId={serverId} />;
  }
  const displayText = parseTimelineDisplayText(text);
  const canSpeak = !statusOnly && !streaming && !!onToggleSpeak && !!eventId && prepareTextForTts(displayText).length > 0;
  return (
    <div
      class={`chat-event chat-assistant${automation ? ' chat-assistant-automation' : ''}${statusOnly ? ' chat-assistant-status-only' : ''}`}
      data-event-id={eventId}
    >
      {text && <ChatMarkdown text={displayText} cacheKey={eventId} streaming={streaming} onPathClick={onPathClick} onCloudDocClick={onCloudDocClick} onRemoteDesktopClick={onRemoteDesktopClick} onRemoteDesktopQuote={onRemoteDesktopQuote} onCollabJump={onCollabJump} onUrlClick={onUrlClick} onDownload={onDownload} onHtmlPreview={onHtmlPreview} onImagePreview={onImagePreview} onOpenLocalWebPreview={onOpenLocalWebPreview} />}
      {providerErrorCode === PROVIDER_ERROR_CODES.AUTH_FAILED && !streaming && providerErrorAgentId && onSignInProvider && (
        <div class="chat-auth-signin-row">
          <button
            type="button"
            class="chat-auth-signin-btn"
            data-testid="chat-auth-signin-btn"
            onClick={(e) => {
              e.stopPropagation();
              onSignInProvider(providerErrorAgentId);
            }}
          >
            {t('provider_auth.sign_in_btn')}
          </button>
        </div>
      )}
      {status && (
        <span
          class={`chat-execution-status-chip ${status.className}`}
          role="status"
          aria-label={status.label}
          title={status.label}
        >
          <span class="chat-execution-status-glyph" aria-hidden="true">{status.glyph}</span>
          {status.label}
        </span>
      )}
      {embeddedDeliverables}
      {!statusOnly && (
        <div class="chat-assistant-footer">
          <DelegationClaimBadge metadata={delegationMetadata} liveAssignmentStatuses={liveAssignmentStatuses} messageTs={ts} />
          <div class="chat-assistant-footer-meta">
            <ChatTime ts={ts} />
            {canSpeak && (
              <button
                type="button"
                class={`chat-tts-btn${ttsSpeaking ? ' is-speaking' : ''}`}
                data-copy-ignore="true"
                aria-label={t(ttsSpeaking ? 'chat.tts_stop' : 'chat.tts_speak')}
                title={t(ttsSpeaking ? 'chat.tts_stop' : 'chat.tts_speak')}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSpeak!(eventId!, displayText);
                }}
              >
                {ttsSpeaking ? (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <rect x="4" y="4" width="8" height="8" rx="1.5" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                  </svg>
                )}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export function AttachmentDownloadButton({
  att,
  copyReference,
  badgePrefix,
  taggedPath,
  serverId,
  onPathClick,
  onHtmlPreview,
  sessionName,
  externalRelayOrigin,
}: {
  att: { id?: string; originalName?: string; size?: number; daemonPath?: string };
  copyReference?: string;
  badgePrefix?: string;
  taggedPath?: string;
  serverId: string;
  onPathClick?: (p: string) => void;
  onHtmlPreview?: (p: string) => void;
  sessionName?: string;
  externalRelayOrigin?: string | null;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const pickingDownloadRef = useRef(false);
  const downloadId = attachmentDownloadId(att.id, att.daemonPath);
  const label = attachmentDisplayName(att.id, att.originalName, att.daemonPath);
  const sizeLabel = att.size ? ` (${(att.size / 1024).toFixed(0)}KB)` : '';
  const fullPathTitle = taggedPath || att.daemonPath;

  const handleError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (isHttpFileRelayDisabledError(err)) setError(t('upload.http_file_relay_disabled'));
    else if (isInsufficientCapacityError(msg)) setError(t('upload.insufficient_capacity'));
    else if (msg.includes('daemon_offline') || msg.includes('503')) setError(t('upload.daemon_offline'));
    else if (isPreviewHandleRefreshableFailure(err, isDirectFileTransferStaleHandleError)) setError(t('upload.download_expired'));
    else setError(t('upload.upload_failed'));
    setTimeout(() => setError(null), 5000);
  };

  return (
    <span
      class={`chat-attachment-row${badgePrefix ? ' chat-path-actions chat-path-actions-badge' : ''}`}
      style={error ? { color: 'var(--light-danger, #ef4444)' } : undefined}
      title={badgePrefix && fullPathTitle ? fullPathTitle : undefined}
    >
      <button
        class="chat-attachment-dl"
        data-copy-text={copyReference || att.daemonPath || label}
        onClick={() => {
          setError(null);
          // Relative source references are still opened in the file browser.
          // Uploaded attachments use their opaque handle on the download route.
          if (!downloadId && att.daemonPath && !isAbsoluteAttachmentPath(att.daemonPath) && onPathClick) {
            onPathClick(att.daemonPath);
            return;
          }
          if (!downloadId) {
            handleError(new Error('invalid_attachment_id'));
            return;
          }
          import('../api.js').then(({ previewAttachment }) => {
            const request = externalRelayOrigin
              ? previewAttachment(serverId, downloadId, sessionName, { externalRelayOrigin })
              : sessionName
                ? previewAttachment(serverId, downloadId, sessionName)
                : previewAttachment(serverId, downloadId);
            request.catch(handleError);
          });
        }}
        title={error || label}
      >
        {error ? (
          `\u{26A0} ${error}`
        ) : badgePrefix ? (
          <span class="chat-path-badge-content">
            <span class="chat-path-badge-icon" data-copy-ignore="true" aria-hidden="true">
              <FileTypeIcon name={label} isDir={false} />
            </span>
            <span class="chat-path-badge-index">{badgePrefix}</span>
            <span class="chat-path-link" title={fullPathTitle || label}>{`${label}${sizeLabel}`}</span>
          </span>
        ) : (
          `\u{1F4CE} ${label}${sizeLabel}`
        )}
      </button>
      <button
        type="button"
        class="chat-attachment-dl-btn"
        data-copy-ignore="true"
        onClick={() => {
          setError(null);
          if (!downloadId) {
            handleError(new Error('invalid_attachment_id'));
            return;
          }
          if (pickingDownloadRef.current) return;
          pickingDownloadRef.current = true;
          // Open save dialog synchronously inside the click gesture before any dynamic import.
          void selectPreviewDownloadDestination(label)
            .finally(() => {
              pickingDownloadRef.current = false;
            })
            .then((destination) =>
              import('../api.js').then(({ downloadAttachmentToCenter }) =>
                externalRelayOrigin
                  ? downloadAttachmentToCenter(
                      serverId,
                      downloadId,
                      label,
                      sessionName,
                      destination,
                      { externalRelayOrigin },
                    )
                  : downloadAttachmentToCenter(serverId, downloadId, label, sessionName, destination),
              ),
            )
            .catch((err) => {
              if (isFileUploadCanceled(err)) return;
              handleError(err);
            });
        }}
        title={t('upload.download_file')}
        aria-label={t('upload.download_file')}
      >
        ⬇
      </button>
      {!downloadId && att.daemonPath && onHtmlPreview && isHtmlPreviewPath(att.daemonPath) && (
        <button
          type="button"
          class="chat-attachment-dl-btn chat-html-preview-btn"
          data-copy-ignore="true"
          onClick={() => {
            setError(null);
            onHtmlPreview(att.daemonPath!);
          }}
          title={t('chat.html_preview', 'Render HTML')}
          aria-label={t('chat.html_preview', 'Render HTML')}
        >
          👁
        </button>
      )}
    </span>
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function supervisionUserPromptLabelKey(payload: Record<string, unknown>): string | null {
  if (payload.automation !== true || typeof payload.automationKind !== 'string') return null;
  const kind = payload.automationKind;
  const known = (SUPERVISION_USER_PROMPT_LABEL_KEYS as Readonly<Record<string, string>>)[kind];
  if (known) return known;
  return kind.startsWith(SUPERVISION_AUTOMATION_KIND_PREFIX)
    ? 'chat.supervision_prompt.generic'
    : null;
}

function SupervisionAutomationPrompt({
  text,
  label,
  automationKind,
  showDetailsLabel,
  hideDetailsLabel,
}: {
  text: string;
  label: string;
  automationKind: string;
  showDetailsLabel: string;
  hideDetailsLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const actionLabel = expanded ? hideDetailsLabel : showDetailsLabel;
  const heartbeat = automationKind === SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND
    || automationKind === SUPERVISION_AUDIT_HEARTBEAT_AUTOMATION_KIND
    || automationKind === SUPERVISION_IMPLEMENTATION_HEARTBEAT_AUTOMATION_KIND
    || automationKind === TASK_PAIR_HEARTBEAT_AUTOMATION_KIND;
  return (
    <div class={`chat-supervision-prompt${heartbeat ? ' is-heartbeat' : ''}`}>
      <button
        type="button"
        class="chat-supervision-prompt-toggle"
        data-copy-ignore="true"
        aria-expanded={expanded}
        aria-label={`${label}: ${actionLabel}`}
        title={actionLabel}
        onClick={() => setExpanded((value) => !value)}
      >
        {heartbeat && <span class="chat-supervision-heartbeat-glyph" aria-hidden="true">{SUPERVISION_HEARTBEAT_GLYPH.ARMED}</span>}
        {label}
      </button>
      {expanded && (
        <pre class="chat-supervision-prompt-details">{text}</pre>
      )}
    </div>
  );
}

function CronRunCard({ run, locale, ts }: { run: CronRunTimelineProjection; locale?: string; ts?: number }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = `cron-run-${run.scheduleId}-${run.executionId ?? 'dispatch'}`.replace(/[^a-zA-Z0-9_-]/gu, '-');
  const formatTime = (value: number | undefined) => value === undefined
    ? t('cron.run_card.not_available')
    : formatChatMediumDateTime(value, locale);
  const completionLabel = run.completionPolicy === CRON_COMPLETION_POLICY.UNTIL_COMPLETE
    ? t('cron.completion_until_complete')
    : t('cron.completion_recurring');
  return (
    <section class="chat-cron-run" aria-label={t('cron.run_card.aria_label', { name: run.name })}>
      <div class="chat-cron-run-header">
        <div class="chat-cron-run-top">
          <span class="chat-cron-run-title-wrap">
            <svg class="chat-cron-run-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" />
              <path d="M8 4.5v3.75l2.5 1.5" />
            </svg>
            <strong class="chat-cron-run-title">{run.name}</strong>
          </span>
          <span class="chat-cron-run-chip is-status">{t('cron.run_card.status_dispatched')}</span>
        </div>
        <div class="chat-cron-run-chips">
          {run.cronExpr && <span class="chat-cron-run-chip is-expr" title={t('cron.run_card.schedule')}>{run.cronExpr}</span>}
          <span class="chat-cron-run-chip is-policy">{completionLabel}</span>
        </div>
      </div>
      <div class="chat-cron-run-next">
        <span class="chat-cron-run-next-label">{t('cron.run_card.next_run')}</span>
        <time class="chat-cron-run-next-time">{formatTime(run.nextRunAt)}</time>
        {run.timezone && <span class="chat-cron-run-timezone">{run.timezone}</span>}
      </div>
      <div class="chat-cron-run-footer">
        <button
          type="button"
          class="chat-cron-run-toggle"
          data-copy-ignore="true"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? t('cron.run_card.hide_details') : t('cron.run_card.show_details')}</span>
          <svg class={`chat-cron-run-chevron${expanded ? ' is-expanded' : ''}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m6 4 4 4-4 4" />
          </svg>
        </button>
        {ts !== undefined && <ChatTime ts={ts} />}
      </div>
      {expanded && (
        <div id={detailsId} class="chat-cron-run-details">
          <div class="chat-cron-run-detail-row">
            <span>{t('cron.run_card.previous_run')}</span>
            <time>{formatTime(run.previousRunAt)}</time>
          </div>
          <div class="chat-cron-run-contract">
            {t('cron.run_card.contract_summary', {
              id: run.contractId,
              version: run.contractVersion,
              count: Object.keys(run.constraints).length,
            })}
          </div>
          <div class="chat-cron-run-task-label">{t('cron.run_card.task_body')}</div>
          <pre class="chat-cron-run-task">{run.taskBody}</pre>
        </div>
      )}
    </section>
  );
}

function PeerAuditRoundChip({
  round,
  outcomeLabel,
}: {
  round: unknown;
  outcomeLabel: string;
}) {
  const { t } = useTranslation();
  if (!isPeerAuditRound(round)) return null;
  const roundAria = t('peerAuditResult.roundAria', { round, outcome: outcomeLabel });
  return (
    <span
      class="peer-audit-round-chip"
      aria-label={roundAria}
      title={roundAria}
    >
      {t('peerAuditResult.roundChip', { round })}
    </span>
  );
}

let toolCallRowRenderProbe: (() => void) | null = null;
/** Test-only hook for asserting expanded ToolCallRow does not re-render on 1Hz timer ticks. */
export function __setToolCallRowRenderProbeForTests(probe: (() => void) | null): void {
  toolCallRowRenderProbe = probe;
}

function ToolCallRow({
  event,
  visible,
  toolName,
  toolInput,
  locale,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
}: {
  event: TimelineEvent;
  visible: boolean;
  toolName: string;
  toolInput: string;
  locale?: string;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
}) {
  const { t } = useTranslation();
  toolCallRowRenderProbe?.();
  const remoteDesktopLabels: ChatRemoteDesktopActionLabels = {
    copy: t('common.copy'),
    copied: t('common.copied'),
    quote: t('common.quote'),
  };
  const callPayloadInput = Object.prototype.hasOwnProperty.call(event.payload, '_callPayloadInput')
    ? event.payload._callPayloadInput
    : event.payload.input;
  const callDetail = event.payload._callDetail ?? event.payload.detail;
  const resultDetail = event.payload._resultDetail;
  const resultPayloadOutput = event.payload._resultPayloadOutput;
  const isMerged = event.payload._merged === true;
  const running = !isMerged;
  const toolFailed = event.payload._toolFailed === true || Boolean(event.payload.error);
  const startTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : null;
  const endTs = typeof event.payload._resultTs === 'number' && Number.isFinite(event.payload._resultTs)
    ? event.payload._resultTs
    : null;
  const fallbackDurationMs = endTs !== null && startTs !== null ? Math.max(0, endTs - startTs) : null;
  const startTimeText = startTs !== null
    ? formatChatDateTime(startTs, Date.now(), locale)
    : null;
  const toolError = toolFailed
    ? (String(event.payload._toolError ?? event.payload.error ?? '') || undefined)
    : undefined;
  const toolOutput = !toolFailed
    ? (event.payload._output
        ? String(event.payload._output)
        : (isMerged
            ? formatToolOutputPreview(resultPayloadOutput)
              ?? formatToolOutputPreview((resultDetail as any)?.output)
              ?? undefined
            : undefined))
    : undefined;
  const previewText = toolError ? `error: ${toolError}` : toolOutput;

  return (
    <ToolBlockFold>
      {(expanded, toggleExpanded, action) => {
        const { firstLine: toolInputFirstLine, remainingLines: toolInputRemainingLines } = splitToolFoldPreview(toolFoldDisplayText(toolInput, expanded));
        return (
          <>
            <div
              class="chat-event chat-tool chat-tool-command-row chat-tool-fold-header"
              onClick={(clickEvent) => toggleToolFoldFromHeader(clickEvent, toggleExpanded)}
            >
              <button
                type="button"
                class="chat-tool-block-toggle"
                data-copy-ignore="true"
                aria-expanded={expanded}
                aria-label={action}
                title={action}
                onClick={toggleExpanded}
              >
                <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
              </button>
              <span class="chat-tool-name">{toolName}</span>
              {toolInputFirstLine && <span class="chat-tool-input">{' '}{splitPathsAndUrls(toolInputFirstLine, onPathClick, onUrlClick, onDownload, onHtmlPreview, onImagePreview, t('upload.download_file'), t('chat.html_preview', 'Render HTML'), onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, remoteDesktopLabels)}</span>}
              <span class="chat-tool-meta">
                {running ? (
                  <span
                    class="chat-tool-state is-running"
                    role="status"
                    aria-label={t('chat.tool_peek_running')}
                    title={t('chat.tool_peek_running')}
                  >
                    <span class="chat-tool-state-dot" aria-hidden="true" />
                    <span>{t('chat.tool_peek_running')}</span>
                  </span>
                ) : (
                  <span
                    class={`chat-tool-state${toolFailed ? ' is-failed' : ' is-complete'}`}
                    aria-label={toolFailed ? t('chat.tool_peek_failed') : t('chat.tool_peek_done')}
                    title={toolFailed ? t('chat.tool_peek_failed') : t('chat.tool_peek_done')}
                  >
                    {toolFailed ? '×' : '✓'}
                  </span>
                )}
                {startTs !== null && (
                  <LiveToolActivityDuration
                    startedAt={startTs}
                    fallbackDurationMs={fallbackDurationMs}
                    running={running}
                    visible={visible}
                    className="chat-tool-duration"
                  />
                )}
                {startTimeText !== null && <span class="chat-bubble-time" style={{ display: 'inline', margin: 0 }}>{startTimeText}</span>}
              </span>
            </div>
            {toolInputRemainingLines !== null && (
              <div class="chat-event chat-tool chat-tool-fold-continuation">
                <span class="chat-tool-input">{splitPathsAndUrls(toolInputRemainingLines, onPathClick, onUrlClick, onDownload, onHtmlPreview, onImagePreview, t('upload.download_file'), t('chat.html_preview', 'Render HTML'), onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, remoteDesktopLabels)}</span>
              </div>
            )}
            {previewText && (
              <div class="chat-event chat-tool chat-tool-result-preview">
                <span class={toolError ? 'chat-tool-error' : 'chat-tool-output'}>
                  {splitPathsAndUrls(toolFoldDisplayText(previewText, expanded), onPathClick, onUrlClick, onDownload, onHtmlPreview, onImagePreview, t('upload.download_file'), t('chat.html_preview', 'Render HTML'), onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, remoteDesktopLabels)}
                </span>
              </div>
            )}
            {expanded && (
              <MergedToolDetailPanel
                toolName={toolName}
                callDetail={callDetail}
                resultDetail={resultDetail}
                callPayloadInput={callPayloadInput}
                resultPayloadOutput={resultPayloadOutput}
              />
            )}
          </>
        );
      }}
    </ToolBlockFold>
  );
}

const ChatEvent = memo(function ChatEvent({
  event,
  visible = true,
  sessionName,
  sessions,
  taskPairMergedEvents,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onCollabJump,
  onUrlClick,
  onFileChangeOpen,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  serverId,
  externalRelayOrigin,
  accountUserId,
  accountReady = true,
  sharedSession = false,
  onResendFailed,
  showTime,
  isPendingAskQuestion,
  answeredText,
  onAskAnswer,
  embeddedDeliverables,
}: {
  event: TimelineEvent;
  visible?: boolean;
  sessionName?: string;
  sessions?: readonly { name: string; activeModel?: string | null; requestedModel?: string | null; effort?: string | null }[];
  taskPairMergedEvents?: readonly TaskPairMergedEventEntry[];
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  onFileChangeOpen?: (path: string, preferDiff?: boolean) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  serverId?: string;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  accountReady?: boolean;
  sharedSession?: boolean;
  onResendFailed?: (commandId: string, text: string) => void;
  showTime?: boolean;
  isPendingAskQuestion?: boolean;
  answeredText?: string;
  onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
  embeddedDeliverables?: ComponentChildren;
}) {
  const { t, i18n } = useTranslation();
  const locale = resolveI18nLocale(i18n);
  const remoteDesktopLabels: ChatRemoteDesktopActionLabels = {
    copy: t('common.copy'),
    copied: t('common.copied'),
    quote: t('common.quote'),
  };
  switch (event.type) {
    case 'user.message': {
      const rawUserText = String(event.payload.text ?? '');
      // Only the human's own input sits on the right; agent deliveries and
      // daemon injections are incoming messages and sit on the left.
      const origin = classifyUserMessageOrigin(event.payload);
      const originClass = ` chat-user-origin-${origin}`;
      const cronRun = event.source === 'daemon' && event.confidence === 'high'
        ? readCronRunTimelineProjection(event.payload[CRON_RUN_TIMELINE.PAYLOAD_KEY])
        : undefined;
      if (cronRun) {
        return (
          <div class={`chat-event chat-user chat-user-cron-run${originClass}`} data-event-id={event.eventId} data-message-origin={origin}>
            <CronRunCard run={cronRun} locale={locale} ts={event.ts} />
            {embeddedDeliverables}
          </div>
        );
      }
      const supervisionPromptLabelKey = supervisionUserPromptLabelKey(event.payload);
      if (supervisionPromptLabelKey) {
        return (
          <div class={`chat-event chat-user chat-user-supervision-prompt${originClass}`} data-event-id={event.eventId} data-message-origin={origin}>
            <SupervisionAutomationPrompt
              text={rawUserText}
              label={t(supervisionPromptLabelKey)}
              automationKind={String(event.payload.automationKind)}
              showDetailsLabel={t('chat.supervision_prompt.show_details')}
              hideDetailsLabel={t('chat.supervision_prompt.hide_details')}
            />
            {embeddedDeliverables}
          </div>
        );
      }
      const collabMessage = parseCollabInboundMessage(rawUserText);
      if (collabMessage) {
        return (
          <div class={`chat-event chat-user chat-user-collab${originClass}`} data-event-id={event.eventId} data-message-origin={origin}>
            <CollabMessageCard
              message={collabMessage}
              eventId={event.eventId}
              ts={showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0 ? event.ts : undefined}
              visible={visible}
              onCollabJump={onCollabJump}
              onPathClick={onPathClick}
              onCloudDocClick={onCloudDocClick}
              onRemoteDesktopClick={onRemoteDesktopClick}
              onRemoteDesktopQuote={onRemoteDesktopQuote}
              onUrlClick={onUrlClick}
              onDownload={onDownload}
              onHtmlPreview={onHtmlPreview}
              onImagePreview={onImagePreview}
              onOpenLocalWebPreview={onOpenLocalWebPreview}
            />
            {embeddedDeliverables}
          </div>
        );
      }
      const quickCollabInbound = parseQuickCollabInboundMessage(rawUserText);
      if (quickCollabInbound) {
        return (
          <div class={`chat-event chat-user chat-user-collab chat-user-quick-collab-inbound${originClass}`} data-event-id={event.eventId} data-message-origin={origin}>
            <QuickCollabInboundCard
              message={quickCollabInbound}
              eventId={event.eventId}
              ts={showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0 ? event.ts : undefined}
              visible={visible}
              onCollabJump={onCollabJump}
              onPathClick={onPathClick}
              onCloudDocClick={onCloudDocClick}
              onRemoteDesktopClick={onRemoteDesktopClick}
              onRemoteDesktopQuote={onRemoteDesktopQuote}
              onUrlClick={onUrlClick}
              onDownload={onDownload}
              onHtmlPreview={onHtmlPreview}
              onImagePreview={onImagePreview}
              onOpenLocalWebPreview={onOpenLocalWebPreview}
            />
            {embeddedDeliverables}
          </div>
        );
      }
      const isHumanUser = origin === CHAT_MESSAGE_ORIGINS.USER;
      // Defer parseTimelineDisplayText for human messages until after raw quote
      // boundaries are split so literal `\n` / `\r\n` inside quotes cannot split
      // quote-only messages or spill into the user's reply body.
      let userText = isHumanUser ? rawUserText : parseTimelineDisplayText(rawUserText);
      const attachments = event.payload.attachments as Array<{ id?: string; originalName?: string; mime?: string; size?: number; daemonPath?: string }> | undefined;
      // Move the original reference to the badge's copy text when the badge
      // replaces it in the visible message.
      const attachmentBadges = serverId ? attachments?.flatMap((att) => {
        if (att.daemonPath && onImagePreview && isLocalChatPath(att.daemonPath) && isImagePreviewPath(att.daemonPath)) {
          const path = escapeRegExp(att.daemonPath);
          if (new RegExp(`#\\d+:\\(${path}\\)`).test(userText)) {
            // Leave tagged image references in userText so UserMessageText
            // hoists them as ChatLocalImagePreview thumbnails instead of a
            // text-only AttachmentDownloadButton.
            return [];
          }
        }
        const refs = new Set<string>();
        let badgePrefix: string | undefined;
        let taggedPath: string | undefined;
        if (att.daemonPath) {
          const path = escapeRegExp(att.daemonPath);
          userText = userText.replace(new RegExp(`#(\\d+):\\(${path}\\)|@${path}(?=\\s|$|[,;!?)])`, 'g'), (ref, tagIdx?: string) => {
            refs.add(ref);
            if (tagIdx && !badgePrefix) {
              badgePrefix = `#${tagIdx}`;
              taggedPath = att.daemonPath;
            }
            return '';
          }).trim();
        }
        return [{ att, copyReference: Array.from(refs).join(' '), badgePrefix, taggedPath }];
      }) : undefined;
      const isPending = !!event.payload.pending;
      const isFailed = !!event.payload.failed;
      const isQueued = event.payload.queued === true && !isFailed && !isPending;
      const failureReason = typeof event.payload.failureReason === 'string' ? event.payload.failureReason : undefined;
      const commandId = typeof event.payload.commandId === 'string' ? event.payload.commandId : undefined;
      const stateClass = isPending ? ' chat-pending' : isFailed ? ' chat-failed' : '';
      const sharedActorLabel = formatSharedActorLabel(t, event.payload.sharedActor);
      const isAgent = origin === CHAT_MESSAGE_ORIGINS.AGENT;
      const hasTime = showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0;
      const hasStatusOrTime = isPending || isQueued || isFailed || (!isPending && !isFailed && hasTime);
      const timeAndStatus = hasStatusOrTime ? (
        <>
          {isPending && (
            <span
              class="chat-user-status chat-user-status-pending"
              aria-label={t('chat.sendingLabel', 'Sending')}
              title={t('chat.sendingLabel', 'Sending')}
            />
          )}
          {isQueued && (
            <span
              class="chat-user-status chat-user-status-queued"
              aria-label={t('chat.messageQueuedLabel', 'Queued')}
              title={t('chat.messageQueuedLabel', 'Queued')}
            >{t('chat.messageQueuedLabel', 'Queued')}</span>
          )}
          {isFailed && (
            <div class="chat-user-status chat-user-status-failed">
              <span
                class="chat-user-status-icon"
                aria-label={t('chat.sendFailedLabel', 'Send failed')}
                title={failureReason ?? t('chat.sendFailedLabel', 'Send failed')}
              >!</span>
              {commandId && onResendFailed && (
                <button
                  type="button"
                  class="chat-user-retry-btn"
                  data-copy-ignore="true"
                  onClick={() => onResendFailed(commandId, rawUserText)}
                >
                  {t('chat.retrySend', 'Retry')}
                </button>
              )}
            </div>
          )}
          {!isPending && !isFailed && hasTime && <ChatTime ts={event.ts} />}
        </>
      ) : null;
      const delegationParsed = userText ? parseDelegationProtocolMessage(userText) : null;
      const orgDispatchInbound = delegationParsed
        ? parseOrgDispatchDeliveryMessage(parseTimelineDisplayText(delegationParsed.prose))
        : null;
      const orgDispatchReport = delegationParsed && !orgDispatchInbound
        ? parseOrgDispatchReportMessage(parseTimelineDisplayText(delegationParsed.prose))
        : null;
      const renderPlainUserMessage = (text: string) => (
        <UserMessageText
          text={text}
          visible={visible}
          onPathClick={onPathClick}
          onCloudDocClick={onCloudDocClick}
          onRemoteDesktopClick={onRemoteDesktopClick}
          onRemoteDesktopQuote={onRemoteDesktopQuote}
          onCollabJump={onCollabJump}
          onUrlClick={onUrlClick}
          onDownload={onDownload}
          onHtmlPreview={onHtmlPreview}
          onImagePreview={onImagePreview}
          onOpenLocalWebPreview={onOpenLocalWebPreview}
          isAgent={isAgent}
          compactPathBadge={origin === CHAT_MESSAGE_ORIGINS.USER}
          collapseLeadingQuotes={origin === CHAT_MESSAGE_ORIGINS.USER}
          beforeFooter={embeddedDeliverables}
          footerRight={timeAndStatus}
        />
      );
      return (
        // data-event-id lets the pinned-last-message banner target this bubble
        // with an IntersectionObserver so the banner only shows when the real
        // bubble has scrolled off the top of the viewport.
        <div class={`chat-event chat-user${originClass}${stateClass}${orgDispatchInbound || orgDispatchReport ? ' chat-user-org-dispatch' : ''}`} data-event-id={event.eventId} data-message-origin={origin}>
          {sharedActorLabel && (
            <div class="chat-shared-actor-label" title={sharedActorLabel}>
              {sharedActorLabel}
            </div>
          )}
          {attachmentBadges && serverId && attachmentBadges.length > 0 && (
            <div class="chat-user-attachments">
              {attachmentBadges.map(({ att, copyReference, badgePrefix, taggedPath }) => (
                <AttachmentDownloadButton key={att.id} att={att} copyReference={copyReference} badgePrefix={badgePrefix} taggedPath={taggedPath} serverId={serverId} sessionName={sessionName} externalRelayOrigin={externalRelayOrigin} onPathClick={onPathClick} onHtmlPreview={onHtmlPreview} />
              ))}
            </div>
          )}
          {orgDispatchInbound && delegationParsed ? (
            <>
              <OrgDispatchInboundCard
                parsed={orgDispatchInbound}
                leadingSender={delegationParsed.leadingSender}
                eventId={event.eventId}
                visible={visible}
                beforeFooter={embeddedDeliverables}
                footerRight={timeAndStatus}
                onPathClick={onPathClick}
                onCloudDocClick={onCloudDocClick}
                onRemoteDesktopClick={onRemoteDesktopClick}
                onRemoteDesktopQuote={onRemoteDesktopQuote}
                onCollabJump={onCollabJump}
                onUrlClick={onUrlClick}
                onDownload={onDownload}
                onHtmlPreview={onHtmlPreview}
                onImagePreview={onImagePreview}
                onOpenLocalWebPreview={onOpenLocalWebPreview}
              />
              {delegationParsed.trailingReply && (
                <DelegationReplyInstructionCardView
                  card={delegationParsed.trailingReply}
                  targetLabel={delegationParsed.leadingSender && delegationParsed.leadingSender.sessionName === delegationParsed.trailingReply.target
                    ? delegationParsed.leadingSender.label
                    : undefined}
                />
              )}
            </>
          ) : orgDispatchReport && delegationParsed ? (
            <>
              <OrgDispatchReportCard
                parsed={orgDispatchReport}
                leadingSender={delegationParsed.leadingSender}
                currentServerId={serverId}
                eventId={event.eventId}
                visible={visible}
                beforeFooter={embeddedDeliverables}
                footerRight={timeAndStatus}
                onPathClick={onPathClick}
                onCloudDocClick={onCloudDocClick}
                onRemoteDesktopClick={onRemoteDesktopClick}
                onRemoteDesktopQuote={onRemoteDesktopQuote}
                onCollabJump={onCollabJump}
                onUrlClick={onUrlClick}
                onDownload={onDownload}
                onHtmlPreview={onHtmlPreview}
                onImagePreview={onImagePreview}
                onOpenLocalWebPreview={onOpenLocalWebPreview}
              />
              {delegationParsed.trailingReply && (
                <DelegationReplyInstructionCardView
                  card={delegationParsed.trailingReply}
                  targetLabel={delegationParsed.leadingSender && delegationParsed.leadingSender.sessionName === delegationParsed.trailingReply.target
                    ? delegationParsed.leadingSender.label
                    : undefined}
                />
              )}
            </>
          ) : userText && delegationParsed?.leadingSender ? (
            <OrgDepartmentReplySlot
              leadingSender={delegationParsed.leadingSender}
              currentServerId={serverId}
              currentSessionName={sessionName}
              proseText={delegationParsed.prose}
              eventId={event.eventId}
              visible={visible}
              beforeFooter={embeddedDeliverables}
              footerRight={timeAndStatus}
              onPathClick={onPathClick}
              onCloudDocClick={onCloudDocClick}
              onRemoteDesktopClick={onRemoteDesktopClick}
              onRemoteDesktopQuote={onRemoteDesktopQuote}
              onCollabJump={onCollabJump}
              onUrlClick={onUrlClick}
              onDownload={onDownload}
              onHtmlPreview={onHtmlPreview}
              onImagePreview={onImagePreview}
              onOpenLocalWebPreview={onOpenLocalWebPreview}
              trailingReplyCard={delegationParsed.trailingReply ? (
                <DelegationReplyInstructionCardView
                  card={delegationParsed.trailingReply}
                  targetLabel={delegationParsed.leadingSender && delegationParsed.leadingSender.sessionName === delegationParsed.trailingReply.target
                    ? delegationParsed.leadingSender.label
                    : undefined}
                />
              ) : undefined}
              renderFallback={() => renderPlainUserMessage(userText)}
            />
          ) : userText && renderPlainUserMessage(userText)}
          {!userText && embeddedDeliverables}
          {!userText && timeAndStatus}
        </div>
      );
    }

    case 'peer_audit.result': {
      const outcome = String(event.payload.outcome ?? 'target_unavailable');
      const outcomeKey = outcome === 'pass'
        ? 'result_pass'
        : outcome === 'rework'
          ? 'result_rework'
          : outcome === 'timeout'
            ? 'result_timeout'
            : outcome === 'cancelled'
              ? 'result_cancelled'
              : 'result_unavailable';
      const outcomeLabel = t(`peerAuditQuick.${outcomeKey}`);
      const auditor = String(event.payload.auditorLabel ?? event.payload.auditorSessionName ?? '—');
      const elapsedMs = typeof event.payload.elapsedMs === 'number' ? event.payload.elapsedMs : 0;
      const findingsPreview = typeof event.payload.findingsPreview === 'string'
        ? event.payload.findingsPreview
        : '';
      const disposition = isPeerAuditRuntimeDisposition(event.payload.disposition)
        ? event.payload.disposition
        : null;
      const supervisionTask = event.source === 'daemon' && event.confidence === 'high'
        ? readAgentDelegationSupervisionTaskProjection(event.payload.supervisionTask)
        : undefined;
      return (
        <section
          class="chat-event chat-system peer-audit-result-card"
          data-event-id={event.eventId}
          {...(supervisionTask ? {
            'data-task-id': supervisionTask.taskId,
            'data-assignment-id': supervisionTask.assignmentId,
          } : {})}
        >
          {supervisionTask?.title ? (
            <div class="delegation-reply-card-heading peer-audit-result-heading">
              <span class="delegation-reply-card-kicker">{t('peerAuditResult.title')}</span>
              <ExpandableTaskObjective
                text={supervisionTask.objective ?? supervisionTask.title}
                textClassName="peer-audit-result-objective"
              />
            </div>
          ) : (
            <strong>{t('peerAuditResult.title')}</strong>
          )}
          <div>{t('peerAuditResult.attributionAuditor', { auditor })}</div>
          <div>{t('peerAuditResult.elapsedMs', { seconds: Math.round(elapsedMs / 1000) })}</div>
          <div class="peer-audit-result-verdict-row">
            <span class={`peer-audit-result-outcome peer-audit-result-outcome--${outcome}`}>{outcomeLabel}</span>
            <PeerAuditRoundChip round={event.payload.round} outcomeLabel={outcomeLabel} />
          </div>
          {disposition && (
            <div>{t(`peerAuditQuick.disposition.${disposition}`)}</div>
          )}
          {findingsPreview && (
            <details>
              <summary data-copy-ignore="true">{t('peerAuditResult.findingsPreview')}</summary>
              <ChatMarkdown text={findingsPreview} onCloudDocClick={onCloudDocClick} onRemoteDesktopClick={onRemoteDesktopClick} onRemoteDesktopQuote={onRemoteDesktopQuote} onUrlClick={onUrlClick} onOpenLocalWebPreview={onOpenLocalWebPreview} />
            </details>
          )}
          <ChatTime ts={event.ts} />
        </section>
      );
    }

    case 'peer_audit.status':
      return null;

    case TASK_PAIR_TIMELINE_EVENT:
      return <TaskPairEventChip eventId={event.eventId} payload={event.payload} timestamp={event.ts} sessions={sessions} mergedEvents={taskPairMergedEvents} serverId={serverId} />;

    case AGENT_DELEGATION_REPLY_TIMELINE_EVENT: {
      const source = formatReadableSessionDisplayName({
        sessionName: typeof event.payload.sourceSessionName === 'string' ? event.payload.sourceSessionName : null,
        label: typeof event.payload.sourceLabel === 'string' ? event.payload.sourceLabel : null,
        subFallbackLabel: t('quick_collab_approval.kind_sub'),
      }) || '—';
      const result = typeof event.payload.result === 'string' ? event.payload.result : '';
      const verdict = isPeerAuditVerdict(event.payload.verdict) ? event.payload.verdict : undefined;
      const verdictClass = verdict ? ` delegation-reply-card--${verdict.toLowerCase()}` : '';
      const verdictLabel = verdict
        ? t(verdict === PEER_AUDIT_VERDICTS[0]
          ? 'peerAuditQuick.result_pass'
          : 'peerAuditQuick.result_rework')
        : undefined;
      const supervisionTask = event.source === 'daemon' && event.confidence === 'high'
        ? readAgentDelegationSupervisionTaskProjection(event.payload.supervisionTask)
        : undefined;
      return (
        <section
          class={`chat-event chat-system delegation-reply-card${verdictClass}`}
          data-event-id={event.eventId}
          {...(verdict ? { 'data-verdict': verdict } : {})}
        >
          <div class="delegation-reply-card-head">
            <div class="delegation-reply-card-heading">
              {supervisionTask?.title ? (
                <>
                  <span class="delegation-reply-card-kicker">{t('delegation.reply_title')}</span>
                  <ExpandableTaskObjective
                    text={supervisionTask.objective ?? supervisionTask.title}
                    textClassName="delegation-reply-card-objective"
                  />
                </>
              ) : (
                <strong>{t('delegation.reply_title')}</strong>
              )}
            </div>
            <div class="delegation-reply-card-meta">
              {verdict && (
                <span class="delegation-reply-verdict" aria-label={verdictLabel}>{verdict}</span>
              )}
              {verdict && (
                <PeerAuditRoundChip round={event.payload.round} outcomeLabel={verdictLabel ?? verdict} />
              )}
              <span>{t('delegation.reply_from', { source })}</span>
            </div>
          </div>
          {supervisionTask && (
            <div
              class={`delegation-reply-task${supervisionTask.title ? '' : ' is-fallback'}`}
              data-testid="delegation-reply-task"
              data-task-id={supervisionTask.taskId}
              data-assignment-id={supervisionTask.assignmentId}
              {...(supervisionTask.attemptId ? { 'data-attempt-id': supervisionTask.attemptId } : {})}
              {...(supervisionTask.revision ? { 'data-revision': supervisionTask.revision } : {})}
            >
              <span class="delegation-reply-task-ids">
                <span aria-label={`${t('delegation.claim.task_id')}: ${supervisionTask.taskId}`}>{supervisionTask.taskId}</span>
                <span aria-hidden="true">·</span>
                <span aria-label={`${t('delegation.claim.assignment_id')}: ${supervisionTask.assignmentId}`}>{supervisionTask.assignmentId}</span>
              </span>
            </div>
          )}
          {result && (
            verdict ? (
              <details class="delegation-reply-card-findings">
                <summary data-copy-ignore="true">{t('peerAuditResult.findingsPreview')}</summary>
                <div class="delegation-reply-card-body">
                  <ChatMarkdown
                    text={result}
                    onPathClick={onPathClick}
                    onCloudDocClick={onCloudDocClick}
                    onRemoteDesktopClick={onRemoteDesktopClick}
                    onRemoteDesktopQuote={onRemoteDesktopQuote}
                    onUrlClick={onUrlClick}
                    onDownload={onDownload}
                    onHtmlPreview={onHtmlPreview}
                    onImagePreview={onImagePreview}
                    onOpenLocalWebPreview={onOpenLocalWebPreview}
                  />
                </div>
              </details>
            ) : (
              <div class="delegation-reply-card-body">
                <ChatMarkdown
                  text={result}
                  onPathClick={onPathClick}
                  onCloudDocClick={onCloudDocClick}
                  onRemoteDesktopClick={onRemoteDesktopClick}
                  onRemoteDesktopQuote={onRemoteDesktopQuote}
                  onUrlClick={onUrlClick}
                  onDownload={onDownload}
                  onHtmlPreview={onHtmlPreview}
                  onImagePreview={onImagePreview}
                  onOpenLocalWebPreview={onOpenLocalWebPreview}
                />
              </div>
            )
          )}
          <ChatTime ts={event.ts} />
        </section>
      );
    }

    case 'tool.call': {
      const { toolName, toolInput } = deriveToolCallDisplay(event);
      if (isAskQuestionToolCallPayload(event.payload, toolInput)) {
        const extractedQuestions = extractAskQuestionsFromToolCallPayload(event.payload, toolInput);
        if (extractedQuestions.length > 0) {
          return (
            <AskQuestionTimelineCard
              event={event}
              serverId={serverId}
              accountUserId={accountUserId}
              showTime={showTime}
              isPending={Boolean(isPendingAskQuestion)}
              answeredText={answeredText}
              onAskAnswer={onAskAnswer}
              questionsOverride={extractedQuestions}
              toolUseIdOverride={resolveAskQuestionEventToolUseId(event)}
            />
          );
        }
      }
      return (
        <ToolCallRow
          event={event}
          visible={visible}
          toolName={toolName}
          toolInput={toolInput}
          locale={locale}
          onPathClick={onPathClick}
          onCloudDocClick={onCloudDocClick}
          onRemoteDesktopClick={onRemoteDesktopClick}
          onRemoteDesktopQuote={onRemoteDesktopQuote}
          onUrlClick={onUrlClick}
          onDownload={onDownload}
          onHtmlPreview={onHtmlPreview}
          onImagePreview={onImagePreview}
          onOpenLocalWebPreview={onOpenLocalWebPreview}
        />
      );
    }

    case 'tool.result': {
      // Standalone tool.result (not merged) — still rendered for cases without a preceding call
      const error = event.payload.error;
      const output = formatToolOutputPreview(event.payload.output) ?? '';
      const detail = event.payload.detail;
      const command = summarizeToolCommand(event.payload);
      const completedText = command
        ? t('chat.tool_result_done_with_command', { command })
        : t('chat.tool_result_done');
      const resultText = error ? `error: ${String(error)}` : output || completedText;
      const resultClass = error ? 'chat-tool-error' : 'chat-tool-output';
      const resultTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : null;
      const resultTimeText = resultTs !== null ? formatChatDateTime(resultTs, Date.now(), locale) : null;
      return (
        <ToolBlockFold>
          {(expanded, toggleExpanded, action) => {
            const { firstLine: resultFirstLine, remainingLines: resultRemainingLines } = splitToolFoldPreview(toolFoldDisplayText(resultText, expanded));
            return (
              <>
                <div
                  class="chat-event chat-tool chat-tool-result-row chat-tool-fold-header"
                  onClick={(event) => toggleToolFoldFromHeader(event, toggleExpanded)}
                >
                  <button
                    type="button"
                    class="chat-tool-block-toggle"
                    data-copy-ignore="true"
                    aria-expanded={expanded}
                    aria-label={action}
                    title={action}
                    onClick={toggleExpanded}
                  >
                    <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                  </button>
                  <span class={resultClass}>{splitPathsAndUrls(resultFirstLine, onPathClick, onUrlClick, onDownload, onHtmlPreview, onImagePreview, t('upload.download_file'), t('chat.html_preview', 'Render HTML'), onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, remoteDesktopLabels)}</span>
                  <span class="chat-tool-meta">
                    <span
                      class={`chat-tool-state${error ? ' is-failed' : ' is-complete'}`}
                      aria-label={error ? t('chat.tool_peek_failed') : t('chat.tool_peek_done')}
                      title={error ? t('chat.tool_peek_failed') : t('chat.tool_peek_done')}
                    >
                      {error ? '×' : '✓'}
                    </span>
                    {resultTimeText !== null && <span class="chat-bubble-time" style={{ display: 'inline', margin: 0 }}>{resultTimeText}</span>}
                  </span>
                </div>
                {resultRemainingLines !== null && (
                  <div class="chat-event chat-tool chat-tool-fold-continuation">
                    <span class={resultClass}>{splitPathsAndUrls(resultRemainingLines, onPathClick, onUrlClick, onDownload, onHtmlPreview, onImagePreview, t('upload.download_file'), t('chat.html_preview', 'Render HTML'), onOpenLocalWebPreview, onCloudDocClick, onRemoteDesktopClick, onRemoteDesktopQuote, remoteDesktopLabels)}</span>
                  </div>
                )}
                {expanded && <ToolResultDetailPanel detail={detail} payloadOutput={event.payload.output} />}
              </>
            );
          }}
        </ToolBlockFold>
      );
    }


    case 'mode.state':
      return (
        <div class="chat-event">
          <span class="chat-mode">{String(event.payload.mode ?? event.payload.state ?? '')}</span>
        </div>
      );

    case 'session.state': {
      const state = String(event.payload.state ?? '');
      const errorDetail = getSessionStateDetail(event);
      const liveStatus = deriveSessionLiveStatus({
        sessionState: state,
        sessionStateReason: typeof event.payload.reason === 'string' ? event.payload.reason : null,
        sessionStateError: errorDetail,
      });
      const stateLabel: Record<string, string> = {
        idle: t('session.state_idle'),
        running: t('session.state_running'),
        started: t('session.state_started'),
        starting: t('session.state_starting'),
        compacting: t('session.state_compacting'),
        stopping: t('session.state_stopping'),
        stopped: t('session.state_stopped'),
      };
      const label = liveStatus.controlFeedback === 'stop_requested'
        ? t('session.state_stop_requested')
        : liveStatus.controlFeedback === 'compact_requested'
          ? t('session.state_compacting')
          : (stateLabel[state] ?? state);
      const displayLabel = (liveStatus.mode === 'error' || liveStatus.mode === 'cancelled') && liveStatus.errorDetail
        ? t('session.state_error_detail', {
            error: liveStatus.errorDetail,
            defaultValue: 'Error: {{error}}',
          })
        : label;
      const inline = state === 'idle' || state === 'running';
      return (
        <div class="chat-event chat-system" style={inline ? { display: 'flex', alignItems: 'center', gap: 8 } : undefined}>
          <span>{displayLabel}</span>
          {inline
            ? <span class="chat-bubble-time" style={{ display: 'inline', margin: 0 }}>{formatChatDateTime(event.ts, Date.now(), locale)}</span>
            : <ChatTime ts={event.ts} />}
        </div>
      );
    }

    case 'assistant.thinking':
      // Per user preference: thinking events are hidden entirely from the
      // timeline (both the live "thinking…" indicator and the finished
      // "Thought for Xs" summary). The agent's running state and the memory
      // context card already give enough signal that work is happening.
      return null;

    case 'memory.context':
      return <MemoryContextEvent event={event} />;

    case 'terminal.snapshot':
      return <SnapshotEvent event={event} />;

    case 'file.change':
      return <FileChangeCard event={event} onOpenFile={onFileChangeOpen} />;

    case 'ask.question':
      return (
        <AskQuestionTimelineCard
          event={event}
          serverId={serverId}
          accountUserId={accountUserId}
          showTime={showTime}
          isPending={Boolean(isPendingAskQuestion)}
          answeredText={answeredText}
          onAskAnswer={onAskAnswer}
        />
      );

    case QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND: {
      const payload = event.payload as unknown as Partial<QuickCollabOutboundPayload>;
      const targets = Array.isArray(payload.targets) ? payload.targets : [];
      const bodyText = typeof payload.body === 'string' && payload.body.trim()
        ? payload.body
        : (typeof payload.displayText === 'string' ? payload.displayText : '');
      const hasTime = showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0;
      return (
        <div
          class="chat-event chat-user chat-quick-collab-card chat-quick-collab-outbound"
          data-event-id={event.eventId}
          data-testid="quick-collab-outbound-card"
        >
          <div class="chat-quick-collab-card-header" data-copy-ignore="true">
            <span class="chat-quick-collab-card-badge">{t('quick_collab.outbound_badge')}</span>
            <div class="chat-quick-collab-card-targets">
              {targets.map((tgt) => {
                const statusClass = tgt.status === QUICK_COLLAB_SEND_STATUS.DELIVERED
                  ? 'is-delivered'
                  : tgt.status === QUICK_COLLAB_SEND_STATUS.FAILED
                    ? 'is-failed'
                    : 'is-queued';
                const statusLabel = tgt.status === QUICK_COLLAB_SEND_STATUS.DELIVERED
                  ? t('quick_collab.status_delivered')
                  : tgt.status === QUICK_COLLAB_SEND_STATUS.FAILED
                    ? t('quick_collab.status_failed')
                    : t('quick_collab.status_queued');
                return (
                  <span key={`${tgt.serverId}:${tgt.sessionKey}`} class="chat-quick-collab-target-pill">
                    {renderQuickCollabRefAction({
                      key: `out-${tgt.serverId}-${tgt.sessionKey}`,
                      serverId: tgt.serverId,
                      sessionKey: tgt.sessionKey,
                      alias: tgt.alias,
                      onCollabJump,
                    })}
                    <span class={`chat-quick-collab-status-dot ${statusClass}`} title={statusLabel}>
                      {statusLabel}
                    </span>
                  </span>
                );
              })}
            </div>
          </div>
          {bodyText && (
            <div class="chat-quick-collab-card-body">
              <ChatMarkdown
                text={bodyText}
                cacheKey={`qc-out:${event.eventId}`}
                onPathClick={onPathClick}
                onCloudDocClick={onCloudDocClick}
                onRemoteDesktopClick={onRemoteDesktopClick}
                onRemoteDesktopQuote={onRemoteDesktopQuote}
                onCollabJump={onCollabJump}
                onUrlClick={onUrlClick}
                onDownload={onDownload}
                onHtmlPreview={onHtmlPreview}
                onImagePreview={onImagePreview}
                onOpenLocalWebPreview={onOpenLocalWebPreview}
              />
            </div>
          )}
          {hasTime && <ChatTime ts={event.ts} />}
        </div>
      );
    }

    case QUICK_COLLAB_TIMELINE_EVENTS.REPLY: {
      const payload = event.payload as unknown as Partial<QuickCollabMirrorReplyPayload> & { banner?: string };
      const replyText = typeof payload.replyText === 'string' ? payload.replyText : '';
      const fromServerId = typeof payload.fromServerId === 'string' ? payload.fromServerId : '';
      const fromSessionKey = typeof payload.fromSessionKey === 'string' ? payload.fromSessionKey : '';
      const fromAlias = formatQuickCollabSessionDisplayName(
        fromSessionKey,
        typeof payload.fromAlias === 'string' ? payload.fromAlias : null,
        null,
        t('quick_collab_approval.kind_sub'),
        fromServerId,
      );
      const bannerText = typeof payload.banner === 'string' && payload.banner.trim()
        ? payload.banner
        : (fromServerId && fromSessionKey && payload.fromKind
            ? buildQuickCollabOriginMirrorBanner({
                fromServerName: payload.fromServerName ?? fromServerId,
                fromAlias,
                fromSessionKey,
                fromKind: payload.fromKind,
              })
            : fromAlias);
      const threadId = typeof payload.threadId === 'string' && payload.threadId.trim()
        ? payload.threadId.trim()
        : undefined;
      const wokeTargets = Array.isArray(payload.wokeTargets)
        ? payload.wokeTargets.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const hasTime = showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0;
      return (
        <section
          class="chat-event chat-assistant chat-quick-collab-card chat-quick-collab-reply"
          data-event-id={event.eventId}
          data-testid="quick-collab-reply-card"
          aria-label={t('quick_collab.reply_aria', { source: bannerText })}
        >
          <header class="chat-quick-collab-card-header" data-copy-ignore="true">
            <span class="chat-quick-collab-card-badge is-reply">{t('quick_collab.reply_badge')}</span>
            {fromServerId && fromSessionKey ? (
              renderQuickCollabRefAction({
                key: `reply-${event.eventId}`,
                serverId: fromServerId,
                sessionKey: fromSessionKey,
                alias: fromAlias,
                onCollabJump,
              })
            ) : null}
            {payload.fromServerName && (
              <span class="chat-quick-collab-card-server">{payload.fromServerName}</span>
            )}
            <QuickCollabReplyThreadMeta
              threadId={threadId}
              serverId={serverId}
              externalRelayOrigin={externalRelayOrigin}
              wokeTargets={wokeTargets}
              initialClosed={payload.threadClosed === true}
            />
          </header>
          {replyText && (
            <div class="chat-quick-collab-card-body">
              <ChatMarkdown
                text={replyText}
                cacheKey={`qc-reply:${event.eventId}`}
                onPathClick={onPathClick}
                onCloudDocClick={onCloudDocClick}
                onRemoteDesktopClick={onRemoteDesktopClick}
                onRemoteDesktopQuote={onRemoteDesktopQuote}
                onCollabJump={onCollabJump}
                onUrlClick={onUrlClick}
                onDownload={onDownload}
                onHtmlPreview={onHtmlPreview}
                onImagePreview={onImagePreview}
                onOpenLocalWebPreview={onOpenLocalWebPreview}
              />
            </div>
          )}
          {hasTime && <ChatTime ts={event.ts} />}
        </section>
      );
    }

    case QUICK_COLLAB_VOTE_TIMELINE_EVENT: {
      if (!hasRenderableQuickCollabVotePayload(event.payload)) return null;
      const { vote } = event.payload;
      return (
        <QuickCollabVoteCard
          eventId={event.eventId}
          initialVote={vote}
          serverId={serverId ?? vote.hostServerId}
          relayOrigin={externalRelayOrigin ?? null}
          currentUserId={getCurrentAuthUserId()}
          ts={event.ts}
        />
      );
    }

    case QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT: {
      if (!hasRenderableQuickCollabAddApprovalPayload(event.payload)) return null;
      const { approval } = event.payload;
      return (
        <QuickCollabAddApprovalCard
          eventId={event.eventId}
          initialApproval={approval}
          serverId={serverId ?? approval.hostServerId}
          relayOrigin={externalRelayOrigin ?? null}
          accountUserId={accountUserId}
          accountReady={accountReady}
          ts={event.ts}
        />
      );
    }

    case ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT: {
      if (!hasRenderableDriftAlertPayload(event.payload)) return null;
      const { alert } = event.payload;
      return (
        <AdvisoryCouncilDriftAlertPill
          eventId={event.eventId}
          initialAlert={alert}
          serverId={serverId}
          relayOrigin={externalRelayOrigin ?? null}
        />
      );
    }

    case LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT: {
      if (!hasRenderableVoiceSummaryPayload(event.payload)) return null;
      return (
        <LiveVoiceSummaryCard
          payload={event.payload}
          ts={event.ts}
        />
      );
    }

    case IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT: {
      if (!hasRenderableImportantMemoryReceiptPayload(event.payload)) return null;
      return (
        <MemoryReceiptCapsule
          payload={event.payload}
          serverId={serverId}
          accountUserId={accountUserId ?? null}
          sharedSession={sharedSession}
        />
      );
    }

    default:
      return null;
  }
});

function QuickCollabReplyThreadMeta({
  threadId,
  serverId,
  externalRelayOrigin,
  wokeTargets,
  initialClosed,
}: {
  threadId?: string;
  serverId?: string;
  externalRelayOrigin?: string | null;
  wokeTargets: string[];
  initialClosed: boolean;
}) {
  const { t } = useTranslation();
  const storeClosed = useQuickCollabThreadClosed(threadId);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const isClosed = initialClosed || storeClosed;

  const handleClose = useCallback(() => {
    if (!threadId || closing || isClosed) return;
    setClosing(true);
    setCloseError(null);
    void closeQuickCollabThread(threadId, {
      serverId,
      relayOrigin: externalRelayOrigin ?? null,
    })
      .then(() => {
        markQuickCollabThreadClosed(threadId);
      })
      .catch(() => {
        setCloseError(t('quick_collab.end_discussion_error'));
      })
      .finally(() => {
        setClosing(false);
      });
  }, [threadId, closing, isClosed, serverId, externalRelayOrigin, t]);

  if (wokeTargets.length === 0 && !isClosed && !threadId) return null;
  return (
    <>
      {wokeTargets.length > 0 && (
        <span class="chat-quick-collab-card-woke" data-testid="quick-collab-woke-targets">
          {t('quick_collab.woke_targets_badge', {
            targets: wokeTargets
              .map((w) => formatQuickCollabAliasDisplayName(w, { subFallbackLabel: t('quick_collab_approval.kind_sub') }))
              .filter(Boolean)
              .map((w) => `@${w}`)
              .join(', '),
          })}
        </span>
      )}
      {isClosed && (
        <span class="chat-quick-collab-card-badge is-closed" data-testid="quick-collab-thread-closed-badge">
          {t('quick_collab.thread_closed_badge')}
        </span>
      )}
      {threadId && !isClosed && !externalRelayOrigin && (
        <button
          type="button"
          class="chat-quick-collab-end-btn"
          data-testid="quick-collab-end-discussion-btn"
          disabled={closing}
          title={closeError ?? t('quick_collab.end_discussion')}
          onClick={handleClose}
        >
          {t('quick_collab.end_discussion')}
        </button>
      )}
    </>
  );
}

function isAskQuestionToolCallEvent(event: TimelineEvent): boolean {
  return event.type === 'tool.call'
    && isAskQuestionToolCallPayload(event.payload)
    && extractAskQuestionsFromToolCallPayload(event.payload).length > 0;
}

const AskQuestionTimelineCard = memo(function AskQuestionTimelineCard({
  event,
  serverId,
  accountUserId,
  showTime,
  isPending = false,
  answeredText,
  onAskAnswer,
  questionsOverride,
  toolUseIdOverride,
}: {
  event: TimelineEvent;
  serverId?: string;
  accountUserId?: string | null;
  showTime?: boolean;
  isPending?: boolean;
  answeredText?: string;
  onAskAnswer?: (toolUseId: string, answer: string, eventId?: string) => boolean | void;
  questionsOverride?: AskQuestionItem[];
  toolUseIdOverride?: string;
}) {
  const { t } = useTranslation();
  const dismissal = useContext(AskQuestionDismissContext);
  const rawQuestions = useMemo(
    () => questionsOverride ?? normalizeAskQuestionsPayload(event.payload?.questions),
    [questionsOverride, event.payload?.questions],
  );
  const displayQuestions = useMemo(
    () => rawQuestions.map((q) => localizeAskQuestionItem(q, t)),
    [rawQuestions, t],
  );
  const questionsSignature = useMemo(
    () => getAskQuestionSignature(displayQuestions),
    [displayQuestions],
  );
  const resetKey = `${event.eventId}\0${questionsSignature}`;
  const {
    selections,
    texts,
    clearQuestionSelection,
    selectSingleOption,
    toggleMultiOption,
    setQuestionText,
  } = useAskQuestionFormState(resetKey, displayQuestions);
  const questionKeys = useMemo(
    () => displayQuestions.map((_, idx) => String(idx)),
    [displayQuestions],
  );
  const questionPager = useHorizontalPager(questionKeys, resetKey);
  const [submittedState, setSubmittedState] = useState<{ eventId: string; answer: string } | null>(null);
  const submitted = submittedState?.eventId === event.eventId;
  const submittedAnswer = submitted ? submittedState.answer : null;

  const hasTime = showTime !== false && typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0;
  const isMultiQuestions = displayQuestions.length > 1;
  const toolUseId = toolUseIdOverride ?? resolveAskQuestionEventToolUseId(event);
  const scopedDismissal = resolveAskQuestionDismissalForServer(dismissal, serverId, accountUserId);
  const resolvedCardRecord = scopedDismissal?.resolvedRecords
    ? findAskQuestionResolvedRecord(scopedDismissal.resolvedRecords, event.sessionId, toolUseId, event.eventId)
    : undefined;
  const contextAnsweredText = (scopedDismissal?.resolvedRecords
    ? resolvedCardRecord?.answer
    : getPendingQuestionMapValue(scopedDismissal?.submittedAnswers, event.sessionId, toolUseId, event.eventId))?.trim() ?? '';
  const effectiveAnsweredText = answeredText?.trim() || submittedAnswer?.trim() || contextAnsweredText;
  const cardDisposition = getPendingQuestionClosureDisposition(
    scopedDismissal?.closedQuestions,
    event.sessionId,
    toolUseId,
    event.eventId,
    scopedDismissal?.resolvedRecords,
  );
  const isInlineClosed = cardDisposition === 'answered' || cardDisposition === 'inline_dismissed';
  const isUnansweredDismissal = !effectiveAnsweredText && cardDisposition === 'inline_dismissed';
  const isInteractive = isPending && Boolean(onAskAnswer) && displayQuestions.length > 0
    && !submitted && !effectiveAnsweredText && !isInlineClosed;

  function submitInlineAnswer() {
    if (!onAskAnswer || !isInteractive) return;
    const answer = buildAskQuestionAnswer(displayQuestions, selections, texts);
    const result = onAskAnswer(toolUseId, answer, event.eventId);
    if (result !== false) {
      setSubmittedState({ eventId: event.eventId, answer });
    }
  }

  return (
    <div
      class={`chat-event ask-question-timeline-card${isInteractive ? ' ask-question-timeline-card-interactive' : ' ask-question-timeline-card-compact'}${!isInteractive && !isUnansweredDismissal ? ' ask-question-timeline-card-answered' : ''}${isInteractive && isMultiQuestions ? ' is-multi-questions' : ''}`}
      data-event-id={event.eventId}
      data-ask-state={isInteractive ? 'pending' : isUnansweredDismissal ? 'unanswered' : 'answered'}
    >
      {isInteractive && isInteractiveNonBlockingAskEvent(event) && (
        <div class="ask-status ask-status-retained">{t('askQuestion.nonBlocking')}</div>
      )}
      {displayQuestions.length === 0 ? (
        <div class="ask-question-timeline-empty">
          {t('askQuestion.timelineFallback', { defaultValue: 'Question asked' })}
        </div>
      ) : isInteractive ? (
        <>
          {isMultiQuestions && (
            <AskQuestionPagerControls
              className="ask-question-pager"
              activeIndex={questionPager.activeIndex}
              count={displayQuestions.length}
              prevLabel={t('askQuestion.prevQuestion', { defaultValue: 'Previous question' })}
              nextLabel={t('askQuestion.nextQuestion', { defaultValue: 'Next question' })}
              pagerText={t('askQuestion.questionPager', {
                current: questionPager.activeIndex + 1,
                total: displayQuestions.length,
                defaultValue: `${questionPager.activeIndex + 1} / ${displayQuestions.length}`,
              })}
              onSelect={questionPager.scrollToIndex}
            />
          )}
          <div
            class={`ask-question-timeline-list${isMultiQuestions ? ' ask-questions-grid is-multi' : ''}`}
            ref={isMultiQuestions ? questionPager.trackRef : undefined}
            data-active-index={isMultiQuestions ? questionPager.activeIndex : undefined}
            onScroll={isMultiQuestions ? questionPager.handleTrackScroll : undefined}
          >
            {displayQuestions.map((q, qi) => (
              <div class="ask-question-timeline-item" key={qi}>
                {q.header && <div class="ask-header ask-question-timeline-header">{q.header}</div>}
                <div class="ask-question ask-question-timeline-question">{q.question}</div>
                {q.options && q.options.length > 0 && (
                  <>
                    <div class="ask-options ask-question-timeline-options">
                      {q.options.map((opt, oi) => (
                        <AskQuestionOption
                          key={oi}
                          label={opt.label}
                          description={opt.description}
                          multiSelect={q.multiSelect}
                          name={`ask-inline-${event.eventId}-${qi}`}
                          selected={Boolean(selections[qi]?.has(oi))}
                          optionClassName="ask-question-timeline-option"
                          onChange={() => {
                            if (q.multiSelect) toggleMultiOption(qi, oi);
                            else selectSingleOption(qi, oi);
                          }}
                        />
                      ))}
                    </div>
                    <AskQuestionClearButton
                      visible={!q.multiSelect && (selections[qi]?.size ?? 0) > 0}
                      label={t('askQuestion.clearSelection', { defaultValue: 'Clear selection' })}
                      onClear={() => clearQuestionSelection(qi)}
                    />
                  </>
                )}
                <input
                  class="ask-custom-input ask-question-timeline-input"
                  type="text"
                  placeholder={q.options && q.options.length > 0
                    ? t('askQuestion.customPlaceholder', { defaultValue: 'Custom / extra (optional)' })
                    : t('askQuestion.answerPlaceholder', { defaultValue: 'Your answer' })}
                  value={texts[qi] ?? ''}
                  onInput={(e) => {
                    setQuestionText(qi, (e.target as HTMLInputElement).value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      submitInlineAnswer();
                    }
                  }}
                />
              </div>
            ))}
          </div>
        </>
      ) : (
        <div class="ask-question-compact-body">
          <div class="ask-question-compact-top">
            <span class={`ask-question-compact-badge${effectiveAnsweredText ? '' : ' is-unanswered'}`}>
              {effectiveAnsweredText
                ? t('askQuestion.answered', { defaultValue: 'Answered' })
                : isUnansweredDismissal
                  ? t('askQuestion.cancelled', { defaultValue: 'Cancelled' })
                  : t('askQuestion.timelineFallback', { defaultValue: 'Question asked' })}
            </span>
            {displayQuestions.length === 1 && displayQuestions[0]?.header && (
              <span class="ask-header ask-question-compact-header">{displayQuestions[0].header}</span>
            )}
          </div>
          <div class="ask-question-compact-list">
            {displayQuestions.map((q, qi) => (
              <div class="ask-question-compact-item" key={qi}>
                {displayQuestions.length > 1 && q.header && (
                  <span class="ask-header ask-question-compact-header">{q.header}</span>
                )}
                <div class="ask-question-compact-question">{q.question}</div>
              </div>
            ))}
          </div>
          {effectiveAnsweredText && (
            <div class="ask-question-compact-answer">{effectiveAnsweredText}</div>
          )}
        </div>
      )}
      {isInteractive && (
        <div class="ask-actions ask-question-timeline-actions">
          {scopedDismissal && hasPendingQuestionIdentity(toolUseId, event.eventId) && (
            <button type="button" class="ask-btn-cancel" onClick={() => (scopedDismissal.dismissInline ?? scopedDismissal.dismiss)(event.sessionId, toolUseId, event.eventId)}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </button>
          )}
          <button type="button" class="ask-btn-submit" onClick={submitInlineAnswer}>
            {t('askQuestion.answer', { defaultValue: 'Answer' })}
          </button>
        </div>
      )}
      {hasTime && <ChatTime ts={event.ts} />}
    </div>
  );
});

function SupervisionStatusRun({ item }: { item: ViewItem }) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const heartbeatCount = item.heartbeatCount ?? 0;
  const waitingCount = item.waitingCount ?? 0;
  const heartbeatLabel = heartbeatCount > 0
    ? t('chat.supervision_status_run.heartbeats', { count: heartbeatCount })
    : '';
  const waitingLabel = waitingCount > 0
    ? t('chat.supervision_status_run.waiting', { count: waitingCount })
    : '';
  const statusLabel = [heartbeatLabel, waitingLabel].filter(Boolean).join(' · ');
  const locale = resolveI18nLocale(i18n);
  const now = Date.now();
  const firstTime = formatChatDateTime(item.ts ?? 0, now, locale);
  const lastTime = formatChatDateTime(item.lastTs ?? item.ts ?? 0, now, locale);
  const timeRange = firstTime === lastTime ? firstTime : `${firstTime}–${lastTime}`;
  const actionLabel = expanded
    ? t('chat.supervision_status_run.collapse')
    : t('chat.supervision_status_run.expand');
  const detailsId = `${item.key}:details`.replace(/[^a-zA-Z0-9_-]/gu, '-');

  return (
    <div class={`chat-supervision-status-run${expanded ? ' is-expanded' : ''}`}>
      <button
        type="button"
        class="chat-supervision-status-run-toggle"
        data-copy-ignore="true"
        aria-expanded={expanded}
        aria-controls={detailsId}
        aria-label={t('chat.supervision_status_run.aria', { status: statusLabel, timeRange, action: actionLabel })}
        title={actionLabel}
        onClick={() => setExpanded((value) => !value)}
      >
        {heartbeatCount > 0 && (
          <span class="chat-supervision-status-run-part is-heartbeat">
            <span aria-hidden="true">{SUPERVISION_HEARTBEAT_GLYPH.ARMED}</span>
            {heartbeatLabel}
          </span>
        )}
        {heartbeatCount > 0 && waitingCount > 0 && <span aria-hidden="true">·</span>}
        {waitingCount > 0 && (
          <span class="chat-supervision-status-run-part is-waiting">
            <span aria-hidden="true">{SUPERVISION_HEARTBEAT_GLYPH.WAITING}</span>
            {waitingLabel}
          </span>
        )}
        <span aria-hidden="true">·</span>
        <span class="chat-supervision-status-run-time">{timeRange}</span>
        <span class="chat-supervision-status-run-chevron" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <div id={detailsId} class="chat-supervision-status-run-details">
          {(item.statusItems ?? []).map((source) => {
            if (source.type === 'assistant-block') {
              return (
                <AssistantBlock
                  key={source.key}
                  eventId={source.key}
                  text={source.text ?? ''}
                  automation={source.assistantAutomation === true}
                  executionState={source.executionState}
                  ts={source.lastTs ?? source.ts ?? 0}
                />
              );
            }
            return <ChatEvent key={source.key} event={source.event!} />;
          })}
        </div>
      )}
    </div>
  );
}

function groupFileChangePatches(batch: FileChangeBatch): GroupedFileChange[] {
  const groups = new Map<string, GroupedFileChange>();
  const order: string[] = [];
  for (const patch of batch.patches ?? []) {
    if (!patch?.filePath) continue;
    let group = groups.get(patch.filePath);
    if (!group) {
      group = { filePath: patch.filePath, patches: [] };
      groups.set(patch.filePath, group);
      order.push(patch.filePath);
    }
    group.patches.push(patch);
  }
  return order.map((filePath) => groups.get(filePath)!).filter(Boolean);
}

function fileChangeOperationKey(operation: string): string {
  switch (operation) {
    case 'create': return 'chat.file_change_operation_create';
    case 'update': return 'chat.file_change_operation_update';
    case 'delete': return 'chat.file_change_operation_delete';
    case 'rename': return 'chat.file_change_operation_rename';
    default: return 'chat.file_change_operation_unknown';
  }
}

function fileChangeConfidenceKey(confidence: string): string {
  switch (confidence) {
    case 'exact': return 'chat.file_change_confidence_exact';
    case 'derived': return 'chat.file_change_confidence_derived';
    default: return 'chat.file_change_confidence_coarse';
  }
}

type FileChangePreviewLine = { text: string; lineNumber?: number };

function extractStackedPreviewFromUnifiedDiff(
  diff: string,
): { before: FileChangePreviewLine[]; after: FileChangePreviewLine[] } | null {
  const beforeLines: FileChangePreviewLine[] = [];
  const afterLines: FileChangePreviewLine[] = [];
  for (const line of parseUnifiedDiff(diff)) {
    if (line.kind === 'del') {
      beforeLines.push({ text: line.text, lineNumber: line.oldLineNumber });
      continue;
    }
    if (line.kind === 'add') {
      afterLines.push({ text: line.text, lineNumber: line.newLineNumber });
    }
  }
  if (beforeLines.length === 0 && afterLines.length === 0) return null;
  return { before: beforeLines, after: afterLines };
}

function buildPlainPreviewLines(text: string): FileChangePreviewLine[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => ({ text: line }));
}

function FileChangePreviewBlock({
  marker,
  markerTitle,
  lines,
  emptyText,
  className,
}: {
  marker: string;
  markerTitle: string;
  lines: FileChangePreviewLine[];
  emptyText: string;
  className: string;
}) {
  const visibleLines = lines.length > 0 ? lines : [{ text: emptyText }];
  const preClass = className.includes('added') ? 'chat-file-change-diff-pre-added' : 'chat-file-change-diff-pre-removed';
  return (
    <div class="chat-file-change-diff-block">
      {/* Kept for screen readers — hidden visually via CSS since each row now
          prefixes its own +/- sign. */}
      <div class={className} title={markerTitle} aria-label={markerTitle}>{marker}</div>
      <div class={`chat-file-change-diff-pre ${preClass}`}>
        {visibleLines.map((line, index) => (
          <div class="chat-file-change-diff-row" key={`${marker}:${line.lineNumber ?? 'na'}:${index}`}>
            <span class="chat-file-change-diff-sign" aria-hidden="true">{marker}</span>
            <span class="chat-file-change-diff-ln">{line.lineNumber ?? ''}</span>
            <span class="chat-file-change-diff-code">{line.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const FileChangeCard = memo(function FileChangeCard({
  event,
  onOpenFile,
}: {
  event: TimelineEvent;
  onOpenFile?: (path: string, preferDiff?: boolean) => void;
}) {
  const { t } = useTranslation();
  const batch = getFileChangeBatch(event);
  if (!batch) return null;
  const fileGroups = groupFileChangePatches(batch);
  if (fileGroups.length === 0) return null;

  return (
    <div class="chat-event chat-file-change">
      <div class="chat-file-change-header">
        <div class="chat-file-change-title">
          {t('chat.file_change_title', { count: fileGroups.length })}
        </div>
        <div class="chat-file-change-meta">
          {batch.title && <span class="chat-file-change-chip chat-file-change-chip-muted">{batch.title}</span>}
        </div>
      </div>
      <div class="chat-file-change-body">
        {fileGroups.map((group) => {
          const operations = Array.from(new Set(group.patches.map((patch) => patch.operation)));
          const confidences = Array.from(new Set(group.patches.map((patch) => patch.confidence)));
          const first = group.patches[0];
          const hasExactPreview = group.patches.some((patch) => patch.confidence === 'exact' && (patch.beforeText || patch.afterText || patch.unifiedDiff));
          const fileLabel = first?.oldPath && first.oldPath !== group.filePath
            ? `${first.oldPath} → ${group.filePath}`
            : group.filePath;
          return (
            <div class="chat-file-change-file" key={group.filePath}>
              <div
                class="chat-file-change-path"
                role="button"
                tabIndex={0}
                onClick={() => onOpenFile?.(group.filePath, hasExactPreview)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onOpenFile?.(group.filePath, hasExactPreview);
                }}
                title={group.filePath}
              >
                {fileLabel}
              </div>
              <div class="chat-file-change-badges">
                <span class="chat-file-change-chip">{operations.length === 1 ? t(fileChangeOperationKey(operations[0])) : t('chat.file_change_operation_mixed')}</span>
                <span class="chat-file-change-chip chat-file-change-chip-muted">{confidences.length === 1 ? t(fileChangeConfidenceKey(confidences[0])) : t('chat.file_change_confidence_mixed')}</span>
                <span class="chat-file-change-chip chat-file-change-chip-muted">{t('chat.file_change_patch_count', { count: group.patches.length })}</span>
              </div>
              <div class="chat-file-change-patches">
                {group.patches.map((patch, idx) => (
                  <div class="chat-file-change-patch" key={`${group.filePath}:${idx}`}>
                    {patch.confidence === 'exact' ? (
                      <ExactFilePatch patch={patch} />
                    ) : patch.confidence === 'derived' ? (
                      <DerivedFilePatch patch={patch} />
                    ) : (
                      <CoarseFilePatch patch={patch} />
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function ExactFilePatch({ patch }: { patch: FileChangePatch }) {
  const { t } = useTranslation();
  const unifiedPreview = patch.unifiedDiff ? extractStackedPreviewFromUnifiedDiff(patch.unifiedDiff) : null;
  const beforeLines = unifiedPreview?.before ?? buildPlainPreviewLines(patch.beforeText ?? '');
  const afterLines = unifiedPreview?.after ?? buildPlainPreviewLines(patch.afterText ?? '');
  const showRemoved = patch.operation !== 'create' || beforeLines.length > 0;
  const showAdded = patch.operation !== 'delete' || afterLines.length > 0;
  return (
    <div class="chat-file-change-diff">
      {showRemoved && (
        <FileChangePreviewBlock
          marker="-"
          markerTitle={t('chat.file_change_removed')}
          lines={beforeLines}
          emptyText={t('chat.file_change_no_before')}
          className="chat-file-change-diff-label chat-file-change-diff-label-removed"
        />
      )}
      {showAdded && (
        <FileChangePreviewBlock
          marker="+"
          markerTitle={t('chat.file_change_added')}
          lines={afterLines}
          emptyText={t('chat.file_change_no_after')}
          className="chat-file-change-diff-label chat-file-change-diff-label-added"
        />
      )}
    </div>
  );
}

function DerivedFilePatch({ patch }: { patch: FileChangePatch }) {
  const { t } = useTranslation();
  const preview = patch.afterText ?? patch.beforeText ?? patch.unifiedDiff ?? t('chat.file_change_derived_no_preview');
  return (
    <div class="chat-file-change-diff">
      <div class="chat-file-change-diff-label">{t('chat.file_change_confidence_derived')}</div>
      <pre class="chat-file-change-diff-pre">{preview}</pre>
    </div>
  );
}

function CoarseFilePatch({ patch }: { patch: FileChangePatch }) {
  const { t } = useTranslation();
  return (
    <div class="chat-file-change-diff chat-file-change-diff-coarse">
      <div class="chat-file-change-diff-label">{t('chat.file_change_confidence_coarse')}</div>
      <div class="chat-file-change-coarse-text">
        {patch.oldPath && patch.oldPath !== patch.filePath
          ? t('chat.file_change_renamed_from', { oldPath: patch.oldPath, newPath: patch.filePath })
          : t('chat.file_change_coarse_hint')}
      </div>
    </div>
  );
}

const MemoryContextEvent = memo(function MemoryContextEvent({ event }: { event: TimelineEvent }) {
  const { t, i18n } = useTranslation();
  const locale = resolveI18nLocale(i18n);
  const [expanded, setExpanded] = useState(false);
  const payload = event.payload as unknown as MemoryContextTimelinePayload;
  const items = Array.isArray(payload.items) ? payload.items as MemoryContextTimelineItem[] : [];
  const preferenceItems = normalizeMemoryContextPreferenceItems(payload);
  const sections = getMemoryContextSections(items, preferenceItems);
  const query = typeof payload.query === 'string' ? payload.query : '';
  const reason = payload.reason ?? 'message';
  const contextItemCount = items.length + preferenceItems.length;
  const statusSummary = getMemoryContextStatusSummary(t, payload, contextItemCount);
  const statusDetail = getMemoryContextStatusDetail(t, payload);
  const isStatusOnly = contextItemCount === 0 && !!payload.status;
  const hasSupplementalSummaries = reason === 'message'
    && items.some((item) => item.projectionClass === 'recent_summary');
  // The startup-memory dump and the per-message recall both render as
  // memory-context cards, but they're conceptually different things:
  //   - startup: a one-shot "pre-loaded project history" preamble
  //   - message: memories related to the current prompt
  // Using a different title for startup makes the distinction legible
  // at a glance and stops users from reading a restored-session card as a
  // fresh recall (see the daemon-restart dedup fix that pairs with this).
  const titleKey = reason === 'startup'
    ? 'chat.memory_context_startup_title'
    : hasSupplementalSummaries
      ? 'chat.memory_context_supplemental_title'
      : 'chat.memory_context_title';

  if (isStatusOnly) {
    // Skipped/empty recall cards were showing title + summary + query + detail
    // stacked at once. The query is just the prompt the user already sees one
    // bubble above — redundant noise. Collapse to a single-line summary with
    // a caret to expand when the user actually wants the detail.
    const hasDetail = !!statusDetail;
    return (
      <div class="chat-event chat-memory-context chat-memory-context-status" data-related-to={String(payload.relatedToEventId ?? '')}>
        {hasDetail ? (
          <button
            type="button"
            class="chat-memory-context-toggle chat-memory-context-status-toggle"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
          >
            <span class="chat-memory-context-status-title">{t(titleKey)}</span>
            <span class="chat-memory-context-status-summary">{statusSummary}</span>
            <span class="chat-memory-context-caret" data-copy-ignore="true">{expanded ? '▲' : '▼'}</span>
          </button>
        ) : (
          <div class="chat-memory-context-status-row">
            <span class="chat-memory-context-status-title">{t(titleKey)}</span>
            <span class="chat-memory-context-status-summary">{statusSummary}</span>
          </div>
        )}
        {expanded && hasDetail && (
          <div class="chat-memory-context-status-detail">{statusDetail}</div>
        )}
      </div>
    );
  }

  return (
    <div class="chat-event chat-memory-context" data-related-to={String(payload.relatedToEventId ?? '')}>
      <button class="chat-memory-context-toggle" onClick={() => setExpanded((value) => !value)}>
        <span class="chat-memory-context-title">{t(titleKey)}</span>
        <span class="chat-memory-context-summary">{statusSummary}</span>
        <span class="chat-memory-context-caret" data-copy-ignore="true">{expanded ? '▲' : '▼'}</span>
      </button>
      {expanded && (
        <div class="chat-memory-context-body">
          {reason === 'startup' ? (
            <div class="chat-memory-context-query">{t('chat.memory_context_startup_reason')}</div>
          ) : null}
          {query && (
            <div class="chat-memory-context-query">{t('chat.memory_context_query', { query })}</div>
          )}
          <div class="chat-memory-context-list">
            {sections.map((section) => (
              <div key={section.key} class="chat-memory-context-section">
                <div class="chat-memory-context-section-title">
                  {t(section.titleKey, {
                    count: section.preferenceItems ? section.preferenceItems.length : section.items.length,
                  })}
                </div>
                {section.preferenceItems ? section.preferenceItems.map((item) => (
                  <div key={item.id} class="chat-memory-context-item chat-memory-context-preference-item">
                    <div class="chat-memory-context-item-summary">{item.text}</div>
                  </div>
                )) : section.items.map((item) => {
                  const score = formatMemoryContextScore(item.relevanceScore);
                  const recalledAt = formatMemoryContextTimestamp(item.lastUsedAt, locale);
                  return (
                    <div key={item.id} class="chat-memory-context-item">
                      <div class="chat-memory-context-item-summary">{item.summary}</div>
                      <div class="chat-memory-context-item-meta">
                        {item.ref && (
                          <code class="chat-memory-context-chip chat-memory-context-ref">{item.ref}</code>
                        )}
                        <span class="chat-memory-context-chip">{item.projectId}</span>
                        {score && <span class="chat-memory-context-chip">{t('chat.memory_context_score', { score })}</span>}
                        {typeof item.hitCount === 'number' && item.hitCount > 0 ? (
                          <span class="chat-memory-context-chip">{t('sharedContext.management.memoryRecalls', { count: item.hitCount })}</span>
                        ) : null}
                        <span class="chat-memory-context-chip chat-memory-context-chip-muted">
                          {recalledAt
                            ? t('sharedContext.management.memoryLastRecalled', { time: recalledAt })
                            : t('sharedContext.management.memoryNeverRecalled')}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <button class="chat-memory-context-collapse-bottom" data-copy-ignore="true" onClick={() => setExpanded(false)}>
            {t('chat.memory_context_collapse_bottom')}
          </button>
        </div>
      )}
    </div>
  );
});

function SnapshotEvent({ event }: { event: TimelineEvent }) {
  const [expanded, setExpanded] = useState(false);
  const lines = (event.payload.lines as string[] | undefined) ?? [];

  return (
    <div class="chat-event chat-system">
      <button
        class="chat-snapshot-toggle"
        data-copy-ignore="true"
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? '[-] Terminal snapshot' : '[+] Terminal snapshot'}
      </button>
      {expanded && (
        <pre class="chat-snapshot-content">
          {lines.join('\n')}
        </pre>
      )}
    </div>
  );
}

function UserMessageText({
  text,
  visible = true,
  onPathClick,
  onCloudDocClick,
  onRemoteDesktopClick,
  onRemoteDesktopQuote,
  onCollabJump,
  onUrlClick,
  onDownload,
  onHtmlPreview,
  onImagePreview,
  onOpenLocalWebPreview,
  isAgent,
  compactPathBadge = false,
  collapseLeadingQuotes = false,
  beforeFooter,
  footerRight,
}: {
  text: string;
  visible?: boolean;
  onPathClick?: (p: string) => void;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  isAgent?: boolean;
  compactPathBadge?: boolean;
  collapseLeadingQuotes?: boolean;
  beforeFooter?: ComponentChildren;
  footerRight?: ComponentChildren;
}) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const textPaneRef = useRef<HTMLDivElement>(null);
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [imagesExpanded, setImagesExpanded] = useState(false);
  const { prose, leadingSender, trailingReply } = parseDelegationProtocolMessage(text);
  let quotes: string[] = [];
  let displayProse = prose;
  if (collapseLeadingQuotes) {
    const split = splitLeadingUserQuotes(prose);
    if (split.quotes.length > 0) {
      quotes = split.quotes.map((q) => parseTimelineDisplayText(q));
      displayProse = parseTimelineDisplayText(split.body);
    } else {
      displayProse = parseTimelineDisplayText(prose);
    }
  } else {
    displayProse = parseTimelineDisplayText(prose);
  }
  const quoteSummary = quotes.length > 0 ? extractQuoteSummaryLine(quotes) : '';
  const sharedRichOptions = {
    onPathClick,
    onUrlClick,
    onDownload,
    onHtmlPreview,
    onImagePreview,
    downloadLabel: t('upload.download_file'),
    htmlPreviewLabel: t('chat.html_preview', 'Render HTML'),
    onOpenLocalWebPreview,
    onCloudDocClick,
    onRemoteDesktopClick,
    onRemoteDesktopQuote,
    onCollabJump,
    remoteDesktopLabels: {
      copy: t('common.copy'),
      copied: t('common.copied'),
      quote: t('common.quote'),
    },
    compactPathBadge,
    taggedAttachmentPathsOnly: compactPathBadge,
  };
  const richContent = splitPathsAndUrlsCore(displayProse, {
    ...sharedRichOptions,
    hoistImagePreviews: compactPathBadge,
  });
  const MAX_COLLAPSED_SPLIT_USER_IMAGES = 2;
  const MAX_COLLAPSED_PURE_USER_IMAGES = 8;
  const totalUserImages = richContent.imagePreviews.length;
  const hasImages = !isAgent && totalUserImages > 0;
  const hasMultiImages = !isAgent && totalUserImages > 1;
  const hasSplitLayout = hasImages && richContent.hasNonBadgeProse;
  const collapsedImageLimit = hasSplitLayout ? MAX_COLLAPSED_SPLIT_USER_IMAGES : MAX_COLLAPSED_PURE_USER_IMAGES;
  const hasOverflowImages = !isAgent && totalUserImages > collapsedImageLimit;
  const hiddenImagesCount = hasOverflowImages ? totalUserImages - collapsedImageLimit : 0;
  useEffect(() => {
    if (!hasOverflowImages && imagesExpanded) {
      setImagesExpanded(false);
    }
  }, [hasOverflowImages, imagesExpanded]);
  const visibleImagePreviews = hasOverflowImages && !imagesExpanded
    ? richContent.imagePreviews.slice(0, collapsedImageLimit)
    : richContent.imagePreviews;
  const pureCollapsedGridClass = !hasSplitLayout && !imagesExpanded && visibleImagePreviews.length >= 2
    ? (visibleImagePreviews.length === 2
        ? ' is-grid-2'
        : visibleImagePreviews.length === 3
          ? ' is-grid-3'
          : visibleImagePreviews.length === 4
            ? ' is-grid-4'
            : visibleImagePreviews.length <= 6
              ? ' is-grid-6'
              : ' is-grid-8')
    : '';
  const disableFold = hasImages && !richContent.hasBodyNodes;
  const lineLimit = isAgent
    ? AGENT_MESSAGE_COLLAPSE_LINE_LIMIT
    : USER_MESSAGE_COLLAPSE_LINE_LIMIT;
  const {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded,
  } = useMessageLineFold(
    hasSplitLayout ? textPaneRef : contentRef,
    hasSplitLayout ? richContent.bodyText : displayProse,
    lineLimit,
    visible,
    disableFold,
  );

  const foldFooter = (isAgent || shouldFold) && (shouldFold || footerRight) ? (
    <div class="chat-user-footer">
      {shouldFold && (
        <button
          type="button"
          class="chat-user-message-fold-toggle"
          data-copy-ignore="true"
          aria-expanded={expanded}
          onClick={toggleExpanded}
        >
          {expanded ? t('chat.user_message_collapse') : t('chat.user_message_expand')}
        </button>
      )}
      {footerRight && <span class="chat-user-footer-right">{footerRight}</span>}
    </div>
  ) : null;

  return (
    <>
      <div class={`chat-user-message-fold${hasImages ? ' has-images' : ''}${hasMultiImages ? ' has-multi-images' : ''}${hasSplitLayout ? ' has-split-layout' : ''}${shouldFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}${measuring ? ' is-measuring' : ''}`}>
        {leadingSender && <DelegationSenderCardView card={leadingSender} />}
        {quotes.length > 0 && (
          <div class={`chat-user-quote-card${quoteExpanded ? ' is-expanded' : ''}`}>
            <button
              type="button"
              class="chat-user-quote-toggle"
              data-copy-ignore="true"
              aria-expanded={quoteExpanded}
              onClick={(e) => {
                e.stopPropagation();
                setQuoteExpanded((prev) => !prev);
              }}
            >
              <span class="chat-user-quote-accent" aria-hidden="true" />
              <span class="chat-user-quote-label">
                {quotes.length > 1
                  ? t('chat.quoted_messages_count', { count: quotes.length })
                  : t('chat.quoted_message')}
              </span>
              {quoteSummary && (
                <span class="chat-user-quote-preview">{quoteSummary}</span>
              )}
              <span class="chat-user-quote-chevron" aria-hidden="true">
                {quoteExpanded ? '▾' : '▸'}
              </span>
            </button>
            {quoteExpanded && (
              <div class="chat-user-quote-body">
                {quotes.map((quote, idx) => (
                  <blockquote key={idx} class="chat-user-quote-block">
                    {splitPathsAndUrlsCore(quote, {
                      ...sharedRichOptions,
                      hoistImagePreviews: false,
                    }).nodes}
                  </blockquote>
                ))}
              </div>
            )}
          </div>
        )}
        <div
          ref={contentRef}
          class={`chat-bubble-content chat-user-message-fold-content${!hasSplitLayout && folded ? ' is-folded' : ''}${!hasSplitLayout && measuring ? ' is-measuring' : ''}`}
        >
          {hasImages ? (
            <div class="chat-user-split-layout">
              <div class={`chat-user-media-pane${pureCollapsedGridClass}${hasOverflowImages ? ' has-overflow-images' : ''}${imagesExpanded ? ' is-expanded' : ''}`}>
                {visibleImagePreviews}
                {hasOverflowImages && (
                  <button
                    type="button"
                    class={`chat-user-media-overflow-btn${imagesExpanded ? ' is-expanded' : ''}`}
                    data-copy-ignore="true"
                    aria-expanded={imagesExpanded}
                    onClick={(e) => {
                      e.stopPropagation();
                      setImagesExpanded((prev) => !prev);
                    }}
                  >
                    {imagesExpanded
                      ? t('chat.user_images_collapse')
                      : t('chat.user_images_expand', { count: hiddenImagesCount })}
                  </button>
                )}
              </div>
              {richContent.hasBodyNodes && (
                <div
                  ref={textPaneRef}
                  class={`chat-user-text-pane${hasSplitLayout && folded ? ' is-folded' : ''}${hasSplitLayout && measuring ? ' is-measuring' : ''}`}
                >
                  {richContent.nodes}
                </div>
              )}
            </div>
          ) : (
            richContent.nodes
          )}
        </div>
        {(isAgent || shouldFold) && beforeFooter}
        {foldFooter}
        {trailingReply && (
          <DelegationReplyInstructionCardView
            card={trailingReply}
            targetLabel={leadingSender && trailingReply.target === leadingSender.sessionName
              ? leadingSender.label
              : undefined}
          />
        )}
      </div>
      {/* Keep the non-foldable, non-Agent timestamp/status DOM and height unchanged. */}
      {!isAgent && !shouldFold && beforeFooter}
      {!isAgent && !shouldFold && footerRight}
    </>
  );
}

const ChatTime = memo(function ChatTime({ ts }: { ts: number }) {
  const { i18n } = useTranslation();
  return (
    <div class="chat-bubble-time">
      {formatChatDateTime(ts, Date.now(), resolveI18nLocale(i18n))}
    </div>
  );
});

// ── Markdown rendering delegated to ChatMarkdown.tsx ──────────────────────

// ── URL & local path detection delegated to ../util/chat-plain-path-matcher.ts ──

interface SplitPathsAndUrlsOptions {
  onPathClick?: (p: string) => void;
  onUrlClick?: (url: string) => void;
  onDownload?: ChatPathDownloadHandler;
  onHtmlPreview?: (path: string) => void;
  onImagePreview?: ChatLocalImagePreviewLoader;
  downloadLabel?: string;
  htmlPreviewLabel?: string;
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  onCloudDocClick?: (docId: string) => void;
  onRemoteDesktopClick?: (targetId: string) => void;
  onRemoteDesktopQuote?: (text: string) => void;
  onCollabJump?: (target: CollabJumpTarget) => void;
  remoteDesktopLabels?: ChatRemoteDesktopActionLabels;
  compactPathBadge?: boolean;
  hoistImagePreviews?: boolean;
  /** When true, only `#N:(path)` attachment tags are formatted; bare `/` prose is left as plain text. */
  taggedAttachmentPathsOnly?: boolean;
}

interface SplitPathsAndUrlsResult {
  nodes: h.JSX.Element[];
  imagePreviews: h.JSX.Element[];
  hasNonBadgeProse: boolean;
  hasBodyNodes: boolean;
  bodyText: string;
}

function splitPathsAndUrlsCore(
  text: string,
  options: SplitPathsAndUrlsOptions,
): SplitPathsAndUrlsResult {
  const {
    onPathClick,
    onUrlClick,
    onDownload,
    onHtmlPreview,
    onImagePreview,
    downloadLabel = '',
    htmlPreviewLabel = '',
    onOpenLocalWebPreview,
    onCloudDocClick,
    onRemoteDesktopClick,
    onRemoteDesktopQuote,
    onCollabJump,
    remoteDesktopLabels,
    compactPathBadge = false,
    hoistImagePreviews = false,
    taggedAttachmentPathsOnly = false,
  } = options;
  const hasInlineRefText = mayContainInlineReferenceToken(text) || text.includes('cdoc_');
  if (
    !onPathClick
    && !onUrlClick
    && !onDownload
    && !onHtmlPreview
    && !onImagePreview
    && !onOpenLocalWebPreview
    && !onCloudDocClick
    && !onRemoteDesktopClick
    && !onRemoteDesktopQuote
    && !hasInlineRefText
    && !compactPathBadge
  ) {
    const hasProse = text.trim().length > 0;
    return {
      nodes: [<span>{text}</span>],
      imagePreviews: [],
      hasNonBadgeProse: hasProse,
      hasBodyNodes: hasProse,
      bodyText: text,
    };
  }
  if (shouldSkipRichTextEnhancement(text)) {
    const hasProse = text.trim().length > 0;
    return {
      nodes: [<span>{text}</span>],
      imagePreviews: [],
      hasNonBadgeProse: hasProse,
      hasBodyNodes: hasProse,
      bodyText: text,
    };
  }

  const imagePreviews: h.JSX.Element[] = [];
  const nodes: h.JSX.Element[] = [];
  const bodyTextParts: string[] = [];
  let hasNonBadgeProse = false;
  let hasBodyNodes = false;

  const emitPathItem = (
    targetNodes: h.JSX.Element[],
    path: string,
    keyOffset: number,
    isTaggedAttachment: boolean,
    badgePrefix?: string,
    trackBodyText = true,
  ) => {
    const useCompactBadge = compactPathBadge && isCompactBadgePath(path, isTaggedAttachment);
    const isImage = !!onImagePreview && isLocalChatPath(path) && isImagePreviewPath(path);
    const shouldHoist = hoistImagePreviews && isImage;
    const badgeNode = renderChatPathActions({
      key: `p${keyOffset}`,
      path,
      compactPathBadge: useCompactBadge,
      badgePrefix,
      hideInlineImagePreview: shouldHoist,
      labels: { download: downloadLabel, htmlPreview: htmlPreviewLabel },
      actionLabels: remoteDesktopLabels,
      handlers: { onPathClick, onDownload, onHtmlPreview, onImagePreview },
      onQuote: onRemoteDesktopQuote,
    });
    if (shouldHoist && onImagePreview) {
      imagePreviews.push(
        <ChatLocalImagePreview
          key={`img${keyOffset}`}
          path={path}
          loadImagePreview={onImagePreview}
          caption={useCompactBadge ? badgeNode : undefined}
          onDownload={onDownload
            ? async (downloadPath) => { await onDownload(downloadPath); }
            : undefined}
        />,
      );
      if (!useCompactBadge) {
        hasBodyNodes = true;
        if (trackBodyText) bodyTextParts.push(path);
        targetNodes.push(badgeNode);
      }
    } else {
      hasBodyNodes = true;
      if (trackBodyText) bodyTextParts.push(badgePrefix ? `${badgePrefix}:(${path})` : path);
      targetNodes.push(badgeNode);
    }
  };

  const renderGapRichSegment = (gapText: string, gapOffset: number, beforeHoisted: boolean) => {
    if (!gapText) return;
    // Strip leading separator whitespace immediately after hoisted image tags
    // so right-pane text starts cleanly at the top-left beside the thumbnail.
    const normalizedGapText = (hoistImagePreviews && imagePreviews.length > 0 && nodes.length === 0)
      ? gapText.replace(/^\s+/, '')
      : gapText;
    if (!normalizedGapText) return;
    if (normalizedGapText.trim().length === 0) {
      if (!beforeHoisted && nodes.length > 0) {
        bodyTextParts.push(normalizedGapText);
        nodes.push(<span key={`t${gapOffset}`}>{normalizedGapText}</span>);
      }
      return;
    }
    let plainNodeCount = 0;
    const segmentBodyParts: string[] = [];
    const segmentNodes = splitTextWithCloudDocsAndUrls(normalizedGapText, {
      onCloudDocClick,
      onRemoteDesktopClick,
      onRemoteDesktopQuote,
      onCollabJump,
      remoteDesktopLabels,
      onUrlClick,
      onOpenLocalWebPreview,
      omitEmptyFallback: hoistImagePreviews && compactPathBadge,
      renderPlainText: (chunkText, baseOffset) => {
        const absBaseOffset = gapOffset + baseOffset;
        if (
          taggedAttachmentPathsOnly
          || (!onPathClick && !onImagePreview && !compactPathBadge)
          || (!chunkText.includes('/') && !chunkText.includes('\\'))
        ) {
          if (chunkText.trim().length > 0) {
            hasNonBadgeProse = true;
            hasBodyNodes = true;
          }
          segmentBodyParts.push(chunkText);
          plainNodeCount += 1;
          return [<span key={`t${absBaseOffset}`}>{chunkText}</span>];
        }
        const parts: h.JSX.Element[] = [];
        const nonLocalRanges = findNonLocalReferenceRanges(chunkText);
        const pathMatches = findPlainTextPathMatches(chunkText, nonLocalRanges);
        let pathLast = 0;
        let matchedAnyPath = false;
        for (const pm of pathMatches) {
          const { path } = pm;
          matchedAnyPath = true;
          const leadingSlice = chunkText.slice(pathLast, pm.start);
          const isImage = !!onImagePreview && isLocalChatPath(path) && isImagePreviewPath(path);
          const shouldHoist = hoistImagePreviews && isImage;
          if (leadingSlice.trim().length > 0) {
            hasNonBadgeProse = true;
            hasBodyNodes = true;
            segmentBodyParts.push(leadingSlice);
            parts.push(<span key={`t${absBaseOffset + pathLast}`}>{leadingSlice}</span>);
          } else if (leadingSlice && (!shouldHoist || parts.length > 0)) {
            segmentBodyParts.push(leadingSlice);
            parts.push(<span key={`t${absBaseOffset + pathLast}`}>{leadingSlice}</span>);
          }
          emitPathItem(parts, path, absBaseOffset + pm.start, false, undefined, false);
          if (!(shouldHoist && compactPathBadge && isCompactBadgePath(path, false))) {
            segmentBodyParts.push(path);
          }
          pathLast = pm.end;
        }
        if (pathLast < chunkText.length) {
          const trailing = chunkText.slice(pathLast);
          if (trailing.trim().length > 0) {
            hasNonBadgeProse = true;
            hasBodyNodes = true;
            segmentBodyParts.push(trailing);
            parts.push(<span key={`t${absBaseOffset + pathLast}`}>{trailing}</span>);
          } else if (trailing && parts.length > 0) {
            segmentBodyParts.push(trailing);
            parts.push(<span key={`t${absBaseOffset + pathLast}`}>{trailing}</span>);
          }
        }
        const resolved = parts.length
          ? parts
          : (!matchedAnyPath ? [<span key={`t${absBaseOffset}`}>{chunkText}</span>] : []);
        if (!matchedAnyPath) {
          segmentBodyParts.push(chunkText);
          if (chunkText.trim().length > 0) {
            hasNonBadgeProse = true;
            hasBodyNodes = true;
          }
        }
        plainNodeCount += resolved.length;
        return resolved;
      },
    });
    if (segmentNodes.length > plainNodeCount) {
      hasNonBadgeProse = true;
      hasBodyNodes = true;
      bodyTextParts.push(normalizedGapText);
    } else if (segmentBodyParts.length > 0) {
      bodyTextParts.push(segmentBodyParts.join(''));
    }
    nodes.push(...segmentNodes);
  };

  // Scan explicit `#N:(path)` attachment tags on the raw text BEFORE rich-text tokenization
  // so embedded IDs/URLs inside filenames (e.g. `cdoc_... notes.pdf`) stay intact.
  const taggedSpans = compactPathBadge
    ? extractTaggedAttachmentSpans(text, findNonLocalReferenceRanges(text))
    : [];
  let cursor = 0;
  for (const span of taggedSpans) {
    const isImage = !!onImagePreview && isLocalChatPath(span.path) && isImagePreviewPath(span.path);
    renderGapRichSegment(text.slice(cursor, span.tagStart), cursor, hoistImagePreviews && isImage);
    emitPathItem(nodes, span.path, span.tagStart, true, span.badgePrefix);
    cursor = span.tagEnd;
  }
  if (cursor < text.length) {
    renderGapRichSegment(text.slice(cursor), cursor, false);
  }

  return { nodes, imagePreviews, hasNonBadgeProse, hasBodyNodes, bodyText: bodyTextParts.join('') };
}

/** Split a plain-text segment into CloudDoc, RemoteDesktop, URL, path, and plain-text tokens. */
function splitPathsAndUrls(
  text: string,
  onPathClick?: (p: string) => void,
  onUrlClick?: (url: string) => void,
  onDownload?: ChatPathDownloadHandler,
  onHtmlPreview?: (path: string) => void,
  onImagePreview?: ChatLocalImagePreviewLoader,
  downloadLabel = '',
  htmlPreviewLabel = '',
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler,
  onCloudDocClick?: (docId: string) => void,
  onRemoteDesktopClick?: (targetId: string) => void,
  onRemoteDesktopQuote?: (text: string) => void,
  remoteDesktopLabels?: ChatRemoteDesktopActionLabels,
): h.JSX.Element[] {
  return splitPathsAndUrlsCore(text, {
    onPathClick,
    onUrlClick,
    onDownload,
    onHtmlPreview,
    onImagePreview,
    downloadLabel,
    htmlPreviewLabel,
    onOpenLocalWebPreview,
    onCloudDocClick,
    onRemoteDesktopClick,
    onRemoteDesktopQuote,
    remoteDesktopLabels,
  }).nodes;
}

/**
 * Test seam: the renderer itself, so a contract test can measure what a type
 * ACTUALLY draws instead of trusting the classification it is meant to check.
 * Same convention as `__buildViewItemsForTests` above.
 */
export const __ChatEventForTests = ChatEvent;
export const __ToolActivityPeekForTests = ToolActivityPeek;
export const __VirtualizedViewItemsForTests = VirtualizedViewItems;
