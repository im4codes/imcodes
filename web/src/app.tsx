import { R2RelayToggle } from './components/R2RelayToggle.js';
import { OpenSpecAutoStopConfirmDialog } from './components/OpenSpecAutoStopConfirmDialog.js';
import { isPresetCompatibleCrossSdkSwitch } from './components/quick-sdk-model.js';
import { CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE } from '@shared/cc-presets.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { dispatchCollabJump } from './util/collab-jump.js';
import {
  encodeVoiceHotwordProjectKey,
  registerOpenVoiceHotwordsSettingsHandler,
  setActiveVoiceHotwordProject,
  setVoiceHotwordsAuthScope,
  syncVoiceHotwordsFromServer,
  type VoiceHotwordProjectInput,
} from './voice-hotwords.js';
import { setFileRelayUser, setServerR2RelayEnabled } from './r2-relay-preference.js';
import { suppressHoverPreviewsUntilPointerMove } from './hover-preview-gate.js';
import { DesktopAuthBridge } from './pages/DesktopAuthBridge.js';
import { DESKTOP_SETUP_CALLBACK_QUERY_PARAM, parseDesktopSetupCallbackUrl } from '@shared/desktop-setup-auth.js';
import { focusComposerElement } from './util/composer-focus.js';
import { syncIncognitoTimelineSessions, forgetIncognitoTimelineSessions, isIncognitoTimelineSession } from './hooks/useTimeline.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import {
  extractAskQuestionsFromToolCallPayload,
  isAskQuestionToolCallPayload,
  isAsyncFallbackMcpAskToolCallEvent,
  isFailedToolResultPayload,
  isMcpSurfacedAskResultPayload,
  normalizeAskQuestionsPayload,
  readAnsweredNativeAskToolResultText,
  resolveAskQuestionEventToolUseId,
} from '@shared/ask-question-normalize.js';
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import {
  MutableDesktopWindowStack,
  DESKTOP_WINDOW_IDS,
  DESKTOP_WINDOW_KINDS,
  getFrontmostSubSessionId,
  openSubIdsKey,
  resolveMobileFloatingPanelZIndex,
  type DesktopWindowMeta,
} from './window-stack.js';
import {
  reserveWorkspaceBottom,
  viewportWorkspaceBelowSessionTabs,
  workspaceBoundsFromRect,
  type WindowGeometry,
  type WorkspaceBounds,
} from './desktop-window-maximize.js';
import { lazy, Suspense } from 'preact/compat';
import {
  FileBrowser,
  type FileBrowserPreviewRequest,
  type FileBrowserPreviewUpdate,
} from './components/file-browser-lazy.js';
import {
  DAEMON_LIVENESS_MSG,
  DAEMON_STATS_MSG,
  isDaemonMainLoopBusy,
  mergeDaemonLiveness,
  mergeDaemonStats,
  type DaemonStatsView,
} from '@shared/daemon-stats.js';
import {
  cpuSeverity,
  formatCpuPercent,
  formatMemoryCompact,
  formatStatNumber,
  formatUptime as formatDaemonUptime,
} from './util/daemon-stats-format.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { sessionIdentityProjectKey } from '@shared/session-identity.js';
import { AUTH_IDENTITY_ERRORS } from '@shared/auth-identity.js';
import { AUTH_ERROR_CODES } from '@shared/auth-error-codes.js';
import { REMOTE_DESKTOP_STOP_ORIGIN } from '@shared/remote-desktop.js';
import { FS_SESSION_ROOT_PATH } from '../../src/shared/transport/fs.js';
import { P2P_WORKFLOW_MSG } from '@shared/p2p-workflow-messages.js';
import { RECONNECT_GRACE_MS } from '@shared/ack-protocol.js';
import type { UsageContextWindowSource } from '@shared/usage-context-window.js';
import type { MessagePin } from '@shared/message-pins.js';
import { mapP2pRunToDiscussion, mergeP2pDiscussionUpdate, mergeP2pStatusResponseDiscussions } from './p2p-run-mapping.js';
import { matchDiscussionIndex, reconcileDiscussionEntry, reconcileClassicList, isBarActiveDiscussion, makeOptimisticDiscussionEntry, discussionErrorReasonKey, shouldToastDiscussionError, classifyDiscussionStop, removeDiscussionByRequestId } from './discussion-reconcile.js';
import { NodeGroupsNavContext } from './components/node-groups-nav.js';
import { PENDING_START_TIMEOUT_MS, DISCUSSION_RECONCILE_HIDDEN_MS } from '@shared/discussion-ui.js';
import {
  SUBSESSION_CREATED_BATCH_MSG,
  WEB_AUTH_VERIFY_MIN_INTERVAL_MS,
  WEB_UNLOCK_COALESCE_MS,
} from '@shared/scale-limits.js';
import { LOGIN_SESSION_NOT_STUCK_KEY } from './login-session-not-stuck.js';
import { useTranslation } from 'react-i18next';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { MobileServerMenu } from './components/MobileServerMenu.js';
import { LanguageSwitcher } from './components/LanguageSwitcher.js';
import { CcPresetManagerDialog } from './components/CcPresetManager.js';
import { VoiceLanguageSwitcher } from './components/VoiceLanguageSwitcher.js';
import { remoteVoiceProvider } from './remote-voice-provider.js';
import { installRemoteVoiceAutoRefresh, resetRemoteVoiceClientForTesting } from './remote-voice-client.js';
import { LoginPage, type NativeLoginSubmission } from './pages/LoginPage.js';
import { isActiveTurnFinishedError } from './session-live-status.js';
import { SessionTabs } from './components/SessionTabs.js';
// TransportChatView removed — transport sessions use unified ChatView via timelineEmitter
import { StableSessionPane as SessionPane } from './components/StableSessionPane.js';
import {
  SupervisionTaskConsole,
  SupervisionTaskPairSnapshotBridge,
  supervisionTaskConsolePreferenceBounds,
} from './components/SupervisionTaskConsole.js';
import { CloudDocsGlyphIcon, CloudDocsPanel } from './components/CloudDocsPanel.js';
import { GlobalTaskModeView, TaskModeGlyphIcon } from './components/GlobalTaskModeView.js';
import {
  brainKey,
  clearGlobalTaskModeSessionState,
  clearTaskModeOpenPersistence,
  formatTaskJumpQuote,
  globalTaskModeStore,
  matchesPendingTaskQuoteTarget,
  readInitialTaskModeOpen,
  RELOAD_INTENT_STORAGE_KEY,
  setGlobalTaskModeAuthScope,
  syncTaskModeOpenPersistence,
  type GlobalTaskJumpContext,
  type PendingTaskQuote,
} from './global-task-mode-store.js';
import type {
  GlobalTaskBrainSummary,
  GlobalTaskBrainTextEvent,
  GlobalTaskCompletionStats,
  GlobalTaskServerSummary,
  GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import type { PendingTaskQuotePayload } from './hooks/usePendingTaskQuote.js';
import type { CloudDocsMainChatContext } from './components/CloudDocsMainChatFloat.js';
import {
  executeCloudDocQuote,
  mergeCloudDocQuoteText,
  type CloudDocQuoteTarget,
} from './cloud-docs-reference.js';
import {
  loadSupervisionTaskConsolePreferences,
  saveSupervisionTaskConsolePreferences,
} from './supervision-task-console-preferences.js';
import { canViewSupervisionTaskConsole } from './supervision-task-console-visibility.js';
import {
  clearAllSupervisionTaskConsoleCaches,
  clearSupervisionTaskConsoleCache,
  clearSupervisionTaskConsoleCacheForUser,
} from './supervision-task-console-cache.js';
import { ShareSessionDialog } from './components/ShareSessionDialog.js';
import { ExternalDocShareSpace } from './components/DocShareDialog.js';
import { resetOnlyOfficePrewarm, scheduleOnlyOfficePrewarm } from './onlyoffice-preload.js';
import { SharedEntriesPanel, type GroupParticipantServerSummary } from './components/SharedEntriesPanel.js';
import { MobileSharedEntriesMenu } from './components/MobileSharedEntriesMenu.js';
import { MobileServerMenuToolbar, type MobileServerMenuTab } from './components/MobileServerMenuToolbar.js';
import { MobileServerMenuItem } from './components/MobileServerMenuItem.js';
import { QrScannerDialog } from './components/QrScannerDialog.js';
import { QrAuthConfirmModal } from './components/QrAuthConfirmModal.js';
import { MobileRemoteDesktopMenuList } from './components/MobileRemoteDesktopMenuList.js';
import { SharedStateIndicator } from './components/SharedStateIndicator.js';
import { ServerLatencyIndicator } from './components/ServerLatencyIndicator.js';
import {
  KEYBOARD_SHORTCUTS_PREF_KEY,
  canHandleGlobalNavigationShortcut,
  canHandleOpenSettingsShortcut,
  canHandleReturnToMainWindowShortcut,
  canHandleSidebarToggleShortcut,
  canHandleToggleRemoteDesktopShortcut,
  canHandleToggleTaskModeShortcut,
  cycleOrderedId,
  formatShortcutKeycaps,
  formatShortcutModifierKeycaps,
  hasDomBlockingOverlay,
  isMacPlatform,
  matchMainTabQuickShortcut,
  matchNavigationShortcutBinding,
  matchServerQuickShortcut,
  matchSubSessionQuickShortcut,
  matchTaskPairSplitQuickShortcut,
  matchesOpenSettingsShortcut,
  matchesSidebarToggleShortcut,
  pickPreferredMainSession,
  pickPreferredTabOrderSessionName,
  readLegacyTabOrder,
  resolveFocusedFallbackSessionName,
  resolveFocusedKeyboardViewMode,
  resolveKeyboardShortcutSlots,
  resolveMacVoiceInlineModifier,
  resolveMainTabQuickModifiers,
  resolveServerQuickModifiers,
  resolveSubSessionQuickModifiers,
  resolveTaskPairSplitModifiers,
  setActiveAppShortcutConfig,
  sortSessionsByTabOrder,
  type KeyboardShortcutOverrides,
  type ShortcutModifierKey,
} from './keyboard-shortcuts.js';
import {
  isTaskPairSplittable,
  resolveOrderedTaskPairRows,
  type TaskPairConsoleSnapshotDetail,
} from './task-pair-panel-order.js';
import {
  TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT,
  clearPendingTaskPanelCollapse,
  isPendingTaskPanelCollapseConfirmed,
  markPendingTaskPanelCollapseConfirmed,
  matchesPendingTaskPanelCollapse,
  nextTaskPanelCollapseNonce,
  recordPendingTaskPanelCollapse,
  type PendingTaskPanelCollapseTarget,
} from './task-pair-panel-state.js';
import { taskPairDisplayTitle } from '@shared/task-pair-display.js';
import {
  installMacVoiceShortcutListener,
  isAnyInlineVoiceComposerActive,
  setFallbackMacVoiceModifier,
  triggerMacVoiceComposerStopOnly,
  triggerRegisteredMacVoiceComposer,
} from './mac-voice-shortcut.js';
import {
  attachMobileNavigationGestures,
  getMobileNavigationGestureKeycaps,
  type MobileNavigationGestureProgress,
} from './mobile-navigation-gestures.js';
import {
  projectUnifiedServerList,
  filterRestrictedSharedEntries,
  getServerPresence,
  type UnifiedServerItem,
} from './unified-server-projection.js';
import { applyGlobalFontPrefs, DEFAULT_CHAT_FONT, useFontPrefs } from './components/FontPrefsDropdown.js';
import { UiScaleOnboardingCard } from './components/UiScaleOnboardingCard.js';
import { applyGlobalFontDelta, useGlobalFontDelta } from './global-font.js';
import {
  UI_SCALE_EVENT,
  UI_SCALE_PROMPT_EVENT,
  applyUiScale,
  getActiveCssZoom,
  shouldShowUiScaleOnboardingPrompt,
  useUiScale,
} from './ui-scale.js';
import { QUICK_DATA_UPDATED_MSG } from '@shared/quick-data.js';
import {
  notifyQuickDataReconnect,
  notifyQuickDataUpdatedFromServer,
  useQuickData,
} from './components/QuickInputPanel.js';
import { NewSessionDialog } from './components/NewSessionDialog.js';
import { SubSessionBar, SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY, SUBSESSION_BAR_COLLAPSED_STORAGE_KEY } from './components/SubSessionBar.js';
import { SubSessionRenameDialog } from './components/SubSessionRenameDialog.js';
import {
  loadSubSessionDesktopDockSide,
  loadSubSessionDesktopLayout,
  saveSubSessionDesktopDockSide,
  saveSubSessionDesktopLayout,
  SUBSESSION_DESKTOP_DOCK_SIDE,
  SUBSESSION_DESKTOP_LAYOUT,
  type SubSessionDesktopDockSide,
  type SubSessionDesktopLayout,
} from './subsession-desktop-layout-preference.js';
import {
  defaultTeamDiscussionLayout,
  loadTeamDiscussionLayout,
  saveTeamDiscussionLayout,
  TEAM_DISCUSSION_LAYOUT,
  type TeamDiscussionLayout,
} from './team-discussion-layout-preference.js';
import { StableSubSessionWindow as SubSessionWindow } from './components/StableSubSessionWindow.js';
import { OpenSpecAutoDeliverDetailsPanel } from './components/OpenSpecAutoDeliver.js';
import { useOpenSpecAutoDeliver } from './hooks/useOpenSpecAutoDeliver.js';
import {
  OPENSPEC_AUTO_DELIVER_MSG,
  isOpenSpecAutoDeliverActiveProjection,
  isOpenSpecAutoDeliverTerminalStatus,
} from './openspec-auto-deliver.js';
import {
  normalizeOpenSpecAutoDeliverListRow,
  normalizeOpenSpecAutoDeliverProjection,
} from './openspec-auto-deliver-normalize.js';
import { DesktopWindowMaximizeButton } from './components/DesktopWindowMaximizeButton.js';
import { useSharedGitChangesCount, requestSharedChangesCount, clearSharedChangesCache } from './git-status-store.js';
import { clearFileBrowserCache } from './file-browser-cache.js';
import { clearRepoPageCache } from './repo-page-cache.js';
import {
  applyFilePreviewRequestUpdate,
  normalizePreviewViewMode,
  updateFilePreviewCache,
  type FilePreviewCache,
} from './file-preview-state.js';
import { StartSubSessionDialog } from './components/StartSubSessionDialog.js';
import { CloneSessionGroupDialog } from './components/CloneSessionGroupDialog.js';
import { SessionSettingsDialog, type PeerAuditSettingsSession } from './components/SessionSettingsDialog.js';
import type { SessionSettingsOpenIntent } from './session-settings-open-intent.js';
import { StartDiscussionDialog, type DiscussionPrefs, type SubSessionOption } from './components/StartDiscussionDialog.js';
import { AskQuestionDialog, resolveAskQuestionSource, type AskQuestionDeckItem, type PendingQuestion } from './components/AskQuestionDialog.js';
import {
  AskQuestionDismissContext,
  buildAskQuestionDismissScope,
  clearPersistedAskDismissals,
  getPendingQuestionKey,
  hasPendingQuestionIdentity,
  loadPersistedAskDismissals,
  loadPersistedBlockingAskSuppressions,
  persistAskQuestionDismissal,
  persistBlockingAskSuppression,
  removePersistedBlockingAskSuppression,
  shouldDismissBlockingQuestionOnUserMessage,
  shouldDismissPendingQuestion,
  type AskQuestionDisposition,
} from './ask-question-dismiss.js';
import { AskAnswerTracker, type AskAnswerFailure } from './ask-answer-tracker.js';
import { AskAnswerFailedDialog } from './components/AskAnswerFailedDialog.js';
import { ASK_ANSWER_ACK_WAIT_MS } from '@shared/ask-answer.js';
import {
  PRE_ASK_FLUSH_REORDER_WINDOW_MS,
  extractToolResultIdentity,
  isHumanUserMessage,
  isInteractiveNonBlockingAskEvent,
  isStaleLiveAskQuestionEvent,
  readUserMessageAskToolUseId,
  resolveSnapshotAskEventTs,
  resolveSnapshotAskKind,
  type HistoryAskQuestionSnapshot,
  type TrailingAskQuestion,
} from './find-pending-question.js';
import { ServerContextMenu, DeleteServerDialog, RenameServerDialog, EditServerRemarkDialog } from './components/ServerContextMenu.js';
import { RepoPage, type RepoPageTabKey } from './pages/RepoPage.js';
import { buildRepoCallbackTargetOptions, resolveFloatingRepoPanelScope } from './repo-callback-prefs.js';
import { ingestSessionRepoContext, clearSessionRepoContexts } from './session-repo-context-store.js';
import { FloatingPanel } from './components/FloatingPanel.js';
import { ClientDownloadsModal } from './components/ClientDownloadsModal.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { AdminPage } from './pages/AdminPage.js';
import { enterprisePlugin } from '@enterprise';
import {
  resolveEnterpriseAccountBadge,
  resolveEnterprisePanelLabel,
  resolveEnterprisePanelTitle,
  type ControlledNodesInitialTab,
  type OpenControlledNodesOptions,
} from './enterprise/contract.js';
import type { ClientUserMeResponse } from '@shared/enterprise-contract.js';
import { CronManager } from './pages/CronManager.js';
import { SharedContextManagementPanel } from './components/SharedContextManagementPanel.js';
import { ControlledNodesPanel } from './components/ControlledNodesPanel.js';
import { ControlledNodeQuickMenu } from './components/ControlledNodeQuickMenu.js';
import type { MachineTerminalTab } from './components/MachineTerminalPanel.js';
import {
  canOpenMachineTerminal,
  readMachineTerminalLastShell,
  readPersistedMachineTerminalState,
  resolveMachineTerminalAccountScope,
  writeMachineTerminalLastShell,
  writePersistedMachineTerminalState,
} from './controlled-node-terminal.js';
import {
  clearPendingMachineTerminalCloseDeliverers,
  registerAppWsForPendingMachineTerminalCloses,
} from './machine-terminal-close-deliverer.js';
import { RemoteDesktopWorkspace } from './components/RemoteDesktopWorkspace.js';
import { RemoteDesktopWall, REMOTE_DESKTOP_WALL_WINDOW_ID } from './components/RemoteDesktopWall.js';
import { RemoteDesktopGuestAccess } from './components/RemoteDesktopGuestAccess.js';
import { RemoteDesktopConnectionManager, remoteDesktopHostKey } from './remote-desktop-connection-manager.js';
import { openRemoteDesktopWallWindow } from './remote-desktop-window.js';
import {
  REMOTE_DESKTOP_WORKSPACE_WINDOW_ID,
  activateRemoteDesktopWorkspaceTab,
  closeRemoteDesktopWorkspace,
  closeRemoteDesktopWorkspaceHost,
  createRemoteDesktopWorkspaceState,
  openRemoteDesktopWorkspaceHost,
  reorderRemoteDesktopWorkspaceHost,
} from './remote-desktop-workspace-state.js';
import { DaemonRemoteDesktopControl, resolveServerRemoteDesktopTarget } from './components/DaemonRemoteDesktopControl.js';
import { listControllableMachines, type MachineListItem } from './api/machines.js';
import { peekMachinesSnapshot, reloadMachines } from './hooks/useMachines.js';
import { openRemoteDesktopReference } from './remote-desktop-open.js';
import { ChatMachinePresenceProvider } from './chat-machine-presence.js';
import { buildMachineComposerReference } from '@shared/machine-reference.js';
import { copyToClipboard } from './util/clipboard.js';
import {
  clearPendingWebDeepLink,
  installExternalDeepLinkListener,
  isExternalDeepLinkRouteCandidate,
  isHttpQrAuthDeepLink,
  markExternalLaunchSuperseded,
  parseExternalDeepLink,
  peekPendingWebDeepLink,
  persistPendingWebDeepLink,
  resolveExternalDeepLinkApiOrigin,
  type ExternalDeepLinkCaptureSource,
  type ExternalDeepLinkIntent,
} from './native-deep-link.js';
import { ContextDiagnosticsPanel } from './components/ContextDiagnosticsPanel.js';
import { NewUserGuide, type NewUserGuideStep } from './components/NewUserGuide.js';
import { TeamDiscussionGuide } from './components/TeamDiscussionGuide.js';
import { FeatureAnnouncementHost } from './components/FeatureAnnouncement.js';
import { DownloadTransferCenter } from './components/DownloadTransferCenter.js';
import { PcAppUpdateBanner } from './components/PcAppUpdateBanner.js';
import { AndroidUpdateBanner } from './components/AndroidUpdateBanner.js';
import { ServerSwitchWatermark } from './components/ServerSwitchWatermark.js';
import { MobileSwipeHudOverlay, resolveMobileSwipeTargets, type MobileSwipeHudOverlayHandle } from './components/MobileSwipeHud.js';
import { TaskModeGestureHud, type TaskModeGestureHudHandle } from './components/TaskModeGestureHud.js';
import { mergeUsageUpdate } from './usage-data.js';
import { FoldedServerToggle } from './components/FoldedServerToggle.js';
import { ServerIconBar } from './components/ServerIconBar.js';
import { PushStatusBadge } from './components/PushStatusBadge.js';
import { NewDevicePushPrompt, type NewDevicePushPromptServer } from './components/NewDevicePushPrompt.js';
import { Sidebar, loadSidebarCollapsed, saveSidebarCollapsed } from './components/Sidebar.js';
import { SessionTree } from './components/SessionTree.js';
import { ProCrownGlyph, ProPrestigeButton } from './components/ProBadge.js';
import { P2pRingProgress } from './components/P2pRingProgress.js';
import { useUnreadCounts } from './hooks/useUnreadCounts.js';
import { useCronJobCount } from './hooks/useCronJobCount.js';
import { useNonDeveloperMode } from './hooks/useNonDeveloperMode.js';
import { SidebarPinnedPanel } from './components/SidebarPinnedPanel.js';
import {
  DEFAULT_SUBSESSION_ACCENT_COLOR,
  getSubSessionAccentColorMap,
} from './subsession-accent-colors.js';
import { hasPinnedPanelServerProvenance, type PanelRenderContext } from './components/PinnedPanelRegistry.js';
import { canSharedActorControlSession, isShareGrantActive, isShareScopedState, shareTargetKey, type ShareDialogTarget, type ShareGrantSummary, type ShareRole, type SharedStateSummary, type ShareTarget } from './tab-sharing-ui.js';
import {
  clearSharedTabRestoreMarker,
  findRememberedSharedEntry,
  readSharedTabRestoreMarker,
  rememberSharedTab,
} from './shared-tab-restore.js';
import {
  buildSharedServerSubSessionStates,
  findSharedEntryForServerTab,
  getDirectSharedSubSessions,
  isActiveRestrictedSharedServer,
  mergeSharedServerSessions,
  mergeSharedServerSubSessions,
  resolveHashSharedEntryPlan,
  resolvePreferredSharedEntryForServer,
  resolvePreferredSharedEntryPlan,
  resolveRestrictedSubSessionClick,
  resolveRevokedSharedEntryRecoveryPlan,
  shareRoleRank,
  shareTargetsEqual,
} from './shared-server-tabs.js';
import './components/pinnedPanelTypes.js'; // register all panel types
import {
  LOCAL_WEB_PREVIEW_PANEL_TYPE,
  SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE,
  SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE,
} from './components/pinnedPanelTypes.js';
import { LocalWebPreviewPanel } from './components/LocalWebPreviewPanel.js';
import {
  clearMessagePinNavigation,
  peekPendingMessagePinNavigation,
  subscribeMessagePinNavigation,
} from './message-pin-navigation.js';
import { clearMessagePinsCache } from './hooks/useMessagePins.js';
import type { ChatLocalWebPreviewOpenHandler } from './components/ChatLoopbackLink.js';
import { formatDaemonVersionShort } from './util/format-version.js';
import { DaemonStatusCard, DaemonUpgradeConfirmDialog, type DaemonUpgradeRequestState } from './components/DaemonStatusCard.js';
import { DAEMON_UPGRADE_FORCED_REQUEST_BODY, isDaemonUpgradeBusyBlockReason } from '@shared/daemon-upgrade.js';
import { nextDaemonUpgradingState, daemonUpgradingLabel, type DaemonUpgradingState } from './util/daemon-upgrade-status.js';
import {
  daemonUpgradeBlockedToastKey,
  shouldShowDaemonUpgradeBlockedToast,
  type DaemonUpgradeBlockedToastState,
} from './daemon-upgrade-blocked.js';
import { safeCriticalLocalStorageSetItem, safeLocalStorageRemoveItem, safeLocalStorageSetItem } from './local-storage-quota.js';
import { getSessionRuntimeType } from '@shared/agent-types.js';
import { canSessionRoleOwnAutomaticSupervision, getSupportedSupervisionBackendOptions } from '@shared/supervision-config.js';
import type { SupervisionExecutionPoolKind } from '@shared/supervision-execution-pool.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import {
  isNavigableMainSession,
  isSubSessionName,
  mergeRestSessionList,
  mergeSessionListEntry,
  parseMainSessionName,
  resolveSharedSessionProject,
  type IncomingSessionListEntry,
} from './session-list-merge.js';
import {
  clearCachedServerSessions,
  readCachedServerSessions,
  writeCachedServerSessions,
} from './session-list-cache.js';
import {
  buildAccountScope,
  clearCachedDaemonCapabilities,
} from './daemon-capability-cache.js';
import { isAskQuestionSessionVisible, type AskQuestionSessionVisibilityState } from './ask-question-visibility.js';
import { resolveSessionInfoRuntimeType, resolveSubSessionRuntimeType } from './runtime-type.js';
import { useSyncedPreference } from './hooks/useSyncedPreference.js';
import { appendMissingServerOrder, normalizePinnedServers, partitionServersByFold, sameOrderIds, setServerListMembership, sortServersByPreference, toggleServerPin } from './server-order.js';
import { parseString, parseBooleanish, usePref } from './hooks/usePref.js';
import { CLAUDE_WEEKLY_QUOTA_PREF_KEY } from '@shared/claude-quota.js';
import { AGY_BANKED_RESETS_PREF_KEY } from '@shared/agy-banked-resets.js';
import type { SharedActorEnvelope } from '@shared/tab-sharing.js';
import { isP2pMemberEligibleSession } from '@shared/p2p-modes.js';
import { PREF_KEY_DEFAULT_SHELL, p2pSessionConfigLegacyPrefKeys, p2pSessionConfigPrefKey } from './constants/prefs.js';
import {
  p2pSubSessionParentSignature,
  parseP2pSavedConfig,
  resolveP2pRootSession,
  serializeP2pSavedConfig,
} from './preferences/p2p-config-pref.js';
import { readHashState, readTabRouteState, resolveInitialRouteState, writeHashState } from './hooks/useHashState.js';
import { useSubSessions, type SubSession } from './hooks/useSubSessions.js';
import { useProviderStatus } from './hooks/useProviderStatus.js';
import { useProgressiveMount } from './hooks/useProgressiveMount.js';
import {
  DEFAULT_NEW_USER_GUIDE_PREF,
  DEFAULT_TEAM_DISCUSSION_GUIDE_PREF,
  shouldMarkNewUserGuidePending,
  shouldShowNewUserGuidePrompt,
  shouldShowTeamDiscussionGuide,
  type NewUserGuidePref,
  type TeamDiscussionGuidePref,
} from './onboarding.js';
// useSwipeBack now handled inside FloatingPanel for discussion/repo pages
import { WsClient, type P2pWorkflowRequestScope } from './ws-client.js';
import {
  configure as configureApi,
  configureExpectedUserId,
  apiFetch,
  onAuthExpired,
  startProactiveRefresh,
  stopProactiveRefresh,
  refreshSessionIfStale,
  ApiError,
  configureApiKey,
  clearApiKey,
  fetchMe,
  getApiKey,
  normalizeLocalWebPreviewPath,
  listP2pRuns,
  discoverSharedEntries,
  openSharedEntry,
  SharedOpenTimeoutError,
  listManagedSharesForServer,
  updateMyServerPrivateDevicePolicy,
  updateServerRemark,
  type SharedEntrySummary,
  getApiBaseUrl,
  clearCompanionAccountState,
  fetchCompanionTokens,
  resolveExplicitTargetAccountScope,
  setCompanionControlledNodeOwners,
  setCompanionServerOwners,
  setSelectedServerAccountScope,
} from './api.js';
import { fetchAuthAccounts, switchAuthAccount, logoutAuthAccount, syncWebCookieUserMarker } from './api/multi-account.js';
import { runTimelineAccountCleanup } from './timeline-account-cleanup.js';
import { AccountSwitcher } from './components/AccountSwitcher.js';
import { MAX_MULTI_ACCOUNTS, type CompanionAccountInfo, type SavedAccountInfo } from '@shared/multi-account.js';
import { isNative, getServerUrl, clearServerUrl } from './native.js';
import { recordPerfRender } from './perf-render-debug.js';
import { isExpandedMobileViewport, isMobileDevice, subscribeDeviceLayoutChange } from './mobile-device.js';
import {
  isPinchTouchSupported,
  markPinchTaskModeHintUsed,
  readPinchTaskModeHintUsed,
  type PinchGestureProgress,
  useTaskModePinchGesture,
} from './task-mode-pinch-gesture.js';
import {
  canReserveTaskModeSwipeStart,
  type SwipeGestureProgress,
  useTaskModeSwipeGesture,
} from './task-mode-swipe-gesture.js';
import {
  getAuthKey,
  clearAuthKey,
  getAuthKeyId,
  clearAuthKeyId,
  initializeServerScopedAuth,
} from './biometric-auth.js';
import {
  clearActiveAccountSession,
  getActiveAccountId,
  getSavedAccountCredentials,
  listSavedAccounts,
  removeSavedAccount,
  clearAllSavedAccounts,
  runWithServerAuthStorageLock,
  storeAccountCredentials,
  switchActiveAccount,
  syncSavedAccountProfile,
} from './biometric-auth-v3.js';
import { preparePushNotificationsForAccountSwitch } from './push-account-switch.js';
import {
  getRegisteredLiveActivityTargets,
  getRegisteredPushTargets,
  recordPendingPushUnregister,
  type PendingPushUnregister,
} from './push-token-registry.js';
import {
  initPushNotifications,
  resetPushBadge,
  clearDeliveredAskQuestionNotifications,
  stopAndroidBackgroundPushOnLogout,
  getCurrentPushNotificationEditGeneration,
  getLocalPushNotificationPreferences,
  getLocalPushEnabledServers,
  fetchPushNotificationSettings,
  subscribePushNotificationPreferences,
  subscribePushEnabledServers,
  syncPushNotificationPreferences,
  commitPushEnabledServers,
  hasUnsyncedPushNotificationEdits,
  hasUnsyncedPushEnabledServerEdits,
} from './push-notifications.js';
import {
  canReceiveDesktopNotifications,
  DESKTOP_NOTIFICATION_PREFS_CHANGED_EVENT,
  showDesktopNotification,
} from './desktop-notifications.js';
import { syncTtsConfigFromServer } from './tts.js';
import {
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
  resolveEffectivePushEnabledServerIds,
  sanitizePushEnabledServerIds,
  type PushNotificationType,
} from '@shared/push-notifications.js';
import { ServerSetupPage } from './pages/ServerSetupPage.js';
import { NativeAuthBridge } from './pages/NativeAuthBridge.js';
import type { SessionInfo, TerminalDiff } from './types.js';
import { TerminalDiffRegistry } from './terminal-diff-registry.js';
import { REPO_MSG } from '@shared/repo-types.js';
import {
  buildTerminalResubscribePlan,
  listGlobalTransportSubSessionNames,
  listGlobalTransportSubscriptionNames,
  listPassiveTerminalSubSessionNames,
  listPassiveTerminalSubscriptionNames,
  shouldSubscribeTerminalRaw,
  type TerminalSubscribeViewMode,
} from './terminal-subscribe-mode.js';
import { onWatchCommand, resolveWatchApiKey, syncSnapshotToWatch } from './watch-bridge.js';
import { watchProjectionStore, type WatchSessionSummaryEntry } from './watch-projection.js';
import {
  subscribeShareReceiver,
  type PendingSharedSessionUpload,
  type SharedPayload,
} from './services/share-receiver.js';
import {
  buildLiveActivityProjection,
  mergeCrossServerActiveBrains,
  normalizeLiveActivityCount,
  shouldSuppressLiveActivityCompletionAlert,
  type LiveActivitySwitchTrackerSnapshot,
} from '@shared/live-activity.js';
import {
  PRO_ENTITLEMENT_CHANGED_EVENT,
  getNativeProLiveActivityPreferences,
  hasNativeProPlugin,
  noteNativeProLiveActivityPreferenceConfirmed,
  openNativeProPaywall,
  openNativeProSettings,
  resolveAppPreferredLiveActivityLocale,
  resolveProSessionLabelTarget,
  resolveProUnlockedFromPayload,
  setNativeProLiveActivityPreferences,
  shouldSkipNativeProLiveActivityUpdate,
  subscribeNativeProEvents,
  updateNativeProLiveActivity,
} from './pro-extension.js';
import { useNativeProTrialOnboarding } from './pro-trial-onboarding.js';
import { useNativeProEntitlement } from './hooks/useNativeProUnlocked.js';
import { ShareTargetModal } from './components/ShareTargetModal.js';
import { isIdleSessionStateTimelineEvent, noteLiveIdleSignal, isRunningTimelineEvent } from './timeline-running.js';
import { isOlderActivityGeneration, isWorkingSessionState, type ActivityGenerationLike } from '@shared/session-activity-types.js';
import { isP2pDiscussionVisibleInSubSessionBar } from './p2p-discussion-scope.js';
import {
  extractTransportPendingVersion,
  buildTransportPendingSyncPatch,
  nextTransportQueueVersion,
  removeTransportPendingEntryForUserMessage,
} from './transport-queue.js';
import {
  getCachedTimelineEvents,
  ingestTimelineEventForCache,
  requestActiveTimelineRefresh,
  dispatchActiveTimelineRefresh,
  requestActiveTimelineRefreshAfterUserAction,
  prewarmTimelineCacheFromDb,
  flushPendingTimelineSnapshotWrites,
} from './hooks/useTimeline.js';
import {
  getMobileKeyboardState,
  installMobileKeyboardTapDismiss,
  isMobileKeyboardInputTarget,
  isSubSessionBarInputTarget,
  measureMobileKeyboardShrink,
  shouldResetMobileKeyboardOnWidthTransition,
} from './mobile-keyboard.js';
import {
  applyNativePlatformClasses,
  getPcAppBridge,
  isConstrainedMobileRuntime,
  isNativeMacDesktop,
  isPcAppStatusTickerSupported,
  shouldUseIosMacTextScale,
  type PcAppWebBundleStatus,
} from './native-platform.js';
import type { GlobalVoiceActiveTarget, PcAppActiveTargetIpcPayload } from '@shared/pc-voice-global.js';
import { scopeIncognitoTimelineCacheKey } from './incognito-session-registry.js';
import { getTimelineStore, peekTimelineStore } from './stores/timeline-store.js';
import {
  dispatchGlobalVoiceTextToActiveSession,
  resolveGlobalVoiceActiveTarget,
  resolvePcAppDesktopStatusPayload,
} from './pc-voice-active-target.js';
import { useMacInputInset } from './mac-input-inset.js';
import { boundedVisualViewportHeight, createSettledViewportUpdater } from './visual-viewport.js';
import { pickReadableSessionDisplay } from '@shared/session-display.js';
import { loadLegacyCodexModelPreferenceForModelessSession } from './codex-model-preference.js';
import { resolveQuickAgentDelegationModel } from './quick-agent-delegation-model.js';
import { updateMainSessionLabel } from './session-label-api.js';
import { computeAutoLaunchLabels } from './auto-launch-labels.js';
import { buildDocumentTitle } from './tab-title.js';
import {
  getDaemonBadgeState,
  getSelectedServerName,
  mergeServerNavigation,
  hasResolvedActiveSession,
  isServerOnline,
  pickAutoEntryServer,
  pickMostRecentMainSession,
  resolveServerSessionSnapshot,
  shouldResetSelectedServer,
  shouldShowInitialConnectingGate,
} from './server-selection.js';
import {
  clearServerTabState,
  readLastRememberedServerId,
  readServerSession,
  readSharedServerSession,
  writeServerSession,
  writeSharedServerSession,
} from './server-tab-state.js';
import {
  installNativeAppResumeRefresh,
  scheduleAfterForegroundPaint,
  scheduleDeferredResumeTask,
} from './app-resume-refresh.js';
import { resumeDirectFileTransfers } from './direct-file-transfer.js';
import { isImeComposingKeyEvent } from './ime-keyboard.js';
import { markServerDaemonActivity, markServerOffline, SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS, touchServerHeartbeat } from './server-online-state.js';
import { MSG_DAEMON_ONLINE, MSG_DAEMON_OFFLINE, MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import { SHARE_CANCEL_FAILED_EVENT, notifyShareCancelFailure, shareCancelFailureReasonKey, takeTrackedShareCancel, type ShareCancelFailure } from './share-cancel-feedback.js';
import {
  REMOTE_DESKTOP_LOCAL_MANAGEMENT,
  REMOTE_DESKTOP_LOCAL_WEB_ACTION,
} from '@shared/remote-desktop-local-management.js';
import {
  applyPendingDaemonModelSwitches,
  collectSwitchedSubSessionModels,
  doesTimelineEventMatchSessionInstance,
  isDaemonModelSwitchUsagePayload,
  isSessionSwitchSupersededBySync,
  looselyEqual,
  markSessionRunningIfNeeded,
  reconcilePendingDaemonModelSwitches,
  recordPendingDaemonModelSwitch,
  resolveSubUsageUpdateDisplayModel,
  updateSessionIfChanged,
  type PendingDaemonModelSwitch,
  type SessionSwitchBaseline,
} from './session-state-updates.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import { createMapUpdateBatcher, type MapUpdateBatcher } from './map-update-batcher.js';
import { useStructuralIdentity } from './hooks/useStructuralIdentity.js';
import { CapabilityOperationNotice } from './components/CapabilityOperationNotice.js';
import { RemoteDesktopWindowBlockedNotice } from './components/RemoteDesktopWindowBlockedNotice.js';
import { CloudDocsWindowBlockedNotice } from './components/CloudDocsWindowBlockedNotice.js';
import { openCloudDocsWindow, subscribeCloudDocQuotes } from './cloud-docs-window.js';
import {
  APP_UPDATE_REQUIRED_EVENT,
  OTA_UPDATE_READY_EVENT,
  applyAppUpdateRequiredNotice,
  applyNativeOtaReadyNotice,
  fetchCurrentAppBuildInfo,
  getLoadedWebBuildId,
  isAppBuildMismatch,
  isChunkLoadFailure,
  lazyImportWithAppUpdateNotice,
  resolvePcAppWebBundleUpdateCheck,
  type AppUpdateNoticeState,
  type AppUpdateReason,
  type AppUpdateRequiredDetail,
  type OtaUpdateReadyDetail,
} from './app-update.js';

async function clearStoredAuthForServer(
  serverUrl?: string | null,
  userId?: string | null,
  options?: { clearActiveSession?: boolean },
): Promise<void> {
  try { await clearAuthKey(serverUrl); } catch { /* local revocation is best-effort */ }
  try { await clearAuthKeyId(serverUrl); } catch { /* local revocation is best-effort */ }
  if (serverUrl) {
    const resolvedUserId = userId || await getActiveAccountId(serverUrl).catch(() => null);
    if (resolvedUserId) {
      try { await removeSavedAccount(serverUrl, resolvedUserId); } catch { /* local revocation is best-effort */ }
    }
    if (options?.clearActiveSession) {
      // Unconditionally clear active v3 pointer + v2 mirror so a late switch write never outlives logout.
      try { await clearActiveAccountSession(serverUrl); } catch { /* local revocation is best-effort */ }
    }
  } else if (options?.clearActiveSession) {
    try { await clearActiveAccountSession(serverUrl); } catch { /* local revocation is best-effort */ }
  }
}

async function prepareNativeLogoutPushAndKeyRevocation(opts: {
  serverUrl?: string | null;
  activeUserId: string | null;
  activeApiKey: string | null;
}): Promise<{ failed: boolean; pendingItems: Array<Omit<PendingPushUnregister, 'updatedAt'>> }> {
  const { serverUrl, activeUserId, activeApiKey } = opts;
  let activeKeyId: string | null = null;
  if (serverUrl && activeUserId) {
    const saved = await getSavedAccountCredentials(serverUrl, activeUserId).catch(() => null);
    activeKeyId = saved?.keyId ?? null;
  }
  if (!activeKeyId) {
    activeKeyId = await getAuthKeyId(serverUrl).catch(() => null);
  }

  const pushTeardown = await preparePushNotificationsForAccountSwitch({
    serverUrl,
    fromUserId: activeUserId,
    fromApiKey: activeApiKey,
    requireConfirmed: true,
  });

  if (!pushTeardown.ok) {
    const pendingItems: Array<Omit<PendingPushUnregister, 'updatedAt'>> = [];
    if (serverUrl) {
      const remaining = await getRegisteredPushTargets(serverUrl, activeUserId).catch(() => []);
      for (const target of remaining) {
        const retryKey = target.apiKey?.trim() || activeApiKey?.trim() || null;
        const unregToken = target.unregisterToken?.trim() || null;
        if (!unregToken && !retryKey) continue;
        const effectiveKeyId = target.revokeKeyId ?? activeKeyId;
        const sameKeyAlreadyConfirmedRevoked = Boolean(
          effectiveKeyId
          && target.revokeKeyId === effectiveKeyId
          && target.keyRevoked === true,
        );
        pendingItems.push({
          serverUrl: target.serverUrl,
          userId: target.userId ?? activeUserId,
          token: target.token,
          platform: target.platform,
          unregisterToken: unregToken,
          apiKey: retryKey,
          revokeKeyId: effectiveKeyId,
          pushUnregistered: target.pushUnregistered === true || !target.token,
          keyRevoked: !effectiveKeyId || sameKeyAlreadyConfirmedRevoked,
        });
      }
      const remainingLiveActivity = await getRegisteredLiveActivityTargets(serverUrl, activeUserId).catch(() => []);
      for (const laTarget of remainingLiveActivity) {
        const retryKey = laTarget.apiKey?.trim() || activeApiKey?.trim() || null;
        if (!retryKey) continue;
        pendingItems.push({
          targetKind: 'live_activity',
          liveActivityTokenKind: laTarget.tokenKind,
          bundleId: laTarget.bundleId ?? null,
          serverUrl: laTarget.serverUrl,
          userId: laTarget.userId ?? activeUserId,
          token: laTarget.token,
          platform: 'ios',
          apiKey: retryKey,
          revokeKeyId: null,
          pushUnregistered: false,
          keyRevoked: true,
        });
      }
      if (remaining.length === 0 && activeKeyId && activeApiKey?.trim()) {
        pendingItems.push({
          serverUrl,
          userId: activeUserId,
          token: '',
          platform: 'ios',
          apiKey: activeApiKey.trim(),
          revokeKeyId: activeKeyId,
          pushUnregistered: true,
          keyRevoked: false,
        });
      }
    }
    return { failed: true, pendingItems };
  }

  if (activeKeyId) {
    try {
      await apiFetch(`/api/auth/user/me/keys/${activeKeyId}`, {
        method: 'DELETE',
        ...(activeApiKey ? { bearerToken: activeApiKey, skipAuthExpired: true } : {}),
      });
    } catch {
      return {
        failed: true,
        pendingItems: serverUrl && activeApiKey ? [{
          serverUrl,
          userId: activeUserId,
          token: '',
          platform: 'android',
          apiKey: activeApiKey,
          revokeKeyId: activeKeyId,
          pushUnregistered: true,
          keyRevoked: false,
        }] : [],
      };
    }
  }
  return { failed: false, pendingItems: [] };
}

const DashboardPage = lazy(() => lazyImportWithAppUpdateNotice(() => import('./pages/DashboardPage.js')).then((m) => ({ default: m.DashboardPage })));
const DiscussionsPage = lazy(() => lazyImportWithAppUpdateNotice(() => import('./pages/DiscussionsPage.js')).then((m) => ({ default: m.DiscussionsPage })));
const UsageSummaryPage = lazy(() => lazyImportWithAppUpdateNotice(() => import('./pages/UsageSummaryPage.js')).then((m) => ({ default: m.UsageSummaryPage })));
const MachineTerminalPanel = lazy(() => lazyImportWithAppUpdateNotice(() => import('./components/MachineTerminalPanel.js')).then((m) => ({ default: m.MachineTerminalPanel })));

function appendContentEditableTextPreservingNewlines(element: HTMLElement, suffix: string): void {
  const parts: string[] = [];
  const appendNewline = () => {
    if (parts.length === 0 || parts[parts.length - 1] !== '\n') parts.push('\n');
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as HTMLElement;
    const tag = child.tagName;
    const isBlock = tag === 'DIV' || tag === 'P' || tag === 'LI';
    if (tag === 'BR') {
      appendNewline();
      return;
    }
    if (isBlock && parts.length > 0) appendNewline();
    child.childNodes.forEach(walk);
    if (isBlock) appendNewline();
  };
  element.childNodes.forEach(walk);
  const current = parts.join('').replace(/\n+$/g, '');
  element.textContent = `${current}${suffix}`.replace(/\r\n?/g, '\n');
  element.dispatchEvent(new Event('input', { bubbles: true }));
  focusComposerElement(element, { moveCursorToEnd: true });
}


// On web: if opened by the native app for passkey auth, render the bridge page.
const nativeCallback = typeof window !== 'undefined'
  ? new URLSearchParams(window.location.search).get('native_callback')
  : null;
const desktopCallback = typeof window !== 'undefined'
  ? parseDesktopSetupCallbackUrl(
      new URLSearchParams(window.location.search).get(DESKTOP_SETUP_CALLBACK_QUERY_PARAM),
    )?.href ?? null
  : null;
const aideskManagementQuery = typeof window !== 'undefined'
  ? new URLSearchParams(window.location.search)
  : null;
const aideskManagementNodeId = aideskManagementQuery?.get(
  REMOTE_DESKTOP_LOCAL_MANAGEMENT.WEB_NODE_QUERY,
) ?? null;
const aideskManagementAction = aideskManagementQuery?.get(
  REMOTE_DESKTOP_LOCAL_MANAGEMENT.WEB_ACTION_QUERY,
) === REMOTE_DESKTOP_LOCAL_WEB_ACTION.SHARE
  ? REMOTE_DESKTOP_LOCAL_WEB_ACTION.SHARE
  : REMOTE_DESKTOP_LOCAL_WEB_ACTION.MANAGE;

type ViewMode = TerminalSubscribeViewMode;

type AppToast = {
  id: number;
  sessionName?: string;
  project?: string;
  kind: 'idle' | 'notification' | 'success' | 'error';
  title?: string;
  message?: string;
  openRepoLatest?: boolean;
  failedJobName?: string;
  failedStepName?: string;
};

type PendingNewDevicePushPrompt = NewDevicePushPromptServer & {
  priorAccessibleServerIds: string[];
};

function pushBindPromptedStorageKey(auth: { userId?: string; baseUrl?: string } | null): string | null {
  if (!auth?.userId) return null;
  return `imcodes.push_bind_prompted:${auth.baseUrl ?? ''}:${auth.userId}`;
}

function readHandledNewDevicePushIds(auth: { userId?: string; baseUrl?: string } | null): Set<string> {
  const key = pushBindPromptedStorageKey(auth);
  if (!key) return new Set();
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function markHandledNewDevicePushId(auth: { userId?: string; baseUrl?: string } | null, serverId: string): void {
  const key = pushBindPromptedStorageKey(auth);
  if (!key) return;
  try {
    const existing = readHandledNewDevicePushIds(auth);
    existing.add(serverId);
    const trimmed = [...existing].slice(-200);
    localStorage.setItem(key, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

type AppUpdateNotice = AppUpdateNoticeState;

const DAEMON_ONLINE_WS_RECOVERY_INITIAL_MS = 5_000;
const DAEMON_ONLINE_WS_RECOVERY_INTERVAL_MS = 5_000;
// Safety ceiling for the "daemon upgrading…" badge: an npm install + restart
// normally completes in well under a minute, but a slow network / retry storm
// can drag on. If the daemon never reconnects (failed install), clear the badge
// after this so it doesn't stick forever. Reconnect/online clears it sooner.
const DAEMON_UPGRADING_MAX_MS = 5 * 60 * 1_000;
const OPENSPEC_AUTO_RUNBAR_COMPACT_STORAGE_KEY = 'rcc_openspec_auto_runbar_compact';
const MAX_PERSISTED_MAXIMIZED_SUBSESSION_IDS = 128;

/**
 * Desktop sub-session maximize state belongs to the owning main-session tab,
 * not to the currently mounted App tree.  Keep the key server-scoped too:
 * session names are daemon-local and can legitimately repeat on two servers.
 * The bounded parser is deliberately fail-closed for malformed/legacy values.
 */
function maximizedSubSessionStorageKey(serverId: string | null, sessionName: string): string {
  return `rcc_maximized_subs_${serverId ?? 'default'}_${sessionName}`;
}

function loadPersistedMaximizedSubSessionIds(serverId: string | null, sessionName: string | null): Set<string> {
  if (!sessionName) return new Set();
  try {
    const raw = localStorage.getItem(maximizedSubSessionStorageKey(serverId, sessionName));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, MAX_PERSISTED_MAXIMIZED_SUBSESSION_IDS),
    );
  } catch {
    return new Set();
  }
}

function readOpenSpecAutoRunbarCompactPreference(): boolean {
  try {
    return localStorage.getItem(OPENSPEC_AUTO_RUNBAR_COMPACT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isTextEntryElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  const ce = el.getAttribute?.('contenteditable');
  return tag === 'INPUT'
    || tag === 'TEXTAREA'
    || tag === 'SELECT'
    || el.isContentEditable
    || ce === 'true'
    || ce === ''
    || ce === 'plaintext-only'
    || !!el.closest?.('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .cm-editor, .fb-editor-cm');
}

type SharedContextDiagnosticsWindowState = {
  enterpriseId?: string;
  canonicalRepoId?: string;
  workspaceId?: string;
  enrollmentId?: string;
  language?: string;
  filePath?: string;
};

export function buildSessionToastLabel(
  sessionName: string,
  options: {
    label?: string | null;
    parentLabel?: string | null;
    project?: string | null;
    agentType?: string | null;
  },
): string {
  const label = pickReadableSessionDisplay([options.label], sessionName);
  const parentLabel = pickReadableSessionDisplay([options.parentLabel], sessionName);
  const project = pickReadableSessionDisplay([options.project], sessionName);
  const agentType = options.agentType?.trim() || undefined;
  const typeSuffix = agentType ? `(${agentType})` : '';

  if (sessionName.startsWith('deck_sub_')) {
    const name = label || parentLabel || project || agentType || sessionName.replace(/^deck_sub_/, '');
    return `${name}${label ? typeSuffix : ''}${parentLabel && name !== parentLabel ? `@${parentLabel}` : ''}`;
  }

  const name = label || project || sessionName;
  return `${name}${typeSuffix}`;
}

/** A panel pinned to the sidebar. Uses sessionName as stable identity. */
export interface PinnedPanel {
  /** Unique ID for this pinned panel instance */
  id: string;
  /** Panel type — used by registry to determine how to render */
  type: string;
  /** Serializable props captured at pin time */
  props: Record<string, unknown>;
}

function readLegacyPinnedSessionTabs(): string[] {
  try { return JSON.parse(localStorage.getItem('rcc_tab_pinned') ?? '[]') as string[]; } catch { return []; }
}

export function getFilePreviewInitialPath(request: FileBrowserPreviewRequest): string {
  // Root the left file tree at the previewed file's OWN parent directory so the
  // list shows its siblings. rootPath (the project/diff base) is only used as a
  // fallback for a bare filename that has no directory component.
  const slash = request.path.lastIndexOf('/');
  const backslash = request.path.lastIndexOf('\\');
  const idx = Math.max(slash, backslash);
  if (idx > 0) return request.path.slice(0, idx);
  if (idx === 0) return request.path[0] ?? '~';
  return request.rootPath ?? '~';
}

export function updateServerDaemonVersion<T extends { id: string; daemonVersion?: string | null }>(
  servers: T[],
  serverId: string | null | undefined,
  daemonVersion: string | null | undefined,
): T[] {
  if (!serverId || !daemonVersion) return servers;
  return servers.map((server) => (
    server.id === serverId ? { ...server, daemonVersion } : server
  ));
}

interface AuthState {
  userId: string;
  baseUrl: string;
}

interface ServerInfo {
  id: string;
  name: string;
  remark?: string | null;
  status: string;
  lastHeartbeatAt: number | null;
  statusObservedAt?: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt: number;
  isOwner?: boolean;
  blockMyPrivateDevices?: boolean;
  accountUserId?: string;
  accountBadge?: string;
}

interface SharedReturnServer {
  id: string;
  name: string;
}

interface WatchSessionRow {
  serverId: string;
  sessionName: string;
  previewUpdatedAt?: number;
  isSubSession?: boolean;
}

const MOBILE_HIDE_SERVER_BAR_STORAGE_KEY = 'mobile_hide_server_bar';

function loadMobileHideServerBar(): boolean {
  try {
    return localStorage.getItem(MOBILE_HIDE_SERVER_BAR_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

function saveMobileHideServerBar(hidden: boolean): void {
  try {
    localStorage.setItem(MOBILE_HIDE_SERVER_BAR_STORAGE_KEY, hidden ? '1' : '0');
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

function formatSharedAccessError(
  error: unknown,
  t?: (key: string, options?: any) => string,
): string {
  if (error instanceof SharedOpenTimeoutError || (error instanceof Error && error.name === 'SharedOpenTimeoutError')) {
    return t ? t('share.sharedWithMe.openTimeout') : 'Opening collaborative workspace timed out. Please try again.';
  }
  if (error instanceof ApiError) {
    try {
      const parsed = JSON.parse(error.body) as { reason?: unknown; error?: unknown };
      if (typeof parsed?.reason === 'string') {
        const reasonKey = `share.reason.${parsed.reason}`;
        if (t) {
          const translated = t(reasonKey);
          if (translated && translated !== reasonKey) return translated;
        }
      }
    } catch { /* ignore JSON parse error */ }
    return error.body || error.message;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return '';
    }
    return error.message;
  }
  return String(error || (t ? t('share.sharedWithMe.openFailed') : 'share_failed'));
}

function isDefinitiveShareDenial(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 403 || error.status === 404) return true;
  try {
    const parsed = JSON.parse(error.body) as { reason?: unknown; error?: unknown };
    return parsed.reason === 'share-revoked'
      || parsed.reason === 'share-expired'
      || parsed.reason === 'share-target-unavailable'
      || parsed.error === 'forbidden';
  } catch {
    return false;
  }
}

const SHARED_DISCOVERY_RETRY_DELAYS_MS = [1_500, 3_500, 7_000] as const;

function sharedEntryFallbackFromHash(
  entryId: string | null,
  serverId: string | null,
  sessionName: string | null,
): SharedEntrySummary | null {
  if (!entryId || !serverId) return null;
  const target: ShareTarget = sessionName
    ? { kind: 'main', serverId, sessionName }
    : { kind: 'server', serverId };
  return {
    id: entryId,
    serverId,
    serverName: serverId,
    role: 'viewer',
    status: 'active',
    target,
    targetLabel: sessionName ?? serverId,
  };
}

function buildSharedOutStateFromShares(shares: ShareGrantSummary[]): SharedStateSummary | null {
  const activeShares = shares.filter((share) => isShareGrantActive(share));
  if (activeShares.length === 0) return null;
  return {
    status: 'active',
    effectiveRole: activeShares.some((share) => share.role === 'participant') ? 'participant' : 'viewer',
    outgoing: true,
    users: activeShares.map((share) => ({
      id: share.targetUserId,
      displayName: share.targetUserDisplayName,
      role: share.role,
      status: share.status,
    })),
  };
}

function indexManagedSharedStates(shares: ShareGrantSummary[]): Map<string, SharedStateSummary> {
  const grouped = new Map<string, ShareGrantSummary[]>();
  for (const share of shares) {
    if (!isShareGrantActive(share)) continue;
    const key = shareTargetKey(share.target);
    if (!key) continue;
    const existing = grouped.get(key);
    if (existing) existing.push(share);
    else grouped.set(key, [share]);
  }
  const states = new Map<string, SharedStateSummary>();
  for (const [key, groupedShares] of grouped) {
    const state = buildSharedOutStateFromShares(groupedShares);
    if (state) states.set(key, state);
  }
  return states;
}

type RepoPanelTarget = {
  sessionId: string | null;
  projectDir: string;
  initialTab?: RepoPageTabKey;
  initialTabToken: number;
  parentSubId?: string | null;
  parentServerId?: string | null;
};

function getRepoDesktopWindowId(parentSubId?: string | null): string {
  return parentSubId ? DESKTOP_WINDOW_IDS.subsessionRepo(parentSubId) : DESKTOP_WINDOW_IDS.repo;
}

/**
 * The project key the identity editor starts from. A sub-session is not in the
 * main-session list, so it falls back to its own namespace and then to its
 * parent's project (share recipients never see `contextNamespace`; the server
 * replaces the key with the daemon's canonical one on the session-bound route).
 */
function settingsIdentityProjectKey(
  target: { sessionName: string; subId?: string; parentSession?: string | null },
  sessions: ReadonlyArray<{ name: string; project?: string; contextNamespace?: { projectId?: unknown } | null }>,
  subSessions: ReadonlyArray<{ id: string; sessionName: string; parentSession?: string | null; contextNamespace?: { projectId?: unknown } | null }>,
): string | undefined {
  const main = sessions.find((session) => session.name === target.sessionName);
  if (main) return sessionIdentityProjectKey(main) || undefined;
  const sub = subSessions.find((candidate) => candidate.id === target.subId || candidate.sessionName === target.sessionName);
  const own = sub ? sessionIdentityProjectKey({ contextNamespace: sub.contextNamespace }) : '';
  if (own) return own;
  const parentName = sub?.parentSession ?? target.parentSession;
  const parent = parentName ? sessions.find((session) => session.name === parentName) : undefined;
  return (parent && sessionIdentityProjectKey(parent)) || undefined;
}

/** Token-usage bars refresh at most this often; the newest value always wins. */
const SUB_USAGE_COMMIT_INTERVAL_MS = 250;

interface SharedOpenIntent {
  generation: number;
  entryId: string;
  targetKind: string;
  serverId: string;
  preferredSessionName: string | null;
  subSessionId?: string;
  openSubSessionId?: string;
  openSubSessionLayout?: 'normal' | 'maximized';
  source: 'ui' | 'external' | 'startup';
}

type SharedOpenResultStatus = 'opened' | 'superseded' | 'denied' | 'duplicate';

function detectExternalDocShareRouteToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('docShare')?.trim();
    if (fromQuery) return fromQuery;
    const pathMatch = window.location.pathname.match(/^\/doc-share\/([^/?#]+)/);
    if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
  } catch {
    /* ignore */
  }
  return null;
}

interface AuthoritativeMainCatalogState {
  serverId: string;
  complete: boolean;
  confirmedMainNames: ReadonlySet<string> | null;
}

function filterConfirmedMainSessions(
  sessionsList: readonly SessionInfo[],
  catalog: AuthoritativeMainCatalogState | null,
  serverId: string | null,
): readonly SessionInfo[] {
  if (!serverId || catalog?.serverId !== serverId) return [];
  if (catalog.complete || !catalog.confirmedMainNames) return sessionsList;
  const confirmed = catalog.confirmedMainNames;
  return sessionsList.filter((s) => confirmed.has(s.name));
}

function isMainSessionConfirmedByCatalog(
  sessionName: string,
  sessionsList: readonly SessionInfo[],
  catalog: AuthoritativeMainCatalogState | null,
  serverId: string | null,
): boolean {
  if (!serverId || catalog?.serverId !== serverId) return false;
  if (catalog.complete || !catalog.confirmedMainNames) {
    return sessionsList.some((s) => s.name === sessionName);
  }
  return catalog.confirmedMainNames.has(sessionName) && sessionsList.some((s) => s.name === sessionName);
}

interface RestServerSessionRow {
  name: string;
  project_name: string;
  role: string;
  agent_type: string;
  agent_version?: string;
  state: string;
  error?: string | null;
  project_dir?: string;
  runtime_type?: 'process' | 'transport';
  label?: string | null;
  description?: string | null;
}

function mapRestServerSessions(rows: readonly RestServerSessionRow[]): SessionInfo[] {
  return rows.map((s) => ({
    name: s.name,
    project: s.project_name,
    role: s.role as SessionInfo['role'],
    agentType: s.agent_type,
    agentVersion: s.agent_version,
    // Start as 'unknown' — DB state may be stale (idle not persisted back to DB).
    // Daemon will send live state via WebSocket shortly after connecting.
    state: 'unknown' as SessionInfo['state'],
    error: s.state === 'error' ? (s.error ?? null) : null,
    projectDir: s.project_dir,
    runtimeType: s.runtime_type,
    label: s.label ?? null,
    description: s.description ?? null,
    qwenModel: undefined,
    qwenAuthType: undefined,
    qwenAuthLimit: undefined,
    qwenAvailableModels: undefined,
    modelDisplay: undefined,
    planLabel: undefined,
    quotaLabel: undefined,
    quotaUsageLabel: undefined,
    quotaMeta: undefined,
  }));
}

export function App() {
  const [accountRemountKey, setAccountRemountKey] = useState(0);
  const [externalDocShareToken, setExternalDocShareToken] = useState<string | null>(() =>
    detectExternalDocShareRouteToken(),
  );

  useEffect(() => () => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.remove('pro-unlocked');
      const themeColorMeta = document.querySelector('meta[name="theme-color"]');
      if (themeColorMeta) {
        themeColorMeta.setAttribute('content', '#0a0e1a');
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncExternalDocShareRoute = () => {
      setExternalDocShareToken(detectExternalDocShareRouteToken());
    };
    syncExternalDocShareRoute();
    window.addEventListener('popstate', syncExternalDocShareRoute);
    window.addEventListener('hashchange', syncExternalDocShareRoute);
    return () => {
      window.removeEventListener('popstate', syncExternalDocShareRoute);
      window.removeEventListener('hashchange', syncExternalDocShareRoute);
    };
  }, []);

  if (externalDocShareToken) {
    if (typeof window !== 'undefined') {
      configureApi(window.location.origin);
    }
    return <ExternalDocShareSpace token={externalDocShareToken} />;
  }

  return <InternalMainApp key={accountRemountKey} onRemountAccountRoot={() => setAccountRemountKey((k) => k + 1)} />;
}

function InternalMainApp({ onRemountAccountRoot }: { onRemountAccountRoot?: () => void }) {
  recordPerfRender('App');
  const { t: trans, i18n } = useTranslation();
  const transRef = useRef(trans);
  transRef.current = trans;
  const remoteDesktopConnectionManagerRef = useRef<RemoteDesktopConnectionManager | null>(null);
  if (!remoteDesktopConnectionManagerRef.current) {
    remoteDesktopConnectionManagerRef.current = new RemoteDesktopConnectionManager();
  }
  const remoteDesktopConnectionManager = remoteDesktopConnectionManagerRef.current;
  /** Server ids this account actually owns, sourced only from /api/server. */
  const ownedServerIdsRef = useRef<Set<string>>(new Set());
  const primaryServersRef = useRef<ServerInfo[]>([]);
  const companionServersRef = useRef<ServerInfo[]>([]);
  const companionServerIdsRef = useRef<Set<string>>(new Set());
  const primarySharedEntriesRef = useRef<SharedEntrySummary[]>([]);
  const companionSharedEntriesRef = useRef<SharedEntrySummary[]>([]);
  const [companionAccounts, setCompanionAccounts] = useState<CompanionAccountInfo[]>([]);
  const companionAccountsRef = useRef<CompanionAccountInfo[]>([]);
  companionAccountsRef.current = companionAccounts;
  const [companionMachines, setCompanionMachines] = useState<MachineListItem[]>([]);
  const companionLoadSeqRef = useRef(0);
  const primaryAccountBadgeRef = useRef<string | null>(null);
  /** Settled baseline of owned server IDs after initial sync; null until first inventory arrives. */
  const knownOwnedServerIdsRef = useRef<Set<string> | null>(null);
  const queuedNewDeviceIdsRef = useRef<Set<string>>(new Set());
  const controlledMachineServerIdsRef = useRef<string[]>([]);
  const [controlledMachineServerIds, setControlledMachineServerIds] = useState<string[]>([]);
  const [pushEnabledServers, setPushEnabledServers] = useState<string[] | null>(() => (
    typeof getLocalPushEnabledServers === 'function' ? getLocalPushEnabledServers() : null
  ));
  const pushEnabledServersRef = useRef<string[] | null>(pushEnabledServers);
  pushEnabledServersRef.current = pushEnabledServers;
  const [pushPreferences, setPushPreferences] = useState<PushNotificationType[]>(() => (
    typeof getLocalPushNotificationPreferences === 'function' ? getLocalPushNotificationPreferences() : []
  ));
  const pushPreferencesRef = useRef<PushNotificationType[]>(pushPreferences);
  pushPreferencesRef.current = pushPreferences;
  const pushPrefVersionRef = useRef(0);
  const [pushPrefsHydrated, setPushPrefsHydrated] = useState(false);
  const applyMainSessionsOnlyFromNative = useCallback((mainSessionsOnly: boolean) => {
    if (typeof noteNativeProLiveActivityPreferenceConfirmed === 'function') {
      noteNativeProLiveActivityPreferenceConfirmed(mainSessionsOnly);
    }
    pushPrefVersionRef.current += 1;
    const current = pushPreferencesRef.current;
    const currentlyMainOnly = !current.includes(PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION);
    if (currentlyMainOnly === mainSessionsOnly) return;
    const next: PushNotificationType[] = mainSessionsOnly
      ? current.filter((item) => item !== PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION)
      : [...current, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION];
    pushPreferencesRef.current = next;
    setPushPreferences(next);
    if (typeof syncPushNotificationPreferences === 'function') {
      void syncPushNotificationPreferences(next);
    }
  }, []);
  const [newDevicePushPrompts, setNewDevicePushPrompts] = useState<PendingNewDevicePushPrompt[]>([]);
  const [newDevicePushSaving, setNewDevicePushSaving] = useState(false);
  const newDevicePushSavingRef = useRef(false);
  // Only successful share discovery updates this set; a transient fetch failure
  // must not erase navigation back to a server the user just left.
  const sharedNavigationServerIdsRef = useRef<Set<string>>(new Set());
  const initialHashStateRef = useRef(resolveInitialRouteState());
  const initialSharedTabRestoreRef = useRef(readSharedTabRestoreMarker());
  const ownedServerEpochRef = useRef(0);
  const wsAuthoritativeServerEpochRef = useRef<{ serverId: string; epoch: number } | null>(null);
  const sharedOpenGenerationRef = useRef(0);
  const sharedOpenAbortRef = useRef<AbortController | null>(null);
  const sharedOpenIntentRef = useRef<SharedOpenIntent | null>(null);
  useEffect(() => {
    return () => {
      sharedOpenAbortRef.current?.abort();
      sharedOpenAbortRef.current = null;
      sharedOpenGenerationRef.current += 1;
      sharedOpenIntentRef.current = null;
    };
  }, []);
  /** Invalidates asynchronous external-route authorization after a newer navigation. */
  const externalRouteGenerationRef = useRef(0);
  /** Deduplicates the hashchange/popstate pair emitted for one route transition. */
  const externalRouteInFlightKeyRef = useRef<string | null>(null);
  const [globalFontPrefs] = useFontPrefs('chat', DEFAULT_CHAT_FONT);
  useEffect(() => {
    applyGlobalFontPrefs(globalFontPrefs);
  }, [globalFontPrefs.family, globalFontPrefs.cjkFamily]);
  const [globalFontDelta] = useGlobalFontDelta();
  useEffect(() => {
    applyGlobalFontDelta(globalFontDelta);
  }, [globalFontDelta]);
  const [uiScale] = useUiScale();
  useEffect(() => {
    applyUiScale(uiScale);
  }, [uiScale]);
  const [auth, setAuth] = useState<AuthState | null>(() => {
    try {
      const raw = localStorage.getItem('rcc_auth');
      const state = raw ? (JSON.parse(raw) as AuthState) : null;
      if (state) {
        configureApi(state.baseUrl);
        configureExpectedUserId(state.userId);
      }
      return state;
    } catch {
      return null;
    }
  });
  const authRef = useRef(auth);
  authRef.current = auth;
  const appMountedRef = useRef(true);
  useEffect(() => {
    appMountedRef.current = true;
    return () => {
      appMountedRef.current = false;
    };
  }, []);
  const sharedDiscoveryAbortRef = useRef<AbortController | null>(null);
  const sharedDiscoveryInFlightRef = useRef<{
    controller: AbortController;
    promise: Promise<void>;
    userId: string | null;
    baseUrl: string | null;
  } | null>(null);
  const sharedDiscoveryRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sharedDiscoveryRetryCountRef = useRef(0);
  const [sharedDiscoveryRetryPending, setSharedDiscoveryRetryPending] = useState(false);
  const sharedEntriesSuccessSeqRef = useRef(0);
  const [sharedEntriesSuccessSeq, setSharedEntriesSuccessSeq] = useState(0);
  const sharedDiscoveryGenerationRef = useRef(0);
  const sharedFallbackRecoveryEpochRef = useRef(0);
  const downgradedFallbackShareRef = useRef<{
    entryId: string;
    serverId: string;
    requestedSessionName: string | null;
    committed: boolean;
    recoveryEpoch: number;
    lastAttemptedDiscoverySeq: number;
  } | null>(null);
  const cancelDowngradedFallbackRecovery = useCallback(() => {
    sharedFallbackRecoveryEpochRef.current += 1;
    downgradedFallbackShareRef.current = null;
  }, []);
  useEffect(() => {
    return () => {
      sharedDiscoveryAbortRef.current?.abort();
      sharedDiscoveryAbortRef.current = null;
      sharedDiscoveryInFlightRef.current = null;
      if (sharedDiscoveryRetryTimerRef.current) {
        clearTimeout(sharedDiscoveryRetryTimerRef.current);
        sharedDiscoveryRetryTimerRef.current = null;
      }
    };
  }, []);
  const [daemonUpgradeRequests, setDaemonUpgradeRequests] = useState<Record<string, DaemonUpgradeRequestState>>({});
  const [daemonUpgradeConfirmTarget, setDaemonUpgradeConfirmTarget] = useState<ServerInfo | 'all' | null>(null);
  const supervisionCacheUserRef = useRef<string | null>(auth?.userId ?? null);
  useEffect(() => {
    const previousUserId = supervisionCacheUserRef.current;
    const nextUserId = auth?.userId ?? null;
    if (previousUserId && previousUserId !== nextUserId) {
      clearSupervisionTaskConsoleCacheForUser(previousUserId);
    }
    if (!nextUserId) clearAllSupervisionTaskConsoleCaches();
    supervisionCacheUserRef.current = nextUserId;
  }, [auth?.userId]);
  const [initialAuthVerificationPending, setInitialAuthVerificationPending] = useState(
    () => !isNative(),
  );
  const initialAuthVerificationPendingRef = useRef(initialAuthVerificationPending);
  initialAuthVerificationPendingRef.current = initialAuthVerificationPending;
  // Set only once mount verification has actually concluded 401 AND a login
  // had just set `rcc_login_session_not_stuck` before its own reload -- never
  // on a bare 401 (that is the normal state of every logged-out visitor), and
  // never before verification settles (or a session that DID stick would
  // flash the message for the instant LoginPage mounts ahead of /me).
  const [sessionNotStuck, setSessionNotStuck] = useState(false);
  const authMutationGenerationRef = useRef(0);
  const activeAuthAttemptSettlementsRef = useRef(new Set<Promise<void>>());
  const authCredentialCleanupCountRef = useRef(0);
  const [authCredentialCleanupPending, setAuthCredentialCleanupPending] = useState(false);
  const holdAuthCredentialCleanupGate = useCallback(() => {
    authCredentialCleanupCountRef.current += 1;
    setAuthCredentialCleanupPending(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      authCredentialCleanupCountRef.current = Math.max(
        0,
        authCredentialCleanupCountRef.current - 1,
      );
      if (authCredentialCleanupCountRef.current === 0) {
        setAuthCredentialCleanupPending(false);
      }
    };
  }, []);
  const beginAuthAttempt = useCallback(() => {
    // Explicit user authentication outranks startup verification and every
    // older login attempt. Claim a generation at admission time rather than
    // at success: an already pending /me response must not be able to commit
    // the previous cookie identity while this attempt is in flight.
    authMutationGenerationRef.current += 1;
    const generation = authMutationGenerationRef.current;
    let finished = false;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    activeAuthAttemptSettlementsRef.current.add(settled);
    return {
      isCurrent: () => generation === authMutationGenerationRef.current,
      finish: () => {
        if (finished) return;
        finished = true;
        activeAuthAttemptSettlementsRef.current.delete(settled);
        resolveSettled();
      },
    };
  }, []);
  const [managedSharesState, setManagedSharesState] = useState<{
    serverId: string | null;
    loaded: boolean;
    shares: ShareGrantSummary[];
  }>({ serverId: null, loaded: false, shares: [] });
  const managedShares = managedSharesState.shares;
  // In-memory-only incognito preservation across server switches & reconnects.
  // Never written to localStorage / sessionStorage / IndexedDB.
  const incognitoOpenSubWindowsRef = useRef<Map<string, Set<string>>>(new Map());
  const incognitoMaximizedSubWindowsRef = useRef<Map<string, Set<string>>>(new Map());
  const incognitoActiveSessionByServerRef = useRef<Map<string, string>>(new Map());
  const incognitoMainSessionsByServerRef = useRef<Map<string, SessionInfo[]>>(new Map());
  const sessionsRef = useRef<SessionInfo[]>([]);
  const sessionsServerIdRef = useRef<string | null>(null);
  const manualStoppedMainSessionsRef = useRef<Set<string>>(new Set());
  const clearAuthState = useCallback(async (
    reason?: string,
    options?: {
      preserveSharedNavigation?: boolean;
      preserveCredentials?: boolean;
      credentialServerUrl?: string | null;
    },
  ) => {
    // Authentication is authority, but it is not navigation state. In
    // particular, a refresh can discover an expired cookie before LoginPage
    // completes a fresh sign-in. Clearing the explicit shared hash here used
    // to turn `#/server/session?shared=entry` into the dashboard URL, so the
    // post-login render had no route left to restore. Preserve only the route
    // that is still explicitly present in this tab; /api/shares/open remains
    // the sole authority after authentication succeeds.
    console.warn('[auth] clearing auth state', reason ?? '');
    // Capture the navigation intent and revoke the old authority synchronously.
    // Credential deletion can involve native IPC; an in-flight shared open must
    // already be fenced out while those asynchronous operations are pending.
    const hashRoute = readHashState();
    const sharedRoute = hashRoute.serverId ? hashRoute : readTabRouteState();
    const preserveSharedRoute = options?.preserveSharedNavigation !== false && Boolean(
      sharedRoute.serverId && sharedRoute.sharedEntryId,
    );
    const sharedRestoreMarker = preserveSharedRoute
      ? readSharedTabRestoreMarker()
      : null;
    // Do not expose LoginPage until every cleanup started for the old authority
    // has completed. Native credential deletion is unconditional, so allowing a
    // fresh login while it is in flight could delete the newly stored key.
    const releaseCleanupGate = holdAuthCredentialCleanupGate();
    const stopPushPromise = isNative() ? stopAndroidBackgroundPushOnLogout().catch(() => {}) : Promise.resolve();
    authMutationGenerationRef.current += 1;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    ownedServerEpochRef.current += 1;
    wsAuthoritativeServerEpochRef.current = null;
    const staleAuthAttempts = [...activeAuthAttemptSettlementsRef.current];
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    sharedDiscoveryAbortRef.current?.abort();
    sharedDiscoveryAbortRef.current = null;
    sharedDiscoveryGenerationRef.current += 1;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);
    clearApiKey();
    configureExpectedUserId(null);
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    safeLocalStorageRemoveItem('rcc_auth');
    safeLocalStorageRemoveItem('rcc_server');
    safeLocalStorageRemoveItem('rcc_server_name');
    safeLocalStorageRemoveItem('rcc_session');
    clearSharedTabRestoreMarker();
    clearMessagePinsCache();
    clearMessagePinNavigation();
    clearCachedDaemonCapabilities();
    if (options?.preserveCredentials !== true) {
      clearCachedServerSessions();
    }
    // Discard any identity-bound external deep link on auth failure/expiry while preserving unauthenticated startup launches.
    const survivingLinks = pendingExternalDeepLinksRef.current.filter((entry) => entry.boundUserId === null);
    if (survivingLinks.length !== pendingExternalDeepLinksRef.current.length) {
      updatePendingExternalDeepLinks(survivingLinks);
    }
    if (!survivingLinks.some((entry) => entry.source === 'web')) {
      clearPendingWebDeepLink();
    }
    const activeAuthUserId = authRef.current?.userId ?? null;
    // A shared hash is only a navigation intent. Everything learned under the
    // expired identity is discarded before asynchronous credential cleanup.
    setAuth(null);
    authRef.current = null;
    clearCompanionAccountState();
    setRenameServerTarget(null);
    primarySharedEntriesRef.current = [];
    companionSharedEntriesRef.current = [];
    setSharedEntries([]);
    primaryServersRef.current = [];
    companionServersRef.current = [];
    companionServerIdsRef.current = new Set();
    setCompanionAccounts([]);
    setCompanionMachines([]);
    setServers([]);
    ownedServerIdsRef.current = new Set();
    sharedNavigationServerIdsRef.current = new Set();
    setServersLoaded(false);
    setServersSynced(false);
    sessionsServerIdRef.current = null;
    sessionsRef.current = [];
    setSessions([]);
    setSessionsLoaded(false);
    setAuthoritativeMainCatalog(null);
    setSharedActiveDispatchIds(new Map());
    setOpeningSharedEntryId(null);
    setSharedEntriesLoading(false);
    setSharedEntriesLoaded(false);
    setSharedReturnServer(null);
    setShowSharedReturnGuide(false);
    setOpenSubIds(new Set());
    setMaximizedSubIds(new Set());
    incognitoOpenSubWindowsRef.current.clear();
    incognitoMaximizedSubWindowsRef.current.clear();
    incognitoActiveSessionByServerRef.current.clear();
    incognitoMainSessionsByServerRef.current.clear();
    manualStoppedMainSessionsRef.current.clear();
    setDiscussions([]);
    setRepoContexts(new Map());
    repoContextsByServerRef.current.clear();
    repoContextsOwnerServerIdRef.current = null;
    lastKnownSidebarScopeByServerRef.current.clear();
    clearFileBrowserCache();
    clearRepoPageCache();
    clearSharedChangesCache();
    clearSessionRepoContexts();
    setShowTaskMode(false);
    clearTaskModeOpenPersistence();
    clearGlobalTaskModeSessionState();
    if (preserveSharedRoute) {
      initialHashStateRef.current = sharedRoute;
      initialSharedTabRestoreRef.current = sharedRestoreMarker;
      sharedHashRestoreStartedRef.current = false;
    } else {
      const emptyRoute = { serverId: null, sessionName: null, sharedEntryId: null };
      initialHashStateRef.current = emptyRoute;
      initialSharedTabRestoreRef.current = null;
      sharedHashRestoreStartedRef.current = false;
      writeHashState(null, null, null);
    }
    setSelectedServerId(preserveSharedRoute ? sharedRoute.serverId : null);
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setSelectedServerName(null);
    setSelectedShareTarget(null);
    setSelectedSharedEntryId(preserveSharedRoute ? sharedRoute.sharedEntryId : null);
    if (preserveSharedRoute) setActiveSessionState(sharedRoute.sessionName);
    setSharedHashRestorePending(preserveSharedRoute);
    setSharedEntries([]);
    setSharedEntriesError(null);
    setManagedSharesState({ serverId: null, loaded: false, shares: [] });
    setManualDashboard(false);
    dashboardReturnWorkspaceRef.current = null;
    pendingDashboardTabCandidateRef.current = null;
    setAutoEnteringRecent(false);
    try {
      // If an invalidated login was already inside a native credential write,
      // let it settle first so this cleanup is guaranteed to be the last writer.
      await Promise.allSettled([...staleAuthAttempts, stopPushPromise]);
      if (!options?.preserveCredentials) {
        if (isNative()) {
          await runWithServerAuthStorageLock(options?.credentialServerUrl, async () => {
            await clearStoredAuthForServer(options?.credentialServerUrl, activeAuthUserId, { clearActiveSession: true });
          });
        } else {
          await clearStoredAuthForServer(options?.credentialServerUrl, activeAuthUserId, { clearActiveSession: true });
        }
      }
    } finally {
      releaseCleanupGate();
    }
  }, [holdAuthCredentialCleanupGate]);

  // Native: server URL state and readiness flag
  const [nativeServerUrl, setNativeServerUrl] = useState<string | null>(null);
  const nativeServerUrlRef = useRef<string | null>(null);
  nativeServerUrlRef.current = nativeServerUrl;
  const nativeResolvedServerUrlRef = useRef<string | null>(null);
  const nativeServerUrlLoadedRef = useRef(!isNative());
  const [nativeReady, setNativeReady] = useState(!isNative()); // web is immediately ready
  const nativeReadyRef = useRef(nativeReady);
  nativeReadyRef.current = nativeReady;
  const [splashDone, setSplashDone] = useState(false);

  const connectNativeServer = useCallback(async (url: string) => {
    const releaseCleanupGate = holdAuthCredentialCleanupGate();
    const attempt = beginAuthAttempt();
    nativeResolvedServerUrlRef.current = url;
    nativeServerUrlLoadedRef.current = true;
    nativeServerUrlRef.current = url;
    setNativeServerUrl(url);
    configureApi(url);
    configureExpectedUserId(null);
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    clearApiKey();
    clearCachedDaemonCapabilities();
    try {
      const storedKey = await runWithServerAuthStorageLock(url, () => getAuthKey(url));
      if (!storedKey || !attempt.isCurrent()) return;
      configureApiKey(storedKey);
      try {
        const user = await apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me');
        if (!attempt.isCurrent()) return;
        const authState: AuthState = { userId: user.id, baseUrl: url };
        authMutationGenerationRef.current += 1;
        configureExpectedUserId(user.id);
        setFileRelayUser(user.id);
        setServerR2RelayEnabled(user.r2RelayEnabled === true);
        localStorage.setItem('rcc_auth', JSON.stringify(authState));
        setAuth(authState);
      } catch (err) {
        // A network outage must not destroy a still-valid saved session. Only
        // the selected server's authoritative 401 invalidates its credentials.
        // apiFetch notifies the global expiry handler before throwing, so the
        // attempt may already be stale here; the URL-scoped deletion is still
        // required and cannot affect a different server selected afterward.
        if (err instanceof ApiError && err.status === 401) {
          await runWithServerAuthStorageLock(url, () => clearStoredAuthForServer(url, null, { clearActiveSession: true }));
        }
        if (!attempt.isCurrent()) return;
        clearApiKey();
      }
    } finally {
      attempt.finish();
      releaseCleanupGate();
    }
  }, [beginAuthAttempt, holdAuthCredentialCleanupGate]);

  const [servers, setServers] = useState<ServerInfo[]>([]);
  const serversRef = useRef<ServerInfo[]>(servers);
  serversRef.current = servers;
  const [serversLoaded, setServersLoaded] = useState(false);
  const serversLoadedRef = useRef(serversLoaded);
  serversLoadedRef.current = serversLoaded;
  const [serversSynced, setServersSynced] = useState(false);
  const [selectedServerId, setSelectedServerId] = useState<string | null>(
    () => initialHashStateRef.current.serverId,
  );
  const selectedServerIdRef = useRef<string | null>(selectedServerId);
  const [selectedServerName, setSelectedServerName] = useState<string | null>(
    () => localStorage.getItem('rcc_server_name'),
  );
  const [autoEnteringRecent, setAutoEnteringRecent] = useState(false);
  const [manualDashboard, setManualDashboard] = useState(false);
  const autoEntryRunRef = useRef(0);
  const [showMobileServerMenu, setShowMobileServerMenu] = useState(false);
  const [mobileServerMenuTab, setMobileServerMenuTab] = useState<MobileServerMenuTab>('servers');
  const [showMobileFileBrowser, setShowMobileFileBrowser] = useState(false);
  const [showQrScanner, setShowQrScanner] = useState(false);
  const [qrAuthModalTarget, setQrAuthModalTarget] = useState<{ sessionId: string; qrSecret: string } | null>(null);
  const [showCloudDocs, setShowCloudDocs] = useState(false);
  const [cloudDocsPreviewActive, setCloudDocsPreviewActive] = useState(false);
  const [showTaskMode, setShowTaskMode] = useState(() =>
    readInitialTaskModeOpen({ isSharedRoute: Boolean(initialHashStateRef.current.sharedEntryId) }),
  );
  useEffect(() => {
    syncTaskModeOpenPersistence(showTaskMode);
  }, [showTaskMode]);
  const [pinchTouchSupported, setPinchTouchSupported] = useState(() => isPinchTouchSupported());
  useEffect(() => subscribeDeviceLayoutChange(() => {
    setPinchTouchSupported(isPinchTouchSupported());
  }), []);
  const [pinchHintUsed, setPinchHintUsed] = useState(() => readPinchTaskModeHintUsed());
  const markPinchHintUsed = useCallback(() => {
    markPinchTaskModeHintUsed();
    setPinchHintUsed(true);
  }, []);
  const [globalTaskSnapshot, setGlobalTaskSnapshot] = useState<{
    allTasks: GlobalTaskSummaryRow[];
    activeTasks: GlobalTaskSummaryRow[];
    brains: GlobalTaskBrainSummary[];
    servers: GlobalTaskServerSummary[];
    latestBrainTexts: Record<string, GlobalTaskBrainTextEvent>;
    stats: GlobalTaskCompletionStats | null;
  }>(() => {
    const initial = globalTaskModeStore.getState();
    return {
      allTasks: initial.tasks,
      activeTasks: initial.tasks.filter((t) => !t.isTerminal),
      brains: initial.brains,
      servers: initial.servers,
      latestBrainTexts: initial.latestBrainTexts,
      stats: initial.stats,
    };
  });
  useEffect(() => {
    let prevTasks = globalTaskModeStore.getState().tasks;
    let prevBrains = globalTaskModeStore.getState().brains;
    let prevServers = globalTaskModeStore.getState().servers;
    let prevLatestBrainTexts = globalTaskModeStore.getState().latestBrainTexts;
    let prevStats = globalTaskModeStore.getState().stats;
    const syncSnapshot = (state: {
      tasks: GlobalTaskSummaryRow[];
      brains: GlobalTaskBrainSummary[];
      servers: GlobalTaskServerSummary[];
      latestBrainTexts: Record<string, GlobalTaskBrainTextEvent>;
      stats: GlobalTaskCompletionStats | null;
    }) => {
      prevTasks = state.tasks;
      prevBrains = state.brains;
      prevServers = state.servers;
      prevLatestBrainTexts = state.latestBrainTexts;
      prevStats = state.stats;
      setGlobalTaskSnapshot({
        allTasks: state.tasks,
        activeTasks: state.tasks.filter((t) => !t.isTerminal),
        brains: state.brains,
        servers: state.servers,
        latestBrainTexts: state.latestBrainTexts,
        stats: state.stats,
      });
    };
    const unsubscribe = globalTaskModeStore.subscribe((next) => {
      if (
        next.tasks === prevTasks
        && next.brains === prevBrains
        && next.servers === prevServers
        && next.latestBrainTexts === prevLatestBrainTexts
        && next.stats === prevStats
      ) return;
      syncSnapshot(next);
    });
    const current = globalTaskModeStore.getState();
    if (
      current.tasks !== prevTasks
      || current.brains !== prevBrains
      || current.servers !== prevServers
      || current.latestBrainTexts !== prevLatestBrainTexts
      || current.stats !== prevStats
    ) {
      syncSnapshot(current);
    }
    return unsubscribe;
  }, []);
  const activeGlobalTasks = globalTaskSnapshot.activeTasks;
  const taskModeEntrySummary = useMemo(() => ({
    attentionCount: activeGlobalTasks.filter((t) => t.needsAttention).length,
    activeCount: activeGlobalTasks.length,
  }), [activeGlobalTasks]);
  const hasTaskModeAttention = taskModeEntrySummary.attentionCount > 0;
  const taskModeBadgeCount = taskModeEntrySummary.attentionCount > 0
    ? taskModeEntrySummary.attentionCount
    : taskModeEntrySummary.activeCount;
  const showCloudDocsRef = useRef(showCloudDocs);
  showCloudDocsRef.current = showCloudDocs;
  const [cloudDocsRequest, setCloudDocsRequest] = useState<{ docId: string; seq: number } | null>(null);
  const cloudDocsRequestSeqRef = useRef(0);
  useEffect(() => {
    if (!showCloudDocs) {
      setCloudDocsRequest(null);
      setCloudDocsPreviewActive(false);
    }
  }, [showCloudDocs]);
  const [desktopCloudDocsMaximized, setDesktopCloudDocsMaximized] = useState(false);
  const [cloudDocsGeometryRequest, setCloudDocsGeometryRequest] = useState<{
    version: number;
    geometry: WindowGeometry;
  } | null>(null);
  // On phones the console is a large overlay: never re-open it by itself at
  // launch (owner: load silently, no big box on open). Desktop keeps the remembered side-panel state.
  const [showSupervisionTaskConsole, setShowSupervisionTaskConsole] = useState(
    () => !isMobileDevice() && loadSupervisionTaskConsolePreferences(supervisionTaskConsolePreferenceBounds()).open,
  );
  const closeSupervisionTaskConsole = useCallback(() => {
    const bounds = supervisionTaskConsolePreferenceBounds();
    const preferences = loadSupervisionTaskConsolePreferences(bounds);
    saveSupervisionTaskConsolePreferences({ ...preferences, open: false }, bounds);
    setShowSupervisionTaskConsole(false);
  }, []);
  const [shareDialogTarget, setShareDialogTarget] = useState<ShareDialogTarget | null>(null);
  const [selectedShareTarget, setSelectedShareTarget] = useState<ShareTarget | null>(null);
  const selectedShareTargetRef = useRef(selectedShareTarget);
  selectedShareTargetRef.current = selectedShareTarget;
  const [selectedShareCoverageRole, setSelectedShareCoverageRole] = useState<ShareRole | null>(null);
  const selectedShareCoverageRoleRef = useRef(selectedShareCoverageRole);
  selectedShareCoverageRoleRef.current = selectedShareCoverageRole;
  const [selectedSharedEntryId, setSelectedSharedEntryId] = useState<string | null>(
    () => initialHashStateRef.current.sharedEntryId,
  );
  const selectedSharedEntryIdRef = useRef(selectedSharedEntryId);
  selectedSharedEntryIdRef.current = selectedSharedEntryId;
  const [deniedSharedEntryIds, setDeniedSharedEntryIds] = useState<ReadonlySet<string>>(() => new Set());
  const deniedSharedEntryIdsRef = useRef<ReadonlySet<string>>(deniedSharedEntryIds);
  deniedSharedEntryIdsRef.current = deniedSharedEntryIds;
  const observedActiveSharedEntryIdsRef = useRef<Set<string>>(new Set());
  const observedSharedEntriesByIdRef = useRef<Map<string, SharedEntrySummary>>(new Map());
  const [authorizedScopedSubState, setAuthorizedScopedSubState] = useState<{
    targetKey: string | null;
    ids: ReadonlySet<string>;
  }>(() => ({ targetKey: null, ids: new Set() }));
  const [sharedHashRestorePending, setSharedHashRestorePending] = useState(
    () => Boolean(initialHashStateRef.current.serverId),
  );
  const sharedHashRestoreStartedRef = useRef(false);
  const [sharedReturnServer, setSharedReturnServer] = useState<SharedReturnServer | null>(null);
  const [showSharedReturnGuide, setShowSharedReturnGuide] = useState(false);
  const [sharedEntries, setSharedEntries] = useState<SharedEntrySummary[]>([]);
  const sharedEntriesRef = useRef(sharedEntries);
  sharedEntriesRef.current = sharedEntries;
  const lastSharedEntryIdByServerRef = useRef<Map<string, string>>(new Map());
  const visitedSharedSessionsByServerRef = useRef<Map<string, Map<string, SessionInfo>>>(new Map());
  const visitedSharedSubSessionsByServerRef = useRef<Map<string, Map<string, SubSession>>>(new Map());
  const [sharedEntriesLoading, setSharedEntriesLoading] = useState(false);
  const [sharedEntriesLoaded, setSharedEntriesLoaded] = useState(false);
  const [sharedEntriesError, setSharedEntriesError] = useState<string | null>(null);
  const activeSharedEntryConfirmedRevoked = useMemo(() => {
    if (!selectedSharedEntryId || !sharedEntriesLoaded) return false;
    if (deniedSharedEntryIds.has(selectedSharedEntryId)) return true;
    const matching = sharedEntries.find((entry) => entry.id === selectedSharedEntryId);
    if (matching) return matching.status !== 'active';
    return observedActiveSharedEntryIdsRef.current.has(selectedSharedEntryId);
  }, [deniedSharedEntryIds, selectedSharedEntryId, sharedEntries, sharedEntriesLoaded]);
  const activeSharedEntryConfirmedRevokedRef = useRef(activeSharedEntryConfirmedRevoked);
  activeSharedEntryConfirmedRevokedRef.current = activeSharedEntryConfirmedRevoked;
  const revokedSharedTargetsForServer = useMemo(() => {
    const revokedSessionNames = new Set<string>();
    const revokedSubSessionIds = new Set<string>();
    if (!selectedServerId || ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId) || !sharedEntriesLoaded) {
      return { revokedSessionNames, revokedSubSessionIds };
    }
    const currentById = new Map<string, SharedEntrySummary>();
    const activeEntries: SharedEntrySummary[] = [];
    for (const entry of sharedEntries) {
      if (entry.serverId !== selectedServerId) continue;
      currentById.set(entry.id, entry);
      if (entry.status === 'active' && !deniedSharedEntryIds.has(entry.id)) {
        activeEntries.push(entry);
      }
    }
    const activeMainNames = new Set<string>();
    const activeSubIds = new Set<string>();
    const hasActiveServerGrant = activeEntries.some((entry) => entry.target.kind === 'server');
    for (const entry of activeEntries) {
      if (entry.target.kind === 'main') activeMainNames.add(entry.target.sessionName);
      if (entry.target.kind === 'subsession') {
        activeSubIds.add(entry.target.subSessionId);
        if (entry.parentSessionName) activeMainNames.add(entry.parentSessionName);
      }
    }
    if (!hasActiveServerGrant) {
      const checkRevoked = (entry: SharedEntrySummary) => {
        if (entry.target.kind === 'main' && !activeMainNames.has(entry.target.sessionName)) {
          revokedSessionNames.add(entry.target.sessionName);
        }
        if (entry.target.kind === 'subsession' && !activeSubIds.has(entry.target.subSessionId)) {
          const stillCoveredByParent = Boolean(entry.parentSessionName && activeMainNames.has(entry.parentSessionName));
          if (!stillCoveredByParent) revokedSubSessionIds.add(entry.target.subSessionId);
        }
      };
      for (const entry of currentById.values()) {
        if (entry.status !== 'active' || deniedSharedEntryIds.has(entry.id)) checkRevoked(entry);
      }
      for (const prev of observedSharedEntriesByIdRef.current.values()) {
        if (prev.serverId !== selectedServerId) continue;
        if (!currentById.has(prev.id)) checkRevoked(prev);
      }
      if (activeSharedEntryConfirmedRevoked && selectedShareTarget?.kind === 'main' && !activeMainNames.has(selectedShareTarget.sessionName)) {
        revokedSessionNames.add(selectedShareTarget.sessionName);
      }
      if (activeSharedEntryConfirmedRevoked && selectedShareTarget?.kind === 'subsession' && !activeSubIds.has(selectedShareTarget.subSessionId)) {
        revokedSubSessionIds.add(selectedShareTarget.subSessionId);
      }
    }
    return { revokedSessionNames, revokedSubSessionIds };
  }, [activeSharedEntryConfirmedRevoked, deniedSharedEntryIds, selectedServerId, selectedShareTarget, sharedEntries, sharedEntriesLoaded]);
  const revokedSharedTargetsForServerRef = useRef(revokedSharedTargetsForServer);
  revokedSharedTargetsForServerRef.current = revokedSharedTargetsForServer;
  const scopedAuthorizedSubIds = useMemo<ReadonlySet<string>>(() => {
    const activeTargetKey = selectedShareTarget ? shareTargetKey(selectedShareTarget) : null;
    if (!activeTargetKey || authorizedScopedSubState.targetKey !== activeTargetKey) {
      return new Set<string>();
    }
    const next = new Set<string>();
    for (const id of authorizedScopedSubState.ids) {
      if (!revokedSharedTargetsForServer.revokedSubSessionIds.has(id)) next.add(id);
    }
    return next;
  }, [authorizedScopedSubState, revokedSharedTargetsForServer.revokedSubSessionIds, selectedShareTarget]);
  const scopedAuthorizedSubIdsRef = useRef<ReadonlySet<string>>(scopedAuthorizedSubIds);
  scopedAuthorizedSubIdsRef.current = scopedAuthorizedSubIds;
  const [presenceTick, setPresenceTick] = useState(0);
  const [openingSharedEntryId, setOpeningSharedEntryId] = useState<string | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileFoldedOpen, setMobileFoldedOpen] = useState(false);
  const closeMobileServerMenu = useCallback(() => {
    setShowMobileServerMenu(false);
    setMobileServerMenuTab('servers');
    setMobileFoldedOpen(false);
  }, []);
  const toggleMobileServerMenu = useCallback(() => {
    setShowMobileServerMenu((o) => !o);
    setMobileServerMenuTab('servers');
    setMobileFoldedOpen(false);
  }, []);
  const [mobileHideServerBar, setMobileHideServerBar] = useState(loadMobileHideServerBar);
  const [mobileHideTabBar, setMobileHideTabBar] = useState(() => localStorage.getItem('mobile_hide_tab_bar') === '1');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => loadSidebarCollapsed());
  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => !prev);
  }, []);
  useEffect(() => {
    saveSidebarCollapsed(sidebarCollapsed);
  }, [sidebarCollapsed]);
  const [showDesktopFileBrowser, setShowDesktopFileBrowser] = useState(false);
  const [desktopFileBrowserMaximized, setDesktopFileBrowserMaximized] = useState(false);
  const [maximizedSubIds, setMaximizedSubIds] = useState<Set<string>>(() => (
    loadPersistedMaximizedSubSessionIds(selectedServerId, initialHashStateRef.current.sessionName)
  ));
  const [subSessionBarCollapsed, setSubSessionBarCollapsed] = useState(() => {
    try {
      const raw = localStorage.getItem(SUBSESSION_BAR_COLLAPSED_STORAGE_KEY);
      const migrated = localStorage.getItem(SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY) === '1';
      if (raw !== null) {
        const value = JSON.parse(raw) === true;
        // Before v2, the desktop default was expanded and indistinguishable
        // from an explicit choice. Migrate that legacy default once; all
        // subsequent explicit toggles are persisted normally.
        if (!migrated && value === false) {
          localStorage.setItem(SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY, '1');
          return true;
        }
        return value;
      }
      localStorage.setItem(SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY, '1');
      return true;
    } catch { /* ignore */ }
    return true;
  });
  useEffect(() => {
    try {
      localStorage.setItem(SUBSESSION_BAR_COLLAPSED_STORAGE_KEY, JSON.stringify(subSessionBarCollapsed));
    } catch { /* ignore */ }
  }, [subSessionBarCollapsed]);
  const [subSessionDesktopLayout, setSubSessionDesktopLayout] = useState<SubSessionDesktopLayout>(
    () => loadSubSessionDesktopLayout(),
  );
  const [subSessionDesktopDockSide, setSubSessionDesktopDockSide] = useState<SubSessionDesktopDockSide>(
    () => loadSubSessionDesktopDockSide(),
  );
  const [subSessionVerticalRailHost, setSubSessionVerticalRailHost] = useState<HTMLElement | null>(null);
  const handleSubSessionDesktopLayoutChange = useCallback((layout: SubSessionDesktopLayout) => {
    setSubSessionDesktopLayout(layout);
    // Persist only from the desktop-only control. Mobile rendering never writes or resets this preference.
    saveSubSessionDesktopLayout(layout);
  }, []);
  const handleSubSessionDesktopDockSideChange = useCallback((side: SubSessionDesktopDockSide) => {
    setSubSessionDesktopDockSide(side);
    // Like the layout choice, docking is a desktop-only local preference.
    saveSubSessionDesktopDockSide(side);
  }, []);
  const [manualTeamDiscussionLayout, setManualTeamDiscussionLayout] = useState<TeamDiscussionLayout | null>(
    () => loadTeamDiscussionLayout(),
  );
  const [automaticTeamDiscussionLayout, setAutomaticTeamDiscussionLayout] = useState<TeamDiscussionLayout>(
    () => defaultTeamDiscussionLayout(
      window.innerHeight,
      !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent),
    ),
  );
  const teamDiscussionLayout = manualTeamDiscussionLayout ?? automaticTeamDiscussionLayout;
  const [teamDiscussionRailHost, setTeamDiscussionRailHost] = useState<HTMLElement | null>(null);
  const handleTeamDiscussionLayoutChange = useCallback((layout: TeamDiscussionLayout) => {
    setManualTeamDiscussionLayout(layout);
    saveTeamDiscussionLayout(layout);
  }, []);
  useEffect(() => {
    if (manualTeamDiscussionLayout !== null) return undefined;
    const updateAutomaticLayout = () => {
      setAutomaticTeamDiscussionLayout(defaultTeamDiscussionLayout(
        window.innerHeight,
        !isMobileDevice(),
      ));
    };
    window.addEventListener('resize', updateAutomaticLayout);
    return () => window.removeEventListener('resize', updateAutomaticLayout);
  }, [manualTeamDiscussionLayout]);
  const desktopWorkspaceBoundsRef = useRef<HTMLDivElement | null>(null);
  const getDesktopMaximizeBounds = useCallback((): WorkspaceBounds | null => {
    const el = desktopWorkspaceBoundsRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return reserveWorkspaceBottom(workspaceBoundsFromRect(rect));
  }, []);
  const [showDesktopLocalWebPreview, setShowDesktopLocalWebPreview] = useState(false);
  const [localWebPreviewPort, setLocalWebPreviewPort] = useState('');
  const [localWebPreviewPath, setLocalWebPreviewPath] = useState('/');
  const [localWebPreviewLaunchToken, setLocalWebPreviewLaunchToken] = useState(0);
  // File browser geometry now managed by FloatingPanel (id="filebrowser")
  // NOTE: top-bar 📁 buttons call setShowMobile/DesktopFileBrowser directly.
  // Sub-sessions now own their own FileBrowser inside SubSessionWindow
  // (rooted at sub.cwd, layered above the window) — no shared toggle needed.
  const [serverCtxMenu, setServerCtxMenu] = useState<{ server: ServerInfo; x: number; y: number } | null>(null);
  const [renameServerTarget, setRenameServerTarget] = useState<ServerInfo | null>(null);
  const [renameSubTarget, setRenameSubTarget] = useState<{ id: string; label: string | null } | null>(null);
  const [remarkServerTarget, setRemarkServerTarget] = useState<ServerInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ServerInfo | null>(null);

  const prevWatchAuthScopeRef = useRef<string | null>(null);

  useEffect(() => {
    const nextAuthScope = auth ? `${auth.baseUrl}\u0000${auth.userId}` : null;
    const prevAuthScope = prevWatchAuthScopeRef.current;
    prevWatchAuthScopeRef.current = nextAuthScope;

    if (!auth) {
      setServersLoaded(false);
      setServersSynced(false);
      knownOwnedServerIdsRef.current = null;
      queuedNewDeviceIdsRef.current.clear();
      controlledMachineServerIdsRef.current = [];
      setControlledMachineServerIds([]);
      setNewDevicePushPrompts([]);
      watchProjectionStore.resetAccountState?.();
      return;
    }

    if (prevAuthScope !== null && prevAuthScope !== nextAuthScope) {
      watchProjectionStore.resetAccountState?.();
    }

    let cancelled = false;
    const directKey = getApiKey();
    if (directKey) {
      watchProjectionStore.setApiKey(directKey);
    } else if (!isNative()) {
      watchProjectionStore.setApiKey(null);
    } else {
      void resolveWatchApiKey(auth).then((watchKey) => {
        if (cancelled) return;
        const currentAuth = authRef.current;
        if (!currentAuth || currentAuth.userId !== auth.userId || currentAuth.baseUrl !== auth.baseUrl) return;
        watchProjectionStore.setApiKey(getApiKey() ?? watchKey);
      });
    }
    watchProjectionStore.setCurrentServerId(selectedServerId);
    return () => {
      cancelled = true;
    };
  }, [auth, selectedServerId]);

  useEffect(() => {
    if (!selectedServerId) return;
    watchProjectionStore.beginServerSwitch(selectedServerId);
  }, [selectedServerId]);

  // The "daemon upgrading…" badge is not server-scoped state, so drop it when
  // the selected server changes (its target belonged to the previous device),
  // and on unmount, so a stale badge never lingers.
  useEffect(() => {
    setDaemonUpgrading(null);
    if (daemonUpgradingTimerRef.current) {
      clearTimeout(daemonUpgradingTimerRef.current);
      daemonUpgradingTimerRef.current = null;
    }
    return () => {
      if (daemonUpgradingTimerRef.current) {
        clearTimeout(daemonUpgradingTimerRef.current);
        daemonUpgradingTimerRef.current = null;
      }
    };
  }, [selectedServerId]);

  useEffect(() => {
    selectedServerIdRef.current = selectedServerId;
    if (sharedHashRestorePending) return;
    if (selectedServerId) {
      safeCriticalLocalStorageSetItem('rcc_server', selectedServerId, { preferredServerId: selectedServerId });
      return;
    }
    safeLocalStorageRemoveItem('rcc_server');
  }, [selectedServerId, sharedHashRestorePending]);

  const resolvedSelectedServerName = useMemo(
    () => selectedShareTarget
      ? selectedServerName
      : getSelectedServerName(selectedServerId, servers, selectedServerName),
    [selectedServerId, selectedServerName, servers, selectedShareTarget],
  );

  useEffect(() => {
    if (sharedHashRestorePending) return;
    if (!selectedServerId || servers.length === 0) return;
    if (resolvedSelectedServerName === selectedServerName) return;
    setSelectedServerName(resolvedSelectedServerName);
    if (resolvedSelectedServerName) {
      safeCriticalLocalStorageSetItem('rcc_server_name', resolvedSelectedServerName, { preferredServerId: selectedServerId });
      return;
    }
    safeLocalStorageRemoveItem('rcc_server_name');
  }, [resolvedSelectedServerName, selectedServerId, selectedServerName, servers.length, sharedHashRestorePending]);

  useEffect(() => {
    if (!serversSynced) return;
    if (sharedHashRestorePending || sharedDiscoveryRetryPending) return;
    if (selectedShareTarget) return;
    if (!shouldResetSelectedServer(selectedServerId, servers, serversLoaded)) return;
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setSelectedServerId(null);
    setSelectedServerName(null);
    setSessionsLoaded(true);
    setAuthoritativeMainCatalog(null);
    setConnecting(false);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_server_name');
    localStorage.removeItem('rcc_session');
    clearSharedTabRestoreMarker();
  }, [selectedServerId, servers, serversLoaded, serversSynced, selectedShareTarget, sharedDiscoveryRetryPending, sharedHashRestorePending]);

  useEffect(() => {
    let cleanup = () => {};
    void onWatchCommand((command) => {
      if (command.action === 'switchServer') {
        const nextAccountUserId = ownedServerIdsRef.current.has(command.serverId)
          ? null
          : (serversRef.current.find((s) => s.id === command.serverId)?.accountUserId ?? null);
        const nextScope = { serverId: command.serverId, accountUserId: nextAccountUserId };
        setSelectedServerAccountScopeState(nextScope);
        setSelectedServerAccountScope(nextScope);
        setSelectedServerId((prev) => (prev === command.serverId ? prev : command.serverId));
        return;
      }
      if (command.action === 'openSession') {
        const nextAccountUserId = ownedServerIdsRef.current.has(command.serverId)
          ? null
          : (serversRef.current.find((s) => s.id === command.serverId)?.accountUserId ?? null);
        const nextScope = { serverId: command.serverId, accountUserId: nextAccountUserId };
        setSelectedServerAccountScopeState(nextScope);
        setSelectedServerAccountScope(nextScope);
        setSelectedServerId(command.serverId);
        navigateToSessionRef.current(command.sessionName);
        return;
      }
      if (command.action === 'requestSnapshot') {
        const pushCurrentSnapshot = () => {
          void syncSnapshotToWatch(watchProjectionStore.getSnapshot());
        };
        const currentAuth = authRef.current;
        if (!watchProjectionStore.getSnapshot().apiKey && currentAuth && isNative()) {
          void resolveWatchApiKey(currentAuth).then((watchKey) => {
            const latestAuth = authRef.current;
            if (latestAuth && latestAuth.userId === currentAuth.userId && latestAuth.baseUrl === currentAuth.baseUrl) {
              watchProjectionStore.setApiKey(getApiKey() ?? watchKey);
            }
            pushCurrentSnapshot();
          });
        } else {
          pushCurrentSnapshot();
        }
        return;
      }
      wsRef.current?.requestSessionList();
    }).then((dispose) => {
      cleanup = dispose;
    });
    return () => {
      cleanup();
    };
  }, []);

  const [pendingSharedPayloads, setPendingSharedPayloads] = useState<SharedPayload[]>([]);
  const [pendingSharedUploads, setPendingSharedUploads] = useState<PendingSharedSessionUpload[]>([]);
  const pendingSharedPayload = pendingSharedPayloads[0] ?? null;
  const pendingSharedUpload = pendingSharedUploads[0] ?? null;

  useEffect(() => {
    return subscribeShareReceiver((payload) => {
      setPendingSharedPayloads((prev) => (
        prev.some((item) => item.id === payload.id) ? prev : [...prev, payload]
      ));
    });
  }, []);

  const PRO_NATIVE_INTENT_TIMEOUT_MS = 20_000;
  interface NativeProOrigin {
    kind: 'session' | 'voice';
    nonce: number;
    userId: string | null;
  }
  interface PendingProVoiceIntent {
    serverId: string | null;
    sessionName: string | null;
    userId: string | null;
    nonce: number;
    routePending?: boolean;
  }
  interface PendingProRouteIntent {
    kind: 'task' | 'session_label' | 'session_target';
    label?: string | null;
    serverId?: string | null;
    sessionName?: string | null;
    userId: string | null;
    nonce: number;
  }
  const [pendingProVoice, setPendingProVoice] = useState<PendingProVoiceIntent | null>(null);
  const pendingProVoiceRef = useRef<PendingProVoiceIntent | null>(pendingProVoice);
  const proVoiceNonceRef = useRef(0);
  const [pendingProRoute, setPendingProRoute] = useState<PendingProRouteIntent | null>(null);
  const pendingProRouteRef = useRef<PendingProRouteIntent | null>(pendingProRoute);
  const proRouteNonceRef = useRef(0);
  const activeNativeProSessionTapRef = useRef<{ nonce: number; userId: string | null } | null>(null);
  const updatePendingProVoice = useCallback((
    next:
      | PendingProVoiceIntent
      | null
      | ((prev: PendingProVoiceIntent | null) => PendingProVoiceIntent | null),
  ) => {
    if (typeof next === 'function') {
      const resolved = next(pendingProVoiceRef.current);
      pendingProVoiceRef.current = resolved;
      setPendingProVoice(resolved);
      return;
    }
    pendingProVoiceRef.current = next;
    setPendingProVoice(next);
  }, []);
  const updatePendingProRoute = useCallback((
    next:
      | PendingProRouteIntent
      | null
      | ((prev: PendingProRouteIntent | null) => PendingProRouteIntent | null),
  ) => {
    if (typeof next === 'function') {
      const resolved = next(pendingProRouteRef.current);
      pendingProRouteRef.current = resolved;
      setPendingProRoute(resolved);
      return;
    }
    pendingProRouteRef.current = next;
    setPendingProRoute(next);
  }, []);
  const consumePendingProVoice = useCallback((nonce: number) => {
    updatePendingProVoice((prev) => (prev?.nonce === nonce ? null : prev));
  }, [updatePendingProVoice]);
  const navigateToTargetServerAndSessionRef = useRef<
    (
      targetServerId?: string | null,
      targetSession?: string | null,
      quote?: string,
      taskQuote?: PendingTaskQuotePayload,
      collapseTargetOrOverlay?: PendingTaskPanelCollapseTarget | boolean,
      rawPrefill?: string,
      timeoutMs?: number,
      nativeProOrigin?: NativeProOrigin,
    ) => void
  >(() => {});
  const dismissNotificationBlockingViewsRef = useRef<() => void>(() => {});
  const handleSelectServerRef = useRef<(serverId: string) => Promise<void> | void>(() => {});
  const cancelPendingNativeProNavRef = useRef<() => void>(() => {});

  const prevProAuthUserIdRef = useRef<string | null>(auth?.userId ?? null);
  useEffect(() => {
    const nextUserId = auth?.userId ?? null;
    const prevUserId = prevProAuthUserIdRef.current;
    prevProAuthUserIdRef.current = nextUserId;
    if (prevUserId && prevUserId !== nextUserId) {
      activeNativeProSessionTapRef.current = null;
      updatePendingProVoice(null);
      updatePendingProRoute(null);
      cancelPendingNativeProNavRef.current();
    }
  }, [auth?.userId, updatePendingProRoute, updatePendingProVoice]);

  useEffect(() => {
    if (!pendingProVoice) return;
    const timer = setTimeout(() => {
      updatePendingProVoice((prev) => (prev?.nonce === pendingProVoice.nonce ? null : prev));
    }, PRO_NATIVE_INTENT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingProVoice, updatePendingProVoice]);

  useEffect(() => {
    if (!pendingProRoute) return;
    const timer = setTimeout(() => {
      updatePendingProRoute((prev) => (prev?.nonce === pendingProRoute.nonce ? null : prev));
    }, PRO_NATIVE_INTENT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingProRoute, updatePendingProRoute]);

  useEffect(() => {
    return subscribeNativeProEvents((event) => {
      if (event.event === 'proOpenTask') {
        const targetServerId = typeof event.payload?.serverId === 'string' && event.payload.serverId.trim()
          ? event.payload.serverId.trim()
          : null;
        activeNativeProSessionTapRef.current = null;
        updatePendingProVoice(null);
        updatePendingProRoute(null);
        cancelPendingNativeProNavRef.current();
        dismissNotificationBlockingViewsRef.current();
        setShowTaskMode(true);
        if (targetServerId) {
          if (authRef.current && serversLoadedRef.current) {
            if (
              targetServerId !== selectedServerIdRef.current
              && serversRef.current.some((s) => s.id === targetServerId)
            ) {
              void handleSelectServerRef.current(targetServerId);
            }
          } else {
            const nextNonce = ++proRouteNonceRef.current;
            updatePendingProRoute({
              kind: 'task',
              serverId: targetServerId,
              userId: authRef.current?.userId ?? null,
              nonce: nextNonce,
            });
          }
        }
        return;
      }
      if (event.event === 'proOpenSession') {
        const targetServerId = typeof event.payload?.serverId === 'string' && event.payload.serverId.trim()
          ? event.payload.serverId.trim()
          : null;
        const targetSession = typeof event.payload?.sessionName === 'string' && event.payload.sessionName.trim()
          ? event.payload.sessionName.trim()
          : null;
        const targetLabel = typeof event.payload?.label === 'string' && event.payload.label.trim()
          ? event.payload.label.trim()
          : null;
        const tapUserId = authRef.current?.userId ?? null;
        activeNativeProSessionTapRef.current = null;
        updatePendingProVoice(null);
        updatePendingProRoute(null);
        cancelPendingNativeProNavRef.current();
        dismissNotificationBlockingViewsRef.current();
        if (targetServerId || targetSession) {
          const nextNonce = ++proRouteNonceRef.current;
          activeNativeProSessionTapRef.current = { nonce: nextNonce, userId: tapUserId };
          const serversReady = Boolean(authRef.current && serversLoadedRef.current);
          if (targetServerId) {
            if (serversReady) {
              if (!serversRef.current.some((s) => s.id === targetServerId)) {
                activeNativeProSessionTapRef.current = null;
                return;
              }
              navigateToTargetServerAndSessionRef.current(
                targetServerId,
                targetSession,
                undefined,
                undefined,
                undefined,
                undefined,
                PRO_NATIVE_INTENT_TIMEOUT_MS,
                targetSession ? { kind: 'session', nonce: nextNonce, userId: tapUserId } : undefined,
              );
            } else {
              updatePendingProRoute({
                kind: 'session_target',
                serverId: targetServerId,
                sessionName: targetSession,
                userId: tapUserId,
                nonce: nextNonce,
              });
            }
            return;
          }
          const currentSid = selectedServerIdRef.current;
          if (serversReady && currentSid && serversRef.current.some((s) => s.id === currentSid)) {
            navigateToTargetServerAndSessionRef.current(
              currentSid,
              targetSession,
              undefined,
              undefined,
              undefined,
              undefined,
              PRO_NATIVE_INTENT_TIMEOUT_MS,
              { kind: 'session', nonce: nextNonce, userId: tapUserId },
            );
          } else {
            updatePendingProRoute({
              kind: 'session_target',
              sessionName: targetSession,
              userId: tapUserId,
              nonce: nextNonce,
            });
          }
          return;
        }
        if (targetLabel) {
          const nextNonce = ++proRouteNonceRef.current;
          activeNativeProSessionTapRef.current = { nonce: nextNonce, userId: tapUserId };
          const serversReady = Boolean(authRef.current && serversLoadedRef.current);
          if (serversReady && serversRef.current.length === 0) {
            activeNativeProSessionTapRef.current = null;
            return;
          }
          const currentSid = selectedServerIdRef.current;
          const hasValidServer = Boolean(serversReady && currentSid && serversRef.current.some((s) => s.id === currentSid));
          const mainCatalog = authoritativeMainCatalogRef.current;
          const mainCatalogReady = Boolean(hasValidServer && mainCatalog?.serverId === currentSid);
          const mainCatalogComplete = Boolean(hasValidServer && mainCatalog?.serverId === currentSid && mainCatalog.complete);
          const subCatalogReady = Boolean(hasValidServer && authoritativeSubSessionsServerIdRef.current === currentSid);
          if (mainCatalogReady) {
            const mainMatch = resolveProSessionLabelTarget(targetLabel, {
              servers: [],
              mainSessions: filterConfirmedMainSessions(navigableMainSessionsRef.current, mainCatalog, currentSid),
              subSessions: [],
            });
            if (mainMatch) {
              navigateToTargetServerAndSessionRef.current(
                mainMatch.serverId ?? currentSid,
                mainMatch.sessionName,
                undefined,
                undefined,
                undefined,
                undefined,
                PRO_NATIVE_INTENT_TIMEOUT_MS,
                mainMatch.sessionName ? { kind: 'session', nonce: nextNonce, userId: tapUserId } : undefined,
              );
              return;
            }
          }
          if (subCatalogReady) {
            const subMatch = resolveProSessionLabelTarget(targetLabel, {
              servers: [],
              mainSessions: [],
              subSessions: subSessionsRef.current,
            });
            if (subMatch) {
              navigateToTargetServerAndSessionRef.current(
                subMatch.serverId ?? currentSid,
                subMatch.sessionName,
                undefined,
                undefined,
                undefined,
                undefined,
                PRO_NATIVE_INTENT_TIMEOUT_MS,
                subMatch.sessionName ? { kind: 'session', nonce: nextNonce, userId: tapUserId } : undefined,
              );
              return;
            }
          }
          if (mainCatalogComplete && subCatalogReady) {
            const fullMatch = resolveProSessionLabelTarget(targetLabel, {
              servers: serversRef.current,
              mainSessions: navigableMainSessionsRef.current,
              subSessions: subSessionsRef.current,
            });
            if (fullMatch) {
              navigateToTargetServerAndSessionRef.current(
                fullMatch.serverId ?? currentSid,
                fullMatch.sessionName,
                undefined,
                undefined,
                undefined,
                undefined,
                PRO_NATIVE_INTENT_TIMEOUT_MS,
                fullMatch.sessionName ? { kind: 'session', nonce: nextNonce, userId: tapUserId } : undefined,
              );
            } else {
              activeNativeProSessionTapRef.current = null;
            }
            return;
          }
          updatePendingProRoute({
            kind: 'session_label',
            label: targetLabel,
            userId: tapUserId,
            nonce: nextNonce,
          });
          return;
        }
        const confirmedFallbackMains = (
          authRef.current
          && serversLoadedRef.current
          && selectedServerIdRef.current
          && serversRef.current.some((s) => s.id === selectedServerIdRef.current)
        )
          ? filterConfirmedMainSessions(
              navigableMainSessionsRef.current,
              authoritativeMainCatalogRef.current,
              selectedServerIdRef.current,
            )
          : [];
        if (
          authRef.current
          && selectedServerIdRef.current
          && !activeSessionRef.current
          && confirmedFallbackMains.length > 0
        ) {
          const nextNonce = ++proRouteNonceRef.current;
          const fallbackUserId = authRef.current.userId;
          activeNativeProSessionTapRef.current = { nonce: nextNonce, userId: fallbackUserId };
          navigateToTargetServerAndSessionRef.current(
            selectedServerIdRef.current,
            confirmedFallbackMains[0]!.name,
            undefined,
            undefined,
            undefined,
            undefined,
            PRO_NATIVE_INTENT_TIMEOUT_MS,
            { kind: 'session', nonce: nextNonce, userId: fallbackUserId },
          );
        }
        return;
      }
      if (event.event === 'proOpenVoice') {
        const targetServerId = typeof event.payload?.serverId === 'string' && event.payload.serverId.trim()
          ? event.payload.serverId.trim()
          : null;
        const targetSession = typeof event.payload?.sessionName === 'string' && event.payload.sessionName.trim()
          ? event.payload.sessionName.trim()
          : null;
        activeNativeProSessionTapRef.current = null;
        updatePendingProRoute(null);
        cancelPendingNativeProNavRef.current();
        dismissNotificationBlockingViewsRef.current();
        const hasExplicitTarget = Boolean(targetServerId || targetSession);
        const nextNonce = ++proVoiceNonceRef.current;
        const voiceUserId = authRef.current?.userId ?? null;
        const serversReady = Boolean(authRef.current && serversLoadedRef.current);
        if (hasExplicitTarget) {
          if (targetServerId) {
            if (serversReady) {
              if (!serversRef.current.some((s) => s.id === targetServerId)) {
                updatePendingProVoice(null);
                return;
              }
              updatePendingProVoice({
                serverId: targetServerId,
                sessionName: targetSession,
                userId: voiceUserId,
                nonce: nextNonce,
                routePending: false,
              });
              navigateToTargetServerAndSessionRef.current(
                targetServerId,
                targetSession,
                undefined,
                undefined,
                undefined,
                undefined,
                PRO_NATIVE_INTENT_TIMEOUT_MS,
                { kind: 'voice', nonce: nextNonce, userId: voiceUserId },
              );
            } else {
              updatePendingProVoice({
                serverId: targetServerId,
                sessionName: targetSession,
                userId: voiceUserId,
                nonce: nextNonce,
                routePending: true,
              });
            }
            return;
          }
          const currentSid = selectedServerIdRef.current;
          if (serversReady && currentSid && serversRef.current.some((s) => s.id === currentSid)) {
            updatePendingProVoice({
              serverId: null,
              sessionName: targetSession,
              userId: voiceUserId,
              nonce: nextNonce,
              routePending: false,
            });
            navigateToTargetServerAndSessionRef.current(
              currentSid,
              targetSession,
              undefined,
              undefined,
              undefined,
              undefined,
              PRO_NATIVE_INTENT_TIMEOUT_MS,
              { kind: 'voice', nonce: nextNonce, userId: voiceUserId },
            );
          } else {
            updatePendingProVoice({
              serverId: null,
              sessionName: targetSession,
              userId: voiceUserId,
              nonce: nextNonce,
              routePending: true,
            });
          }
          return;
        }
        updatePendingProVoice({
          serverId: null,
          sessionName: null,
          userId: voiceUserId,
          nonce: nextNonce,
          routePending: false,
        });
        const confirmedVoiceFallbackMains = (
          serversReady
          && selectedServerIdRef.current
          && serversRef.current.some((s) => s.id === selectedServerIdRef.current)
        )
          ? filterConfirmedMainSessions(
              navigableMainSessionsRef.current,
              authoritativeMainCatalogRef.current,
              selectedServerIdRef.current,
            )
          : [];
        if (
          selectedServerIdRef.current
          && !activeSessionRef.current
          && confirmedVoiceFallbackMains.length > 0
        ) {
          navigateToTargetServerAndSessionRef.current(
            selectedServerIdRef.current,
            confirmedVoiceFallbackMains[0]!.name,
            undefined,
            undefined,
            undefined,
            undefined,
            PRO_NATIVE_INTENT_TIMEOUT_MS,
            { kind: 'voice', nonce: nextNonce, userId: voiceUserId },
          );
        }
        return;
      }
      if (event.event === 'proEntitlementChanged') {
        const hasExplicitBool = typeof event.payload?.unlocked === 'boolean' || typeof event.payload?.active === 'boolean';
        const unlocked = resolveProUnlockedFromPayload(event.payload);
        window.dispatchEvent(
          new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
            detail: hasExplicitBool
              ? { ...(event.payload ?? {}), unlocked, active: unlocked }
              : (event.payload ?? {}),
          }),
        );
        return;
      }
      if (event.event === 'liveActivityPreferencesChanged' && typeof event.payload?.mainSessionsOnly === 'boolean') {
        applyMainSessionsOnlyFromNative(event.payload.mainSessionsOnly);
      }
    });
  }, []);

  interface PendingExternalDeepLinkState {
    rawUrl: string;
    source: ExternalDeepLinkCaptureSource;
    boundUserId: string | null;
    boundBaseUrl: string | null;
    capturedAt: number;
  }
  const [pendingExternalDeepLinks, setPendingExternalDeepLinksState] = useState<PendingExternalDeepLinkState[]>(() => {
    if (isNative()) return [];
    const restored = peekPendingWebDeepLink();
    if (!restored) return [];
    return [{
      rawUrl: restored.rawUrl,
      source: 'web',
      boundUserId: restored.boundUserId,
      boundBaseUrl: restored.boundBaseUrl,
      capturedAt: restored.savedAt,
    }];
  });
  const pendingExternalDeepLinksRef = useRef<PendingExternalDeepLinkState[]>(pendingExternalDeepLinks);
  const updatePendingExternalDeepLinks = useCallback((next: PendingExternalDeepLinkState[]) => {
    pendingExternalDeepLinksRef.current = next;
    setPendingExternalDeepLinksState(next);
  }, []);
  const consumePendingExternalDeepLink = useCallback(() => {
    clearPendingWebDeepLink();
    updatePendingExternalDeepLinks([]);
  }, [updatePendingExternalDeepLinks]);
  const initialExternalHrefCheckedRef = useRef(false);
  useEffect(() => {
    const shouldCheckHref = !initialExternalHrefCheckedRef.current;
    initialExternalHrefCheckedRef.current = true;
    return installExternalDeepLinkListener({
      isNative: isNative(),
      currentHref: shouldCheckHref && !isNative() && typeof window !== 'undefined' ? window.location.href : null,
      onRawUrl: (rawUrl, source) => {
        const trustReady = !isNative() || nativeServerUrlLoadedRef.current || nativeReadyRef.current;
        const allowedHosts: string[] = [];
        const configuredServerUrl = isNative()
          ? (nativeResolvedServerUrlRef.current || nativeServerUrlRef.current)
          : (getApiBaseUrl() || authRef.current?.baseUrl);
        if (trustReady) {
          if (!isNative() && typeof window !== 'undefined' && window.location.host) {
            allowedHosts.push(window.location.host);
          }
          if (configuredServerUrl) allowedHosts.push(configuredServerUrl);
        }
        const currentOrigin = trustReady && !isNative() && typeof window !== 'undefined'
          ? window.location.origin
          : null;
        const apiOrigin = trustReady
          ? (
              isNative()
                ? resolveExternalDeepLinkApiOrigin(configuredServerUrl, null)
                : resolveExternalDeepLinkApiOrigin(authRef.current?.baseUrl, currentOrigin)
                  ?? resolveExternalDeepLinkApiOrigin(configuredServerUrl, null)
            )
          : null;

        // Before native trust config loads (`!trustReady`), never read cached `rcc_auth` or `getApiBaseUrl()`
        // as an allowed host; only built-in `imcodes://` and `https://app.im.codes` resolve immediately.
        const strictParsed = parseExternalDeepLink(rawUrl, {
          allowedHosts,
          currentOrigin,
          apiOrigin,
        });
        const waitingForServerOrigin = apiOrigin === null && isHttpQrAuthDeepLink(rawUrl);
        const effectiveReady = trustReady && !waitingForServerOrigin;
        if (effectiveReady) {
          if (!strictParsed) return false;
        } else if (!isExternalDeepLinkRouteCandidate(rawUrl)) {
          return false;
        }

        const verifiedReady = Boolean(
          authRef.current
          && !initialAuthVerificationPendingRef.current
          && (!isNative() || nativeReadyRef.current),
        );
        const boundUserId = verifiedReady ? authRef.current!.userId : null;
        const boundBaseUrl = verifiedReady ? authRef.current!.baseUrl : null;
        const capturedAt = Date.now();
        const entry: PendingExternalDeepLinkState = {
          rawUrl,
          source,
          boundUserId,
          boundBaseUrl,
          capturedAt,
        };
        if (source === 'web' && !isNative() && typeof window !== 'undefined') {
          persistPendingWebDeepLink(rawUrl, boundUserId, boundBaseUrl, capturedAt);
        }

        const existing = pendingExternalDeepLinksRef.current;
        if (source === 'launch') {
          // Cold launch stays lower priority than any newer warm `'open'` event buffered before trust or launch settles.
          const existingOpens = trustReady
            ? existing.filter((candidate) => (
                candidate.source === 'open'
                && (
                  parseExternalDeepLink(candidate.rawUrl, { allowedHosts, currentOrigin, apiOrigin }) !== null
                  || (apiOrigin === null && isHttpQrAuthDeepLink(candidate.rawUrl))
                )
              ))
            : existing.filter((candidate) => candidate.source === 'open');
          updatePendingExternalDeepLinks([entry, ...existingOpens.slice(-7)]);
          return effectiveReady || strictParsed !== null ? true : 'deferred';
        }

        if (effectiveReady || strictParsed) {
          updatePendingExternalDeepLinks([entry]);
          return true;
        }

        // Host trust depends on pending `getServerUrl()`: keep `'deferred'` so invalid candidates cannot suppress launch.
        updatePendingExternalDeepLinks([...existing.slice(-7), entry]);
        return 'deferred';
      },
      onHandledWebHref: () => {
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          const nextUrl = `/${window.location.hash || ''}`;
          window.history.replaceState(null, '', nextUrl);
        }
      },
    });
  }, [updatePendingExternalDeepLinks]);

  const [nativePlatformSnapshot, setNativePlatformSnapshot] = useState(() => ({
    mobile: isMobileDevice(),
    macDesktop: isNativeMacDesktop(),
    macTextScale: shouldUseIosMacTextScale(),
  }));

  useEffect(() => {
    const syncNativePlatform = () => {
      applyNativePlatformClasses();
      const next = {
        mobile: isMobileDevice(),
        macDesktop: isNativeMacDesktop(),
        macTextScale: shouldUseIosMacTextScale(),
      };
      setNativePlatformSnapshot((prev) => (
        prev.mobile === next.mobile
          && prev.macDesktop === next.macDesktop
          && prev.macTextScale === next.macTextScale
          ? prev
          : next
      ));
    };
    syncNativePlatform();
    return subscribeDeviceLayoutChange(syncNativePlatform, { includeResize: false });
  }, []);

  const isNativeMac = nativePlatformSnapshot.macDesktop;
  useMacInputInset(isNativeMac);

  // Keep layout height within visual viewport on mobile (keyboard-aware)
  useEffect(() => {
    if (isNativeMac || shouldUseIosMacTextScale()) {
      document.documentElement.style.removeProperty('--vvh');
      document.documentElement.style.removeProperty('--kbh');
      document.documentElement.classList.remove('kb-open', 'input-focused', 'subcard-input-focused');
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    let inputFocused = false;
    let subCardInputFocused = false;
    let hadKeyboardOpen = false;
    let lastViewportWidth = window.innerWidth;
    let baselineHeight = Math.max(
      window.innerHeight,
      boundedVisualViewportHeight(
        vv.height,
        window.innerHeight,
        document.documentElement.clientHeight,
        getActiveCssZoom(),
      ) ?? window.innerHeight,
    );
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let resetScrollRafId: number | null = null;
    let prevVisualHeight: number | null = boundedVisualViewportHeight(
      vv.height,
      window.innerHeight,
      document.documentElement.clientHeight,
      getActiveCssZoom(),
    );
    let prevOffsetTop = vv.offsetTop || 0;
    let lastLayoutVsVisualShrink = 0;
    const hasRootScrollOrOffset = (): boolean => (
      window.scrollY !== 0 || window.scrollX !== 0
      || document.documentElement.scrollTop !== 0 || document.documentElement.scrollLeft !== 0
      || document.body.scrollTop !== 0 || document.body.scrollLeft !== 0
      || (vv.offsetTop || 0) > 0
    );
    const resetRootScroll = () => {
      if (hasRootScrollOrOffset()) {
        window.scrollTo(0, 0);
        document.body.scrollTop = 0;
        document.documentElement.scrollTop = 0;
      }
    };
    const syncKbh = (layoutVsVisualShrink: number, cssZoom: number) => {
      const nextOffsetTop = vv.offsetTop || 0;
      prevOffsetTop = nextOffsetTop;
      const nextKbh = `${Math.round(Math.max(0, layoutVsVisualShrink - nextOffsetTop) / cssZoom)}px`;
      if (document.documentElement.style.getPropertyValue('--kbh') !== nextKbh) {
        document.documentElement.style.setProperty('--kbh', nextKbh);
      }
    };
    const update = () => {
      const currentWidth = window.innerWidth;
      const shouldReset = shouldResetMobileKeyboardOnWidthTransition(lastViewportWidth, currentWidth, document.activeElement);
      lastViewportWidth = currentWidth;
      if (shouldReset) {
        inputFocused = false;
        subCardInputFocused = false;
        hadKeyboardOpen = false;
        baselineHeight = 0;
      }
      const cssZoom = getActiveCssZoom();
      const viewportHeight = boundedVisualViewportHeight(
        vv.height,
        window.innerHeight,
        document.documentElement.clientHeight,
        cssZoom,
      );
      if (viewportHeight === null) return;
      prevVisualHeight = viewportHeight;
      const viewportCssValue = `${Math.round(viewportHeight / cssZoom)}px`;
      if (document.documentElement.style.getPropertyValue('--vvh') !== viewportCssValue) {
        document.documentElement.style.setProperty('--vvh', viewportCssValue);
      }
      // Detect keyboard open against pre-focus baseline so Android adjustResize
      // shrinking window.innerHeight to match vv.height keeps kbOpen accurate.
      const measured = measureMobileKeyboardShrink({
        inputFocused,
        layoutHeight: window.innerHeight,
        visualHeight: viewportHeight,
        baselineHeight,
        hadKeyboardOpen,
      });
      baselineHeight = measured.baselineHeight;
      lastLayoutVsVisualShrink = measured.layoutVsVisualShrink;
      // Reset any scroll/offset caused by keyboard opening on mobile — but ONLY
      // when there is actually an offset to correct. Running scrollTo(0,0) on
      // EVERY visualViewport resize (which includes IME candidate-bar toggles
      // while composing) displaces the caret mid-typing. iOS can push
      // vv.offsetTop > 0 even when scrollY is 0, so check both.
      resetRootScroll();
      // Expose the soft-keyboard height so position:fixed overlays anchored to the
      // LAYOUT viewport (e.g. the QuickInputPanel alias editor, `.qp`) can lift
      // their bottom ABOVE the keyboard. Keep --kbh strictly from layout-vs-visual
      // shrink so Android adjustResize does not double-lift fixed panels.
      syncKbh(lastLayoutVsVisualShrink, cssZoom);
      const state = getMobileKeyboardState(inputFocused, measured.shrink, hadKeyboardOpen);
      hadKeyboardOpen = state.hadKeyboardOpen;
      const { kbOpen, hideInputUi } = state;
      document.documentElement.classList.toggle('kb-open', kbOpen);
      document.documentElement.classList.toggle('input-focused', hideInputUi);
      document.documentElement.classList.toggle('subcard-input-focused', hideInputUi && subCardInputFocused);
      // Auto-scroll sidebar panel into view when viewport settles (keyboard done animating).
      // Debounced 100ms — resize fires multiple times during animation, we want the final one.
      if (kbOpen && inputFocused) {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          const el = document.activeElement as HTMLElement | null;
          const panel = el?.closest?.('.sidebar-pinned-panel') as HTMLElement | null;
          if (panel?.closest('.mobile-sidebar-body')) {
            panel.scrollIntoView({ block: 'start', behavior: 'instant' });
          }
        }, 100);
      }
    };
    const settledViewportUpdater = createSettledViewportUpdater(update);
    const scheduleUpdate = settledViewportUpdater.schedule;
    const scheduleOffsetScrollSync = () => {
      if (resetScrollRafId !== null) return;
      resetScrollRafId = requestAnimationFrame(() => {
        resetScrollRafId = null;
        resetRootScroll();
        const cssZoom = getActiveCssZoom();
        const viewportHeight = boundedVisualViewportHeight(
          vv.height,
          window.innerHeight,
          document.documentElement.clientHeight,
          cssZoom,
        );
        const shrink = viewportHeight !== null
          ? Math.max(0, window.innerHeight - viewportHeight)
          : lastLayoutVsVisualShrink;
        syncKbh(shrink, cssZoom);
      });
    };
    const onViewportScroll = () => {
      const viewportHeight = boundedVisualViewportHeight(
        vv.height,
        window.innerHeight,
        document.documentElement.clientHeight,
        getActiveCssZoom(),
      );
      if (viewportHeight !== null && viewportHeight !== prevVisualHeight) {
        scheduleUpdate();
        return;
      }
      const nextOffsetTop = vv.offsetTop || 0;
      if (hasRootScrollOrOffset() || nextOffsetTop !== prevOffsetTop) {
        scheduleOffsetScrollSync();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el) return;
      inputFocused = isMobileKeyboardInputTarget(el);
      subCardInputFocused = isSubSessionBarInputTarget(el);
      // Toggle .input-focused instantly on focus (no viewport delay needed)
      document.documentElement.classList.toggle('input-focused', inputFocused);
      document.documentElement.classList.toggle('subcard-input-focused', inputFocused && subCardInputFocused);
      // Aggressively reset scroll — iOS visual viewport push
      if (inputFocused) {
        if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
        if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
      }
      scheduleUpdate();
    };
    const onFocusOut = () => {
      inputFocused = false;
      subCardInputFocused = false;
      hadKeyboardOpen = false;
      document.documentElement.classList.remove('input-focused', 'subcard-input-focused');
      clearTimeout(scrollTimer);
      scheduleUpdate();
    };
    scheduleUpdate();
    vv.addEventListener('resize', scheduleUpdate);
    vv.addEventListener('scroll', onViewportScroll);
    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('orientationchange', scheduleUpdate);
    window.addEventListener('pageshow', scheduleUpdate);
    window.addEventListener(UI_SCALE_EVENT, scheduleUpdate);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    // App-resume recovery: when the app returns from background (push-notification
    // tap, switcher, home-button), the OS dismisses the keyboard + blurs inputs at
    // the native layer, but the WebView doesn't always fire matching focusout /
    // visualViewport resize events. Without this handler, `inputFocused`/
    // `hadKeyboardOpen` stay truthy and the `.input-focused` / `.kb-open` classes
    // stick on <html>, hiding the sub-session bar (styles.css lines 983/989)
    // even though the keyboard is gone — which is exactly what users see after
    // tapping a notification ("底部的 sub-session 按钮没了").
    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      const active = document.activeElement as HTMLElement | null;
      const activeIsInput = isMobileKeyboardInputTarget(active);
      // If the OS dismissed focus during background, blur the stale element so
      // update() reflects reality. If focus genuinely survived, keep it.
      if (!activeIsInput) {
        inputFocused = false;
        subCardInputFocused = false;
        hadKeyboardOpen = false;
      } else {
        inputFocused = true;
        subCardInputFocused = isSubSessionBarInputTarget(active);
      }
      scheduleUpdate();
    };
    document.addEventListener('visibilitychange', onResume);
    const uninstallTapDismiss = installMobileKeyboardTapDismiss(document);
    return () => {
      settledViewportUpdater.cancel();
      if (resetScrollRafId !== null) {
        cancelAnimationFrame(resetScrollRafId);
        resetScrollRafId = null;
      }
      clearTimeout(scrollTimer);
      vv.removeEventListener('resize', scheduleUpdate);
      vv.removeEventListener('scroll', onViewportScroll);
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('orientationchange', scheduleUpdate);
      window.removeEventListener('pageshow', scheduleUpdate);
      window.removeEventListener(UI_SCALE_EVENT, scheduleUpdate);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('visibilitychange', onResume);
      uninstallTapDismiss();
    };
  }, [isNativeMac]);

  // Native: initialize server URL and API key from Preferences storage
  const splashFirstPaintMsRef = useRef<number | null>(null);
  if (splashFirstPaintMsRef.current === null && typeof window !== 'undefined') {
    const win = window as Window & { __imcodesSplashFirstPaintMs?: number };
    const stamped = typeof win.__imcodesSplashFirstPaintMs === 'number'
      ? win.__imcodesSplashFirstPaintMs
      : null;
    if (stamped !== null) {
      delete win.__imcodesSplashFirstPaintMs;
      splashFirstPaintMsRef.current = stamped;
    } else {
      splashFirstPaintMsRef.current = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : 0;
    }
  }

  useEffect(() => {
    if (!isNative()) return;
    const NATIVE_STARTUP_ME_TIMEOUT_MS = 1500;
    const authGeneration = authMutationGenerationRef.current;
    const isCurrentAuthGeneration = () => (
      authGeneration === authMutationGenerationRef.current
    );
    // Set status bar to match app background
    import('@capacitor/status-bar').then(({ StatusBar, Style }) => {
      StatusBar.setStyle({ style: Style.Dark });
      StatusBar.setBackgroundColor({ color: '#080b10' });
    }).catch(() => {});
    // Start OTA update manager (checks for web bundle updates in background)
    import('./update-manager.js').then(async ({ initUpdateManager, getPendingOtaUpdateReady }) => {
      await initUpdateManager();
      const ready = getPendingOtaUpdateReady();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent<OtaUpdateReadyDetail | null>(OTA_UPDATE_READY_EVENT, { detail: ready }));
      }
    }).catch(() => {});
    let nativeReadyMarked = false;
    const markNativeReady = () => {
      if (nativeReadyMarked) return;
      nativeReadyMarked = true;
      nativeServerUrlLoadedRef.current = true;
      setNativeReady(true);
      // Hide native splash screen immediately without extra native fade-out delay
      import('@capacitor/splash-screen').then(({ SplashScreen }) => SplashScreen.hide({ fadeOutDuration: 0 })).catch(() => {});
    };
    (async () => {
      try {
        const url = await getServerUrl();
        nativeResolvedServerUrlRef.current = url;
        nativeServerUrlLoadedRef.current = true;
        nativeServerUrlRef.current = url;
        setNativeServerUrl(url);
        if (url) configureApi(url);

        await initializeServerScopedAuth(url);
        const storedKey = url ? await getAuthKey(url) : null;
        if (storedKey && isCurrentAuthGeneration()) {
          configureApiKey(storedKey);
          const cachedAuth = authRef.current;
          const cachedUserId = cachedAuth && cachedAuth.baseUrl === url && cachedAuth.userId
            ? cachedAuth.userId
            : null;
          const verifyStartupMe = async () => {
            const meTimeoutController = typeof AbortController !== 'undefined' ? new AbortController() : null;
            let meTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              const meTimeoutPromise = new Promise<never>((_, reject) => {
                meTimeoutTimer = setTimeout(() => {
                  const timeoutErr = new ApiError(504, 'startup_me_timeout');
                  meTimeoutController?.abort(timeoutErr);
                  reject(timeoutErr);
                }, NATIVE_STARTUP_ME_TIMEOUT_MS);
              });
              const meRequest = apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me', {
                bearerToken: storedKey,
                skipAuthExpired: true,
                ...(cachedUserId ? { expectedUserId: cachedUserId } : {}),
                ...(meTimeoutController ? { signal: meTimeoutController.signal } : {}),
              });
              const user = await Promise.race([meRequest, meTimeoutPromise]);
              if (!isCurrentAuthGeneration()) return;
              const authState: AuthState = { userId: user.id, baseUrl: url! };
              if (!authRef.current || authRef.current.userId !== user.id || authRef.current.baseUrl !== url) {
                authMutationGenerationRef.current += 1;
              }
              configureExpectedUserId(user.id);
              setFileRelayUser(user.id);
              setServerR2RelayEnabled(user.r2RelayEnabled === true);
              localStorage.setItem('rcc_auth', JSON.stringify(authState));
              setAuth((prev) => (prev && prev.userId === authState.userId && prev.baseUrl === authState.baseUrl ? prev : authState));
            } catch (err) {
              console.warn('[native] /me failed:', err);
              const isIdentityInvalidated = err instanceof ApiError && (
                err.status === 401
                || (err.status === 409 && (
                  err.code === AUTH_IDENTITY_ERRORS.CHANGED
                  || err.code === 'expected_user_id_mismatch'
                  || err.body.includes(AUTH_IDENTITY_ERRORS.CHANGED)
                  || err.body.includes('expected_user_id_mismatch')
                ))
                || (err.status === 403 && (
                  err.body.includes(AUTH_ERROR_CODES.ACCOUNT_DISABLED)
                  || err.body.includes(AUTH_ERROR_CODES.ACCOUNT_PENDING)
                ))
              );
              if (isIdentityInvalidated) {
                if (!isCurrentAuthGeneration()) return;
                await clearAuthState(
                  err.status === 409 ? AUTH_IDENTITY_ERRORS.CHANGED : 'native_startup_me_401',
                  { credentialServerUrl: url },
                );
              } else {
                if (!isCurrentAuthGeneration()) return;
                const cachedAuthNow = authRef.current;
                if (cachedAuthNow && cachedAuthNow.baseUrl === url && cachedAuthNow.userId) {
                  // Offline or 1.5s startup timeout: keep storedKey configured and
                  // continue to the previously stored auth state instead of blocking splash.
                  configureApiKey(storedKey);
                  configureExpectedUserId(cachedAuthNow.userId);
                  setFileRelayUser(cachedAuthNow.userId);
                } else {
                  clearApiKey();
                }
              }
            } finally {
              if (meTimeoutTimer !== undefined) clearTimeout(meTimeoutTimer);
              markNativeReady();
            }
          };

          if (cachedUserId) {
            configureExpectedUserId(cachedUserId);
            setFileRelayUser(cachedUserId);
            markNativeReady();
            void verifyStartupMe();
          } else {
            await verifyStartupMe();
          }
        }
      } catch (e) {
        console.error('[native] init error:', e);
      } finally {
        markNativeReady();
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The HTML splash masks JS/native startup work. Exit as soon as ready (with a
  // tiny <=150ms floor from first paint to avoid a sub-frame flash); explicit
  // server-switch reloads take the instant fast path.
  useEffect(() => {
    const splash = document.getElementById('splash');
    if (!splash) { setSplashDone(true); return; }
    if (!nativeReady && !nativeCallback) return;
    if (nativeCallback) { splash.remove(); setSplashDone(true); return; }
    const SPLASH_MIN_PAINT_MS = 120;
    const SPLASH_EXIT_MS = 80;
    const firstPaintMs = splashFirstPaintMsRef.current ?? (
      typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0
    );
    const nowMs = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
    const elapsedMs = Math.max(0, nowMs - firstPaintMs);
    const remainingMs = Math.max(0, SPLASH_MIN_PAINT_MS - elapsedMs);
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const startExit = () => {
      splash.classList.add('splash-exit');
      exitTimer = setTimeout(() => { splash.remove(); setSplashDone(true); }, SPLASH_EXIT_MS);
    };
    if (remainingMs === 0) {
      startExit();
      return () => {
        if (exitTimer) clearTimeout(exitTimer);
      };
    }
    const timer = setTimeout(startExit, remainingMs);
    return () => {
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
    };
  }, [nativeReady]);

  // Native: init push notifications after login
  useEffect(() => {
    if (!auth || !isNative()) return;
    let cancelled = false;
    const expectedAuth = { userId: auth.userId, baseUrl: auth.baseUrl };
    const expectedGeneration = authMutationGenerationRef.current;
    getAuthKey(auth.baseUrl).then((key) => {
      if (cancelled || !key) return;
      if (authMutationGenerationRef.current !== expectedGeneration) return;
      if (authRef.current?.userId !== expectedAuth.userId || authRef.current?.baseUrl !== expectedAuth.baseUrl) return;
      initPushNotifications(key, expectedAuth.baseUrl, expectedAuth.userId).catch(console.warn);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [auth]);

  // Native: clear server-side push badge whenever the app becomes visible with
  // a valid auth context. AppDelegate also tries via JS bridge, but that can
  // fire before the web bundle is ready, leaving badge_count stale.
  useEffect(() => {
    if (!auth || !isNative()) return;
    void resetPushBadge();
    let cancelDeferred = () => {};
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        cancelDeferred();
        cancelDeferred = scheduleDeferredResumeTask(() => { void resetPushBadge(); }, 150);
      } else {
        cancelDeferred();
        cancelDeferred = () => {};
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelDeferred();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth]);

  // Sync server-side TTS config (non-blocking) when authenticated session initializes
  useEffect(() => {
    if (!auth) return;
    if (typeof syncTtsConfigFromServer === 'function') {
      void syncTtsConfigFromServer();
    }
  }, [auth]);

  // Keep per-server and type push preferences synchronized with Settings -> Notifications and remote devices.
  useEffect(() => {
    if (!auth) return;
    let disposed = false;
    const unsubscribeTypes = typeof subscribePushNotificationPreferences === 'function'
      ? subscribePushNotificationPreferences((next) => {
        pushPrefVersionRef.current += 1;
        pushPreferencesRef.current = next;
        setPushPreferences(next);
      })
      : () => {};
    const unsubscribe = typeof subscribePushEnabledServers === 'function'
      ? subscribePushEnabledServers((next) => {
        pushEnabledServersRef.current = next;
        setPushEnabledServers(next);
      })
      : () => {};
    if (typeof getLocalPushNotificationPreferences === 'function') {
      const localTypes = getLocalPushNotificationPreferences();
      pushPreferencesRef.current = localTypes;
      setPushPreferences(localTypes);
    }
    if (typeof getLocalPushEnabledServers === 'function') {
      const localServers = getLocalPushEnabledServers();
      pushEnabledServersRef.current = localServers;
      setPushEnabledServers(localServers);
    }
    if (typeof fetchPushNotificationSettings === 'function') {
      const startVersion = pushPrefVersionRef.current;
      const startGen = typeof getCurrentPushNotificationEditGeneration === 'function'
        ? getCurrentPushNotificationEditGeneration()
        : 0;
      void fetchPushNotificationSettings().then(async (snapshot) => {
        if (disposed) return;
        const dirtyNow = typeof hasUnsyncedPushNotificationEdits === 'function' && hasUnsyncedPushNotificationEdits();
        const currentGen = typeof getCurrentPushNotificationEditGeneration === 'function'
          ? getCurrentPushNotificationEditGeneration()
          : 0;
        const staleRead = dirtyNow || pushPrefVersionRef.current !== startVersion || currentGen !== startGen;
        if (snapshot) {
          if (snapshot.types !== null && !staleRead) {
            pushPrefVersionRef.current += 1;
            pushPreferencesRef.current = snapshot.types;
            setPushPreferences(snapshot.types);
          }
          if (snapshot.enabledServerIds !== undefined && (typeof hasUnsyncedPushEnabledServerEdits !== 'function' || !hasUnsyncedPushEnabledServerEdits())) {
            pushEnabledServersRef.current = snapshot.enabledServerIds;
            setPushEnabledServers(snapshot.enabledServerIds);
          }
          return;
        }
        if (
          !staleRead
          && hasNativeProPlugin()
          && typeof getNativeProLiveActivityPreferences === 'function'
        ) {
          const nativePrefs = await getNativeProLiveActivityPreferences();
          if (disposed || !nativePrefs) return;
          const afterDirty = typeof hasUnsyncedPushNotificationEdits === 'function' && hasUnsyncedPushNotificationEdits();
          const afterGen = typeof getCurrentPushNotificationEditGeneration === 'function'
            ? getCurrentPushNotificationEditGeneration()
            : 0;
          if (afterDirty || pushPrefVersionRef.current !== startVersion || afterGen !== startGen) {
            return;
          }
          applyMainSessionsOnlyFromNative(nativePrefs.mainSessionsOnly);
        }
      }).finally(() => {
        if (!disposed) setPushPrefsHydrated(true);
      });
    } else {
      setPushPrefsHydrated(true);
    }
    let cancelDeferredFetch = () => {};
    const onVisible = () => {
      if (document.visibilityState === 'visible' && typeof fetchPushNotificationSettings === 'function') {
        cancelDeferredFetch();
        cancelDeferredFetch = scheduleDeferredResumeTask(() => { void fetchPushNotificationSettings(); }, 550);
      } else {
        cancelDeferredFetch();
        cancelDeferredFetch = () => {};
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      cancelDeferredFetch();
      setPushPrefsHydrated(false);
      unsubscribeTypes();
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth, applyMainSessionsOnlyFromNative]);

  useEffect(() => {
    if (!auth || !pushPrefsHydrated || !hasNativeProPlugin()) return;
    if (typeof setNativeProLiveActivityPreferences !== 'function') return;
    const mainSessionsOnly = !pushPreferences.includes(PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION);
    void setNativeProLiveActivityPreferences(mainSessionsOnly);
  }, [auth, pushPreferences, pushPrefsHydrated]);

  // PC App auto-registration as a shared remote ASR provider + client provider freshness sync.
  useEffect(() => {
    if (!auth) {
      remoteVoiceProvider.stop();
      resetRemoteVoiceClientForTesting();
      return;
    }
    void remoteVoiceProvider.start();
    const stopRefresh = installRemoteVoiceAutoRefresh();
    return () => {
      stopRefresh();
      remoteVoiceProvider.stop();
    };
  }, [auth?.userId]);

  // Desktop / pc-app: keep GlobalTaskHub notification stream active when OS notifications
  // are permitted & enabled, and dispatch native Notification banners across all servers.
  useEffect(() => {
    if (!auth || isNative()) return;
    let releaseStream: (() => void) | null = null;
    const syncStream = () => {
      const shouldListen = canReceiveDesktopNotifications();
      if (shouldListen && !releaseStream) {
        releaseStream = globalTaskModeStore.acquire();
      } else if (!shouldListen && releaseStream) {
        const rel = releaseStream;
        releaseStream = null;
        rel();
      }
    };
    syncStream();
    window.addEventListener(DESKTOP_NOTIFICATION_PREFS_CHANGED_EVENT, syncStream);
    const unsubscribeNotifications = globalTaskModeStore.subscribeNotifications((event) => {
      const hubServers = globalTaskModeStore.getState().servers.map((s) => s.id);
      const accessible = new Set<string>([...hubServers, ...serversRef.current.map((s) => s.id)]);
      showDesktopNotification(event, {
        activeServerId: selectedServerIdRef.current,
        activeSession: activeSessionRef.current,
        accessibleServerIds: [...accessible],
      });
    });
    return () => {
      window.removeEventListener(DESKTOP_NOTIFICATION_PREFS_CHANGED_EVENT, syncStream);
      unsubscribeNotifications();
      if (releaseStream) {
        releaseStream();
        releaseStream = null;
      }
    };
  }, [auth]);

  // When session expires mid-session (refresh failed), clear auth and show login.
  // Registered once so any apiFetch 401 after refresh failure lands here.
  useEffect(() => {
    onAuthExpired((reason?: string) => {
      void clearAuthState(reason ?? 'expired', {
        credentialServerUrl: authRef.current?.baseUrl ?? nativeServerUrlRef.current,
      });
    });
  }, [clearAuthState]);


  // Verify session via /api/auth/user/me on mount (cookie-based auth)
  // Also handles post-OAuth redirect: cookie was set by server, we just need to confirm.
  useEffect(() => {
    if (isNative()) return; // native uses biometric auth flow above
    const authGeneration = authMutationGenerationRef.current;
    const baseUrl = window.location.origin;
    configureApi(baseUrl);
    console.warn('[auth] mount: verifying session via /api/auth/user/me');
    void apiFetch<{ id: string; scope?: 'doc_collaborator' | null; r2RelayEnabled?: boolean }>('/api/auth/user/me').then((user) => {
      console.warn(`[auth] /me OK: userId=${user.id}`);
      if (user.scope === 'doc_collaborator') {
        setIsDocCollaborator(true);
      } else {
        setIsDocCollaborator(false);
      }
      try { sessionStorage.removeItem(LOGIN_SESSION_NOT_STUCK_KEY); } catch { /* ignore */ }
      if (authGeneration !== authMutationGenerationRef.current) return;
      if (auth && auth.userId !== user.id) {
        void clearAuthState(AUTH_IDENTITY_ERRORS.CHANGED, { credentialServerUrl: auth.baseUrl });
        return;
      }
      const authState: AuthState = { userId: user.id, baseUrl };
      if (!authRef.current || authRef.current.userId !== authState.userId || authRef.current.baseUrl !== authState.baseUrl) {
        authMutationGenerationRef.current += 1;
      }
      configureExpectedUserId(user.id);
      setFileRelayUser(user.id);
      setServerR2RelayEnabled(user.r2RelayEnabled === true);
      if (typeof syncWebCookieUserMarker === 'function') {
        syncWebCookieUserMarker(user.id, { broadcastIfChanged: true });
      }
      localStorage.setItem('rcc_auth', JSON.stringify(authState));
      setAuth((prev) => {
        if (prev && prev.userId === authState.userId && prev.baseUrl === authState.baseUrl) return prev;
        return authState;
      });
    }).catch(async (err) => {
      console.warn(`[auth] /me FAILED:`, err instanceof ApiError ? `${err.status}: ${err.body}` : err);
      if (err instanceof ApiError && err.status === 401) {
        // Only a login that just completed sets this flag, right before its
        // own reload -- an ordinary logged-out visitor never does. Consuming
        // it here (rather than leaving it for LoginPage to read at mount)
        // means the message only ever appears once we know verification
        // truly failed, not the instant LoginPage renders. Checked in both
        // branches below: a stale local `auth` record from a previous login
        // must not swallow the flag and delay the message to a later reload.
        try {
          if (sessionStorage.getItem(LOGIN_SESSION_NOT_STUCK_KEY) === '1') {
            sessionStorage.removeItem(LOGIN_SESSION_NOT_STUCK_KEY);
            setSessionNotStuck(true);
          }
        } catch { /* ignore storage restrictions */ }
        // A logged-out cold start has no auth state to clear. Running the full
        // clear path anyway used to erase an explicit shared hash before the
        // user could sign in and continue to that tab.
        if (auth) {
          await clearAuthState('mount_verify_401', { credentialServerUrl: auth.baseUrl });
        }
      }
    }).finally(() => {
      setInitialAuthVerificationPending(false);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const prevOnlyOfficeAuthScopeRef = useRef<string | null>(null);
  // Configure API client when auth changes; start/stop proactive refresh timer
  useEffect(() => {
    configureExpectedUserId(auth?.userId ?? null);
    let cancelPrewarm = () => {};
    const nextAuthScope = auth ? `${auth.baseUrl ?? ''}\n${auth.userId ?? ''}` : null;
    if (prevOnlyOfficeAuthScopeRef.current !== null && prevOnlyOfficeAuthScopeRef.current !== nextAuthScope) {
      resetOnlyOfficePrewarm();
    }
    prevOnlyOfficeAuthScopeRef.current = nextAuthScope;
    if (auth) {
      configureApi(auth.baseUrl);
      startProactiveRefresh();
      cancelPrewarm = scheduleOnlyOfficePrewarm();
    } else {
      stopProactiveRefresh();
    }
    return () => {
      cancelPrewarm();
      stopProactiveRefresh();
    };
  }, [auth]);

  // Refresh session whenever the tab becomes visible again (mobile browsers pause
  // setInterval when the tab is backgrounded, so the proactive timer may miss).
  // Rate-limited to avoid excessive token rotation from frequent tab switches.
  useEffect(() => {
    if (!auth) return;
    let cancelDeferred = () => {};
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        cancelDeferred();
        cancelDeferred = scheduleDeferredResumeTask(() => { void refreshSessionIfStale(2 * 60 * 1000); }, 250);
      } else {
        cancelDeferred();
        cancelDeferred = () => {};
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelDeferred();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth]);

  // Re-sync the session list — which carries the daemon-authoritative transport
  // send queue (`transportPendingMessages`) — every time the app returns to the
  // foreground. The WS reconnect path (socket_open / probe_recovered) and the
  // native resume hook already request it, but a socket that quietly survived
  // backgrounding never fires a reconnect, so a phone unlocked after the screen
  // was off would keep showing a stale/empty queue ("熄屏发出的队列信息重开 app
  // 不会同步"). This request is cheap + idempotent; the short cooldown dedupes the
  // reconnect+foreground double-fire and rapid desktop tab switches.
  useEffect(() => {
    let lastSyncAt = 0;
    let cancelPending: (() => void) | null = null;
    const onVisibleSyncSessions = () => {
      if (document.visibilityState !== 'visible') {
        cancelPending?.();
        cancelPending = null;
        return;
      }
      if (cancelPending !== null) return;
      const now = Date.now();
      if (now - lastSyncAt < 1500) return;
      cancelPending = scheduleAfterForegroundPaint(() => {
        cancelPending = null;
        lastSyncAt = Date.now();
        wsRef.current?.requestSessionList();
      });
    };
    document.addEventListener('visibilitychange', onVisibleSyncSessions);
    return () => {
      cancelPending?.();
      cancelPending = null;
      document.removeEventListener('visibilitychange', onVisibleSyncSessions);
    };
  }, []);

  useEffect(() => {
    if (!auth) return;
    let lastVerifyAt = 0;
    let verifyInFlight = false;
    const verifyAuthStillValid = async (reason: string) => {
      const now = Date.now();
      if (verifyInFlight || now - lastVerifyAt < WEB_AUTH_VERIFY_MIN_INTERVAL_MS) return;
      verifyInFlight = true;
      lastVerifyAt = now;
      const expectedGen = authMutationGenerationRef.current;
      const expectedUserId = auth.userId;
      const expectedBaseUrl = auth.baseUrl;
      const isCurrentContext = () => (
        appMountedRef.current
        && authMutationGenerationRef.current === expectedGen
        && authRef.current?.userId === expectedUserId
        && authRef.current?.baseUrl === expectedBaseUrl
      );
      try {
        await fetchMe({ expectedUserId, shouldNotifyAuthExpired: isCurrentContext });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && isCurrentContext()) {
          await clearAuthState(reason, { credentialServerUrl: expectedBaseUrl });
        }
      } finally {
        verifyInFlight = false;
      }
    };
    let cancelDeferred = () => {};
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        cancelDeferred();
        cancelDeferred = scheduleDeferredResumeTask(() => { void verifyAuthStillValid('visibility_verify_401'); }, 400);
      } else {
        cancelDeferred();
        cancelDeferred = () => {};
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelDeferred();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth, clearAuthState]);

  useEffect(() => {
    if (!auth) return;
    let lastSyncAt = 0;
    let cancelDeferred = () => {};
    const syncHotwords = () => {
      const now = Date.now();
      if (now - lastSyncAt < 1500) return;
      lastSyncAt = now;
      void syncVoiceHotwordsFromServer();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        cancelDeferred();
        cancelDeferred = scheduleDeferredResumeTask(syncHotwords, 700);
      } else {
        cancelDeferred();
        cancelDeferred = () => {};
      }
    };
    window.addEventListener('focus', syncHotwords);
    window.addEventListener('online', syncHotwords);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelDeferred();
      window.removeEventListener('focus', syncHotwords);
      window.removeEventListener('online', syncHotwords);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth]);

  const serverAccountScope = useCallback((server: ServerInfo): { accountUserId: string | null } | Record<string, never> => (
    resolveExplicitTargetAccountScope(
      server.accountUserId,
      companionAccountsRef.current.length > 0
        || companionServersRef.current.length > 0
        || companionSharedEntriesRef.current.some((e) => e.serverId === server.id)
        || Boolean(server.accountBadge),
    ) ?? {}
  ), []);

  const confirmRenameServer = useCallback(async (server: ServerInfo, name: string) => {
    const authGeneration = authMutationGenerationRef.current;
    await apiFetch(`/api/server/${server.id}/name`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
      ...serverAccountScope(server),
    });
    if (!appMountedRef.current || authGeneration !== authMutationGenerationRef.current) return;
    setServers((prev) => prev.map((s) => s.id === server.id ? { ...s, name } : s));
    if (server.id === selectedServerIdRef.current) {
      setSelectedServerName(name);
      safeCriticalLocalStorageSetItem('rcc_server_name', name, { preferredServerId: server.id });
    }
    setRenameServerTarget((current) => current === server ? null : current);
  }, [serverAccountScope]);

  const confirmUpdateServerRemark = useCallback(async (server: ServerInfo, remark: string | null) => {
    const authGeneration = authMutationGenerationRef.current;
    const saved = await updateServerRemark(server.id, remark, serverAccountScope(server));
    if (!appMountedRef.current || authGeneration !== authMutationGenerationRef.current) return;
    const applyRemark = (list: ServerInfo[]) => list.map((s) => (
      s.id === server.id ? { ...s, remark: saved } : s
    ));
    primaryServersRef.current = applyRemark(primaryServersRef.current);
    companionServersRef.current = applyRemark(companionServersRef.current);
    setServers((prev) => applyRemark(prev));
    setRemarkServerTarget((current) => current === server ? null : current);
  }, [serverAccountScope]);

  const handleUpgradeDaemon = useCallback(async (server: ServerInfo) => {
    setDaemonUpgradeConfirmTarget(server);
  }, []);

  const performDaemonUpgrade = useCallback(async (server: ServerInfo) => {
    setDaemonUpgradeRequests((previous) => ({ ...previous, [server.id]: { phase: 'requesting' } }));
    try {
      await apiFetch(`/api/server/${server.id}/upgrade`, {
        method: 'POST',
        body: JSON.stringify(DAEMON_UPGRADE_FORCED_REQUEST_BODY),
        ...serverAccountScope(server),
      });
      setDaemonUpgradeRequests((previous) => ({ ...previous, [server.id]: { phase: 'sent' } }));
    } catch {
      setDaemonUpgradeRequests((previous) => ({ ...previous, [server.id]: { phase: 'failed', message: trans('server.upgrade_failed') } }));
    }
  }, [serverAccountScope, trans]);

  const handleUpgradeAll = useCallback(async () => {
    setDaemonUpgradeConfirmTarget('all');
  }, []);

  const confirmDaemonUpgrade = useCallback(async () => {
    const target = daemonUpgradeConfirmTarget;
    setDaemonUpgradeConfirmTarget(null);
    if (!target) return;
    if (target === 'all') {
      setDaemonUpgradeRequests((previous) => {
        const next = { ...previous };
        servers.forEach((server) => { next[server.id] = { phase: 'requesting' }; });
        return next;
      });
      const results = await Promise.allSettled(servers.map(async (server) => {
        await apiFetch(`/api/server/${server.id}/upgrade`, {
          method: 'POST',
          body: JSON.stringify(DAEMON_UPGRADE_FORCED_REQUEST_BODY),
          ...serverAccountScope(server),
        });
        return server.id;
      }));
      setDaemonUpgradeRequests((previous) => {
        const next = { ...previous };
        results.forEach((result, index) => {
          const id = servers[index]?.id;
          if (!id) return;
          next[id] = result.status === 'rejected'
            ? { phase: 'failed', message: trans('server.upgrade_failed') }
            : { phase: 'sent' };
        });
        return next;
      });
      return;
    }
    await performDaemonUpgrade(target);
  }, [daemonUpgradeConfirmTarget, performDaemonUpgrade, serverAccountScope, servers, trans]);

  const [toasts, setToasts] = useState<AppToast[]>([]);
  const showSuccessToast = useCallback((title: string) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, kind: 'success', title }]);
    setTimeout(() => setToasts((prev) => prev.filter((toast) => toast.id !== id)), 4000);
  }, []);
  const showErrorToast = useCallback((title: string) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, kind: 'error', title }]);
    setTimeout(() => setToasts((prev) => prev.filter((toast) => toast.id !== id)), 5000);
  }, []);

  const handleDeleteServer = useCallback(async (server: ServerInfo) => {
    try {
      await apiFetch(`/api/server/${server.id}`, {
        method: 'DELETE',
        ...serverAccountScope(server),
      });
      setServers((prev) => prev.filter((s) => s.id !== server.id));
      ownedServerIdsRef.current.delete(server.id);
      knownOwnedServerIdsRef.current?.delete(server.id);
      setNewDevicePushPrompts((prev) => prev.filter((item) => item.id !== server.id));
      if (server.id === selectedServerId) {
        autoEntryRunRef.current++;
        setManualDashboard(true);
        selectedServerIdRef.current = null;
        setSelectedServerAccountScopeState(null);
        setSelectedServerAccountScope(null);
        setSelectedServerId(null);
        setSelectedServerName(null);
        localStorage.removeItem('rcc_server');
        localStorage.removeItem('rcc_server_name');
        localStorage.removeItem('rcc_session');
      }
      setDeleteTarget(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showErrorToast(trans('server.delete_error', { error: message }));
    }
  }, [selectedServerId, serverAccountScope, showErrorToast, trans]);

  const mergeSharedEntryList = useCallback((
    primaryEntries: readonly SharedEntrySummary[],
    companionEntries: readonly SharedEntrySummary[],
  ): SharedEntrySummary[] => {
    const hasCompanions = companionAccountsRef.current.length > 0;
    const primaryBadge = hasCompanions ? primaryAccountBadgeRef.current : null;
    const merged: SharedEntrySummary[] = [];
    const seenIds = new Set<string>();
    for (const entry of primaryEntries) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      merged.push(primaryBadge ? { ...entry, accountBadge: primaryBadge } : entry);
    }
    for (const entry of companionEntries) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      merged.push(entry);
    }
    return merged;
  }, []);

  const rebuildMergedServers = useCallback((options?: { requestStartedAt?: number }) => {
    const hasCompanions = companionAccountsRef.current.length > 0;
    const primaryBadge = hasCompanions ? primaryAccountBadgeRef.current : null;
    const primaryList = primaryServersRef.current.map((s) => (
      primaryBadge ? { ...s, accountBadge: primaryBadge } : s
    ));
    const ownedSet = ownedServerIdsRef.current;
    const seenIds = new Set(primaryList.map((s) => s.id));
    const companionList: ServerInfo[] = [];
    const ownerPairs: Array<[string, string]> = [];
    for (const s of companionServersRef.current) {
      if (ownedSet.has(s.id) || seenIds.has(s.id) || !s.accountUserId) continue;
      seenIds.add(s.id);
      companionList.push(s);
      ownerPairs.push([s.id, s.accountUserId]);
    }
    companionServerIdsRef.current = new Set(companionList.map((s) => s.id));
    setCompanionServerOwners(ownerPairs);
    const mergedIncoming = companionList.length > 0 ? [...primaryList, ...companionList] : primaryList;
    setServers((previous) => mergeServerNavigation(mergedIncoming, previous, sharedNavigationServerIdsRef.current, options));
  }, []);

  const applyServerInventory = useCallback((incoming: ServerInfo[], options?: { requestStartedAt?: number }) => {
    // Authoritative ownership, kept apart from `servers` on purpose.
    // `handleOpenSharedEntry` merges the shared server into `servers` so the
    // rest of the UI can render it, which makes that array a MIXED inventory:
    // membership there proves the app has seen a server, never that this
    // account owns it. Ownership decides whether a route may skip the
    // /api/shares/open coverage check, so it must come from /api/server and
    // nowhere else.
    const nextOwnedIds = new Set(incoming.map((server) => server.id));
    ownedServerIdsRef.current = nextOwnedIds;
    primaryServersRef.current = incoming;

    if (knownOwnedServerIdsRef.current === null) {
      // Establish initial baseline once per session/auth context — never prompt on boot or refresh.
      knownOwnedServerIdsRef.current = new Set(nextOwnedIds);
    } else {
      const prevOwnedIds = knownOwnedServerIdsRef.current;
      const newlyBound = incoming.filter((server) => !prevOwnedIds.has(server.id));
      if (newlyBound.length > 0) {
        const priorAccessibleIds = [...new Set([...prevOwnedIds, ...controlledMachineServerIdsRef.current])];
        const handledIds = readHandledNewDevicePushIds(authRef.current);
        const currentExplicit = pushEnabledServersRef.current;
        const toQueue: PendingNewDevicePushPrompt[] = [];
        for (const server of newlyBound) {
          if (queuedNewDeviceIdsRef.current.has(server.id) || handledIds.has(server.id)) {
            continue;
          }
          if (Array.isArray(currentExplicit) && currentExplicit.includes(server.id)) {
            markHandledNewDevicePushId(authRef.current, server.id);
            queuedNewDeviceIdsRef.current.add(server.id);
            continue;
          }
          queuedNewDeviceIdsRef.current.add(server.id);
          toQueue.push({
            id: server.id,
            name: server.name,
            priorAccessibleServerIds: priorAccessibleIds,
          });
        }
        if (toQueue.length > 0) {
          setNewDevicePushPrompts((prev) => [...prev, ...toQueue]);
        }
      }
      knownOwnedServerIdsRef.current = new Set(nextOwnedIds);
    }

    rebuildMergedServers(options);
  }, [rebuildMergedServers]);

  const serverLoadSeqRef = useRef(0);
  const serverLoadAppliedSeqRef = useRef(0);
  const lastServerRefreshAtRef = useRef(0);

  // Load servers list whenever auth is available
  const loadServers = useCallback(async () => {
    if (!auth || !authRef.current || authRef.current.userId !== auth.userId) {
      return;
    }
    if (isNative() && !nativeReady) {
      return;
    }
    const requestUserId = auth.userId;
    const requestEndpoint = getApiBaseUrl();
    const requestStartedAt = Date.now();
    const requestSeq = ++serverLoadSeqRef.current;
    lastServerRefreshAtRef.current = requestStartedAt;
    try {
      const [data, machinesData] = await Promise.all([
        apiFetch<{ servers: ServerInfo[] }>('/api/server'),
        apiFetch<{ machines?: Array<{ serverId?: unknown }> }>('/api/machines').catch(() => null),
      ]);
      const currentAuth = authRef.current;
      const isAuthValid = Boolean(
        currentAuth &&
        currentAuth.userId === requestUserId &&
        getApiBaseUrl() === requestEndpoint
      );
      if (!isAuthValid || requestSeq < serverLoadAppliedSeqRef.current) {
        return;
      }
      serverLoadAppliedSeqRef.current = requestSeq;
      if (Array.isArray(machinesData?.machines)) {
        const machineIds = sanitizePushEnabledServerIds(
          machinesData.machines.map((m) => (typeof m.serverId === 'string' ? m.serverId : '')),
        );
        controlledMachineServerIdsRef.current = machineIds;
        setControlledMachineServerIds(machineIds);
      }
      applyServerInventory(data.servers, { requestStartedAt });
      setServersSynced(true);
    } catch {
      // Preserve the last known list on refresh failures. The request is still
      // considered resolved so the UI can escape the initial connecting gate.
    } finally {
      const currentAuth = authRef.current;
      const isAuthValid = Boolean(
        currentAuth &&
        currentAuth.userId === requestUserId &&
        getApiBaseUrl() === requestEndpoint
      );
      if (isAuthValid && requestSeq >= serverLoadAppliedSeqRef.current) {
        setServersLoaded(true);
        setPresenceTick((t) => (t + 1) % 1_000_000);
      }
    }
  }, [auth, nativeReady, applyServerInventory]);

  useEffect(() => {
    lastServerRefreshAtRef.current = 0;
    setServersLoaded(false);
    setServersSynced(false);
    knownOwnedServerIdsRef.current = null;
    queuedNewDeviceIdsRef.current.clear();
    setNewDevicePushPrompts([]);
    void loadServers();
  }, [loadServers]);

  useEffect(() => {
    if (!auth || !selectedServerId || !serversLoaded) return;
    const selectedServer = servers.find((server) => server.id === selectedServerId);
    if (!selectedServer || isServerOnline(selectedServer)) return;
    const expectedGen = authMutationGenerationRef.current;
    const expectedUserId = auth.userId;
    const expectedBaseUrl = auth.baseUrl;
    const isCurrentContext = () => (
      appMountedRef.current
      && authMutationGenerationRef.current === expectedGen
      && authRef.current?.userId === expectedUserId
      && authRef.current?.baseUrl === expectedBaseUrl
    );
    void fetchMe({ expectedUserId, shouldNotifyAuthExpired: isCurrentContext }).catch(async (err) => {
      if (err instanceof ApiError && err.status === 401 && isCurrentContext()) {
        await clearAuthState('server_offline_verify_401', { credentialServerUrl: expectedBaseUrl });
      }
    });
  }, [auth, clearAuthState, selectedServerId, servers, serversLoaded]);

  // Periodically refresh server list so lastHeartbeatAt stays current
  const lastSharedAuthUserIdRef = useRef<string | null>(null);

  const refreshSharedEntriesRef = useRef<((options?: { silent?: boolean; isRetry?: boolean; coalesceInFlight?: boolean }) => Promise<void>) | null>(null);

  const refreshSharedEntries = useCallback(async (options?: { silent?: boolean; isRetry?: boolean; coalesceInFlight?: boolean }) => {
    const currentUserId = authRef.current?.userId ?? null;
    const currentBaseUrl = authRef.current?.baseUrl ?? null;

    // Preserve an active same-auth discovery when foreground/focus fires while
    // cold-start or manual discovery is already running; explicit refreshes and
    // 30s interval polls still supersede stalled requests.
    const inFlight = sharedDiscoveryInFlightRef.current;
    if (
      options?.coalesceInFlight &&
      !options?.isRetry &&
      currentUserId &&
      inFlight &&
      !inFlight.controller.signal.aborted &&
      inFlight.userId === currentUserId &&
      inFlight.baseUrl === currentBaseUrl
    ) {
      return inFlight.promise;
    }

    if (
      options?.coalesceInFlight &&
      !options?.isRetry &&
      currentUserId &&
      lastSharedAuthUserIdRef.current === currentUserId &&
      sharedDiscoveryRetryTimerRef.current !== null
    ) {
      return;
    }

    if (!options?.isRetry && sharedDiscoveryRetryTimerRef.current) {
      clearTimeout(sharedDiscoveryRetryTimerRef.current);
      sharedDiscoveryRetryTimerRef.current = null;
      if (!options?.silent) {
        sharedDiscoveryRetryCountRef.current = 0;
        setSharedDiscoveryRetryPending(false);
      }
    }

    // Abort any prior in-flight discovery
    sharedDiscoveryAbortRef.current?.abort();
    const abortController = new AbortController();
    sharedDiscoveryAbortRef.current = abortController;

    const currentDiscoveryGen = ++sharedDiscoveryGenerationRef.current;
    const currentAuthGen = authMutationGenerationRef.current;

    if (!authRef.current || !currentUserId) {
      sharedDiscoveryInFlightRef.current = null;
      if (sharedDiscoveryRetryTimerRef.current) {
        clearTimeout(sharedDiscoveryRetryTimerRef.current);
        sharedDiscoveryRetryTimerRef.current = null;
      }
      sharedDiscoveryRetryCountRef.current = 0;
      setSharedDiscoveryRetryPending(false);
      sharedEntriesSuccessSeqRef.current = 0;
      setSharedEntriesSuccessSeq(0);
      cancelDowngradedFallbackRecovery();
      lastSharedAuthUserIdRef.current = null;
      lastSharedEntryIdByServerRef.current.clear();
      visitedSharedSessionsByServerRef.current.clear();
      visitedSharedSubSessionsByServerRef.current.clear();
      observedActiveSharedEntryIdsRef.current.clear();
      observedSharedEntriesByIdRef.current.clear();
      deniedSharedEntryIdsRef.current = new Set();
      setDeniedSharedEntryIds(new Set());
      setSelectedShareCoverageRole(null);
      setSharedEntries([]);
      primarySharedEntriesRef.current = [];
      companionSharedEntriesRef.current = [];
      setSharedEntriesError(null);
      setSharedEntriesLoaded(false);
      setSharedEntriesLoading(false);
      return;
    }
    // Account switch boundary: if switching users, immediately clear prior user's shared entries
    if (lastSharedAuthUserIdRef.current !== currentUserId) {
      lastSharedAuthUserIdRef.current = currentUserId;
      sharedDiscoveryRetryCountRef.current = 0;
      setSharedDiscoveryRetryPending(false);
      sharedEntriesSuccessSeqRef.current = 0;
      setSharedEntriesSuccessSeq(0);
      cancelDowngradedFallbackRecovery();
      lastSharedEntryIdByServerRef.current.clear();
      visitedSharedSessionsByServerRef.current.clear();
      visitedSharedSubSessionsByServerRef.current.clear();
      observedActiveSharedEntryIdsRef.current.clear();
      observedSharedEntriesByIdRef.current.clear();
      deniedSharedEntryIdsRef.current = new Set();
      setDeniedSharedEntryIds(new Set());
      setSelectedShareCoverageRole(null);
      setSharedEntries([]);
      primarySharedEntriesRef.current = [];
      companionSharedEntriesRef.current = [];
    }
    if (!options?.silent) {
      deniedSharedEntryIdsRef.current = new Set();
      setDeniedSharedEntryIds(new Set());
      setSharedEntriesLoading(true);
      setSharedEntriesLoaded(false);
      setSharedEntriesError(null);
    }

    const timeoutTimer = setTimeout(() => {
      abortController.abort(new Error('Shared discovery timed out after 15s'));
    }, 15_000);

    const isCurrentValidRequest = () => (
      !abortController.signal.aborted &&
      sharedDiscoveryGenerationRef.current === currentDiscoveryGen &&
      authMutationGenerationRef.current === currentAuthGen &&
      authRef.current?.userId === currentUserId &&
      authRef.current?.baseUrl === currentBaseUrl
    );

    const isCurrentGeneration = () => (
      sharedDiscoveryGenerationRef.current === currentDiscoveryGen &&
      authMutationGenerationRef.current === currentAuthGen &&
      authRef.current?.userId === currentUserId &&
      authRef.current?.baseUrl === currentBaseUrl
    );

    const runDiscovery = (async () => {
      try {
        const entries = await discoverSharedEntries({ signal: abortController.signal });

        if (!isCurrentValidRequest()) return;

        sharedDiscoveryRetryCountRef.current = 0;
        if (sharedDiscoveryRetryTimerRef.current) {
          clearTimeout(sharedDiscoveryRetryTimerRef.current);
          sharedDiscoveryRetryTimerRef.current = null;
        }
        setSharedDiscoveryRetryPending(false);
        sharedEntriesSuccessSeqRef.current += 1;
        setSharedEntriesSuccessSeq(sharedEntriesSuccessSeqRef.current);

        primarySharedEntriesRef.current = entries;
        const mergedEntries = mergeSharedEntryList(entries, companionSharedEntriesRef.current);
        const activeIds = new Set(mergedEntries.filter((entry) => entry.status === 'active').map((entry) => entry.serverId));
        sharedNavigationServerIdsRef.current = activeIds;
        for (const entry of mergedEntries) {
          if (entry.status === 'active') {
            observedActiveSharedEntryIdsRef.current.add(entry.id);
            observedSharedEntriesByIdRef.current.set(entry.id, entry);
          }
        }
        setSharedEntries(mergedEntries);

        // Build mapping of freshest known heartbeat per serverId from active grants
        const grantMap = new Map<string, SharedEntrySummary>();
        for (const entry of mergedEntries) {
          if (entry.status === 'active' && typeof entry.lastHeartbeatAt === 'number') {
            const cur = grantMap.get(entry.serverId);
            if (!cur || (typeof cur.lastHeartbeatAt === 'number' && entry.lastHeartbeatAt > cur.lastHeartbeatAt)) {
              grantMap.set(entry.serverId, entry);
            }
          }
        }

        // Update visited shared server heartbeat snapshots so leaving them >60s does not falsely grey them out
        setServers((previous) => previous.map((server) => {
          if (ownedServerIdsRef.current.has(server.id) || companionServerIdsRef.current.has(server.id)) return server;
          const grant = grantMap.get(server.id);
          if (!grant || typeof grant.lastHeartbeatAt !== 'number') return server;
          const grantObservedAt = grant.statusObservedAt ?? grant.lastHeartbeatAt;
          const serverObservedAt = (server as any).statusObservedAt ?? server.lastHeartbeatAt ?? 0;
          // If the server was explicitly marked offline, an old or same-heartbeat grant must not overwrite it
          if (server.status === 'offline' && grantObservedAt <= serverObservedAt && grant.lastHeartbeatAt <= (server.lastHeartbeatAt ?? 0)) {
            return server;
          }
          if (!server.lastHeartbeatAt || grant.lastHeartbeatAt > server.lastHeartbeatAt || (grant.lastHeartbeatAt === server.lastHeartbeatAt && server.status !== 'offline')) {
            return {
              ...server,
              status: grant.serverStatus ?? server.status,
              lastHeartbeatAt: grant.lastHeartbeatAt,
              statusObservedAt: grantObservedAt,
            };
          }
          return server;
        }).filter((server) => ownedServerIdsRef.current.has(server.id) || companionServerIdsRef.current.has(server.id) || activeIds.has(server.id)));
      } catch (err) {
        if (!isCurrentGeneration()) return;
        // On network failure during refresh: preserve existing entries; do not clear to []
        if (!options?.silent) {
          setSharedEntriesError(formatSharedAccessError(err, transRef.current));
        }
        const attempt = sharedDiscoveryRetryCountRef.current;
        if (
          appMountedRef.current &&
          sharedEntriesRef.current.length === 0 &&
          attempt < SHARED_DISCOVERY_RETRY_DELAYS_MS.length &&
          !sharedDiscoveryRetryTimerRef.current
        ) {
          const delayMs = SHARED_DISCOVERY_RETRY_DELAYS_MS[attempt]!;
          sharedDiscoveryRetryCountRef.current = attempt + 1;
          setSharedDiscoveryRetryPending(true);
          sharedDiscoveryRetryTimerRef.current = setTimeout(() => {
            sharedDiscoveryRetryTimerRef.current = null;
            void refreshSharedEntriesRef.current?.({ silent: true, isRetry: true });
          }, delayMs);
        } else if (!sharedDiscoveryRetryTimerRef.current) {
          setSharedDiscoveryRetryPending(false);
        }
      } finally {
        clearTimeout(timeoutTimer);
        if (sharedDiscoveryAbortRef.current === abortController) {
          sharedDiscoveryAbortRef.current = null;
        }
        if (sharedDiscoveryInFlightRef.current?.controller === abortController) {
          sharedDiscoveryInFlightRef.current = null;
        }
        if (isCurrentGeneration()) {
          setSharedEntriesLoading(false);
          setSharedEntriesLoaded(true);
          setPresenceTick((t) => (t + 1) % 1_000_000);
        }
      }
    })();

    sharedDiscoveryInFlightRef.current = {
      controller: abortController,
      promise: runDiscovery,
      userId: currentUserId,
      baseUrl: currentBaseUrl,
    };
    return runDiscovery;
  }, [auth]);
  refreshSharedEntriesRef.current = refreshSharedEntries;

  const handleToggleSharedPrivateDeviceBlock = useCallback(async (serverId: string, blockPrivateDevices: boolean) => {
    const requestAuthGen = authMutationGenerationRef.current;
    const requestUserId = authRef.current?.userId ?? null;
    const requestBaseUrl = authRef.current?.baseUrl ?? null;
    const res = await updateMyServerPrivateDevicePolicy(serverId, blockPrivateDevices);
    const currentAuth = authRef.current;
    if (
      !requestUserId
      || requestBaseUrl === null
      || authMutationGenerationRef.current !== requestAuthGen
      || !currentAuth
      || currentAuth.userId !== requestUserId
      || currentAuth.baseUrl !== requestBaseUrl
    ) {
      return;
    }
    setSharedEntries((prev) => prev.map((entry) => (
      entry.serverId === serverId
        ? { ...entry, blockMyPrivateDevices: res.blockPrivateDevices }
        : entry
    )));
    setServers((prev) => prev.map((srv) => (
      srv.id === serverId
        ? { ...srv, blockMyPrivateDevices: res.blockPrivateDevices }
        : srv
    )));
  }, []);

  useEffect(() => {
    if (!auth) return;
    const id = setInterval(() => {
      void loadServers();
      void refreshSharedEntries({ silent: true });
    }, 30_000);

    const handleForeground = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastServerRefreshAtRef.current < 10_000) return;
      void loadServers();
      void refreshSharedEntries({ silent: true, coalesceInFlight: true });
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleForeground);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleForeground);
    }

    return () => {
      clearInterval(id);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleForeground);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleForeground);
      }
    };
  }, [auth, loadServers, refreshSharedEntries]);

  useEffect(() => {
    if (initialAuthVerificationPending) return;
    void refreshSharedEntries();
  }, [initialAuthVerificationPending, refreshSharedEntries]);

  const managedSharesGenerationRef = useRef(0);
  const refreshManagedShares = useCallback(async () => {
    const generation = ++managedSharesGenerationRef.current;
    const targetServerId = selectedServerId;
    if (!auth || !targetServerId || selectedShareTarget) {
      setManagedSharesState({ serverId: null, loaded: false, shares: [] });
      return;
    }
    setManagedSharesState((prev) => (
      prev.serverId === targetServerId
        ? prev
        : { serverId: targetServerId, loaded: false, shares: [] }
    ));
    try {
      const shares = await listManagedSharesForServer(targetServerId);
      if (generation !== managedSharesGenerationRef.current || selectedServerIdRef.current !== targetServerId) return;
      setManagedSharesState({ serverId: targetServerId, loaded: true, shares });
    } catch {
      if (generation !== managedSharesGenerationRef.current || selectedServerIdRef.current !== targetServerId) return;
      setManagedSharesState({ serverId: targetServerId, loaded: false, shares: [] });
    }
  }, [auth, selectedServerId, selectedShareTarget]);

  useEffect(() => {
    void refreshManagedShares();
  }, [refreshManagedShares]);

  // Fetch sessions from DB immediately when auth + server are available
  useEffect(() => {
    if (!auth || !selectedServerId || selectedShareTarget || sharedHashRestorePending) return;
    const targetServerId = selectedServerId;
    const requestEpoch = ownedServerEpochRef.current;
    let cancelled = false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5_000); // 5s timeout — don't block UI on slow network
    const isCurrentPreAuthoritativeRest = () => (
      !cancelled
      && !ctrl.signal.aborted
      && selectedServerIdRef.current === targetServerId
      && ownedServerEpochRef.current === requestEpoch
      && !(
        wsAuthoritativeServerEpochRef.current?.serverId === targetServerId
        && wsAuthoritativeServerEpochRef.current?.epoch === requestEpoch
      )
    );
    apiFetch<{ sessions: RestServerSessionRow[] }>(
      `/api/server/${targetServerId}/sessions`,
      { signal: ctrl.signal },
    ).then((data) => {
      clearTimeout(timer);
      if (!isCurrentPreAuthoritativeRest()) return;
      const mapped = mapRestServerSessions(data.sessions);
      const preservedIncognito = incognitoMainSessionsByServerRef.current.get(targetServerId) ?? [];
      const currentServerSessions = sessionsServerIdRef.current === targetServerId ? sessionsRef.current : [];
      const mergedForNav = mergeRestSessionList(mapped, currentServerSessions, preservedIncognito);
      if (isCurrentPreAuthoritativeRest()) {
        sessionsServerIdRef.current = targetServerId;
        sessionsRef.current = mergedForNav;
      }
      setSessions((prev) => {
        if (!isCurrentPreAuthoritativeRest()) return prev;
        return mergeRestSessionList(mapped, prev, preservedIncognito);
      });
      const navigableMapped = mergedForNav.filter(isNavigableMainSession);
      const restConfirmedNormalNames = mapped
        .filter((session) => isNavigableMainSession(session) && session.incognito !== true)
        .map((session) => session.name);
      const restConfirmedNames = new Set<string>([
        ...mapped.map((session) => session.name),
        ...preservedIncognito.map((session) => session.name),
      ]);
      // Only mark loaded if we got data — empty means daemon hasn't synced yet,
      // so wait for WS session_list to avoid flashing "No active sessions"
      if (mapped.length > 0 || preservedIncognito.length > 0) {
        setSessionsLoaded(true);
        setAuthoritativeMainCatalog((prev) => (
          prev?.serverId === targetServerId && prev.complete
            ? prev
            : { serverId: targetServerId, complete: false, confirmedMainNames: restConfirmedNames }
        ));
      }
      // Restore the last tab for this server, never the global session value
      // left by another server. A stale/missing snapshot safely falls back
      // to the first navigable tab -- without being recorded as the user's
      // choice, so the memory of what they really had open is kept.
      if (isCurrentPreAuthoritativeRest() && navigableMapped.length > 0) {
        const pendingCandidate = pendingDashboardTabCandidateRef.current;
        if (pendingCandidate && pendingCandidate.serverId === targetServerId) {
          if (!pendingCandidate.incognito && restConfirmedNormalNames.includes(pendingCandidate.sessionName)) {
            pendingDashboardTabCandidateRef.current = null;
            selectMainSessionTabNavRef.current(pendingCandidate.sessionName);
          }
          // Otherwise keep pendingCandidate until authoritative WS session_list settles:
          // REST cannot confirm incognito rows or cached normal rows omitted from DB rows.
        } else {
          restoreLastTabRef.current(targetServerId, navigableMapped.map((session) => session.name));
        }
      }
    }).catch(() => { clearTimeout(timer); /* WS fallback */ });
    return () => { cancelled = true; clearTimeout(timer); ctrl.abort(); };
  }, [auth, selectedServerId, selectedShareTarget, sharedHashRestorePending]);

  const [sessions, setSessions] = useState<SessionInfo[]>(() => {
    const initialServerId = initialHashStateRef.current.serverId;
    if (!initialServerId || initialHashStateRef.current.sharedEntryId || initialSharedTabRestoreRef.current) {
      return [];
    }
    return readCachedServerSessions(initialServerId);
  });
  sessionsRef.current = sessions;
  sessionsServerIdRef.current = selectedServerId;
  const isIncognitoMainSessionName = useCallback((
    serverId: string | null | undefined,
    sessionName: string | null | undefined,
    serverSessions?: readonly SessionInfo[],
  ) => {
    if (!serverId || !sessionName) return false;
    const ownedSessions = serverSessions
      ?? (sessionsServerIdRef.current === serverId ? sessionsRef.current : undefined);
    return isIncognitoTimelineSession(serverId, sessionName)
      || (ownedSessions?.some((s) => s.name === sessionName && s.incognito === true) ?? false)
      || (incognitoMainSessionsByServerRef.current.get(serverId)?.some((s) => s.name === sessionName) ?? false);
  }, []);
  const writeSafeHashState = useCallback((
    serverId: string | null,
    sessionName: string | null,
    sharedEntryId: string | null = null,
  ) => {
    const safeSession = serverId && sessionName && isIncognitoMainSessionName(serverId, sessionName)
      ? null
      : sessionName;
    writeHashState(serverId, safeSession, sharedEntryId);
  }, [isIncognitoMainSessionName]);
  const [sharedActiveDispatchIds, setSharedActiveDispatchIds] = useState<Map<string, string>>(() => new Map());
  const [pendingDaemonModelSwitches, setPendingDaemonModelSwitches] = useState<Map<string, PendingDaemonModelSwitch>>(() => new Map());
  const effectiveMainSessions = useMemo(
    () => applyPendingDaemonModelSwitches(sessions, pendingDaemonModelSwitches),
    [pendingDaemonModelSwitches, sessions],
  );
  const mergedMainSessions = useMemo(
    () => mergeSharedServerSessions({
      serverId: selectedServerId,
      isOwnedServer: Boolean(selectedServerId && (ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId))),
      activeTarget: selectedShareTarget,
      activeCoverageRole: selectedShareCoverageRole,
      sharedEntries,
      activeEntryRevoked: activeSharedEntryConfirmedRevoked,
      excludedEntryIds: deniedSharedEntryIds,
      revokedSessionNames: revokedSharedTargetsForServer.revokedSessionNames,
      liveSessions: effectiveMainSessions,
      cachedSessions: selectedServerId ? visitedSharedSessionsByServerRef.current.get(selectedServerId) : undefined,
    }),
    [activeSharedEntryConfirmedRevoked, deniedSharedEntryIds, effectiveMainSessions, revokedSharedTargetsForServer, selectedServerId, selectedShareCoverageRole, selectedShareTarget, sharedEntries],
  );
  const mergedMainSessionsRef = useRef(mergedMainSessions);
  mergedMainSessionsRef.current = mergedMainSessions;
  const navigableMainSessions = useMemo(
    () => mergedMainSessions.filter(isNavigableMainSession),
    [mergedMainSessions],
  );
  const managedSharedStateByTarget = useMemo(() => indexManagedSharedStates(managedShares), [managedShares]);
  const selectedServerSharedOutState = useMemo(() => {
    if (!selectedServerId) return null;
    return managedSharedStateByTarget.get(`server:${selectedServerId}`) ?? null;
  }, [managedSharedStateByTarget, selectedServerId]);
  const managedSharedServerStateById = useMemo(() => {
    const states = new Map<string, SharedStateSummary>();
    if (selectedServerId && selectedServerSharedOutState) states.set(selectedServerId, selectedServerSharedOutState);
    return states;
  }, [selectedServerId, selectedServerSharedOutState]);
  const managedSharedSessionStateByName = useMemo(() => {
    const states = new Map<string, SharedStateSummary>();
    if (!selectedServerId) return states;
    for (const session of navigableMainSessions) {
      const directState = managedSharedStateByTarget.get(`main:${selectedServerId}:${session.name}`);
      const state = directState ?? selectedServerSharedOutState ?? session.sharedState;
      if (state) {
        states.set(session.name, {
          ...state,
          activeDispatchId: sharedActiveDispatchIds.get(session.name) ?? null,
        });
      }
    }
    return states;
  }, [managedSharedStateByTarget, navigableMainSessions, selectedServerId, selectedServerSharedOutState, sharedActiveDispatchIds]);
  const visibleMainSessions = useMemo(
    () => navigableMainSessions.map((session) => {
      const sharedState = managedSharedSessionStateByName.get(session.name) ?? session.sharedState;
      return sharedState === session.sharedState ? session : { ...session, sharedState };
    }),
    [managedSharedSessionStateByName, navigableMainSessions],
  );
  const [sessionsLoaded, setSessionsLoadedRaw] = useState(false);
  const sessionsLoadedRef = useRef(false);
  const authoritativeSubSessionsServerIdRef = useRef<string | null>(null);
  const [authoritativeMainCatalog, setAuthoritativeMainCatalogRaw] = useState<AuthoritativeMainCatalogState | null>(null);
  const authoritativeMainCatalogRef = useRef<AuthoritativeMainCatalogState | null>(null);
  const setAuthoritativeMainCatalog = useCallback((
    next:
      | AuthoritativeMainCatalogState
      | null
      | ((prev: AuthoritativeMainCatalogState | null) => AuthoritativeMainCatalogState | null),
  ) => {
    const resolved = typeof next === 'function' ? next(authoritativeMainCatalogRef.current) : next;
    authoritativeMainCatalogRef.current = resolved;
    setAuthoritativeMainCatalogRaw(resolved);
  }, []);
  const setSessionsLoaded = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    if (typeof next === 'function') {
      setSessionsLoadedRaw((prev) => {
        const resolved = next(prev);
        sessionsLoadedRef.current = resolved;
        return resolved;
      });
      return;
    }
    sessionsLoadedRef.current = next;
    setSessionsLoadedRaw(next);
  }, []);
  const [pinnedTabsArr, setPinnedTabsArr] = useSyncedPreference<string[]>(
    'tab_pinned',
    readLegacyPinnedSessionTabs(),
    0,
  );
  const pinnedTabs = useMemo(() => new Set(pinnedTabsArr), [pinnedTabsArr]);
  const [tabOrder, setTabOrder, tabOrderHydrated] = useSyncedPreference<string[]>(
    'tab_order',
    readLegacyTabOrder(),
    0,
  );
  const tabOrderRef = useRef(tabOrder);
  tabOrderRef.current = tabOrder;
  const pinnedTabsRef = useRef(pinnedTabs);
  pinnedTabsRef.current = pinnedTabs;
  const initialActiveSessionFallbackRef = useRef<{ serverId: string; sessionName: string } | null>(null);
  const [activeSession, setActiveSessionState] = useState<string | null>(() => {
    initialActiveSessionFallbackRef.current = null;
    if (initialHashStateRef.current.sessionName) return initialHashStateRef.current.sessionName;
    const initialServerId = initialHashStateRef.current.serverId;
    if (!initialServerId || initialHashStateRef.current.sharedEntryId || initialSharedTabRestoreRef.current) {
      return null;
    }
    const navigableCached = sessions.filter(isNavigableMainSession);
    if (navigableCached.length === 0) return null;
    const remembered = readServerSession(initialServerId);
    const tabPreference = { tabOrder, pinnedTabs };
    const resolved = resolveServerSessionSnapshot(
      initialServerId,
      remembered,
      navigableCached.map((s) => ({ serverId: initialServerId, sessionName: s.name })),
      remembered,
      tabPreference,
    ) ?? pickPreferredMainSession(navigableCached, tabOrder, pinnedTabs)!.name;
    if (!remembered || !navigableCached.some((s) => s.name === remembered)) {
      initialActiveSessionFallbackRef.current = { serverId: initialServerId, sessionName: resolved };
    }
    return resolved;
  });

  // Sync URL hash with current server + session so each tab has its own URL.
  // Never overwrite the browser hash with the outgoing selection while an
  // async owned/external server switch is in flight (or a stale delayed effect
  // flush could clobber the pending route and cancel the in-flight switch).
  useEffect(() => {
    if (externalRouteInFlightKeyRef.current !== null || ownedSwitchInFlightRef.current !== null) {
      return;
    }
    writeSafeHashState(selectedServerId, activeSession, selectedSharedEntryId);
  }, [activeSession, selectedServerId, selectedSharedEntryId, writeSafeHashState]);

  const [showNewSession, setShowNewSession] = useState(false);
  const [renameRequest, setRenameRequest] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [daemonOnline, setDaemonOnline] = useState(false);
  // Set when the daemon announces it just spawned its upgrade script
  // (DAEMON_MSG.UPGRADING), so the version badge shows "upgrading…" through the
  // restart/disconnect instead of a bare offline flash. Cleared on the next
  // reconnect/online, or by a safety timeout if the upgrade never lands.
  const [daemonUpgrading, setDaemonUpgrading] = useState<DaemonUpgradingState>(null);
  const daemonUpgradingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionListRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Debounce the "Daemon Offline" badge. The server broadcasts
  // DAEMON_MSG.DISCONNECTED the instant the daemon WS closes, then waits
  // RECONNECT_GRACE_MS before actually declaring the daemon offline (inflight
  // commands are replayed silently if the daemon returns in time). Without
  // this matching delay on the client, a 200 ms pod restart or network blip
  // flashes "Daemon Offline" even though the daemon is back before the grace
  // window expires and the user's turn never fails.
  const daemonOfflineGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [idleAlerts, setIdleAlerts] = useState<Set<string>>(new Set());
  const idleAlertTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const clearIdleAlertTimer = useCallback((sessionName: string) => {
    const timer = idleAlertTimersRef.current.get(sessionName);
    if (timer !== undefined) {
      clearTimeout(timer);
      idleAlertTimersRef.current.delete(sessionName);
    }
  }, []);
  const clearAllIdleAlertTimers = useCallback(() => {
    for (const timer of idleAlertTimersRef.current.values()) clearTimeout(timer);
    idleAlertTimersRef.current.clear();
  }, []);
  const dismissIdleAlerts = useCallback((names: readonly (string | null | undefined)[]) => {
    const targets: string[] = [];
    for (const raw of names) {
      if (!raw) continue;
      clearIdleAlertTimer(raw);
      targets.push(raw);
    }
    if (targets.length === 0) return;
    setIdleAlerts((prev) => {
      let changed = false;
      let next: Set<string> | null = null;
      for (const name of targets) {
        if (prev.has(name)) {
          if (!next) next = new Set(prev);
          if (next.delete(name)) changed = true;
        }
      }
      return changed && next ? next : prev;
    });
  }, [clearIdleAlertTimer]);
  const triggerIdleAlert = useCallback((sessionName: string) => {
    clearIdleAlertTimer(sessionName);
    setIdleAlerts((prev) => (prev.has(sessionName) ? prev : new Set([...prev, sessionName])));
    // An already-active session only pulses for the active alert duration
    // (~3s) and must never keep a persistent alert that replays `.tab.alert`
    // later when the user switches to another tab.
    if (sessionName === activeSessionRef.current) {
      const timer = setTimeout(() => {
        idleAlertTimersRef.current.delete(sessionName);
        setIdleAlerts((prev) => {
          if (!prev.has(sessionName)) return prev;
          const next = new Set(prev);
          next.delete(sessionName);
          return next;
        });
      }, 3100);
      idleAlertTimersRef.current.set(sessionName, timer);
    }
  }, [clearIdleAlertTimer]);
  useEffect(() => () => clearAllIdleAlertTimers(), [clearAllIdleAlertTimers]);
  const [idleFlashTokens, setIdleFlashTokens] = useState<Map<string, number>>(() => new Map());
  const lastUpgradeBlockedToastRef = useRef<DaemonUpgradeBlockedToastState | null>(null);
  const loadedWebBuildId = useMemo(() => getLoadedWebBuildId(), []);
  const [appUpdateNotice, setAppUpdateNotice] = useState<AppUpdateNotice | null>(null);
  const appUpdateRequiredRef = useRef(false);
  const nonOtaRequiredRef = useRef(false);
  const appBuildCheckRef = useRef<{ inFlight: Promise<boolean> | null }>({ inFlight: null });
  const pcWebBundleStatusRef = useRef<PcAppWebBundleStatus | null>(null);
  const markAppUpdateRequired = useCallback((
    detail: AppUpdateRequiredDetail,
    options?: { promoteExistingOnly?: boolean },
  ) => {
    setAppUpdateNotice((prev) => {
      const next = applyAppUpdateRequiredNotice(prev, detail, loadedWebBuildId, options);
      nonOtaRequiredRef.current = Boolean(next.nonOtaRequired);
      appUpdateRequiredRef.current = next.required;
      return next;
    });
  }, [loadedWebBuildId]);
  const markNativeOtaReady = useCallback((detail: OtaUpdateReadyDetail | null) => {
    setAppUpdateNotice((prev) => {
      const next = applyNativeOtaReadyNotice(prev, detail, loadedWebBuildId);
      nonOtaRequiredRef.current = Boolean(next?.nonOtaRequired);
      appUpdateRequiredRef.current = Boolean(next?.required);
      return next;
    });
  }, [loadedWebBuildId]);
  const checkForAppUpdate = useCallback(async (options?: { blocking?: boolean; featureLabel?: string }) => {
    // On native Capacitor shells, never show premature non-blocking "Refresh" prompts from
    // /api/app-build before the OTA bundle finishes downloading in update-manager.ts.
    if (isNative() && !options?.blocking) return false;
    const state = appBuildCheckRef.current;
    // Coalesce concurrent checks. Probe recovery never calls this path; only a
    // real socket reconnect or an explicit version-sensitive action may check.
    if (state.inFlight) return state.inFlight;
    const request = (async () => {
      if (!options?.blocking) {
        const pcWebBundle = getPcAppBridge()?.webBundle;
        if (pcWebBundle) {
          const resolution = await resolvePcAppWebBundleUpdateCheck(pcWebBundle, pcWebBundleStatusRef.current);
          if (resolution.status) pcWebBundleStatusRef.current = resolution.status;
          if (resolution.kind === 'ready' && resolution.status) {
            markAppUpdateRequired({
              reason: 'build_mismatch',
              currentBuildId: resolution.status.buildTime ?? (
                resolution.status.version !== null ? String(resolution.status.version) : undefined
              ),
              loadedBuildId: loadedWebBuildId,
              blocking: false,
            });
            return true;
          }
          if (resolution.kind === 'pending') {
            return false;
          }
        }
      }
      const current = await fetchCurrentAppBuildInfo();
      if (!current || !isAppBuildMismatch(loadedWebBuildId, current.buildId)) return false;
      markAppUpdateRequired({
        reason: 'build_mismatch',
        currentBuildId: current.buildId,
        loadedBuildId: loadedWebBuildId,
        blocking: options?.blocking,
        featureLabel: options?.featureLabel,
      });
      return true;
    })();
    state.inFlight = request;
    try {
      return await request;
    } finally {
      if (appBuildCheckRef.current.inFlight === request) appBuildCheckRef.current.inFlight = null;
    }
  }, [loadedWebBuildId, markAppUpdateRequired]);
  const showAppUpdateBlocker = useCallback((featureLabel?: string, reason: AppUpdateReason = 'version_sensitive_feature') => {
    markAppUpdateRequired({
      reason,
      loadedBuildId: loadedWebBuildId,
      blocking: true,
      featureLabel,
    }, { promoteExistingOnly: !nonOtaRequiredRef.current });
  }, [loadedWebBuildId, markAppUpdateRequired]);
  const runVersionSensitiveAction = useCallback((featureLabel: string, action: () => void) => {
    if (appUpdateRequiredRef.current) {
      showAppUpdateBlocker(featureLabel);
      return;
    }
    void checkForAppUpdate({ blocking: true, featureLabel }).then((blocked) => {
      if (!blocked) action();
    });
  }, [checkForAppUpdate, showAppUpdateBlocker]);
  const reloadForAppUpdate = useCallback(async () => {
    syncTaskModeOpenPersistence(showTaskMode);
    try {
      sessionStorage.setItem(RELOAD_INTENT_STORAGE_KEY, JSON.stringify({
        serverId: selectedServerId,
        session: activeSession,
        featureLabel: appUpdateNotice?.featureLabel,
        showTaskMode,
        at: Date.now(),
      }));
    } catch { /* ignore */ }
    if (isNative() && appUpdateNotice?.otaReady) {
      try {
        const { applyPendingOtaUpdate } = await import('./update-manager.js');
        if (await applyPendingOtaUpdate()) {
          setAppUpdateNotice(null);
          return;
        }
      } catch { /* fall through to window reload */ }
    }
    const pcWebBundle = getPcAppBridge()?.webBundle;
    if (pcWebBundle?.applyAndReload) {
      const bypassActiveIfNoPending = appUpdateNotice?.reason === 'chunk_load_failed'
        || pcWebBundleStatusRef.current?.state !== 'downloaded';
      void pcWebBundle.applyAndReload({ bypassActiveIfNoPending }).then((res) => {
        if (!res?.ok) window.location.reload();
      }).catch(() => {
        window.location.reload();
      });
      return;
    }
    window.location.reload();
  }, [activeSession, appUpdateNotice?.featureLabel, appUpdateNotice?.otaReady, appUpdateNotice?.reason, selectedServerId, showTaskMode]);
  useEffect(() => {
    const pcWebBundle = getPcAppBridge()?.webBundle;
    if (!pcWebBundle) return;
    let cancelled = false;
    const handleStatus = (status: PcAppWebBundleStatus | null | undefined) => {
      if (cancelled || !status) return;
      pcWebBundleStatusRef.current = status;
      if (status.state === 'downloaded') {
        markAppUpdateRequired({
          reason: 'build_mismatch',
          currentBuildId: status.buildTime ?? (status.version !== null ? String(status.version) : undefined),
          loadedBuildId: loadedWebBuildId,
          blocking: false,
        });
      }
    };
    void pcWebBundle.getStatus?.().then(handleStatus).catch(() => {});
    const unsubscribe = pcWebBundle.subscribe?.(handleStatus);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [loadedWebBuildId, markAppUpdateRequired]);
  useEffect(() => {
    void checkForAppUpdate();
    let cancelDeferred = () => {};
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        cancelDeferred();
        cancelDeferred = scheduleDeferredResumeTask(() => { void checkForAppUpdate(); }, 850);
      } else {
        cancelDeferred();
        cancelDeferred = () => {};
      }
    };
    const handleFocus = () => { void checkForAppUpdate(); };
    const handleUpdateRequired = (event: Event) => {
      markAppUpdateRequired((event as CustomEvent<AppUpdateRequiredDetail>).detail ?? {
        reason: 'chunk_load_failed',
        loadedBuildId: loadedWebBuildId,
        blocking: true,
      });
    };
    const handleError = (event: ErrorEvent) => {
      if (isChunkLoadFailure(event.error ?? event.message)) {
        markAppUpdateRequired({
          reason: 'chunk_load_failed',
          loadedBuildId: loadedWebBuildId,
          blocking: true,
        });
      }
    };
    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (isChunkLoadFailure(event.reason)) {
        markAppUpdateRequired({
          reason: 'chunk_load_failed',
          loadedBuildId: loadedWebBuildId,
          blocking: true,
        });
      }
    };
    let disposed = false;
    const handleOtaReady = (event: Event) => {
      const detail = (event as CustomEvent<OtaUpdateReadyDetail | null>).detail ?? null;
      if (detail && typeof detail.version === 'number') {
        markNativeOtaReady(detail);
      } else {
        markNativeOtaReady(null);
      }
    };
    if (isNative()) {
      import('./update-manager.js').then(({ getPendingOtaUpdateReady }) => {
        if (disposed) return;
        markNativeOtaReady(getPendingOtaUpdateReady());
      }).catch(() => {});
    }
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    window.addEventListener(APP_UPDATE_REQUIRED_EVENT, handleUpdateRequired);
    window.addEventListener(OTA_UPDATE_READY_EVENT, handleOtaReady);
    window.addEventListener('error', handleError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);
    return () => {
      disposed = true;
      cancelDeferred();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener(APP_UPDATE_REQUIRED_EVENT, handleUpdateRequired);
      window.removeEventListener(OTA_UPDATE_READY_EVENT, handleOtaReady);
      window.removeEventListener('error', handleError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, [checkForAppUpdate, loadedWebBuildId, markAppUpdateRequired, markNativeOtaReady]);
  const [detectedModels, setDetectedModels] = useState<Map<string, string>>(new Map());
  const detectedModelsRef = useRef<Map<string, string>>(new Map());
  const [subUsages, setSubUsages] = useState<Map<string, { inputTokens: number; cacheTokens: number; contextWindow: number; contextWindowSource?: UsageContextWindowSource; model?: string }>>(new Map());
  type SubUsageValue = { inputTokens: number; cacheTokens: number; contextWindow: number; contextWindowSource?: UsageContextWindowSource; model?: string };
  const subUsagesRef = useRef(subUsages);
  subUsagesRef.current = subUsages;
  const subUsageBatcherRef = useRef<MapUpdateBatcher<string, SubUsageValue> | null>(null);
  if (subUsageBatcherRef.current === null) {
    subUsageBatcherRef.current = createMapUpdateBatcher<string, SubUsageValue>({
      intervalMs: SUB_USAGE_COMMIT_INTERVAL_MS,
      read: (key) => subUsagesRef.current.get(key),
      commit: (updates) => setSubUsages((prev) => {
        let next: Map<string, SubUsageValue> | null = null;
        for (const [key, value] of updates) {
          if (looselyEqual(prev.get(key), value)) continue;
          next ??= new Map(prev);
          next.set(key, value);
        }
        return next ?? prev;
      }),
    });
  }
  useEffect(() => () => subUsageBatcherRef.current?.cancel(), []);
  const quickData = useQuickData();
  const lastImcodesActivityRef = useRef(Date.now());
  const resubscribeTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  // Rename = update main-session label in D1 + local sessions state
  const handleRenameSession = useCallback(async (sessionName: string, nextLabel: string | null) => {
    if (!selectedServerId) return;
    const previousLabel = sessions.find((s) => s.name === sessionName)?.label ?? null;
    setSessions((prev) => prev.map((s) => (
      s.name === sessionName ? { ...s, label: nextLabel } : s
    )));
    try {
      await updateMainSessionLabel(selectedServerId, sessionName, nextLabel);
    } catch {
      setSessions((prev) => prev.map((s) => (
        s.name === sessionName ? { ...s, label: previousLabel } : s
      )));
    }
  }, [selectedServerId, sessions]);

  // IDs of currently-open (non-minimized) sub-session windows.
  // Persisted per main session in localStorage so open state survives
  // session switches and page reloads.
  // The URL hash is tab-local and therefore authoritative over the shared
  // localStorage fallback. Keep the persistence scope in a ref so session
  // switches can update it synchronously before replacing the open-window set.
  // Reading `localStorage.rcc_session` here made a reload in tab B restore tab
  // A's window state (or no windows at all).
  const openSubPersistenceSessionRef = useRef(initialHashStateRef.current.sessionName);
  const openSubPersistenceServerRef = useRef(selectedServerId);
  const [openSubIds, setOpenSubIdsRaw] = useState<Set<string>>(() => {
    try {
      const initial = openSubPersistenceSessionRef.current;
      if (initial) {
        const raw = localStorage.getItem(`rcc_open_subs_${initial}`);
        if (raw) return new Set(JSON.parse(raw) as string[]);
      }
    } catch { /* ignore */ }
    return new Set();
  });
  // Keep windows that were open in a previously visited main-session tab
  // mounted (but hidden) while the user looks at another tab. Main
  // SessionPane instances already follow this lifecycle; floating sub-session
  // windows used to be the exception: switching tabs unmounted every ChatView
  // and switching back mounted all of them again. Two heavy timelines could
  // then race their cache/IDB bootstrap and one pane intermittently stayed
  // blank until the user forced a refresh. Retaining the component instances
  // preserves their timeline/scroll/composer state and makes the return trip a
  // visibility flip rather than a destructive rebuild.
  const [retainedOpenSubIds, setRetainedOpenSubIds] = useState<Set<string>>(
    () => new Set(openSubIds),
  );
  const openSubIdsRef = useRef(openSubIds);
  openSubIdsRef.current = openSubIds;
  const activeSplitPairRef = useRef<{ taskId: string; title: string; executorSubId: string; auditorSubId: string } | null>(null);
  const [activeSplitPairTaskId, setActiveSplitPairTaskId] = useState<string | null>(null);
  const persistOpenSubIds = useCallback((next: Set<string>) => {
    const mainSession = openSubPersistenceSessionRef.current;
    const srvId = openSubPersistenceServerRef.current;
    if (!mainSession) return;
    const isIncogSub = (id: string) => (
      rawSubSessionsRef.current.some((s) => s.id === id && s.incognito === true)
      || isIncognitoTimelineSession(srvId, `deck_sub_${id}`)
    );
    const normalIds: string[] = [];
    const incogIds = new Set<string>();
    for (const id of next) {
      if (isIncogSub(id)) incogIds.add(id);
      else normalIds.push(id);
    }
    if (srvId) {
      const memKey = `${srvId}:${mainSession}`;
      if (incogIds.size > 0) incognitoOpenSubWindowsRef.current.set(memKey, incogIds);
      else incognitoOpenSubWindowsRef.current.delete(memKey);
    }
    const storageKey = `rcc_open_subs_${mainSession}`;
    if (normalIds.length > 0) safeLocalStorageSetItem(storageKey, JSON.stringify(normalIds));
    else safeLocalStorageRemoveItem(storageKey);
  }, []);
  const persistMaximizedSubIds = useCallback((next: Set<string>) => {
    const mainSession = openSubPersistenceSessionRef.current;
    const srvId = openSubPersistenceServerRef.current;
    if (!mainSession) return;
    const isIncogSub = (id: string) => (
      rawSubSessionsRef.current.some((s) => s.id === id && s.incognito === true)
      || isIncognitoTimelineSession(srvId, `deck_sub_${id}`)
    );
    const normalIds: string[] = [];
    const incogIds = new Set<string>();
    for (const id of next) {
      if (isIncogSub(id)) incogIds.add(id);
      else normalIds.push(id);
    }
    if (srvId) {
      const memKey = `${srvId}:${mainSession}`;
      if (incogIds.size > 0) incognitoMaximizedSubWindowsRef.current.set(memKey, incogIds);
      else incognitoMaximizedSubWindowsRef.current.delete(memKey);
    }
    const ids = normalIds.slice(0, MAX_PERSISTED_MAXIMIZED_SUBSESSION_IDS);
    const storageKey = maximizedSubSessionStorageKey(srvId, mainSession);
    if (ids.length > 0) safeLocalStorageSetItem(storageKey, JSON.stringify(ids));
    else safeLocalStorageRemoveItem(storageKey);
  }, []);
  useEffect(() => {
    // State changes from maximize/restore and session switches share one
    // bounded, session-scoped persistence path.  Reading the refs avoids a
    // transient render writing the previous tab's state under the new key.
    persistMaximizedSubIds(maximizedSubIds);
  }, [maximizedSubIds, persistMaximizedSubIds]);
  const setOpenSubIds = useCallback((
    updater: Set<string> | ((prev: Set<string>) => Set<string>),
    options?: { retainPrevious?: boolean },
  ) => {
    // Resolve functional updates against the synchronous ref. Several window
    // actions can run in one browser turn; waiting for Preact's state updater
    // would make the retained-set reconciliation observe an older open set.
    const previous = openSubIdsRef.current;
    const next = typeof updater === 'function' ? updater(previous) : updater;
    openSubIdsRef.current = next;
    persistOpenSubIds(next);
    setRetainedOpenSubIds((retained) => {
      const updated = new Set(retained);
      // Ordinary window actions replace the active tab's retained membership
      // (so minimize/close really unmounts it). A main-tab switch instead keeps
      // the previous tab mounted and only adds the target tab's restored set.
      if (!options?.retainPrevious) {
        for (const id of previous) updated.delete(id);
      }
      for (const id of next) {
        updated.delete(id);
        updated.add(id);
      }
      const prevOrder = [...retained];
      const nextOrder = [...updated];
      if (nextOrder.length === prevOrder.length && nextOrder.every((id, index) => id === prevOrder[index])) {
        return retained;
      }
      return updated;
    });
    setOpenSubIdsRaw(next);
  }, [persistOpenSubIds]);

  useEffect(() => {
    const pruneHiddenRetained = (maxHiddenToKeep = 0) => {
      setRetainedOpenSubIds((retained) => {
        const currentOpen = openSubIdsRef.current;
        const hiddenIds: string[] = [];
        for (const id of retained) {
          if (!currentOpen.has(id)) hiddenIds.push(id);
        }
        if (hiddenIds.length <= maxHiddenToKeep) return retained;
        const keptHidden = new Set(maxHiddenToKeep > 0 ? hiddenIds.slice(-maxHiddenToKeep) : []);
        const next = new Set<string>();
        for (const id of retained) {
          if (currentOpen.has(id) || keptHidden.has(id)) next.add(id);
        }
        return next;
      });
    };
    const onMemoryWarning = () => {
      pruneHiddenRetained(0);
    };
    const onRoutineHide = () => {
      if (!isConstrainedMobileRuntime() && !(isNative() && !isNativeMacDesktop()) && !isMobileDevice()) return;
      pruneHiddenRetained(1);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') return;
      onRoutineHide();
    };
    window.addEventListener('imcodes:memory-warning', onMemoryWarning);
    window.addEventListener('imcodes:background-trim', onRoutineHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('imcodes:memory-warning', onMemoryWarning);
      window.removeEventListener('imcodes:background-trim', onRoutineHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Panels pinned to the sidebar — synced to server, write-through cache
  const [pinnedPanels, setPinnedPanels] = useSyncedPreference<PinnedPanel[]>('sidebar_pinned_panels', [], 0);
  const orderedVisibleMainSessions = useMemo(
    () => sortSessionsByTabOrder(visibleMainSessions, tabOrder, pinnedTabs),
    [visibleMainSessions, tabOrder, pinnedTabs],
  );
  const unifiedServersNavRef = useRef<UnifiedServerItem[]>([]);
  const unfoldedServersNavRef = useRef<UnifiedServerItem[]>([]);
  const orderedTabsNavRef = useRef(orderedVisibleMainSessions);
  orderedTabsNavRef.current = orderedVisibleMainSessions;
  const resolvedSelectedServerNameNavRef = useRef<string | null>(null);
  const selectedShareTargetNavRef = useRef<typeof selectedShareTarget>(null);
  const dashboardReturnWorkspaceRef = useRef<{
    serverId: string;
    serverName: string | null;
    orderedTabs: Array<{ name: string; label: string; incognito: boolean }>;
  } | null>(null);
  const pendingDashboardTabCandidateRef = useRef<{
    serverId: string;
    sessionName: string;
    incognito: boolean;
  } | null>(null);
  const [shortcutOverrides, setShortcutOverrides] = useSyncedPreference<KeyboardShortcutOverrides>(
    KEYBOARD_SHORTCUTS_PREF_KEY,
    {},
    0,
  );
  const resolvedShortcutSlots = useMemo(
    () => resolveKeyboardShortcutSlots(shortcutOverrides, isMacPlatform()),
    [shortcutOverrides],
  );
  const resolvedSubSessionQuickModifiers = useMemo(
    () => resolveSubSessionQuickModifiers(shortcutOverrides),
    [shortcutOverrides],
  );
  const resolvedTaskPairSplitModifiers = useMemo(
    () => resolveTaskPairSplitModifiers(shortcutOverrides),
    [shortcutOverrides],
  );
  const resolvedMainTabQuickModifiers = useMemo(
    () => resolveMainTabQuickModifiers(shortcutOverrides),
    [shortcutOverrides],
  );
  const resolvedServerQuickModifiers = useMemo(
    () => resolveServerQuickModifiers(shortcutOverrides),
    [shortcutOverrides],
  );
  const resolvedMacVoiceModifier = useMemo(
    () => resolveMacVoiceInlineModifier(shortcutOverrides),
    [shortcutOverrides],
  );
  const [pinnedSubSessionArr, setPinnedSubSessionArr] = useSyncedPreference<string[]>('subsession_pinned', [], 0);
  const pinnedSubSessionIds = useMemo(() => new Set(pinnedSubSessionArr), [pinnedSubSessionArr]);
  const togglePinnedSubSession = useCallback((id: string) => {
    setPinnedSubSessionArr((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return [...next];
    });
  }, [setPinnedSubSessionArr]);
  const togglePinnedTab = useCallback((name: string) => {
    setPinnedTabsArr((prev) => {
      const set = new Set(prev);
      if (set.has(name)) set.delete(name);
      else set.add(name);
      return [...set];
    });
  }, [setPinnedTabsArr]);
  // Server navigation order and pin priority are user preferences, so they
  // follow the same cross-device sync path as session tabs. Scope the browser
  // cache by user to avoid briefly showing another account's arrangement.
  const serverPreferenceScope = auth?.userId ?? 'anonymous';
  const [serverOrder, setServerOrder, serverOrderHydrated] = useSyncedPreference<string[]>(
    'server_order',
    [],
    0,
    serverPreferenceScope,
  );
  const [serverPinned, setServerPinned, serverPinnedHydrated] = useSyncedPreference<string[]>(
    'server_pinned',
    [],
    0,
    serverPreferenceScope,
  );
  const [serverFolded, setServerFolded] = useSyncedPreference<string[]>(
    'server_folded',
    [],
    0,
    serverPreferenceScope,
  );
  const [foldedOpenPreference, setFoldedOpen] = useSyncedPreference<boolean>(
    'server_folded_open',
    false,
    0,
    serverPreferenceScope,
  );
  const foldedOpen = foldedOpenPreference === true;
  const foldedServerIds = useMemo(
    () => new Set(Array.isArray(serverFolded) ? serverFolded : []),
    [serverFolded],
  );
  // Fold takes precedence if preferences from different devices briefly disagree.
  const effectivePinned = useMemo(
    () => (Array.isArray(serverPinned) ? serverPinned : []).filter((id) => !foldedServerIds.has(id)),
    [serverPinned, foldedServerIds],
  );
  const orderedServers = useMemo(
    () => sortServersByPreference(servers, serverOrder, effectivePinned),
    [servers, serverOrder, effectivePinned],
  );
  const { unfolded: unfoldedSidebarServers, folded: foldedSidebarServers } = useMemo(
    () => partitionServersByFold(orderedServers, foldedServerIds),
    [orderedServers, foldedServerIds],
  );
  const unifiedServers = useMemo(
    () => projectUnifiedServerList(servers, sharedEntries, ownedServerIdsRef.current, serverOrder, effectivePinned),
    [servers, sharedEntries, serverOrder, effectivePinned, presenceTick],
  );
  const { unfolded: unfoldedServers, folded: foldedServers } = useMemo(
    () => partitionServersByFold(unifiedServers, foldedServerIds),
    [unifiedServers, foldedServerIds],
  );
  const pinnedServerIds = useMemo(
    () => new Set(normalizePinnedServers(unifiedServers, effectivePinned)),
    [unifiedServers, effectivePinned],
  );
  useEffect(() => {
    if (!auth) return;
    watchProjectionStore.setServers(orderedServers.map((server) => ({
      id: server.id,
      name: server.name,
      baseUrl: auth.baseUrl,
      isPinned: pinnedServerIds.has(server.id),
    })));
  }, [auth, orderedServers, pinnedServerIds]);

  const prewarmServerTimeline = useCallback((
    serverId: string | null | undefined,
    preferredSessionName?: string | null,
  ) => {
    if (!serverId) return;
    const targets: { serverId: string; sessionId: string }[] = [];
    const seen = new Set<string>();
    const addTarget = (sessionName: string | null | undefined) => {
      if (!sessionName || seen.has(sessionName)) return;
      seen.add(sessionName);
      targets.push({ serverId, sessionId: sessionName });
    };
    addTarget(preferredSessionName);
    addTarget(readServerSession(serverId));
    for (const cached of readCachedServerSessions(serverId)) {
      if (isNavigableMainSession(cached)) addTarget(cached.name);
    }
    if (targets.length > 0) {
      const mobileBounded = isConstrainedMobileRuntime() || isMobileDevice() || (isNative() && !isNativeMacDesktop());
      void prewarmTimelineCacheFromDb(targets, mobileBounded ? { limit: 2 } : undefined);
    }
  }, []);

  useEffect(() => {
    if (!auth || orderedServers.length === 0) return;
    if (isConstrainedMobileRuntime() || isMobileDevice() || (isNative() && !isNativeMacDesktop())) return;
    // Prioritize every server's remembered active session first so bounded
    // background prewarming never starves later servers behind multi-tab lists.
    const rememberedTargets: { serverId: string; sessionId: string }[] = [];
    const secondaryTargets: { serverId: string; sessionId: string }[] = [];
    for (const server of orderedServers) {
      if (server.id === selectedServerId) continue;
      if (!ownedServerIdsRef.current.has(server.id) && !companionServerIdsRef.current.has(server.id)) continue;
      const remembered = readServerSession(server.id);
      if (remembered) rememberedTargets.push({ serverId: server.id, sessionId: remembered });
      for (const cached of readCachedServerSessions(server.id)) {
        if (isNavigableMainSession(cached) && cached.name !== remembered) {
          secondaryTargets.push({ serverId: server.id, sessionId: cached.name });
        }
      }
    }
    const targets = [...rememberedTargets, ...secondaryTargets];
    if (targets.length === 0) return;
    let cancelled = false;
    const run = () => {
      if (!cancelled) void prewarmTimelineCacheFromDb(targets);
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(run, { timeout: 1_500 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(idleId);
      };
    }
    const timer = setTimeout(run, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [auth, orderedServers, selectedServerId]);
  const restrictedSharedEntries = useMemo(
    () => filterRestrictedSharedEntries(sharedEntries),
    [sharedEntries],
  );
  const groupParticipantServers = useMemo<GroupParticipantServerSummary[]>(() => {
    const byServer = new Map<string, GroupParticipantServerSummary>();

    // 1. Group machines: from authoritative /api/server inventory where isOwner === false
    for (const srv of servers) {
      if (ownedServerIdsRef.current.has(srv.id) && srv.isOwner === false) {
        byServer.set(srv.id, {
          id: srv.id,
          name: srv.name || srv.id,
          isOwner: false,
          blockMyPrivateDevices: srv.blockMyPrivateDevices === true,
        });
      }
    }

    // 2. Direct participant shares: from active participant sharedEntries
    for (const entry of sharedEntries) {
      if (entry.status !== 'active') continue;
      if (entry.role !== 'participant') continue;
      const serverInfo = servers.find((s) => s.id === entry.serverId);
      const isTrulyOwned = ownedServerIdsRef.current.has(entry.serverId) &&
        serverInfo?.isOwner !== false;
      if (isTrulyOwned) {
        continue;
      }
      if (!byServer.has(entry.serverId)) {
        byServer.set(entry.serverId, {
          id: entry.serverId,
          name: entry.serverName || entry.serverId,
          isOwner: false,
          blockMyPrivateDevices: entry.blockMyPrivateDevices === true,
        });
      }
    }

    return [...byServer.values()];
  }, [servers, sharedEntries]);
  const hasActiveServerPrivatePolicy = useMemo(() => {
    if (!selectedServerId) {
      return false;
    }
    return groupParticipantServers.some((srv) => srv.id === selectedServerId);
  }, [selectedServerId, groupParticipantServers]);
  useEffect(() => {
    if (!serversSynced || !serversLoaded || !serverOrderHydrated || !serverPinnedHydrated || servers.length === 0) return;
    const nextOrder = appendMissingServerOrder(servers, serverOrder);
    if (sameOrderIds(nextOrder, serverOrder)) return;
    setServerOrder((previous) => {
      const merged = appendMissingServerOrder(servers, previous);
      return sameOrderIds(merged, previous) ? previous : merged;
    });
    // Inventory may be partial (owned/shared discovery or an offline refresh).
    // Filter pins only for rendering, never persist that projection as intent.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servers, serversLoaded, serversSynced, serverOrder, serverOrderHydrated, serverPinnedHydrated]);
  const toggleServerPinned = useCallback((serverId: string) => {
    if (foldedServerIds.has(serverId)) {
      setServerFolded((previous) => setServerListMembership(previous, serverId, false));
      setServerPinned((previous) => setServerListMembership(previous, serverId, true));
      return;
    }
    setServerPinned((previous) => toggleServerPin(previous, serverId));
  }, [foldedServerIds, setServerFolded, setServerPinned]);
  const toggleServerFolded = useCallback((serverId: string) => {
    const fold = !foldedServerIds.has(serverId);
    setServerFolded((previous) => setServerListMembership(previous, serverId, fold));
    if (fold) {
      setServerPinned((previous) => setServerListMembership(previous, serverId, false));
    }
  }, [foldedServerIds, setServerFolded, setServerPinned]);
  const toggleFoldedOpen = () => setFoldedOpen((previous) => previous !== true);
  const openUnifiedServerContextMenu = useCallback((item: UnifiedServerItem, x: number, y: number) => {
    const matched = item.server || servers.find((srv) => srv.id === item.id && ownedServerIdsRef.current.has(srv.id));
    if (matched) {
      setServerCtxMenu({ server: matched as ServerInfo, x, y });
      return;
    }
    if (!item.isSharedIn) return;
    setServerCtxMenu({
      server: {
        id: item.id,
        name: item.name,
        status: item.status,
        lastHeartbeatAt: item.lastHeartbeatAt ?? null,
        createdAt: item.lastHeartbeatAt ?? 0,
      },
      x,
      y,
    });
  }, [servers]);
  const accessiblePushServerIds = useMemo(
    () => sanitizePushEnabledServerIds([
      ...servers.filter((s) => ownedServerIdsRef.current.has(s.id)).map((s) => s.id),
      ...controlledMachineServerIds,
    ]),
    [servers, controlledMachineServerIds],
  );
  const effectivePushEnabledServerIdSet = useMemo(
    () => new Set(resolveEffectivePushEnabledServerIds(pushEnabledServers, accessiblePushServerIds)),
    [pushEnabledServers, accessiblePushServerIds],
  );
  const handleToggleServerPushMute = useCallback(async (serverId: string) => {
    if (!ownedServerIdsRef.current.has(serverId)) return;
    const prevRaw = pushEnabledServersRef.current;
    const currentEffective = resolveEffectivePushEnabledServerIds(prevRaw, accessiblePushServerIds);
    const next = currentEffective.includes(serverId)
      ? currentEffective.filter((id) => id !== serverId)
      : [...currentEffective, serverId];
    const ok = await commitPushEnabledServers(next, prevRaw);
    if (!ok) {
      showErrorToast(trans('server.push_preferences_save_failed'));
    }
  }, [accessiblePushServerIds, showErrorToast, trans]);
  const activeNewDevicePushPrompt = newDevicePushPrompts[0] ?? null;
  const handleRespondToNewDevicePushPrompt = useCallback(async (mode: 'enable' | 'mute' | 'dismiss') => {
    const prompt = newDevicePushPrompts[0];
    if (!prompt || newDevicePushSavingRef.current) return;
    const shouldEnable = mode === 'enable';
    const prevRaw = pushEnabledServersRef.current;
    const baseEffective = Array.isArray(prevRaw)
      ? prevRaw
      : resolveEffectivePushEnabledServerIds(null, prompt.priorAccessibleServerIds);
    const next = shouldEnable
      ? sanitizePushEnabledServerIds([...baseEffective, prompt.id])
      : sanitizePushEnabledServerIds(baseEffective.filter((id) => id !== prompt.id));
    newDevicePushSavingRef.current = true;
    setNewDevicePushSaving(true);
    try {
      const ok = await commitPushEnabledServers(next, prevRaw);
      if (ok) {
        markHandledNewDevicePushId(authRef.current, prompt.id);
        setNewDevicePushPrompts((prev) => prev.filter((item) => item.id !== prompt.id));
      } else {
        showErrorToast(trans('server.push_preferences_save_failed'));
      }
    } finally {
      newDevicePushSavingRef.current = false;
      setNewDevicePushSaving(false);
    }
  }, [newDevicePushPrompts, showErrorToast, trans]);
  const [newUserGuidePref, setNewUserGuidePref] = useSyncedPreference<NewUserGuidePref>('new_user_guide', DEFAULT_NEW_USER_GUIDE_PREF, 0);
  const [teamDiscussionGuidePref, setTeamDiscussionGuidePref] = useSyncedPreference<TeamDiscussionGuidePref>('team_discussion_guide', DEFAULT_TEAM_DISCUSSION_GUIDE_PREF, 0);
  const [featureAnnouncementsPending, setFeatureAnnouncementsPending] = useState(true);
  const [showNewUserGuidePrompt, setShowNewUserGuidePrompt] = useState(false);
  const [showNewUserGuide, setShowNewUserGuide] = useState(false);
  const [guidePromptSnoozed, setGuidePromptSnoozed] = useState(false);
  const sawLoadedEmptySessionsRef = useRef(false);

  // Per-panel heights (device-local, not synced)
  const [pinnedPanelHeights, setPinnedPanelHeights] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem('sidebar_pinned_panel_heights');
      if (raw) return JSON.parse(raw) as Record<string, number>;
    } catch { /* ignore */ }
    return {};
  });

  // Resizable session-tree popup height (device-local, not synced) — same
  // bottom drag-to-resize behavior as the pinned panels.
  const [sessionTreeHeight, setSessionTreeHeight] = useState<number>(() => {
    try {
      const raw = localStorage.getItem('session_tree_height');
      const n = raw ? parseInt(raw, 10) : NaN;
      if (Number.isFinite(n) && n >= 140) return n;
    } catch { /* ignore */ }
    return 300;
  });
  const saveSessionTreeHeight = useCallback((h: number) => {
    setSessionTreeHeight(h);
    try { localStorage.setItem('session_tree_height', String(h)); } catch { /* ignore */ }
  }, []);

  // ── Desktop floating window stack ────────────────────────────────────────────
  // Single shared ordering authority for all desktop, non-modal floating
  // workspace windows (sub-sessions, file preview, file browser, repo, cron,
  // discussions, shared-context, local web preview, delegated child windows).
  //
  // Held as a MUTABLE instance in a stable ref. React re-renders are driven by
  // the version counter — components subscribe to `stackVersion`, NEVER to the
  // stack object itself. See `web/src/window-stack.ts` and the openspec
  // change `unify-floating-window-stack` (especially the "React State
  // Integration (Normative)" section in `design.md`) for rules; the previous
  // attempt (commit 31f2a56e, reverted) cloned the stack on every mutation
  // and triggered a render/fetch storm on every pointer interaction.
  const stackRef = useRef<MutableDesktopWindowStack | null>(null);
  if (stackRef.current === null) stackRef.current = new MutableDesktopWindowStack();
  const [stackVersion, setStackVersion] = useState(0);
  const bumpStack = useCallback(() => setStackVersion((n) => n + 1), []);
  const isMobileRef = useRef(isMobileDevice());

  // Active (frontmost) sub-session. Managed EXPLICITLY rather than re-derived
  // from the mutable window stack on every render: opening/focusing a window
  // sets it directly (`activateSubId`), and it STAYS PUT while that sub remains
  // open — so background stack churn (WS-driven re-ensures, z-index bumps, the
  // stack-sync effect) can never silently reassign the active highlight to a
  // different window. It is re-derived ONLY when the active sub is gone (closed
  // or session switched), picking the next frontmost. This is what makes opening
  // an Nth window reliable: the just-opened one is the active one, full stop —
  // no count-dependent race that left it dashed/inactive and un-closable.
  const [focusedSubId, setFocusedSubIdState] = useState<string | null>(null);
  const focusedSubIdRef = useRef(focusedSubId);
  focusedSubIdRef.current = focusedSubId;
  const recomputeFocusedSubId = useCallback(() => {
    setFocusedSubIdState((prev) => {
      if (isMobileRef.current) return null;
      // Sticky: keep the current active sub while it is still open.
      if (prev && openSubIdsRef.current.has(prev)) return prev;
      return getFrontmostSubSessionId(stackRef.current!, openSubIdsRef.current);
    });
  }, []);
  const activateSubId = useCallback((id: string) => {
    setFocusedSubIdState(isMobileRef.current ? null : id);
  }, []);
  // Backstop: re-derive on any stack change (sticky — never steals focus from a
  // still-open active sub; only reassigns once it's gone). Also keeps the
  // `stackVersion` counter live so z-index consumers re-render on stack changes.
  useEffect(() => { recomputeFocusedSubId(); }, [stackVersion, recomputeFocusedSubId]);

  const canUseWindowStackForSurface = useCallback((meta: DesktopWindowMeta): boolean => {
    if (!isMobileRef.current) return true;
    // Mobile sub-sessions keep their existing single-open drawer semantics and
    // geometry, but full-screen work surfaces (remote desktop, wall, file
    // preview, discussions, etc.) still need the shared stack ordering so the
    // latest opened surface is not covered by an older fallback-z overlay.
    return meta.kind !== DESKTOP_WINDOW_KINDS.subSession
      && meta.kind !== DESKTOP_WINDOW_KINDS.subsessionFileBrowser;
  }, []);

  /** Idempotent register; raises if `bringToFront` is requested. Bumps version only on real change. */
  const ensureDesktopWindow = useCallback((id: string, meta: DesktopWindowMeta, opts?: { bringToFront?: boolean }) => {
    if (!canUseWindowStackForSurface(meta)) return;
    const stack = stackRef.current!;
    let changed = stack.ensureWindow(id, meta);
    if (opts?.bringToFront) {
      if (stack.bringToFront(id)) changed = true;
    }
    if (changed) bumpStack();
  }, [canUseWindowStackForSurface]);

  const openLocalWebPreviewFromChat = useCallback<ChatLocalWebPreviewOpenHandler>(({ port, path }) => {
    setLocalWebPreviewPort(String(port));
    setLocalWebPreviewPath(path);
    // LocalWebPreviewPanel auto-opens only once per mount. Remount it for each
    // chat-link launch so a second link immediately replaces the active relay.
    setLocalWebPreviewLaunchToken((token) => token + 1);
    setShowDesktopLocalWebPreview(true);
    if (!selectedServerId) return;
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.localWebPreview(selectedServerId), {
      kind: DESKTOP_WINDOW_KINDS.localWebPreview,
      serverId: selectedServerId,
    }, { bringToFront: true });
  }, [ensureDesktopWindow, selectedServerId]);

  /** Raise an existing window. No-op (no version bump) if it is already frontmost. */
  const bringDesktopWindowToFront = useCallback((id: string) => {
    if (stackRef.current!.bringToFront(id)) bumpStack();
  }, []);

  const openCloudDocPreview = useCallback((docId: string) => {
    const trimmed = docId.trim();
    if (!trimmed) return;
    setCloudDocsRequest({ docId: trimmed, seq: ++cloudDocsRequestSeqRef.current });
    setShowCloudDocs(true);
    bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.cloudDocs);
  }, [bringDesktopWindowToFront]);

  const focusFilePreviewWindow = useCallback(() => {
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.filePreview, {
      kind: DESKTOP_WINDOW_KINDS.filePreview,
      serverId: selectedServerId ?? undefined,
    }, { bringToFront: true });
  }, [ensureDesktopWindow, selectedServerId]);

  /** Remove a window (and its children). Bumps only if anything was actually removed. */
  const removeDesktopWindow = useCallback((id: string) => {
    if (stackRef.current!.removeWindow(id)) {
      bumpStack();
      recomputeFocusedSubId();
    }
  }, [recomputeFocusedSubId]);

  /**
   * Read effective z-index. Cheap and called during render. Consumers must
   * re-render when `stackVersion` bumps — that's how the value updates.
   */
  const getDesktopWindowZIndex = useCallback((id: string, fallback: number): number => {
    const z = stackRef.current!.getZIndex(id);
    return z ?? fallback;
  }, []);

  const [showSubDialog, setShowSubDialog] = useState(false);
  const [poolAddTarget, setPoolAddTarget] = useState<SupervisionExecutionPoolKind | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<{ sessionName: string; sessionInstanceId?: string; runtimeEpoch?: string; activeModel?: string | null; requestedModel?: string | null; modelDisplay?: string | null; providerId?: string | null; subId?: string; label: string; description: string; cwd: string; type: string; parentSession?: string | null; transportConfig?: Record<string, unknown> | null; supervisionMode?: import('@shared/supervision-config.js').SupervisionMode | null; openIntent?: SessionSettingsOpenIntent; canControlAutomaticSupervision: boolean } | null>(null);
  const [cloneSessionTarget, setCloneSessionTarget] = useState<SessionInfo | null>(null);

  // Derive focused (topmost) sub-session from the shared stack + open set.
  // Dep list intentionally lists `stackVersion` (number) and `openSubIdsKey`
  // (stable string) — never the stack object or the Set instance — so this
  // memo only invalidates on real ordering / membership changes.
  const openSubIdsKeyMemo = useMemo(() => openSubIdsKey(openSubIds), [openSubIds]);
  const maximizedSubIdsRef = useRef(maximizedSubIds);
  maximizedSubIdsRef.current = maximizedSubIds;
  const liveIdleSessionsRef = useRef<Set<string>>(new Set());
  const flashIdleSession = useCallback((sessionName: string) => {
    setIdleFlashTokens((prev) => {
      const next = new Map(prev);
      next.set(sessionName, (next.get(sessionName) ?? 0) + 1);
      return next;
    });
  }, []);

  useEffect(() => {
    if (sessionsLoaded && sessions.length === 0) {
      sawLoadedEmptySessionsRef.current = true;
    }
  }, [sessionsLoaded, sessions.length]);

  useEffect(() => {
    if (!shouldMarkNewUserGuidePending(newUserGuidePref, sessionsLoaded, sessions.length, sawLoadedEmptySessionsRef.current)) return;
    setNewUserGuidePref((prev) => ({ ...prev, pending: true }));
    setGuidePromptSnoozed(false);
    setShowNewUserGuidePrompt(true);
  }, [newUserGuidePref, sessionsLoaded, sessions.length, setNewUserGuidePref]);

  useEffect(() => {
    if (shouldShowNewUserGuidePrompt(newUserGuidePref, sessionsLoaded, sessions.length) && !guidePromptSnoozed && !showNewUserGuide) {
      setShowNewUserGuidePrompt(true);
      return;
    }
    if (!newUserGuidePref.pending || newUserGuidePref.completed || newUserGuidePref.disabled) {
      setShowNewUserGuidePrompt(false);
      setShowNewUserGuide(false);
    }
  }, [guidePromptSnoozed, newUserGuidePref, sessionsLoaded, sessions.length, showNewUserGuide]);

  useEffect(() => {
    const markActive = () => { lastImcodesActivityRef.current = Date.now(); };
    const onVisible = () => {
      if (document.visibilityState === 'visible') markActive();
    };
    document.addEventListener('pointerdown', markActive, true);
    document.addEventListener('keydown', markActive, true);
    document.addEventListener('focusin', markActive, true);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('pointerdown', markActive, true);
      document.removeEventListener('keydown', markActive, true);
      document.removeEventListener('focusin', markActive, true);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // ── Repo ────────────────────────────────────────────────────────────────────
  const [showRepoPage, setShowRepoPage] = useState(false);
  const [repoPanelTarget, setRepoPanelTarget] = useState<RepoPanelTarget | null>(null);
  const repoPanelOpenTokenRef = useRef(0);
  const repoPanelParentSubId = repoPanelTarget?.parentSubId ?? null;
  const repoPanelDesktopWindowId = getRepoDesktopWindowId(repoPanelParentSubId);
  const repoPanelStackServerId = repoPanelTarget?.parentServerId ?? selectedServerId ?? undefined;
  const [repoFocusLatestAction, setRepoFocusLatestAction] = useState<{ token: number; failedJobName?: string; failedStepName?: string } | null>(null);
  /** Floating file preview request opened from file panels and chat file links. */
  const [previewFileRequest, setPreviewFileRequest] = useState<FileBrowserPreviewRequest | null>(null);
  const [previewFileCache, setPreviewFileCache] = useState<FilePreviewCache>({});
  const [repoContexts, setRepoContexts] = useState<Map<string, any>>(new Map());
  const repoContextsRef = useRef(repoContexts);
  repoContextsRef.current = repoContexts;
  const repoContextsByServerRef = useRef<Map<string, Map<string, any>>>(new Map());
  const repoContextsOwnerServerIdRef = useRef<string | null>(selectedServerId);
  const lastKnownSidebarScopeByServerRef = useRef<Map<string, { activeSession: string; projectDir: string }>>(new Map());

  // ── Settings / Admin ────────────────────────────────────────────────────────
  const [showDownloadsModal, setShowDownloadsModal] = useState(false);
  const [showSettingsPage, setShowSettingsPage] = useState(false);
  const [settingsFocusTarget, setSettingsFocusTarget] = useState<{
    section: 'voice-hotwords';
    projectKey?: VoiceHotwordProjectInput;
    token: number;
  } | null>(null);
  const [showUsageSummaryPage, setShowUsageSummaryPage] = useState(false);
  const [showCronManager, setShowCronManager] = useState(false);
  const [showCcPresetManager, setShowCcPresetManager] = useState(false);
  const [showAdminPage, setShowAdminPage] = useState(false);
  const [showEnterpriseConsole, setShowEnterpriseConsole] = useState(false);
  const showEnterpriseConsoleRef = useRef(showEnterpriseConsole);
  showEnterpriseConsoleRef.current = showEnterpriseConsole;
  const openCcPresetManager = useCallback(() => setShowCcPresetManager(true), []);
  const [showSharedContextManagement, setShowSharedContextManagement] = useState(false);
  const [controlledNodesDeepLink, setControlledNodesDeepLink] = useState<{
    nodeId: string;
    action: typeof aideskManagementAction;
  } | null>(() => (aideskManagementNodeId ? { nodeId: aideskManagementNodeId, action: aideskManagementAction } : null));
  const [showControlledNodes, setShowControlledNodes] = useState(Boolean(aideskManagementNodeId));
  const showControlledNodesRef = useRef(showControlledNodes);
  showControlledNodesRef.current = showControlledNodes;
  const [controlledNodesInitialTab, setControlledNodesInitialTab] = useState<ControlledNodesInitialTab | undefined>(undefined);
  const [controlledNodesTabNonce, setControlledNodesTabNonce] = useState(0);
  const controlledNodesOnCloseRef = useRef<(() => void) | undefined>(undefined);
  const [remoteDesktopWorkspace, setRemoteDesktopWorkspace] = useState(
    createRemoteDesktopWorkspaceState,
  );
  const remoteDesktopWorkspaceRef = useRef(remoteDesktopWorkspace);
  remoteDesktopWorkspaceRef.current = remoteDesktopWorkspace;
  const [remoteDesktopWorkspaceMinimized, setRemoteDesktopWorkspaceMinimized] = useState(false);
  const [remoteDesktopWallOpen, setRemoteDesktopWallOpen] = useState(false);
  const remoteDesktopWallOpenRef = useRef(remoteDesktopWallOpen);
  remoteDesktopWallOpenRef.current = remoteDesktopWallOpen;
  const [remoteDesktopWallMinimized, setRemoteDesktopWallMinimized] = useState(false);
  const [remoteDesktopWallHostKeys, setRemoteDesktopWallHostKeys] = useState<readonly string[]>([]);
  const remoteDesktopWallHostKeysRef = useRef(remoteDesktopWallHostKeys);
  remoteDesktopWallHostKeysRef.current = remoteDesktopWallHostKeys;
  const [remoteDesktopGuestAccess, setRemoteDesktopGuestAccess] = useState<{ publicNodeId?: string } | null>(null);
  const [showSharedContextDiagnostics, setShowSharedContextDiagnostics] = useState(false);
  const [sharedContextManagementProps, setSharedContextManagementProps] = useState<Record<string, unknown>>({});
  const [sharedContextDiagnosticsProps, setSharedContextDiagnosticsProps] = useState<SharedContextDiagnosticsWindowState>({});
  const [isAdmin, setIsAdmin] = useState(false);
  const [userDisplayName, setUserDisplayName] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [userHasPassword, setUserHasPassword] = useState(false);

  const openControlledNodesWithOptions = useCallback((options?: OpenControlledNodesOptions) => {
    setShowMobileFileBrowser(false);
    setControlledNodesDeepLink(null);
    controlledNodesOnCloseRef.current = options?.onClose;
    setControlledNodesInitialTab(options?.initialTab ?? 'machines');
    setControlledNodesTabNonce((prev) => prev + 1);
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.controlledNodes, {
      kind: DESKTOP_WINDOW_KINDS.controlledNodes,
      serverId: selectedServerId ?? undefined,
    }, { bringToFront: true });
    showControlledNodesRef.current = true;
    setShowControlledNodes(true);
  }, [ensureDesktopWindow, selectedServerId]);

  const openControlledNodes = useCallback(() => {
    openControlledNodesWithOptions();
  }, [openControlledNodesWithOptions]);

  const closeControlledNodes = useCallback(() => {
    const shouldInvokeCallback = showControlledNodesRef.current && showEnterpriseConsoleRef.current;
    showControlledNodesRef.current = false;
    setShowControlledNodes(false);
    setControlledNodesDeepLink(null);
    const onClose = controlledNodesOnCloseRef.current;
    controlledNodesOnCloseRef.current = undefined;
    if (shouldInvokeCallback) {
      onClose?.();
    }
  }, []);

  useEffect(() => {
    if (!showControlledNodes || !showEnterpriseConsole) {
      controlledNodesOnCloseRef.current = undefined;
    }
  }, [showControlledNodes, showEnterpriseConsole]);

  useEffect(() => () => {
    controlledNodesOnCloseRef.current = undefined;
  }, []);

  const [machineTerminalState, setMachineTerminalState] = useState<{
    tabs: MachineTerminalTab[];
    activeTabId: string | null;
  }>({ tabs: [], activeTabId: null });
  const [machineTerminalMinimized, setMachineTerminalMinimized] = useState(false);
  const machineTerminalAuthUserRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const uid = auth?.userId ?? null;
    if (machineTerminalAuthUserRef.current === uid) return;
    const prevUid = machineTerminalAuthUserRef.current;
    machineTerminalAuthUserRef.current = uid;
    if (!uid) {
      if (prevUid) {
        setMachineTerminalState({ tabs: [], activeTabId: null });
        setMachineTerminalMinimized(false);
      }
      return;
    }
    if (prevUid && prevUid !== uid) {
      setMachineTerminalState({ tabs: [], activeTabId: null });
      setMachineTerminalMinimized(false);
    }
    const persisted = readPersistedMachineTerminalState(uid);
    if (!persisted || persisted.tabs.length === 0) return;
    const restoredTabs: MachineTerminalTab[] = persisted.tabs.map((t) => ({
      tabId: t.tabId,
      shell: t.shell,
      machine: {
        serverId: t.serverId,
        displayName: t.displayName || t.serverId,
        refName: t.refName || t.displayName || t.serverId,
        online: true,
        execEnabled: t.execEnabled ?? true,
        accessRole: t.accessRole ?? 'owner',
        capabilities: (t.capabilities ?? []) as MachineListItem['capabilities'],
        ...(t.os ? { os: t.os } : {}),
        lastSeen: null,
        ...(typeof t.accountUserId === 'string' && t.accountUserId ? { accountUserId: t.accountUserId } : {}),
      },
    }));
    setMachineTerminalState((cur) => (cur.tabs.length > 0 ? cur : {
      tabs: restoredTabs,
      activeTabId: persisted.activeTabId,
    }));
    setMachineTerminalMinimized(persisted.minimized);
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.machineTerminal, {
      kind: DESKTOP_WINDOW_KINDS.machineTerminal,
    }, { bringToFront: !persisted.minimized });
  }, [auth?.userId, ensureDesktopWindow]);

  useEffect(() => {
    const uid = auth?.userId ?? null;
    if (!uid || machineTerminalAuthUserRef.current !== uid) return;
    writePersistedMachineTerminalState(uid, {
      tabs: machineTerminalState.tabs.map((t) => ({
        tabId: t.tabId,
        serverId: t.machine.serverId,
        displayName: t.machine.displayName,
        refName: t.machine.refName,
        accountUserId: t.machine.accountUserId ?? null,
        shell: t.shell,
        capabilities: t.machine.capabilities as string[] | undefined,
        os: t.machine.os ?? undefined,
        execEnabled: t.machine.execEnabled,
        accessRole: t.machine.accessRole,
      })),
      activeTabId: machineTerminalState.activeTabId,
      minimized: machineTerminalMinimized,
    });
  }, [auth?.userId, machineTerminalMinimized, machineTerminalState]);

  const openMachineTerminal = useCallback((machine: MachineListItem) => {
    if (!canOpenMachineTerminal(machine)) return;
    const accountScope = resolveMachineTerminalAccountScope(machine.accountUserId, auth?.userId ?? null);
    setMachineTerminalState((prev) => {
      const existing = prev.tabs.find((t) => t.machine.serverId === machine.serverId);
      if (existing) {
        return {
          tabs: prev.tabs.map((t) => (t.tabId === existing.tabId ? { ...t, machine } : t)),
          activeTabId: existing.tabId,
        };
      }
      const tabId = `mterm:${machine.serverId}`;
      const shell = readMachineTerminalLastShell({
        serverId: machine.serverId,
        accountScope,
      });
      return {
        tabs: [...prev.tabs, { tabId, machine, shell }],
        activeTabId: tabId,
      };
    });
    setMachineTerminalMinimized(false);
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.machineTerminal, {
      kind: DESKTOP_WINDOW_KINDS.machineTerminal,
    }, { bringToFront: true });
  }, [auth?.userId, ensureDesktopWindow]);

  const openRemoteDesktop = useCallback((machine: MachineListItem) => {
    const hostKey = remoteDesktopHostKey(machine);
    if (
      hostKey
      && !remoteDesktopWorkspaceRef.current.hosts[hostKey]
      && remoteDesktopWallOpenRef.current
      && remoteDesktopWallHostKeysRef.current.includes(hostKey)
    ) {
      setRemoteDesktopWallMinimized(false);
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.remoteDesktopWall, {
        kind: DESKTOP_WINDOW_KINDS.remoteDesktopWall,
      }, { bringToFront: true });
      return;
    }
    setRemoteDesktopWorkspace((current) => openRemoteDesktopWorkspaceHost(current, machine));
    setRemoteDesktopWorkspaceMinimized(false);
    ensureDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID, {
      kind: DESKTOP_WINDOW_KINDS.remoteDesktop,
    }, { bringToFront: true });
  }, [ensureDesktopWindow]);

  const openRemoteDesktopWall = useCallback(() => {
    setRemoteDesktopWallOpen(true);
    setRemoteDesktopWallMinimized(false);
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.remoteDesktopWall, {
      kind: DESKTOP_WINDOW_KINDS.remoteDesktopWall,
    }, { bringToFront: true });
  }, [ensureDesktopWindow]);

  const openRemoteDesktopById = useCallback((initialPublicNodeId?: string) => {
    setRemoteDesktopGuestAccess({
      publicNodeId: typeof initialPublicNodeId === 'string' ? initialPublicNodeId : undefined,
    });
  }, []);

  const handleOpenRemoteDesktopRef = useCallback((targetId: string, terminalOnly = false) => {
    void openRemoteDesktopReference(targetId, {
      workspace: remoteDesktopWorkspaceRef.current,
      machines: [],
      refetchMachines: listControllableMachines,
      servers: serversRef.current,
      selectedServerId,
      selectedServerCapabilities: wsRef.current?.getDaemonCapabilitySnapshot()?.capabilities ?? [],
      openRemoteDesktop,
      openMachineTerminal,
      terminalOnly,
      openRemoteDesktopById,
      openControlledNodes,
      notifyUnavailable: ({ reason, displayName }) => {
        showErrorToast(
          reason === 'offline'
            ? trans('remote_desktop.citation_offline', { name: displayName })
            : trans('remote_desktop.citation_unavailable', { name: displayName }),
        );
      },
    });
  }, [openControlledNodes, openRemoteDesktop, openMachineTerminal, openRemoteDesktopById, selectedServerId, showErrorToast, trans]);

  const handleOpenMachineTerminalRef = useCallback((targetId: string) => {
    handleOpenRemoteDesktopRef(targetId, true);
  }, [handleOpenRemoteDesktopRef]);

  const handleCiteMachineIntoComposer = useCallback((machine: MachineListItem) => {
    if (!machine.nodeId) return;
    const marker = buildMachineComposerReference(machine.nodeId, machine.displayName);
    const inputEl = activeSession ? inputRefsMap.current.get(activeSession) : null;
    if (!inputEl) {
      copyToClipboard(marker, () => showSuccessToast(`${trans('common.copied')}: ${marker}`));
      return;
    }
    const existing = inputEl.textContent?.trim() ?? '';
    appendContentEditableTextPreservingNewlines(inputEl, existing ? ` ${marker} ` : `${marker} `);
  }, [activeSession, showSuccessToast, trans]);

  const handleCopyMachineDirectLink = useCallback((machine: MachineListItem) => {
    showSuccessToast(trans('controlled_nodes.link_copied', { name: machine.displayName }));
  }, [showSuccessToast, trans]);

  const closeRemoteDesktopWall = useCallback((hostKeys: readonly string[]) => {
    const retained = new Set(remoteDesktopWorkspace.orderedHostKeys);
    for (const hostKey of hostKeys) {
      if (!retained.has(hostKey)) {
        remoteDesktopConnectionManager.stop(hostKey, REMOTE_DESKTOP_STOP_ORIGIN.WALL_CLOSE);
      }
    }
    setRemoteDesktopWallOpen(false);
    setRemoteDesktopWallMinimized(false);
    removeDesktopWindow(DESKTOP_WINDOW_IDS.remoteDesktopWall);
  }, [remoteDesktopConnectionManager, remoteDesktopWorkspace.orderedHostKeys, removeDesktopWindow]);

  const openRemoteDesktopWallStandalone = useCallback(() => {
    if (!openRemoteDesktopWallWindow()) return;
    closeRemoteDesktopWall(remoteDesktopWallHostKeys);
  }, [closeRemoteDesktopWall, remoteDesktopWallHostKeys]);

  useEffect(() => {
    if (auth) return;
    remoteDesktopConnectionManager.stopAll(REMOTE_DESKTOP_STOP_ORIGIN.APP_SIGN_OUT);
    setRemoteDesktopWorkspace(createRemoteDesktopWorkspaceState());
    setRemoteDesktopWorkspaceMinimized(false);
    setRemoteDesktopWallOpen(false);
    setRemoteDesktopWallHostKeys([]);
    setRemoteDesktopGuestAccess(null);
    removeDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID);
    removeDesktopWindow(REMOTE_DESKTOP_WALL_WINDOW_ID);
  }, [auth, remoteDesktopConnectionManager, removeDesktopWindow]);

  useEffect(() => () => remoteDesktopConnectionManager.stopAll(
    REMOTE_DESKTOP_STOP_ORIGIN.APP_UNMOUNT,
  ), [remoteDesktopConnectionManager]);

  // Fetch current user info on auth
  const [isDocCollaborator, setIsDocCollaborator] = useState(false);
  const [currentUserMe, setCurrentUserMe] = useState<ClientUserMeResponse | null>(null);
  const [savedAccounts, setSavedAccounts] = useState<SavedAccountInfo[]>([]);
  const [maxSavedAccounts, setMaxSavedAccounts] = useState<number>(MAX_MULTI_ACCOUNTS);
  const [addAccountMode, setAddAccountMode] = useState(false);
  const [switchingUserId, setSwitchingUserId] = useState<string | null>(null);
  const [accountSwitchError, setAccountSwitchError] = useState<string | null>(null);

  const primaryAccountBadge = useMemo(() => {
    if (companionAccounts.length === 0 || !auth) return null;
    const activePrimary: SavedAccountInfo = savedAccounts.find((a) => a.isActive || a.userId === auth.userId) ?? {
      userId: auth.userId,
      username: username ?? null,
      displayName: userDisplayName ?? null,
      isActive: true,
      enterprise: currentUserMe?.enterprise ?? null,
    };
    return (
      resolveEnterpriseAccountBadge(enterprisePlugin, activePrimary, trans)
      || activePrimary.displayName?.trim()
      || activePrimary.username?.trim()
      || trans('account.primaryBadge', { defaultValue: 'Primary' })
    );
  }, [auth, companionAccounts.length, currentUserMe, savedAccounts, trans, userDisplayName, username]);
  primaryAccountBadgeRef.current = primaryAccountBadge;

  const resolveCompanionAccountBadge = useCallback((account: CompanionAccountInfo): string => {
    return (
      resolveEnterpriseAccountBadge(enterprisePlugin, account, transRef.current)
      || account.badgeLabel?.trim()
      || account.displayName?.trim()
      || account.username?.trim()
      || account.userId
    );
  }, []);

  const prevLoadedCompanionIdsRef = useRef<Set<string>>(new Set());
  const loadCompanionWorkspaces = useCallback(async (companionsList: CompanionAccountInfo[]) => {
    const seq = ++companionLoadSeqRef.current;
    const startAuthGen = authMutationGenerationRef.current;
    const expectedUserId = authRef.current?.userId ?? null;
    const expectedBaseUrl = authRef.current?.baseUrl ?? null;
    const currentCompanionIds = new Set(companionsList.map((c) => c.userId));
    for (const prevId of prevLoadedCompanionIdsRef.current) {
      if (!expectedUserId || !currentCompanionIds.has(prevId)) {
        clearCompanionAccountState(prevId);
      }
    }
    prevLoadedCompanionIdsRef.current = expectedUserId ? currentCompanionIds : new Set();
    const isStaleCompanionLoad = () => (
      !appMountedRef.current
      || companionLoadSeqRef.current !== seq
      || authMutationGenerationRef.current !== startAuthGen
      || (authRef.current?.userId ?? null) !== expectedUserId
      || (authRef.current?.baseUrl ?? null) !== expectedBaseUrl
    );
    if (!expectedUserId || companionsList.length === 0) {
      companionServersRef.current = [];
      companionSharedEntriesRef.current = [];
      companionServerIdsRef.current = new Set();
      setCompanionMachines([]);
      setCompanionServerOwners([]);
      setCompanionControlledNodeOwners([]);
      rebuildMergedServers();
      const merged = mergeSharedEntryList(primarySharedEntriesRef.current, []);
      sharedNavigationServerIdsRef.current = new Set(merged.filter((e) => e.status === 'active').map((e) => e.serverId));
      setSharedEntries(merged);
      return;
    }

    await fetchCompanionTokens(companionsList.map((c) => c.userId)).catch(() => null);
    if (isStaleCompanionLoad()) return;

    const settled = await Promise.allSettled(
      companionsList.map(async (account) => {
        const badge = resolveCompanionAccountBadge(account);
        const [srvRes, machRes, shareRes] = await Promise.all([
          apiFetch<{ servers: ServerInfo[] }>('/api/server', { accountUserId: account.userId }).catch(() => null),
          listControllableMachines({ accountUserId: account.userId }).catch(() => null),
          discoverSharedEntries({ accountUserId: account.userId }).catch(() => null),
        ]);
        return { account, badge, srvRes, machRes, shareRes };
      }),
    );

    if (isStaleCompanionLoad()) return;

    const nextServers: ServerInfo[] = [];
    const nextMachines: MachineListItem[] = [];
    const nextShares: SharedEntrySummary[] = [];
    for (const outcome of settled) {
      if (outcome.status !== 'fulfilled') continue;
      const { account, badge, srvRes, machRes, shareRes } = outcome.value;
      if (Array.isArray(srvRes?.servers)) {
        for (const srv of srvRes.servers) {
          nextServers.push({
            ...srv,
            accountUserId: account.userId,
            accountBadge: badge,
          });
        }
      }
      if (Array.isArray(machRes)) {
        for (const machine of machRes) {
          nextMachines.push({
            ...machine,
            accountUserId: account.userId,
            accountBadge: badge,
          });
        }
      }
      if (Array.isArray(shareRes)) {
        for (const entry of shareRes) {
          nextShares.push({
            ...entry,
            accountUserId: account.userId,
            accountBadge: badge,
          });
        }
      }
    }

    companionServersRef.current = nextServers;
    companionSharedEntriesRef.current = nextShares;

    const primaryMachineServerIds = new Set(peekMachinesSnapshot().machines.map((m) => m.serverId));
    const machineOwnerPairs: Array<[string, string]> = [];
    const dedupedCompanionMachines: MachineListItem[] = [];
    const seenCompanionMachineIds = new Set<string>();
    for (const machine of nextMachines) {
      if (primaryMachineServerIds.has(machine.serverId) || seenCompanionMachineIds.has(machine.serverId)) continue;
      seenCompanionMachineIds.add(machine.serverId);
      dedupedCompanionMachines.push(machine);
      if (machine.accountUserId) {
        machineOwnerPairs.push([machine.serverId, machine.accountUserId]);
      }
    }
    setCompanionControlledNodeOwners(machineOwnerPairs);
    setCompanionMachines(dedupedCompanionMachines);

    rebuildMergedServers();
    const mergedShares = mergeSharedEntryList(primarySharedEntriesRef.current, nextShares);
    sharedNavigationServerIdsRef.current = new Set(mergedShares.filter((e) => e.status === 'active').map((e) => e.serverId));
    for (const entry of mergedShares) {
      if (entry.status === 'active') {
        observedActiveSharedEntryIdsRef.current.add(entry.id);
        observedSharedEntriesByIdRef.current.set(entry.id, entry);
      }
    }
    setSharedEntries(mergedShares);
  }, [mergeSharedEntryList, rebuildMergedServers, resolveCompanionAccountBadge]);

  const refreshSavedAccounts = useCallback(async () => {
    const startAuthGen = authMutationGenerationRef.current;
    const activeUserId = authRef.current?.userId ?? null;
    const startBaseUrl = authRef.current?.baseUrl ?? null;
    const isStaleAccountRefresh = () => (
      !appMountedRef.current
      || authMutationGenerationRef.current !== startAuthGen
      || (authRef.current?.userId ?? null) !== activeUserId
      || (authRef.current?.baseUrl ?? null) !== startBaseUrl
    );
    if (isNative()) {
      const targetUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current;
      if (!targetUrl) {
        setSavedAccounts([]);
        setCompanionAccounts([]);
        return;
      }
      const list = await listSavedAccounts(targetUrl).catch(() => [] as SavedAccountInfo[]);
      if (isStaleAccountRefresh()) return;
      setSavedAccounts(list);
      setMaxSavedAccounts(MAX_MULTI_ACCOUNTS);
      setCompanionAccounts([]);
      return;
    }
    try {
      const res = await fetchAuthAccounts();
      if (isStaleAccountRefresh()) return;
      if (Array.isArray(res?.accounts)) {
        setSavedAccounts(res.accounts);
        if (typeof res.maxAccounts === 'number' && res.maxAccounts > 0) {
          setMaxSavedAccounts(res.maxAccounts);
        }
      }
      const companions = Array.isArray(res?.companionAccounts)
        ? res.companionAccounts.filter((c) => c.userId && c.userId !== activeUserId)
        : [];
      setCompanionAccounts(companions);
    } catch {
      // Ignore network/mock failures on auxiliary account slot lookup
    }
  }, []);

  useEffect(() => {
    if (!auth) {
      void loadCompanionWorkspaces([]);
      return;
    }
    void loadCompanionWorkspaces(companionAccounts);
  }, [auth, companionAccounts, loadCompanionWorkspaces]);

  useEffect(() => {
    setAddAccountMode(false);
    setAccountSwitchError(null);
  }, [auth?.userId, auth?.baseUrl]);

  useEffect(() => {
    if (!auth) {
      setIsAdmin(false);
      setIsDocCollaborator(false);
      setCurrentUserMe(null);
      setShowEnterpriseConsole(false);
      setUserDisplayName(null);
      setUsername(null);
      setUserHasPassword(false);
      if (nativeReady) {
        void refreshSavedAccounts();
      }
      return;
    }
    if (isNative() && !nativeReady) return;
    let cancelled = false;
    const expectedGen = authMutationGenerationRef.current;
    const expectedUserId = auth.userId;
    const expectedBaseUrl = auth.baseUrl;
    const isCurrentContext = () => (
      !cancelled
      && appMountedRef.current
      && authMutationGenerationRef.current === expectedGen
      && authRef.current?.userId === expectedUserId
      && authRef.current?.baseUrl === expectedBaseUrl
    );
    fetchMe({ expectedUserId, shouldNotifyAuthExpired: isCurrentContext }).then((me) => {
      if (!isCurrentContext() || me.id !== expectedUserId) {
        return;
      }
      setIsAdmin(me.is_admin);
      setIsDocCollaborator(me.scope === 'doc_collaborator');
      setCurrentUserMe(me as ClientUserMeResponse);
      setUserDisplayName(me.display_name);
      setUsername(me.username);
      setUserHasPassword(me.has_password);
      if (isNative() && expectedBaseUrl) {
        void syncSavedAccountProfile(expectedBaseUrl, {
          userId: me.id,
          username: me.username,
          displayName: me.display_name,
          enterprise: (me as ClientUserMeResponse).enterprise ?? null,
        }).then(() => {
          if (
            cancelled
            || !appMountedRef.current
            || authMutationGenerationRef.current !== expectedGen
            || authRef.current?.userId !== expectedUserId
          ) {
            return;
          }
          return refreshSavedAccounts();
        });
      } else {
        void refreshSavedAccounts();
      }
    }).catch((err) => {
      if (err instanceof ApiError && err.status === 401 && isCurrentContext()) {
        void clearAuthState('me_profile_401', { credentialServerUrl: expectedBaseUrl });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [auth, clearAuthState, nativeReady, refreshSavedAccounts]);

  const EnterpriseConsoleComponent = enterprisePlugin.enabled ? enterprisePlugin.EnterpriseConsole : undefined;
  const canAccessEnterpriseConsole = Boolean(
    enterprisePlugin.enabled
    && EnterpriseConsoleComponent
    && currentUserMe
    && enterprisePlugin.canAccessPanel?.(currentUserMe),
  );
  const enterprisePanelLabel = resolveEnterprisePanelLabel(enterprisePlugin, trans);
  const enterprisePanelTitle = resolveEnterprisePanelTitle(enterprisePlugin, trans);

  // ── Discussions ─────────────────────────────────────────────────────────────
  const [showDiscussionsPage, setShowDiscussionsPage] = useState(false);
  const [discussionInitialId, setDiscussionInitialId] = useState<string | null>(null);
  const [discussionInitialTab, setDiscussionInitialTab] = useState<'auto' | 'team'>('team');
  // Swipe back for discussions is handled by FloatingPanel on mobile
  const [showDiscussionDialog, setShowDiscussionDialog] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [discussionPrefs, _setDiscussionPrefs] = useState<DiscussionPrefs | null>(null);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  // Wall-clock timestamps per toolUseId when each AskUserQuestion card was shown.
  // Used to auto-dismiss a stale card once that session's model self-continues
  // and returns to idle, while ignoring an idle blip at the instant it pauses.
  const pendingQuestionAtMapRef = useRef<Map<string, number>>(new Map());
  /** Daemon event timestamps (`event.ts`) for live WS ask events, used for same-clock termination checks in history reconcile. */
  const pendingQuestionEventTsMapRef = useRef<Map<string, number>>(new Map());
  const notifiedAsyncQuestionsRef = useRef(new Set<string>());
  /** Unified per-key ask metadata across live WS & history (for ChatView-visible sessions and same-clock dismissal). */
  const askQuestionMetaByKeyRef = useRef(new Map<string, {
    sessionName: string;
    toolUseId: string;
    eventId?: string;
    nonBlocking: boolean;
    askKind?: 'native' | 'mcp' | 'mcp_fallback';
    sawPostAskIdle?: boolean;
    waitMs?: number;
    eventTs?: number;
    askedAt: number;
  }>());
  /** Question identities closed optimistically on card submit while awaiting ACK, echo, or tool.result to prune delivered notifications. */
  const pendingNotificationClearsRef = useRef(new Map<string, {
    serverId: string;
    sessionName: string;
    toolUseId: string;
  }>());
  /** Scoped identity keys suppressed when a stale or `suppressPush` live ask arrives via WS so cache/history recovery cannot re-pop it. */
  const suppressedLiveAskKeysRef = useRef(new Set<string>());
  // Questions the user already answered/dismissed (persisted per account+server) —
  // so re-hydrating from history or reopening after reload never re-pops them.
  const dismissedQuestionsRef = useRef(new Map<string, ReadonlyMap<string, AskQuestionDisposition>>());
  // Inferred blocking-only suppressions caused by plain unattributed user.message before idle.
  // Never blocks promoted (nonBlocking: true) prompts or explicit inline answerability.
  const blockingSuppressedQuestionsRef = useRef(new Map<string, Set<string>>());
  const activeAskAccountUserIdRef = useRef<string | null>(auth?.userId ?? null);
  const historyPendingKeysRef = useRef(new Set<string>());
  const [dismissedQuestionsRev, setDismissedQuestionsRev] = useState(0);
  const getDismissedQuestionsForServer = useCallback((
    serverId: string | null | undefined,
    accountUserId?: string | null,
  ): ReadonlyMap<string, AskQuestionDisposition> | undefined => {
    const scope = buildAskQuestionDismissScope(
      accountUserId !== undefined ? accountUserId : activeAskAccountUserIdRef.current,
      serverId,
    );
    if (!scope) return undefined;
    let map = dismissedQuestionsRef.current.get(scope);
    if (!map) {
      map = loadPersistedAskDismissals(scope);
      dismissedQuestionsRef.current.set(scope, map);
    }
    return map;
  }, []);
  const getBlockingSuppressedForServer = useCallback((
    serverId: string | null | undefined,
    accountUserId?: string | null,
  ): ReadonlySet<string> | undefined => {
    const scope = buildAskQuestionDismissScope(
      accountUserId !== undefined ? accountUserId : activeAskAccountUserIdRef.current,
      serverId,
    );
    if (!scope) return undefined;
    let set = blockingSuppressedQuestionsRef.current.get(scope);
    if (!set) {
      set = loadPersistedBlockingAskSuppressions(scope);
      blockingSuppressedQuestionsRef.current.set(scope, set);
    }
    return set;
  }, []);
  const getSuppressedLiveAskKey = useCallback((
    serverId: string | null | undefined,
    cardKey: string,
  ): string => {
    const scope = buildAskQuestionDismissScope(activeAskAccountUserIdRef.current, serverId) ?? '';
    return `${scope}\0${cardKey}`;
  }, []);
  const markSuppressedLiveAskKey = useCallback((
    serverId: string | null | undefined,
    cardKey: string,
  ) => {
    const scoped = getSuppressedLiveAskKey(serverId, cardKey);
    const set = suppressedLiveAskKeysRef.current;
    set.delete(scoped);
    set.add(scoped);
    if (set.size > 512) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }, [getSuppressedLiveAskKey]);
  const isLiveSuppressedAskKey = useCallback((
    serverId: string | null | undefined,
    sessionName: string,
    toolUseId: string,
    eventId?: string,
  ): boolean => {
    if (!hasPendingQuestionIdentity(toolUseId, eventId)) return false;
    const cardKey = getPendingQuestionKey(sessionName, toolUseId, eventId);
    return suppressedLiveAskKeysRef.current.has(getSuppressedLiveAskKey(serverId, cardKey));
  }, [getSuppressedLiveAskKey]);
  // Answers sent to the daemon but not yet confirmed, and the one (if any) that
  // turned out refused/lost — shown with the user's text so it is never silent.
  const [askAnswerFailure, setAskAnswerFailure] = useState<AskAnswerFailure | null>(null);
  const askAnswerTrackerRef = useRef<AskAnswerTracker | null>(null);
  if (!askAnswerTrackerRef.current) {
    askAnswerTrackerRef.current = new AskAnswerTracker(
      ASK_ANSWER_ACK_WAIT_MS,
      setAskAnswerFailure,
      (confirmed) => {
        const tid = confirmed.toolUseId.trim();
        if (confirmed.serverId && confirmed.sessionName && tid) {
          pendingNotificationClearsRef.current.delete(JSON.stringify([confirmed.serverId, confirmed.sessionName, tid]));
          void clearDeliveredAskQuestionNotifications({
            serverId: confirmed.serverId,
            session: confirmed.sessionName,
            toolUseId: tid,
          });
        }
      },
    );
  }
  useEffect(() => () => askAnswerTrackerRef.current?.dispose(), []);
  const subSessionViewModesRef = useRef<Record<string, ViewMode>>({});
  const handleSubSessionViewModeChange = useCallback((sessionName: string, mode: ViewMode) => {
    subSessionViewModesRef.current[sessionName] = mode;
    if (askQuestionUiStateRef.current.subSessionViewModes !== subSessionViewModesRef.current) {
      askQuestionUiStateRef.current = {
        ...askQuestionUiStateRef.current,
        subSessionViewModes: subSessionViewModesRef.current,
      };
    }
    if (mode === 'chat') {
      setPendingQuestions((prev) => {
        if (!isAskQuestionSessionVisible(sessionName, askQuestionUiStateRef.current)) return prev;
        const next = prev.filter((p) => p.sessionName !== sessionName);
        return next.length === prev.length ? prev : next;
      });
    }
  }, []);
  const askQuestionUiStateRef = useRef<AskQuestionSessionVisibilityState>({
    chatObscured: false,
    isMobile: false,
    activeSession: null,
    defaultViewMode: 'terminal',
    viewModes: {},
    openSubSessionIds: new Set<string>(),
    hasMaximizedSubSession: false,
    subSessions: [],
    subSessionViewModes: {},
  });
  const [discussions, setDiscussions] = useState<Array<{
    id: string;
    topic: string;
    state: string;
    /** Web requestId for an optimistic launch (classic discussion startup feedback). */
    requestId?: string;
    /** True while the entry is an optimistic local placeholder (pre-`discussion.started`). */
    pending?: boolean;
    /** Raw failure string from the daemon — internal only, never rendered. */
    error?: string;
    /** i18n key for the user-facing failure reason (rendered in place of raw error). */
    displayReasonKey?: string;
    /** Internal copy of the raw failure for logs/detail (never rendered). */
    rawError?: string;
    modeKey?: string;
    currentRound: number;
    maxRounds: number;
    completedHops: number;
    completedRoundHops?: number;
    totalHops: number;
    activeHop?: number | null;
    activeRoundHop?: number | null;
    activePhase?: 'queued' | 'initial' | 'hop' | 'summary' | 'execution';
    initiatorLabel?: string;
    currentSpeaker?: string;
    conclusion?: string;
    filePath?: string;
    nodes?: Array<{
      label: string;
      displayLabel?: string;
      agentType: string;
      ccPreset?: string | null;
      mode?: string;
      phase?: 'initial' | 'hop' | 'summary' | 'execution';
      status: 'done' | 'active' | 'pending' | 'skipped';
    }>;
    hopStates?: Array<{
      hopIndex: number;
      roundIndex: number;
      session?: string;
      mode?: string;
      status: 'queued' | 'dispatched' | 'running' | 'completed' | 'timed_out' | 'failed' | 'cancelled';
    }>;
    /** Discussion file ID for navigation (P2P runs use discussion_id, not run id) */
    fileId?: string;
    /** Epoch ms when the P2P run was created (for elapsed timer) */
    startedAt?: number;
    /** Epoch ms when the current hop/phase started (for hop-level elapsed timer) */
    hopStartedAt?: number;
    /** Main session this discussion belongs to (parent of any sub-session
     *  initiator). Used by SubSessionBar to scope the discussion banner
     *  to the relevant session view only. */
    mainSession?: string;
    /** Session that originated the discussion. May equal mainSession or
     *  may be a sub-session under it. */
    initiatorSession?: string;
    /** Every session participating in this run (initiator + targets +
     *  hops). The bar matches against this set so any session involved
     *  in the discussion shows the bar. */
    participantSessions?: string[];
    /** Server-authored actor metadata for share-originated discussions/P2P. */
    sharedActor?: SharedActorEnvelope;
  }>>([]);
  const discussionsRef = useRef(discussions);
  discussionsRef.current = discussions;

  const { enabled: nonDeveloperMode } = useNonDeveloperMode();
  const emptyP2pLabelsRef = useRef<Set<string>>(new Set());
  /** Set of session names enabled in the P2P config for the active root session. */
  const [p2pSessionNames, setP2pSessionNames] = useState<Set<string>>(new Set());
  // Alias for components that receive this prop
  const p2pSessionLabels = nonDeveloperMode ? emptyP2pLabelsRef.current : p2pSessionNames;

  // Forward-declared ref populated below at the canonical assignment site
  // (line ~1290) once `useSubSessions(...)` runs. Reading
  // `subSessionsRef.current` BEFORE that point would yield an empty list, but
  // `bringSubToFront` is only invoked from event handlers / effects, not
  // during the initial synchronous render path.
  const subSessionsRef = useRef<readonly SubSession[]>([]);

  const recordDetectedModel = useCallback((sessionName: string, detected: string) => {
    if (detectedModelsRef.current.get(sessionName) !== detected) {
      const immediate = new Map(detectedModelsRef.current);
      immediate.set(sessionName, detected);
      detectedModelsRef.current = immediate;
    }
    setDetectedModels((prev) => {
      if (prev.get(sessionName) === detected) return prev;
      const next = new Map(prev);
      next.set(sessionName, detected);
      detectedModelsRef.current = next;
      return next;
    });
  }, []);

  /**
   * Sub-session bring-to-front. Wraps the shared stack so the rest of the
   * codebase keeps the same affordance during migration. Ensures the window
   * is registered first (idempotent), then raises it. The stack itself
   * short-circuits no-ops, so calling this on the already-frontmost
   * sub-session does NOT bump the version — that is the load-bearing
   * render-stability guarantee.
   */
  const getSubSessionDesktopWindowMeta = useCallback((id: string): DesktopWindowMeta => {
    const sub = subSessionsRef.current.find((candidate) => candidate.id === id);
    return {
      kind: DESKTOP_WINDOW_KINDS.subSession,
      subId: id,
      serverId: sub?.serverId ?? selectedServerIdRef.current ?? undefined,
    };
  }, []);

  const bringSubToFront = useCallback((id: string) => {
    if (isMobileRef.current) return;
    for (const openId of openSubIdsRef.current) {
      if (openId === id) continue;
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(openId), getSubSessionDesktopWindowMeta(openId));
    }
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(id), getSubSessionDesktopWindowMeta(id), { bringToFront: true });
    // `id` was just raised to the front — it IS the active sub now. Set it
    // explicitly so the highlight/active-window state can't lag or be reassigned
    // by the stack-sync churn that follows an open.
    activateSubId(id);
  }, [activateSubId, ensureDesktopWindow, getSubSessionDesktopWindowMeta]);

  const setSubSessionMaximized = useCallback((id: string, maximized: boolean) => {
    setMaximizedSubIds((prev) => {
      const has = prev.has(id);
      if (has === maximized) return prev;
      const next = new Set(prev);
      if (maximized) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const clearSubSessionMaximized = useCallback((id: string) => {
    setSubSessionMaximized(id, false);
  }, [setSubSessionMaximized]);

  const isPinnedPanelForServer = useCallback((panel: PinnedPanel, serverId: string | null | undefined): boolean => (
    hasPinnedPanelServerProvenance(panel, serverId)
  ), []);

  const isSubSessionPinnedPanel = useCallback((id: string): boolean => {
    const sub = subSessionsRef.current.find((candidate) => candidate.id === id);
    if (!sub) return false;
    const targetServerId = sub.serverId ?? selectedServerIdRef.current;
    return pinnedPanels.some((panel) => (
      panel.type === 'subsession'
      && panel.props?.sessionName === sub.sessionName
      && isPinnedPanelForServer(panel, targetServerId)
    ));
  }, [isPinnedPanelForServer, pinnedPanels]);

  const unpinSubSessionPanel = useCallback((id: string): boolean => {
    const sub = subSessionsRef.current.find((candidate) => candidate.id === id);
    if (!sub) return false;
    const targetServerId = sub.serverId ?? selectedServerIdRef.current;
    let removed = false;
    setPinnedPanels((prev) => {
      const next = prev.filter((panel) => !(
        panel.type === 'subsession'
        && panel.props?.sessionName === sub.sessionName
        && isPinnedPanelForServer(panel, targetServerId)
      ));
      removed = next.length !== prev.length;
      return removed ? next : prev;
    });
    return removed;
  }, [isPinnedPanelForServer, setPinnedPanels]);

  const minimizeSubSessionWindow = useCallback((id: string) => {
    clearSubSessionMaximized(id);
    setOpenSubIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    // Keep the minimized pane mounted as a cheap summary shell.  Removing it
    // from the retained set made the canonical 19-window run report only the
    // nine full panes and forced a cold remount on restore.  `visible=false`
    // keeps its subscription/history summary path while SubSessionWindow
    // suppresses full controls and ChatView work until restoration.
    }, { retainPrevious: true });
    removeDesktopWindow(DESKTOP_WINDOW_IDS.subSession(id));
    if (activeSplitPairRef.current && (activeSplitPairRef.current.executorSubId === id || activeSplitPairRef.current.auditorSubId === id)) {
      activeSplitPairRef.current = null;
      setActiveSplitPairTaskId(null);
      (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
      window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: null } }));
    }
  }, [clearSubSessionMaximized, removeDesktopWindow, setOpenSubIds]);

  const handleOpenSharedEntryLatestRef = useRef<((
    entry: SharedEntrySummary,
    options?: {
      restoreFromHash?: boolean;
      preferredSessionName?: string | null;
      openSubSessionId?: string;
      openSubSessionLayout?: 'normal' | 'maximized';
      isFallbackRecovery?: boolean;
      fallbackEntry?: SharedEntrySummary | null;
      attemptedEntryIds?: ReadonlySet<string>;
      source?: 'ui' | 'external' | 'startup';
    },
  ) => Promise<SharedOpenResultStatus>) | null>(null);
  const switchToOwnedServerInAppRef = useRef<((serverId: string, serverName?: string | null) => void) | null>(null);
  const mergedSubSessionsRef = useRef<readonly SubSession[]>([]);

  const cancelInFlightSharedOpen = useCallback((opts: {
    preserveSharedRoute: boolean;
    sessionName?: string | null;
  }) => {
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);

    let nextSharedEntryId = selectedSharedEntryIdRef.current;
    if (!opts.preserveSharedRoute) {
      nextSharedEntryId = null;
      ownedServerEpochRef.current += 1;
      wsAuthoritativeServerEpochRef.current = null;
      setSelectedShareTarget(null);
      setSelectedShareCoverageRole(null);
      setSelectedSharedEntryId(null);
      clearSharedTabRestoreMarker();
      initialSharedTabRestoreRef.current = null;
    }

    if (opts.sessionName !== undefined) {
      const currentServerId = selectedServerIdRef.current;
      const safeSessionName = currentServerId && opts.sessionName && isIncognitoMainSessionName(currentServerId, opts.sessionName)
        ? null
        : opts.sessionName;
      const nextRoute = {
        serverId: currentServerId,
        sessionName: safeSessionName,
        sharedEntryId: nextSharedEntryId,
      };
      initialHashStateRef.current = nextRoute;
      sharedHashRestoreStartedRef.current = true;
      setSharedHashRestorePending(false);
      writeSafeHashState(nextRoute.serverId, nextRoute.sessionName, nextRoute.sharedEntryId);
    }
  }, [isIncognitoMainSessionName, writeSafeHashState]);

  const routeSubSessionOpenIfRestricted = useCallback((
    id: string,
    layout: 'normal' | 'maximized',
  ): boolean => {
    const serverId = selectedServerIdRef.current;
    if (!serverId || !isActiveRestrictedSharedServer({
      serverId,
      isOwnedServer: ownedServerIdsRef.current.has(serverId),
      activeTarget: selectedShareTargetRef.current,
    })) {
      return false;
    }
    const clickPlan = resolveRestrictedSubSessionClick({
      entries: sharedEntriesRef.current,
      serverId,
      isOwnedServer: false,
      activeTarget: selectedShareTargetRef.current,
      activeEntryId: selectedSharedEntryIdRef.current,
      activeCoverageRole: selectedShareCoverageRoleRef.current,
      authorizedScopedSubIds: scopedAuthorizedSubIdsRef.current,
      subSessionId: id,
      subSessions: mergedSubSessionsRef.current,
      excludedEntryIds: deniedSharedEntryIdsRef.current,
    });
    if (clickPlan.action === 'open') {
      void handleOpenSharedEntryLatestRef.current?.(clickPlan.entry, {
        ...(clickPlan.openSubSessionId ? { openSubSessionId: clickPlan.openSubSessionId } : {}),
        openSubSessionLayout: layout,
      });
      return true;
    }
    if (clickPlan.action === 'none') {
      // Uncovered/revoked restricted sub-session must not open locally or cancel
      // an in-flight fallback switch.
      return true;
    }
    cancelInFlightSharedOpen({
      preserveSharedRoute: true,
      sessionName: activeSessionRef.current,
    });
    return false;
  }, [cancelInFlightSharedOpen]);

  const openSubSessionMaximized = useCallback((id: string) => {
    if (routeSubSessionOpenIfRestricted(id, 'maximized')) return;
    if (isMobileRef.current) {
      setOpenSubIds((prev) => (prev.has(id) ? new Set() : new Set([id])));
      return;
    }
    unpinSubSessionPanel(id);
    setSubSessionMaximized(id, true);
    setOpenSubIds((prev) => {
      if (prev.has(id)) return prev;
      return new Set([...prev, id]);
    });
    bringSubToFront(id);
  }, [bringSubToFront, routeSubSessionOpenIfRestricted, setOpenSubIds, setSubSessionMaximized, unpinSubSessionPanel]);

  // Per-session chat scroll functions — registered by SessionPane and SubSessionWindow.
  type ChatScrollCallback = (opts?: { passive?: boolean }) => boolean | void;
  const chatScrollFnsRef = useRef<Map<string, ChatScrollCallback>>(new Map());
  const subChatScrollFnsRef = useRef<Map<string, ChatScrollCallback>>(new Map());
  const pendingChatScrollSessionRef = useRef<string | null>(null);
  const pendingChatScrollRafRef = useRef<number | null>(null);
  const settleChatScrollRafRef = useRef<number | null>(null);
  const pendingServerSwitchScrollRef = useRef<string | null>(null);
  const pendingSubScrollIdsRef = useRef<Set<string>>(new Set());
  const pendingSubScrollRafsRef = useRef<Map<string, number>>(new Map());
  const settleSubScrollRafsRef = useRef<Map<string, number>>(new Map());

  const cancelMainChatScrollRafs = useCallback(() => {
    if (pendingChatScrollRafRef.current !== null) {
      cancelAnimationFrame(pendingChatScrollRafRef.current);
      pendingChatScrollRafRef.current = null;
    }
    if (settleChatScrollRafRef.current !== null) {
      cancelAnimationFrame(settleChatScrollRafRef.current);
      settleChatScrollRafRef.current = null;
    }
  }, []);

  const clearPendingMainChatScroll = useCallback((onlyIfName?: string) => {
    if (!onlyIfName || pendingChatScrollSessionRef.current === onlyIfName) {
      pendingChatScrollSessionRef.current = null;
      cancelMainChatScrollRafs();
    }
  }, [cancelMainChatScrollRafs]);

  const cancelSubChatScrollRafs = useCallback((id?: string) => {
    if (id !== undefined) {
      const pendingId = pendingSubScrollRafsRef.current.get(id);
      if (pendingId !== undefined) {
        cancelAnimationFrame(pendingId);
        pendingSubScrollRafsRef.current.delete(id);
      }
      const settleId = settleSubScrollRafsRef.current.get(id);
      if (settleId !== undefined) {
        cancelAnimationFrame(settleId);
        settleSubScrollRafsRef.current.delete(id);
      }
      return;
    }
    for (const rafId of pendingSubScrollRafsRef.current.values()) cancelAnimationFrame(rafId);
    pendingSubScrollRafsRef.current.clear();
    for (const rafId of settleSubScrollRafsRef.current.values()) cancelAnimationFrame(rafId);
    settleSubScrollRafsRef.current.clear();
  }, []);

  const clearPendingSubChatScroll = useCallback((id?: string) => {
    if (id !== undefined) {
      pendingSubScrollIdsRef.current.delete(id);
      cancelSubChatScrollRafs(id);
      return;
    }
    pendingSubScrollIdsRef.current.clear();
    cancelSubChatScrollRafs();
  }, [cancelSubChatScrollRafs]);

  useEffect(() => () => {
    cancelMainChatScrollRafs();
    cancelSubChatScrollRafs();
  }, [cancelMainChatScrollRafs, cancelSubChatScrollRafs]);

  const runRegisteredMainChatScroll = useCallback((name: string, fn: ChatScrollCallback, scheduleSettle: boolean): boolean => {
    const handled = fn();
    if (handled === false) {
      chatScrollFnsRef.current.delete(name);
      return false;
    }
    if (pendingChatScrollSessionRef.current === name) {
      pendingChatScrollSessionRef.current = null;
    }
    if (pendingChatScrollRafRef.current !== null) {
      cancelAnimationFrame(pendingChatScrollRafRef.current);
      pendingChatScrollRafRef.current = null;
    }
    if (scheduleSettle) {
      if (settleChatScrollRafRef.current !== null) {
        cancelAnimationFrame(settleChatScrollRafRef.current);
      }
      settleChatScrollRafRef.current = requestAnimationFrame(() => {
        settleChatScrollRafRef.current = null;
        if (pendingChatScrollSessionRef.current !== null && pendingChatScrollSessionRef.current !== name) return;
        const latest = chatScrollFnsRef.current.get(name);
        latest?.({ passive: true });
      });
    }
    return true;
  }, []);

  const runRegisteredSubChatScroll = useCallback((id: string, fn: ChatScrollCallback, scheduleSettle: boolean): boolean => {
    const handled = fn();
    if (handled === false) {
      subChatScrollFnsRef.current.delete(id);
      return false;
    }
    pendingSubScrollIdsRef.current.delete(id);
    const pendingRaf = pendingSubScrollRafsRef.current.get(id);
    if (pendingRaf !== undefined) {
      cancelAnimationFrame(pendingRaf);
      pendingSubScrollRafsRef.current.delete(id);
    }
    if (scheduleSettle) {
      const existingSettle = settleSubScrollRafsRef.current.get(id);
      if (existingSettle !== undefined) cancelAnimationFrame(existingSettle);
      const settleRaf = requestAnimationFrame(() => {
        settleSubScrollRafsRef.current.delete(id);
        const latest = subChatScrollFnsRef.current.get(id);
        latest?.({ passive: true });
      });
      settleSubScrollRafsRef.current.set(id, settleRaf);
    }
    return true;
  }, []);

  const scheduleMainChatScrollToBottom = useCallback((name: string) => {
    cancelMainChatScrollRafs();
    pendingChatScrollSessionRef.current = name;
    const tryScroll = (remainingRetries: number) => {
      pendingChatScrollRafRef.current = requestAnimationFrame(() => {
        pendingChatScrollRafRef.current = null;
        if (pendingChatScrollSessionRef.current !== name) return;
        const fn = chatScrollFnsRef.current.get(name);
        if (fn && runRegisteredMainChatScroll(name, fn, true)) {
          return;
        }
        if (remainingRetries > 0) {
          tryScroll(remainingRetries - 1);
        }
      });
    };
    tryScroll(8);
  }, [cancelMainChatScrollRafs, runRegisteredMainChatScroll]);

  const scheduleSubChatScrollToBottom = useCallback((id: string) => {
    cancelSubChatScrollRafs(id);
    pendingSubScrollIdsRef.current.add(id);
    const tryScroll = (remainingRetries: number) => {
      const rafId = requestAnimationFrame(() => {
        pendingSubScrollRafsRef.current.delete(id);
        if (!pendingSubScrollIdsRef.current.has(id)) return;
        const fn = subChatScrollFnsRef.current.get(id);
        if (fn && runRegisteredSubChatScroll(id, fn, true)) {
          return;
        }
        if (remainingRetries > 0) {
          tryScroll(remainingRetries - 1);
        }
      });
      pendingSubScrollRafsRef.current.set(id, rafId);
    };
    tryScroll(8);
  }, [cancelSubChatScrollRafs, runRegisteredSubChatScroll]);

  const maximizeOpenSubSession = useCallback((id: string) => {
    if (routeSubSessionOpenIfRestricted(id, 'maximized')) return;
    if (isMobileRef.current) return;
    unpinSubSessionPanel(id);
    setSubSessionMaximized(id, true);
    setOpenSubIds((prev) => (prev.has(id) ? prev : new Set([...prev, id])));
    bringSubToFront(id);
    scheduleSubChatScrollToBottom(id);
  }, [bringSubToFront, routeSubSessionOpenIfRestricted, scheduleSubChatScrollToBottom, setOpenSubIds, setSubSessionMaximized, unpinSubSessionPanel]);

  const restoreSubSession = useCallback((id: string) => {
    clearSubSessionMaximized(id);
    bringSubToFront(id);
    scheduleSubChatScrollToBottom(id);
  }, [bringSubToFront, clearSubSessionMaximized, scheduleSubChatScrollToBottom]);

  const openSubSessionWindow = useCallback((id: string, opts?: { scrollToBottom?: boolean }) => {
    clearSubSessionMaximized(id);

    if (isMobileRef.current) {
      setOpenSubIds(new Set([id]));
      if (opts?.scrollToBottom !== false) {
        scheduleSubChatScrollToBottom(id);
      } else {
        clearPendingSubChatScroll(id);
      }
      return;
    }

    unpinSubSessionPanel(id);
    setOpenSubIds((prev) => (prev.has(id) ? prev : new Set([...prev, id])));
    bringSubToFront(id);
    if (opts?.scrollToBottom !== false) {
      scheduleSubChatScrollToBottom(id);
    } else {
      clearPendingSubChatScroll(id);
    }
  }, [bringSubToFront, clearPendingSubChatScroll, clearSubSessionMaximized, scheduleSubChatScrollToBottom, setOpenSubIds, unpinSubSessionPanel]);

  const toggleSubSession = useCallback((id: string) => {
    if (routeSubSessionOpenIfRestricted(id, 'normal')) return;

    const mobile = isMobileRef.current;

    if (mobile) {
      clearSubSessionMaximized(id);
      const willOpen = !openSubIdsRef.current.has(id);
      const next = willOpen ? new Set([id]) : new Set<string>();
      setOpenSubIds(next);
      if (willOpen) scheduleSubChatScrollToBottom(id);
      return;
    }

    const wasPinned = isSubSessionPinnedPanel(id);
    const next = new Set(openSubIdsRef.current);
    if (next.has(id) && !wasPinned && focusedSubIdRef.current !== id) {
      bringSubToFront(id);
      scheduleSubChatScrollToBottom(id);
      return;
    }

    clearSubSessionMaximized(id);
    const willOpen = !next.has(id) || wasPinned;

    if (willOpen) {
      next.add(id);
      setOpenSubIds(next);
      if (wasPinned) unpinSubSessionPanel(id);
      bringSubToFront(id);
      scheduleSubChatScrollToBottom(id);
    } else {
      next.delete(id);
      setOpenSubIds(next);
      removeDesktopWindow(DESKTOP_WINDOW_IDS.subSession(id));
    }
  }, [
    bringSubToFront,
    clearSubSessionMaximized,
    isSubSessionPinnedPanel,
    removeDesktopWindow,
    scheduleSubChatScrollToBottom,
    setOpenSubIds,
    unpinSubSessionPanel,
  ]);

  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;
  const navigableMainSessionsRef = useRef(navigableMainSessions);
  navigableMainSessionsRef.current = navigableMainSessions;

  const closeAllSubSessionWindows = useCallback(() => {
    setMaximizedSubIds(new Set());
    // This is a presentation collapse (active-tab click / toolbar arrow), not
    // termination. Keep the ChatView instances retained so expanding the same
    // windows is instant and cannot race two fresh timeline bootstraps.
    setOpenSubIds(new Set(), { retainPrevious: true });
    recomputeFocusedSubId();
    if (isMobileRef.current) return;
    const stack = stackRef.current!;
    let changed = false;
    for (const entry of stack.getOrderForTests()) {
      if (entry.meta.kind !== DESKTOP_WINDOW_KINDS.subSession) continue;
      if (stack.removeWindow(entry.id)) changed = true;
    }
    if (changed) bumpStack();
    if (activeSplitPairRef.current) {
      activeSplitPairRef.current = null;
      setActiveSplitPairTaskId(null);
      (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
      window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: null } }));
    }
  }, [bumpStack, recomputeFocusedSubId, setOpenSubIds]);

  const restoreQuickClosedSubSessionWindows = useCallback((ids: string[]) => {
    if (isMobileRef.current || ids.length === 0) return;
    const availableIds: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      if (!subSessionsRef.current.some((sub) => sub.id === id)) continue;
      seen.add(id);
      availableIds.push(id);
    }
    if (availableIds.length === 0) return;

    setMaximizedSubIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of availableIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
    setOpenSubIds((prev) => {
      const next = new Set(prev);
      for (const id of availableIds) next.add(id);
      return next.size === prev.size ? prev : next;
    });

    for (const id of availableIds) {
      unpinSubSessionPanel(id);
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(id), getSubSessionDesktopWindowMeta(id));
    }
    const frontId = availableIds[availableIds.length - 1];
    if (frontId) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(frontId), getSubSessionDesktopWindowMeta(frontId), { bringToFront: true });
    }
  }, [
    ensureDesktopWindow,
    getSubSessionDesktopWindowMeta,
    setMaximizedSubIds,
    setOpenSubIds,
    unpinSubSessionPanel,
  ]);

  // ── Desktop window stack ↔ visibility-boolean sync ──────────────────────────
  // For each managed singleton floating window, mirror its show-boolean into
  // the stack. Opening = ensure + bring-to-front. Closing = remove. The
  // stack's own short-circuit logic ensures no version bump when nothing
  // changed (e.g. re-running the effect when an unrelated dep changes).
  //
  // On mobile, sub-session entries remain no-op, while full-screen work
  // surfaces still register so z-index follows the same frontmost ordering.
  useEffect(() => {
    if (showRepoPage) {
      if (repoPanelParentSubId) {
        const parentId = DESKTOP_WINDOW_IDS.subSession(repoPanelParentSubId);
        ensureDesktopWindow(parentId, {
          kind: DESKTOP_WINDOW_KINDS.subSession,
          subId: repoPanelParentSubId,
          serverId: repoPanelStackServerId,
        });
      }
      ensureDesktopWindow(repoPanelDesktopWindowId, {
        kind: repoPanelParentSubId ? DESKTOP_WINDOW_KINDS.subsessionRepo : DESKTOP_WINDOW_KINDS.repo,
        parentId: repoPanelParentSubId ? DESKTOP_WINDOW_IDS.subSession(repoPanelParentSubId) : undefined,
        subId: repoPanelParentSubId ?? undefined,
        serverId: repoPanelStackServerId,
      });
    } else {
      removeDesktopWindow(repoPanelDesktopWindowId);
    }
  }, [showRepoPage, repoPanelDesktopWindowId, repoPanelParentSubId, repoPanelStackServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showCronManager) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.cronManager, {
        kind: DESKTOP_WINDOW_KINDS.cronManager,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.cronManager);
    }
  }, [showCronManager, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showDiscussionsPage) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.discussions, {
        kind: DESKTOP_WINDOW_KINDS.discussions,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.discussions);
    }
  }, [showDiscussionsPage, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showDesktopFileBrowser) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.fileBrowser, {
        kind: DESKTOP_WINDOW_KINDS.fileBrowser,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      setDesktopFileBrowserMaximized(false);
      removeDesktopWindow(DESKTOP_WINDOW_IDS.fileBrowser);
    }
  }, [showDesktopFileBrowser, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (!selectedServerId) return;
    const id = DESKTOP_WINDOW_IDS.localWebPreview(selectedServerId);
    if (showDesktopLocalWebPreview) {
      ensureDesktopWindow(id, {
        kind: DESKTOP_WINDOW_KINDS.localWebPreview,
        serverId: selectedServerId,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(id);
    }
  }, [showDesktopLocalWebPreview, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showSharedContextManagement) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.sharedContextManagement, {
        kind: DESKTOP_WINDOW_KINDS.sharedContextManagement,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.sharedContextManagement);
    }
  }, [showSharedContextManagement, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showControlledNodes) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.controlledNodes, {
        kind: DESKTOP_WINDOW_KINDS.controlledNodes,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.controlledNodes);
    }
  }, [showControlledNodes, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (machineTerminalState.tabs.length === 0) {
      setMachineTerminalMinimized(false);
      removeDesktopWindow(DESKTOP_WINDOW_IDS.machineTerminal);
    }
  }, [machineTerminalState.tabs.length, removeDesktopWindow]);

  useEffect(() => {
    if (showSharedContextDiagnostics) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.sharedContextDiagnostics, {
        kind: DESKTOP_WINDOW_KINDS.sharedContextDiagnostics,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.sharedContextDiagnostics);
    }
  }, [showSharedContextDiagnostics, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (previewFileRequest) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.filePreview, {
        kind: DESKTOP_WINDOW_KINDS.filePreview,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.filePreview);
    }
  }, [previewFileRequest, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  useEffect(() => {
    if (showCloudDocs) {
      ensureDesktopWindow(DESKTOP_WINDOW_IDS.cloudDocs, {
        kind: DESKTOP_WINDOW_KINDS.cloudDocs,
        serverId: selectedServerId ?? undefined,
      }, { bringToFront: true });
    } else {
      removeDesktopWindow(DESKTOP_WINDOW_IDS.cloudDocs);
    }
  }, [showCloudDocs, selectedServerId, ensureDesktopWindow, removeDesktopWindow]);

  // The tab the user last chose on purpose, and whether they have chosen one at
  // all since this document loaded. Only an explicit choice is remembered per
  // server, and a late automatic restore never overrides one.
  const rememberIntentRef = useRef<string | null>(null);
  // The server the user last chose a tab on in this document. Scoped to the
  // server so a choice made elsewhere (a shared session, the previous server)
  // never blocks restoring the tab of the server being entered.
  const explicitSelectionServerRef = useRef<string | null>(null);
  const fallbackRestoredSessionRef = useRef<{ serverId: string; sessionName: string } | null>(
    initialActiveSessionFallbackRef.current,
  );

  const [pendingTaskPanelCollapse, setPendingTaskPanelCollapse] = useState<PendingTaskPanelCollapseTarget | null>(null);

  /**
   * `remember: false` marks an AUTOMATIC selection (restoring the saved tab,
   * replacing a tab that no longer exists, auto-entering a server). Those are
   * never recorded as "the user's last tab", so a fallback cannot replace the
   * memory of what the user really had open.
   */
  const setActiveSession = useCallback((
    name: string | null,
    opts?: {
      keepSubWindows?: boolean;
      scrollToBottom?: boolean;
      remember?: boolean;
      preserveCollapseTarget?: boolean;
    },
  ) => {
    if (!opts?.preserveCollapseTarget) {
      clearPendingTaskPanelCollapse();
      setPendingTaskPanelCollapse(null);
    }
    const deliberate = Boolean(name) && opts?.remember !== false;
    const currentServerId = selectedServerIdRef.current ?? selectedServerId;
    rememberIntentRef.current = deliberate ? name : null;
    if (deliberate) explicitSelectionServerRef.current = currentServerId;
    if (
      deliberate
      || !name
      || fallbackRestoredSessionRef.current?.serverId !== currentServerId
      || fallbackRestoredSessionRef.current?.sessionName !== name
    ) {
      fallbackRestoredSessionRef.current = null;
    }
    const isIncogActive = Boolean(
      name
      && currentServerId
      && isIncognitoMainSessionName(currentServerId, name),
    );
    if (deliberate && currentServerId) {
      if (isIncogActive && name) {
        incognitoActiveSessionByServerRef.current.set(currentServerId, name);
      } else {
        incognitoActiveSessionByServerRef.current.delete(currentServerId);
      }
    }
    // Update this before setOpenSubIds: state setters below run in the same
    // turn, before the hash-sync effect can publish the new tab-local scope.
    openSubPersistenceSessionRef.current = name;
    openSubPersistenceServerRef.current = currentServerId;
    if (name && !isIncogActive) safeLocalStorageSetItem('rcc_session', name);
    else safeLocalStorageRemoveItem('rcc_session');
    const prevActive = activeSessionRef.current;
    if (prevActive !== name) {
      dismissIdleAlerts([prevActive, name]);
    } else if (name) {
      dismissIdleAlerts([name]);
    }
    setActiveSessionState(name);
    let restoredOpenSubIds: string[] = [];
    if (!opts?.keepSubWindows) {
      const persistedMax = loadPersistedMaximizedSubSessionIds(currentServerId, name);
      const incogMax = name && currentServerId ? incognitoMaximizedSubWindowsRef.current.get(`${currentServerId}:${name}`) : undefined;
      if (incogMax && incogMax.size > 0) {
        for (const id of incogMax) persistedMax.add(id);
      }
      setMaximizedSubIds(persistedMax);
      setDesktopFileBrowserMaximized(false);
      // Restore saved open sub-sessions for the target main session
      if (name) {
        const nextOpen = new Set<string>();
        try {
          const raw = localStorage.getItem(`rcc_open_subs_${name}`);
          if (raw) {
            for (const id of JSON.parse(raw) as string[]) nextOpen.add(id);
          }
        } catch { /* ignore */ }
        const incogOpen = currentServerId ? incognitoOpenSubWindowsRef.current.get(`${currentServerId}:${name}`) : undefined;
        if (incogOpen) {
          for (const id of incogOpen) nextOpen.add(id);
        }
        restoredOpenSubIds = Array.from(nextOpen);
        setOpenSubIds(nextOpen, { retainPrevious: true });
      } else {
        setOpenSubIds(new Set(), { retainPrevious: true });
      }
    }
    // scroll chat to bottom on session switch (rAF + onChatScrollFn registration handles async mount)
    if (opts?.scrollToBottom === false) {
      if (!name) clearPendingMainChatScroll();
      else clearPendingMainChatScroll(name);
      clearPendingSubChatScroll();
      pendingServerSwitchScrollRef.current = null;
    } else if (name) {
      const matchesServerSwitchScroll = pendingServerSwitchScrollRef.current !== null
        && pendingServerSwitchScrollRef.current === selectedServerIdRef.current;
      if (matchesServerSwitchScroll) {
        pendingServerSwitchScrollRef.current = null;
      }
      scheduleMainChatScrollToBottom(name);
      if (matchesServerSwitchScroll || restoredOpenSubIds.length > 0) {
        const subIdsToScroll = new Set<string>(restoredOpenSubIds);
        if (matchesServerSwitchScroll && focusedSubIdRef.current && openSubIdsRef.current.has(focusedSubIdRef.current)) {
          subIdsToScroll.add(focusedSubIdRef.current);
        }
        for (const subId of subIdsToScroll) {
          scheduleSubChatScrollToBottom(subId);
        }
      }
    }
  }, [clearPendingMainChatScroll, clearPendingSubChatScroll, dismissIdleAlerts, isIncognitoMainSessionName, scheduleMainChatScrollToBottom, scheduleSubChatScrollToBottom, selectedServerId, setOpenSubIds]);

  type PendingNavigationTarget = {
    serverId?: string;
    session: string;
    quote?: string;
    rawPrefill?: string;
    taskQuote?: PendingTaskQuotePayload;
    collapseTarget?: PendingTaskPanelCollapseTarget;
    collapseOverlay?: boolean;
    timeoutMs?: number;
    nativeProOrigin?: NativeProOrigin;
  };
  const [pendingNav, setPendingNavState] = useState<PendingNavigationTarget | null>(() => {
    // Post-reload fallback: pick up pending push target from localStorage if present
    const target = localStorage.getItem('rcc_push_target');
    if (!target) return null;
    localStorage.removeItem('rcc_push_target');
    const quote = localStorage.getItem('rcc_push_quote') ?? undefined;
    if (quote) localStorage.removeItem('rcc_push_quote');
    return { session: target, quote };
  });
  const pendingNavRef = useRef<PendingNavigationTarget | null>(pendingNav);
  const updatePendingNav = useCallback((
    next:
      | PendingNavigationTarget
      | null
      | ((prev: PendingNavigationTarget | null) => PendingNavigationTarget | null),
  ) => {
    const resolved = typeof next === 'function' ? next(pendingNavRef.current) : next;
    pendingNavRef.current = resolved;
    setPendingNavState(resolved);
  }, []);
  cancelPendingNativeProNavRef.current = () => {
    updatePendingNav((prev) => (prev?.nativeProOrigin ? null : prev));
  };

  const persistServerTabSnapshot = useCallback((
    serverId: string | null | undefined,
    sessionName: string | null | undefined,
    shareTarget: ShareTarget | null | undefined,
  ) => {
    if (!serverId || !sessionName) return;
    if (shareTarget?.kind === 'server') {
      writeSharedServerSession(serverId, sessionName);
    } else if (!shareTarget) {
      writeServerSession(serverId, sessionName);
    }
  }, []);

  // Keep a server-scoped snapshot of the tab the user deliberately opened.
  // It is written ONLY for an explicit choice (rememberIntentRef): an
  // unresolved selection (null, e.g. a boot from a server-only hash) must not
  // erase it before the restore reads it, and an automatic fallback must not
  // replace it. The one-render guard prevents a server switch from briefly
  // writing the previous server's active tab before its route/session restore.
  const sessionSnapshotServerRef = useRef<string | null>(selectedServerId);
  useEffect(() => {
    if (sessionSnapshotServerRef.current !== selectedServerId) {
      sessionSnapshotServerRef.current = selectedServerId;
      return;
    }
    if (!selectedServerId || sharedHashRestorePending) return;
    if (selectedShareTarget && selectedShareTarget.kind !== 'server') return;
    if (!activeSession || rememberIntentRef.current !== activeSession) return;
    const isIncogActive = isIncognitoMainSessionName(selectedServerId, activeSession);
    if (isIncogActive) {
      incognitoActiveSessionByServerRef.current.set(selectedServerId, activeSession);
      return;
    }
    persistServerTabSnapshot(selectedServerId, activeSession, selectedShareTarget);
  }, [activeSession, isIncognitoMainSessionName, persistServerTabSnapshot, selectedServerId, selectedShareTarget, sharedHashRestorePending]);

  /**
   * Restore the tab the user last had open on `serverId` once its session list
   * is known (shared by the REST and websocket list paths). An explicit hash
   * session wins, then the per-server memory; a missing/disabled tab falls back
   * to the server's most recent/first main session without being remembered.
   * Does nothing once the user has picked a tab on this server this load, so a
   * late list can never override a click.
   */
  const isUnconfirmedFallbackActive = useCallback((serverId: string | null | undefined): boolean => {
    if (!serverId) return false;
    const current = activeSessionRef.current;
    return Boolean(
      current
      && fallbackRestoredSessionRef.current?.serverId === serverId
      && fallbackRestoredSessionRef.current.sessionName === current
      && explicitSelectionServerRef.current !== serverId,
    );
  }, []);

  const persistActiveSessionBeforeLeave = useCallback((
    leavingServerId: string | null | undefined,
    currentSession: string | null | undefined,
    outgoingShareTarget: ShareTarget | null | undefined,
  ) => {
    if (!leavingServerId || !currentSession) return;
    if (isIncognitoMainSessionName(leavingServerId, currentSession)) {
      incognitoActiveSessionByServerRef.current.set(leavingServerId, currentSession);
      return;
    }
    if (outgoingShareTarget && outgoingShareTarget.kind !== 'server') {
      return;
    }
    const confirmedLoadedSession = !isUnconfirmedFallbackActive(leavingServerId)
      && sessionsLoadedRef.current
      && sessionsServerIdRef.current === leavingServerId
      && sessionsRef.current.some((s) => s.name === currentSession && isNavigableMainSession(s));
    if (rememberIntentRef.current !== currentSession && !confirmedLoadedSession) {
      return;
    }
    persistServerTabSnapshot(leavingServerId, currentSession, outgoingShareTarget);
  }, [isIncognitoMainSessionName, isUnconfirmedFallbackActive, persistServerTabSnapshot]);

  const recordExplicitMainSessionChoice = useCallback((serverId: string | null | undefined, name: string) => {
    rememberIntentRef.current = name;
    if (serverId) explicitSelectionServerRef.current = serverId;
    fallbackRestoredSessionRef.current = null;
    if (!serverId) return;
    if (isIncognitoMainSessionName(serverId, name)) {
      incognitoActiveSessionByServerRef.current.set(serverId, name);
      return;
    }
    incognitoActiveSessionByServerRef.current.delete(serverId);
    persistServerTabSnapshot(serverId, name, selectedShareTargetRef.current);
  }, [isIncognitoMainSessionName, persistServerTabSnapshot]);

  const shouldRestoreUnconfirmedOrEmptyTab = useCallback((serverId: string | null | undefined): boolean => (
    Boolean(serverId) && (!activeSessionRef.current || isUnconfirmedFallbackActive(serverId))
  ), [isUnconfirmedFallbackActive]);

  const restoreLastTabRef = useRef<(serverId: string, navigableNames: readonly string[]) => string | null>(() => null);
  restoreLastTabRef.current = (serverId, navigableNames) => {
    const activePending = pendingNavRef.current;
    if (activePending && (!activePending.serverId || activePending.serverId === serverId)) {
      return null;
    }
    if (explicitSelectionServerRef.current === serverId || navigableNames.length === 0) return null;
    const incogPreferred = incognitoActiveSessionByServerRef.current.get(serverId);
    const incogHit = incogPreferred && navigableNames.includes(incogPreferred) ? incogPreferred : null;
    const remembered = readServerSession(serverId);
    const explicitHashSession = initialHashStateRef.current.serverId === serverId
      ? initialHashStateRef.current.sessionName
      : null;
    const matchedExplicitHash = Boolean(explicitHashSession && navigableNames.includes(explicitHashSession));
    const matchedRemembered = Boolean(remembered && navigableNames.includes(remembered));
    const usedFallback = !incogHit && !(explicitHashSession ? matchedExplicitHash : matchedRemembered);
    const tabPreference = { tabOrder: tabOrderRef.current, pinnedTabs: pinnedTabsRef.current };
    const preferred = incogHit
      ?? resolveServerSessionSnapshot(
        serverId,
        explicitHashSession ?? remembered,
        navigableNames.map((sessionName) => ({ serverId, sessionName })),
        remembered,
        tabPreference,
      )
      ?? pickPreferredTabOrderSessionName(navigableNames, tabPreference.tabOrder, tabPreference.pinnedTabs)!;
    const alreadyShowingSameFallback = usedFallback
      && fallbackRestoredSessionRef.current?.serverId === serverId
      && fallbackRestoredSessionRef.current.sessionName === preferred
      && activeSessionRef.current === preferred
      && openSubPersistenceServerRef.current === serverId
      && openSubPersistenceSessionRef.current === preferred;
    if (alreadyShowingSameFallback) {
      return preferred;
    }
    const isIncogPreferred = isIncognitoMainSessionName(serverId, preferred);
    const explicitHashSelected = Boolean(!isIncogPreferred && matchedExplicitHash && preferred === explicitHashSession);
    setActiveSession(preferred, { remember: explicitHashSelected });
    fallbackRestoredSessionRef.current = usedFallback
      ? { serverId, sessionName: preferred }
      : null;
    // Persist an explicit URL hash tab selection over any stale per-server
    // snapshot so switching away and back retains the navigated tab.
    if (explicitHashSelected && remembered !== preferred) {
      writeServerSession(serverId, preferred);
    }
    const canSyncHash = externalRouteInFlightKeyRef.current === null && ownedSwitchInFlightRef.current === null;
    if (isIncogPreferred) {
      if (initialHashStateRef.current.serverId !== serverId || initialHashStateRef.current.sessionName !== null) {
        initialHashStateRef.current = { ...initialHashStateRef.current, serverId, sessionName: null };
        if (canSyncHash) writeSafeHashState(serverId, null);
      }
    } else if (usedFallback) {
      // Keep fallback status out of `initialHashStateRef.current.sessionName` so
      // later REST or authoritative WS `session_list` updates can still upgrade
      // to `readServerSession(serverId)` once the remembered session arrives.
      if (initialHashStateRef.current.serverId !== serverId) {
        initialHashStateRef.current = { ...initialHashStateRef.current, serverId, sessionName: null };
      }
      if (canSyncHash) writeSafeHashState(serverId, preferred);
    } else if (initialHashStateRef.current.serverId !== serverId || preferred !== initialHashStateRef.current.sessionName) {
      initialHashStateRef.current = { ...initialHashStateRef.current, serverId, sessionName: preferred };
      if (canSyncHash) writeSafeHashState(serverId, preferred);
    }
    return preferred;
  };

  const claimExplicitSessionNavigation = useCallback((name: string) => {
    const keepsSharedRoute = !selectedShareTarget
      || selectedShareTarget.kind !== 'main'
      || selectedShareTarget.sessionName === name;
    cancelInFlightSharedOpen({ preserveSharedRoute: keepsSharedRoute, sessionName: name });
  }, [cancelInFlightSharedOpen, selectedShareTarget]);

  const selectMainSessionTab = useCallback((name: string) => {
    pendingDashboardTabCandidateRef.current = null;
    const serverId = selectedServerIdRef.current;
    if (serverId && isActiveRestrictedSharedServer({
      serverId,
      isOwnedServer: ownedServerIdsRef.current.has(serverId),
      activeTarget: selectedShareTargetRef.current,
    })) {
      const targetEntry = findSharedEntryForServerTab(
        sharedEntriesRef.current,
        serverId,
        name,
        mergedSubSessionsRef.current,
        deniedSharedEntryIdsRef.current,
      );
      const currentTarget = selectedShareTargetRef.current;
      const alreadyOpenMain = Boolean(
        targetEntry
        && targetEntry.target.kind === 'main'
        && currentTarget?.kind === 'main'
        && currentTarget.sessionName === name
        && selectedSharedEntryIdRef.current === targetEntry.id,
      );
      const alreadyOpenSubParent = Boolean(
        targetEntry
        && targetEntry.target.kind === 'subsession'
        && currentTarget?.kind === 'subsession'
        && currentTarget.subSessionId === targetEntry.target.subSessionId
        && selectedSharedEntryIdRef.current === targetEntry.id,
      );
      if (targetEntry && !alreadyOpenMain && !alreadyOpenSubParent) {
        void handleOpenSharedEntryLatestRef.current?.(targetEntry, { preferredSessionName: name });
        dismissIdleAlerts([name]);
        return;
      }
      if (targetEntry && (alreadyOpenMain || alreadyOpenSubParent)) {
        // Explicit click back onto the already-active shared tab MUST cancel any
        // slower in-flight switch (e.g. A -> slow B -> A) while preserving route.
        cancelInFlightSharedOpen({ preserveSharedRoute: true, sessionName: name });
        if (name === activeSessionRef.current) {
          closeAllSubSessionWindows();
          scheduleMainChatScrollToBottom(name);
        } else {
          setActiveSession(name, { remember: false });
        }
        dismissIdleAlerts([name]);
        return;
      }
      // Allow retiring main-share route ONLY for genuine live non-revoked
      // sessions present on the server; clicking a revoked/uncovered tab is a
      // safe no-op that never cancels an in-flight fallback switch.
      if (
        revokedSharedTargetsForServerRef.current.revokedSessionNames.has(name)
        || !sessionsRef.current.some((session) => session.name === name)
      ) {
        return;
      }
    }

    claimExplicitSessionNavigation(name);
    if (name === activeSessionRef.current) {
      recordExplicitMainSessionChoice(serverId, name);
      closeAllSubSessionWindows();
      scheduleMainChatScrollToBottom(name);
    } else {
      setActiveSession(name);
    }
    dismissIdleAlerts([name]);
  }, [cancelInFlightSharedOpen, claimExplicitSessionNavigation, closeAllSubSessionWindows, dismissIdleAlerts, recordExplicitMainSessionChoice, scheduleMainChatScrollToBottom, setActiveSession]);

  const selectSubSessionFromTree = useCallback((sub: SubSession) => {
    const serverId = selectedServerIdRef.current;
    if (serverId && isActiveRestrictedSharedServer({
      serverId,
      isOwnedServer: ownedServerIdsRef.current.has(serverId),
      activeTarget: selectedShareTargetRef.current,
    })) {
      if (routeSubSessionOpenIfRestricted(sub.id, 'normal')) return;
      if (
        sub.parentSession
        && sub.parentSession !== activeSessionRef.current
        && navigableMainSessionsRef.current.some((s) => s.name === sub.parentSession)
      ) {
        setActiveSession(sub.parentSession, { keepSubWindows: true, remember: false });
      }
      openSubSessionWindow(sub.id);
      return;
    }

    claimExplicitSessionNavigation(
      sub.parentSession && navigableMainSessionsRef.current.some((s) => s.name === sub.parentSession)
        ? sub.parentSession
        : (activeSessionRef.current ?? sub.sessionName),
    );
    if (
      sub.parentSession
      && sub.parentSession !== activeSessionRef.current
      && navigableMainSessionsRef.current.some((s) => s.name === sub.parentSession)
    ) {
      setActiveSession(sub.parentSession, { keepSubWindows: true });
    }
    openSubSessionWindow(sub.id);
  }, [claimExplicitSessionNavigation, openSubSessionWindow, routeSubSessionOpenIfRestricted, setActiveSession]);

  useEffect(() => {
    // Do not let a persisted/hash-selected tab survive once the current
    // server's authoritative session list has loaded and says it is gone.
    // This covers server switching, refresh/back-forward, and permission or
    // role changes that remove a previously navigable tab.
    if (!activeSession || !sessionsLoaded) return;
    if (navigableMainSessions.some((session) => session.name === activeSession)) return;
    const hiddenActive = sessions.find((session) => session.name === activeSession);
    if (hiddenActive && isNavigableMainSession(hiddenActive)) return;
    const replacement = (hiddenActive
      ? navigableMainSessions.find((session) => session.project === hiddenActive.project)
      : undefined)
      ?? pickPreferredMainSession(navigableMainSessions, tabOrderRef.current, pinnedTabsRef.current);
    // Automatic: the replacement is a fallback, not something the user chose.
    const nextName = replacement?.name ?? null;
    setActiveSession(nextName, { remember: false });
    const serverId = selectedServerIdRef.current;
    if (serverId && nextName && !isIncognitoMainSessionName(serverId, nextName)) {
      const remembered = selectedShareTargetRef.current?.kind === 'server'
        ? readSharedServerSession(serverId)
        : (!selectedShareTargetRef.current ? readServerSession(serverId) : null);
      if (
        (remembered && remembered !== nextName)
        || authoritativeMainCatalogRef.current?.serverId !== serverId
        || !authoritativeMainCatalogRef.current?.complete
      ) {
        fallbackRestoredSessionRef.current = { serverId, sessionName: nextName };
      }
    }
  }, [activeSession, isIncognitoMainSessionName, navigableMainSessions, sessions, sessionsLoaded, setActiveSession]);

  useEffect(() => {
    if (!auth || selectedServerId || !serversLoaded || servers.length === 0 || manualDashboard) return;
    const runId = ++autoEntryRunRef.current;
    let cancelled = false;
    setAutoEnteringRecent(true);

    const choose = async () => {
      const savedServerId = localStorage.getItem('rcc_server');
      const rows: WatchSessionRow[] = [];
      await Promise.allSettled(servers.map(async (server) => {
        const result = await apiFetch<{ sessions: WatchSessionRow[] }>(
          `/api/watch/sessions?serverId=${encodeURIComponent(server.id)}`,
        );
        if (!Array.isArray(result.sessions)) return;
        for (const row of result.sessions) {
          if (!row || typeof row.sessionName !== 'string') continue;
          rows.push({
            serverId: typeof row.serverId === 'string' ? row.serverId : server.id,
            sessionName: row.sessionName,
            previewUpdatedAt: typeof row.previewUpdatedAt === 'number' ? row.previewUpdatedAt : undefined,
            isSubSession: row.isSubSession === true,
          });
        }
      }));
      if (cancelled || runId !== autoEntryRunRef.current || selectedServerIdRef.current) return;

      const recent = pickMostRecentMainSession(rows.filter((row) => typeof row.previewUpdatedAt === 'number'));
      // Entering with no server selected (first load after a login, the
      // dashboard) returns to where the user last was: the saved server, else
      // the server whose tab was remembered most recently. Only then does
      // recent activity decide.
      const fallback = pickAutoEntryServer(servers, savedServerId ?? readLastRememberedServerId());
      const rememberedTab = fallback ? readServerSession(fallback.serverId) : null;
      const rememberedStillThere = fallback && rememberedTab
        && resolveServerSessionSnapshot(fallback.serverId, rememberedTab, rows) === rememberedTab;
      const tabPreference = { tabOrder: tabOrderRef.current, pinnedTabs: pinnedTabsRef.current };
      const savedFallbackSession = fallback
        ? resolveServerSessionSnapshot(
            fallback.serverId,
            readServerSession(fallback.serverId),
            rows,
            undefined,
            tabPreference,
          )
        : null;
      const firstMain = pickMostRecentMainSession(rows);
      const selection = (rememberedStillThere && fallback ? { ...fallback, sessionName: rememberedTab } : null)
        ?? recent
        ?? (fallback && savedFallbackSession ? { ...fallback, sessionName: savedFallbackSession } : null)
        ?? firstMain
        ?? fallback;
      if (!selection) return;

      const server = servers.find((item) => item.id === selection.serverId);
      safeCriticalLocalStorageSetItem('rcc_server', selection.serverId, { preferredServerId: selection.serverId });
      if (server?.name) {
        safeCriticalLocalStorageSetItem('rcc_server_name', server.name, { preferredServerId: selection.serverId });
      } else {
        safeLocalStorageRemoveItem('rcc_server_name');
      }
      const nextScope = { serverId: selection.serverId, accountUserId: server?.accountUserId ?? null };
      setSelectedServerAccountScopeState(nextScope);
      setSelectedServerAccountScope(nextScope);
      setSessionsLoaded(false);
      setAuthoritativeMainCatalog(null);
      selectedServerIdRef.current = selection.serverId;
      setSelectedServerId(selection.serverId);
      setSelectedServerName(server?.name ?? null);
      const entered = selection.sessionName ?? savedFallbackSession;
      const rememberedOnTarget = readServerSession(selection.serverId);
      const isRememberedMissingFromWatchRows = Boolean(
        rememberedOnTarget
        && !rows.some((row) => row.serverId === selection.serverId && row.sessionName === rememberedOnTarget),
      );
      if (entered && !isRememberedMissingFromWatchRows) {
        const isIncogEntered = isIncognitoMainSessionName(selection.serverId, entered);
        initialHashStateRef.current = {
          serverId: selection.serverId,
          sessionName: isIncogEntered ? null : entered,
          sharedEntryId: null,
        };
        setActiveSession(entered);
        if (!isIncogEntered && rememberedOnTarget !== entered) {
          writeServerSession(selection.serverId, entered);
        }
      } else {
        setActiveSession(entered, { remember: false });
        if (entered && isRememberedMissingFromWatchRows) {
          fallbackRestoredSessionRef.current = { serverId: selection.serverId, sessionName: entered };
        }
      }
      writeSafeHashState(selection.serverId, entered);
    };

    void choose().finally(() => {
      if (!cancelled && runId === autoEntryRunRef.current) setAutoEnteringRecent(false);
    });
    return () => {
      cancelled = true;
    };
  }, [auth, manualDashboard, selectedServerId, servers, serversLoaded, setActiveSession, writeSafeHashState]);

  const wsRef = useRef<WsClient | null>(null);

  // ── Classic discussion startup feedback (optimistic launch + failure UX) ──
  // requestIds this tab dispatched — gates initiator-only failure toasts.
  const initiatedRequestIdsRef = useRef<Set<string>>(new Set());
  // Backstop timers keyed by requestId (send OK but no started/error).
  const pendingStartTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearPendingStartTimer = useCallback((requestId?: string) => {
    if (!requestId) return;
    const timer = pendingStartTimersRef.current.get(requestId);
    if (timer) { clearTimeout(timer); pendingStartTimersRef.current.delete(requestId); }
  }, []);

  // Mirror the P2P terminal cleanup cadence (~120s): keep the finished card
  // briefly, then drop it from client state so terminal entries don't pile up.
  const scheduleClassicDiscussionCleanup = useCallback((id: string) => {
    setTimeout(() => {
      setDiscussions((prev) => prev.filter((d) => d.id !== id));
    }, DISCUSSION_RECONCILE_HIDDEN_MS * 2);
  }, []);

  const pushDiscussionFailureToast = useCallback((reasonKey: string) => {
    const t = transRef.current;
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, {
      id, sessionName: '', project: '', kind: 'notification',
      title: t('discussion.start_failed_title'),
      message: t(reasonKey),
    }]);
    setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
  }, []);

  // A shared participant's Stop was refused: say why, and when the cause is that
  // the turn changed, adopt the running turn so the next tap names the right one.
  useEffect(() => {
    const onShareCancelFailed = (event: Event) => {
      const failure = (event as CustomEvent<ShareCancelFailure>).detail;
      const t = transRef.current;
      if (failure.session && failure.activeDispatchId) {
        const { session, activeDispatchId } = failure;
        setSharedActiveDispatchIds((previous) => new Map(previous).set(session, activeDispatchId));
      }
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev, {
        id, sessionName: '', project: '', kind: 'notification',
        title: t('share.cancel_failed.title'),
        message: t(`share.cancel_failed.reason.${shareCancelFailureReasonKey(failure.reason)}`),
      }]);
      setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
    };
    window.addEventListener(SHARE_CANCEL_FAILED_EVENT, onShareCancelFailed);
    return () => window.removeEventListener(SHARE_CANCEL_FAILED_EVENT, onShareCancelFailed);
  }, []);

  // App owns the optimistic launch state and mints the requestId so the
  // pending card is inserted BEFORE the (synchronously-throwing) send.
  const handleStartDiscussion = useCallback((payload: {
    topic: string;
    cwd: string;
    participants: Array<{ agentType: string; model?: string; roleId: string; roleLabel?: string; rolePrompt?: string; sessionName?: string }>;
    maxRounds?: number;
    verdictIdx?: number;
  }) => {
    const ws = wsRef.current;
    if (!ws) return;
    const requestId = crypto.randomUUID();
    setDiscussions((prev) => [...prev, makeOptimisticDiscussionEntry(
      requestId, { topic: payload.topic, maxRounds: payload.maxRounds }, Date.now(),
    )]);
    initiatedRequestIdsRef.current.add(requestId);
    if (initiatedRequestIdsRef.current.size > 64) {
      const oldest = initiatedRequestIdsRef.current.values().next().value;
      if (oldest !== undefined) initiatedRequestIdsRef.current.delete(oldest);
    }
    try {
      ws.discussionStart(payload.topic, payload.cwd, payload.participants, payload.maxRounds, payload.verdictIdx, requestId);
      const timer = setTimeout(() => {
        pendingStartTimersRef.current.delete(requestId);
        initiatedRequestIdsRef.current.delete(requestId);
        setDiscussions((prev) => prev.map((d) => (d.requestId === requestId && d.pending)
          ? { ...d, pending: false, state: 'failed', displayReasonKey: 'discussion.error.generic' }
          : d));
        pushDiscussionFailureToast('discussion.error.generic');
      }, PENDING_START_TIMEOUT_MS);
      pendingStartTimersRef.current.set(requestId, timer);
    } catch {
      // Dispatch-time failure (WS not connected → synchronous throw): drop the
      // optimistic entry in the same tick, show a localized offline toast.
      setDiscussions((prev) => removeDiscussionByRequestId(prev, requestId));
      initiatedRequestIdsRef.current.delete(requestId);
      pushDiscussionFailureToast('discussion.start_failed_offline');
    }
    setShowDiscussionDialog(false);
  }, [pushDiscussionFailureToast]);
  const [daemonStats, setDaemonStats] = useState<DaemonStatsView | null>(null);

  useEffect(() => {
    if (!auth || !selectedServerId || sharedHashRestorePending) return;
    let cancelled = false;
    void listP2pRuns(selectedServerId)
      .then((runs) => {
        if (cancelled) return;
        const mapped = runs
          .map((run) => mapP2pRunToDiscussion(run as Record<string, any>))
          .filter((d) => d.state === 'running' || d.state === 'setup');
        setDiscussions((prev) => {
          const nonP2p = prev.filter((d) => !d.id.startsWith('p2p_'));
          return [...nonP2p, ...mapped];
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [auth, selectedServerId, sharedHashRestorePending]);

  // ── Sub-sessions ───────────────────────────────────────────────────────────
  const canonicalSharedSessionName = selectedShareTarget
    ? (selectedShareTarget.kind === 'subsession'
        ? `deck_sub_${selectedShareTarget.subSessionId}`
        : selectedShareTarget.kind === 'main'
          ? selectedShareTarget.sessionName
          : undefined)
    : undefined;
  const staleSubSessionsSnapshotRef = useRef<readonly SubSession[] | null>(null);
  const rawSubSessionsRef = useRef<readonly SubSession[]>([]);
  const pendingQuickSwitchCommitsRef = useRef<Map<string, {
    baseline: SessionSwitchBaseline | null;
    applied: AppliedSessionRestartState | null;
  }>>(new Map());
  const {
    subSessions: rawSubSessions,
    visibleSubSessions: rawVisibleSubSessions,
    loadedServerId,
    authoritativeLoadedServerId,
    create: createSubSession,
    close: closeSubSession,
    restart: restartSubSession,
    rename: renameSubSession,
    updateLocal: updateSubLocal,
    hydrateShared: hydrateSharedSubSessions,
    getSnapshotById: getSubSessionSnapshotById,
  } = useSubSessions(
    (nativeReady && auth) ? selectedServerId : null,
    wsRef.current,
    connected,
    activeSession || canonicalSharedSessionName || null,
    Boolean(selectedShareTarget),
    showErrorToast,
  );
  rawSubSessionsRef.current = rawSubSessions;
  useEffect(() => {
    if (rawSubSessions !== staleSubSessionsSnapshotRef.current) {
      staleSubSessionsSnapshotRef.current = null;
    }
  }, [rawSubSessions]);
  const activeScopedSession = activeSession || canonicalSharedSessionName || null;
  const subSessionsScopedToServer = Boolean(selectedServerId)
    && loadedServerId === selectedServerId
    && rawSubSessions !== staleSubSessionsSnapshotRef.current;
  const subSessionsAuthoritativelyLoaded = Boolean(selectedServerId)
    && (authoritativeLoadedServerId === undefined
      ? loadedServerId === selectedServerId
      : authoritativeLoadedServerId === selectedServerId);
  authoritativeSubSessionsServerIdRef.current = subSessionsAuthoritativelyLoaded ? selectedServerId : null;
  const rawScopedSubSessions = useMemo(
    () => (subSessionsScopedToServer ? rawSubSessions : []),
    [rawSubSessions, subSessionsScopedToServer],
  );
  const subSessions = useMemo(
    () => applyPendingDaemonModelSwitches(rawScopedSubSessions, pendingDaemonModelSwitches),
    [pendingDaemonModelSwitches, rawScopedSubSessions],
  );
  useEffect(() => {
    setPendingDaemonModelSwitches((prev) =>
      reconcilePendingDaemonModelSwitches(prev, sessions, rawScopedSubSessions),
    );
  }, [rawScopedSubSessions, sessions]);
  const prevSubAuthoritativeModelsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const { changed, nextTracked } = collectSwitchedSubSessionModels(
      prevSubAuthoritativeModelsRef.current,
      subSessions,
    );
    prevSubAuthoritativeModelsRef.current = nextTracked;
    if (changed.size === 0) return;
    for (const [subSessionName, nextModel] of changed) {
      if (detectedModelsRef.current.has(subSessionName) && detectedModelsRef.current.get(subSessionName) !== nextModel) {
        recordDetectedModel(subSessionName, nextModel);
      }
      subUsageBatcherRef.current?.push(subSessionName, (current) => (
        current && current.model !== nextModel ? { ...current, model: nextModel } : null
      ));
    }
    setSubUsages((prev) => {
      let next: Map<string, SubUsageValue> | null = null;
      for (const [subSessionName, nextModel] of changed) {
        const existing = prev.get(subSessionName);
        if (!existing || existing.model === nextModel) continue;
        next ??= new Map(prev);
        next.set(subSessionName, { ...existing, model: nextModel });
      }
      return next ?? prev;
    });
  }, [recordDetectedModel, subSessions]);
  const scopedVisibleSubSessions = useMemo(
    () => (subSessionsScopedToServer && activeScopedSession ? rawVisibleSubSessions : []),
    [activeScopedSession, rawVisibleSubSessions, subSessionsScopedToServer],
  );
  const visibleSubSessions = useMemo(
    () => applyPendingDaemonModelSwitches(scopedVisibleSubSessions, pendingDaemonModelSwitches),
    [pendingDaemonModelSwitches, scopedVisibleSubSessions],
  );
  useEffect(() => {
    if (!selectedServerId || ownedServerIdsRef.current.has(selectedServerId)) return;
    if (!selectedShareTarget || selectedShareTarget.kind === 'server') return;
    if (subSessions.length === 0) return;
    let map = visitedSharedSubSessionsByServerRef.current.get(selectedServerId);
    if (!map) {
      map = new Map<string, SubSession>();
      visitedSharedSubSessionsByServerRef.current.set(selectedServerId, map);
    }
    for (const sub of subSessions) {
      map.set(sub.id, sub);
    }
  }, [selectedServerId, selectedShareTarget, subSessions]);
  const mergedSubSessions = useMemo(
    () => mergeSharedServerSubSessions({
      serverId: selectedServerId,
      isOwnedServer: Boolean(selectedServerId && (ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId))),
      activeTarget: selectedShareTarget,
      sharedEntries,
      activeEntryRevoked: activeSharedEntryConfirmedRevoked,
      excludedEntryIds: deniedSharedEntryIds,
      revokedSubSessionIds: revokedSharedTargetsForServer.revokedSubSessionIds,
      liveSubSessions: subSessions,
      cachedSubSessions: selectedServerId ? visitedSharedSubSessionsByServerRef.current.get(selectedServerId) : undefined,
    }),
    [activeSharedEntryConfirmedRevoked, deniedSharedEntryIds, revokedSharedTargetsForServer, selectedServerId, selectedShareTarget, sharedEntries, subSessions],
  );
  mergedSubSessionsRef.current = mergedSubSessions;
  const directSharedSubSessions = useMemo(
    () => getDirectSharedSubSessions({
      serverId: selectedServerId,
      isOwnedServer: Boolean(selectedServerId && (ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId))),
      activeTarget: selectedShareTarget,
      sessions: visibleMainSessions,
      subSessions: mergedSubSessions,
    }),
    [mergedSubSessions, selectedServerId, selectedShareTarget, visibleMainSessions],
  );
  const mergedVisibleSubSessions = useMemo(() => {
    if (!selectedServerId) return visibleSubSessions;
    const isRestricted = isActiveRestrictedSharedServer({
      serverId: selectedServerId,
      isOwnedServer: ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId),
      activeTarget: selectedShareTarget,
    });
    if (!isRestricted) {
      return activeScopedSession ? visibleSubSessions : [];
    }
    const baseVisible = activeScopedSession ? visibleSubSessions : [];
    const existingIds = new Set(baseVisible.map((sub) => sub.id));
    const visibleMainNames = new Set(visibleMainSessions.map((session) => session.name));
    const extras = mergedSubSessions.filter((sub) => {
      if (existingIds.has(sub.id)) return false;
      if (activeScopedSession && sub.parentSession === activeScopedSession) return true;
      return !sub.parentSession || !visibleMainNames.has(sub.parentSession);
    });
    return extras.length > 0 ? [...baseVisible, ...extras] : baseVisible;
  }, [activeScopedSession, mergedSubSessions, selectedServerId, selectedShareTarget, visibleMainSessions, visibleSubSessions]);

  // Session settings may stay open across a daemon rolling upgrade. Keep the
  // authority fields live instead of freezing the identity snapshot captured
  // when the dialog opened; otherwise peer-audit candidates remain hidden
  // until the user closes and reopens the dialog after session_list/subsession
  // sync starts projecting sessionInstanceId + runtimeEpoch.
  useEffect(() => {
    setSettingsTarget((current) => {
      if (!current) return current;
      const source = current.subId
        ? subSessions.find((sub) => sub.id === current.subId || sub.sessionName === current.sessionName)
        : sessions.find((session) => session.name === current.sessionName);
      if (!source) return current;
      const sessionInstanceId = source.sessionInstanceId ?? current.sessionInstanceId;
      const runtimeEpoch = source.runtimeEpoch ?? current.runtimeEpoch;
      const activeModel = source.activeModel ?? current.activeModel;
      const requestedModel = source.requestedModel ?? current.requestedModel;
      const modelDisplay = source.modelDisplay ?? current.modelDisplay;
      const providerId = source.providerId ?? current.providerId;
      const supervisionMode = source.supervisionMode ?? current.supervisionMode;
      if (sessionInstanceId === current.sessionInstanceId
        && runtimeEpoch === current.runtimeEpoch
        && activeModel === current.activeModel
        && requestedModel === current.requestedModel
        && modelDisplay === current.modelDisplay
        && providerId === current.providerId
        && supervisionMode === current.supervisionMode) {
        return current;
      }
      return {
        ...current,
        sessionInstanceId,
        runtimeEpoch,
        activeModel,
        requestedModel,
        modelDisplay,
        providerId,
        supervisionMode,
      };
    });
  }, [sessions, subSessions]);

  const appOpenSpecAutoScopedSubSessionName = useMemo(() => {
    if (!isMobileRef.current) return null;
    const visibleById = new Map(visibleSubSessions.map((sub) => [sub.id, sub]));
    const focusedSub = focusedSubId ? (visibleById.get(focusedSubId) ?? subSessions.find((sub) => sub.id === focusedSubId) ?? null) : null;
    if (focusedSub?.sessionName) return focusedSub.sessionName;
    const openIds = Array.from(openSubIds);
    const activeOpenSubId = openIds.length > 0 ? openIds[openIds.length - 1] : null;
    if (!activeOpenSubId) return null;
    return (visibleById.get(activeOpenSubId) ?? subSessions.find((sub) => sub.id === activeOpenSubId))?.sessionName ?? null;
  }, [focusedSubId, openSubIds, subSessions, visibleSubSessions]);
  const appOpenSpecAutoSessionName = appOpenSpecAutoScopedSubSessionName ?? activeSession ?? visibleMainSessions[0]?.name ?? null;
  const appOpenSpecAutoDeliver = useOpenSpecAutoDeliver({
    ws: wsRef.current,
    serverId: selectedServerId ?? undefined,
    sessionName: appOpenSpecAutoSessionName,
  });
  const appOpenSpecAutoProjection = appOpenSpecAutoDeliver.projection;
  const appOpenSpecAutoRequestStatusRef = useRef<() => string | null>(() => null);
  appOpenSpecAutoRequestStatusRef.current = appOpenSpecAutoDeliver.requestStatus;
  type OpenSpecAutoStopConfirmTarget = {
    ws: WsClient;
    serverId: string;
    sessionName: string;
    runId: string;
    targetImplementationSessionName: string | null;
    launchedFromSessionName: string | null;
    owningMainSessionName: string | null;
  };
  const [openSpecAutoStopConfirmTarget, setOpenSpecAutoStopConfirmTarget] = useState<OpenSpecAutoStopConfirmTarget | null>(null);
  const latestOpenSpecAutoStopContextRef = useRef<{
    ws: WsClient | null;
    serverId: string | null;
    sessionName: string | null;
    projection: typeof appOpenSpecAutoProjection;
  }>({
    ws: wsRef.current,
    serverId: selectedServerId ?? null,
    sessionName: appOpenSpecAutoSessionName,
    projection: appOpenSpecAutoProjection,
  });
  latestOpenSpecAutoStopContextRef.current = {
    ws: wsRef.current,
    serverId: selectedServerId ?? null,
    sessionName: appOpenSpecAutoSessionName,
    projection: appOpenSpecAutoProjection,
  };
  const matchesOpenSpecAutoStopTarget = useCallback((
    target: OpenSpecAutoStopConfirmTarget | null,
    live: typeof latestOpenSpecAutoStopContextRef.current,
  ): target is OpenSpecAutoStopConfirmTarget => {
    if (!target || !live.ws || live.ws !== target.ws) return false;
    if (!live.serverId || live.serverId !== target.serverId) return false;
    if (!live.sessionName || live.sessionName !== target.sessionName) return false;
    const proj = live.projection;
    if (!proj || !proj.runId || proj.runId !== target.runId) return false;
    if (proj.visibility === 'conflict' || proj.canStop === false || !isOpenSpecAutoDeliverActiveProjection(proj)) {
      return false;
    }
    if ((proj.targetImplementationSessionName ?? null) !== target.targetImplementationSessionName) return false;
    if ((proj.launchedFromSessionName ?? null) !== target.launchedFromSessionName) return false;
    if ((proj.owningMainSessionName ?? null) !== target.owningMainSessionName) return false;
    return true;
  }, []);
  const confirmOpenSpecAutoStop = useCallback(() => {
    const live = latestOpenSpecAutoStopContextRef.current;
    const proj = live.projection;
    if (!live.ws || !live.serverId || !live.sessionName || !proj?.runId) return;
    if (proj.visibility === 'conflict' || proj.canStop === false || !isOpenSpecAutoDeliverActiveProjection(proj)) {
      return;
    }
    setOpenSpecAutoStopConfirmTarget({
      ws: live.ws,
      serverId: live.serverId,
      sessionName: live.sessionName,
      runId: proj.runId,
      targetImplementationSessionName: proj.targetImplementationSessionName ?? null,
      launchedFromSessionName: proj.launchedFromSessionName ?? null,
      owningMainSessionName: proj.owningMainSessionName ?? null,
    });
  }, []);
  useEffect(() => {
    if (!openSpecAutoStopConfirmTarget) return;
    if (!matchesOpenSpecAutoStopTarget(openSpecAutoStopConfirmTarget, latestOpenSpecAutoStopContextRef.current)) {
      setOpenSpecAutoStopConfirmTarget(null);
    }
  }, [
    appOpenSpecAutoProjection,
    appOpenSpecAutoSessionName,
    connected,
    matchesOpenSpecAutoStopTarget,
    openSpecAutoStopConfirmTarget,
    selectedServerId,
  ]);
  const handleConfirmOpenSpecAutoStop = useCallback(() => {
    const target = openSpecAutoStopConfirmTarget;
    setOpenSpecAutoStopConfirmTarget(null);
    if (!matchesOpenSpecAutoStopTarget(target, latestOpenSpecAutoStopContextRef.current)) return;
    appOpenSpecAutoDeliver.stop(target.runId);
  }, [appOpenSpecAutoDeliver.stop, matchesOpenSpecAutoStopTarget, openSpecAutoStopConfirmTarget]);
  const requestP2pStatusWithCachedRunConfirmation = useCallback((ws: WsClient, scope?: P2pWorkflowRequestScope) => {
    ws.p2pStatus(scope);
    const seen = new Set<string>();
    for (const discussion of discussionsRef.current) {
      if (!discussion.id.startsWith('p2p_') || !isBarActiveDiscussion(discussion)) continue;
      const runId = discussion.id.slice('p2p_'.length);
      if (!runId || seen.has(runId)) continue;
      seen.add(runId);
      ws.p2pStatus(runId, scope);
    }
  }, []);
  const [appOpenSpecAutoDetailsOpen, setAppOpenSpecAutoDetailsOpen] = useState(false);
  const [appOpenSpecAutoRunbarCompact, setAppOpenSpecAutoRunbarCompact] = useState(readOpenSpecAutoRunbarCompactPreference);
  const [appOpenSpecAutoRunbarHiddenRunId, setAppOpenSpecAutoRunbarHiddenRunId] = useState<string | null>(null);
  const appOpenSpecAutoRunbarHidden = appOpenSpecAutoRunbarHiddenRunId === appOpenSpecAutoProjection?.runId;
  const appOpenSpecAutoHasActiveRun = !!appOpenSpecAutoProjection
    && appOpenSpecAutoProjection.visibility !== 'conflict'
    && isOpenSpecAutoDeliverActiveProjection(appOpenSpecAutoProjection);
  const appOpenSpecAutoRunbarVisible = appOpenSpecAutoHasActiveRun
    && !appOpenSpecAutoRunbarHidden;

  type MachineAutoDeliverEntry = {
    runId: string;
    sessionName: string | null;
    owningMainSessionName?: string | null;
    launchedFromSessionName?: string | null;
    canStop: boolean;
    stopPending: boolean;
    failed: boolean;
    stopRequestId: string | null;
  };
  const [machineAutoDeliverRuns, setMachineAutoDeliverRuns] = useState<Map<string, MachineAutoDeliverEntry>>(() => new Map());
  const machineAutoDeliverStopTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const machineAutoDeliverListRequestsRef = useRef<Map<string, { sessionName: string | null; allowScopedFallback?: boolean }>>(new Map());
  const [nonDevStoppingDiscussionIds, setNonDevStoppingDiscussionIds] = useState<Set<string>>(() => new Set());
  const [nonDevFailedStopDiscussionIds, setNonDevFailedStopDiscussionIds] = useState<Set<string>>(() => new Set());
  const discussionStopTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const nonDeveloperModeRef = useRef(nonDeveloperMode);
  nonDeveloperModeRef.current = nonDeveloperMode;

  useEffect(() => {
    setMachineAutoDeliverRuns(new Map());
    for (const timer of machineAutoDeliverStopTimersRef.current.values()) clearTimeout(timer);
    machineAutoDeliverStopTimersRef.current.clear();
    machineAutoDeliverListRequestsRef.current.clear();
    setNonDevStoppingDiscussionIds(new Set());
    setNonDevFailedStopDiscussionIds(new Set());
    for (const timer of discussionStopTimersRef.current.values()) clearTimeout(timer);
    discussionStopTimersRef.current.clear();
  }, [selectedServerId]);

  useEffect(() => () => {
    for (const timer of machineAutoDeliverStopTimersRef.current.values()) clearTimeout(timer);
    machineAutoDeliverStopTimersRef.current.clear();
    for (const timer of discussionStopTimersRef.current.values()) clearTimeout(timer);
    discussionStopTimersRef.current.clear();
  }, []);

  useEffect(() => {
    if (!nonDeveloperMode) return;
    setAppOpenSpecAutoDetailsOpen(false);
    setShowDiscussionsPage(false);
    closeSupervisionTaskConsole();
    setShowRepoPage(false);
  }, [nonDeveloperMode, closeSupervisionTaskConsole]);

  const sendParticipantScopedAutoDeliverListRequests = useCallback((ws: WsClient) => {
    const shareTarget = selectedShareTargetRef.current;
    const shareRole = selectedShareCoverageRoleRef.current;
    const candidateSessions = new Set<string>();
    if (shareTarget?.kind === 'main' && shareRole === 'participant') {
      candidateSessions.add(shareTarget.sessionName);
    } else if (shareTarget?.kind === 'subsession' && shareRole === 'participant') {
      candidateSessions.add(`deck_sub_${shareTarget.subSessionId}`);
    }
    for (const session of mergedMainSessionsRef.current) {
      if (
        session.sharedState?.effectiveRole === 'participant'
        || (shareTarget?.kind === 'server' && shareRole === 'participant' && !session.sharedState?.effectiveRole)
      ) {
        candidateSessions.add(session.name);
      }
    }
    for (const sub of mergedSubSessionsRef.current) {
      if (shareTarget?.kind === 'server' && shareRole === 'participant') {
        candidateSessions.add(sub.sessionName ?? `deck_sub_${sub.id}`);
      }
    }
    for (const entry of sharedEntriesRef.current) {
      if (entry.serverId !== selectedServerIdRef.current || entry.role !== 'participant') continue;
      if (entry.target.kind === 'main') {
        candidateSessions.add(entry.target.sessionName);
      } else if (entry.target.kind === 'subsession') {
        candidateSessions.add(`deck_sub_${entry.target.subSessionId}`);
      }
    }
    for (const sessionName of candidateSessions) {
      const requestId = `openspec-auto-list-nd-scoped-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      machineAutoDeliverListRequestsRef.current.set(requestId, { sessionName, allowScopedFallback: false });
      ws.send({
        type: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
        requestId,
        sessionName,
      });
    }
  }, []);

  const sendScopedAutoDeliverListRequests = useCallback((ws: WsClient) => {
    const shareTarget = selectedShareTargetRef.current;
    if (!shareTarget || shareTarget.kind === 'server') {
      const requestId = `openspec-auto-list-nd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      machineAutoDeliverListRequestsRef.current.set(requestId, {
        sessionName: null,
        allowScopedFallback: shareTarget?.kind === 'server',
      });
      ws.send({
        type: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
        requestId,
      });
      return;
    }
    sendParticipantScopedAutoDeliverListRequests(ws);
  }, [sendParticipantScopedAutoDeliverListRequests]);

  useEffect(() => {
    if (!nonDeveloperMode || !connected || !wsRef.current || !selectedServerId) return;
    try {
      sendScopedAutoDeliverListRequests(wsRef.current);
    } catch {
      // Ignore send errors; user retries or reconnect refreshes.
    }
  }, [connected, nonDeveloperMode, selectedServerId, selectedShareTarget, sendScopedAutoDeliverListRequests]);

  const stopMachineAutoDeliverRun = useCallback((runId: string) => {
    const ws = wsRef.current;
    const entry = machineAutoDeliverRuns.get(runId);
    const targetSession = entry?.sessionName
      ?? appOpenSpecAutoProjection?.targetImplementationSessionName
      ?? appOpenSpecAutoProjection?.launchedFromSessionName
      ?? appOpenSpecAutoProjection?.owningMainSessionName
      ?? appOpenSpecAutoSessionName;
    if (!ws || !ws.connected || !targetSession) {
      setMachineAutoDeliverRuns((prev) => {
        const next = new Map(prev);
        const cur = next.get(runId) ?? { runId, sessionName: targetSession ?? null, canStop: true, stopPending: false, failed: true, stopRequestId: null };
        next.set(runId, { ...cur, stopPending: false, failed: true, stopRequestId: null });
        return next;
      });
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev, {
        id,
        sessionName: targetSession ?? '',
        project: '',
        kind: 'notification',
        title: transRef.current('openspec.auto.stop'),
        message: transRef.current('openspec.auto.error.daemon_offline'),
      }]);
      setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
      return;
    }
    const requestId = `openspec-auto-stop-nd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const existingTimer = machineAutoDeliverStopTimersRef.current.get(runId);
    if (existingTimer) clearTimeout(existingTimer);
    setMachineAutoDeliverRuns((prev) => {
      const next = new Map(prev);
      const cur = next.get(runId) ?? { runId, sessionName: targetSession, canStop: true, stopPending: false, failed: false, stopRequestId: null };
      next.set(runId, { ...cur, stopPending: true, failed: false, stopRequestId: requestId });
      return next;
    });
    const timer = setTimeout(() => {
      machineAutoDeliverStopTimersRef.current.delete(runId);
      setMachineAutoDeliverRuns((prev) => {
        const cur = prev.get(runId);
        if (!cur || cur.stopRequestId !== requestId) return prev;
        const next = new Map(prev);
        next.set(runId, { ...cur, stopPending: false, failed: true, stopRequestId: null });
        return next;
      });
    }, 15_000);
    machineAutoDeliverStopTimersRef.current.set(runId, timer);
    try {
      const payload = {
        type: OPENSPEC_AUTO_DELIVER_MSG.STOP,
        requestId,
        serverId: selectedServerId ?? undefined,
        sessionName: targetSession,
        runId,
      };
      const sendUrgent = (ws as { sendUrgent?: (msg: object) => void }).sendUrgent;
      if (sendUrgent) sendUrgent.call(ws, payload);
      else ws.send(payload);
    } catch {
      clearTimeout(timer);
      machineAutoDeliverStopTimersRef.current.delete(runId);
      setMachineAutoDeliverRuns((prev) => {
        const cur = prev.get(runId);
        if (!cur) return prev;
        const next = new Map(prev);
        next.set(runId, { ...cur, stopPending: false, failed: true, stopRequestId: null });
        return next;
      });
    }
  }, [appOpenSpecAutoProjection, appOpenSpecAutoSessionName, machineAutoDeliverRuns, selectedServerId]);

  const nonDevActiveAutoDeliverList = useMemo(() => {
    if (!nonDeveloperMode) return undefined;
    if (selectedShareTarget && selectedShareCoverageRole !== 'participant') return [];
    const merged = new Map(machineAutoDeliverRuns);
    if (
      appOpenSpecAutoProjection
      && appOpenSpecAutoProjection.visibility !== 'conflict'
      && isOpenSpecAutoDeliverActiveProjection(appOpenSpecAutoProjection)
      && appOpenSpecAutoProjection.canStop !== false
      && !merged.has(appOpenSpecAutoProjection.runId)
    ) {
      merged.set(appOpenSpecAutoProjection.runId, {
        runId: appOpenSpecAutoProjection.runId,
        sessionName: appOpenSpecAutoProjection.targetImplementationSessionName
          ?? appOpenSpecAutoProjection.launchedFromSessionName
          ?? appOpenSpecAutoProjection.owningMainSessionName
          ?? null,
        owningMainSessionName: appOpenSpecAutoProjection.owningMainSessionName ?? null,
        launchedFromSessionName: appOpenSpecAutoProjection.launchedFromSessionName ?? null,
        canStop: true,
        stopPending: appOpenSpecAutoDeliver.stopPending,
        failed: false,
        stopRequestId: null,
      });
    }
    return Array.from(merged.values()).filter((entry) => entry.canStop);
  }, [appOpenSpecAutoDeliver.stopPending, appOpenSpecAutoProjection, machineAutoDeliverRuns, nonDeveloperMode, selectedShareCoverageRole, selectedShareTarget]);
  useEffect(() => {
    setAppOpenSpecAutoRunbarHiddenRunId(null);
  }, [appOpenSpecAutoProjection?.runId]);
  useEffect(() => {
    try {
      localStorage.setItem(OPENSPEC_AUTO_RUNBAR_COMPACT_STORAGE_KEY, appOpenSpecAutoRunbarCompact ? '1' : '0');
    } catch { /* ignore */ }
  }, [appOpenSpecAutoRunbarCompact]);
  const managedSharedSubSessionBaseStates = useMemo(() => {
    const states = new Map<string, SharedStateSummary>();
    if (!selectedServerId) return states;
    for (const sub of mergedSubSessions) {
      const directState = managedSharedStateByTarget.get(`subsession:${selectedServerId}:${sub.id}`)
        ?? managedSharedStateByTarget.get(`subsession:${selectedServerId}:${sub.sessionName}`);
      const parentState = sub.parentSession ? managedSharedSessionStateByName.get(sub.parentSession) : null;
      const state = directState ?? parentState ?? selectedServerSharedOutState;
      if (!state) continue;
      const withActiveDispatch = {
        ...state,
        activeDispatchId: sharedActiveDispatchIds.get(sub.sessionName) ?? null,
      };
      states.set(sub.id, withActiveDispatch);
      states.set(sub.sessionName, withActiveDispatch);
    }
    return states;
  }, [managedSharedSessionStateByName, managedSharedStateByTarget, mergedSubSessions, selectedServerId, selectedServerSharedOutState, sharedActiveDispatchIds]);

  const computeSharedSubSessionStates = useCallback((mode: 'connection' | 'navigation') => (
    buildSharedServerSubSessionStates({
      serverId: selectedServerId,
      isOwnedServer: Boolean(selectedServerId && (ownedServerIdsRef.current.has(selectedServerId) || companionServerIdsRef.current.has(selectedServerId))),
      activeTarget: selectedShareTarget,
      activeCoverageRole: selectedShareCoverageRole,
      authorizedScopedSubIds: scopedAuthorizedSubIds,
      sharedEntries,
      excludedEntryIds: deniedSharedEntryIds,
      subSessions: mergedSubSessions,
      baseStates: managedSharedSubSessionBaseStates,
      activeDispatchIds: sharedActiveDispatchIds,
      mode,
    })
  ), [deniedSharedEntryIds, managedSharedSubSessionBaseStates, mergedSubSessions, scopedAuthorizedSubIds, selectedServerId, selectedShareCoverageRole, selectedShareTarget, sharedActiveDispatchIds, sharedEntries]);

  const managedSharedSubSessionStateById = useMemo(
    () => computeSharedSubSessionStates('connection'),
    [computeSharedSubSessionStates],
  );
  const managedSharedSubSessionNavStateById = useMemo(
    () => computeSharedSubSessionStates('navigation'),
    [computeSharedSubSessionStates],
  );

  const resetServerScopedOverlaysAndTargets = useCallback((preservePendingNavForServerId?: string | null) => {
    askAnswerTrackerRef.current?.dispose();
    if (!preservePendingNavForServerId) {
      dismissedQuestionsRef.current.clear();
      blockingSuppressedQuestionsRef.current.clear();
      historyPendingKeysRef.current.clear();
      setDismissedQuestionsRev((rev) => rev + 1);
      notifiedAsyncQuestionsRef.current.clear();
      suppressedLiveAskKeysRef.current.clear();
    } else {
      historyPendingKeysRef.current.clear();
    }
    pendingQuestionAtMapRef.current.clear();
    pendingQuestionEventTsMapRef.current.clear();
    askQuestionMetaByKeyRef.current.clear();
    pendingNotificationClearsRef.current.clear();
    detectedModelsRef.current = new Map();
    subUsageBatcherRef.current?.cancel();
    activeSplitPairRef.current = null;
    (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
    setActiveSplitPairTaskId(null);
    setPendingQuestions([]);
    setAskAnswerFailure(null);
    setShareDialogTarget(null);
    setSettingsTarget(null);
    setCloneSessionTarget(null);
    setPreviewFileRequest(null);
    setPreviewFileCache({});
    setShowRepoPage(false);
    setRepoPanelTarget(null);
    setRepoFocusLatestAction(null);
    setShowCronManager(false);
    setShowCcPresetManager(false);
    setShowDiscussionsPage(false);
    setDiscussionInitialId(null);
    setDiscussionInitialTab('team');
    setShowSharedContextManagement(false);
    setSharedContextManagementProps({});
    setShowSharedContextDiagnostics(false);
    setSharedContextDiagnosticsProps({});
    setShowDesktopFileBrowser(false);
    setShowMobileFileBrowser(false);
    setDesktopFileBrowserMaximized(false);
    setShowDesktopLocalWebPreview(false);
    setLocalWebPreviewPort('');
    setLocalWebPreviewPath('/');
    setShowNewSession(false);
    setShowSubDialog(false);
    setPoolAddTarget(null);
    setShowDiscussionDialog(false);
    setAppOpenSpecAutoDetailsOpen(false);
    setRenameRequest(null);
    setRenameServerTarget(null);
    setDeleteTarget(null);
    setDaemonUpgradeConfirmTarget(null);
    clearAllIdleAlertTimers();
    setIdleAlerts(new Set());
    setIdleFlashTokens(new Map());
    setDetectedModels(new Map());
    setSubUsages(new Map());
    setP2pSessionNames(new Set());
    if (!preservePendingNavForServerId || pendingNavRef.current?.serverId !== preservePendingNavForServerId) {
      updatePendingNav(null);
      setPendingTaskQuote(null);
      clearPendingTaskPanelCollapse();
      setPendingTaskPanelCollapse(null);
    }
    setPendingPrefills({});
  }, [updatePendingNav]);

  const exitRevokedSharedServer = useCallback(() => {
    const returnTarget = sharedReturnServer && ownedServerIdsRef.current.has(sharedReturnServer.id)
      ? sharedReturnServer
      : null;
    const revokedServerId = selectedServerIdRef.current;
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);
    if (revokedServerId) {
      visitedSharedSessionsByServerRef.current.delete(revokedServerId);
      visitedSharedSubSessionsByServerRef.current.delete(revokedServerId);
    }
    setSharedReturnServer(null);
    setShowSharedReturnGuide(false);
    clearSharedTabRestoreMarker();
    if (returnTarget && switchToOwnedServerInAppRef.current) {
      switchToOwnedServerInAppRef.current(returnTarget.id, returnTarget.name);
      return;
    }
    resetServerScopedOverlaysAndTargets();
    openSubPersistenceSessionRef.current = null;
    openSubPersistenceServerRef.current = null;
    openSubIdsRef.current = new Set();
    setOpenSubIdsRaw(new Set());
    setRetainedOpenSubIds(new Set());
    setMaximizedSubIds(new Set());
    setSelectedShareTarget(null);
    setSelectedShareCoverageRole(null);
    setSelectedSharedEntryId(null);
    setManualDashboard(true);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_server_name');
    localStorage.removeItem('rcc_session');
    selectedServerIdRef.current = null;
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setSelectedServerId(null);
    setSelectedServerName(null);
    setSessions([]);
    setSessionsLoaded(false);
    setAuthoritativeMainCatalog(null);
    setSharedActiveDispatchIds(new Map());
    setDaemonStats(null);
    setDaemonOnline(false);
    setConnected(false);
    setConnecting(false);
    setLatencyMs(null);
    setActiveSession(null, { remember: false, keepSubWindows: true });
    cancelDowngradedFallbackRecovery();
    writeHashState(null, null, null);
  }, [cancelDowngradedFallbackRecovery, resetServerScopedOverlaysAndTargets, setActiveSession, sharedReturnServer]);

  const handleOpenSharedEntry = useCallback(async (
    entry: SharedEntrySummary,
    options?: {
      restoreFromHash?: boolean;
      preferredSessionName?: string | null;
      openSubSessionId?: string;
      openSubSessionLayout?: 'normal' | 'maximized';
      isFallbackRecovery?: boolean;
      fallbackEntry?: SharedEntrySummary | null;
      isDowngradedFallback?: boolean;
      isDowngradedRecoveryRetry?: boolean;
      recoveryEpoch?: number;
      attemptedEntryIds?: ReadonlySet<string>;
      source?: 'ui' | 'external' | 'startup';
    },
  ): Promise<SharedOpenResultStatus> => {
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    const source = options?.source ?? (options?.restoreFromHash ? 'startup' : 'ui');
    if (options?.isDowngradedRecoveryRetry && options?.recoveryEpoch !== sharedFallbackRecoveryEpochRef.current) {
      return 'superseded';
    }
    if (!options?.isDowngradedFallback && !options?.isDowngradedRecoveryRetry) {
      // Authoritative new navigation (explicit UI click, discovered external
      // route, or fallback recovery) supersedes any prior downgraded intent
      // before starting openSharedEntry so a subsequent discovery cannot abort it.
      cancelDowngradedFallbackRecovery();
    } else if (
      !options?.isDowngradedRecoveryRetry
      && downgradedFallbackShareRef.current
      && entry.serverId !== downgradedFallbackShareRef.current.serverId
    ) {
      cancelDowngradedFallbackRecovery();
    }
    const preferredSession = options?.preferredSessionName
      ?? (entry.target.kind === 'main' ? entry.target.sessionName : null);
    const subSessionId = entry.target.kind === 'subsession' ? entry.target.subSessionId : undefined;
    const openSubSessionId = options?.openSubSessionId;
    const openSubSessionLayout = options?.openSubSessionLayout ?? 'normal';

    const currentIntent = sharedOpenIntentRef.current;
    if (
      currentIntent !== null
      && currentIntent.entryId === entry.id
      && currentIntent.targetKind === entry.target.kind
      && currentIntent.preferredSessionName === preferredSession
      && currentIntent.subSessionId === subSessionId
      && currentIntent.openSubSessionId === openSubSessionId
      && currentIntent.openSubSessionLayout === openSubSessionLayout
    ) {
      return 'duplicate';
    }

    sharedOpenAbortRef.current?.abort();
    const abortController = new AbortController();
    sharedOpenAbortRef.current = abortController;
    const openGeneration = ++sharedOpenGenerationRef.current;

    if (source !== 'external') {
      externalRouteGenerationRef.current += 1;
      externalRouteInFlightKeyRef.current = null;
    }

    sharedOpenIntentRef.current = {
      generation: openGeneration,
      entryId: entry.id,
      targetKind: entry.target.kind,
      serverId: entry.serverId,
      preferredSessionName: preferredSession,
      subSessionId,
      openSubSessionId,
      openSubSessionLayout,
      source,
    };
    const returnServer = options?.restoreFromHash
      ? null
      : selectedShareTarget
      ? sharedReturnServer
      : selectedServerId
        ? {
            id: selectedServerId,
            name: resolvedSelectedServerName
              ?? servers.find((server) => server.id === selectedServerId)?.name
              ?? selectedServerId,
          }
        : null;
    setOpeningSharedEntryId(entry.id);
    setSharedEntriesError(null);
    try {
      const opened = await openSharedEntry(entry.target, {
        signal: abortController.signal,
        ...(entry.accountUserId ? { accountUserId: entry.accountUserId } : {}),
      });
      if (openGeneration !== sharedOpenGenerationRef.current) return 'superseded';
      const openedHeartbeat = typeof opened.server.lastHeartbeatAt === 'number'
        && Number.isFinite(opened.server.lastHeartbeatAt)
        && opened.server.lastHeartbeatAt > 0
        ? opened.server.lastHeartbeatAt
        : null;
      const openedObservedAt = typeof (opened.server as any).statusObservedAt === 'number'
        && Number.isFinite((opened.server as any).statusObservedAt)
        && (opened.server as any).statusObservedAt > 0
        ? (opened.server as any).statusObservedAt
        : null;
      const nextServer: ServerInfo = {
        id: opened.server.id,
        name: opened.server.name,
        ...(opened.server.remark ? { remark: opened.server.remark } : {}),
        status: opened.server.status ?? 'active',
        lastHeartbeatAt: openedHeartbeat,
        statusObservedAt: openedObservedAt,
        createdAt: Date.now(),
        ...(entry.accountUserId ? { accountUserId: entry.accountUserId } : {}),
        ...(entry.accountBadge ? { accountBadge: entry.accountBadge } : {}),
      };
      const mappedSessions: SessionInfo[] = opened.sessions.map((session) => {
        const parsed = parseMainSessionName(session.sessionName);
        return {
          name: session.sessionName,
          project: resolveSharedSessionProject(session.sessionName, session.title),
          role: parsed?.role ?? 'brain',
          agentType: session.agentType || 'unknown',
          state: session.state as SessionInfo['state'],
          label: session.title,
          supervisionMode: session.supervisionMode ?? null,
          sharedState: opened.target.kind === 'subsession'
            ? {
                // A parent main session returned alongside a `subsession` open is a
                // navigation/tree container only; it must NEVER inherit the
                // sub-session's participant controls.
                targetKind: 'subsession',
                effectiveRole: 'viewer',
                status: 'active',
                scopeLabel: entry.targetLabel,
                activeDispatchId: null,
              }
            : {
                targetKind: opened.target.kind,
                effectiveRole: opened.coverage.effectiveRole,
                status: 'active',
                scopeLabel: entry.targetLabel,
                activeDispatchId: session.activeDispatchId ?? null,
              },
        };
      });

      const openedDispatchIds = new Map<string, string>();
      for (const session of opened.sessions) {
        if (session.activeDispatchId) openedDispatchIds.set(session.sessionName, session.activeDispatchId);
      }
      for (const subSession of opened.subSessions) {
        if (subSession.activeDispatchId) openedDispatchIds.set(subSession.sessionName, subSession.activeDispatchId);
      }
      const leavingServerId = selectedServerIdRef.current;
      if (opened.server.id !== leavingServerId) {
        persistActiveSessionBeforeLeave(leavingServerId, activeSessionRef.current, selectedShareTargetRef.current);
        resetServerScopedOverlaysAndTargets();
        openSubPersistenceSessionRef.current = null;
        openSubPersistenceServerRef.current = null;
        openSubIdsRef.current = new Set();
        setOpenSubIdsRaw(new Set());
        setRetainedOpenSubIds(new Set());
        setMaximizedSubIds(new Set());
        chatScrollFnsRef.current.clear();
        subChatScrollFnsRef.current.clear();
        clearPendingMainChatScroll();
        clearPendingSubChatScroll();
        pendingServerSwitchScrollRef.current = opened.server.id;
        setDiscussions([]);
        setRepoContexts(new Map());
        setManagedSharesState({ serverId: null, loaded: false, shares: [] });
      }
      setSharedActiveDispatchIds(openedDispatchIds);

      ownedServerEpochRef.current += 1;
      wsAuthoritativeServerEpochRef.current = null;
      selectedShareTargetRef.current = opened.target;
      setSelectedShareTarget(opened.target);
      setSelectedShareCoverageRole(opened.coverage.effectiveRole);
      setAuthorizedScopedSubState({
        targetKey: shareTargetKey(opened.target),
        ids: new Set(opened.subSessions.map((sub) => sub.subSessionId)),
      });
      setSelectedSharedEntryId(entry.id);
      lastSharedEntryIdByServerRef.current.set(opened.server.id, entry.id);
      rememberSharedTab(entry);
      setManualDashboard(false);
      dashboardReturnWorkspaceRef.current = null;
      const openedScope = { serverId: opened.server.id, accountUserId: entry.accountUserId ?? null };
      setSelectedServerAccountScopeState(openedScope);
      setSelectedServerAccountScope(openedScope);
      selectedServerIdRef.current = opened.server.id;
      setSelectedServerId(opened.server.id);
      setSelectedServerName(opened.server.name);
      setServers((prev) => (
        prev.some((server) => server.id === nextServer.id)
          ? prev.map((server) => {
              if (server.id !== nextServer.id) return server;
              const isPrimaryOwned = ownedServerIdsRef.current.has(server.id);
              return {
                ...server,
                ...nextServer,
                ...(isPrimaryOwned
                  ? {
                      accountUserId: undefined,
                      accountBadge: server.accountBadge,
                    }
                  : {}),
                status: nextServer.status !== 'active' ? nextServer.status : (server.status ?? 'active'),
                lastHeartbeatAt: nextServer.lastHeartbeatAt ?? server.lastHeartbeatAt,
                statusObservedAt: nextServer.statusObservedAt ?? server.statusObservedAt,
              };
            })
          : [nextServer, ...prev]
      ));
      setServersLoaded(true);
      if (opened.target.kind !== 'server') {
        let serverCache = visitedSharedSessionsByServerRef.current.get(opened.server.id);
        if (!serverCache) {
          serverCache = new Map<string, SessionInfo>();
          visitedSharedSessionsByServerRef.current.set(opened.server.id, serverCache);
        }
        for (const session of mappedSessions) {
          serverCache.set(session.name, session);
        }
      }
      sessionsServerIdRef.current = opened.server.id;
      sessionsRef.current = mappedSessions;
      setSessions(mappedSessions);
      setSessionsLoaded(true);
      setAuthoritativeMainCatalog({ serverId: opened.server.id, complete: true, confirmedMainNames: null });
      hydrateSharedSubSessions(opened.server.id, opened.subSessions);

      const openedTarget = opened.target;
      const preferredSessionName = preferredSession;
      const rememberedSharedSession = openedTarget.kind === 'server'
        && !preferredSessionName
        && !options?.openSubSessionId
        ? readSharedServerSession(opened.server.id)
        : null;
      const matchedPreferred = Boolean(
        preferredSessionName
        && mappedSessions.some((session) => session.name === preferredSessionName),
      );
      const matchedRemembered = !matchedPreferred && Boolean(
        rememberedSharedSession
        && mappedSessions.some((session) => session.name === rememberedSharedSession && isNavigableMainSession(session)),
      );
      const orderedFallbackSharedSession = pickPreferredMainSession(
        mappedSessions,
        tabOrderRef.current,
        pinnedTabsRef.current,
        isNavigableMainSession,
      )?.name ?? null;
      const activeFromTarget = matchedPreferred
        ? preferredSessionName!
        : openedTarget.kind === 'main'
        ? openedTarget.sessionName
        : openedTarget.kind === 'subsession'
          ? (() => {
              const parentName = opened.subSessions.find((sub) => sub.subSessionId === openedTarget.subSessionId)?.parentSessionName ?? null;
              return parentName && mappedSessions.some((session) => session.name === parentName && isNavigableMainSession(session))
                ? parentName
                : orderedFallbackSharedSession;
            })()
          : matchedRemembered
            ? rememberedSharedSession!
            : orderedFallbackSharedSession;
      safeCriticalLocalStorageSetItem('rcc_server', opened.server.id, { preferredServerId: opened.server.id });
      safeCriticalLocalStorageSetItem('rcc_server_name', opened.server.name, { preferredServerId: opened.server.id });
      if (activeFromTarget) {
        safeLocalStorageSetItem('rcc_session', activeFromTarget);
      } else {
        localStorage.removeItem('rcc_session');
      }
      // Scoped `main`/`subsession` entries never use or mutate tab memory;
      // full `server`-kind shared entries restore their own `shared:<serverId>`
      // tab + per-tab sub-session windows without touching the owner's key.
      const shouldRestoreSharedSubWindows = openedTarget.kind === 'server' && !options?.openSubSessionId;
      const shouldRememberServerShare = openedTarget.kind === 'server' && (matchedPreferred || matchedRemembered);
      setActiveSession(activeFromTarget, {
        keepSubWindows: !shouldRestoreSharedSubWindows,
        remember: shouldRememberServerShare,
      });
      if (openedTarget.kind === 'server' && !shouldRememberServerShare && rememberedSharedSession && activeFromTarget) {
        fallbackRestoredSessionRef.current = { serverId: opened.server.id, sessionName: activeFromTarget };
      }
      if (openedTarget.kind === 'server' && matchedPreferred && activeFromTarget && rememberedSharedSession !== activeFromTarget) {
        writeSharedServerSession(opened.server.id, activeFromTarget);
      }
      if (openedTarget.kind === 'subsession') {
        const subIdToOpen = openedTarget.subSessionId;
        if (options?.openSubSessionLayout === 'maximized' && !isMobileRef.current) {
          unpinSubSessionPanel(subIdToOpen);
          setSubSessionMaximized(subIdToOpen, true);
        } else if (options?.openSubSessionLayout === 'normal') {
          clearSubSessionMaximized(subIdToOpen);
        }
        setOpenSubIds((prev) => (prev.has(subIdToOpen) ? prev : new Set([...prev, subIdToOpen])));
        bringSubToFront(subIdToOpen);
        scheduleSubChatScrollToBottom(subIdToOpen);
      } else if (options?.openSubSessionId) {
        const subIdToOpen = options.openSubSessionId;
        if (options.openSubSessionLayout === 'maximized' && !isMobileRef.current) {
          unpinSubSessionPanel(subIdToOpen);
          setSubSessionMaximized(subIdToOpen, true);
        } else if (options.openSubSessionLayout === 'normal') {
          clearSubSessionMaximized(subIdToOpen);
        }
        setOpenSubIds((prev) => (prev.has(subIdToOpen) ? prev : new Set([...prev, subIdToOpen])));
        bringSubToFront(subIdToOpen);
        scheduleSubChatScrollToBottom(subIdToOpen);
      }
      if (returnServer) {
        setSharedReturnServer(returnServer);
        setShowSharedReturnGuide(true);
      }
      closeMobileServerMenu();
      setMobileSidebarOpen(false);

      const nextRoute = {
        serverId: opened.server.id,
        sessionName: activeFromTarget,
        sharedEntryId: entry.id,
      };
      initialHashStateRef.current = nextRoute;
      sharedHashRestoreStartedRef.current = true;
      setSharedHashRestorePending(false);
      if (
        downgradedFallbackShareRef.current
        && downgradedFallbackShareRef.current.recoveryEpoch === options?.recoveryEpoch
      ) {
        if (opened.target.kind === 'server' || !options?.isDowngradedFallback) {
          downgradedFallbackShareRef.current = null;
        } else {
          downgradedFallbackShareRef.current.committed = true;
        }
      }
      writeHashState(nextRoute.serverId, nextRoute.sessionName, nextRoute.sharedEntryId);

      return 'opened';
    } catch (err) {
      if (openGeneration !== sharedOpenGenerationRef.current) return 'superseded';
      if (abortController.signal.aborted && !(err instanceof SharedOpenTimeoutError)) {
        return 'superseded';
      }
      setSharedEntriesError(formatSharedAccessError(err, trans));
      if (!isDefinitiveShareDenial(err)) {
        sharedOpenIntentRef.current = null;
        sharedOpenAbortRef.current = null;
        return 'denied';
      }
      const nextDenied = new Set(deniedSharedEntryIdsRef.current);
      nextDenied.add(entry.id);
      deniedSharedEntryIdsRef.current = nextDenied;
      setDeniedSharedEntryIds(nextDenied);
      if (entry.target.kind === 'main') {
        visitedSharedSessionsByServerRef.current.get(entry.serverId)?.delete(entry.target.sessionName);
      } else if (entry.target.kind === 'subsession') {
        visitedSharedSubSessionsByServerRef.current.get(entry.serverId)?.delete(entry.target.subSessionId);
      }
      if (lastSharedEntryIdByServerRef.current.get(entry.serverId) === entry.id) {
        lastSharedEntryIdByServerRef.current.delete(entry.serverId);
      }
      void refreshSharedEntries({ silent: true });

      const nextAttempted = new Set(options?.attemptedEntryIds ?? []);
      nextAttempted.add(entry.id);
      const fallbackBeforeServer = options?.fallbackEntry ?? null;
      const hasFallbackBeforeServer = Boolean(
        fallbackBeforeServer
        && fallbackBeforeServer.serverId === entry.serverId
        && !nextDenied.has(fallbackBeforeServer.id)
        && !nextAttempted.has(fallbackBeforeServer.id),
      );
      const shouldSwitchOffEntry = Boolean(
        hasFallbackBeforeServer
        || options?.isFallbackRecovery
        || selectedSharedEntryIdRef.current === entry.id
        || selectedServerIdRef.current !== entry.serverId,
      );
      if (shouldSwitchOffEntry) {
        const recoveryExcluded = new Set<string>([...nextDenied, ...nextAttempted]);
        const nextCandidate = hasFallbackBeforeServer
          ? fallbackBeforeServer!
          : resolvePreferredSharedEntryForServer(
              sharedEntriesRef.current,
              entry.serverId,
              null,
              null,
              recoveryExcluded,
            );
        if (nextCandidate) {
          if (openGeneration === sharedOpenGenerationRef.current) {
            sharedOpenIntentRef.current = null;
            sharedOpenAbortRef.current = null;
          }
          return handleOpenSharedEntry(nextCandidate, {
            restoreFromHash: options?.restoreFromHash,
            preferredSessionName: options?.preferredSessionName ?? preferredSession,
            openSubSessionId: options?.openSubSessionId,
            openSubSessionLayout: options?.openSubSessionLayout,
            isFallbackRecovery: true,
            fallbackEntry: null,
            attemptedEntryIds: nextAttempted,
            source: options?.source,
          });
        }
        if (selectedServerIdRef.current === entry.serverId) {
          exitRevokedSharedServer();
        }
      }
      return 'denied';
    } finally {
      if (openGeneration === sharedOpenGenerationRef.current) {
        sharedOpenIntentRef.current = null;
        sharedOpenAbortRef.current = null;
        setOpeningSharedEntryId(null);
      }
    }
  }, [bringSubToFront, clearPendingMainChatScroll, clearPendingSubChatScroll, clearSubSessionMaximized, exitRevokedSharedServer, hydrateSharedSubSessions, persistActiveSessionBeforeLeave, refreshSharedEntries, resetServerScopedOverlaysAndTargets, resolvedSelectedServerName, scheduleSubChatScrollToBottom, selectedServerId, selectedShareTarget, servers, setActiveSession, setOpenSubIds, setSubSessionMaximized, sharedReturnServer, trans, unpinSubSessionPanel]);
  handleOpenSharedEntryLatestRef.current = handleOpenSharedEntry;

  const openSharedServerEntryPreferringLast = useCallback((entry: SharedEntrySummary) => {
    const plan = resolvePreferredSharedEntryPlan(
      sharedEntriesRef.current,
      entry.serverId,
      lastSharedEntryIdByServerRef.current.get(entry.serverId) ?? null,
      entry,
      deniedSharedEntryIdsRef.current,
    );
    return handleOpenSharedEntry(plan?.entry ?? entry, {
      isFallbackRecovery: true,
      preferredSessionName: plan?.preferredSessionName,
      fallbackEntry: plan?.fallbackEntry,
    });
  }, [handleOpenSharedEntry]);

  useEffect(() => {
    if (!selectedServerId || ownedServerIdsRef.current.has(selectedServerId)) return;
    if (!sharedEntriesLoaded || !selectedShareTarget || !selectedSharedEntryId) return;
    if (!activeSharedEntryConfirmedRevoked) return;
    const recoveryExcluded = new Set<string>([...deniedSharedEntryIds, selectedSharedEntryId]);
    const plan = resolveRevokedSharedEntryRecoveryPlan({
      entries: sharedEntries,
      serverId: selectedServerId,
      activeTarget: selectedShareTarget,
      activeSessionName: activeSessionRef.current,
      preferredEntryId: lastSharedEntryIdByServerRef.current.get(selectedServerId) ?? null,
      excludedEntryIds: recoveryExcluded,
    });
    if (plan) {
      void handleOpenSharedEntry(plan.entry, {
        isFallbackRecovery: true,
        preferredSessionName: plan.preferredSessionName,
        fallbackEntry: plan.fallbackEntry,
      });
    } else {
      exitRevokedSharedServer();
    }
  }, [activeSharedEntryConfirmedRevoked, deniedSharedEntryIds, exitRevokedSharedServer, handleOpenSharedEntry, selectedServerId, selectedShareTarget, selectedSharedEntryId, sharedEntries, sharedEntriesLoaded]);

  useEffect(() => {
    if (initialAuthVerificationPending || !sharedHashRestorePending || !auth || !serversLoaded) return;
    if (sharedHashRestoreStartedRef.current) return;

    const initial = initialHashStateRef.current;
    const urlSharedEntryId = initial.sharedEntryId;
    const remembered = initialSharedTabRestoreRef.current?.serverId === initial.serverId
      ? initialSharedTabRestoreRef.current
      : null;
    if (!initial.serverId
      || selectedServerId !== initial.serverId
      || selectedShareTarget) {
      sharedHashRestoreStartedRef.current = true;
      setSharedHashRestorePending(false);
      return;
    }
    if (!urlSharedEntryId && !remembered && servers.some((server) => server.id === initial.serverId)) {
      sharedHashRestoreStartedRef.current = true;
      setSharedHashRestorePending(false);
      return;
    }
    if (!sharedEntriesLoaded) return;

    const rememberedEntry = remembered
      ? findRememberedSharedEntry(sharedEntries, remembered, deniedSharedEntryIds)
      : null;
    const plan = resolveHashSharedEntryPlan({
      entries: sharedEntries,
      serverId: initial.serverId,
      sessionName: initial.sessionName,
      sharedEntryId: urlSharedEntryId,
      rememberedEntry,
      excludedEntryIds: deniedSharedEntryIds,
    });
    const discoveredEntry = plan?.entry ?? null;
    if (!discoveredEntry && !urlSharedEntryId && sharedDiscoveryRetryPending) {
      return;
    }
    sharedHashRestoreStartedRef.current = true;
    // The shared inventory is navigation UI, not restore authority. It can be
    // temporarily empty during auth refresh/reconnect. For an explicit shared
    // URL, reconstruct the main/server target and let /api/shares/open perform
    // the authoritative coverage check instead of silently dropping home.
    const entry = discoveredEntry ?? sharedEntryFallbackFromHash(
      urlSharedEntryId,
      initial.serverId,
      initial.sessionName,
    );
    if (!entry) {
      if (remembered) clearSharedTabRestoreMarker();
      setSharedHashRestorePending(false);
      return;
    }

    const preferredSessionName = plan?.preferredSessionName ?? initial.sessionName;
    const isDowngradedFallback = !discoveredEntry && entry.target.kind !== 'server';
    const recoveryEpoch = isDowngradedFallback ? ++sharedFallbackRecoveryEpochRef.current : undefined;
    if (isDowngradedFallback && recoveryEpoch !== undefined) {
      downgradedFallbackShareRef.current = {
        entryId: entry.id,
        serverId: entry.serverId,
        requestedSessionName: preferredSessionName,
        committed: false,
        recoveryEpoch,
        lastAttemptedDiscoverySeq: sharedEntriesSuccessSeqRef.current,
      };
    }

    void handleOpenSharedEntry(entry, {
      restoreFromHash: true,
      preferredSessionName,
      fallbackEntry: plan?.fallbackEntry ?? null,
      isDowngradedFallback,
      recoveryEpoch,
      source: 'startup',
    }).then((result) => {
      if (result === 'opened' || !urlSharedEntryId) {
        setSharedHashRestorePending(false);
      }
    });
  }, [
    auth,
    deniedSharedEntryIds,
    handleOpenSharedEntry,
    initialAuthVerificationPending,
    selectedServerId,
    selectedShareTarget,
    servers,
    serversLoaded,
    sharedDiscoveryRetryPending,
    sharedEntries,
    sharedEntriesLoaded,
    sharedHashRestorePending,
  ]);

  useEffect(() => {
    const downgraded = downgradedFallbackShareRef.current;
    if (!downgraded) return;
    if (downgraded.recoveryEpoch !== sharedFallbackRecoveryEpochRef.current) {
      downgradedFallbackShareRef.current = null;
      return;
    }
    if (sharedEntriesSuccessSeq <= downgraded.lastAttemptedDiscoverySeq) return;
    if (selectedServerId !== downgraded.serverId) {
      cancelDowngradedFallbackRecovery();
      return;
    }
    if (selectedShareTarget?.kind === 'server') {
      cancelDowngradedFallbackRecovery();
      return;
    }
    if (
      (sharedOpenAbortRef.current && !sharedOpenAbortRef.current.signal.aborted)
      || openingSharedEntryId !== null
    ) {
      return;
    }
    const serverRoleMeetsActive = (candidate: SharedEntrySummary): boolean => (
      !selectedShareCoverageRole || shareRoleRank(candidate.role) >= shareRoleRank(selectedShareCoverageRole)
    );
    const upgraded = (downgraded.committed && selectedShareTarget?.kind === 'main')
      ? (
          sharedEntries.find((candidate) => (
            candidate.status === 'active'
            && candidate.serverId === downgraded.serverId
            && candidate.target.kind === 'server'
            && candidate.id === downgraded.entryId
            && !deniedSharedEntryIds.has(candidate.id)
            && serverRoleMeetsActive(candidate)
          )) ?? sharedEntries.find((candidate) => (
            candidate.status === 'active'
            && candidate.serverId === downgraded.serverId
            && candidate.target.kind === 'server'
            && !deniedSharedEntryIds.has(candidate.id)
            && serverRoleMeetsActive(candidate)
          )) ?? null
        )
      : (
          sharedEntries.find((candidate) => (
            candidate.status === 'active'
            && candidate.serverId === downgraded.serverId
            && candidate.target.kind === 'server'
            && candidate.id === downgraded.entryId
            && !deniedSharedEntryIds.has(candidate.id)
          )) ?? sharedEntries.find((candidate) => (
            candidate.status === 'active'
            && candidate.serverId === downgraded.serverId
            && candidate.target.kind === 'server'
            && !deniedSharedEntryIds.has(candidate.id)
          )) ?? sharedEntries.find((candidate) => (
            candidate.status === 'active'
            && candidate.serverId === downgraded.serverId
            && candidate.id === downgraded.entryId
            && !deniedSharedEntryIds.has(candidate.id)
          )) ?? null
        );
    if (!upgraded) return;
    downgraded.lastAttemptedDiscoverySeq = sharedEntriesSuccessSeq;
    const preferredSessionName = downgraded.committed
      ? (activeSessionRef.current ?? downgraded.requestedSessionName)
      : downgraded.requestedSessionName;
    void handleOpenSharedEntry(upgraded, {
      restoreFromHash: true,
      preferredSessionName,
      isDowngradedFallback: upgraded.target.kind !== 'server',
      isDowngradedRecoveryRetry: true,
      recoveryEpoch: downgraded.recoveryEpoch,
      source: 'startup',
    });
  }, [
    cancelDowngradedFallbackRecovery,
    deniedSharedEntryIds,
    handleOpenSharedEntry,
    openingSharedEntryId,
    selectedServerId,
    selectedShareCoverageRole,
    selectedShareTarget,
    sharedEntries,
    sharedEntriesSuccessSeq,
  ]);

  const closeSubSessionAndClearMaximized = useCallback((id: string) => {
    clearSubSessionMaximized(id);
    // Manual user close: remove this sub-session from any in-memory open/maximized incognito window state.
    if (selectedServerId) {
      for (const [key, ids] of incognitoOpenSubWindowsRef.current) {
        if (key.startsWith(`${selectedServerId}:`)) {
          ids.delete(id);
          if (ids.size === 0) incognitoOpenSubWindowsRef.current.delete(key);
        }
      }
      for (const [key, ids] of incognitoMaximizedSubWindowsRef.current) {
        if (key.startsWith(`${selectedServerId}:`)) {
          ids.delete(id);
          if (ids.size === 0) incognitoMaximizedSubWindowsRef.current.delete(key);
        }
      }
    }
    setOpenSubIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    removeDesktopWindow(DESKTOP_WINDOW_IDS.subSession(id));
    if (activeSplitPairRef.current && (activeSplitPairRef.current.executorSubId === id || activeSplitPairRef.current.auditorSubId === id)) {
      activeSplitPairRef.current = null;
      setActiveSplitPairTaskId(null);
      (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
      window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: null } }));
    }
    closeSubSession(id);
  }, [clearSubSessionMaximized, closeSubSession, removeDesktopWindow, selectedServerId, setOpenSubIds]);

  const defaultShellPref = usePref<string>(PREF_KEY_DEFAULT_SHELL, { parse: parseString });
  // Weekly (7d) quota opt-in (per-user pref → all servers). Tell the daemon
  // whether the user authorized reading the local Claude token; re-sent on
  // (re)connect and server switch so every server honors the single pref.
  const weeklyQuotaOptIn = usePref<boolean>(CLAUDE_WEEKLY_QUOTA_PREF_KEY, { parse: parseBooleanish });
  useEffect(() => {
    // Wait for the pref to load — sending `false` during the unloaded phase
    // would make the daemon drop its cached/persisted quota on every page load
    // (and re-fetch), which is a big part of the "quota flickers" symptom.
    if (!connected || !weeklyQuotaOptIn.loaded) return;
    wsRef.current?.setClaudeWeeklyQuotaOptIn(weeklyQuotaOptIn.value === true);
  }, [connected, weeklyQuotaOptIn.loaded, weeklyQuotaOptIn.value, selectedServerId]);

  // AGY banked quota resets Keychain/credential opt-in (per-user pref → live owner daemon).
  const agyBankedResetsOptIn = usePref<boolean>(AGY_BANKED_RESETS_PREF_KEY, { parse: parseBooleanish });
  useEffect(() => {
    if (!connected || !daemonOnline || !agyBankedResetsOptIn.loaded) return;
    wsRef.current?.setAgyBankedResetsOptIn?.(agyBankedResetsOptIn.value === true);
  }, [connected, daemonOnline, agyBankedResetsOptIn.loaded, agyBankedResetsOptIn.value, selectedServerId]);
  const subSessionParentSignature = useMemo(
    () => p2pSubSessionParentSignature(subSessions),
    [subSessions],
  );
  const activeRootSession = useMemo(() => {
    return resolveP2pRootSession(activeSession, subSessions);
  // Depend on the session→parent projection, not the full subSessions array
  // reference, so unrelated sub-session metadata churn does not change the
  // preference subscription key.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession, subSessionParentSignature]);
  const visibleSubSessionNames = useMemo(
    () => visibleSubSessions.map((sub) => sub.sessionName),
    [visibleSubSessions],
  );
  const p2pDiscussionScopeSubSessionNames = useMemo(() => {
    if (!activeRootSession) return visibleSubSessionNames;
    const names = new Set(visibleSubSessionNames);
    for (const sub of subSessions) {
      if (sub.parentSession === activeRootSession || sub.sessionName === activeSession) {
        names.add(sub.sessionName);
      }
    }
    return [...names];
  }, [activeRootSession, activeSession, subSessions, visibleSubSessionNames]);
  const p2pRouteResyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const scopeSession = activeSession ?? activeRootSession ?? null;
    const key = `${selectedServerId ?? ''}:${scopeSession ?? ''}`;
    const ws = wsRef.current;
    if (!auth || !selectedServerId || sharedHashRestorePending) {
      p2pRouteResyncKeyRef.current = key;
      return;
    }
    if (!connected || !ws?.connected) return;
    const previousKey = p2pRouteResyncKeyRef.current;
    p2pRouteResyncKeyRef.current = key;
    if (!previousKey || previousKey === key) return;
    const scope = scopeSession ? { sessionName: scopeSession } : undefined;
    ws.p2pListDiscussions(scope);
    requestP2pStatusWithCachedRunConfirmation(ws, scope);
  }, [
    activeRootSession,
    activeSession,
    auth,
    connected,
    requestP2pStatusWithCachedRunConfirmation,
    selectedServerId,
    sharedHashRestorePending,
  ]);
  const p2pConfigPref = usePref(
    activeRootSession ? p2pSessionConfigPrefKey(activeRootSession, selectedServerId) : null,
    {
      legacyKey: activeRootSession ? p2pSessionConfigLegacyPrefKeys(activeRootSession) : undefined,
      parse: parseP2pSavedConfig,
      serialize: serializeP2pSavedConfig,
    },
  );

  // ── Unread counts (sidebar session tree badges) ────────────────────────────
  const sessionNames = useMemo(() => sessions.map((s) => s.name), [sessions]);
  const unreadCounts = useUnreadCounts(sessionNames, activeSession, wsRef.current, selectedServerId);

  // Auto-create a shell sub-session when switching to a session with none.
  // Require both server-scoped state and an authoritative fresh sub-session load
  // (never cached/stale/unhydrated state), and track per-(serverId, activeSession)
  // handled + in-flight keys to prevent duplicate bootstrap creation. Only mark
  // a session handled once shells exist or createSubSession settles without a
  // retryable failure; retryable errors (e.g. 503 while daemon/bridge is down)
  // schedule bounded retries and recover immediately on DAEMON_MSG.RECONNECTED.
  const prevActiveSessionRef = useRef<string | null>(null);
  const inFlightAutoShellKeysRef = useRef<Set<string>>(new Set());
  const currentAutoShellKey = !selectedShareTarget && selectedServerId && activeSession
    ? `${selectedServerId}\0${activeSession}`
    : null;
  const activeAutoShellKeyRef = useRef<string | null>(currentAutoShellKey);
  const pendingAutoShellRetryRef = useRef<{
    key: string;
    attempts: number;
    waiting: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const [autoShellRetryTick, setAutoShellRetryTick] = useState(0);

  useEffect(() => {
    activeAutoShellKeyRef.current = currentAutoShellKey;
    if (
      pendingAutoShellRetryRef.current
      && (pendingAutoShellRetryRef.current.key !== currentAutoShellKey || !connected)
    ) {
      if (pendingAutoShellRetryRef.current.timer) {
        clearTimeout(pendingAutoShellRetryRef.current.timer);
      }
      pendingAutoShellRetryRef.current = null;
    }
  }, [currentAutoShellKey, connected]);

  useEffect(() => () => {
    if (pendingAutoShellRetryRef.current?.timer) {
      clearTimeout(pendingAutoShellRetryRef.current.timer);
    }
    pendingAutoShellRetryRef.current = null;
  }, []);

  useEffect(() => {
    if (!currentAutoShellKey) return;
    if (!connected || !subSessionsScopedToServer || !subSessionsAuthoritativelyLoaded) return;
    if (!defaultShellPref.loaded) return;
    const autoShellKey = currentAutoShellKey;
    if (visibleSubSessions.length > 0) {
      prevActiveSessionRef.current = autoShellKey;
      if (pendingAutoShellRetryRef.current?.key === autoShellKey) {
        if (pendingAutoShellRetryRef.current.timer) {
          clearTimeout(pendingAutoShellRetryRef.current.timer);
        }
        pendingAutoShellRetryRef.current = null;
      }
      return;
    }
    if (prevActiveSessionRef.current === autoShellKey || inFlightAutoShellKeysRef.current.has(autoShellKey)) return;
    if (pendingAutoShellRetryRef.current?.key === autoShellKey && pendingAutoShellRetryRef.current.waiting) return;
    inFlightAutoShellKeysRef.current.add(autoShellKey);
    const shell = defaultShellPref.value || '/bin/bash';
    void Promise.resolve(
      createSubSession('shell', shell, undefined, undefined, { autoBootstrap: true, rethrowRetryable: true }),
    ).then(
      () => {
        if (activeAutoShellKeyRef.current === autoShellKey) {
          prevActiveSessionRef.current = autoShellKey;
        }
        if (pendingAutoShellRetryRef.current?.key === autoShellKey) {
          if (pendingAutoShellRetryRef.current.timer) {
            clearTimeout(pendingAutoShellRetryRef.current.timer);
          }
          pendingAutoShellRetryRef.current = null;
        }
      },
      () => {
        if (activeAutoShellKeyRef.current !== autoShellKey || prevActiveSessionRef.current === autoShellKey) return;
        const prevAttempts = pendingAutoShellRetryRef.current?.key === autoShellKey
          ? pendingAutoShellRetryRef.current.attempts
          : 0;
        const retryDelaysMs = [1000, 2000, 4000];
        if (prevAttempts < retryDelaysMs.length) {
          const nextAttempts = prevAttempts + 1;
          const delayMs = retryDelaysMs[prevAttempts]!;
          const timer = setTimeout(() => {
            if (
              pendingAutoShellRetryRef.current?.key !== autoShellKey
              || activeAutoShellKeyRef.current !== autoShellKey
            ) {
              return;
            }
            pendingAutoShellRetryRef.current.timer = null;
            pendingAutoShellRetryRef.current.waiting = false;
            setAutoShellRetryTick((t) => t + 1);
          }, delayMs);
          pendingAutoShellRetryRef.current = {
            key: autoShellKey,
            attempts: nextAttempts,
            waiting: true,
            timer,
          };
        } else {
          pendingAutoShellRetryRef.current = {
            key: autoShellKey,
            attempts: prevAttempts,
            waiting: true,
            timer: null,
          };
        }
      },
    ).finally(() => {
      inFlightAutoShellKeysRef.current.delete(autoShellKey);
    });
  }, [currentAutoShellKey, connected, subSessionsScopedToServer, subSessionsAuthoritativelyLoaded, visibleSubSessions.length, createSubSession, defaultShellPref.loaded, defaultShellPref.value, autoShellRetryTick]);

  // Load P2P config — determine which sessions are enabled for P2P tagging
  useEffect(() => {
    if (!activeRootSession || !p2pConfigPref.value?.sessions) { setP2pSessionNames(new Set()); return; }
    const names = new Set<string>();
    for (const [name, entry] of Object.entries(p2pConfigPref.value.sessions)) {
      if (!isP2pMemberEligibleSession(name, { scopeSession: activeRootSession })) continue;
      if (entry.enabled && entry.mode !== 'skip') names.add(name);
    }
    setP2pSessionNames(names);
  }, [activeRootSession, p2pConfigPref.value]);

  const diffApplyersRef = useRef(new TerminalDiffRegistry());
  const historyApplyersRef = useRef<Map<string, (content: string) => void>>(new Map());
  // Per-session input refs (chat input element in SessionPane) — used by global keyboard handler
  const inputRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());
  const hasBlockingComposerOverlayRef = useRef(false);
  const hasBlockingNavigationOverlayRef = useRef(false);
  const termFocusFnsRef = useRef<Map<string, () => void>>(new Map());
  const termFitFnsRef = useRef<Map<string, () => void>>(new Map());
  const termScrollFnsRef = useRef<Map<string, () => void>>(new Map());
  // subSessionsRef itself is declared earlier (forward-declared before
  // bringSubToFront so the callback can close over it). Just sync each render.
  subSessionsRef.current = subSessions;

  const upsertAskQuestionMeta = useCallback((
    sessionName: string,
    toolUseId: string,
    eventId: string | undefined,
    nonBlocking: boolean,
    eventTs: number | undefined,
    askedAt: number,
    options?: {
      askKind?: 'native' | 'mcp' | 'mcp_fallback';
      sawPostAskIdle?: boolean;
      waitMs?: number;
    },
  ) => {
    if (!sessionName || !hasPendingQuestionIdentity(toolUseId, eventId)) return;
    const cardKey = getPendingQuestionKey(sessionName, toolUseId, eventId);
    const map = askQuestionMetaByKeyRef.current;
    const prev = map.get(cardKey);
    const resolvedEventTs = typeof eventTs === 'number' && Number.isFinite(eventTs)
      ? eventTs
      : prev?.eventTs;
    const resolvedAskedAt = prev?.askedAt ?? askedAt;
    const resolvedAskKind = options?.askKind ?? prev?.askKind ?? 'native';
    const resolvedSawPostAskIdle = nonBlocking ? false : (options?.sawPostAskIdle ?? prev?.sawPostAskIdle ?? false);
    const resolvedWaitMs = options?.waitMs ?? prev?.waitMs;
    if (!nonBlocking) {
      for (const [existingKey, existingMeta] of map) {
        if (existingKey !== cardKey && existingMeta.sessionName === sessionName && !existingMeta.nonBlocking) {
          map.delete(existingKey);
        }
      }
    }
    map.delete(cardKey);
    map.set(cardKey, {
      sessionName,
      toolUseId,
      ...(eventId ? { eventId } : {}),
      nonBlocking,
      askKind: resolvedAskKind,
      ...(resolvedSawPostAskIdle ? { sawPostAskIdle: true } : {}),
      ...(typeof resolvedWaitMs === 'number' ? { waitMs: resolvedWaitMs } : {}),
      ...(resolvedEventTs !== undefined ? { eventTs: resolvedEventTs } : {}),
      askedAt: resolvedAskedAt,
    });
    while (map.size > 512) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }, []);

  const recordQuestionClosures = useCallback((
    sessionName: string,
    keys: ReadonlyArray<string>,
    disposition: AskQuestionDisposition,
    deferRevUpdate = false,
  ): { map: ReadonlyMap<string, AskQuestionDisposition> | undefined; changed: boolean } => {
    const serverId = selectedServerIdRef.current ?? '';
    const scope = buildAskQuestionDismissScope(activeAskAccountUserIdRef.current, serverId);
    const isIncognito = Boolean(serverId && isIncognitoTimelineSession(serverId, sessionName))
      || subSessionsRef.current.some((s) => s.sessionName === sessionName && s.incognito === true)
      || sessionsRef.current.some((s) => s.name === sessionName && s.incognito === true);
    const base = getDismissedQuestionsForServer(serverId);
    let workingMap = base;
    let changed = false;
    for (const key of keys) {
      if (!key) continue;
      const previous = workingMap?.get(key);
      if (previous === disposition || previous === 'answered') continue;
      if (previous === 'inline_dismissed' && disposition === 'dismissed') continue;
      if (!changed) workingMap = new Map(workingMap);
      (workingMap as Map<string, AskQuestionDisposition>).set(key, disposition);
      if (scope && !isIncognito) {
        persistAskQuestionDismissal(scope, key, disposition);
      }
      changed = true;
    }
    if (changed) {
      if (scope && workingMap) {
        dismissedQuestionsRef.current.set(scope, workingMap);
      }
      if (deferRevUpdate) {
        queueMicrotask(() => setDismissedQuestionsRev((rev) => rev + 1));
      } else {
        setDismissedQuestionsRev((rev) => rev + 1);
      }
    }
    return { map: workingMap, changed };
  }, [getDismissedQuestionsForServer]);

  const recordBlockingSuppressions = useCallback((
    sessionName: string,
    keys: ReadonlyArray<string>,
  ): void => {
    const serverId = selectedServerIdRef.current ?? '';
    const scope = buildAskQuestionDismissScope(activeAskAccountUserIdRef.current, serverId);
    if (!scope) return;
    const isIncognito = Boolean(serverId && isIncognitoTimelineSession(serverId, sessionName))
      || subSessionsRef.current.some((s) => s.sessionName === sessionName && s.incognito === true)
      || sessionsRef.current.some((s) => s.name === sessionName && s.incognito === true);
    let set = blockingSuppressedQuestionsRef.current.get(scope);
    if (!set) {
      set = loadPersistedBlockingAskSuppressions(scope);
      blockingSuppressedQuestionsRef.current.set(scope, set);
    }
    for (const key of keys) {
      if (!key || set.has(key)) continue;
      set.add(key);
      if (!isIncognito) {
        persistBlockingAskSuppression(scope, key);
      }
    }
  }, []);

  const clearBlockingSuppression = useCallback((
    serverId: string | null | undefined,
    cardKey: string,
  ): void => {
    const scope = buildAskQuestionDismissScope(activeAskAccountUserIdRef.current, serverId);
    if (!scope || !cardKey) return;
    const set = blockingSuppressedQuestionsRef.current.get(scope);
    set?.delete(cardKey);
    removePersistedBlockingAskSuppression(scope, cardKey);
  }, []);

  const dismissPendingQuestionCard = useCallback((
    sessionName: string,
    toolUseId: string,
    eventId?: string,
    disposition: AskQuestionDisposition = 'dismissed',
    options?: { skipNativeNotificationCleanup?: boolean },
  ) => {
    const trimmedToolUseId = toolUseId.trim();
    const activeServerId = selectedServerIdRef.current;
    if (disposition === 'answered') {
      if (options?.skipNativeNotificationCleanup) {
        if (activeServerId && sessionName && trimmedToolUseId) {
          const pendingKey = JSON.stringify([activeServerId, sessionName, trimmedToolUseId]);
          pendingNotificationClearsRef.current.delete(pendingKey);
          pendingNotificationClearsRef.current.set(pendingKey, {
            serverId: activeServerId,
            sessionName,
            toolUseId: trimmedToolUseId,
          });
          if (pendingNotificationClearsRef.current.size > 256) {
            const oldestKey = pendingNotificationClearsRef.current.keys().next().value;
            if (oldestKey !== undefined) pendingNotificationClearsRef.current.delete(oldestKey);
          }
        }
      } else {
        if (activeServerId && sessionName && trimmedToolUseId) {
          pendingNotificationClearsRef.current.delete(JSON.stringify([activeServerId, sessionName, trimmedToolUseId]));
        }
        void clearDeliveredAskQuestionNotifications({
          serverId: activeServerId,
          session: sessionName,
          ...(trimmedToolUseId ? { toolUseId: trimmedToolUseId } : {}),
        });
      }
    }
    const rememberDismissal = (key: string, deferRev = false) =>
      recordQuestionClosures(sessionName, [key], disposition, deferRev).changed;
    if (hasPendingQuestionIdentity(toolUseId, eventId)) {
      const cardKey = getPendingQuestionKey(sessionName, toolUseId, eventId);
      const newlyDismissed = rememberDismissal(cardKey);
      historyPendingKeysRef.current.delete(cardKey);
      pendingQuestionAtMapRef.current.delete(cardKey);
      pendingQuestionEventTsMapRef.current.delete(cardKey);
      askQuestionMetaByKeyRef.current.delete(cardKey);
      setPendingQuestions((prev) => {
        const next = prev.filter((p) => getPendingQuestionKey(p.sessionName, p.toolUseId, p.eventId) !== cardKey);
        // The inline dock may be open without an entry in the dialog deck.
        return newlyDismissed || next.length !== prev.length ? next : prev;
      });
      return;
    }
    // Empty toolUseId without an eventId (e.g. inline answer / cross-device echo):
    // close open empty-ID cards for this session and dismiss each card by its own eventId
    // so subsequent empty-toolUseId prompts with new eventIds remain allowed.
    for (const [metaKey, meta] of askQuestionMetaByKeyRef.current) {
      if (meta.sessionName === sessionName && meta.toolUseId.trim().length === 0) {
        askQuestionMetaByKeyRef.current.delete(metaKey);
      }
    }
    setPendingQuestions((prev) => {
      let changed = false;
      const next: PendingQuestion[] = [];
      for (const pq of prev) {
        if (pq.sessionName === sessionName && pq.toolUseId.trim().length === 0) {
          changed = true;
          const pqKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
          if (hasPendingQuestionIdentity(pq.toolUseId, pq.eventId)) {
            rememberDismissal(pqKey, true);
          }
          historyPendingKeysRef.current.delete(pqKey);
          pendingQuestionAtMapRef.current.delete(pqKey);
          pendingQuestionEventTsMapRef.current.delete(pqKey);
          askQuestionMetaByKeyRef.current.delete(pqKey);
        } else {
          next.push(pq);
        }
      }
      return changed ? next : prev;
    });
  }, [recordQuestionClosures]);

  const submitAskQuestionAnswer = useCallback((sessionName: string, toolUseId: string, answer: string, eventId?: string): boolean => {
    const ws = wsRef.current;
    const sent = ws?.askAnswer(
      sessionName,
      answer,
      { toolUseId },
    );
    if (!ws || (sent && !sent.ok)) {
      // Nothing left the browser: keep the card (and the user's
      // selections) open instead of dismissing it as if answered.
      const toastId = Date.now() + Math.random();
      setToasts((prev) => [...prev, {
        id: toastId,
        kind: 'notification',
        title: trans(sent && !sent.ok && sent.reason === 'too_large' ? 'askQuestion.answerTooLarge' : 'askQuestion.answerNotSent'),
      }]);
      setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== toastId)), 8000);
      return false;
    }
    if (sent?.commandId) {
      askAnswerTrackerRef.current?.track({
        commandId: sent.commandId,
        serverId: selectedServerIdRef.current ?? undefined,
        sessionName,
        toolUseId,
        answer,
      });
    }
    // Keep optimistic local card dismissal while deferring native notification
    // cleanup until accepted ACK, authoritative user.message, or tool.result.
    dismissPendingQuestionCard(sessionName, toolUseId, eventId, 'answered', { skipNativeNotificationCleanup: true });
    return true;
  }, [dismissPendingQuestionCard]);

  // Re-surface still-pending questions in the DEDICATED dialog from timeline
  // history — `pendingQuestions` is otherwise only set from live WS events, so a
  // question received via push (or after a reload / on another device) would be
  // lost. A session view calls this with the trailing ask.question it finds.
  // Only surfaces one that isn't already showing for that session, hasn't been
  // answered/dismissed, and isn't already visible inline in the active session's chat timeline.
  const surfaceAskQuestionFromHistory = useCallback((sessionName: string, q: TrailingAskQuestion | null) => {
    if (!q) {
      setPendingQuestions((prev) => {
        const next = prev.filter((pq) => {
          if (pq.sessionName !== sessionName || pq.nonBlocking) return true;
          const pqKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
          if (!historyPendingKeysRef.current.has(pqKey)) return true;
          historyPendingKeysRef.current.delete(pqKey);
          pendingQuestionAtMapRef.current.delete(pqKey);
          pendingQuestionEventTsMapRef.current.delete(pqKey);
          return false;
        });
        return next.length === prev.length ? prev : next;
      });
      return;
    }
    if (typeof q.toolUseId !== 'string') return;
    const eventId = typeof q.eventId === 'string' && q.eventId.trim().length > 0 ? q.eventId.trim() : undefined;
    const cardKey = getPendingQuestionKey(sessionName, q.toolUseId, eventId);
    if (getDismissedQuestionsForServer(selectedServerIdRef.current)?.has(cardKey)) return;
    if (isLiveSuppressedAskKey(selectedServerIdRef.current, sessionName, q.toolUseId, eventId)) return;
    if (isAskQuestionSessionVisible(sessionName, askQuestionUiStateRef.current)) return;
    setPendingQuestions((prev) => {
      if (prev.some((p) => (!q.nonBlocking && !p.nonBlocking && p.sessionName === sessionName) || getPendingQuestionKey(p.sessionName, p.toolUseId, p.eventId) === cardKey)) {
        return prev; // this session already has an active question showing — don't override
      }
      pendingQuestionAtMapRef.current.set(cardKey, Date.now());
      historyPendingKeysRef.current.add(cardKey);
      return [
        ...prev,
        {
          sessionName,
          toolUseId: q.toolUseId,
          ...(eventId ? { eventId } : {}),
          questions: normalizeAskQuestionsPayload(q.questions),
          ...(typeof q.waitMs === 'number' ? { waitMs: q.waitMs } : {}),
          ...(q.nonBlocking ? { nonBlocking: true } : {}),
        },
      ];
    });
  }, [getDismissedQuestionsForServer]);

  const reconcilePendingQuestionsFromHistory = useCallback((sessionName: string, snapshot: HistoryAskQuestionSnapshot) => {
    const desiredList = [
      ...(snapshot.trailing ? [snapshot.trailing] : []),
      ...snapshot.asyncQuestions,
    ];
    const desiredByKey = new Map<string, TrailingAskQuestion>();
    for (const q of desiredList) {
      if (typeof q.toolUseId !== 'string') continue;
      const eventId = typeof q.eventId === 'string' && q.eventId.trim().length > 0 ? q.eventId.trim() : undefined;
      const cardKey = getPendingQuestionKey(sessionName, q.toolUseId, eventId);
      const existing = desiredByKey.get(cardKey);
      if (!existing || (!existing.nonBlocking && q.nonBlocking)) {
        desiredByKey.set(cardKey, q);
      }
    }
    const answeredToolIds = snapshot.answeredToolIds;
    const completedToolIds = snapshot.completedToolIds;
    const latestHumanTerminalTs = snapshot.latestHumanTerminalTs ?? null;
    const latestAssistantTerminalTs = snapshot.latestAssistantTerminalTs ?? null;

    // Persist explicit historical answers into scoped closure storage outside the
    // state updater so stale caches loaded later never re-pop answered questions.
    let dismissedMap = getDismissedQuestionsForServer(selectedServerIdRef.current);
    if (answeredToolIds && answeredToolIds.size > 0) {
      const keysToRecord: string[] = [];
      const newlyAnsweredIds: string[] = [];
      for (const answeredId of answeredToolIds) {
        if (!answeredId) continue;
        const key = getPendingQuestionKey(sessionName, answeredId);
        if (dismissedMap?.get(key) !== 'answered') {
          newlyAnsweredIds.push(answeredId);
        }
        keysToRecord.push(key);
        askQuestionMetaByKeyRef.current.delete(key);
        if (selectedServerIdRef.current && pendingNotificationClearsRef.current.delete(JSON.stringify([selectedServerIdRef.current, sessionName, answeredId]))) {
          newlyAnsweredIds.push(answeredId);
        }
      }
      if (keysToRecord.length > 0) {
        dismissedMap = recordQuestionClosures(sessionName, keysToRecord, 'answered').map;
        for (const answeredId of newlyAnsweredIds) {
          void clearDeliveredAskQuestionNotifications({
            serverId: selectedServerIdRef.current,
            session: sessionName,
            toolUseId: answeredId,
          });
        }
      }
    }
    if (completedToolIds && completedToolIds.size > 0 && selectedServerIdRef.current) {
      for (const completedId of completedToolIds) {
        if (!completedId) continue;
        const pendingKey = JSON.stringify([selectedServerIdRef.current, sessionName, completedId]);
        if (pendingNotificationClearsRef.current.delete(pendingKey)) {
          void clearDeliveredAskQuestionNotifications({
            serverId: selectedServerIdRef.current,
            session: sessionName,
            toolUseId: completedId,
          });
        }
      }
    }
    const blockingSuppressedSet = getBlockingSuppressedForServer(selectedServerIdRef.current);
    const asyncToolIds = new Set(
      snapshot.asyncQuestions.map((q) => q.toolUseId.trim()).filter(Boolean),
    );
    const nowReconcile = Date.now();
    const latestIdleTs = snapshot.latestIdleTs ?? null;
    for (const [cardKey, q] of desiredByKey) {
      if (dismissedMap?.has(cardKey)) continue;
      if (q.nonBlocking) {
        clearBlockingSuppression(selectedServerIdRef.current, cardKey);
      } else if (blockingSuppressedSet?.has(cardKey)) {
        continue;
      }
      const eventId = typeof q.eventId === 'string' && q.eventId.trim().length > 0 ? q.eventId.trim() : undefined;
      if (isLiveSuppressedAskKey(selectedServerIdRef.current, sessionName, q.toolUseId, eventId)) continue;
      const histTs = resolveSnapshotAskEventTs(snapshot, q.toolUseId, eventId);
      const askKind = resolveSnapshotAskKind(snapshot, q.toolUseId, eventId) ?? 'native';
      const sawPostAskIdle = !q.nonBlocking && histTs !== undefined && latestIdleTs !== null && latestIdleTs >= histTs;
      upsertAskQuestionMeta(sessionName, q.toolUseId, eventId, Boolean(q.nonBlocking), histTs, nowReconcile, {
        askKind,
        ...(sawPostAskIdle ? { sawPostAskIdle: true } : {}),
        ...(typeof q.waitMs === 'number' ? { waitMs: q.waitMs } : {}),
      });
    }
    for (const identity of snapshot.seenIdentities) {
      if (!identity.startsWith('tool:')) continue;
      const tid = identity.slice('tool:'.length).trim();
      if (!tid) continue;
      const key = getPendingQuestionKey(sessionName, tid);
      const isAsync = asyncToolIds.has(tid);
      if (dismissedMap?.has(key) || completedToolIds?.has(tid) || (!isAsync && blockingSuppressedSet?.has(key))) continue;
      if (!askQuestionMetaByKeyRef.current.has(key)) {
        const histTs = snapshot.askEventTsByIdentity?.get(identity);
        if (isAsync || desiredByKey.has(key)) {
          const askKind = resolveSnapshotAskKind(snapshot, tid) ?? 'native';
          upsertAskQuestionMeta(sessionName, tid, undefined, isAsync, histTs, nowReconcile, { askKind });
        }
      }
    }
    const sessionVisible = isAskQuestionSessionVisible(sessionName, askQuestionUiStateRef.current);
    const activeServerId = selectedServerIdRef.current;

    setPendingQuestions((prev) => {
      const next: PendingQuestion[] = [];
      const keptKeys = new Set<string>();
      let keptBlockingForSession = false;
      let changed = false;

      for (const pq of prev) {
        if (pq.sessionName !== sessionName) {
          next.push(pq);
          continue;
        }
        const pqKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
        const trimmedToolId = pq.toolUseId.trim();
        const isDismissed = Boolean(dismissedMap?.has(pqKey));
        const isLiveSuppressed = isLiveSuppressedAskKey(activeServerId, pq.sessionName, pq.toolUseId, pq.eventId);
        const inDesired = desiredByKey.has(pqKey);
        const fromHistory = historyPendingKeysRef.current.has(pqKey);
        const toolIdToken = trimmedToolId ? `tool:${trimmedToolId}` : '';
        const eventIdToken = typeof pq.eventId === 'string' && pq.eventId.trim() ? `event:${pq.eventId.trim()}` : '';
        const seenInEvents = Boolean(
          (toolIdToken && snapshot.seenIdentities.has(toolIdToken))
          || (eventIdToken && snapshot.seenIdentities.has(eventIdToken)),
        );
        const explicitAnswerResolved = Boolean(trimmedToolId && answeredToolIds?.has(trimmedToolId));
        const askEventTs = pendingQuestionEventTsMapRef.current.get(pqKey) ?? askQuestionMetaByKeyRef.current.get(pqKey)?.eventTs;
        const blockingTerminalResolved = !pq.nonBlocking && (
          Boolean(trimmedToolId && completedToolIds?.has(trimmedToolId))
          || (askEventTs !== undefined && (
            (latestHumanTerminalTs !== null && latestHumanTerminalTs > askEventTs)
            || (latestAssistantTerminalTs !== null && latestAssistantTerminalTs - askEventTs > PRE_ASK_FLUSH_REORDER_WINDOW_MS)
          ))
        );

        if (isDismissed || isLiveSuppressed || sessionVisible || (!inDesired && (fromHistory || seenInEvents || explicitAnswerResolved || blockingTerminalResolved))) {
          historyPendingKeysRef.current.delete(pqKey);
          pendingQuestionAtMapRef.current.delete(pqKey);
          pendingQuestionEventTsMapRef.current.delete(pqKey);
          if (!sessionVisible || isDismissed || isLiveSuppressed || explicitAnswerResolved || blockingTerminalResolved || !inDesired) {
            askQuestionMetaByKeyRef.current.delete(pqKey);
          }
          changed = true;
          continue;
        }
        const desiredMatch = desiredByKey.get(pqKey);
        const desiredAskKind = desiredMatch
          ? (resolveSnapshotAskKind(snapshot, desiredMatch.toolUseId, desiredMatch.eventId) ?? pq.askKind ?? 'native')
          : (resolveSnapshotAskKind(snapshot, pq.toolUseId, pq.eventId) ?? pq.askKind);
        const desiredNonBlocking = desiredMatch ? Boolean(desiredMatch.nonBlocking) : Boolean(pq.nonBlocking);
        const desiredSawPostAskIdle = !desiredNonBlocking && Boolean(
          pq.sawPostAskIdle || askQuestionMetaByKeyRef.current.get(pqKey)?.sawPostAskIdle,
        );
        if (
          desiredNonBlocking !== Boolean(pq.nonBlocking)
          || (desiredAskKind && desiredAskKind !== pq.askKind)
          || desiredSawPostAskIdle !== Boolean(pq.sawPostAskIdle)
        ) {
          next.push({
            ...pq,
            ...(desiredNonBlocking ? { nonBlocking: true } : { nonBlocking: undefined }),
            ...(desiredAskKind ? { askKind: desiredAskKind } : {}),
            ...(desiredSawPostAskIdle ? { sawPostAskIdle: true } : { sawPostAskIdle: undefined }),
          });
          changed = true;
        } else {
          next.push(pq);
        }
        keptKeys.add(pqKey);
        if (!desiredNonBlocking) keptBlockingForSession = true;
      }

      if (!sessionVisible) {
        for (const [cardKey, q] of desiredByKey) {
          if (dismissedMap?.has(cardKey) || (!q.nonBlocking && blockingSuppressedSet?.has(cardKey))) continue;
          const eventId = typeof q.eventId === 'string' && q.eventId.trim().length > 0 ? q.eventId.trim() : undefined;
          if (isLiveSuppressedAskKey(activeServerId, sessionName, q.toolUseId, eventId)) continue;
          if (keptKeys.has(cardKey)) continue;
          if (!q.nonBlocking && keptBlockingForSession) continue;
          const histTs = resolveSnapshotAskEventTs(snapshot, q.toolUseId, eventId);
          const askKind = resolveSnapshotAskKind(snapshot, q.toolUseId, eventId) ?? 'native';
          const sawPostAskIdle = !q.nonBlocking && histTs !== undefined && latestIdleTs !== null && latestIdleTs >= histTs;
          pendingQuestionAtMapRef.current.set(cardKey, nowReconcile);
          if (histTs !== undefined) {
            pendingQuestionEventTsMapRef.current.set(cardKey, histTs);
          } else {
            pendingQuestionEventTsMapRef.current.delete(cardKey);
          }
          historyPendingKeysRef.current.add(cardKey);
          next.push({
            sessionName,
            toolUseId: q.toolUseId,
            ...(eventId ? { eventId } : {}),
            questions: normalizeAskQuestionsPayload(q.questions),
            ...(typeof q.waitMs === 'number' ? { waitMs: q.waitMs } : {}),
            ...(q.nonBlocking ? { nonBlocking: true } : {}),
            askKind,
            ...(sawPostAskIdle ? { sawPostAskIdle: true } : {}),
          });
          keptKeys.add(cardKey);
          if (!q.nonBlocking) keptBlockingForSession = true;
          changed = true;
        }
      }

      return changed ? next : prev;
    });
  }, [clearBlockingSuppression, getBlockingSuppressedForServer, getDismissedQuestionsForServer, recordQuestionClosures, upsertAskQuestionMeta]);

  const visibleSubSessionStackKey = useMemo(
    () => visibleSubSessions
      .map((sub) => `${sub.id}:${sub.serverId ?? selectedServerId ?? ''}`)
      .sort()
      .join('|'),
    [selectedServerId, visibleSubSessions],
  );

  // Sub-session stack sync: every rendered open sub-session must have a
  // desktop-stack entry, including windows restored from localStorage on
  // page/session load. Without this, restored windows can briefly fall back to
  // their legacy z-index while newly opened managed windows rely on stack
  // ordering. The stack base is intentionally above those legacy fallbacks, but
  // keeping every visible sub-session registered still preserves exact ordering.
  useEffect(() => {
    if (isMobileRef.current) return;
    const renderedSubIds = new Set(visibleSubSessions.map((sub) => sub.id));
    const currentlyOpen = new Set(
      Array.from(openSubIdsRef.current).filter((id) => renderedSubIds.has(id)),
    );
    const stack = stackRef.current!;
    let changed = false;

    for (const subId of currentlyOpen) {
      if (stack.ensureWindow(DESKTOP_WINDOW_IDS.subSession(subId), getSubSessionDesktopWindowMeta(subId))) {
        changed = true;
      }
    }

    // Remove a sub-session window ONLY when its sub is no longer OPEN — NOT when
    // it is merely absent from `currentlyOpen` (i.e. missing from this render's
    // `visibleSubSessions`). `visibleSubSessions` gets a fresh array on every
    // inbound sub-session WS tick, so while opening a 3rd window a background
    // update can momentarily exclude the just-opened sub and evict its freshly
    // created stack entry — leaving its card dashed/inactive and un-closable
    // (close on an inactive window is a focus-only no-op) until another card was
    // clicked (which re-ensured the window). `openSubIds` is the source of truth
    // for "should this window exist"; it is scoped per main session (reset on
    // session switch), so windows are still torn down on close and on switching
    // the active session.
    for (const entry of stack.getOrderForTests()) {
      if (entry.meta.kind !== DESKTOP_WINDOW_KINDS.subSession) continue;
      if (!entry.meta.subId || !openSubIdsRef.current.has(entry.meta.subId)) {
        if (stack.removeWindow(entry.id)) changed = true;
      }
    }

    if (changed) bumpStack();
    // Re-derive the active sub after stack churn. Sticky: a no-op while the
    // active sub is still open; only reassigns when it's gone (e.g. on a
    // main-session switch that cleared the old session's open set).
    recomputeFocusedSubId();
  }, [bumpStack, getSubSessionDesktopWindowMeta, openSubIdsKeyMemo, recomputeFocusedSubId, visibleSubSessionStackKey, visibleSubSessions]);

  useEffect(() => {
    const liveSessionNames = new Set<string>([
      ...sessions.map((session) => session.name),
      ...subSessions.map((sub) => sub.sessionName),
    ]);
    setIdleFlashTokens((prev) => {
      let changed = false;
      const next = new Map<string, number>();
      for (const [sessionName, token] of prev) {
        if (liveSessionNames.has(sessionName)) {
          next.set(sessionName, token);
          continue;
        }
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [sessions, subSessions]);

  // An idle completion alert belongs to the completed turn, not to the tab
  // forever. If that session starts working again before the alert is
  // dismissed, retaining the old token makes the CSS animation restart when
  // the tab changes between active/inactive variants.
  useEffect(() => {
    const workingSessionNames = new Set(
      sessions
        .filter((session) => isWorkingSessionState(session.state))
        .map((session) => session.name),
    );
    if (workingSessionNames.size === 0) return;
    dismissIdleAlerts(Array.from(workingSessionNames));
  }, [dismissIdleAlerts, sessions]);

  // When sub-sessions load from API (after session_list already fired), sync them to Watch projection
  useEffect(() => {
    if (subSessions.length === 0 || !selectedServerId) return;
    for (const sub of subSessions) {
      watchProjectionStore.addSubSession({
        sessionName: sub.sessionName,
        sessionType: sub.type ?? '',
        state: sub.state,
        label: sub.label,
        parentSession: sub.parentSession,
      }, selectedServerId);
    }
  }, [subSessions, selectedServerId]);

  const savePinnedPanelHeight = useCallback((panelKey: string, height: number) => {
    setPinnedPanelHeights((prev) => {
      const next = { ...prev, [panelKey]: height };
      try { localStorage.setItem('sidebar_pinned_panel_heights', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  /** Generic pin: close the source floating window + add to sidebar pinnedPanels. */
  const pinPanel = useCallback((type: string, props: Record<string, unknown>, closeSource?: () => void) => {
    const id = type === LOCAL_WEB_PREVIEW_PANEL_TYPE
      ? `${type}:${props.serverId ?? selectedServerId ?? ''}:${props.port ?? ''}:${String(props.path ?? '/')}`
      : type === SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE || type === SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE
        ? `${type}:${props.serverId ?? selectedServerId ?? ''}`
      : `${type}:${props.sessionName ?? Date.now()}`;
    closeSource?.();
    setPinnedPanels((prev) => {
      if (prev.some((p) => p.id === id)) return prev;
      return [...prev, { id, type, props }];
    });
  }, [selectedServerId, setPinnedPanels]);

  const updatePinnedPanelProps = useCallback((panelId: string, props: Record<string, unknown>) => {
    setPinnedPanels((prev) => prev.map((panel) => (
      panel.id === panelId ? { ...panel, props } : panel
    )));
  }, [setPinnedPanels]);

  const handlePreviewFileRequest = useCallback((request: FileBrowserPreviewRequest) => {
    const featureLabel = trans('picker.files');
    if (appUpdateRequiredRef.current) {
      showAppUpdateBlocker(featureLabel);
      return;
    }
    focusFilePreviewWindow();
    const cached = previewFileCache[request.path];
    const previewViewMode = normalizePreviewViewMode(request.previewViewMode ?? cached?.previewViewMode);
    setPreviewFileRequest({
      ...request,
      preview: request.preview ?? cached?.preview,
      preferDiff: previewViewMode === 'diff' ? (request.preferDiff ?? cached?.preferDiff) : false,
      previewViewMode,
    });
    void checkForAppUpdate({ blocking: true, featureLabel });
  }, [checkForAppUpdate, focusFilePreviewWindow, previewFileCache, showAppUpdateBlocker, trans]);

  const handlePreviewStateChange = useCallback((update: FileBrowserPreviewUpdate) => {
    setPreviewFileCache((prev) => updateFilePreviewCache(prev, update));
    setPreviewFileRequest((prev) => applyFilePreviewRequestUpdate(prev, update));
  }, []);

  /** Generic unpin: remove from pinnedPanels + reopen the source floating window. */
  const unpinPanel = useCallback((panel: PinnedPanel) => {
    const removePanel = () => setPinnedPanels((prev) => prev.filter((p) => p.id !== panel.id));
    const sessionsLoading = !sessionsLoaded && Boolean(selectedServerId);
    // Reopen source window based on type
    if (panel.type === 'filebrowser' || panel.type === 'repo') {
      if (sessionsLoading) {
        removePanel();
        return;
      }
      runVersionSensitiveAction(trans('picker.files'), () => {
        removePanel();
        setShowDesktopFileBrowser(true);
      });
    } else if (panel.type === 'repopage') {
      if (sessionsLoading) {
        removePanel();
        return;
      }
      const tabShare = Boolean(selectedShareTarget && selectedShareTarget.kind !== 'server');
      const allowCaptured = isPinnedPanelForServer(panel, selectedServerId);
      const liveProjectDir = sessions.find((s) => s.name === activeSession)?.projectDir;
      const currentProjectDir = typeof liveProjectDir === 'string' && liveProjectDir.trim() ? liveProjectDir : undefined;
      const capturedProjectDir = allowCaptured && typeof panel.props?.projectDir === 'string' && panel.props.projectDir.trim()
        ? panel.props.projectDir
        : undefined;
      const projectDir = tabShare
        ? FS_SESSION_ROOT_PATH
        : currentProjectDir ?? capturedProjectDir;
      const capturedSessionId = allowCaptured && typeof panel.props?.sessionName === 'string' && panel.props.sessionName.trim()
        ? panel.props.sessionName
        : null;
      const sessionId = activeSession ?? capturedSessionId;
      if (projectDir) {
        runVersionSensitiveAction(trans('repo.info_title', { defaultValue: 'Repository information' }), () => {
          removePanel();
          repoPanelOpenTokenRef.current += 1;
          setRepoPanelTarget({
            sessionId,
            projectDir,
            initialTabToken: repoPanelOpenTokenRef.current,
            parentServerId: selectedServerId ?? null,
          });
          setShowRepoPage(true);
        });
      } else {
        removePanel();
      }
    } else if (panel.type === 'cronmanager') {
      if (sessionsLoading) {
        removePanel();
        return;
      }
      runVersionSensitiveAction(trans('cron.title'), () => {
        removePanel();
        setShowCronManager(true);
      });
    } else if (panel.type === SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE) {
      removePanel();
      if (isPinnedPanelForServer(panel, selectedServerId)) {
        setSharedContextManagementProps(panel.props);
        setShowSharedContextManagement(true);
      }
    } else if (panel.type === SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE) {
      removePanel();
      if (isPinnedPanelForServer(panel, selectedServerId)) {
        setSharedContextDiagnosticsProps({
          enterpriseId: typeof panel.props?.enterpriseId === 'string' ? panel.props.enterpriseId : undefined,
          canonicalRepoId: typeof panel.props?.canonicalRepoId === 'string' ? panel.props.canonicalRepoId : undefined,
          workspaceId: typeof panel.props?.workspaceId === 'string' ? panel.props.workspaceId : undefined,
          enrollmentId: typeof panel.props?.enrollmentId === 'string' ? panel.props.enrollmentId : undefined,
          language: typeof panel.props?.language === 'string' ? panel.props.language : undefined,
          filePath: typeof panel.props?.filePath === 'string' ? panel.props.filePath : undefined,
        });
        setShowSharedContextDiagnostics(true);
      }
    } else if (panel.type === LOCAL_WEB_PREVIEW_PANEL_TYPE) {
      removePanel();
      if (isPinnedPanelForServer(panel, selectedServerId)) {
        setLocalWebPreviewPort(String(panel.props?.port ?? ''));
        setLocalWebPreviewPath(String(panel.props?.path ?? '/'));
        setShowDesktopLocalWebPreview(true);
      }
    } else if (panel.type === 'subsession') {
      removePanel();
      if (isPinnedPanelForServer(panel, selectedServerId)) {
        const sub = subSessions.find((s) => s.sessionName === (panel.props?.sessionName as string));
        if (sub) {
          setOpenSubIds((prev) => new Set([...prev, sub.id]));
          bringSubToFront(sub.id);
        }
      }
    }
  }, [activeSession, bringSubToFront, isPinnedPanelForServer, runVersionSensitiveAction, selectedServerId, selectedShareTarget, sessions, sessionsLoaded, setPinnedPanels, subSessions, trans]);

  const isMobile = isMobileDevice();
  isMobileRef.current = isMobile;
  const prevIsMobileRef = useRef(isMobile);
  if (prevIsMobileRef.current !== isMobile) {
    prevIsMobileRef.current = isMobile;
    if (mobileFoldedOpen) setMobileFoldedOpen(false);
  }
  const [isExpandedMobile, setIsExpandedMobile] = useState(() => isExpandedMobileViewport());
  useEffect(() => {
    const syncExpanded = () => {
      const next = isExpandedMobileViewport();
      setIsExpandedMobile((prev) => (prev === next ? prev : next));
    };
    syncExpanded();
    const unsubDevice = subscribeDeviceLayoutChange(syncExpanded, { includeResize: true });
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', syncExpanded);
    if (typeof window !== 'undefined') {
      window.addEventListener('orientationchange', syncExpanded);
    }
    return () => {
      unsubDevice();
      vv?.removeEventListener('resize', syncExpanded);
      if (typeof window !== 'undefined') {
        window.removeEventListener('orientationchange', syncExpanded);
      }
    };
  }, []);
  const toggleMobileSidebar = useCallback(() => {
    const next = !mobileSidebarOpen;
    if (next && isExpandedMobile && showSupervisionTaskConsole) {
      closeSupervisionTaskConsole();
    }
    setMobileSidebarOpen(next);
    setMobileFoldedOpen(false);
  }, [mobileSidebarOpen, isExpandedMobile, showSupervisionTaskConsole, closeSupervisionTaskConsole]);

  const prevShowSupervisionTaskConsoleRef = useRef(showSupervisionTaskConsole);
  useEffect(() => {
    const wasOpen = prevShowSupervisionTaskConsoleRef.current;
    prevShowSupervisionTaskConsoleRef.current = showSupervisionTaskConsole;
    if (!isMobile || !isExpandedMobile) return;
    if (showSupervisionTaskConsole && mobileSidebarOpen) {
      if (!wasOpen) {
        setMobileSidebarOpen(false);
      } else {
        closeSupervisionTaskConsole();
      }
    }
  }, [isMobile, isExpandedMobile, mobileSidebarOpen, showSupervisionTaskConsole, closeSupervisionTaskConsole]);

  const desktopLayoutCapable = !isMobile;
  const visibleTeamDiscussions = useMemo(() => discussions.filter((discussion) => (
    isP2pDiscussionVisibleInSubSessionBar(discussion, {
      activeSession,
      activeRootSession,
      visibleSubSessionNames: p2pDiscussionScopeSubSessionNames,
    })
  )), [activeRootSession, activeSession, discussions, p2pDiscussionScopeSubSessionNames]);
  const nonDevActiveMachineDiscussions = useMemo(
    () => (
      nonDeveloperMode
        ? (selectedShareTarget && selectedShareCoverageRole !== 'participant'
            ? []
            : discussions.filter(isBarActiveDiscussion))
        : undefined
    ),
    [discussions, nonDeveloperMode, selectedShareCoverageRole, selectedShareTarget],
  );
  const enterpriseOverlayActive = Boolean(showEnterpriseConsole && canAccessEnterpriseConsole);
  const getRemoteOverlayWindowZIndex = useCallback((id: string, fallback: number): number => {
    const z = getDesktopWindowZIndex(id, fallback);
    // Keep Enterprise-opened AI Desk, terminal, and Remote Desktop surfaces strictly
    // above the zIndex=9999 Enterprise Console overlay while preserving relative stack order.
    return enterpriseOverlayActive ? z + 5000 : z;
  }, [enterpriseOverlayActive, getDesktopWindowZIndex]);
  const controlledNodesZIndex = getRemoteOverlayWindowZIndex(DESKTOP_WINDOW_IDS.controlledNodes, 5100);
  const effectiveControlledNodesZIndex = isMobile
    ? resolveMobileFloatingPanelZIndex(controlledNodesZIndex)
    : controlledNodesZIndex;
  const remoteMinimizedDockZIndex = enterpriseOverlayActive || isMobile || effectiveControlledNodesZIndex >= 10000
    ? Math.min(19990, Math.max(10020, effectiveControlledNodesZIndex + 20))
    : undefined;

  const mobileRemoteSurfaceActive = isMobile
    && ((remoteDesktopWorkspace.open && !remoteDesktopWorkspaceMinimized)
      || (remoteDesktopWallOpen && !remoteDesktopWallMinimized)
      || machineTerminalState.tabs.length > 0);

  // Open sub-session windows are restored from localStorage, so a reload
  // re-mounts all of them in one render pass — which is why reloading to escape
  // a frozen tab just freezes it again. Mount them one frame at a time instead;
  // the work is the same, but it becomes interruptible (see useProgressiveMount
  // for the measurements).
  //
  // Keep this array in the stable visible-sub-session order. Stacking is owned
  // exclusively by the explicit z-index stack above. Moving the focused keyed
  // window to the front of this array also moves its live DOM node; Blink and
  // WebKit then re-run scroll anchoring/compositing for both chat scrollers,
  // which makes the window losing focus visibly jump even though Preact keeps
  // the component instance alive.
  const openWindowSubs = useMemo(() => {
    return visibleSubSessions.filter((sub) => openSubIds.has(sub.id)
      && (isMobile || !pinnedPanels.some((p) => (
        p.type === 'subsession'
        && p.props?.sessionName === sub.sessionName
        && isPinnedPanelForServer(p, sub.serverId ?? selectedServerId)
      ))));
  }, [visibleSubSessions, openSubIds, isMobile, pinnedPanels, isPinnedPanelForServer, selectedServerId]);
  const visibleOpenWindowIds = useMemo(
    () => new Set(openWindowSubs.map((sub) => sub.id)),
    [openWindowSubs],
  );
  const retainedWindowSubs = useMemo(() => (
    subSessions.filter((sub) => retainedOpenSubIds.has(sub.id)
      && !pinnedPanels.some((p) => (
        p.type === 'subsession'
        && p.props?.sessionName === sub.sessionName
        && isPinnedPanelForServer(p, sub.serverId ?? selectedServerId)
      )))
  ), [pinnedPanels, retainedOpenSubIds, subSessions, isPinnedPanelForServer, selectedServerId]);
  const mountedWindowCount = useProgressiveMount(retainedWindowSubs.length);
  const defaultViewMode: ViewMode = isMobile ? 'chat' : 'terminal';
  // Per-session view mode: Record<sessionName, ViewMode>
  const [viewModes, setViewModes] = useState<Record<string, ViewMode>>(() => {
    try {
      const stored = localStorage.getItem('rcc_viewModes');
      if (stored) return JSON.parse(stored) as Record<string, ViewMode>;
    } catch { /* ignore */ }
    return {};
  });
  // Transport sessions have no terminal backend — force chat mode, no toggle
  const activeRuntimeType = activeSession
    ? (() => {
        const session = sessions.find((s) => s.name === activeSession);
        return session ? resolveSessionInfoRuntimeType(session) : undefined;
      })()
    : undefined;
  const isTransportSession = activeRuntimeType === 'transport';
  const effectiveDefault: ViewMode = isTransportSession ? 'chat' : defaultViewMode;
  const viewMode: ViewMode = isTransportSession ? 'chat' : ((activeSession && viewModes[activeSession]) ? viewModes[activeSession] : effectiveDefault);
  const toggleViewMode = useCallback(() => {
    if (!activeSession) return;
    setViewModes((prev) => {
      const current = prev[activeSession] ?? defaultViewMode;
      const next: ViewMode = current === 'terminal' ? 'chat' : 'terminal';
      const updated = { ...prev, [activeSession]: next };
      localStorage.setItem('rcc_viewModes', JSON.stringify(updated));
      if (next === 'chat') {
        requestAnimationFrame(() => {
          chatScrollFnsRef.current.get(activeSession)?.();
          // Steal focus from xterm textarea so it stops capturing keystrokes in chat mode.
          // Only on desktop — on mobile we don't want to pop up the keyboard automatically.
          if (!isMobileRef.current) {
            focusComposerElement(inputRefsMap.current.get(activeSession));
          }
        });
      }
      return updated;
    });
  }, [activeSession, defaultViewMode]);

  const focusTerminal = useCallback(() => {
    if (!activeSession) return;
    termFitFnsRef.current.get(activeSession)?.();
    if (!isMobile) termFocusFnsRef.current.get(activeSession)?.();
  }, [activeSession, isMobile]);

  // Provider status (hoisted to app level so it's always listening — dialogs mount later)
  const { isProviderConnected, getRemoteSessions, refreshSessions } = useProviderStatus(wsRef.current);

  const [selectedServerAccountScopeState, setSelectedServerAccountScopeState] = useState<{
    serverId: string;
    accountUserId: string | null;
  } | null>(null);

  const selectedServerAccountUserId = useMemo(() => {
    if (!selectedServerId) return null;
    if (selectedServerAccountScopeState && selectedServerAccountScopeState.serverId === selectedServerId) {
      return selectedServerAccountScopeState.accountUserId;
    }
    if (selectedShareTarget) {
      const matchedShare = sharedEntries.find((entry) => (
        (selectedSharedEntryId && entry.id === selectedSharedEntryId)
        || (entry.serverId === selectedServerId && shareTargetsEqual(entry.target, selectedShareTarget))
      ));
      if (matchedShare) return matchedShare.accountUserId ?? null;
    }
    if (ownedServerIdsRef.current.has(selectedServerId)) return null;
    const matchedServer = servers.find((server) => server.id === selectedServerId);
    return matchedServer?.accountUserId ?? null;
  }, [selectedServerId, selectedServerAccountScopeState, selectedShareTarget, selectedSharedEntryId, servers, sharedEntries]);

  const activeAskAccountUserId = selectedServerAccountUserId ?? auth?.userId ?? null;
  activeAskAccountUserIdRef.current = activeAskAccountUserId;
  const closedQuestions = useMemo(
    () => getDismissedQuestionsForServer(selectedServerId, activeAskAccountUserId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedServerId, activeAskAccountUserId, dismissedQuestionsRev, getDismissedQuestionsForServer],
  );
  const askQuestionDismissal = useMemo(() => selectedServerId ? {
    serverId: selectedServerId,
    closedQuestions,
    dismiss: (sessionName: string, toolUseId: string, eventId: string) => {
      if (selectedServerIdRef.current === selectedServerId) {
        dismissPendingQuestionCard(sessionName, toolUseId, eventId);
      }
    },
    dismissInline: (sessionName: string, toolUseId: string, eventId: string) => {
      if (selectedServerIdRef.current === selectedServerId) {
        dismissPendingQuestionCard(sessionName, toolUseId, eventId, 'inline_dismissed');
      }
    },
  } : null, [selectedServerId, closedQuestions, dismissPendingQuestionCard]);

  const selectedCompanionInvalidated = Boolean(
    selectedServerId
    && selectedServerAccountUserId
    && !companionAccounts.some((c) => c.userId === selectedServerAccountUserId),
  );

  useLayoutEffect(() => {
    if (!selectedServerId) {
      setSelectedServerAccountScope(null);
      return;
    }
    if (selectedCompanionInvalidated && selectedServerAccountUserId) {
      clearCompanionAccountState(selectedServerAccountUserId);
      return;
    }
    setSelectedServerAccountScope({ serverId: selectedServerId, accountUserId: selectedServerAccountUserId });
  }, [selectedServerId, selectedServerAccountUserId, selectedCompanionInvalidated]);

  useEffect(() => {
    if (!selectedCompanionInvalidated || !selectedServerAccountUserId) return;
    clearCompanionAccountState(selectedServerAccountUserId);
    setSelectedShareTarget(null);
    setSelectedShareCoverageRole(null);
    setSelectedSharedEntryId(null);
    setSelectedServerId(null);
    selectedServerIdRef.current = null;
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setManualDashboard(true);
  }, [selectedCompanionInvalidated, selectedServerAccountUserId]);

  // Set up WebSocket only when a server is selected
  useEffect(() => {
    if (!auth || !selectedServerId || sharedHashRestorePending || selectedCompanionInvalidated) return;

    const targetServerId = selectedServerId;
    const wsOwnedEpoch = ownedServerEpochRef.current;
    selectedServerIdRef.current = targetServerId;
    let effectDisposed = false;
    const isStaleSocket = () => (
      effectDisposed || wsRef.current !== ws || selectedServerIdRef.current !== targetServerId
    );
    const ws = new WsClient(auth.baseUrl, targetServerId, {
      shareTarget: selectedShareTarget,
      accountUserId: selectedServerAccountUserId,
    });
    wsRef.current = ws;
    const unregisterPendingTerminalCloses = registerAppWsForPendingMachineTerminalCloses({
      ws,
      serverId: targetServerId,
      authUserId: auth.userId ?? null,
      accountUserId: selectedServerAccountUserId,
      baseUrl: auth.baseUrl,
    });
    let hasOpenedMainSocket = false;
    // Test-only, opt-in via an explicit query param: lets the identity-over-lease
    // real-machine harness (test/perf/browser/identity-p2p.spec.mjs) call
    // getSessionIdentityDirect/setSessionIdentityDirect directly against the
    // app's own live connection, instead of driving the settings UI blindly.
    // Never set unless a caller explicitly opts in via the URL.
    if (new URLSearchParams(window.location.search).get('identityTestHooks') === '1') {
      (window as unknown as { __identityTestWs__?: WsClient }).__identityTestWs__ = ws;
      void import('./direct-file-transfer.js').then((mod) => {
        (window as unknown as { __identityTestDirectFileTransfer__?: unknown }).__identityTestDirectFileTransfer__ = mod;
      });
      void import('./session-identity-direct.js').then((mod) => {
        (window as unknown as { __identityTestDirectFirst__?: unknown }).__identityTestDirectFirst__ = mod;
      });
    }

    const unsub = ws.onMessage((msg) => {
      if (isStaleSocket()) return;
      askAnswerTrackerRef.current?.handle(msg);
      if (msg.type === QUICK_DATA_UPDATED_MSG) {
        notifyQuickDataUpdatedFromServer(msg.version);
        return;
      }
      if (msg.type === 'session.event' && msg.event === 'connected' && msg.reason === 'socket_open') {
        const isReconnect = hasOpenedMainSocket;
        hasOpenedMainSocket = true;
        notifyQuickDataReconnect({ isReconnect });
      }
      if (msg.type === 'share.role_changed') {
        const currentTarget = selectedShareTargetRef.current;
        const incomingTarget = msg.target;
        const nextRole = msg.effectiveRole;
        if (
          currentTarget
          && shareTargetsEqual(incomingTarget, currentTarget)
          && (nextRole === 'viewer' || nextRole === 'participant')
        ) {
          const roleChanged = selectedShareCoverageRoleRef.current !== nextRole;
          selectedShareCoverageRoleRef.current = nextRole;
          setSelectedShareCoverageRole(nextRole);
          if (currentTarget.kind === 'server' || currentTarget.kind === 'main') {
            setSessions((prev) => prev.map((session) => {
              if (!session.sharedState) return session;
              if (currentTarget.kind === 'main' && session.name !== currentTarget.sessionName) return session;
              return {
                ...session,
                sharedState: { ...session.sharedState, effectiveRole: nextRole },
              };
            }));
            const serverCache = visitedSharedSessionsByServerRef.current.get(targetServerId);
            if (serverCache) {
              for (const [name, cached] of serverCache) {
                if (!cached.sharedState) continue;
                if (currentTarget.kind === 'main' && name !== currentTarget.sessionName) continue;
                serverCache.set(name, {
                  ...cached,
                  sharedState: { ...cached.sharedState, effectiveRole: nextRole },
                });
              }
            }
          }
          if (roleChanged) {
            void refreshSharedEntries({ silent: true });
          }
        }
      }
      if (msg.type === 'timeline.event' && msg.event.type === 'user.message') {
        const event = msg.event;
        const sessionName = typeof event.sessionId === 'string' ? event.sessionId : '';
        if (sessionName && isHumanUserMessage(event)) {
          const answeredId = readUserMessageAskToolUseId(event.payload);
          if (answeredId) {
            dismissPendingQuestionCard(sessionName, answeredId, undefined, 'answered');
          } else {
            const userEventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : undefined;
            setPendingQuestions((prev) => {
              const keysToClose = new Set<string>();
              const dismissedToolUseIds = new Set<string>();
              const preservedToolUseIds = new Set<string>();
              const next: PendingQuestion[] = [];
              for (const pq of prev) {
                const pqKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
                const meta = askQuestionMetaByKeyRef.current.get(pqKey);
                if (shouldDismissBlockingQuestionOnUserMessage(
                  pq,
                  event,
                  pendingQuestionEventTsMapRef.current.get(pqKey) ?? meta?.eventTs,
                  pendingQuestionAtMapRef.current.get(pqKey) ?? meta?.askedAt,
                )) {
                  if (hasPendingQuestionIdentity(pq.toolUseId, pq.eventId)) {
                    keysToClose.add(pqKey);
                  }
                  const tid = pq.toolUseId.trim();
                  if (tid) {
                    dismissedToolUseIds.add(tid);
                    pendingNotificationClearsRef.current.delete(JSON.stringify([targetServerId, sessionName, tid]));
                  }
                  historyPendingKeysRef.current.delete(pqKey);
                  pendingQuestionAtMapRef.current.delete(pqKey);
                  pendingQuestionEventTsMapRef.current.delete(pqKey);
                  askQuestionMetaByKeyRef.current.delete(pqKey);
                  continue;
                }
                if (pq.sessionName === sessionName) {
                  const tid = pq.toolUseId.trim();
                  if (tid) preservedToolUseIds.add(tid);
                }
                next.push(pq);
              }
              for (const [metaKey, meta] of askQuestionMetaByKeyRef.current) {
                if (meta.sessionName !== sessionName) continue;
                if (shouldDismissBlockingQuestionOnUserMessage(meta, event, meta.eventTs, meta.askedAt)) {
                  if (hasPendingQuestionIdentity(meta.toolUseId, meta.eventId)) {
                    keysToClose.add(metaKey);
                  }
                  const tid = meta.toolUseId.trim();
                  if (tid) {
                    dismissedToolUseIds.add(tid);
                    pendingNotificationClearsRef.current.delete(JSON.stringify([targetServerId, sessionName, tid]));
                  }
                  askQuestionMetaByKeyRef.current.delete(metaKey);
                  historyPendingKeysRef.current.delete(metaKey);
                  pendingQuestionAtMapRef.current.delete(metaKey);
                  pendingQuestionEventTsMapRef.current.delete(metaKey);
                } else {
                  const tid = meta.toolUseId.trim();
                  if (tid) preservedToolUseIds.add(tid);
                }
              }
              // Never write unattributed human user.message into the persistent closure table:
              // restrict inferred dismissal strictly to blocking presentation so same-ID
              // async promotion and remount recovery stay interactive.
              if (keysToClose.size > 0) {
                recordBlockingSuppressions(sessionName, [...keysToClose]);
              }
              if (dismissedToolUseIds.size > 0 || userEventTs !== undefined) {
                void clearDeliveredAskQuestionNotifications({
                  serverId: targetServerId,
                  session: sessionName,
                  ...(dismissedToolUseIds.size > 0 ? { toolUseIds: dismissedToolUseIds } : {}),
                  ...(userEventTs !== undefined ? { replyTs: userEventTs } : {}),
                  ...(preservedToolUseIds.size > 0 ? { excludeToolUseIds: preservedToolUseIds } : {}),
                });
              }
              return next.length === prev.length ? prev : next;
            });
          }
        }
      }
      if (msg.type === 'timeline.event' && msg.event.type === 'tool.result') {
        const event = msg.event;
        const sessionName = typeof event.sessionId === 'string' ? event.sessionId : '';
        const resultToolUseId = extractToolResultIdentity(event.payload);
        if (sessionName && resultToolUseId) {
          const surfacedAck = isMcpSurfacedAskResultPayload(event.payload);
          const failedResult = isFailedToolResultPayload(event.payload);
          const nativeAnswerText = readAnsweredNativeAskToolResultText(event.payload);
          const resolveDisposition = (askKind?: 'native' | 'mcp' | 'mcp_fallback'): 'answered' | 'dismissed' | null => {
            if (surfacedAck) return null;
            if (askKind === 'mcp') return null;
            if (askKind === 'mcp_fallback') return failedResult ? 'dismissed' : null;
            return nativeAnswerText.length > 0 ? 'answered' : null;
          };
          setPendingQuestions((prev) => {
            const answeredKeysToClose = new Set<string>();
            const dismissedKeysToClose = new Set<string>();
            const next: PendingQuestion[] = [];
            let matched = false;
            for (const pq of prev) {
              if (pq.sessionName === sessionName && pq.toolUseId.trim() === resultToolUseId) {
                const pqKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
                const meta = askQuestionMetaByKeyRef.current.get(pqKey);
                const disposition = resolveDisposition(pq.askKind ?? meta?.askKind);
                if (!disposition) {
                  next.push(pq);
                  continue;
                }
                matched = true;
                if (hasPendingQuestionIdentity(pq.toolUseId, pq.eventId)) {
                  if (disposition === 'dismissed') {
                    dismissedKeysToClose.add(pqKey);
                  } else {
                    answeredKeysToClose.add(pqKey);
                  }
                }
                historyPendingKeysRef.current.delete(pqKey);
                pendingQuestionAtMapRef.current.delete(pqKey);
                pendingQuestionEventTsMapRef.current.delete(pqKey);
                askQuestionMetaByKeyRef.current.delete(pqKey);
                continue;
              }
              next.push(pq);
            }
            let matchedMeta = false;
            for (const [metaKey, meta] of askQuestionMetaByKeyRef.current) {
              if (meta.sessionName === sessionName && meta.toolUseId.trim() === resultToolUseId) {
                const disposition = resolveDisposition(meta.askKind);
                if (!disposition) continue;
                matchedMeta = true;
                if (hasPendingQuestionIdentity(meta.toolUseId, meta.eventId)) {
                  if (disposition === 'dismissed') {
                    dismissedKeysToClose.add(metaKey);
                  } else {
                    answeredKeysToClose.add(metaKey);
                  }
                }
                askQuestionMetaByKeyRef.current.delete(metaKey);
                historyPendingKeysRef.current.delete(metaKey);
                pendingQuestionAtMapRef.current.delete(metaKey);
                pendingQuestionEventTsMapRef.current.delete(metaKey);
              }
            }
            const pendingClearKey = JSON.stringify([targetServerId, sessionName, resultToolUseId]);
            const shouldClearPending = !surfacedAck && (nativeAnswerText.length > 0 || failedResult);
            const matchedPendingClear = shouldClearPending && pendingNotificationClearsRef.current.delete(pendingClearKey);
            if (matched || matchedMeta || matchedPendingClear) {
              if (answeredKeysToClose.size > 0) {
                recordQuestionClosures(sessionName, [...answeredKeysToClose], 'answered', true);
              }
              if (dismissedKeysToClose.size > 0) {
                recordQuestionClosures(sessionName, [...dismissedKeysToClose], 'dismissed', true);
              }
              void clearDeliveredAskQuestionNotifications({
                serverId: targetServerId,
                session: sessionName,
                toolUseId: resultToolUseId,
              });
            }
            return matched ? next : prev;
          });
        }
      }
      if (msg.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS
        && selectedServerId
        && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('controlled-node-worker-refresh-status', {
          detail: { serverId: selectedServerId, ...msg },
        }));
      }
      if (msg.type === 'subsession.removed') {
        const m = msg as { id?: unknown; sessionName?: unknown };
        const rawSession = typeof m.sessionName === 'string' ? m.sessionName : '';
        const removedId = typeof m.id === 'string' && m.id
          ? m.id
          : (rawSession.startsWith('deck_sub_') ? rawSession.slice('deck_sub_'.length) : '');
        if (removedId) {
          setAuthorizedScopedSubState((prev) => {
            if (!prev.ids.has(removedId)) return prev;
            const next = new Set(prev.ids);
            next.delete(removedId);
            return { ...prev, ids: next };
          });
          if (selectedServerId) {
            for (const [key, ids] of incognitoOpenSubWindowsRef.current) {
              if (key.startsWith(`${selectedServerId}:`)) {
                ids.delete(removedId);
                if (ids.size === 0) incognitoOpenSubWindowsRef.current.delete(key);
              }
            }
            for (const [key, ids] of incognitoMaximizedSubWindowsRef.current) {
              if (key.startsWith(`${selectedServerId}:`)) {
                ids.delete(removedId);
                if (ids.size === 0) incognitoMaximizedSubWindowsRef.current.delete(key);
              }
            }
          }
          setOpenSubIds((prev) => {
            if (!prev.has(removedId)) return prev;
            const next = new Set(prev);
            next.delete(removedId);
            return next;
          });
          removeDesktopWindow(DESKTOP_WINDOW_IDS.subSession(removedId));
        }
      }
      if (msg.type === 'session.event') {
        const stoppedSession = msg.event === 'stopped' ? msg.session : undefined;
        const targetSession = stoppedSession ?? msg.session;
        const isIncognitoEventSession = Boolean(
          targetSession
          && selectedServerId
          && (isIncognitoTimelineSession(selectedServerId, targetSession)
            || sessionsRef.current.some((s) => s.name === targetSession && s.incognito === true)
            || incognitoMainSessionsByServerRef.current.get(selectedServerId)?.some((s) => s.name === targetSession)),
        );
        const manualStopKey = selectedServerId && stoppedSession ? `${selectedServerId}:${stoppedSession}` : '';
        const wasManualStop = Boolean(manualStopKey && manualStoppedMainSessionsRef.current.has(manualStopKey));
        const shouldCloseStoppedSession = msg.event === 'stopped' && (!isIncognitoEventSession || wasManualStop);
        if (stoppedSession && shouldCloseStoppedSession) {
          if (manualStopKey) manualStoppedMainSessionsRef.current.delete(manualStopKey);
          forgetIncognitoTimelineSessions(selectedServerId, stoppedSession);
          if (selectedServerId) {
            if (incognitoActiveSessionByServerRef.current.get(selectedServerId) === stoppedSession) {
              incognitoActiveSessionByServerRef.current.delete(selectedServerId);
            }
            const remaining = (incognitoMainSessionsByServerRef.current.get(selectedServerId) ?? []).filter((s) => s.name !== stoppedSession);
            if (remaining.length > 0) incognitoMainSessionsByServerRef.current.set(selectedServerId, remaining);
            else incognitoMainSessionsByServerRef.current.delete(selectedServerId);
          }
        }
        if (msg.session) {
          watchProjectionStore.updateSessionState(msg.session, msg.state);
        }
        if (msg.event === 'connected') {
          setConnected(true);
          setConnecting(false);
          const isProbeRecovered = msg.reason === 'probe_recovered';
          if (!isProbeRecovered) void checkForAppUpdate();
          // `probe_recovered` only proves the socket is alive; control-plane
          // state (session list, P2P discussions/status) may still be stale
          // because we silently missed live events during the half-open window.
          // Always re-request the authoritative session list on recovery so
          // shared participants/owners catch any missed session_list updates,
          // while skipping heavy timeline/metadata fan-out handled elsewhere.
          ws.requestSessionList();
          // Migrate to scoped p2p list. The active session is captured via the
          // ref to survive useEffect closure; the daemon will fail-closed and
          // return [] if it cannot resolve a project scope from this session,
          // matching the new server-side guard. The same scope is implicitly
          // tracked inside the WS client via setP2pWorkflowRequestScope on
          // terminal subscribe — passing it explicitly here just makes the
          // scope source obvious at the call site.
          if (!isProbeRecovered) {
            const initialActive = activeSessionRef.current;
            const initialScope = initialActive ? { sessionName: initialActive } : undefined;
            ws.p2pListDiscussions(initialScope);
            requestP2pStatusWithCachedRunConfirmation(ws, initialScope);
            appOpenSpecAutoRequestStatusRef.current();
            // Re-sync classic discussions too (not just the P2P path) so a run
            // that finished while backgrounded is reconciled out of the bar.
            ws.discussionList();
          }
          if (!isProbeRecovered) requestActiveTimelineRefresh({ resetCooldowns: true });
          // Timeout: if session_list never arrives, stop blocking the UI
          if (sessionListRetryRef.current) clearTimeout(sessionListRetryRef.current);
          sessionListRetryRef.current = setTimeout(() => {
            setSessionsLoaded((prev) => {
              if (!prev) {
                // session_list never arrived — unblock the UI with empty state
                return true;
              }
              return prev;
            });
          }, 5000);
        }
        if (msg.event === 'disconnected') {
          setConnected(false); setConnecting(true); setDaemonOnline(false);
          // Cancel any pending debounce — the browser-server WS dropped so
          // the grace-window flip would be redundant (badge now shows
          // "Connecting"/"Offline", not "Daemon Offline") and could later
          // fire in a stale state after a reconnect cycle.
          if (daemonOfflineGraceTimerRef.current) {
            clearTimeout(daemonOfflineGraceTimerRef.current);
            daemonOfflineGraceTimerRef.current = null;
          }
        }
        if (msg.session && !isSubSessionName(msg.session)) {
          setSessions((prev) => {
            // Stopped → remove the tab immediately ONLY for normal sessions or explicitly user-stopped incognito sessions
            if (shouldCloseStoppedSession) {
              return prev.filter((s) => s.name !== msg.session);
            }
            const existing = prev.find((s) => s.name === msg.session);
            if (!existing && msg.session) {
              // Parse project name from session name pattern: deck_{project}_{role}
              const parsed = parseMainSessionName(msg.session);
              return [...prev, {
                name: msg.session,
                project: parsed?.project ?? msg.session,
                role: parsed?.role ?? 'brain',
                agentType: 'unknown',
                state: msg.state as SessionInfo['state'],
                ...(isIncognitoEventSession ? { incognito: true } : {}),
              }];
            }
            return prev.map((s) => s.name === msg.session ? { ...s, state: msg.state as SessionInfo['state'] } : s);
          });
          // Active session stopped → navigate back after a grace period
          // (allows restart to re-create the session before navigating away)
          if (shouldCloseStoppedSession && msg.session === activeSessionRef.current) {
            if (stoppedNavTimerRef.current) clearTimeout(stoppedNavTimerRef.current);
            stoppedNavTimerRef.current = setTimeout(() => {
              stoppedNavTimerRef.current = null;
              if (activeSessionRef.current === msg.session) {
                setActiveSession(null);
              }
            }, 8000);
          }
          // Cancel navigate-away if the same project restarts (any role: brain/worker)
          if (msg.event === 'started' && stoppedNavTimerRef.current) {
            const stoppedSession = activeSessionRef.current;
            if (stoppedSession) {
              const stoppedProject = stoppedSession.replace(/^deck_/, '').replace(/_(brain|w\d+)$/, '');
              const startedProject = (msg.session as string).replace(/^deck_/, '').replace(/_(brain|w\d+)$/, '');
              if (stoppedProject === startedProject) {
                clearTimeout(stoppedNavTimerRef.current);
                stoppedNavTimerRef.current = null;
              }
            }
          }
        }
      }
      if (msg.type === 'session_list') {
        syncIncognitoTimelineSessions(selectedServerId, msg.sessions);
        if (selectedShareTarget) {
          setSharedActiveDispatchIds((previous) => {
            const next = new Map(previous);
            for (const session of msg.sessions) {
              if (!Object.prototype.hasOwnProperty.call(session, 'activeDispatchId')) continue;
              if (session.activeDispatchId) next.set(session.name, session.activeDispatchId);
              else next.delete(session.name);
            }
            return next;
          });
        }
        const watchServerName = resolvedSelectedServerName
          ?? selectedServerId;
        // Build sub-session inputs from app state (daemon filters them from session_list)
        // Use ref to avoid stale closure — subSessions state may not be in useEffect deps
        const watchSubInputs = subSessionsRef.current.map((sub: any) => ({
          sessionName: sub.sessionName,
          sessionType: sub.type ?? '',
          state: sub.state,
          label: sub.label,
          activeModel: sub.activeModel,
          requestedModel: sub.requestedModel,
          parentSession: sub.parentSession,
          queueEpoch: sub.queueEpoch,
          queueAuthorityId: sub.queueAuthorityId,
          transportPendingMessageVersion: sub.transportPendingMessageVersion,
          transportPendingMessageEntries: sub.transportPendingMessageEntries,
          failedMessageEntries: sub.failedMessageEntries,
          transportPendingSettledMessageIds: sub.transportPendingSettledMessageIds,
          activityGeneration: sub.activityGeneration,
        }));
        // The daemon session-list is authoritative for discovery but may lag
        // the browser's settled ledger during reconnect/restore.  Feed the
        // watch projection the coalesced local row so its queue reducer keeps
        // the same settled/generation fence as the main UI.
        const msgEnvDisabled = (msg as { taskPairEngineEnvDisabled?: boolean }).taskPairEngineEnvDisabled === true;
        const normalizeIncomingSession = (raw: unknown): IncomingSessionListEntry => {
          const entry = raw as IncomingSessionListEntry;
          return {
            ...entry,
            taskPairEngineEnvDisabled: entry.taskPairEngineEnvDisabled !== undefined
              ? entry.taskPairEngineEnvDisabled === true
              : msgEnvDisabled,
          };
        };
        const watchSessions = msg.sessions.map((raw) => {
          const incoming = normalizeIncomingSession(raw);
          const existing = sessionsRef.current.find((session) => session.name === incoming.name);
          const merged = mergeSessionListEntry(incoming, existing);
          return {
            ...incoming,
            activityGeneration: merged.activityGeneration,
            queueEpoch: merged.queueEpoch,
            queueAuthorityId: merged.queueAuthorityId,
            transportPendingMessageVersion: merged.transportPendingMessageVersion,
            transportPendingMessageEntries: merged.transportPendingMessageEntries,
            failedMessageEntries: merged.failedMessageEntries,
            transportPendingSettledMessageIds: merged.transportPendingSettledMessageIds,
          };
        });
        watchProjectionStore.updateFromSessionListWithSubs(
          { id: selectedServerId, name: watchServerName, baseUrl: auth.baseUrl },
          watchSessions,
          watchSubInputs,
        );
        // Daemon is connected — mark this server as online now. Also cancel
        // any pending disconnect→offline timer: receiving a session_list is
        // proof that the daemon is alive even without a DAEMON_MSG.RECONNECTED
        // (e.g. first connect after a page reload during a grace window).
        if (daemonOfflineGraceTimerRef.current) {
          clearTimeout(daemonOfflineGraceTimerRef.current);
          daemonOfflineGraceTimerRef.current = null;
        }
        setDaemonOnline(true);
        if (sessionListRetryRef.current) { clearTimeout(sessionListRetryRef.current); sessionListRetryRef.current = null; }
        setServers((prev) => updateServerDaemonVersion(
          markServerDaemonActivity(prev, selectedServerId),
          selectedServerId,
          msg.daemonVersion,
        ));
        const newSessions = msg.sessions
          .filter((s) => !isSubSessionName(s.name))
          .map(normalizeIncomingSession);
        const navigableNewSessions = newSessions.filter(isNavigableMainSession);
        const existingServerSessions = sessionsServerIdRef.current === selectedServerId ? sessionsRef.current : [];
        const mergedSessionList = newSessions.map((s) => {
          const existing = existingServerSessions.find((p) => p.name === s.name);
          return mergeSessionListEntry(s, existing);
        });
        const liveIncogMain = mergedSessionList.filter((s) => s.incognito === true);
        if (liveIncogMain.length > 0) incognitoMainSessionsByServerRef.current.set(selectedServerId, liveIncogMain);
        else incognitoMainSessionsByServerRef.current.delete(selectedServerId);
        const presentNames = new Set(newSessions.map((s) => s.name));
        for (const key of [...manualStoppedMainSessionsRef.current]) {
          if (key.startsWith(`${selectedServerId}:`) && !presentNames.has(key.slice(selectedServerId.length + 1))) {
            manualStoppedMainSessionsRef.current.delete(key);
          }
        }
        const isRestrictedSharedUpdate = isActiveRestrictedSharedServer({
          serverId: selectedServerId,
          isOwnedServer: ownedServerIdsRef.current.has(selectedServerId),
          activeTarget: selectedShareTargetRef.current,
        });
        if (isRestrictedSharedUpdate) {
          let serverCache = visitedSharedSessionsByServerRef.current.get(selectedServerId);
          if (!serverCache) {
            serverCache = new Map<string, SessionInfo>();
            visitedSharedSessionsByServerRef.current.set(selectedServerId, serverCache);
          }
          for (const session of mergedSessionList) {
            serverCache.set(session.name, session);
          }
        }
        sessionsServerIdRef.current = selectedServerId;
        sessionsRef.current = mergedSessionList;
        setSessions((prev) => newSessions.map((s) => {
          const existing = prev.find((p) => p.name === s.name);
          return mergeSessionListEntry(s, existing);
        }));
        if (
          !selectedShareTarget
          && selectedServerIdRef.current === selectedServerId
          && ownedServerEpochRef.current === wsOwnedEpoch
        ) {
          wsAuthoritativeServerEpochRef.current = { serverId: selectedServerId, epoch: wsOwnedEpoch };
          writeCachedServerSessions(selectedServerId, mergedSessionList);
        }
        setSessionsLoaded(true);
        setAuthoritativeMainCatalog({ serverId: selectedServerId, complete: true, confirmedMainNames: null });
        const postMergeNavigable = isRestrictedSharedUpdate
          ? mergeSharedServerSessions({
              serverId: selectedServerId,
              isOwnedServer: false,
              activeTarget: selectedShareTargetRef.current,
              activeCoverageRole: selectedShareCoverageRoleRef.current,
              sharedEntries: sharedEntriesRef.current,
              activeEntryRevoked: activeSharedEntryConfirmedRevokedRef.current,
              excludedEntryIds: deniedSharedEntryIdsRef.current,
              revokedSessionNames: revokedSharedTargetsForServerRef.current.revokedSessionNames,
              liveSessions: mergedSessionList,
              cachedSessions: visitedSharedSessionsByServerRef.current.get(selectedServerId),
            }).filter(isNavigableMainSession)
          : navigableNewSessions;
        // If the active top-level session disappeared or is a hidden worker,
        // navigate back to the owning brain session instead of surfacing W1/W2
        // as independent windows.
        const isUnconfirmedFallback = isUnconfirmedFallbackActive(selectedServerId);
        const pendingCandidate = pendingDashboardTabCandidateRef.current;
        if (pendingCandidate && pendingCandidate.serverId === selectedServerId) {
          pendingDashboardTabCandidateRef.current = null;
          if (postMergeNavigable.some((s) => s.name === pendingCandidate.sessionName)) {
            if (activeSessionRef.current !== pendingCandidate.sessionName) {
              selectMainSessionTabNavRef.current(pendingCandidate.sessionName);
            }
          } else {
            const disappearedActive = Boolean(
              activeSessionRef.current && !postMergeNavigable.some((s) => s.name === activeSessionRef.current),
            );
            if (disappearedActive) {
              setActiveSession(null, { remember: false });
              if (explicitSelectionServerRef.current === selectedServerId) {
                explicitSelectionServerRef.current = null;
              }
            }
            if (
              (!activeSessionRef.current
                || disappearedActive
                || activeSessionRef.current === pendingCandidate.sessionName
                || isUnconfirmedFallback)
              && !selectedShareTarget
              && !sharedHashRestorePending
            ) {
              restoreLastTabRef.current(selectedServerId, postMergeNavigable.map((s) => s.name));
            }
          }
        } else if (activeSessionRef.current && !postMergeNavigable.some((s) => s.name === activeSessionRef.current)) {
          const hiddenActive = newSessions.find((s) => s.name === activeSessionRef.current);
          const replacement = hiddenActive
            ? postMergeNavigable.find((s) => s.project === hiddenActive.project)
            : null;
          const restoredForFallback = isUnconfirmedFallback
            && !selectedShareTarget
            && !sharedHashRestorePending
            ? restoreLastTabRef.current(selectedServerId, navigableNewSessions.map((s) => s.name))
            : null;
          if (!restoredForFallback) {
            const nextName = replacement?.name ?? null;
            setActiveSession(nextName, { remember: false });
            if (nextName && !isIncognitoMainSessionName(selectedServerId, nextName)) {
              const remembered = selectedShareTarget?.kind === 'server'
                ? readSharedServerSession(selectedServerId)
                : (!selectedShareTarget ? readServerSession(selectedServerId) : null);
              if (remembered && remembered !== nextName) {
                fallbackRestoredSessionRef.current = { serverId: selectedServerId, sessionName: nextName };
              }
            }
          }
        } else if ((!activeSessionRef.current || isUnconfirmedFallback) && !selectedShareTarget && !sharedHashRestorePending) {
          // Nothing selected yet (slow/failed REST), or only an unconfirmed
          // temporary fallback is showing: restore the remembered/incognito tab
          // once this list contains it.
          restoreLastTabRef.current(selectedServerId, navigableNewSessions.map((s) => s.name));
        }
      }
      if (msg.type === 'terminal.diff') {
        diffApplyersRef.current.dispatch(msg.diff.sessionName, msg.diff);
        // Scan terminal lines for model keywords (catches Codex footer, fallback for all agents)
        const sessionName = msg.diff.sessionName;
        const stripped = msg.diff.lines.map(([, l]: [unknown, string]) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')).join(' ').toLowerCase();
        // Detect models from terminal output
        const claudeModel: string | null =
          stripped.includes('fable') ? 'fable' :
          stripped.includes('opus') ? 'opus[1M]' :
          stripped.includes('sonnet') ? 'sonnet' :
          stripped.includes('haiku') ? 'haiku' : null;
        const gptMatch = stripped.match(/\b(gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*)\b/);
        const geminiMatch = stripped.match(/\b(gemini[- ]\d[\w.-]*)\b/);
        const detected = claudeModel ?? (gptMatch ? gptMatch[1] : null) ?? (geminiMatch ? geminiMatch[1] : null);
        if (detected) {
          recordDetectedModel(sessionName, detected);
        }
      }
      // Detect model from JSONL usage.update events (authoritative, overrides terminal scan)
      if (msg.type === 'timeline.event') {
        const event = msg.event;
        ingestTimelineEventForCache(event, selectedServerId, { live: true });
        watchProjectionStore.handleTimelineEvent(event);
        if (isRunningTimelineEvent(event) && !event.sessionId.startsWith('deck_sub_')) {
          const current = sessionsRef.current.find((session) => session.name === event.sessionId);
          const incomingGeneration = event.payload?.activityGeneration as ActivityGenerationLike;
          if (current
            && !isOlderActivityGeneration(incomingGeneration, current.activityGeneration)
            && current.state !== 'running') {
            setSessions((prev) => markSessionRunningIfNeeded(prev, event.sessionId));
          }
        }
        // A repeat of an idle edge already handled (idle after idle with only
        // telemetry between) neither flashes nor alerts nor re-renders the app.
        const repeatedIdle = noteLiveIdleSignal(liveIdleSessionsRef.current, event);
        if (isIdleSessionStateTimelineEvent(event) && !repeatedIdle) {
          flashIdleSession(event.sessionId);
          if (!event.sessionId.startsWith('deck_sub_')) {
            triggerIdleAlert(event.sessionId);
          }
        }
        const isAskToolCall = event.type === 'tool.call' && isAskQuestionToolCallPayload(event.payload);
        const liveAskQuestions = event.type === 'ask.question'
          ? normalizeAskQuestionsPayload(event.payload.questions)
          : isAskToolCall
            ? extractAskQuestionsFromToolCallPayload(event.payload)
            : null;
        if (event.type === 'ask.question' || (isAskToolCall && liveAskQuestions && liveAskQuestions.length > 0)) {
          const normalizedQuestions = liveAskQuestions ?? [];
          const toolUseId = resolveAskQuestionEventToolUseId(event);
          const nonBlockingAsk = isInteractiveNonBlockingAskEvent(event);
          const askKind: 'native' | 'mcp' | 'mcp_fallback' = isAskToolCall
            ? (isAsyncFallbackMcpAskToolCallEvent(event) ? 'mcp_fallback' : 'native')
            : (event.payload?.mcpAskUser === true ? 'mcp' : 'native');
          const waitMs = typeof event.payload.waitMs === 'number' ? event.payload.waitMs : undefined;
          const eventId = typeof event.eventId === 'string' && event.eventId.trim().length > 0
            ? event.eventId.trim()
            : undefined;
          const cardKey = getPendingQuestionKey(event.sessionId, toolUseId, eventId);
          if (nonBlockingAsk) {
            clearBlockingSuppression(targetServerId, cardKey);
          }
          const isDismissed = Boolean(
            getDismissedQuestionsForServer(targetServerId)?.has(cardKey)
            || (!nonBlockingAsk && getBlockingSuppressedForServer(targetServerId)?.has(cardKey)),
          );
          const suppressAskPopup = isStaleLiveAskQuestionEvent(event);
          const liveEventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : undefined;
          if (!suppressAskPopup && !isDismissed) {
            upsertAskQuestionMeta(event.sessionId, toolUseId, eventId, nonBlockingAsk, liveEventTs, Date.now(), {
              askKind,
              ...(typeof waitMs === 'number' ? { waitMs } : {}),
            });
          }
          if (suppressAskPopup && hasPendingQuestionIdentity(toolUseId, eventId)) {
            markSuppressedLiveAskKey(targetServerId, cardKey);
          }
          if (
            !suppressAskPopup
            && !isDismissed
            && !isAskQuestionSessionVisible(event.sessionId, askQuestionUiStateRef.current)
          ) {
            historyPendingKeysRef.current.delete(cardKey);
            setPendingQuestions((prev) => {
              const now = Date.now();
              const next: PendingQuestion[] = [];
              let updatedExisting = false;
              for (const existing of prev) {
                const existingKey = getPendingQuestionKey(existing.sessionName, existing.toolUseId, existing.eventId);
                if (existingKey === cardKey) {
                  if (!pendingQuestionAtMapRef.current.has(cardKey)) {
                    pendingQuestionAtMapRef.current.set(cardKey, now);
                  }
                  if (liveEventTs !== undefined && !pendingQuestionEventTsMapRef.current.has(cardKey)) {
                    pendingQuestionEventTsMapRef.current.set(cardKey, liveEventTs);
                  }
                  next.push({
                    sessionName: event.sessionId,
                    toolUseId,
                    ...(eventId ? { eventId } : {}),
                    questions: normalizedQuestions,
                    ...(typeof waitMs === 'number' ? { waitMs } : {}),
                    ...(nonBlockingAsk ? { nonBlocking: true } : {}),
                    askKind,
                    ...(!nonBlockingAsk && existing.sawPostAskIdle ? { sawPostAskIdle: true } : {}),
                  });
                  updatedExisting = true;
                } else if (!existing.nonBlocking && !nonBlockingAsk && existing.sessionName === event.sessionId) {
                  pendingQuestionAtMapRef.current.delete(existingKey);
                  pendingQuestionEventTsMapRef.current.delete(existingKey);
                  askQuestionMetaByKeyRef.current.delete(existingKey);
                } else {
                  next.push(existing);
                }
              }
              if (!updatedExisting) {
                pendingQuestionAtMapRef.current.set(cardKey, now);
                if (liveEventTs !== undefined) {
                  pendingQuestionEventTsMapRef.current.set(cardKey, liveEventTs);
                }
                next.push({
                  sessionName: event.sessionId,
                  toolUseId,
                  ...(eventId ? { eventId } : {}),
                  questions: normalizedQuestions,
                  ...(typeof waitMs === 'number' ? { waitMs } : {}),
                  ...(nonBlockingAsk ? { nonBlocking: true } : {}),
                  askKind,
                });
              }
              return next;
            });
          }
          const notificationKey = JSON.stringify([targetServerId, cardKey]);
          const notified = notifiedAsyncQuestionsRef.current;
          const nonBlocking = nonBlockingAsk;
          if (!suppressAskPopup && (!nonBlocking || (!isDismissed && !notified.has(notificationKey)))) {
            if (nonBlocking) {
              notified.add(notificationKey);
              if (notified.size > 512) {
                const oldest = notified.values().next().value;
                if (oldest) notified.delete(oldest);
              }
            }
            const firstQuestion = normalizedQuestions
              .map((item) => item.question.trim())
              .find(Boolean) ?? '';
            const localSub = subSessions.find(s => s.sessionName === event.sessionId);
            const localMain = sessionsRef.current.find((s) => s.name === event.sessionId);
            const label = localSub?.label || localMain?.label || undefined;
            const parentLabel = localSub?.parentSession
              ? sessionsRef.current.find((s) => s.name === localSub.parentSession)?.label
              : undefined;
            const agentType = localSub?.type || localMain?.agentType || undefined;
            const displayProject = buildSessionToastLabel(event.sessionId, {
              label,
              parentLabel,
              project: localMain?.project ?? localSub?.parentSession ?? event.sessionId,
              agentType,
            });
            void watchProjectionStore.pushDurableEvent({
              type: 'ask.question',
              session: event.sessionId,
              serverId: selectedServerId,
              title: displayProject,
              message: firstQuestion || 'Waiting for your answer',
              ...(agentType ? { agentType } : {}),
              ...(label ? { label } : {}),
              ...(parentLabel ? { parentLabel } : {}),
            });
          }
        }
        // Auto-dismiss a stale question card only once the model's turn is
        // actually done (session idle). The SDK self-continues if the question
        // goes unanswered, but answering is interrupt-based — so we KEEP the card
        // up the whole time the model is working on its auto-choice, letting the
        // user override it mid-run. The grace ignores an idle "blip" at the
        // instant the question's tool call pauses the turn.
        if (isIdleSessionStateTimelineEvent(event)) {
          const now = Date.now();
          for (const [metaKey, meta] of askQuestionMetaByKeyRef.current) {
            if (meta.sessionName !== event.sessionId || meta.nonBlocking) continue;
            const dismissMeta = shouldDismissPendingQuestion(
              { sessionName: meta.sessionName, askedAt: meta.askedAt, waitMs: meta.waitMs },
              { sessionId: event.sessionId, sessionIdle: true },
              now,
            );
            if (dismissMeta) {
              askQuestionMetaByKeyRef.current.delete(metaKey);
            } else if (!meta.sawPostAskIdle) {
              askQuestionMetaByKeyRef.current.set(metaKey, { ...meta, sawPostAskIdle: true });
            }
          }
          setPendingQuestions((prev) => {
            let changed = false;
            const next: PendingQuestion[] = [];
            for (const pq of prev) {
              const cardKey = getPendingQuestionKey(pq.sessionName, pq.toolUseId, pq.eventId);
              const dismiss = !pq.nonBlocking && shouldDismissPendingQuestion(
                {
                  sessionName: pq.sessionName,
                  askedAt: pendingQuestionAtMapRef.current.get(cardKey) ?? now,
                  waitMs: pq.waitMs,
                },
                { sessionId: event.sessionId, sessionIdle: true },
                now,
              );
              if (dismiss) {
                pendingQuestionAtMapRef.current.delete(cardKey);
                pendingQuestionEventTsMapRef.current.delete(cardKey);
                askQuestionMetaByKeyRef.current.delete(cardKey);
                changed = true;
                continue;
              }
              if (!pq.nonBlocking && pq.sessionName === event.sessionId && !pq.sawPostAskIdle) {
                next.push({ ...pq, sawPostAskIdle: true });
                changed = true;
              } else {
                next.push(pq);
              }
            }
            return changed ? next : prev;
          });
        }
        if (event.type === 'user.message' && !event.sessionId.startsWith('deck_sub_')) {
          // A drained message enters the timeline as user.message carrying the
          // post-drain queue version. Advancing the baseline here (even when no
          // entry needs removal) guarantees a later stale snapshot can't
          // resurrect it, regardless of which drain event arrives first.
          const incomingVersion = extractTransportPendingVersion(event.payload.pendingMessageVersion);
          setSessions((prev) => prev.map((s) => {
            if (s.name !== event.sessionId) return s;
            const incomingGeneration = event.payload.activityGeneration as ActivityGenerationLike;
            if (isOlderActivityGeneration(incomingGeneration, s.activityGeneration)) return s;
            const nextQueue = removeTransportPendingEntryForUserMessage(
              s.transportPendingMessageEntries,
              s.transportPendingMessages,
              {
                clientMessageId: event.payload.clientMessageId,
                commandId: event.payload.commandId,
                text: event.payload.text,
              },
              event.sessionId,
            );
            const advancedVersion = nextTransportQueueVersion(s.transportPendingMessageVersion, incomingVersion);
            const settledId = typeof event.payload.clientMessageId === 'string' ? event.payload.clientMessageId.trim() : '';
            const settledIds = settledId
              ? [...new Set([...(s.transportPendingSettledMessageIds ?? []), settledId])].sort()
              : s.transportPendingSettledMessageIds;
            if (!nextQueue.changed) {
              return advancedVersion === s.transportPendingMessageVersion && settledIds === s.transportPendingSettledMessageIds
                ? s
                : {
                  ...s,
                  transportPendingMessageVersion: advancedVersion,
                  ...(event.payload.activityGeneration !== undefined
                    ? { activityGeneration: incomingGeneration }
                    : {}),
                  ...(settledIds ? { transportPendingSettledMessageIds: settledIds } : {}),
                };
            }
            return {
              ...s,
              state: s.state === 'queued' && nextQueue.messages.length === 0 ? 'running' as SessionInfo['state'] : s.state,
              transportPendingMessages: nextQueue.messages,
              transportPendingMessageEntries: nextQueue.entries,
              transportPendingMessageVersion: advancedVersion,
              ...(event.payload.activityGeneration !== undefined
                ? { activityGeneration: incomingGeneration }
                : {}),
              ...(settledIds ? { transportPendingSettledMessageIds: settledIds } : {}),
            };
          }));
        }
        // Sync session state from live timeline events (running/idle)
        if (event.type === 'session.state' && !event.sessionId.startsWith('deck_sub_')) {
          const liveState = String(event.payload.state ?? '');
          if (liveState === 'queued' || liveState === 'running' || liveState === 'idle') {
            // A frame that repeats what the record already says must not
            // re-render the app and every mounted pane (updateSessionIfChanged
            // returns the same array, so setSessions bails out).
            setSessions((prev) => updateSessionIfChanged(prev, event.sessionId, (s) => {
              const incomingGeneration = (event.payload as Record<string, unknown>).activityGeneration as ActivityGenerationLike;
              if (isOlderActivityGeneration(incomingGeneration, s.activityGeneration)) return s;
              const queuePatch = buildTransportPendingSyncPatch({
                transportPendingMessages: s.transportPendingMessages,
                transportPendingMessageEntries: s.transportPendingMessageEntries,
                transportPendingMessageVersion: s.transportPendingMessageVersion,
                queueEpoch: s.queueEpoch,
                queueAuthorityId: s.queueAuthorityId,
                failedMessageEntries: s.failedMessageEntries,
                transportPendingSettledMessageIds: s.transportPendingSettledMessageIds,
              }, event.payload as Record<string, unknown>, event.sessionId);
              return {
                ...s,
                ...(event.payload.activityGeneration !== undefined
                  ? { activityGeneration: incomingGeneration }
                  : {}),
                state: liveState as SessionInfo['state'],
                ...queuePatch,
              };
            }));
          } else if (liveState === 'error') {
            const errorDetail = typeof event.payload.error === 'string' && event.payload.error.trim()
              ? event.payload.error.trim()
              : null;
            setSessions((prev) => updateSessionIfChanged(prev, event.sessionId, (s) => (
              { ...s, state: 'error' as SessionInfo['state'], error: errorDetail ?? s.error ?? null }
            )));
          }
        }
        if (event.type === 'session.state' && String(event.payload.state ?? '') === 'idle') {
          setSharedActiveDispatchIds((previous) => {
            if (!previous.has(event.sessionId)) return previous;
            const next = new Map(previous);
            next.delete(event.sessionId);
            return next;
          });
        }
        if (event.type === 'session.state') {
          const liveState = String(event.payload.state ?? '');
          if (liveState) watchProjectionStore.updateSessionState(event.sessionId, liveState, false);
        }
        if (event.type === 'usage.update') {
          const currentRawTarget = event.sessionId.startsWith('deck_sub_')
            ? rawSubSessionsRef.current.find((candidate) => candidate.sessionName === event.sessionId)
            : sessionsRef.current.find((candidate) => candidate.name === event.sessionId);
          if (doesTimelineEventMatchSessionInstance(event, currentRawTarget)) {
            const payload = event.payload as { inputTokens?: number; cacheTokens?: number; outputTokens?: number; contextWindow?: number; contextWindowSource?: UsageContextWindowSource; model?: string };
            // Model detection
            if (payload.model) {
              const rawModel = String(payload.model);
              const modelStr = rawModel.toLowerCase();
              // Preserve the full Claude id (e.g. "claude-opus-4-8") so the ctx-bar
              // label can surface the version ("opus-4.8"). The model picker still
              // normalizes this to its canonical option via
              // normalizeClaudeCodeModelId, so selection is unaffected.
              const claudeM: string | null =
                (modelStr.includes('opus') || modelStr.includes('sonnet') || modelStr.includes('haiku'))
                  ? rawModel
                  : null;
              const gptM = modelStr.match(/\b(gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*)\b/);
              const gemM = modelStr.match(/\b(gemini[- ]\d[\w.-]*)\b/);
              const det = claudeM
                ?? (gptM ? gptM[1] : null)
                ?? (gemM ? gemM[1] : null)
                ?? (isDaemonModelSwitchUsagePayload(payload) ? rawModel.trim() : null);
              if (det) {
                recordDetectedModel(event.sessionId, det);
              }
              if (isDaemonModelSwitchUsagePayload(payload)) {
                setPendingDaemonModelSwitches((prev) =>
                  recordPendingDaemonModelSwitch(prev, event.sessionId, rawModel, currentRawTarget, event),
                );
              }
            }
            // Track usage data for all sub-sessions (ctx bar in collapsed buttons)
            if (event.sessionId.startsWith('deck_sub_')) {
              const sub = subSessionsRef.current.find((candidate) => candidate.sessionName === event.sessionId);
              const detectedModel = detectedModelsRef.current.get(event.sessionId);
              const legacyCodexModel = loadLegacyCodexModelPreferenceForModelessSession(sub, detectedModel, payload.model);
              const effectiveModel = resolveSubUsageUpdateDisplayModel(
                payload,
                sub,
                detectedModel,
                payload.model,
                legacyCodexModel,
              );
              const displayPayload = effectiveModel && payload.model !== effectiveModel
                ? { ...payload, model: effectiveModel }
                : payload;
              // Token usage arrives at up to 25 Hz per session; commit it in one
              // batch per interval instead of re-rendering the app per frame.
              subUsageBatcherRef.current?.push(event.sessionId, (current) => mergeUsageUpdate(current, displayPayload as Record<string, unknown>));
            }
          }
        }
      }
      if (msg.type === 'terminal.history') {
        const applyHistory = historyApplyersRef.current.get(msg.sessionName);
        applyHistory?.(msg.content);
      }
      if (msg.type === 'session.idle') {
        const sessionName = msg.session as string;
        if (!sessionName) return;
        watchProjectionStore.onSessionIdle(sessionName);
        void watchProjectionStore.pushDurableEvent({
          type: 'session.idle',
          session: sessionName,
          serverId: selectedServerId,
          title: msg.project,
          agentType: msg.agentType,
          label: msg.label,
          parentLabel: msg.parentLabel,
        });
        // Format: label(type)@mainSession — fallback to local subSessions label, then agentType
        const localSub = subSessions.find(s => s.sessionName === sessionName);
        const label = (msg.label as string | undefined) || localSub?.label || undefined;
        const parentLabel = msg.parentLabel as string | undefined;
        const agentType = (msg.agentType as string | undefined) || localSub?.type || undefined;
        const rawProject = (msg.project as string) || sessionName;
        const displayProject = buildSessionToastLabel(sessionName, {
          label,
          parentLabel,
          project: rawProject,
          agentType,
        });
        if (!sessionName.startsWith('deck_sub_')) {
          // Main session: update state + tab alert
          setSessions((prev) => updateSessionIfChanged(prev, sessionName, (s) => ({ ...s, state: 'idle' as SessionInfo['state'] })));
          // Flash the tab — active tabs auto-clear after the pulse and clear immediately on tab switch
          triggerIdleAlert(sessionName);
        }
        flashIdleSession(sessionName);
        // Always show a toast (main + sub sessions)
        const id = Date.now();
        setToasts((prev) => [...prev, { id, sessionName, project: displayProject, kind: 'idle' }]);
        setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000);
      }
      if (msg.type === 'session.notification') {
        void watchProjectionStore.pushDurableEvent({
          type: 'session.notification',
          session: msg.session,
          serverId: selectedServerId,
          title: msg.title,
          message: msg.message,
          agentType: msg.agentType,
          label: msg.label,
          parentLabel: msg.parentLabel,
        });
        const sessionName = msg.session;
        const localSub = subSessions.find(s => s.sessionName === sessionName);
        const label = (msg.label as string | undefined) || localSub?.label || undefined;
        const parentLabel = msg.parentLabel as string | undefined;
        const agentType = (msg.agentType as string | undefined) || localSub?.type || undefined;
        const rawProject = msg.project || sessionName;
        const displayProject = buildSessionToastLabel(sessionName, {
          label,
          parentLabel,
          project: rawProject,
          agentType,
        });
        const id = Date.now();
        setToasts((prev) => [...prev, { id, sessionName, project: displayProject, kind: 'notification', title: msg.title, message: msg.message }]);
        setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 8000);
      }
      if (msg.type === 'session.error') {
        const errTargetSession = typeof msg.sessionName === 'string' && msg.sessionName
          ? msg.sessionName
          : (typeof msg.session === 'string' && msg.session
            ? msg.session
            : (typeof msg.id === 'string' && msg.id ? `deck_sub_${msg.id}` : ''));
        if (msg.errorCode === CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE) {
          const id = Date.now() + Math.random();
          setToasts((prev) => [...prev, {
            id,
            sessionName: errTargetSession,
            project: msg.project ?? '',
            kind: 'error',
            title: trans('ccPreset.codexChatIncompatible'),
          }]);
          setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
        }
        if (!isIncognitoSession(msg) && !(errTargetSession && isIncognitoTimelineSession(selectedServerId, errTargetSession))) {
          void watchProjectionStore.pushDurableEvent({
            type: 'session.error',
            project: msg.project ?? '',
            message: msg.errorCode === CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE
              ? trans('ccPreset.codexChatIncompatible')
              : msg.message,
          });
        }
      }
      if (msg.type === 'subsession.created' || msg.type === SUBSESSION_CREATED_BATCH_MSG) {
        const items = msg.type === SUBSESSION_CREATED_BATCH_MSG
          ? (Array.isArray(msg.items) ? msg.items : [])
          : [msg];
        const activeTarget = selectedShareTargetRef.current;
        const activeTargetKey = activeTarget ? shareTargetKey(activeTarget) : null;
        if (activeTargetKey) {
          const createdIds = items
            .map((item) => (typeof item.id === 'string' ? item.id : ''))
            .filter(Boolean);
          if (createdIds.length > 0) {
            setAuthorizedScopedSubState((prev) => {
              if (prev.targetKey !== activeTargetKey) return prev;
              if (createdIds.every((id) => prev.ids.has(id))) return prev;
              const next = new Set(prev.ids);
              for (const id of createdIds) next.add(id);
              return { ...prev, ids: next };
            });
          }
        }
        for (const item of items) {
          if (isIncognitoSession(item)) continue;
          watchProjectionStore.addSubSession({
            sessionName: item.sessionName,
            sessionType: item.sessionType,
            state: item.state,
            label: item.label,
            parentSession: item.parentSession,
          }, selectedServerId);
        }
      }
      if (msg.type === 'subsession.removed') {
        watchProjectionStore.removeSubSession(msg.sessionName);
      }
      if (msg.type === 'discussion.started') {
        clearPendingStartTimer(msg.requestId);
        setDiscussions((prev) => {
          const idx = matchDiscussionIndex(prev, msg);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = reconcileDiscussionEntry(prev[idx], {
              id: msg.discussionId,
              state: 'setup',
              topic: msg.topic,
              maxRounds: msg.maxRounds,
              totalHops: msg.totalHops,
              filePath: msg.filePath,
              sharedActor: msg.sharedActor,
            });
            return next;
          }
          return [...prev, {
            id: msg.discussionId, requestId: msg.requestId, topic: msg.topic, state: 'setup',
            currentRound: 0, maxRounds: msg.maxRounds, completedHops: 0,
            totalHops: msg.totalHops ?? 0, startedAt: Date.now(),
            sharedActor: msg.sharedActor,
          }];
        });
      }
      if (msg.type === 'discussion.update') {
        clearPendingStartTimer(msg.requestId);
        setDiscussions((prev) => {
          const idx = matchDiscussionIndex(prev, msg);
          if (idx < 0) return prev;
          const next = [...prev];
          next[idx] = reconcileDiscussionEntry(prev[idx], {
            id: msg.discussionId,
            state: msg.state,
            currentRound: msg.currentRound,
            maxRounds: msg.maxRounds,
            completedHops: msg.completedHops,
            totalHops: msg.totalHops,
            currentSpeaker: msg.currentSpeaker ?? undefined,
            filePath: msg.filePath,
            sharedActor: msg.sharedActor,
          });
          return next;
        });
      }
      if (msg.type === 'discussion.done') {
        const doneId = typeof msg.discussionId === 'string' ? msg.discussionId : '';
        if (doneId) {
          const timer = discussionStopTimersRef.current.get(doneId);
          if (timer) { clearTimeout(timer); discussionStopTimersRef.current.delete(doneId); }
          setNonDevStoppingDiscussionIds((prev) => { if (!prev.has(doneId)) return prev; const next = new Set(prev); next.delete(doneId); return next; });
          setNonDevFailedStopDiscussionIds((prev) => { if (!prev.has(doneId)) return prev; const next = new Set(prev); next.delete(doneId); return next; });
        }
        setDiscussions((prev) => {
          const idx = matchDiscussionIndex(prev, msg);
          if (idx < 0) return prev;
          const next = [...prev];
          next[idx] = reconcileDiscussionEntry(prev[idx], { state: 'done', conclusion: msg.conclusion, filePath: msg.filePath });
          return next;
        });
        if (typeof msg.discussionId === 'string') scheduleClassicDiscussionCleanup(msg.discussionId);
      }
      if (msg.type === 'discussion.error') {
        clearPendingStartTimer(msg.requestId);
        // Map the daemon's stable error token to a localized key; the raw error
        // string is kept only as rawError (never rendered) — initiator-only toast.
        const reasonKey = discussionErrorReasonKey(msg.error);
        let matchedId: string | undefined;
        setDiscussions((prev) => {
          const idx = matchDiscussionIndex(prev, msg);
          if (idx < 0) return prev;
          matchedId = prev[idx].id;
          const next = [...prev];
          next[idx] = reconcileDiscussionEntry(prev[idx], {
            state: 'failed',
            displayReasonKey: reasonKey,
            rawError: typeof msg.error === 'string' ? msg.error : undefined,
          });
          return next;
        });
        if (shouldToastDiscussionError(msg.requestId, initiatedRequestIdsRef.current)) {
          initiatedRequestIdsRef.current.delete(msg.requestId as string);
          pushDiscussionFailureToast(reasonKey);
        }
        if (matchedId) scheduleClassicDiscussionCleanup(matchedId);
      }
      if (msg.type === 'discussion.list') {
        const liveIds = new Set(
          ((msg.discussions ?? []) as Array<{ id?: unknown }>)
            .map((d) => (typeof d.id === 'string' ? d.id : ''))
            .filter(Boolean),
        );
        setNonDevStoppingDiscussionIds((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const id of prev) {
            if (!id.startsWith('p2p_') && !liveIds.has(id)) {
              const timer = discussionStopTimersRef.current.get(id);
              if (timer) { clearTimeout(timer); discussionStopTimersRef.current.delete(id); }
              next.delete(id);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        // Single requestId-aware reconciler: preserve unresolved pending entries,
        // merge present entries in place (no daemon-shaped replacement), keep
        // terminal history + p2p_ entries, drop resolved active classic entries
        // absent from the live set (finished daemon-side).
        setDiscussions((prev) => reconcileClassicList(
          prev,
          (msg.discussions ?? []) as Array<Record<string, unknown> & { id: string; requestId?: string }>,
          (item) => ({
            ...(item as Record<string, unknown>),
            id: item.id as string,
            topic: (item.topic as string) ?? '',
            state: (item.state as string) ?? 'setup',
            currentRound: (item.currentRound as number) ?? 0,
            maxRounds: (item.maxRounds as number) ?? 3,
            completedHops: 0,
            totalHops: 0,
          }) as (typeof prev)[number],
        ));
      }
      // ── P2P Quick Discussion progress → map to discussions state ──────────
      if (msg.type === P2P_WORKFLOW_MSG.CONFLICT) {
        // Active P2P run exists — notify user
        showErrorToast(
          trans('p2p.conflict_alert') ||
          'A P2P discussion is already running. Your message was sent as a regular message instead. Wait for the current discussion to finish, or stop it first.',
        );
      }
      if ((msg.type === P2P_WORKFLOW_MSG.RUN_UPDATE || msg.type === P2P_WORKFLOW_MSG.RUN_SAVE) && msg.run) {
        const entry = mapP2pRunToDiscussion(msg.run as Record<string, any>);
        setDiscussions((prev) => {
          const existing = prev.find((d) => d.id === entry.id);
          return existing
            ? prev.map((d) => d.id === entry.id ? mergeP2pDiscussionUpdate(d, entry) : d)
            : [...prev, entry];
        });

        // Auto-cleanup completed/failed P2P entries after 30s
        if (entry.state === 'done' || entry.state === 'failed') {
          setTimeout(() => {
            setDiscussions((prev) => prev.filter((d) => d.id !== entry.id));
          }, 120_000);
        }
      }
      if (msg.type === P2P_WORKFLOW_MSG.CANCEL_RESPONSE && msg.runId) {
        const discId = `p2p_${msg.runId}`;
        const stopTimer = discussionStopTimersRef.current.get(discId);
        if (stopTimer) {
          clearTimeout(stopTimer);
          discussionStopTimersRef.current.delete(discId);
        }
        setNonDevStoppingDiscussionIds((prev) => {
          if (!prev.has(discId)) return prev;
          const next = new Set(prev);
          next.delete(discId);
          return next;
        });
        if (msg.ok) {
          setNonDevFailedStopDiscussionIds((prev) => {
            if (!prev.has(discId)) return prev;
            const next = new Set(prev);
            next.delete(discId);
            return next;
          });
          setDiscussions((prev) => prev.filter((d) => d.id !== discId));
        } else {
          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(discId));
        }
      }
      const msgType = String((msg as { type?: unknown }).type ?? '');
      if (msgType === OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE) {
        const respRequestId = typeof (msg as { requestId?: unknown }).requestId === 'string'
          ? (msg as { requestId: string }).requestId
          : '';
        const reqMeta = respRequestId
          ? machineAutoDeliverListRequestsRef.current.get(respRequestId)
          : undefined;
        if (respRequestId) machineAutoDeliverListRequestsRef.current.delete(respRequestId);
        const rawRows = Array.isArray((msg as { rows?: unknown }).rows)
          ? (msg as unknown as { rows: unknown[] }).rows
          : [];
        const rows = rawRows
          .map(normalizeOpenSpecAutoDeliverListRow)
          .filter((row): row is NonNullable<ReturnType<typeof normalizeOpenSpecAutoDeliverListRow>> => row !== null);
        const activeShareTarget = selectedShareTargetRef.current;
        const activeShareRole = selectedShareCoverageRoleRef.current;
        const canStopFromShare = !activeShareTarget || activeShareRole === 'participant';
        const isAuthoritativeList = (msg as { authoritative?: unknown }).authoritative === true;
        const hasListError = typeof (msg as { error?: unknown }).error === 'string'
          && Boolean((msg as { error: string }).error.trim());
        const scopedSession = reqMeta?.sessionName ?? null;
        if (hasListError) {
          return;
        }
        // On shared connections (including whole-server shares talking to an older
        // server that rejects targetless LIST_REQUEST with rows=[] and no
        // `authoritative: true`), an unconfirmed empty targetless response must
        // never clear already-projected runs. Preserve active runs and issue
        // participant-scoped session queries when on a whole-server share.
        if (scopedSession === null && activeShareTarget && rows.length === 0 && !isAuthoritativeList) {
          if (activeShareTarget.kind === 'server' && reqMeta?.allowScopedFallback && wsRef.current?.connected) {
            try {
              sendParticipantScopedAutoDeliverListRequests(wsRef.current);
            } catch {
              // Ignore send errors; keep preserved runs.
            }
          }
          return;
        }
        const replaceWholeList = scopedSession === null && (!activeShareTarget || isAuthoritativeList);
        setMachineAutoDeliverRuns((prev) => {
          const next = replaceWholeList ? new Map<string, MachineAutoDeliverEntry>() : new Map(prev);
          if (scopedSession) {
            const activeRunIdsInResponse = new Set(
              rows
                .filter((r) => !isOpenSpecAutoDeliverTerminalStatus(r.status) && r.visibility !== 'conflict')
                .map((r) => r.runId),
            );
            for (const [existingRunId, existingEntry] of prev) {
              const belongsToScopedSession = existingEntry.sessionName === scopedSession
                || existingEntry.owningMainSessionName === scopedSession
                || existingEntry.launchedFromSessionName === scopedSession;
              if (belongsToScopedSession && !activeRunIdsInResponse.has(existingRunId)) {
                next.delete(existingRunId);
              }
            }
          }
          for (const row of rows) {
            if (isOpenSpecAutoDeliverTerminalStatus(row.status)) continue;
            if (row.visibility === 'conflict') continue;
            const existing = prev.get(row.runId);
            const rowSessionName = row.targetImplementationSessionName
              ?? row.launchedFromSessionName
              ?? row.owningMainSessionName
              ?? null;
            next.set(row.runId, {
              runId: row.runId,
              sessionName: rowSessionName,
              owningMainSessionName: row.owningMainSessionName ?? null,
              launchedFromSessionName: row.launchedFromSessionName ?? null,
              canStop: canStopFromShare,
              stopPending: existing?.stopPending ?? false,
              failed: existing?.failed ?? false,
              stopRequestId: existing?.stopRequestId ?? null,
            });
          }
          return next;
        });
      }
      if (
        msgType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH_ACK
        || msgType === OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION
        || msgType === OPENSPEC_AUTO_DELIVER_MSG.PROJECTION
        || msgType === OPENSPEC_AUTO_DELIVER_MSG.CONFLICT_SUMMARY
        || msgType === OPENSPEC_AUTO_DELIVER_MSG.TERMINAL
      ) {
        const proj = normalizeOpenSpecAutoDeliverProjection((msg as { projection?: unknown; run?: unknown }).projection ?? (msg as { run?: unknown }).run);
        if (proj && proj.runId) {
          const terminal = proj.terminal === true || isOpenSpecAutoDeliverTerminalStatus(proj.status);
          if (terminal) {
            const timer = machineAutoDeliverStopTimersRef.current.get(proj.runId);
            if (timer) {
              clearTimeout(timer);
              machineAutoDeliverStopTimersRef.current.delete(proj.runId);
            }
            setMachineAutoDeliverRuns((prev) => {
              if (!prev.has(proj.runId)) return prev;
              const next = new Map(prev);
              next.delete(proj.runId);
              return next;
            });
          } else if (proj.visibility !== 'conflict' && proj.canStop !== false) {
            setMachineAutoDeliverRuns((prev) => {
              const next = new Map(prev);
              const existing = prev.get(proj.runId);
              const canStopFromShare = !selectedShareTargetRef.current || selectedShareCoverageRoleRef.current === 'participant';
              next.set(proj.runId, {
                runId: proj.runId,
                sessionName: proj.targetImplementationSessionName ?? proj.launchedFromSessionName ?? proj.owningMainSessionName ?? null,
                owningMainSessionName: proj.owningMainSessionName ?? null,
                launchedFromSessionName: proj.launchedFromSessionName ?? null,
                canStop: canStopFromShare,
                stopPending: existing?.stopPending ?? false,
                failed: existing?.failed ?? false,
                stopRequestId: existing?.stopRequestId ?? null,
              });
              return next;
            });
          }
        }
      }
      if (msgType === OPENSPEC_AUTO_DELIVER_MSG.STOP_ACK) {
        const ackRaw = msg as { ok?: unknown; requestId?: unknown; projection?: unknown; runId?: unknown };
        const ackReqId = typeof ackRaw.requestId === 'string' ? ackRaw.requestId : null;
        const ackProj = normalizeOpenSpecAutoDeliverProjection(ackRaw.projection);
        const matchedRunId = ackProj?.runId ?? (typeof ackRaw.runId === 'string' ? ackRaw.runId : null);
        if (ackProj && (ackProj.terminal === true || isOpenSpecAutoDeliverTerminalStatus(ackProj.status))) {
          const timer = machineAutoDeliverStopTimersRef.current.get(ackProj.runId);
          if (timer) { clearTimeout(timer); machineAutoDeliverStopTimersRef.current.delete(ackProj.runId); }
          setMachineAutoDeliverRuns((prev) => {
            if (!prev.has(ackProj.runId)) return prev;
            const next = new Map(prev);
            next.delete(ackProj.runId);
            return next;
          });
        } else {
          setMachineAutoDeliverRuns((prev) => {
            let changed = false;
            const next = new Map(prev);
            for (const [id, entry] of prev.entries()) {
              if ((matchedRunId && id === matchedRunId) || (ackReqId && entry.stopRequestId === ackReqId)) {
                const timer = machineAutoDeliverStopTimersRef.current.get(id);
                if (timer) { clearTimeout(timer); machineAutoDeliverStopTimersRef.current.delete(id); }
                if (ackRaw.ok === false) {
                  next.set(id, { ...entry, stopPending: false, failed: true, stopRequestId: null });
                } else {
                  next.set(id, { ...entry, stopPending: false, failed: false, stopRequestId: null });
                }
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      }
      if (msg.type === P2P_WORKFLOW_MSG.STATUS_RESPONSE) {
        const runs = Array.isArray(msg.runs)
          ? msg.runs
          : msg.run
            ? [msg.run]
            : [];
        const mapped = runs.map((run) => mapP2pRunToDiscussion(run as Record<string, any>));
        setDiscussions((prev) => mergeP2pStatusResponseDiscussions(prev, mapped, {
          runId: typeof msg.runId === 'string' ? msg.runId : undefined,
          runFound: !!msg.run,
          fullList: Array.isArray(msg.runs) && typeof (msg as Record<string, unknown>).error !== 'string',
        }));
      }
      if (msg.type === REPO_MSG.DETECTED || msg.type === REPO_MSG.DETECT_RESPONSE) {
        const dir = msg.projectDir as string;
        if (dir) {
          // Normalize shape: repo.detected wraps in { context }, detect_response spreads at top level.
          const context = (msg as any).context ?? msg;
          const normalized = { ...context, context, projectDir: dir };
          const ownerServerId = selectedServerIdRef.current;
          repoContextsOwnerServerIdRef.current = ownerServerId;
          setRepoContexts((prev) => {
            const next = new Map(prev);
            next.set(dir, normalized);
            if (ownerServerId) {
              repoContextsByServerRef.current.delete(ownerServerId);
              repoContextsByServerRef.current.set(ownerServerId, next);
            }
            return next;
          });
          const sessionIds = new Set<string>();
          for (const session of sessionsRef.current) {
            if (session.projectDir === dir) sessionIds.add(session.name);
          }
          for (const sub of subSessionsRef.current) {
            if (sub.cwd === dir) sessionIds.add(sub.sessionName);
          }
          const activeSessionObj = activeSessionRef.current
            ? sessionsRef.current.find((s) => s.name === activeSessionRef.current)
            : null;
          if (activeSessionObj) {
            const activeName = activeSessionObj.name;
            const activeDir = activeSessionObj.projectDir;
            if (activeDir === dir || dir === FS_SESSION_ROOT_PATH) {
              sessionIds.add(activeName);
            }
          }
          if (sessionIds.size === 0) {
            ingestSessionRepoContext({ projectDir: dir, serverId: ownerServerId, context });
          } else {
            for (const sessionId of sessionIds) {
              ingestSessionRepoContext({ sessionId, projectDir: dir, serverId: ownerServerId, context });
              if (dir !== FS_SESSION_ROOT_PATH) {
                ingestSessionRepoContext({ sessionId, projectDir: FS_SESSION_ROOT_PATH, serverId: ownerServerId, context });
              } else if (activeSessionObj?.projectDir) {
                ingestSessionRepoContext({ sessionId, projectDir: activeSessionObj.projectDir, serverId: ownerServerId, context });
              }
            }
          }
        }
      }
      if (msg.type === REPO_MSG.ERROR) {
        // Store error status so the auto-detect effect can stop retrying for terminal errors
        // and SubSessionBar can show appropriate state (dimmed button or hidden)
        const error = (msg as any).error as string;
        const dir = (msg as any).projectDir as string;
        if (dir && error) {
          const status = error === 'invalid_params' ? 'cli_error'
            : error === 'cli_missing' ? 'cli_missing'
            : error === 'unauthorized' ? 'unauthorized'
            : error === 'cli_outdated' ? 'cli_outdated'
            : error === 'cli_error' ? 'cli_error'
            : null;
          if (status) {
            const ownerServerId = selectedServerIdRef.current;
            repoContextsOwnerServerIdRef.current = ownerServerId;
            setRepoContexts((prev) => {
              const next = new Map(prev);
              next.set(dir, { status, context: { status }, projectDir: dir });
              if (ownerServerId) {
                repoContextsByServerRef.current.delete(ownerServerId);
                repoContextsByServerRef.current.set(ownerServerId, next);
              }
              return next;
            });
          }
        }
      }
      {
        // Daemon-upgrade badge lifecycle (pure reducer): UPGRADING begins it
        // (so the version shows "upgrading…" through the restart instead of a
        // bare offline flash); ONLINE/RECONNECTED — the possibly-upgraded daemon
        // is back — clears it; anything else leaves it untouched (undefined).
        const upgradingNext = nextDaemonUpgradingState(
          msg.type,
          (msg as { targetVersion?: unknown }).targetVersion,
        );
        if (upgradingNext !== undefined) {
          setDaemonUpgrading(upgradingNext);
          if (daemonUpgradingTimerRef.current) {
            clearTimeout(daemonUpgradingTimerRef.current);
            daemonUpgradingTimerRef.current = null;
          }
          if (upgradingNext) {
            // Safety auto-clear: if the daemon never reconnects (failed install)
            // don't strand the badge forever. Reconnect/online clears it sooner.
            daemonUpgradingTimerRef.current = setTimeout(() => {
              daemonUpgradingTimerRef.current = null;
              setDaemonUpgrading(null);
            }, DAEMON_UPGRADING_MAX_MS);
          }
        }
      }
      if (msg.type === DAEMON_MSG.UPGRADE_BLOCKED) {
        if (selectedServerId) {
          setDaemonUpgradeRequests((previous) => ({
            ...previous,
            [selectedServerId]: {
              phase: 'failed',
              blockedReason: msg.reason,
              ...(msg.activeSessionNames?.length ? { blockedSessionNames: msg.activeSessionNames.slice(0, 5) } : {}),
            },
          }));
        }
        const now = Date.now();
        if (shouldShowDaemonUpgradeBlockedToast(lastUpgradeBlockedToastRef.current, msg.reason, now)) {
          lastUpgradeBlockedToastRef.current = { reason: msg.reason, shownAt: now };
          const message = trans(daemonUpgradeBlockedToastKey(msg.reason));
          const id = Date.now() + Math.random();
          setToasts((prev) => [...prev, {
            id,
            sessionName: '',
            project: '',
            kind: 'notification',
            title: trans('toast.upgrade_blocked_title'),
            message,
          }]);
          setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
        }
      }
      if (msg.type === DAEMON_MSG.DISCONNECTED) {
        // Mark projection stale immediately — that's just a data-freshness
        // hint, not the user-facing status badge. But do NOT flip the
        // "Daemon Offline" badge yet: the server side still has a
        // RECONNECT_GRACE_MS window during which the daemon can reconnect
        // and inflight commands are replayed without surfacing any failure.
        // Matching that grace period here prevents the badge from flashing
        // on every pod restart / brief network blip while the user's turn
        // is actually landing fine. If the daemon does stay gone, the
        // server will broadcast MSG_DAEMON_OFFLINE (no reconnect event) and
        // this timer fires, putting the badge into the Daemon-Offline
        // state. RECONNECTED / session_list clear the timer below.
        watchProjectionStore.setSnapshotStatus('stale');
        if (daemonOfflineGraceTimerRef.current) clearTimeout(daemonOfflineGraceTimerRef.current);
        daemonOfflineGraceTimerRef.current = setTimeout(() => {
          daemonOfflineGraceTimerRef.current = null;
          setDaemonOnline(false);
          setServers((prev) => markServerOffline(prev, selectedServerId));
        }, RECONNECT_GRACE_MS);
      }
      if (msg.type === MSG_DAEMON_ONLINE || msg.type === DAEMON_MSG.RECONNECTED) {
        void checkForAppUpdate();
        if (daemonOfflineGraceTimerRef.current) {
          clearTimeout(daemonOfflineGraceTimerRef.current);
          daemonOfflineGraceTimerRef.current = null;
        }
        // (The upgrading badge is cleared by the reducer block above, which also
        // handles ONLINE/RECONNECTED.)
        setDaemonOnline(true);
        if (selectedServerId) {
          setDaemonUpgradeRequests((previous) => {
            const current = previous[selectedServerId];
            if (!current || (current.phase !== 'requesting' && current.phase !== 'sent')) return previous;
            return { ...previous, [selectedServerId]: { phase: 'idle' } };
          });
        }
        setServers((prev) => markServerDaemonActivity(prev, selectedServerId));
      }
      if (msg.type === MSG_DAEMON_OFFLINE) {
        if (daemonOfflineGraceTimerRef.current) {
          clearTimeout(daemonOfflineGraceTimerRef.current);
          daemonOfflineGraceTimerRef.current = null;
        }
        if (sessionListRetryRef.current) {
          clearTimeout(sessionListRetryRef.current);
          sessionListRetryRef.current = null;
        }
        setDaemonOnline(false);
        setSessionsLoaded(true);
        setServers((prev) => markServerOffline(prev, selectedServerId));
        watchProjectionStore.setSnapshotStatus('stale');
      }
      if (msg.type === 'daemon.error') {
        // Surface uncaught daemon errors as a toast so users aren't left in the dark.
        const id = Date.now() + Math.random();
        setToasts((prev) => [...prev, {
          id,
          sessionName: '',
          project: '',
          kind: 'notification',
          title: 'Daemon error',
          message: msg.message,
        }]);
        // eslint-disable-next-line no-console
        console.error('[daemon.error]', msg.kind, msg.message, msg.stack);
        // Auto-dismiss after 10 seconds
        setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 10_000);
      }
      // The daemon's stale-turn response is authoritative even when the
      // terminal session.state idle frame was lost during a hidden-window
      // burst/reconnect. Reconcile the local session immediately so queued
      // sends stop waiting on a stale running flag; the next session_list
      // refresh supplies the queue snapshot.
      if (msg.type === 'command.ack'
        && msg.status === 'error'
        && isActiveTurnFinishedError(msg.error)
        && typeof msg.session === 'string') {
        const staleSession = msg.session;
        if (isSubSessionName(staleSession)) {
          const subId = staleSession.slice('deck_sub_'.length);
          updateSubLocal(subId, { state: 'idle', authoritativeIdleAt: Date.now() });
        } else {
          setSessions((prev) => prev.map((session) => (
            session.name === staleSession
              ? { ...session, state: 'idle' as SessionInfo['state'], authoritativeIdleAt: Date.now() }
              : session
          )));
        }
        watchProjectionStore.updateSessionState(staleSession, 'idle');
        ws.requestSessionList();
      }
      // P2P command errors surface as `command.ack status:error` with a
      // specific `error` code. `useTimeline` handles them per-session by
      // flipping an optimistic bubble to failed-"!", but the web composer
      // now INTERCEPTS optimistic bubbles for P2P sends (they belong to
      // the discussion file, not the chat) — so without this top-level
      // toast there is literally no UI feedback and P2P failures look
      // like the daemon ate the command silently. Handle here so the
      // user can see what happened and open the config panel.
      if (msg.type === 'command.ack'
        && (msg as { status?: unknown }).status === 'error'
        && typeof (msg as { error?: unknown }).error === 'string') {
        // Cast through `unknown` because `msg.type === 'command.ack'` already
        // narrows msg to a shape that doesn't declare `error`; the runtime
        // `typeof error === 'string'` check above guarantees the field exists.
        const errorCode = (msg as unknown as { error: string }).error;
        const knownP2pErrors = new Set<string>([
          'no_configured_targets',
          'no_sessions',
          'no_valid_targets',
          'no_saved_config',
          'no_enabled_participants',
          'too_many_participants',
        ]);
        if (knownP2pErrors.has(errorCode)) {
          const titleMap: Record<string, string> = {
            no_configured_targets: 'Team: no configured participants',
            no_sessions: 'Team: no eligible sessions',
            no_valid_targets: 'Team: targets not found',
            no_saved_config: 'Team: no saved configuration',
            no_enabled_participants: 'Team: no participants selected',
            too_many_participants: 'Team: too many participants',
          };
          const bodyMap: Record<string, string> = {
            no_configured_targets: 'All eligible sessions are opt-out or absent from your saved Team config. Open the Team panel and enable the sessions you want to include.',
            no_sessions: 'No other active sessions in this project/domain to dispatch to.',
            no_valid_targets: 'The @@ targets you referenced do not match any active sessions.',
            no_saved_config: 'Team needs a saved configuration before it can start. Open the Team settings panel and pick the members you want.',
            no_enabled_participants: 'Your saved Team config has no enabled members. Open the panel and check at least one session.',
            too_many_participants: 'Team is limited to 5 participants. Open the panel and reduce your selection.',
          };
          const id = Date.now() + Math.random();
          setToasts((prev) => [...prev, {
            id,
            sessionName: '',
            project: '',
            kind: 'notification',
            title: titleMap[errorCode] ?? 'Team send failed',
            message: bodyMap[errorCode] ?? errorCode,
          }]);
          setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 8000);
        }
      }
      // A refused Stop must never look like nothing happened (shared participants:
      // rate limit, the turn changed, access ended...).
      if (msg.type === MSG_COMMAND_FAILED && takeTrackedShareCancel(msg.commandId)) {
        notifyShareCancelFailure({ reason: msg.reason, activeDispatchId: msg.activeDispatchId, session: msg.session });
      }
      if (msg.type === 'command.ack' && selectedShareTarget) {
        setSharedActiveDispatchIds((previous) => {
          const next = new Map(previous);
          if (msg.activeDispatchId) next.set(msg.session, msg.activeDispatchId);
          else next.delete(msg.session);
          return next;
        });
      }
      if (msg.type === DAEMON_MSG.RECONNECTED) {
        void checkForAppUpdate();
        // Daemon came back within (or after) the grace window — cancel any
        // pending "flip to offline" so the badge never flashes red for a
        // reconnect that actually succeeded.
        if (daemonOfflineGraceTimerRef.current) {
          clearTimeout(daemonOfflineGraceTimerRef.current);
          daemonOfflineGraceTimerRef.current = null;
        }
        setDaemonOnline(true);
        // The browser-server socket can stay healthy while the daemon-server
        // socket drops and reconnects. Any session.state events emitted during
        // that daemon gap may be missed by this tab, so pull the authoritative
        // daemon snapshot now. Without this, a session that became idle while
        // the daemon WS was down can remain visually "running" until a manual
        // refresh or unrelated session_list broadcast.
        ws.requestSessionList();
        const pendingRetry = pendingAutoShellRetryRef.current;
        const activeAutoKey = activeAutoShellKeyRef.current;
        if (pendingRetry && activeAutoKey && pendingRetry.key === activeAutoKey) {
          if (pendingRetry.timer) clearTimeout(pendingRetry.timer);
          pendingAutoShellRetryRef.current = null;
          setAutoShellRetryTick((t) => t + 1);
        }
        // Daemon process (re)started — all its subscriptions are gone.
        // Re-subscribe active targets first, then stagger the rest to avoid a herd.
        const activeName = activeSessionRef.current;
        const activeMode = activeName ? (viewModesRef.current[activeName] ?? defaultViewMode) as ViewMode : undefined;
        scheduleResubscribe(buildTerminalResubscribePlan({
          activeName,
          activeMode,
          focusedSubId: focusedSubIdRef.current,
          sessions: sessionsRef.current,
          subSessions: subSessionsRef.current,
        }));
        // Refresh discussion list — daemon now requires a project scope, so
        // forward the active session as the scope source. Falls back to undefined
        // (WS-client uses its tracked scope from terminal subscriptions) when the
        // user has not picked an active session yet.
        {
          const reconnectActive = activeSessionRef.current;
          const reconnectScope = reconnectActive ? { sessionName: reconnectActive } : undefined;
          ws.p2pListDiscussions(reconnectScope);
          requestP2pStatusWithCachedRunConfirmation(ws, reconnectScope);
          appOpenSpecAutoRequestStatusRef.current();
        }
      }
    });

    ws.onLatency((ms) => {
      if (isStaleSocket()) return;
      setLatencyMs(ms);
    });
    ws.onPongLiveness?.(() => {
      if (isStaleSocket()) return;
      // Correlated pong proves the WS to the server pod is alive even when an
      // anomalous RTT sample is suppressed pending spike confirmation. Refresh
      // lastHeartbeatAt so the sidebar device dot stays green during quiet
      // periods (no session_list / timeline events arriving) without letting a
      // server explicitly marked offline via MSG_DAEMON_OFFLINE promote back
      // online, and only for owned servers.
      if (targetServerId && ownedServerIdsRef.current.has(targetServerId)) {
        setServers((prev) => touchServerHeartbeat(prev, targetServerId, Date.now(), SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS));
      }
    });
    const unsubStats = ws.onMessage((msg) => {
      if (isStaleSocket()) return;
      // A liveness frame (link-worker heartbeat) proves the daemon is alive just
      // like a stats frame, but carries no system numbers: both fold into the
      // last snapshot instead of replacing it, so nothing ever blanks or turns NaN.
      if (msg.type === DAEMON_STATS_MSG || msg.type === DAEMON_LIVENESS_MSG) {
        setDaemonStats((prev) => (msg.type === DAEMON_STATS_MSG
          ? mergeDaemonStats(prev, msg as unknown as Record<string, unknown>)
          : mergeDaemonLiveness(prev, msg as unknown as Record<string, unknown>)));
        if (daemonOfflineGraceTimerRef.current) {
          clearTimeout(daemonOfflineGraceTimerRef.current);
          daemonOfflineGraceTimerRef.current = null;
        }
        setDaemonOnline(true);
        setServers((prev) => updateServerDaemonVersion(
          markServerDaemonActivity(prev, selectedServerId),
          selectedServerId,
          msg.daemonVersion,
        ));
      }
    });
    setConnecting(true);
    ws.connect();

    // Probe the browser-server socket when the tab returns to the foreground.
    // Focus can fire repeatedly while the page is already visible, so it must
    // not also clear timeline backfill cooldowns and re-pull history.
    let lastResumeCheckAt = 0;
    let lastResumeCheckWasForce = false;
    let hiddenSinceAt = 0;
    let lastDiscussionResyncAt = 0;
    const handleResume = (forceIfStale = false, refreshTimeline = false): boolean => {
      const now = Date.now();
      if (now - lastResumeCheckAt < WEB_UNLOCK_COALESCE_MS && (!forceIfStale || lastResumeCheckWasForce)) {
        return false;
      }
      lastResumeCheckAt = now;
      lastResumeCheckWasForce = forceIfStale;
      ws.resumeConnection(forceIfStale);
      // Cooldown-gated classic discussion re-sync so a run that ended while
      // backgrounded disappears from the bar without a reload (absorbs alt-tab churn).
      if (now - lastDiscussionResyncAt > DISCUSSION_RECONCILE_HIDDEN_MS) {
        lastDiscussionResyncAt = now;
        const session = activeSessionRef.current;
        const scope = session ? { sessionName: session } : undefined;
        ws.discussionList();
        requestP2pStatusWithCachedRunConfirmation(ws, scope);
        appOpenSpecAutoRequestStatusRef.current();
      }
      if (refreshTimeline) requestActiveTimelineRefresh({ resetCooldowns: true });
      return true;
    };
    let cancelPendingTimelineRefresh: (() => void) | null = null;
    let pendingTimelineRefresh = false;
    let pendingTimelineNeedsReset = false;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        cancelPendingTimelineRefresh?.();
        cancelPendingTimelineRefresh = null;
        hiddenSinceAt = Date.now();
        return;
      }
      resumeDirectFileTransfers(ws, selectedServerId);
      const wasLongHidden = hiddenSinceAt > 0 && Date.now() - hiddenSinceAt > DISCUSSION_RECONCILE_HIDDEN_MS;
      hiddenSinceAt = 0;
      const dispatched = handleResume(wasLongHidden, false);
      if (wasLongHidden || dispatched) pendingTimelineRefresh = true;
      if (wasLongHidden) pendingTimelineNeedsReset = true;
      // Defer heavy timeline backfill / re-render until after WebKit commits
      // the foreground paint frame while keeping WS reconnect immediate, without
      // dropping a cancelled-before-paint refresh if re-foregrounded within the coalesce window.
      if (cancelPendingTimelineRefresh !== null) return;
      if (pendingTimelineRefresh) {
        cancelPendingTimelineRefresh = scheduleAfterForegroundPaint(() => {
          cancelPendingTimelineRefresh = null;
          const resetCooldowns = pendingTimelineNeedsReset;
          pendingTimelineRefresh = false;
          pendingTimelineNeedsReset = false;
          if (resetCooldowns) requestActiveTimelineRefresh({ resetCooldowns: true });
          else dispatchActiveTimelineRefresh();
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    // Desktop "messages stuck before leaving" P0 fix: a foreground tab whose
    // screen got locked/slept never fires `visibilitychange`, only `focus`.
    // Previously `onFocus` only probed the WS and did NOT refresh the
    // timeline, so events that arrived during the frozen window were never
    // backfilled. Bare dispatch here goes through `dispatchActiveTimelineRefresh`
    // → the timeline hook listener applies the existing 15s success-only
    // cooldown, so >15s real gaps fire a backfill while alt-tab churn is
    // absorbed automatically (no need to reset cooldowns).
    const onFocus = () => {
      if (handleResume(false)) dispatchActiveTimelineRefresh();
    };
    window.addEventListener('focus', onFocus);
    const onPageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) handleResume(false, true);
    };
    window.addEventListener('pageshow', onPageShow);
    // Network coming back online — treat like focus (bare dispatch, no force
    // reset): `online` is unreliable behind proxies/captive portals, so we
    // never want it to clear cooldowns, only to nudge a catch-up attempt.
    const onOnline = () => {
      resumeDirectFileTransfers(ws, selectedServerId);
      if (handleResume(false)) dispatchActiveTimelineRefresh();
    };
    window.addEventListener('online', onOnline);

    let removeAppStateListener: (() => void) | null = null;
    if (isNative()) {
      void import('@capacitor/app')
        .then(({ App }) => installNativeAppResumeRefresh(true, (force) => {
          ws.notifyForegrounded();
          resumeDirectFileTransfers(ws, selectedServerId);
          ws.resumeConnection(force);
          remoteDesktopConnectionManager.resumeExhaustedConnections();
        }, App, () => ws.notifyBackgrounded()))
        .then((cleanup) => {
          if (effectDisposed) {
            cleanup();
          } else {
            removeAppStateListener = cleanup;
          }
        })
        .catch(() => {});
    }

    return () => {
      effectDisposed = true;
      cancelPendingTimelineRefresh?.();
      cancelPendingTimelineRefresh = null;
      pendingTimelineRefresh = false;
      pendingTimelineNeedsReset = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      removeAppStateListener?.();
      unsub();
      unsubStats();
      unregisterPendingTerminalCloses();
      ws.onLatency(null);
      ws.onPongLiveness?.(null);
      ws.disconnect();
      wsRef.current = null;
      setConnected(false);
      setConnecting(false);
      setDaemonOnline(false);
      setLatencyMs(null);
      setDaemonStats(null);
      if (sessionListRetryRef.current) { clearTimeout(sessionListRetryRef.current); sessionListRetryRef.current = null; }
      if (daemonOfflineGraceTimerRef.current) { clearTimeout(daemonOfflineGraceTimerRef.current); daemonOfflineGraceTimerRef.current = null; }
      for (const timer of resubscribeTimersRef.current) clearTimeout(timer);
      resubscribeTimersRef.current.clear();
    };
  }, [auth, selectedServerId, selectedShareTarget, selectedServerAccountUserId, selectedCompanionInvalidated, sharedHashRestorePending, requestP2pStatusWithCachedRunConfirmation, remoteDesktopConnectionManager]);

  useEffect(() => {
    const activeAuthUserId = auth?.userId ?? null;
    return () => {
      clearPendingMachineTerminalCloseDeliverers(activeAuthUserId);
    };
  }, [auth?.userId]);

  // Subscribe to terminal streams for process-backed sessions when connected.
  // Transport/SDK sessions have no PTY stream; their timeline updates are
  // covered by the dedicated chat.subscribe effect below.
  const sessionNamesKey = sessions.map((s) => s.name).sort().join(',');
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws?.connected || sessions.length === 0) return;
    const names = listPassiveTerminalSubscriptionNames(sessions);
    for (const name of names) {
      ws.subscribeTerminal(name, false);
      const mode = viewModesRef.current[name] ?? defaultViewMode;
      if (mode === 'chat') {
        ws.sendResize(name, 200, 50);
      }
    }
    return () => {
      for (const name of names) {
        try { ws.unsubscribeTerminal(name); } catch { /* ignore */ }
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, sessionNamesKey]);

  // Subscribe to structured transport chat/timeline updates for ALL transport sessions.
  // SDK-backed sessions must remain globally subscribed regardless of which panel is active.
  // Key includes runtimeType + agentType so effect re-runs when WebSocket merge
  // corrects null→'transport' or a pre-migration row relies on agentType fallback.
  const transportSessionKey = sessions.map((s) => `${s.name}:${s.runtimeType}:${s.agentType}`).sort().join(',');
  const transportSubscribedSessionsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const ws = wsRef.current;
    const names = ws?.connected ? listGlobalTransportSubscriptionNames(sessions) : [];
    const desired = new Set(names);
    // Diff the desired set instead of using effect cleanup to unsubscribe the
    // entire population. Session metadata updates can churn this effect's key
    // while the same sessions remain present; cleanup/re-subscribe then emits
    // thousands of chat.subscribe frames during a large-window restore.
    for (const name of transportSubscribedSessionsRef.current) {
      if (desired.has(name)) continue;
      try { ws?.unsubscribeTransportSession(name); } catch { /* ignore */ }
    }
    if (ws?.connected) {
      for (const name of desired) {
        try { ws.subscribeTransportSession(name, { replayHistory: false }); } catch { /* ignore */ }
      }
    }
    transportSubscribedSessionsRef.current = desired;
  // NOTE: `sessions` (the raw array) is intentionally omitted from the dep
  // array. Including it caused a subscribe/unsubscribe flap loop — every
  // setState produces a new array reference even when contents are identical,
  // which re-ran this effect dozens of times per frame and saturated the
  // server's per-browser rate limit (120 msgs / 10s), collaterally dropping
  // `session.send` messages and leaving the chat bubble spinning for 30s.
  // `transportSessionKey` already captures every semantic change
  // (session names + runtimeType + agentType), so the string key is sufficient.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, transportSessionKey]);

  // Subscribe terminal for process-backed sub-sessions in passive mode.
  // Active sub-session windows upgrade themselves to raw:true while visible.
  const subSessionNamesKey = subSessions.map((s) => s.sessionName).sort().join(',');
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws?.connected || subSessions.length === 0) return;
    const names = listPassiveTerminalSubSessionNames(subSessions);
    for (const name of names) {
      try { ws.subscribeTerminal(name, false); } catch { /* ignore */ }
    }
    return () => {
      for (const name of names) {
        try { ws.unsubscribeTerminal(name); } catch { /* ignore */ }
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, subSessionNamesKey]);

  // Subscribe to structured transport updates for ALL transport sub-sessions too.
  // Key includes runtimeType + type so effect re-runs when WebSocket merge
  // corrects null→'transport' or a pre-migration row relies on type fallback.
  const transportSubSessionKey = subSessions.map((s) => `${s.sessionName}:${s.runtimeType}:${s.type}`).sort().join(',');
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws?.connected || subSessions.length === 0) return;
    const names = listGlobalTransportSubSessionNames(subSessions);
    for (const name of names) {
      try { ws.subscribeTransportSession(name, { replayHistory: false }); } catch { /* ignore */ }
    }
    return () => {
      for (const name of names) {
        try { ws.unsubscribeTransportSession(name); } catch { /* ignore */ }
      }
    };
  // Same rationale as the transport-session effect above — string key only,
  // no raw array ref. See that effect's comment for the subscribe/unsubscribe
  // flap loop this prevents.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, transportSubSessionKey]);

  // When switching to a session in terminal mode, trigger fit.
  // All sessions are subscribed to PTY streaming, so xterm buffer is already current —
  // the ResizeObserver handles the fit; no snapshot request needed (it would cause a
  // redundant full-frame re-render that makes the switch feel slow/flashy).
  useEffect(() => {
    if (!activeSession || viewMode !== 'terminal') return;
    // Use double-rAF: first rAF waits for display:flex to take effect,
    // second rAF ensures layout has computed real dimensions.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        termFitFnsRef.current.get(activeSession)?.();
      });
    });
  }, [activeSession, viewMode]);

  // Re-subscribe when tab/window becomes visible (handles sleep/wake, background tabs)
  const viewModesRef = useRef(viewModes);
  viewModesRef.current = viewModes;

  // Keep the active session in raw mode only while it is actively rendering terminal output.
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws?.connected || !activeSession) return;
    const raw = shouldSubscribeTerminalRaw(true, viewMode);
    ws.subscribeTerminal(activeSession, raw);
    if (!raw) {
      ws.sendResize(activeSession, 200, 50);
    }
    return () => {
      try { ws.subscribeTerminal(activeSession, false); } catch { /* ignore */ }
    };
  }, [connected, activeRuntimeType, activeSession, viewMode]);

  useEffect(() => {
    const handler = () => {
      if (document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      const session = activeSessionRef.current;
      if (!ws?.connected || !session) return;
      const raw = shouldSubscribeTerminalRaw(true, (viewModesRef.current[session] ?? defaultViewMode) as ViewMode);
      ws.subscribeTerminal(session, raw);
      const mode = viewModesRef.current[session] ?? defaultViewMode;
      if (mode === 'chat') {
        ws.sendResize(session, 200, 50);
      }
    };
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  }, []); // no deps — uses refs

  // Global keyboard passthrough
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isImeComposingKeyEvent(e)) return;
      const ws = wsRef.current;
      // If a sub-session window is frontmost (desktop only), keystrokes —
      // including ESC/stop — must target THAT window, not the main session.
      const focusedSubId = focusedSubIdRef.current;
      const focusedSubRecord = focusedSubId ? subSessionsRef.current.find((item) => item.id === focusedSubId) : undefined;
      const session = resolveFocusedFallbackSessionName({
        focusedSubId,
        focusedSubSessionName: focusedSubRecord?.sessionName,
        activeSession,
      });
      if (!ws?.connected || !session) return;
      if (hasBlockingComposerOverlayRef.current || hasDomBlockingOverlay()) return;
      const el = document.activeElement as HTMLElement | null;
      const target = e.target as HTMLElement | null;
      if (isTextEntryElement(target) || isTextEntryElement(el)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;

      const currentViewMode = resolveFocusedKeyboardViewMode({
        target,
        activeElement: el,
        focusedSubId,
        isFocusedSubOpen: Boolean(focusedSubId && openSubIdsRef.current.has(focusedSubId)),
        focusedSubType: focusedSubRecord?.type ?? null,
        focusedSubSessionName: focusedSubRecord?.sessionName ?? null,
        inputRefs: inputRefsMap.current,
        fallbackMainViewMode: viewModesRef.current[session] ?? defaultViewMode,
      });
      if (currentViewMode === 'chat') {
        // In chat mode: route Up/Down/Enter to chat input (history nav + send)
        const chatInput = inputRefsMap.current.get(session) ?? null;
        if (!chatInput) return;
        if (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Backspace') {
          e.preventDefault();
          focusComposerElement(chatInput);
          chatInput.dispatchEvent(new KeyboardEvent('keydown', {
            key: e.key, code: e.code, keyCode: e.keyCode,
            ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
            bubbles: true, cancelable: true,
          }));
        } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
          // Printable chars: focus and insert text directly into contentEditable
          e.preventDefault();
          focusComposerElement(chatInput);
          document.execCommand('insertText', false, e.key);
        }
        return;
      }

      const mainSession = sessionsRef.current.find((item) => item.name === session);
      const isShareScopedTarget = selectedShareTargetRef.current !== null
        || Boolean(mainSession?.sharedState && mainSession.sharedState.outgoing !== true);
      const effectiveShareRole = selectedShareCoverageRoleRef.current
        ?? (mainSession?.sharedState && mainSession.sharedState.outgoing !== true ? mainSession.sharedState.effectiveRole : null);
      if (isShareScopedTarget && effectiveShareRole !== 'participant') return;

      let data: string | null = null;
      if (e.key === 'Enter')     { data = '\r'; }
      else if (e.key === 'Backspace') { data = '\x7f'; }
      else if (e.key === 'Tab')  { data = '\t'; e.preventDefault(); }
      else if (e.key === 'Escape') { data = '\x1b'; }
      else if (e.key === 'ArrowUp')    { data = '\x1b[A'; }
      else if (e.key === 'ArrowDown')  { data = '\x1b[B'; }
      else if (e.key === 'ArrowRight') { data = '\x1b[C'; }
      else if (e.key === 'ArrowLeft')  { data = '\x1b[D'; }
      else if (e.key === 'Home')  { data = '\x1b[H'; }
      else if (e.key === 'End')   { data = '\x1b[F'; }
      else if (e.key === 'Delete') { data = '\x1b[3~'; }
      else if (e.ctrlKey && e.key.length === 1) {
        const code = e.key.toLowerCase().charCodeAt(0) - 96;
        if (code >= 1 && code <= 26) { data = String.fromCharCode(code); }
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
        data = e.key;
      }

      if (data !== null) {
        e.preventDefault();
        ws.sendInput(session, data);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [activeSession, connected, defaultViewMode]);

  useEffect(() => {
    const handler = (e: ClipboardEvent) => {
      const ws = wsRef.current;
      // Mirror the keydown handler: paste must target the frontmost
      // sub-session window when one is focused, not the main session.
      const focusedSubId = focusedSubIdRef.current;
      const focusedSubRecord = focusedSubId ? subSessionsRef.current.find((item) => item.id === focusedSubId) : undefined;
      const session = resolveFocusedFallbackSessionName({
        focusedSubId,
        focusedSubSessionName: focusedSubRecord?.sessionName,
        activeSession,
      });
      if (!ws?.connected || !session) return;
      const target = e.target as HTMLElement | null;
      const el = document.activeElement as HTMLElement | null;
      if (isTextEntryElement(target) || isTextEntryElement(el)) return;
      const currentViewMode = resolveFocusedKeyboardViewMode({
        target,
        activeElement: el,
        focusedSubId,
        isFocusedSubOpen: Boolean(focusedSubId && openSubIdsRef.current.has(focusedSubId)),
        focusedSubType: focusedSubRecord?.type ?? null,
        focusedSubSessionName: focusedSubRecord?.sessionName ?? null,
        inputRefs: inputRefsMap.current,
        fallbackMainViewMode: viewModesRef.current[session] ?? defaultViewMode,
      });
      if (currentViewMode !== 'terminal') return;
      const mainSession = sessionsRef.current.find((item) => item.name === session);
      const isShareScopedTarget = selectedShareTargetRef.current !== null
        || Boolean(mainSession?.sharedState && mainSession.sharedState.outgoing !== true);
      const effectiveShareRole = selectedShareCoverageRoleRef.current
        ?? (mainSession?.sharedState && mainSession.sharedState.outgoing !== true ? mainSession.sharedState.effectiveRole : null);
      if (isShareScopedTarget && effectiveShareRole !== 'participant') return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      e.preventDefault();
      ws.sendInput(session, text);
    };
    document.addEventListener('paste', handler);
    return () => document.removeEventListener('paste', handler);
  }, [activeSession, connected, defaultViewMode]);

  // Mobile sidebar: drag-follow gesture system.
  // - Swipe right from left edge → panel follows finger → snap open/closed on release
  // - When open, swipe left on panel/backdrop → follows finger → snap closed
  // Sidebar: simple open/close via state + CSS transition. No drag gesture (was interfering
  // with chat long-press and scroll). Open via ≡ button, close via backdrop tap or ✕ button.
  const sidebarOverlayRef = useRef<HTMLDivElement>(null);
  const sidebarPanelRef = useRef<HTMLDivElement>(null);
  const closeSidebar = useCallback(() => {
    setMobileSidebarOpen(false);
    setMobileFoldedOpen(false);
  }, []);

  const resetVolatileSessionState = useCallback(() => {
    authMutationGenerationRef.current += 1;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    ownedServerEpochRef.current += 1;
    wsAuthoritativeServerEpochRef.current = null;
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    sharedDiscoveryAbortRef.current?.abort();
    sharedDiscoveryAbortRef.current = null;
    sharedDiscoveryGenerationRef.current += 1;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);
    stopProactiveRefresh();
    if (sessionListRetryRef.current) {
      clearTimeout(sessionListRetryRef.current);
      sessionListRetryRef.current = null;
    }
    if (daemonOfflineGraceTimerRef.current) {
      clearTimeout(daemonOfflineGraceTimerRef.current);
      daemonOfflineGraceTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.disconnect();
      wsRef.current = null;
    }
    setConnected(false);
    setConnecting(false);
    setDaemonOnline(false);
    setLatencyMs(null);
    setDaemonStats(null);
    clearServerTabState();
    safeLocalStorageRemoveItem('rcc_auth');
    safeLocalStorageRemoveItem('rcc_server');
    safeLocalStorageRemoveItem('rcc_server_name');
    safeLocalStorageRemoveItem('rcc_session');
    safeLocalStorageRemoveItem('rcc_tab_pinned');
    safeLocalStorageRemoveItem('rcc_tab_order');
    safeLocalStorageRemoveItem('rcc_push_target');
    safeLocalStorageRemoveItem('rcc_push_quote');
    safeLocalStorageRemoveItem('rcc_login_username');
    safeLocalStorageRemoveItem('rcc_login_password');
    try {
      for (const k of Object.keys(localStorage)) {
        if (
          k.startsWith('rcc_session_')
          || k.startsWith('rcc_shared_session_')
          || k.startsWith('rcc_open_subs_')
          || k.startsWith('rcc_sub_max_')
          || k.startsWith('rcc_sub_desktop_')
        ) {
          localStorage.removeItem(k);
        }
      }
    } catch { /* ignore storage restrictions */ }
    try {
      writeHashState(null, null, null);
      sessionStorage.removeItem(RELOAD_INTENT_STORAGE_KEY);
      clearTaskModeOpenPersistence();
    } catch { /* ignore storage/history restrictions */ }
    clearSharedTabRestoreMarker();
    clearMessagePinsCache();
    clearMessagePinNavigation();
    clearCachedServerSessions();
    clearCachedDaemonCapabilities();
    runTimelineAccountCleanup();
    configureExpectedUserId(null);
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    clearCompanionAccountState();
    setRenameServerTarget(null);
    primarySharedEntriesRef.current = [];
    companionSharedEntriesRef.current = [];
    setSharedEntries([]);
    primaryServersRef.current = [];
    companionServersRef.current = [];
    companionServerIdsRef.current = new Set();
    setCompanionAccounts([]);
    setCompanionMachines([]);
    setServers([]);
    setServersLoaded(false);
    setServersSynced(false);
    ownedServerIdsRef.current = new Set();
    sharedNavigationServerIdsRef.current = new Set();
    sessionsServerIdRef.current = null;
    sessionsRef.current = [];
    staleSubSessionsSnapshotRef.current = [];
    openSubPersistenceSessionRef.current = null;
    openSubPersistenceServerRef.current = null;
    setSessions([]);
    setSessionsLoaded(false);
    setAuthoritativeMainCatalog(null);
    activeNativeProSessionTapRef.current = null;
    updatePendingProVoice(null);
    updatePendingProRoute(null);
    updatePendingNav((prev) => (prev?.nativeProOrigin ? null : prev));
    setActiveSession(null);
    setOpenSubIds(new Set());
    setMaximizedSubIds(new Set());
    incognitoOpenSubWindowsRef.current.clear();
    incognitoMaximizedSubWindowsRef.current.clear();
    incognitoActiveSessionByServerRef.current.clear();
    incognitoMainSessionsByServerRef.current.clear();
    manualStoppedMainSessionsRef.current.clear();
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setSelectedServerId(null);
    setSelectedShareTarget(null);
    setSelectedSharedEntryId(null);
    setSharedReturnServer(null);
    setShowSharedReturnGuide(false);
    setSharedEntriesError(null);
    setDiscussions([]);
    setRepoContexts(new Map());
    repoContextsByServerRef.current.clear();
    repoContextsOwnerServerIdRef.current = null;
    lastKnownSidebarScopeByServerRef.current.clear();
    clearFileBrowserCache();
    clearRepoPageCache();
    clearSharedChangesCache();
    clearSessionRepoContexts();
    setShowTaskMode(false);
    clearTaskModeOpenPersistence();
    clearGlobalTaskModeSessionState();
    setGlobalTaskSnapshot({
      allTasks: [],
      activeTasks: [],
      brains: [],
      servers: [],
      latestBrainTexts: {},
      stats: null,
    });
    watchProjectionStore.resetAccountState?.();
    setManualDashboard(false);
    setAutoEnteringRecent(false);
    setRemoteDesktopWallOpen(false);
    setRemoteDesktopWallHostKeys([]);
    setRemoteDesktopGuestAccess(null);
    setIsAdmin(false);
    setIsDocCollaborator(false);
    setCurrentUserMe(null);
    setUserDisplayName(null);
    setUsername(null);
    setUserHasPassword(false);
    setShowSettingsPage(false);
    setShowAdminPage(false);
    setShowEnterpriseConsole(false);
    setShowDiscussionsPage(false);
    setShowCloudDocs(false);
    setMobileSidebarOpen(false);
    setAddAccountMode(false);
    clearPendingWebDeepLink();
    updatePendingExternalDeepLinks([]);
  }, [setActiveSession, setOpenSubIds, updatePendingExternalDeepLinks]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAccountChanged = () => {
      if (isNative()) return;
      resetVolatileSessionState();
      setAuth(null);
      authRef.current = null;
      onRemountAccountRoot?.();
      try {
        window.location.reload();
      } catch {
        // jsdom / non-reloading test environment
      }
    };
    window.addEventListener('imcodes:account-changed', onAccountChanged);
    return () => window.removeEventListener('imcodes:account-changed', onAccountChanged);
  }, [onRemountAccountRoot, resetVolatileSessionState]);

  const handleLogout = useCallback(async () => {
    const activeUserId = authRef.current?.userId ?? null;
    const activeApiKey = getApiKey();
    const credentialServerUrl = authRef.current?.baseUrl ?? auth?.baseUrl ?? nativeServerUrlRef.current ?? nativeServerUrl;
    if (activeUserId) clearPersistedAskDismissals(activeUserId);
    const releaseCleanupGate = holdAuthCredentialCleanupGate();
    // Bump generation synchronously so any in-flight login/switch/boot is invalidated immediately.
    authMutationGenerationRef.current += 1;
    const staleAuthAttempts = [...activeAuthAttemptSettlementsRef.current];
    // User intent to leave is authoritative immediately; clear volatile & UI session state right away.
    resetVolatileSessionState();
    clearApiKey();
    configureExpectedUserId(null);
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    localStorage.removeItem('rcc_auth');
    setAuth(null);
    authRef.current = null;
    try {
      if (isNative()) {
        const logoutPrep = await prepareNativeLogoutPushAndKeyRevocation({
          serverUrl: credentialServerUrl,
          activeUserId,
          activeApiKey,
        });
        if (logoutPrep.failed) {
          setAccountSwitchError(trans('account.switch_error_generic'));
        }
        // Wait for any already-started auth attempt on this server to finish or abort,
        // then record any pending push unregister and clear active session inside the per-server lock.
        await Promise.allSettled(staleAuthAttempts);
        await runWithServerAuthStorageLock(credentialServerUrl, async () => {
          for (const item of logoutPrep.pendingItems) {
            await recordPendingPushUnregister(item);
          }
          await clearStoredAuthForServer(credentialServerUrl, activeUserId, { clearActiveSession: true });
        });
      } else {
        await Promise.allSettled(staleAuthAttempts);
        try {
          await apiFetch('/api/auth/logout', { method: 'POST' });
        } catch { /* ignore — clear local state regardless */ }
      }
      await refreshSavedAccounts();
    } finally {
      releaseCleanupGate();
    }
  }, [auth?.baseUrl, holdAuthCredentialCleanupGate, nativeServerUrl, refreshSavedAccounts, resetVolatileSessionState, trans]);

  const handleSwitchAccount = useCallback(async (targetUserId: string) => {
    setAccountSwitchError(null);
    setSwitchingUserId(targetUserId);
    stopProactiveRefresh();
    const attempt = beginAuthAttempt();
    try {
      if (!isNative()) {
        const res = await switchAuthAccount(targetUserId);
        if (!appMountedRef.current || !attempt.isCurrent()) return;
        const baseUrl = window.location.origin;
        const nextAuth: AuthState = { userId: res.user.id, baseUrl };
        resetVolatileSessionState();
        configureExpectedUserId(res.user.id);
        setFileRelayUser(res.user.id);
        localStorage.setItem('rcc_auth', JSON.stringify(nextAuth));
        setAuth(nextAuth);
        authRef.current = nextAuth;
        onRemountAccountRoot?.();
        try {
          window.location.reload();
        } catch {
          // jsdom / non-reloading test environment
        }
        return;
      }

      const targetServerUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current;
      if (!targetServerUrl) return;
      const isCurrentNativeContext = () =>
        appMountedRef.current
        && attempt.isCurrent()
        && (authRef.current?.baseUrl ?? nativeServerUrlRef.current) === targetServerUrl;

      // Read target credentials WITHOUT mutating active state or global API key before verification succeeds.
      const creds = await getSavedAccountCredentials(targetServerUrl, targetUserId);
      if (!isCurrentNativeContext()) return;
      if (!creds) {
        await runWithServerAuthStorageLock(targetServerUrl, async () => {
          if (!isCurrentNativeContext()) return;
          await removeSavedAccount(targetServerUrl, targetUserId).catch(() => {});
        });
        if (!isCurrentNativeContext()) return;
        setAccountSwitchError(trans('account.switch_error_expired'));
        await refreshSavedAccounts();
        return;
      }
      let me: { id: string; r2RelayEnabled?: boolean };
      try {
        me = await apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me', {
          bearerToken: creds.apiKey,
          expectedUserId: targetUserId,
          skipAuthExpired: true,
        });
      } catch (err) {
        if (!isCurrentNativeContext()) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          await runWithServerAuthStorageLock(targetServerUrl, async () => {
            if (!isCurrentNativeContext()) return;
            await removeSavedAccount(targetServerUrl, targetUserId).catch(() => {});
          });
          if (!isCurrentNativeContext()) return;
          setAccountSwitchError(
            err.status === 403 ? trans('account.switch_error_disabled') : trans('account.switch_error_expired'),
          );
          await refreshSavedAccounts();
        } else {
          setAccountSwitchError(trans('account.switch_error_generic'));
        }
        return;
      }
      if (!isCurrentNativeContext()) return;

      await runWithServerAuthStorageLock(targetServerUrl, async () => {
        if (!isCurrentNativeContext()) return;
        // Target verified cleanly — confirm old account push unregister before committing target.
        const pushTeardown = await preparePushNotificationsForAccountSwitch({
          serverUrl: targetServerUrl,
          fromUserId: authRef.current?.userId ?? null,
          fromApiKey: getApiKey(),
          requireConfirmed: true,
        });
        if (!isCurrentNativeContext()) return;
        if (!pushTeardown.ok) {
          setAccountSwitchError(trans('account.switch_error_generic'));
          return;
        }

        const switchResult = await switchActiveAccount(targetServerUrl, me.id);
        if (!isCurrentNativeContext()) return;
        if (!switchResult) {
          setAccountSwitchError(trans('account.switch_error_expired'));
          await refreshSavedAccounts();
          return;
        }

        resetVolatileSessionState();
        const nextAuth: AuthState = { userId: me.id, baseUrl: targetServerUrl };
        configureApi(targetServerUrl);
        configureApiKey(creds.apiKey);
        configureExpectedUserId(me.id);
        setFileRelayUser(me.id);
        setServerR2RelayEnabled(me.r2RelayEnabled === true);
        localStorage.setItem('rcc_auth', JSON.stringify(nextAuth));
        setAuth(nextAuth);
        authRef.current = nextAuth;
        onRemountAccountRoot?.();
      });
    } catch (err) {
      if (!appMountedRef.current || !attempt.isCurrent()) return;
      const status = err instanceof ApiError ? err.status : 0;
      const body = err instanceof ApiError && typeof err.body === 'string' ? err.body : '';
      if (status === 403 || body.includes(AUTH_ERROR_CODES.ACCOUNT_DISABLED) || body.includes(AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED)) {
        setAccountSwitchError(trans('account.switch_error_disabled'));
      } else if (status === 401 || body.includes('invalid_token')) {
        setAccountSwitchError(trans('account.switch_error_expired'));
      } else {
        setAccountSwitchError(trans('account.switch_error_generic'));
      }
      await refreshSavedAccounts();
    } finally {
      attempt.finish();
      setSwitchingUserId(null);
    }
  }, [beginAuthAttempt, onRemountAccountRoot, refreshSavedAccounts, resetVolatileSessionState, trans]);

  const handleSignOutAccount = useCallback(async (targetUserId: string) => {
    const activeUserId = authRef.current?.userId ?? null;
    if (activeUserId && targetUserId === activeUserId) {
      await handleLogout();
      return;
    }
    clearPersistedAskDismissals(targetUserId);
    setAccountSwitchError(null);
    if (isNative()) {
      const targetServerUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current;
      if (targetServerUrl) {
        await runWithServerAuthStorageLock(targetServerUrl, async () => {
          await removeSavedAccount(targetServerUrl, targetUserId).catch(() => {});
        });
      }
    } else {
      await logoutAuthAccount({ userId: targetUserId }).catch(() => {});
    }
    await refreshSavedAccounts();
  }, [handleLogout, refreshSavedAccounts]);

  const handleSignOutAll = useCallback(async () => {
    const targetServerUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current;
    const activeUserId = authRef.current?.userId ?? null;
    const activeApiKey = getApiKey();
    clearPersistedAskDismissals();
    const releaseCleanupGate = holdAuthCredentialCleanupGate();
    authMutationGenerationRef.current += 1;
    const staleAuthAttempts = [...activeAuthAttemptSettlementsRef.current];
    resetVolatileSessionState();
    clearApiKey();
    configureExpectedUserId(null);
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    localStorage.removeItem('rcc_auth');
    setAuth(null);
    authRef.current = null;
    try {
      if (isNative() && targetServerUrl) {
        const logoutPrep = await prepareNativeLogoutPushAndKeyRevocation({
          serverUrl: targetServerUrl,
          activeUserId,
          activeApiKey,
        });
        if (logoutPrep.failed) {
          setAccountSwitchError(trans('account.switch_error_generic'));
        }
        await Promise.allSettled(staleAuthAttempts);
        await runWithServerAuthStorageLock(targetServerUrl, async () => {
          for (const item of logoutPrep.pendingItems) {
            await recordPendingPushUnregister(item);
          }
          await clearAllSavedAccounts(targetServerUrl).catch(() => {});
        });
      } else {
        await Promise.allSettled(staleAuthAttempts);
        await logoutAuthAccount({ all: true }).catch(() => {});
      }
      setSavedAccounts([]);
      onRemountAccountRoot?.();
    } finally {
      releaseCleanupGate();
    }
  }, [holdAuthCredentialCleanupGate, onRemountAccountRoot, resetVolatileSessionState, trans]);

  const prepareWebAddAccountReload = useCallback(() => {
    resetVolatileSessionState();
  }, [resetVolatileSessionState]);

  const handleAddAccount = useCallback(() => {
    setAccountSwitchError(null);
    setShowSettingsPage(false);
    setMobileSidebarOpen(false);
    setAddAccountMode(true);
  }, []);

  // Native only: suspend the current server locally and return to the picker.
  // Stored credentials remain isolated under that server URL, so selecting it
  // again can restore the session after a fresh /me authority check.
  const handleChangeServer = useCallback(async () => {
    closeMobileServerMenu();
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    sharedDiscoveryAbortRef.current?.abort();
    sharedDiscoveryAbortRef.current = null;
    sharedDiscoveryGenerationRef.current += 1;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);
    // Both authenticated and LoginPage-initiated switching must keep the gate
    // held through clearServerUrl. Otherwise handleLogout can render the old
    // server's LoginPage after setAuth(null), allowing a fresh credential write
    // to race the remainder of this server-switch operation.
    const releaseCleanupGate = holdAuthCredentialCleanupGate();
    try {
      // LoginPage can be unmounted while a native auth Promise is still writing
      // its server-scoped credential. Wait for it, revoke all in-memory route
      // authority, but do not revoke/delete the saved server session.
      await clearAuthState('change_server', {
        preserveSharedNavigation: false,
        preserveCredentials: true,
        credentialServerUrl: auth?.baseUrl ?? nativeServerUrl,
      });
      try { await clearServerUrl(); } catch { /* ignore */ }
      nativeServerUrlRef.current = null;
      setNativeServerUrl(null);
    } finally {
      releaseCleanupGate();
    }
  }, [auth?.baseUrl, clearAuthState, holdAuthCredentialCleanupGate, nativeServerUrl]);

  const lastNavIntentKeyRef = useRef<string | null>(null);
  const lastAutoFocusedRef = useRef<{ key: string; element: HTMLDivElement } | null>(null);

  const resetServerScopedStateForSwitch = useCallback((
    nextServerId?: string | null,
    options?: { restoreCachedOwnedSessions?: boolean; prefetchedSessions?: SessionInfo[] },
  ): SessionInfo[] => {
    ownedServerEpochRef.current += 1;
    wsAuthoritativeServerEpochRef.current = null;
    staleSubSessionsSnapshotRef.current = rawSubSessionsRef.current;
    managedSharesGenerationRef.current += 1;
    explicitSelectionServerRef.current = null;
    if (pendingDashboardTabCandidateRef.current && pendingDashboardTabCandidateRef.current.serverId !== nextServerId) {
      pendingDashboardTabCandidateRef.current = null;
    }
    if (sessionListRetryRef.current) {
      clearTimeout(sessionListRetryRef.current);
      sessionListRetryRef.current = null;
    }
    if (daemonOfflineGraceTimerRef.current) {
      clearTimeout(daemonOfflineGraceTimerRef.current);
      daemonOfflineGraceTimerRef.current = null;
    }
    resetServerScopedOverlaysAndTargets(nextServerId);
    const restoredIncogMain = nextServerId
      ? (incognitoMainSessionsByServerRef.current.get(nextServerId) ?? [])
      : [];
    const cachedOwnedMain = options?.restoreCachedOwnedSessions && nextServerId
      ? readCachedServerSessions(nextServerId)
      : [];
    const prefetched = options?.prefetchedSessions ?? [];
    const initialSwitchSessions = prefetched.length > 0
      ? mergeRestSessionList(prefetched, cachedOwnedMain, restoredIncogMain)
      : (() => {
          const cachedOwnedNames = new Set(cachedOwnedMain.map((s) => s.name));
          return [
            ...cachedOwnedMain,
            ...restoredIncogMain.filter((s) => !cachedOwnedNames.has(s.name)),
          ];
        })();
    sessionsServerIdRef.current = nextServerId ?? null;
    sessionsRef.current = initialSwitchSessions;
    setSessions(initialSwitchSessions);
    setSessionsLoaded(prefetched.length > 0);
    setAuthoritativeMainCatalog(
      prefetched.length > 0 && nextServerId
        ? {
            serverId: nextServerId,
            complete: false,
            confirmedMainNames: new Set(
              prefetched
                .filter((s) => isNavigableMainSession(s) && s.incognito !== true)
                .map((s) => s.name),
            ),
          }
        : null,
    );
    // Clear only active view state without erasing per-server incognito caches/open windows.
    openSubPersistenceSessionRef.current = null;
    openSubPersistenceServerRef.current = null;
    openSubIdsRef.current = new Set();
    setOpenSubIdsRaw(new Set());
    setRetainedOpenSubIds(new Set());
    setMaximizedSubIds(new Set());
    focusedSubIdRef.current = null;
    setFocusedSubIdState(null);
    lastAutoFocusedRef.current = null;
    chatScrollFnsRef.current.clear();
    subChatScrollFnsRef.current.clear();
    clearPendingMainChatScroll();
    clearPendingSubChatScroll();
    if (!nextServerId || pendingServerSwitchScrollRef.current !== nextServerId) {
      pendingServerSwitchScrollRef.current = null;
    }
    setActiveSession(null, { remember: false, keepSubWindows: true });
    setSharedActiveDispatchIds(new Map());
    setDaemonStats(null);
    setDaemonOnline(false);
    setConnected(false);
    setConnecting(true);
    setLatencyMs(null);
    const prevOwnerServerId = repoContextsOwnerServerIdRef.current ?? selectedServerIdRef.current;
    if (prevOwnerServerId && repoContextsRef.current.size > 0) {
      repoContextsByServerRef.current.delete(prevOwnerServerId);
      repoContextsByServerRef.current.set(prevOwnerServerId, new Map(repoContextsRef.current));
      while (repoContextsByServerRef.current.size > 20) {
        const oldestKey = repoContextsByServerRef.current.keys().next().value;
        if (oldestKey === undefined) break;
        repoContextsByServerRef.current.delete(oldestKey);
      }
    }
    setDiscussions([]);
    const restoredRepoContexts = nextServerId ? repoContextsByServerRef.current.get(nextServerId) : undefined;
    if (restoredRepoContexts && nextServerId) {
      repoContextsByServerRef.current.delete(nextServerId);
      repoContextsByServerRef.current.set(nextServerId, restoredRepoContexts);
    }
    setRepoContexts(restoredRepoContexts ? new Map(restoredRepoContexts) : new Map());
    repoContextsOwnerServerIdRef.current = nextServerId ?? null;
    setManagedSharesState({ serverId: nextServerId ?? null, loaded: false, shares: [] });
    return initialSwitchSessions;
  }, [resetServerScopedOverlaysAndTargets, setActiveSession]);

  const ownedSwitchIntentGenRef = useRef(0);
  const ownedSwitchInFlightRef = useRef<{ key: string; gen: number } | null>(null);

  const commitOwnedServerSwitch = useCallback((
    serverId: string,
    serverName?: string | null,
    options?: { targetSessionName?: string; prefetchedSessions?: SessionInfo[] },
  ) => {
    flushPendingTimelineSnapshotWrites();
    prewarmServerTimeline(serverId, options?.targetSessionName);
    setMobileFoldedOpen(false);
    setManualDashboard(false);
    dashboardReturnWorkspaceRef.current = null;
    // Save current active session for the server we're leaving BEFORE clearing
    // selectedShareTargetRef so outgoing `kind: 'server'` shared servers persist
    // into `rcc_shared_session_` and restricted shares stay isolated.
    const prevServer = selectedServerIdRef.current ?? localStorage.getItem('rcc_server');
    const currentSession = activeSessionRef.current;
    if (prevServer && prevServer !== serverId) {
      persistActiveSessionBeforeLeave(prevServer, currentSession, selectedShareTargetRef.current);
    }
    selectedShareTargetRef.current = null;
    setSelectedShareTarget(null);
    setSelectedShareCoverageRole(null);
    setSelectedSharedEntryId(null);
    clearSharedTabRestoreMarker();
    setShowSharedReturnGuide(false);

    safeCriticalLocalStorageSetItem('rcc_server', serverId, { preferredServerId: serverId });
    if (serverName) safeCriticalLocalStorageSetItem('rcc_server_name', serverName, { preferredServerId: serverId });

    // The destination server's session list is not loaded yet. Keep the
    // scoped snapshot in storage, but do not put an unvalidated candidate in
    // the hash; the destination hydrate will resolve it against navigable
    // sessions before selecting it.
    // This click, not the route that happened to mount the document, is now
    // authoritative. Converge the canonical state before any hash-sync or late
    // shared-open callback can act on the outgoing server route.
    const nextRoute = { serverId, sessionName: null, sharedEntryId: null };
    cancelDowngradedFallbackRecovery();
    initialHashStateRef.current = nextRoute;
    initialSharedTabRestoreRef.current = null;
    sharedHashRestoreStartedRef.current = true;
    setSharedHashRestorePending(false);
    if (selectedServerIdRef.current !== serverId) {
      pendingServerSwitchScrollRef.current = serverId;
    }
    const targetAccountUserId = ownedServerIdsRef.current.has(serverId)
      ? null
      : (serversRef.current.find((server) => server.id === serverId)?.accountUserId ?? null);
    const nextScope = { serverId, accountUserId: targetAccountUserId };
    setSelectedServerAccountScopeState(nextScope);
    setSelectedServerAccountScope(nextScope);
    selectedServerIdRef.current = serverId;
    setSelectedServerId(serverId);
    setSelectedServerName(serverName ?? null);
    const initialSwitchSessions = resetServerScopedStateForSwitch(serverId, {
      restoreCachedOwnedSessions: true,
      prefetchedSessions: options?.prefetchedSessions,
    });
    const navigableSwitchNames = initialSwitchSessions
      .filter(isNavigableMainSession)
      .map((session) => session.name);
    const explicitTarget = options?.targetSessionName;
    if (explicitTarget && (navigableSwitchNames.length === 0 || navigableSwitchNames.includes(explicitTarget))) {
      explicitSelectionServerRef.current = serverId;
      const isIncogExplicit = isIncognitoMainSessionName(serverId, explicitTarget);
      initialHashStateRef.current = {
        serverId,
        sessionName: isIncogExplicit ? null : explicitTarget,
        sharedEntryId: null,
      };
      setActiveSession(explicitTarget);
      if (!isIncogExplicit && navigableSwitchNames.includes(explicitTarget)) {
        writeServerSession(serverId, explicitTarget);
      }
      writeSafeHashState(serverId, explicitTarget, null);
    } else if (pendingDashboardTabCandidateRef.current?.serverId === serverId) {
      writeSafeHashState(serverId, null, null);
    } else if (navigableSwitchNames.length > 0) {
      restoreLastTabRef.current(serverId, navigableSwitchNames);
    } else {
      writeSafeHashState(serverId, null, null);
    }
  }, [isIncognitoMainSessionName, persistActiveSessionBeforeLeave, prewarmServerTimeline, resetServerScopedStateForSwitch, setActiveSession, writeSafeHashState]);

  const switchToOwnedServerInApp = useCallback((
    serverId: string,
    serverName?: string | null,
    options?: { targetSessionName?: string },
  ) => {
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    commitOwnedServerSwitch(serverId, serverName, options);
  }, [commitOwnedServerSwitch]);
  switchToOwnedServerInAppRef.current = switchToOwnedServerInApp;

  const handleSelectServer = useCallback(async (
    serverId: string,
    serverName?: string,
    options?: { targetSessionName?: string; preserveDashboardTabCandidate?: boolean },
  ) => {
    if (!options?.preserveDashboardTabCandidate) {
      pendingDashboardTabCandidateRef.current = null;
    }
    updatePendingProVoice((prev) => (prev?.serverId && prev.serverId !== serverId ? null : prev));
    const hadPendingSharedNavigation = Boolean(
      sharedOpenAbortRef.current
      || sharedOpenIntentRef.current
      || externalRouteInFlightKeyRef.current,
    );
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    sharedDiscoveryAbortRef.current?.abort();
    sharedDiscoveryAbortRef.current = null;
    sharedDiscoveryGenerationRef.current += 1;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    setOpeningSharedEntryId(null);
    autoEntryRunRef.current++;
    setMobileSidebarOpen(false);
    closeMobileServerMenu();
    setServerCtxMenu(null);

    const alreadyOnOwnedServer =
      selectedServerIdRef.current === serverId
      && selectedShareTarget === null
      && selectedSharedEntryId === null
      && !manualDashboard;
    if (alreadyOnOwnedServer) {
      ownedSwitchIntentGenRef.current += 1;
      ownedSwitchInFlightRef.current = null;
      if (pendingServerSwitchScrollRef.current === serverId) {
        pendingServerSwitchScrollRef.current = null;
      }
      if (hadPendingSharedNavigation) {
        writeSafeHashState(serverId, activeSessionRef.current ?? null, null);
      }
      return;
    }

    switchToOwnedServerInApp(serverId, serverName, options);
  }, [manualDashboard, selectedShareTarget, selectedSharedEntryId, switchToOwnedServerInApp, writeSafeHashState]);
  handleSelectServerRef.current = handleSelectServer;

  const handleSelectServerForShare = useCallback((
    serverId: string,
    options?: { targetSessionName?: string },
  ) => {
    if (!serverId || serverId === selectedServerIdRef.current) return;
    const serverName = servers.find((s) => s.id === serverId)?.name ?? null;
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    setOpeningSharedEntryId(null);
    autoEntryRunRef.current++;
    switchToOwnedServerInApp(serverId, serverName, options);
  }, [servers, switchToOwnedServerInApp]);

  const handleDismissSharedPayload = useCallback((payloadId: string) => {
    setPendingSharedPayloads((prev) => prev.filter((item) => item.id !== payloadId));
  }, []);

  const handleConfirmShareTargetSession = useCallback((targetServerId: string, targetSessionName: string) => {
    if (!pendingSharedPayload || !targetServerId || !targetSessionName) return;
    const payload = pendingSharedPayload;
    const nextUpload: PendingSharedSessionUpload = {
      id: payload.id,
      serverId: targetServerId,
      sessionName: targetSessionName,
      files: payload.files,
      ...(payload.text ? { text: payload.text } : {}),
    };
    setPendingSharedPayloads((prev) => prev.filter((item) => item.id !== payload.id));
    setPendingSharedUploads((prev) => (
      prev.some((item) => item.id === nextUpload.id) ? prev : [...prev, nextUpload]
    ));
    if (pendingSharedUploads.length === 0) {
      if (targetServerId !== selectedServerIdRef.current) {
        handleSelectServerForShare(targetServerId, { targetSessionName });
      } else {
        selectMainSessionTab(targetSessionName);
      }
    }
  }, [handleSelectServerForShare, pendingSharedPayload, pendingSharedUploads.length, selectMainSessionTab]);

  const handlePendingSharedUploadConsumed = useCallback((id: string) => {
    setPendingSharedUploads((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const activeSharedUploadId = pendingSharedUpload?.id ?? null;
  const hasPendingSharedModal = pendingSharedPayload !== null;
  useEffect(() => {
    if (!pendingSharedUpload) return;
    if (pendingSharedUpload.serverId !== selectedServerIdRef.current) {
      if (hasPendingSharedModal) return;
      handleSelectServerForShare(pendingSharedUpload.serverId);
      selectMainSessionTab(pendingSharedUpload.sessionName);
      return;
    }
    if (pendingSharedUpload.sessionName !== activeSession) {
      selectMainSessionTab(pendingSharedUpload.sessionName);
    }
  }, [activeSession, activeSharedUploadId, handleSelectServerForShare, hasPendingSharedModal, pendingSharedUpload, selectMainSessionTab]);

  const handleUnifiedServerSelect = useCallback((item: UnifiedServerItem) => {
    if (item.isSharedIn) {
      if (item.sharedEntry) {
        void openSharedServerEntryPreferringLast(item.sharedEntry);
      }
      return;
    }
    handleSelectServer(item.id, item.name);
  }, [handleSelectServer, openSharedServerEntryPreferringLast]);

  const selectedServerIsSharedIn = useMemo(() => {
    if (!selectedServerId) return false;
    if (selectedShareTarget !== null) return true;
    return !ownedServerIdsRef.current.has(selectedServerId) && unifiedServers.some((s) => s.id === selectedServerId && s.isSharedIn);
  }, [selectedServerId, selectedShareTarget, unifiedServers]);

  /**
   * The single consumer of route changes this document did not initiate.
   *
   * Nothing used to subscribe to `popstate`/`hashchange`, so editing the
   * address bar, following a direct link into this tab, using back/forward, or
   * having the browser restore a session moved the URL while the app kept
   * rendering — and kept talking to — whatever it had already selected. A user
   * sitting in a shared session who navigated to one of their own servers was
   * left with that server in the address bar and the shared pane still mounted
   * and still privileged.
   *
   * This is deliberately NOT a second router and holds no state of its own: it
   * parses with the existing `readHashState` helper, resolves authorization
   * BEFORE touching any UI, and then converges the same selection setters every
   * other navigation path already uses.
   *
   * Authorization is the load-bearing part. A URL is an intent, never a grant:
   * an owned server must be present in the authorized server set, and a shared
   * target must pass the existing `/api/shares/open` coverage check through
   * `handleOpenSharedEntry`. Anything unknown, expired, revoked, or belonging
   * to another account fails closed — and failing closed explicitly tears down
   * the shared pane rather than leaving a privileged surface mounted under a
   * route that no longer authorizes it.
   */
  useEffect(() => {
    if (!auth || !serversLoaded) return;

    /**
     * Land on the dashboard as an EXPLICIT choice.
     *
     * Simply nulling the selection is not enough: auto-entry reads a null
     * `selectedServerId` as "the user has not picked yet" and helpfully picks
     * one, which is how an unauthorized route ended up re-selecting the shared
     * server (confirmed by stack: the stale hash write came from `choose` in
     * the auto-entry effect). `manualDashboard` is the existing signal for
     * "empty on purpose", so reuse it rather than inventing a second flag.
     */
    const failClosedToDashboard = () => {
      ownedSwitchIntentGenRef.current += 1;
      ownedSwitchInFlightRef.current = null;
      cancelDowngradedFallbackRecovery();
      autoEntryRunRef.current++;
      dashboardReturnWorkspaceRef.current = null;
      pendingDashboardTabCandidateRef.current = null;
      setManualDashboard(true);
      localStorage.removeItem('rcc_server');
      localStorage.removeItem('rcc_server_name');
      localStorage.removeItem('rcc_session');
      clearSharedTabRestoreMarker();
      setSelectedShareTarget(null);
      setSelectedSharedEntryId(null);
      setSelectedServerAccountScopeState(null);
      setSelectedServerAccountScope(null);
      setSelectedServerId(null);
      setSelectedServerName(null);
      setActiveSession(null);
    };

    const consumeExternalRoute = () => {
      const route = readHashState();
      // Same route: nothing to do. Also makes duplicate/coalesced events
      // (hashchange + popstate fire together for one user action) idempotent.
      const routeKey = `${route.serverId ?? ''}|${route.sessionName ?? ''}|${route.sharedEntryId ?? ''}`;
      if (externalRouteInFlightKeyRef.current === routeKey) return;
      if (route.serverId === selectedServerId
        && route.sessionName === (activeSession ?? null)
        && route.sharedEntryId === (selectedSharedEntryId ?? null)) {
        // Already showing this route, so there is nothing to converge — but if
        // some OTHER route is still being authorized, navigating back here is
        // the user abandoning it. Returning early without retiring that work
        // let a late /api/shares/open result land and render a session the user
        // had already left.
        if (externalRouteInFlightKeyRef.current !== null || ownedSwitchInFlightRef.current !== null) {
          ownedSwitchIntentGenRef.current += 1;
          ownedSwitchInFlightRef.current = null;
          cancelDowngradedFallbackRecovery();
          externalRouteInFlightKeyRef.current = null;
          sharedOpenAbortRef.current?.abort();
          sharedOpenAbortRef.current = null;
          sharedOpenGenerationRef.current += 1;
          sharedOpenIntentRef.current = null;
          externalRouteGenerationRef.current += 1;
          setOpeningSharedEntryId(null);
        }
        return;
      }
      externalRouteInFlightKeyRef.current = routeKey;

      // An external navigation is an explicit user intent and outranks any
      // shared-open still in flight, exactly like the in-app navigation paths.
      sharedOpenAbortRef.current?.abort();
      sharedOpenAbortRef.current = null;
      sharedOpenGenerationRef.current += 1;
      sharedOpenIntentRef.current = null;
      setOpeningSharedEntryId(null);
      // Auto-entry treats a null selection as "nobody has chosen yet" and picks
      // a server on the user's behalf. Clearing the selection to fail closed
      // would therefore hand the tab straight back to it, which is how an
      // unauthorized route ended up re-selecting the shared server. Retire the
      // in-flight auto-entry run the same way the in-app navigation handlers do.
      autoEntryRunRef.current++;
      const generation = ++externalRouteGenerationRef.current;

      // Route cleared (back to the dashboard URL): drop everything, including
      // any shared authority.
      if (!route.serverId) {
        externalRouteInFlightKeyRef.current = null;
        failClosedToDashboard();
        return;
      }

      // Ownership is asked of the authoritative inventory, NOT of `servers`.
      // Using `servers.find` here meant that once a share had been opened its
      // server was permanently treated as owned, so revisiting that route
      // skipped /api/shares/open and a revoked or expired share still rendered.
      const ownedServer = ownedServerIdsRef.current.has(route.serverId)
        ? servers.find((server) => server.id === route.serverId)
        : undefined;
      if (ownedServer) {
        cancelDowngradedFallbackRecovery();
        const switchingServers = ownedServer.id !== selectedServerIdRef.current;
        const commitExternalOwnedRoute = (prefetchedSessions?: SessionInfo[]) => {
          if (externalRouteInFlightKeyRef.current === routeKey) {
            externalRouteInFlightKeyRef.current = null;
          }
          if (switchingServers) {
            persistActiveSessionBeforeLeave(
              selectedServerIdRef.current,
              activeSessionRef.current,
              selectedShareTargetRef.current,
            );
            flushPendingTimelineSnapshotWrites();
            prewarmServerTimeline(ownedServer.id, route.sessionName);
            setMobileFoldedOpen(false);
          } else if (selectedShareTarget !== null) {
            resetServerScopedOverlaysAndTargets(ownedServer.id);
          }
          const restoredSwitchSessions = switchingServers
            ? resetServerScopedStateForSwitch(ownedServer.id, {
                restoreCachedOwnedSessions: true,
                prefetchedSessions,
              })
            : sessions;
          // Converge atomically onto the owned server; any prior shared authority
          // is dropped in the same turn so no privileged pane survives the move.
          selectedShareTargetRef.current = null;
          setSelectedShareTarget(null);
          setSelectedSharedEntryId(null);
          clearSharedTabRestoreMarker();
          setShowSharedReturnGuide(false);
          setManualDashboard(false);
          safeCriticalLocalStorageSetItem('rcc_server', ownedServer.id, { preferredServerId: ownedServer.id });
          if (ownedServer.name) safeCriticalLocalStorageSetItem('rcc_server_name', ownedServer.name, { preferredServerId: ownedServer.id });
          initialHashStateRef.current = {
            serverId: ownedServer.id,
            sessionName: route.sessionName,
            sharedEntryId: null,
          };
          const nextScope = { serverId: ownedServer.id, accountUserId: null };
          setSelectedServerAccountScopeState(nextScope);
          setSelectedServerAccountScope(nextScope);
          selectedServerIdRef.current = ownedServer.id;
          setSelectedServerId(ownedServer.id);
          setSelectedServerName(ownedServer.name ?? null);
          const navigableSwitchNames = restoredSwitchSessions
            .filter(isNavigableMainSession)
            .map((session) => session.name);
          if (route.sessionName && navigableSwitchNames.includes(route.sessionName)) {
            explicitSelectionServerRef.current = ownedServer.id;
            setActiveSession(route.sessionName);
            if (!isIncognitoMainSessionName(ownedServer.id, route.sessionName)) {
              writeServerSession(ownedServer.id, route.sessionName);
            }
            writeSafeHashState(ownedServer.id, route.sessionName, null);
          } else if (switchingServers && !route.sessionName && navigableSwitchNames.length > 0) {
            restoreLastTabRef.current(ownedServer.id, navigableSwitchNames);
          } else {
            setActiveSession(null);
          }
          if (externalRouteInFlightKeyRef.current === routeKey) externalRouteInFlightKeyRef.current = null;
        };

        ownedSwitchIntentGenRef.current += 1;
        ownedSwitchInFlightRef.current = null;
        commitExternalOwnedRoute();
        return;
      }

      // Not an owned server. The only way this may render is if the existing
      // share-open path authorizes it; the inventory is navigation UI, so a
      // hash-only target is reconstructed and left for the server to judge.
      const plan = resolveHashSharedEntryPlan({
        entries: sharedEntries,
        serverId: route.serverId,
        sessionName: route.sessionName,
        sharedEntryId: route.sharedEntryId,
        excludedEntryIds: deniedSharedEntryIdsRef.current,
      });
      const discovered = plan?.entry ?? null;
      const entry = discovered
        ?? sharedEntryFallbackFromHash(route.sharedEntryId, route.serverId, route.sessionName);

      if (!entry) {
        // Unknown/unauthorized route: fail closed. Never keep a stale shared
        // pane alive under a route that does not authorize it.
        externalRouteInFlightKeyRef.current = null;
        failClosedToDashboard();
        return;
      }

      const preferredSessionName = plan?.preferredSessionName ?? route.sessionName;
      const isDowngradedFallback = !discovered && entry.target.kind !== 'server';
      const recoveryEpoch = isDowngradedFallback ? ++sharedFallbackRecoveryEpochRef.current : undefined;
      if (isDowngradedFallback && recoveryEpoch !== undefined) {
        downgradedFallbackShareRef.current = {
          entryId: entry.id,
          serverId: entry.serverId,
          requestedSessionName: preferredSessionName,
          committed: false,
          recoveryEpoch,
          lastAttemptedDiscoverySeq: sharedEntriesSuccessSeqRef.current,
        };
      }

      void handleOpenSharedEntry(entry, {
        preferredSessionName,
        fallbackEntry: plan?.fallbackEntry ?? null,
        isDowngradedFallback,
        recoveryEpoch,
        source: 'external',
      })
        .then((result) => {
          if (externalRouteInFlightKeyRef.current === routeKey) externalRouteInFlightKeyRef.current = null;
          if (generation !== externalRouteGenerationRef.current) return;
          if (result === 'opened' || result === 'superseded' || result === 'duplicate') return;
          // Expired/revoked/cross-user share: the server refused. Tear the
          // privileged surface down instead of leaving it on screen.
          failClosedToDashboard();
        });
    };

    window.addEventListener('hashchange', consumeExternalRoute);
    window.addEventListener('popstate', consumeExternalRoute);
    return () => {
      window.removeEventListener('hashchange', consumeExternalRoute);
      window.removeEventListener('popstate', consumeExternalRoute);
    };
  }, [
    activeSession,
    auth,
    cancelDowngradedFallbackRecovery,
    handleOpenSharedEntry,
    isIncognitoMainSessionName,
    persistActiveSessionBeforeLeave,
    selectedServerId,
    selectedSharedEntryId,
    servers,
    serversLoaded,
    sessions,
    setActiveSession,
    sharedEntries,
  ]);

  const [pendingPrefills, setPendingPrefills] = useState<Record<string, string>>({});
  const [pendingTaskQuote, setPendingTaskQuote] = useState<PendingTaskQuote | null>(null);
  const taskQuoteNonceRef = useRef(0);
  const consumePendingTaskQuote = useCallback((nonce: number) => {
    setPendingTaskQuote((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);

  const consumePendingTaskPanelCollapse = useCallback((nonce?: number) => {
    markPendingTaskPanelCollapseConfirmed(nonce);
    clearPendingTaskPanelCollapse(nonce);
    setPendingTaskPanelCollapse((prev) => (nonce === undefined || prev?.nonce === nonce ? null : prev));
  }, []);

  const resolveNavigationSubSession = useCallback((sessionName: string, candidates: readonly SubSession[]) => {
    const exact = candidates.find((candidate) => candidate.sessionName === sessionName);
    if (exact) return { isSubSession: true, sub: exact };

    const idMatch = sessionName.match(/^deck_sub_(.+)$/);
    if (idMatch) {
      const byId = candidates.find((candidate) => candidate.id === idMatch[1]);
      if (byId) return { isSubSession: true, sub: byId };
    }
    const byIdDirect = candidates.find((candidate) => candidate.id === sessionName);
    if (byIdDirect) return { isSubSession: true, sub: byIdDirect };

    return {
      isSubSession: !!idMatch,
      sub: undefined,
    };
  }, []);

  const dismissNotificationBlockingViews = useCallback(() => {
    setManualDashboard(false);
    setShowTaskMode(false);
    setShowSupervisionTaskConsole(false);
    setShowSettingsPage(false);
    setShowAdminPage(false);
    setShowUsageSummaryPage(false);
    closeControlledNodes();
    setShowDownloadsModal(false);
    setShowDiscussionsPage(false);
    setShowRepoPage(false);
    setShowCronManager(false);
    setShowCcPresetManager(false);
    setShowMobileFileBrowser(false);
    setShowSharedContextManagement(false);
    setShowSharedContextDiagnostics(false);
    setShowCloudDocs(false);
    closeMobileServerMenu();
    setShowNewUserGuidePrompt(false);
    setGuidePromptSnoozed(true);
    setShowNewUserGuide(false);
    setShowDesktopFileBrowser(false);
    setPreviewFileRequest(null);
    setRemoteDesktopWorkspaceMinimized((prev) => (remoteDesktopWorkspaceRef.current.open && !prev ? true : prev));
    setRemoteDesktopWallMinimized((prev) => (remoteDesktopWallOpenRef.current && !prev ? true : prev));
  }, [closeControlledNodes]);
  dismissNotificationBlockingViewsRef.current = dismissNotificationBlockingViews;

  // Helper: navigate to a session (main or sub) without reload.
  // For sub-sessions, if sub-session data isn't loaded yet, queues a pending nav.
  const navigateToSession = useCallback((
    session: string,
    quote?: string,
    options?: {
      scrollToBottom?: boolean;
      rawPrefill?: string;
      taskQuote?: PendingTaskQuotePayload;
      collapseTarget?: PendingTaskPanelCollapseTarget;
      collapseOverlay?: boolean;
      timeoutMs?: number;
      nativeProOrigin?: NativeProOrigin;
    },
  ) => {
    const target = resolveNavigationSubSession(session, subSessionsRef.current);
    const resolvedCollapseTarget: PendingTaskPanelCollapseTarget | null = options?.collapseTarget
      ?? (options?.collapseOverlay
        ? {
            serverId: selectedServerIdRef.current ?? null,
            sessionName: session,
            nonce: nextTaskPanelCollapseNonce(),
          }
        : null);
    if (target.isSubSession) {
      const sub = target.sub;
      if (!sub) {
        // Sub-sessions not loaded yet — queue for retry when they arrive
        updatePendingNav({
          serverId: selectedServerIdRef.current ?? undefined,
          session,
          quote,
          ...(options?.rawPrefill ? { rawPrefill: options.rawPrefill } : {}),
          ...(options?.taskQuote ? { taskQuote: options.taskQuote } : {}),
          ...(resolvedCollapseTarget ? { collapseTarget: resolvedCollapseTarget } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.nativeProOrigin ? { nativeProOrigin: options.nativeProOrigin } : {}),
        });
        setPendingTaskQuote(null);
        if (resolvedCollapseTarget && !isPendingTaskPanelCollapseConfirmed(resolvedCollapseTarget.nonce)) {
          recordPendingTaskPanelCollapse(resolvedCollapseTarget);
          setPendingTaskPanelCollapse(resolvedCollapseTarget);
        } else {
          clearPendingTaskPanelCollapse(resolvedCollapseTarget?.nonce);
          setPendingTaskPanelCollapse(null);
        }
        return;
      }
      // Activate parent main session first when it is a navigable main session
      if (sub.parentSession && navigableMainSessionsRef.current.some((s) => s.name === sub.parentSession)) {
        safeLocalStorageSetItem('rcc_session', sub.parentSession);
        setActiveSession(sub.parentSession, {
          keepSubWindows: true,
          scrollToBottom: options?.scrollToBottom,
          preserveCollapseTarget: Boolean(resolvedCollapseTarget),
        });
      }
      // Use the same authoritative open path as the mobile sub-session bar.
      // On desktop it preserves the other floating windows and raises this
      // one. On mobile exactly one full-screen sub-session can be visible, so
      // it replaces the previously-open overlay. The old inline add-to-set
      // logic left both mobile windows mounted at the same z-index; whichever
      // happened to render last covered the notification target.
      openSubSessionWindow(sub.id, { scrollToBottom: options?.scrollToBottom });
    } else {
      safeLocalStorageSetItem('rcc_session', session);
      setActiveSession(session, {
        scrollToBottom: options?.scrollToBottom,
        preserveCollapseTarget: Boolean(resolvedCollapseTarget),
      });
      // A mobile sub-session is a full-screen overlay. Merely selecting its
      // already-active parent session restores the persisted overlay, leaving
      // the notification's main-session target hidden underneath it.
      if (isMobileRef.current) closeAllSubSessionWindows();
    }
    const prefillTarget = target.sub ? target.sub.sessionName : session;
    if (quote) {
      const quoteText = `${quote.trim().split('\n').map((l: string) => `> ${l}`).join('\n')}\n`;
      setPendingPrefills((prev) => ({ ...prev, [prefillTarget]: (prev[prefillTarget] || '') + quoteText }));
    }
    if (options?.rawPrefill) {
      const rawText = options.rawPrefill;
      setPendingPrefills((prev) => ({ ...prev, [prefillTarget]: (prev[prefillTarget] || '') + rawText }));
    }
    if (options?.taskQuote) {
      setPendingTaskQuote({
        serverId: selectedServerIdRef.current ?? '',
        sessionName: session,
        quote: options.taskQuote.quote,
        nonce: options.taskQuote.nonce,
      });
    } else {
      setPendingTaskQuote(null);
    }
    if (resolvedCollapseTarget && !isPendingTaskPanelCollapseConfirmed(resolvedCollapseTarget.nonce)) {
      recordPendingTaskPanelCollapse(resolvedCollapseTarget);
      setPendingTaskPanelCollapse(resolvedCollapseTarget);
    } else {
      clearPendingTaskPanelCollapse(resolvedCollapseTarget?.nonce);
      setPendingTaskPanelCollapse((prev) => (resolvedCollapseTarget && prev?.nonce === resolvedCollapseTarget.nonce ? null : (resolvedCollapseTarget ? prev : null)));
    }
  }, [closeAllSubSessionWindows, openSubSessionWindow, resolveNavigationSubSession, setActiveSession, updatePendingNav]);

  const navigateToSessionRef = useRef(navigateToSession);
  navigateToSessionRef.current = navigateToSession;

  // Message pins use the exact same activation path as notification clicks.
  // This keeps parent activation, already-open window fronting, and the
  // not-yet-loaded sub-session retry queue in one authoritative workflow.
  useEffect(() => {
    const navigateToPinnedMessage = (pin: MessagePin, sourceSessionName: string | null) => {
      if (pin.serverId !== selectedServerId) return;
      const target = resolveNavigationSubSession(pin.sessionName, subSessionsRef.current);
      navigateToSession(pin.sessionName, undefined, { scrollToBottom: false });

      // A pin selected from a floating sub-session can target its parent main
      // chat. Hide only that source window so the newly activated main chat is
      // actually visible; other open sub-session windows remain untouched.
      if (!target.isSubSession && sourceSessionName) {
        const sourceSub = subSessionsRef.current.find((candidate) => (
          candidate.sessionName === sourceSessionName
        ));
        if (sourceSub) minimizeSubSessionWindow(sourceSub.id);
      }
    };
    const unsubscribe = subscribeMessagePinNavigation(navigateToPinnedMessage);
    const pending = peekPendingMessagePinNavigation();
    if (pending) navigateToPinnedMessage(pending.pin, pending.sourceSessionName);
    return unsubscribe;
  }, [minimizeSubSessionWindow, navigateToSession, resolveNavigationSubSession, selectedServerId]);

  const isNativeProOriginActive = useCallback((origin: NativeProOrigin): boolean => {
    const currentAuthUserId = authRef.current?.userId ?? null;
    if (origin.userId && (!currentAuthUserId || origin.userId !== currentAuthUserId)) {
      return false;
    }
    if (origin.kind === 'session') {
      return activeNativeProSessionTapRef.current?.nonce === origin.nonce;
    }
    return pendingProVoiceRef.current?.nonce === origin.nonce;
  }, []);

  // Reactive: once destination server + sessions (and sub-sessions if needed) hydrate, apply pendingNav.
  useEffect(() => {
    if (!pendingNav) return;
    const origin = pendingNav.nativeProOrigin;
    if (origin && !isNativeProOriginActive(origin)) {
      updatePendingNav((prev) => (prev === pendingNav ? null : prev));
      return;
    }
    if (pendingNav.serverId && selectedServerId !== pendingNav.serverId) return;
    if (origin) {
      if (!auth || !serversLoaded || !selectedServerId || !servers.some((s) => s.id === selectedServerId)) return;
      const target = resolveNavigationSubSession(pendingNav.session, subSessions);
      const navOptions = {
        ...(pendingNav.taskQuote ? { taskQuote: pendingNav.taskQuote } : {}),
        ...(pendingNav.collapseTarget ? { collapseTarget: pendingNav.collapseTarget } : {}),
        ...(pendingNav.collapseOverlay ? { collapseOverlay: pendingNav.collapseOverlay } : {}),
      };
      if (target.isSubSession) {
        if (!subSessionsAuthoritativelyLoaded) return;
        if (target.sub) {
          navigateToSession(pendingNav.session, pendingNav.quote, navOptions);
          updatePendingNav(null);
          if (origin.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === origin.nonce) {
            activeNativeProSessionTapRef.current = null;
          }
          return;
        }
        updatePendingNav(null);
        if (origin.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === origin.nonce) {
          activeNativeProSessionTapRef.current = null;
        } else if (origin.kind === 'voice') {
          updatePendingProVoice((prev) => (prev?.nonce === origin.nonce ? null : prev));
        }
        clearPendingTaskPanelCollapse();
        setPendingTaskPanelCollapse(null);
        if (shouldRestoreUnconfirmedOrEmptyTab(selectedServerId)) {
          restoreLastTabRef.current(selectedServerId, navigableMainSessions.map((s) => s.name));
        }
        return;
      }
      if (authoritativeMainCatalog?.serverId !== selectedServerId) return;
      const existsInMain = isMainSessionConfirmedByCatalog(
        pendingNav.session,
        sessions,
        authoritativeMainCatalog,
        selectedServerId,
      );
      if (existsInMain) {
        navigateToSession(pendingNav.session, pendingNav.quote, navOptions);
        updatePendingNav(null);
        if (origin.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === origin.nonce) {
          activeNativeProSessionTapRef.current = null;
        }
        return;
      }
      if (!authoritativeMainCatalog.complete) return;
      updatePendingNav(null);
      if (origin.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === origin.nonce) {
        activeNativeProSessionTapRef.current = null;
      } else if (origin.kind === 'voice') {
        updatePendingProVoice((prev) => (prev?.nonce === origin.nonce ? null : prev));
      }
      clearPendingTaskPanelCollapse();
      setPendingTaskPanelCollapse(null);
      if (shouldRestoreUnconfirmedOrEmptyTab(selectedServerId)) {
        restoreLastTabRef.current(selectedServerId, navigableMainSessions.map((s) => s.name));
      }
      return;
    }

    if (!sessionsLoaded) return;
    const target = resolveNavigationSubSession(pendingNav.session, subSessions);
    const navOptions = {
      ...(pendingNav.rawPrefill ? { rawPrefill: pendingNav.rawPrefill } : {}),
      ...(pendingNav.taskQuote ? { taskQuote: pendingNav.taskQuote } : {}),
      ...(pendingNav.collapseTarget ? { collapseTarget: pendingNav.collapseTarget } : {}),
      ...(pendingNav.collapseOverlay ? { collapseOverlay: pendingNav.collapseOverlay } : {}),
    };
    if (target.isSubSession) {
      if (!target.sub) return;
      navigateToSession(pendingNav.session, pendingNav.quote, navOptions);
      updatePendingNav(null);
      return;
    }
    const existsInMain = sessions.some((s) => s.name === pendingNav.session);
    if (existsInMain) {
      navigateToSession(pendingNav.session, pendingNav.quote, navOptions);
      updatePendingNav(null);
      return;
    }
    // Non-existent / deleted main session once destination server sessions loaded:
    // clear pendingNav and fall back cleanly to the server's normal tab.
    updatePendingNav(null);
    clearPendingTaskPanelCollapse();
    setPendingTaskPanelCollapse(null);
    if (selectedServerId && shouldRestoreUnconfirmedOrEmptyTab(selectedServerId)) {
      restoreLastTabRef.current(selectedServerId, navigableMainSessions.map((s) => s.name));
    }
  }, [
    auth,
    authoritativeMainCatalog,
    isNativeProOriginActive,
    navigableMainSessions,
    navigateToSession,
    pendingNav,
    resolveNavigationSubSession,
    selectedServerId,
    servers,
    serversLoaded,
    sessions,
    sessionsLoaded,
    shouldRestoreUnconfirmedOrEmptyTab,
    subSessions,
    subSessionsAuthoritativelyLoaded,
    updatePendingNav,
    updatePendingProVoice,
  ]);

  // Safety timeout: if pending nav isn't resolved within timeoutMs (default 8s), clear it and fall back cleanly.
  useEffect(() => {
    if (!pendingNav) return;
    const timeoutMs = pendingNav.timeoutMs ?? 8000;
    const timer = setTimeout(() => {
      const expired = pendingNavRef.current;
      updatePendingNav(null);
      if (expired?.nativeProOrigin?.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === expired.nativeProOrigin.nonce) {
        activeNativeProSessionTapRef.current = null;
      }
      clearPendingTaskPanelCollapse();
      setPendingTaskPanelCollapse(null);
      if (
        expired
        && (!expired.serverId || expired.serverId === selectedServerIdRef.current)
        && shouldRestoreUnconfirmedOrEmptyTab(selectedServerIdRef.current)
      ) {
        restoreLastTabRef.current(
          selectedServerIdRef.current!,
          navigableMainSessionsRef.current.map((s) => s.name),
        );
      }
    }, timeoutMs);
    return () => clearTimeout(timer);
  }, [pendingNav, shouldRestoreUnconfirmedOrEmptyTab, updatePendingNav]);

  const navigateToTargetServerAndSession = useCallback((
    targetServerId?: string | null,
    targetSession?: string | null,
    quote?: string,
    taskQuote?: PendingTaskQuotePayload,
    collapseTargetOrOverlay?: PendingTaskPanelCollapseTarget | boolean,
    rawPrefill?: string,
    timeoutMs?: number,
    nativeProOrigin?: NativeProOrigin,
  ) => {
    if (nativeProOrigin && !isNativeProOriginActive(nativeProOrigin)) {
      return;
    }
    const sid = typeof targetServerId === 'string' && targetServerId.trim() ? targetServerId : null;
    const session = typeof targetSession === 'string' && targetSession.trim() ? targetSession : null;
    const needsServerSwitch = Boolean(sid) && (
      sid !== selectedServerIdRef.current
      || selectedSharedEntryId !== null
      || selectedShareTarget !== null
    );

    dismissNotificationBlockingViews();

    const scopedServerId = sid ?? selectedServerIdRef.current ?? undefined;
    const resolvedCollapseTarget: PendingTaskPanelCollapseTarget | null = (
      typeof collapseTargetOrOverlay === 'object' && collapseTargetOrOverlay !== null
        ? collapseTargetOrOverlay
        : (collapseTargetOrOverlay === true && session
          ? {
              serverId: scopedServerId ?? null,
              sessionName: session,
              nonce: nextTaskPanelCollapseNonce(),
            }
          : null)
    );

    const nativeTargetReady = nativeProOrigin
      ? Boolean(
          scopedServerId
          && !needsServerSwitch
          && (session
            ? (isSubSessionName(session)
              ? authoritativeSubSessionsServerIdRef.current === scopedServerId
                && Boolean(resolveNavigationSubSession(session, subSessionsRef.current).sub)
              : (authoritativeMainCatalogRef.current?.serverId === scopedServerId
                && (isMainSessionConfirmedByCatalog(
                  session,
                  sessionsRef.current,
                  authoritativeMainCatalogRef.current,
                  scopedServerId,
                )
                  || authoritativeMainCatalogRef.current?.complete)))
            : true),
        )
      : Boolean(scopedServerId && !needsServerSwitch && sessionsLoadedRef.current);

    if (needsServerSwitch || (session && !nativeTargetReady)) {
      setPendingTaskQuote(null);
      if (session) {
        updatePendingNav({
          serverId: scopedServerId,
          session,
          quote,
          ...(rawPrefill ? { rawPrefill } : {}),
          ...(taskQuote ? { taskQuote } : {}),
          ...(resolvedCollapseTarget ? { collapseTarget: resolvedCollapseTarget } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(nativeProOrigin ? { nativeProOrigin } : {}),
        });
        if (resolvedCollapseTarget && !isPendingTaskPanelCollapseConfirmed(resolvedCollapseTarget.nonce)) {
          recordPendingTaskPanelCollapse(resolvedCollapseTarget);
          setPendingTaskPanelCollapse(resolvedCollapseTarget);
        } else {
          clearPendingTaskPanelCollapse(resolvedCollapseTarget?.nonce);
          setPendingTaskPanelCollapse((prev) => (resolvedCollapseTarget && prev?.nonce === resolvedCollapseTarget.nonce ? null : (resolvedCollapseTarget ? prev : null)));
        }
      } else {
        updatePendingNav(null);
        clearPendingTaskPanelCollapse();
        setPendingTaskPanelCollapse(null);
      }
      if (needsServerSwitch && sid) {
        void handleSelectServer(sid);
      }
      return;
    }

    if (nativeProOrigin && session) {
      const targetExists = isSubSessionName(session)
        ? Boolean(resolveNavigationSubSession(session, subSessionsRef.current).sub)
        : isMainSessionConfirmedByCatalog(
            session,
            sessionsRef.current,
            authoritativeMainCatalogRef.current,
            scopedServerId ?? null,
          );
      if (!targetExists) {
        updatePendingNav((prev) => (prev?.nativeProOrigin ? null : prev));
        if (nativeProOrigin.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === nativeProOrigin.nonce) {
          activeNativeProSessionTapRef.current = null;
        } else if (nativeProOrigin.kind === 'voice') {
          updatePendingProVoice((prev) => (prev?.nonce === nativeProOrigin.nonce ? null : prev));
        }
        return;
      }
    }

    updatePendingNav(null);
    if (session) {
      navigateToSession(session, quote, {
        ...(rawPrefill ? { rawPrefill } : {}),
        ...(taskQuote ? { taskQuote } : {}),
        ...(resolvedCollapseTarget ? { collapseTarget: resolvedCollapseTarget } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(nativeProOrigin ? { nativeProOrigin } : {}),
      });
      if (nativeProOrigin?.kind === 'session' && activeNativeProSessionTapRef.current?.nonce === nativeProOrigin.nonce) {
        activeNativeProSessionTapRef.current = null;
      }
    } else {
      setPendingTaskQuote(null);
      clearPendingTaskPanelCollapse();
      setPendingTaskPanelCollapse(null);
    }
  }, [
    dismissNotificationBlockingViews,
    handleSelectServer,
    isNativeProOriginActive,
    navigateToSession,
    resolveNavigationSubSession,
    selectedShareTarget,
    selectedSharedEntryId,
    updatePendingNav,
    updatePendingProVoice,
  ]);
  navigateToTargetServerAndSessionRef.current = navigateToTargetServerAndSession;

  const handleCollabJump = useCallback((target: CollabJumpTarget) => {
    dispatchCollabJump(target, {
      servers: serversRef.current,
      navigateToTargetServerAndSession,
      notifyUnavailable: (server) => {
        showErrorToast(trans('collab.card.server_unavailable', { server }));
      },
    });
  }, [navigateToTargetServerAndSession, showErrorToast, trans]);

  // Deferred cold-start resolution for native Pro widget taps (task server switch, session target, or label lookup).
  useEffect(() => {
    if (!pendingProRoute || !auth || !serversLoaded) return;
    if (pendingProRoute.userId && pendingProRoute.userId !== auth.userId) {
      updatePendingProRoute(null);
      return;
    }
    if (pendingProRoute.kind === 'task') {
      const targetServerId = pendingProRoute.serverId;
      if (
        targetServerId
        && targetServerId !== selectedServerId
        && servers.some((s) => s.id === targetServerId)
      ) {
        void handleSelectServer(targetServerId);
      }
      setShowTaskMode(true);
      updatePendingProRoute(null);
      return;
    }
    if (servers.length === 0) {
      activeNativeProSessionTapRef.current = null;
      updatePendingProRoute(null);
      return;
    }

    if (pendingProRoute.kind === 'session_target') {
      const routeNonce = pendingProRoute.nonce;
      const targetServerId = pendingProRoute.serverId;
      const targetSession = pendingProRoute.sessionName;
      if (targetServerId) {
        if (activeNativeProSessionTapRef.current?.nonce !== routeNonce) {
          updatePendingProRoute(null);
          return;
        }
        updatePendingProRoute(null);
        if (!servers.some((s) => s.id === targetServerId)) {
          activeNativeProSessionTapRef.current = null;
          return;
        }
        navigateToTargetServerAndSession(
          targetServerId,
          targetSession,
          undefined,
          undefined,
          undefined,
          undefined,
          PRO_NATIVE_INTENT_TIMEOUT_MS,
          targetSession ? { kind: 'session', nonce: routeNonce, userId: auth.userId } : undefined,
        );
        return;
      }
      if (!selectedServerId || !servers.some((s) => s.id === selectedServerId)) return;
      if (activeNativeProSessionTapRef.current?.nonce !== routeNonce) {
        updatePendingProRoute(null);
        return;
      }
      updatePendingProRoute(null);
      if (targetSession) {
        navigateToTargetServerAndSession(
          selectedServerId,
          targetSession,
          undefined,
          undefined,
          undefined,
          undefined,
          PRO_NATIVE_INTENT_TIMEOUT_MS,
          { kind: 'session', nonce: routeNonce, userId: auth.userId },
        );
      }
      return;
    }

    if (!selectedServerId || !servers.some((s) => s.id === selectedServerId)) return;
    const label = pendingProRoute.label;
    const routeNonce = pendingProRoute.nonce;
    if (!label) {
      activeNativeProSessionTapRef.current = null;
      updatePendingProRoute(null);
      return;
    }
    if (activeNativeProSessionTapRef.current?.nonce !== routeNonce) {
      updatePendingProRoute(null);
      return;
    }

    const mainCatalogReady = authoritativeMainCatalog?.serverId === selectedServerId;
    const mainCatalogComplete = Boolean(mainCatalogReady && authoritativeMainCatalog?.complete);
    const subCatalogReady = subSessionsAuthoritativelyLoaded;
    if (mainCatalogReady) {
      const mainMatch = resolveProSessionLabelTarget(label, {
        servers: [],
        mainSessions: filterConfirmedMainSessions(navigableMainSessions, authoritativeMainCatalog, selectedServerId),
        subSessions: [],
      });
      if (mainMatch) {
        updatePendingProRoute(null);
        navigateToTargetServerAndSession(
          mainMatch.serverId ?? selectedServerId,
          mainMatch.sessionName,
          undefined,
          undefined,
          undefined,
          undefined,
          PRO_NATIVE_INTENT_TIMEOUT_MS,
          mainMatch.sessionName ? { kind: 'session', nonce: routeNonce, userId: auth.userId } : undefined,
        );
        return;
      }
    }
    if (subCatalogReady) {
      const subMatch = resolveProSessionLabelTarget(label, {
        servers: [],
        mainSessions: [],
        subSessions,
      });
      if (subMatch) {
        updatePendingProRoute(null);
        navigateToTargetServerAndSession(
          subMatch.serverId ?? selectedServerId,
          subMatch.sessionName,
          undefined,
          undefined,
          undefined,
          undefined,
          PRO_NATIVE_INTENT_TIMEOUT_MS,
          subMatch.sessionName ? { kind: 'session', nonce: routeNonce, userId: auth.userId } : undefined,
        );
        return;
      }
    }
    if (mainCatalogComplete && subCatalogReady) {
      updatePendingProRoute(null);
      const fullMatch = resolveProSessionLabelTarget(label, {
        servers,
        mainSessions: navigableMainSessions,
        subSessions,
      });
      if (fullMatch) {
        navigateToTargetServerAndSession(
          fullMatch.serverId ?? selectedServerId,
          fullMatch.sessionName,
          undefined,
          undefined,
          undefined,
          undefined,
          PRO_NATIVE_INTENT_TIMEOUT_MS,
          fullMatch.sessionName ? { kind: 'session', nonce: routeNonce, userId: auth.userId } : undefined,
        );
      } else {
        activeNativeProSessionTapRef.current = null;
      }
    }
  }, [
    auth,
    authoritativeMainCatalog,
    handleSelectServer,
    navigableMainSessions,
    navigateToTargetServerAndSession,
    pendingProRoute,
    selectedServerId,
    servers,
    serversLoaded,
    subSessions,
    subSessionsAuthoritativelyLoaded,
    updatePendingProRoute,
  ]);

  useEffect(() => {
    if (!pendingProVoice?.routePending || !auth || !serversLoaded) return;
    if (pendingProVoice.userId && pendingProVoice.userId !== auth.userId) {
      updatePendingProVoice(null);
      return;
    }
    if (servers.length === 0) {
      updatePendingProVoice((prev) => (prev?.nonce === pendingProVoice.nonce ? null : prev));
      return;
    }
    if (pendingProVoice.serverId) {
      if (!servers.some((s) => s.id === pendingProVoice.serverId)) {
        updatePendingProVoice((prev) => (prev?.nonce === pendingProVoice.nonce ? null : prev));
        return;
      }
      const dispatchedNonce = pendingProVoice.nonce;
      const targetServerId = pendingProVoice.serverId;
      const targetSessionName = pendingProVoice.sessionName;
      updatePendingProVoice((prev) => (
        prev?.nonce === dispatchedNonce ? { ...prev, routePending: false } : prev
      ));
      navigateToTargetServerAndSession(
        targetServerId,
        targetSessionName,
        undefined,
        undefined,
        undefined,
        undefined,
        PRO_NATIVE_INTENT_TIMEOUT_MS,
        { kind: 'voice', nonce: dispatchedNonce, userId: auth.userId },
      );
      return;
    }
    if (!selectedServerId || !servers.some((s) => s.id === selectedServerId)) return;
    const dispatchedNonce = pendingProVoice.nonce;
    const targetSessionName = pendingProVoice.sessionName;
    updatePendingProVoice((prev) => (
      prev?.nonce === dispatchedNonce ? { ...prev, routePending: false } : prev
    ));
    navigateToTargetServerAndSession(
      selectedServerId,
      targetSessionName,
      undefined,
      undefined,
      undefined,
      undefined,
      PRO_NATIVE_INTENT_TIMEOUT_MS,
      { kind: 'voice', nonce: dispatchedNonce, userId: auth.userId },
    );
  }, [
    auth,
    navigateToTargetServerAndSession,
    pendingProVoice,
    selectedServerId,
    servers,
    serversLoaded,
    updatePendingProVoice,
  ]);

  const matchesPendingProVoiceTarget = (
    currentServerId: string | null,
    sessionName: string,
    defaultFocus: boolean,
  ): number | null => {
    if (!pendingProVoice || pendingProVoice.routePending) return null;
    if (!auth || !serversLoaded) return null;
    if (!currentServerId || !servers.some((s) => s.id === currentServerId)) return null;
    if (isSubSessionName(sessionName)) {
      if (!subSessionsAuthoritativelyLoaded) return null;
      if (!pendingProVoice.sessionName && authoritativeMainCatalog?.serverId !== currentServerId) return null;
    } else if (!isMainSessionConfirmedByCatalog(sessionName, sessions, authoritativeMainCatalog, currentServerId)) {
      return null;
    }
    if (pendingProVoice.userId && pendingProVoice.userId !== auth.userId) return null;
    if (pendingProVoice.serverId && currentServerId !== pendingProVoice.serverId) return null;
    if (pendingNavRef.current?.session) return null;
    if (pendingProVoice.sessionName) {
      return pendingProVoice.sessionName === sessionName ? pendingProVoice.nonce : null;
    }
    return defaultFocus ? pendingProVoice.nonce : null;
  };

  // Push notification tap → navigate to the right server + session.
  useEffect(() => {
    const handler = (e: Event) => {
      const { serverId: sid, session, quote, taskContext, taskPanelCollapseNonce } = (e as CustomEvent).detail ?? {};
      let nextTaskQuote: PendingTaskQuotePayload | undefined;
      const cleanTitle = (taskContext as GlobalTaskJumpContext | undefined)?.title?.trim() ?? '';
      let collapseTarget: PendingTaskPanelCollapseTarget | undefined;
      if (cleanTitle) {
        const quoteText = formatTaskJumpQuote(cleanTitle, i18n?.resolvedLanguage || i18n?.language);
        taskQuoteNonceRef.current += 1;
        nextTaskQuote = { quote: quoteText, nonce: taskQuoteNonceRef.current };
        if (typeof session === 'string' && session.trim()) {
          const collapseNonce = (typeof taskPanelCollapseNonce === 'number')
            ? taskPanelCollapseNonce
            : nextTaskPanelCollapseNonce();
          collapseTarget = {
            serverId: typeof sid === 'string' && sid.trim() ? sid.trim() : (selectedServerIdRef.current ?? null),
            sessionName: session.trim(),
            nonce: collapseNonce,
          };
          recordPendingTaskPanelCollapse(collapseTarget);
          setPendingTaskPanelCollapse(collapseTarget);
          window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
        } else {
          window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
        }
      } else {
        clearPendingTaskPanelCollapse();
        setPendingTaskPanelCollapse(null);
      }
      navigateToTargetServerAndSession(
        sid as string | undefined,
        session as string | undefined,
        quote as string | undefined,
        nextTaskQuote,
        collapseTarget,
      );
    };
    window.addEventListener('deck:navigate', handler);

    const discussionHandler = (e: Event) => {
      const { fileId } = (e as CustomEvent).detail ?? {};
      if (fileId) {
        runVersionSensitiveAction(trans('p2p.discussions.title'), () => {
          setDiscussionInitialId(fileId);
          setShowDiscussionsPage(true);
        });
      }
    };
    window.addEventListener('deck:view-discussion', discussionHandler);

    return () => { window.removeEventListener('deck:navigate', handler); window.removeEventListener('deck:view-discussion', discussionHandler); };
  }, [
    i18n?.language,
    i18n?.resolvedLanguage,
    navigateToTargetServerAndSession,
    runVersionSensitiveAction,
    trans,
  ]);

  // Dispatch buffered Universal Links and external imcodes:// intents once authenticated and workspace-ready.
  useEffect(() => {
    if (pendingExternalDeepLinks.length === 0) return;
    if (!auth || initialAuthVerificationPending) return;
    if (isNative() && !nativeReady) return;

    const allowedHosts: string[] = [];
    if (!isNative() && typeof window !== 'undefined' && window.location.host) {
      allowedHosts.push(window.location.host);
    }
    const configuredServerUrl = isNative()
      ? (nativeResolvedServerUrlRef.current || nativeServerUrl)
      : (getApiBaseUrl() || auth.baseUrl);
    if (configuredServerUrl) allowedHosts.push(configuredServerUrl);
    const currentOrigin = !isNative() && typeof window !== 'undefined' ? window.location.origin : null;
    const apiOrigin = resolveExternalDeepLinkApiOrigin(configuredServerUrl, currentOrigin);

    let activeEntry: PendingExternalDeepLinkState | null = null;
    let intent: ExternalDeepLinkIntent | null = null;
    for (let i = pendingExternalDeepLinks.length - 1; i >= 0; i -= 1) {
      const candidate = pendingExternalDeepLinks[i]!;
      if (
        candidate.boundUserId !== null
        && (
          candidate.boundUserId !== auth.userId
          || (candidate.boundBaseUrl && candidate.boundBaseUrl !== auth.baseUrl)
        )
      ) {
        continue;
      }
      const parsed = parseExternalDeepLink(candidate.rawUrl, {
        allowedHosts,
        currentOrigin,
        apiOrigin,
      });
      if (!parsed) continue;
      activeEntry = candidate;
      intent = parsed;
      break;
    }

    if (!activeEntry || !intent) {
      consumePendingExternalDeepLink();
      return;
    }

    // Commit supersession of any still-in-flight cold launch once a validated warm `appUrlOpen` wins,
    // before awaiting workspace hydration or clearing the pending buffer, so late `getLaunchUrl()` cannot replay.
    if (activeEntry.source === 'open') {
      markExternalLaunchSuperseded();
    }

    // Bind unauthenticated startup launches to the first verified auth identity immediately —
    // even if workspace loading (`serversLoaded` / `sessionsLoaded`) is still pending — so a
    // subsequent auth expiry cannot leak the intent to a different account. Also prune any
    // discarded/untrusted candidate entries now that full trust config is available.
    if (activeEntry.boundUserId === null || pendingExternalDeepLinks.length > 1) {
      const claimedState: PendingExternalDeepLinkState = {
        ...activeEntry,
        boundUserId: activeEntry.boundUserId ?? auth.userId,
        boundBaseUrl: activeEntry.boundUserId !== null ? activeEntry.boundBaseUrl : auth.baseUrl,
      };
      if (claimedState.source === 'web' && !isNative()) {
        persistPendingWebDeepLink(
          claimedState.rawUrl,
          claimedState.boundUserId,
          claimedState.boundBaseUrl,
          claimedState.capturedAt,
        );
      }
      updatePendingExternalDeepLinks([claimedState]);
    }

    if (intent.kind === 'task_mode') {
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      setShowTaskMode(true);
      return;
    }

    if (intent.kind === 'cloud_doc') {
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      openCloudDocPreview(intent.docId);
      return;
    }

    if (intent.kind === 'qr_auth') {
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      setShowQrScanner(false);
      setQrAuthModalTarget({ sessionId: intent.sessionId, qrSecret: intent.qrSecret });
      return;
    }

    if (intent.kind === 'remote_desktop') {
      if (!serversLoaded) return;
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      handleOpenRemoteDesktopRef(intent.targetId);
      return;
    }

    if (intent.kind === 'remote_desktop_wall') {
      if (!serversLoaded) return;
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      openRemoteDesktopWall();
      return;
    }

    if (intent.kind === 'voice') {
      if (!serversLoaded) return;
      if (intent.serverId && intent.serverId !== selectedServerId) {
        if (!servers.some((s) => s.id === intent.serverId)) {
          consumePendingExternalDeepLink();
          return;
        }
        dismissNotificationBlockingViews();
        void handleSelectServer(intent.serverId);
        return;
      }
      if (!intent.serverId && !selectedServerId) {
        if (servers.length === 0) {
          consumePendingExternalDeepLink();
          return;
        }
        if (manualDashboard) {
          setManualDashboard(false);
          void handleSelectServer(servers[0]!.id);
        }
        return;
      }
      if (selectedServerId && !sessionsLoaded) return;
      consumePendingExternalDeepLink();
      dismissNotificationBlockingViews();
      const nextNonce = ++proVoiceNonceRef.current;
      updatePendingProVoice({
        serverId: intent.serverId ?? selectedServerIdRef.current ?? null,
        sessionName: intent.sessionName,
        userId: auth.userId ?? null,
        nonce: nextNonce,
      });
      if (intent.sessionName || intent.serverId) {
        navigateToTargetServerAndSession(intent.serverId, intent.sessionName);
      }
      return;
    }

    if (intent.kind === 'session') {
      if (!serversLoaded) return;
      if (intent.serverId && intent.serverId !== selectedServerId) {
        if (!servers.some((s) => s.id === intent.serverId)) {
          consumePendingExternalDeepLink();
          return;
        }
        dismissNotificationBlockingViews();
        void handleSelectServer(intent.serverId);
        return;
      }
      if (!intent.serverId && !selectedServerId) {
        if (servers.length === 0) {
          consumePendingExternalDeepLink();
          return;
        }
        if (manualDashboard) {
          setManualDashboard(false);
          void handleSelectServer(servers[0]!.id);
        }
        return;
      }
      if (selectedServerId && !sessionsLoaded) return;

      const targetSession = intent.sessionName
        ?? activeSessionRef.current
        ?? navigableMainSessionsRef.current[0]?.name
        ?? null;
      consumePendingExternalDeepLink();
      if (targetSession) {
        navigateToTargetServerAndSession(
          intent.serverId ?? selectedServerIdRef.current ?? null,
          targetSession,
          undefined,
          undefined,
          undefined,
          intent.prefill ?? undefined,
        );
      } else {
        dismissNotificationBlockingViews();
      }
      if (intent.mountRemoteDesktopTargetId) {
        handleOpenRemoteDesktopRef(intent.mountRemoteDesktopTargetId);
      }
    }
  }, [
    auth,
    consumePendingExternalDeepLink,
    dismissNotificationBlockingViews,
    handleOpenRemoteDesktopRef,
    handleSelectServer,
    initialAuthVerificationPending,
    manualDashboard,
    nativeReady,
    nativeServerUrl,
    navigateToTargetServerAndSession,
    openCloudDocPreview,
    openRemoteDesktopWall,
    pendingExternalDeepLinks,
    selectedServerId,
    servers,
    serversLoaded,
    sessionsLoaded,
    updatePendingExternalDeepLinks,
    updatePendingProVoice,
  ]);

  const handleJumpToGlobalTaskSession = useCallback((
    targetServerId: string,
    targetSessionName: string,
    taskContext?: GlobalTaskJumpContext,
  ) => {
    if (!targetServerId || !targetSessionName) {
      dismissNotificationBlockingViews();
      return;
    }
    const cleanTitle = taskContext?.title?.trim() ?? '';
    const quote = cleanTitle
      ? formatTaskJumpQuote(cleanTitle, i18n?.resolvedLanguage || i18n?.language)
      : '';
    let nextTaskQuote: PendingTaskQuotePayload | undefined;
    if (quote) {
      taskQuoteNonceRef.current += 1;
      nextTaskQuote = {
        quote,
        nonce: taskQuoteNonceRef.current,
      };
    } else {
      setPendingTaskQuote(null);
    }
    const collapseNonce = nextTaskPanelCollapseNonce();
    const collapseTarget: PendingTaskPanelCollapseTarget = {
      serverId: targetServerId,
      sessionName: targetSessionName,
      nonce: collapseNonce,
    };
    recordPendingTaskPanelCollapse(collapseTarget);
    setPendingTaskPanelCollapse(collapseTarget);
    window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
    navigateToTargetServerAndSession(targetServerId, targetSessionName, undefined, nextTaskQuote, collapseTarget);
  }, [dismissNotificationBlockingViews, i18n?.language, i18n?.resolvedLanguage, navigateToTargetServerAndSession]);

  const handlePairSplit = useCallback((detail: {
    taskId: string;
    title?: string;
    executor: string;
    auditor: string;
    action?: 'open' | 'close' | 'toggle';
  }) => {
    if (isMobileRef.current) return;
    const { taskId, executor, auditor, action = 'toggle' } = detail;
    const title = typeof detail.title === 'string' && detail.title.trim() ? detail.title.trim() : taskId;
    if (!taskId || !executor || !auditor || auditor === 'none') return;

    const resolveSub = (nameOrId: string) => {
      const match = nameOrId.match(/^deck_sub_(.+)$/);
      const subIdCandidate = match ? match[1] : nameOrId;
      const found = subSessionsRef.current.find((s) => s.id === subIdCandidate || s.sessionName === nameOrId || s.id === nameOrId);
      return { id: found ? found.id : subIdCandidate, sub: found };
    };

    const resolvedExec = resolveSub(executor);
    const resolvedAudit = resolveSub(auditor);
    const executorSubId = resolvedExec.id;
    const auditorSubId = resolvedAudit.id;

    const isCurrentActive = activeSplitPairRef.current?.taskId === taskId
      && openSubIdsRef.current.has(executorSubId)
      && openSubIdsRef.current.has(auditorSubId);

    const shouldClose = action === 'close' || (action === 'toggle' && isCurrentActive);

    if (shouldClose) {
      activeSplitPairRef.current = null;
      setActiveSplitPairTaskId(null);
      (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
      window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: null } }));
      minimizeSubSessionWindow(executorSubId);
      minimizeSubSessionWindow(auditorSubId);
      return;
    }

    // Minimizing the first pane clears activeSplitPairRef: capture both ids before that callback.
    const previousSplit = activeSplitPairRef.current;
    if (previousSplit && previousSplit.taskId !== taskId) {
      minimizeSubSessionWindow(previousSplit.executorSubId);
      minimizeSubSessionWindow(previousSplit.auditorSubId);
    }

    const bounds = getDesktopMaximizeBounds() ?? reserveWorkspaceBottom(viewportWorkspaceBelowSessionTabs({
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      minW: 600,
      minH: 400,
    }));
    const halfW = Math.max(300, Math.floor(bounds.w / 2));
    const leftGeom: WindowGeometry = {
      x: bounds.x,
      y: bounds.y,
      w: halfW,
      h: bounds.h,
    };
    const rightGeom: WindowGeometry = {
      x: bounds.x + halfW,
      y: bounds.y,
      w: Math.max(300, bounds.w - halfW),
      h: bounds.h,
    };

    const updateWindowGeom = (subId: string, geom: WindowGeometry) => {
      const key = `rcc_subsession_${subId}`;
      try {
        const raw = localStorage.getItem(key);
        const existing = raw ? JSON.parse(raw) : {};
        localStorage.setItem(key, JSON.stringify({ ...existing, geom, isSplit: true }));
      } catch {}
      window.dispatchEvent(new CustomEvent('deck:subsession-geom', { detail: { subId, geom } }));
    };

    updateWindowGeom(executorSubId, leftGeom);
    updateWindowGeom(auditorSubId, rightGeom);

    clearSubSessionMaximized(executorSubId);
    clearSubSessionMaximized(auditorSubId);
    unpinSubSessionPanel(executorSubId);
    unpinSubSessionPanel(auditorSubId);

    const parent = resolvedExec.sub?.parentSession || resolvedAudit.sub?.parentSession;
    if (parent && parent !== activeSessionRef.current) {
      setActiveSession(parent, { keepSubWindows: true });
    }

    setOpenSubIds((prev) => {
      const next = new Set(prev);
      next.add(executorSubId);
      next.add(auditorSubId);
      return next;
    });

    ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(auditorSubId), getSubSessionDesktopWindowMeta(auditorSubId), { bringToFront: true });
    ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(executorSubId), getSubSessionDesktopWindowMeta(executorSubId), { bringToFront: true });
    activateSubId(executorSubId);
    scheduleSubChatScrollToBottom(auditorSubId);
    scheduleSubChatScrollToBottom(executorSubId);

    activeSplitPairRef.current = { taskId, title, executorSubId, auditorSubId };
    setActiveSplitPairTaskId(taskId);
    (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = taskId;
    window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: taskId } }));
  }, [
    activateSubId,
    clearSubSessionMaximized,
    ensureDesktopWindow,
    getDesktopMaximizeBounds,
    getSubSessionDesktopWindowMeta,
    minimizeSubSessionWindow,
    setActiveSession,
    setOpenSubIds,
    unpinSubSessionPanel,
  ]);

  useEffect(() => {
    const pairSplitHandler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail && typeof detail.taskId === 'string') {
        handlePairSplit(detail);
      }
    };
    window.addEventListener('deck:pair-split', pairSplitHandler);
    return () => window.removeEventListener('deck:pair-split', pairSplitHandler);
  }, [handlePairSplit]);

  useEffect(() => {
    if (isMobile) return;
    const onResize = () => {
      if (!activeSplitPairRef.current) return;
      const { executorSubId, auditorSubId } = activeSplitPairRef.current;
      if (!openSubIdsRef.current.has(executorSubId) || !openSubIdsRef.current.has(auditorSubId)) {
        activeSplitPairRef.current = null;
        setActiveSplitPairTaskId(null);
        (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId = null;
        window.dispatchEvent(new CustomEvent('deck:pair-split-state', { detail: { activeTaskId: null } }));
        return;
      }
      const bounds = getDesktopMaximizeBounds() ?? reserveWorkspaceBottom(viewportWorkspaceBelowSessionTabs({
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        minW: 600,
        minH: 400,
      }));
      const halfW = Math.max(300, Math.floor(bounds.w / 2));
      const leftGeom: WindowGeometry = { x: bounds.x, y: bounds.y, w: halfW, h: bounds.h };
      const rightGeom: WindowGeometry = { x: bounds.x + halfW, y: bounds.y, w: Math.max(300, bounds.w - halfW), h: bounds.h };
      const updateWindowGeom = (subId: string, geom: WindowGeometry) => {
        const key = `rcc_subsession_${subId}`;
        try {
          const raw = localStorage.getItem(key);
          const existing = raw ? JSON.parse(raw) : {};
          localStorage.setItem(key, JSON.stringify({ ...existing, geom, isSplit: true }));
        } catch {}
        window.dispatchEvent(new CustomEvent('deck:subsession-geom', { detail: { subId, geom } }));
      };
      updateWindowGeom(executorSubId, leftGeom);
      updateWindowGeom(auditorSubId, rightGeom);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [getDesktopMaximizeBounds, isMobile]);

  const handleBackToDashboard = useCallback(() => {
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    sharedOpenAbortRef.current?.abort();
    sharedOpenAbortRef.current = null;
    sharedOpenGenerationRef.current += 1;
    sharedOpenIntentRef.current = null;
    externalRouteGenerationRef.current += 1;
    externalRouteInFlightKeyRef.current = null;
    ownedSwitchIntentGenRef.current += 1;
    ownedSwitchInFlightRef.current = null;
    setOpeningSharedEntryId(null);
    autoEntryRunRef.current++;
    const prevServer = selectedServerIdRef.current;
    const currentSession = activeSessionRef.current;
    const prevOwnedServer = prevServer && !selectedShareTargetNavRef.current
      ? unifiedServersNavRef.current.find((srv) => srv.id === prevServer && !srv.isSharedIn)
      : undefined;
    if (prevOwnedServer) {
      const liveIncogFromSessions = sessionsServerIdRef.current === prevOwnedServer.id
        ? sessionsRef.current.filter((s) => isNavigableMainSession(s) && s.incognito === true)
        : [];
      if (liveIncogFromSessions.length > 0) {
        const existingIncog = incognitoMainSessionsByServerRef.current.get(prevOwnedServer.id) ?? [];
        const byName = new Map(existingIncog.map((s) => [s.name, s]));
        for (const s of liveIncogFromSessions) byName.set(s.name, s);
        incognitoMainSessionsByServerRef.current.set(prevOwnedServer.id, Array.from(byName.values()));
      }
    }
    pendingDashboardTabCandidateRef.current = null;
    dashboardReturnWorkspaceRef.current = prevOwnedServer && orderedTabsNavRef.current.length > 0
      ? {
          serverId: prevOwnedServer.id,
          serverName: prevOwnedServer.name ?? resolvedSelectedServerNameNavRef.current ?? null,
          orderedTabs: orderedTabsNavRef.current.map((s) => ({
            name: s.name,
            label: s.label || s.project || s.name,
            incognito: s.incognito === true,
          })),
        }
      : null;
    persistActiveSessionBeforeLeave(prevServer, currentSession, selectedShareTargetNavRef.current);
    resetServerScopedOverlaysAndTargets();
    openSubPersistenceSessionRef.current = null;
    openSubPersistenceServerRef.current = null;
    openSubIdsRef.current = new Set();
    setOpenSubIdsRaw(new Set());
    setRetainedOpenSubIds(new Set());
    setMaximizedSubIds(new Set());
    setManualDashboard(true);
    localStorage.removeItem('rcc_server');
    localStorage.removeItem('rcc_server_name');
    localStorage.removeItem('rcc_session');
    clearSharedTabRestoreMarker();
    selectedServerIdRef.current = null;
    setSelectedServerAccountScopeState(null);
    setSelectedServerAccountScope(null);
    setSelectedServerId(null);
    setSelectedServerName(null);
    selectedShareTargetRef.current = null;
    setSelectedShareTarget(null);
    setSelectedShareCoverageRole(null);
    setSelectedSharedEntryId(null);
    setActiveSession(null, { remember: false, keepSubWindows: true });
    closeMobileServerMenu();
  }, [closeMobileServerMenu, persistActiveSessionBeforeLeave, resetServerScopedOverlaysAndTargets, setActiveSession]);

  const canStopProjectForCurrentShare = !selectedShareTarget || (
    selectedShareTarget.kind === 'server'
    && (selectedShareCoverageRole ?? sessions.find((session) => session.name === activeSession)?.sharedState?.effectiveRole ?? 'viewer') === 'participant'
  );

  const handleStopProject = useCallback((project: string) => {
    if (!wsRef.current) return;
    // A concrete tab share never owns the whole project lifecycle. Whole-
    // server participants are the explicit owner-equivalent exception.
    if (!canStopProjectForCurrentShare) return;
    // Pinned tabs are protected — refuse to stop a project that has any
    // pinned session. User must unpin first. Defense-in-depth so all stop
    // paths (tab context menu, session-controls menu) honor this.
    if (sessions.some((s) => s.project === project && pinnedTabs.has(s.name))) {
      showErrorToast(trans('session.unpin_to_stop'));
      return;
    }
    if (selectedServerId) {
      for (const s of sessions) {
        if (s.project === project) {
          manualStoppedMainSessionsRef.current.add(`${selectedServerId}:${s.name}`);
        }
      }
    }
    setSessions((prev) => prev.map((s) =>
      s.project === project ? { ...s, state: 'stopping' as SessionInfo['state'] } : s,
    ));
    wsRef.current.sendSessionCommand('stop', { project });
    requestActiveTimelineRefreshAfterUserAction();
  }, [canStopProjectForCurrentShare, pinnedTabs, selectedServerId, sessions, showErrorToast, trans]);

  const handleRestartProject = useCallback((project: string, fresh?: boolean) => {
    wsRef.current?.sendSessionCommand('restart', { project, ...(fresh ? { fresh: true } : {}) });
  }, []);

  const registerDiffApplyer = useCallback((sessionName: string, apply: (d: TerminalDiff) => void): (() => void) => (
    diffApplyersRef.current.register(sessionName, apply)
  ), []);

  const registerHistoryApplyer = useCallback((sessionName: string, apply: (content: string) => void) => {
    historyApplyersRef.current.set(sessionName, apply);
  }, []);

  // Web page opened by native app via ASWebAuthenticationSession for passkey login.
  // Only allow imcodes:// callback to prevent open redirect attacks.
  if (nativeCallback && nativeCallback.startsWith('imcodes://') && !isNative()) {
    return <NativeAuthBridge callbackUrl={nativeCallback} />;
  }

  const activeSessionInfo = sessions.find((s) => s.name === activeSession) ?? null;
  const sharedAccessRole = selectedShareTarget
    ? (selectedShareCoverageRole ?? activeSessionInfo?.sharedState?.effectiveRole ?? 'viewer')
    : null;
  const mainSharedAccessRole = selectedShareTarget?.kind === 'subsession'
    ? 'viewer'
    : sharedAccessRole;
  const supervisionTaskConsoleVisibility = {
    session: activeSessionInfo,
    shareTargetKind: selectedShareTarget?.kind ?? null,
    sharedAccessRole: mainSharedAccessRole,
  };
  const canViewTaskConsole = canViewSupervisionTaskConsole(supervisionTaskConsoleVisibility);
  useEffect(() => {
    if (!auth || canViewTaskConsole || !selectedServerId || !activeSessionInfo) return;
    clearSupervisionTaskConsoleCache({
      userId: auth.userId,
      serverId: selectedServerId,
      projectName: activeSessionInfo.project,
      coordinatorSessionName: activeSessionInfo.name,
    });
  }, [activeSessionInfo?.name, activeSessionInfo?.project, auth?.userId, canViewTaskConsole, selectedServerId]);

  const handleCommitNativeLogin = useCallback(async (
    submission: NativeLoginSubmission,
    parentAttempt?: { isCurrent: () => boolean; finish: () => void },
  ) => {
    const ownedAttempt = parentAttempt ? null : beginAuthAttempt();
    const attempt = parentAttempt ?? ownedAttempt!;
    const targetServerUrl = submission.serverUrl;
    const prevUserId = authRef.current?.userId ?? null;
    const prevApiKey = getApiKey();
    const isAddAccountSwitch = Boolean(addAccountMode && prevUserId && prevUserId !== submission.userId);
    const isCurrentNativeContext = () =>
      appMountedRef.current
      && attempt.isCurrent()
      && (authRef.current?.baseUrl ?? nativeServerUrlRef.current) === targetServerUrl;

    try {
      if (!isCurrentNativeContext()) return;
      configureApi(targetServerUrl);
      const me = await apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me', {
        bearerToken: submission.apiKey,
        expectedUserId: submission.userId,
        skipAuthExpired: true,
      });
      if (!isCurrentNativeContext()) return;

      await runWithServerAuthStorageLock(targetServerUrl, async () => {
        if (!isCurrentNativeContext()) return;

        // Phase 1: store credentials as non-active first so cancellation/logout
        // during storage I/O or push teardown never leaves the new user active.
        await storeAccountCredentials({
          serverUrl: targetServerUrl,
          userId: me.id,
          apiKey: submission.apiKey,
          keyId: submission.keyId,
          username: submission.username ?? null,
          displayName: submission.displayName ?? null,
          makeActive: false,
        });
        if (!isCurrentNativeContext()) return;

        const pushTeardown = await preparePushNotificationsForAccountSwitch({
          serverUrl: targetServerUrl,
          fromUserId: isAddAccountSwitch ? prevUserId : null,
          fromApiKey: isAddAccountSwitch ? prevApiKey : null,
          requireConfirmed: true,
        });
        if (!isCurrentNativeContext()) return;
        if (!pushTeardown.ok) {
          throw new Error(trans('account.switch_error_generic'));
        }

        // Phase 2: promote saved slot to active and commit runtime auth inside the same lock.
        const promoted = await switchActiveAccount(targetServerUrl, me.id);
        if (!isCurrentNativeContext() || !promoted) return;

        if (isAddAccountSwitch) {
          resetVolatileSessionState();
        } else {
          setAddAccountMode(false);
        }
        const nextAuth: AuthState = { userId: me.id, baseUrl: targetServerUrl };
        authMutationGenerationRef.current += 1;
        configureApi(targetServerUrl);
        configureApiKey(submission.apiKey);
        configureExpectedUserId(me.id);
        setFileRelayUser(me.id);
        setServerR2RelayEnabled(submission.r2RelayEnabled ?? me.r2RelayEnabled === true);
        localStorage.setItem('rcc_auth', JSON.stringify(nextAuth));
        setAuth((prev) => (
          prev && prev.userId === nextAuth.userId && prev.baseUrl === nextAuth.baseUrl ? prev : nextAuth
        ));
        authRef.current = nextAuth;
        if (isAddAccountSwitch) {
          onRemountAccountRoot?.();
          return;
        }
        void refreshSavedAccounts();
      });
    } finally {
      ownedAttempt?.finish();
    }
  }, [
    addAccountMode,
    beginAuthAttempt,
    onRemountAccountRoot,
    refreshSavedAccounts,
    resetVolatileSessionState,
    trans,
  ]);

  const handleAppLoginSuccess = (
    userId: string,
    url: string,
    r2RelayEnabled?: boolean,
    expectedGeneration?: number,
  ) => {
    if (!appMountedRef.current) return;
    if (expectedGeneration !== undefined && authMutationGenerationRef.current !== expectedGeneration) {
      return;
    }
    const activeServerUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current;
    if (activeServerUrl && activeServerUrl !== url) {
      return;
    }
    const isAddAccountSwitch = addAccountMode && authRef.current && authRef.current.userId !== userId;
    if (isAddAccountSwitch) {
      if (isNative()) {
        void preparePushNotificationsForAccountSwitch().catch(() => {});
      }
      resetVolatileSessionState();
    } else {
      setAddAccountMode(false);
    }
    const authState: AuthState = { userId, baseUrl: url };
    const nextGeneration = authMutationGenerationRef.current + 1;
    authMutationGenerationRef.current = nextGeneration;
    configureApi(url);
    configureExpectedUserId(userId);
    setFileRelayUser(userId);
    setServerR2RelayEnabled(r2RelayEnabled === true);
    localStorage.setItem('rcc_auth', JSON.stringify(authState));
    setAuth((prev) => (
      prev && prev.userId === authState.userId && prev.baseUrl === authState.baseUrl ? prev : authState
    ));
    if (isAddAccountSwitch) {
      onRemountAccountRoot?.();
      return;
    }
    if (r2RelayEnabled === undefined) {
      void apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me').then((me) => {
        if (!appMountedRef.current || authMutationGenerationRef.current !== nextGeneration || me.id !== userId) return;
        setServerR2RelayEnabled(me.r2RelayEnabled === true);
      }).catch(() => { /* fail-closed false already set */ });
    }
    void refreshSavedAccounts();
  };

  const { unlocked: nativeProUnlocked, verified: nativeProVerified, settled: nativeProSettled } = useNativeProEntitlement();
  const enterpriseSyncedProTheme = enterprisePlugin.enabled && enterprisePlugin.useSyncedProTheme
    ? enterprisePlugin.useSyncedProTheme({
        userId: auth?.userId,
        baseUrl: auth?.baseUrl,
        nativeProUnlocked,
        nativeProVerified,
        hasNativeProPlugin: hasNativeProPlugin(),
      })
    : false;
  const proThemeUnlocked = nativeProUnlocked || enterpriseSyncedProTheme;
  const waitingForEnterpriseSplashSync = Boolean(
    !proThemeUnlocked
    && !splashDone
    && !hasNativeProPlugin()
    && auth?.userId
    && enterprisePlugin.enabled
    && enterprisePlugin.useSyncedProTheme,
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    // Never overwrite the synchronous pre-paint splash hint with a temporary
    // un-settled `false` before the initial entitlement probe resolves.
    if (!proThemeUnlocked && (!nativeProSettled || waitingForEnterpriseSplashSync)) {
      return;
    }
    const root = document.documentElement;
    root.classList.toggle('pro-unlocked', proThemeUnlocked);
    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute('content', proThemeUnlocked ? '#080b10' : '#0a0e1a');
    }
    try {
      window.localStorage.setItem('imcodes_pro_theme_unlocked', proThemeUnlocked ? '1' : '0');
    } catch {
      // Ignore storage access failures in restricted environments
    }
  }, [nativeProSettled, proThemeUnlocked, waitingForEnterpriseSplashSync]);

  if (!nativeReady || !splashDone) {
    return null; // Wait for startup readiness while the HTML splash remains visible
  }

  if (isNative() && !nativeServerUrl) {
    return (
      <ServerSetupPage
        onConnect={connectNativeServer}
      />
    );
  }

  if (authCredentialCleanupPending) {
    return (
      <div
        data-testid="auth-credential-cleanup-gate"
        role="status"
        aria-live="polite"
        style={{
          minHeight: 'var(--imcodes-ui-dvh, 100vh)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          color: '#94a3b8',
        }}
      >
        <div class="spinner" aria-hidden="true" />
        <div>{trans('common.loading')}</div>
      </div>
    );
  }

  if (!auth) {
    return (
      <LoginPage
        serverUrl={nativeServerUrl}
        beginAuthAttempt={beginAuthAttempt}
        sessionNotStuck={sessionNotStuck}
        onLoginSuccess={handleAppLoginSuccess}
        onCommitNativeLogin={handleCommitNativeLogin}
        onChangeServer={isNative() ? handleChangeServer : undefined}
        savedAccounts={savedAccounts}
        onQuickSwitchAccount={handleSwitchAccount}
        quickSwitchError={accountSwitchError}
      />
    );
  }

  if (isDocCollaborator) {
    return <ExternalDocShareSpace token="" />;
  }

  if (desktopCallback && !isNative()) {
    return <DesktopAuthBridge callbackUrl={desktopCallback} />;
  }

  const isSharedServerParticipant = selectedShareTarget?.kind === 'server'
    && mainSharedAccessRole === 'participant';
  const isTabShare = Boolean(selectedShareTarget && selectedShareTarget.kind !== 'server');
  const canManageServerFileShares = !selectedServerIsSharedIn && !selectedShareTarget;
  const canCreateMainSession = !selectedShareTarget || isSharedServerParticipant;
  const canCreateSubSession = !selectedShareTarget
    || mainSharedAccessRole === 'participant';

  const resolveRepoProjectDir = useCallback((sessionId?: string | null) => {
    if (!sessionId) return activeSessionInfo?.projectDir ?? undefined;
    const mainSession = sessions.find((s) => s.name === sessionId);
    if (mainSession?.projectDir) return mainSession.projectDir;
    const subSession = subSessions.find((s) => s.sessionName === sessionId);
    return subSession?.cwd ?? activeSessionInfo?.projectDir ?? undefined;
  }, [activeSessionInfo?.projectDir, sessions, subSessions]);

  const openRepoPage = useCallback((target?: { sessionId?: string | null; projectDir?: string | null; initialTab?: RepoPageTabKey; parentSubId?: string | null }) => {
    runVersionSensitiveAction(trans('repo.info_title', { defaultValue: 'Repository information' }), () => {
      const sessionId = target?.sessionId ?? activeSession ?? null;
      const projectDir = isTabShare
        ? FS_SESSION_ROOT_PATH
        : target?.projectDir ?? resolveRepoProjectDir(sessionId);
      if (!projectDir) return;
      const subSessionTarget = sessionId ? subSessions.find((sub) => sub.sessionName === sessionId) : null;
      const parentSubId = target?.parentSubId ?? subSessionTarget?.id ?? null;
      const parentServerId = subSessionTarget?.serverId ?? selectedServerId ?? null;
      const previousWindowId = getRepoDesktopWindowId(repoPanelTarget?.parentSubId);
      const nextWindowId = getRepoDesktopWindowId(parentSubId);
      if (previousWindowId !== nextWindowId) {
        removeDesktopWindow(previousWindowId);
      }
      if (parentSubId) {
        const parentId = DESKTOP_WINDOW_IDS.subSession(parentSubId);
        ensureDesktopWindow(parentId, {
          kind: DESKTOP_WINDOW_KINDS.subSession,
          subId: parentSubId,
          serverId: parentServerId ?? undefined,
        });
      }
      ensureDesktopWindow(nextWindowId, {
        kind: parentSubId ? DESKTOP_WINDOW_KINDS.subsessionRepo : DESKTOP_WINDOW_KINDS.repo,
        parentId: parentSubId ? DESKTOP_WINDOW_IDS.subSession(parentSubId) : undefined,
        subId: parentSubId ?? undefined,
        serverId: parentServerId ?? undefined,
      }, { bringToFront: true });
      repoPanelOpenTokenRef.current += 1;
      setRepoPanelTarget({
        sessionId,
        projectDir,
        ...(target?.initialTab ? { initialTab: target.initialTab } : {}),
        initialTabToken: repoPanelOpenTokenRef.current,
        parentSubId,
        parentServerId,
      });
      if (target?.initialTab !== 'actions') {
        setRepoFocusLatestAction(null);
      }
      setShowRepoPage(true);
    });
  }, [activeSession, ensureDesktopWindow, isTabShare, removeDesktopWindow, repoPanelTarget?.parentSubId, resolveRepoProjectDir, runVersionSensitiveAction, selectedServerId, subSessions, trans]);

  const { sessionId: repoPanelSessionId, projectDir: repoPanelProjectDir } = resolveFloatingRepoPanelScope({
    repoPanelTarget,
    activeSession,
    activeSessionProjectDir: activeSessionInfo?.projectDir,
    isTabShare,
    sessionRootPath: FS_SESSION_ROOT_PATH,
  });

  // Audit fix (DiscussionsPage spam-fetch loop) — memoize the
  // request-scope object so its identity stays stable across parent
  // renders. Without this `useMemo`, every parent render of `App`
  // produced a fresh object literal which made
  // `DiscussionsPage`'s `useCallback(loadList, [requestScope])`
  // re-identify, which fired its `useEffect([loadList])` and dispatched
  // another `p2p.list_discussions` request — producing dozens of
  // pending requests per second until the bridge's per-socket cap
  // tripped (`p2p per-socket pending cap exceeded — dropped`) and the
  // page hung on "加载中…" because no response ever returned.
  const discussionsRequestScope = useMemo(() => {
    const sessionName = activeSession ?? undefined;
    const projectDir = activeSessionInfo?.projectDir ?? undefined;
    if (!sessionName && !projectDir) return undefined;
    const scope: { sessionName?: string; projectDir?: string } = {};
    if (sessionName) scope.sessionName = sessionName;
    if (projectDir) scope.projectDir = projectDir;
    return scope;
  }, [activeSession, activeSessionInfo?.projectDir]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = buildDocumentTitle(
      resolvedSelectedServerName,
      activeSessionInfo,
      trans('app.document_title'),
    );
  }, [resolvedSelectedServerName, activeSessionInfo, trans, i18n.language]);

  const newUserGuideSteps = useMemo<NewUserGuideStep[]>(() => [
    {
      selector: '[data-onboarding="new-main-session"]',
      titleKey: 'onboarding.steps.new_main.title',
      bodyKeys: [
        'onboarding.steps.new_main.body_1',
        'onboarding.steps.new_main.body_2',
      ],
    },
    {
      selector: '[data-onboarding="new-sub-session"]',
      titleKey: 'onboarding.steps.new_sub.title',
      bodyKeys: [
        'onboarding.steps.new_sub.body_1',
        'onboarding.steps.new_sub.body_2',
      ],
    },
    {
      selector: '[data-onboarding="discussion-history"]',
      titleKey: 'onboarding.steps.discussions.title',
      bodyKeys: [
        'onboarding.steps.discussions.body_1',
      ],
    },
    {
      selector: '[data-onboarding="repo-page"]',
      titleKey: 'onboarding.steps.repo.title',
      bodyKeys: [
        'onboarding.steps.repo.body_1',
      ],
    },
    {
      selector: '[data-onboarding="cron-manager"]',
      titleKey: 'onboarding.steps.cron.title',
      bodyKeys: [
        'onboarding.steps.cron.body_1',
      ],
    },
    {
      selector: '[data-onboarding="view-toggle"]',
      titleKey: 'onboarding.steps.view_toggle.title',
      bodyKeys: [
        'onboarding.steps.view_toggle.body_1',
      ],
    },
    {
      selector: '[data-onboarding="p2p-mode"]',
      titleKey: 'onboarding.steps.p2p_defaults.title',
      bodyKeys: [
        'onboarding.steps.p2p_defaults.body_1',
        'onboarding.steps.p2p_defaults.body_2',
      ],
    },
    {
      selector: '[data-onboarding="chat-input"]',
      titleKey: 'onboarding.steps.p2p_send.title',
      bodyKeys: [
        'onboarding.steps.p2p_send.body_1',
        'onboarding.steps.p2p_send.body_2',
        'onboarding.steps.p2p_send.body_3',
      ],
    },
  ], []);
  const hasBlockingNavigationOverlay = showNewUserGuidePrompt
    || showNewUserGuide
    || showNewSession
    || showSubDialog
    || showDiscussionDialog
    || showDownloadsModal
    || showSettingsPage
    || showUsageSummaryPage
    || showAdminPage
    || (showEnterpriseConsole && canAccessEnterpriseConsole)
    || showMobileFileBrowser
    || settingsTarget !== null
    || cloneSessionTarget !== null
    || shareDialogTarget !== null
    || renameServerTarget !== null
    || renameSubTarget !== null
    || remarkServerTarget !== null
    || deleteTarget !== null
    || renameRequest !== null
    || pendingQuestions.length > 0
    || pendingSharedPayload !== null
    || appUpdateNotice?.required === true;
  const featureAnnouncementBlocked = showNewUserGuidePrompt
    || showNewUserGuide
    || showNewSession
    || showSubDialog
    || showRepoPage
    || showDownloadsModal
    || showSettingsPage
    || showUsageSummaryPage
    || showCronManager
    || showCcPresetManager
    || showAdminPage
    || (showEnterpriseConsole && canAccessEnterpriseConsole)
    || showSharedContextManagement
    || showControlledNodes
    || showCloudDocs
    || showTaskMode
    || showSharedContextDiagnostics
    || showDiscussionsPage
    || showDiscussionDialog
    || settingsTarget !== null
    || cloneSessionTarget !== null
    || shareDialogTarget !== null
    || renameServerTarget !== null
    || renameSubTarget !== null
    || remarkServerTarget !== null
    || deleteTarget !== null
    || pendingQuestions.length > 0
    || pendingSharedPayload !== null
    || appUpdateNotice?.required === true;
  const hasBlockingComposerOverlay = featureAnnouncementBlocked
    || showDesktopFileBrowser
    || showMobileFileBrowser
    || previewFileRequest !== null
    || renameRequest !== null
    || (remoteDesktopWorkspace.open && !remoteDesktopWorkspaceMinimized)
    || (remoteDesktopWallOpen && !remoteDesktopWallMinimized)
    || (machineTerminalState.tabs.length > 0 && (isMobile || !machineTerminalMinimized));

  const [uiScalePromptPending, setUiScalePromptPending] = useState<boolean>(() => shouldShowUiScaleOnboardingPrompt());

  useEffect(() => {
    const syncUiScalePrompt = () => setUiScalePromptPending(shouldShowUiScaleOnboardingPrompt());
    window.addEventListener(UI_SCALE_PROMPT_EVENT, syncUiScalePrompt);
    return () => window.removeEventListener(UI_SCALE_PROMPT_EVENT, syncUiScalePrompt);
  }, []);

  useNativeProTrialOnboarding({
    userId: auth?.userId ?? null,
    sessionsLoaded,
    mainSessionCount: sessions.length,
    subSessionCount: subSessions.length,
    hasBlockingUi: hasBlockingNavigationOverlay || hasBlockingComposerOverlay || uiScalePromptPending,
    locale: i18n.language,
  });

  const pinnedSidebarVisible = Boolean(selectedServerId) && (isMobile ? mobileSidebarOpen : !sidebarCollapsed);
  const visiblePinnedSubSessions = pinnedSidebarVisible
    ? pinnedPanels
        .filter((panel) => panel.type === 'subsession' && isPinnedPanelForServer(panel, selectedServerId))
        .map((panel) => {
          const sessionName = typeof panel.props?.sessionName === 'string' ? panel.props.sessionName : '';
          const liveSub = subSessions.find((s) => s.sessionName === sessionName);
          if (!sessionName || !liveSub) return null;
          const isShell = liveSub.type === 'shell' || liveSub.type === 'script';
          const isTransport = resolveSubSessionRuntimeType(liveSub) === 'transport';
          const pinnedViewMode = panel.props?.viewMode === 'terminal' || panel.props?.viewMode === 'chat'
            ? panel.props.viewMode
            : undefined;
          const mode: ViewMode = isTransport ? 'chat' : (pinnedViewMode ?? (isShell ? 'terminal' : 'chat'));
          return { sessionName, viewMode: mode };
        })
        .filter((entry): entry is { sessionName: string; viewMode: ViewMode } => entry !== null)
    : [];

  const askQuestionChatObscured = manualDashboard
    || !selectedServerId
    || showTaskMode
    || showRepoPage
    || showDownloadsModal
    || showSettingsPage
    || showUsageSummaryPage
    || showCronManager
    || showCcPresetManager
    || showAdminPage
    || (showEnterpriseConsole && canAccessEnterpriseConsole)
    || showSharedContextManagement
    || showControlledNodes
    || showCloudDocs
    || showSharedContextDiagnostics
    || showDiscussionsPage
    || (remoteDesktopWorkspace.open && !remoteDesktopWorkspaceMinimized)
    || (remoteDesktopWallOpen && !remoteDesktopWallMinimized)
    || (machineTerminalState.tabs.length > 0 && (isMobile || !machineTerminalMinimized));

  askQuestionUiStateRef.current = {
    chatObscured: askQuestionChatObscured,
    isMobile,
    activeSession,
    defaultViewMode: effectiveDefault,
    activeSessionViewMode: viewMode,
    viewModes,
    openSubSessionIds: visibleOpenWindowIds,
    pinnedSubSessions: visiblePinnedSubSessions,
    hasMaximizedSubSession: maximizedSubIds.size > 0,
    subSessions,
    subSessionViewModes: subSessionViewModesRef.current,
  };

  // Auto-close the cross-tab AskQuestionDialog if the user switches to or
  // reveals that session's chat timeline; leave dismissedQuestionsRef untouched
  // so the inline timeline card stays interactive.
  const visiblePinnedSubSessionsKey = visiblePinnedSubSessions
    .map((entry) => `${entry.sessionName}:${entry.viewMode}`)
    .join(',');
  useEffect(() => {
    if (pendingQuestions.length === 0) return;
    setPendingQuestions((prev) => {
      const next = prev.filter((pq) => !isAskQuestionSessionVisible(pq.sessionName, askQuestionUiStateRef.current));
      return next.length === prev.length ? prev : next;
    });
  }, [
    pendingQuestions,
    askQuestionChatObscured,
    isMobile,
    activeSession,
    effectiveDefault,
    viewMode,
    viewModes,
    visibleOpenWindowIds,
    visiblePinnedSubSessionsKey,
    maximizedSubIds,
    subSessions,
  ]);

  // Global keyboard shortcuts & mobile 2-finger navigation gestures: switch servers & session tabs.
  const mobileSwipeHudRef = useRef<MobileSwipeHudOverlayHandle | null>(null);
  const handleMobileGestureProgress = useCallback((progress: MobileNavigationGestureProgress | null) => {
    mobileSwipeHudRef.current?.setProgress(progress);
  }, []);
  const [serverSwitchWatermark, setServerSwitchWatermark] = useState<{
    serverId: string;
    serverName: string;
    sessionName?: string | null;
    sharedEntryId?: string | null;
    switchKind: 'server' | 'session';
    shortcutKeycaps: string[];
    nonce: number;
  } | null>(null);
  const dismissServerSwitchWatermark = useCallback(() => {
    setServerSwitchWatermark(null);
  }, []);
  unifiedServersNavRef.current = unifiedServers;
  unfoldedServersNavRef.current = unfoldedServers;
  orderedTabsNavRef.current = orderedVisibleMainSessions;
  const resolvedShortcutSlotsRef = useRef(resolvedShortcutSlots);
  resolvedShortcutSlotsRef.current = resolvedShortcutSlots;
  const resolvedSubSessionQuickModifiersRef = useRef(resolvedSubSessionQuickModifiers);
  resolvedSubSessionQuickModifiersRef.current = resolvedSubSessionQuickModifiers;
  const resolvedTaskPairSplitModifiersRef = useRef(resolvedTaskPairSplitModifiers);
  resolvedTaskPairSplitModifiersRef.current = resolvedTaskPairSplitModifiers;
  const resolvedMainTabQuickModifiersRef = useRef(resolvedMainTabQuickModifiers);
  resolvedMainTabQuickModifiersRef.current = resolvedMainTabQuickModifiers;
  const resolvedServerQuickModifiersRef = useRef(resolvedServerQuickModifiers);
  resolvedServerQuickModifiersRef.current = resolvedServerQuickModifiers;
  setActiveAppShortcutConfig({
    slots: resolvedShortcutSlots,
    subSessionQuickModifiers: resolvedSubSessionQuickModifiers,
    taskPairSplitModifiers: resolvedTaskPairSplitModifiers,
    mainTabQuickModifiers: resolvedMainTabQuickModifiers,
    serverQuickModifiers: resolvedServerQuickModifiers,
    isMobile,
    hasBlockingOverlay: hasBlockingNavigationOverlay,
  });
  useEffect(() => () => setActiveAppShortcutConfig(null), []);
  tabOrderRef.current = tabOrder;
  pinnedTabsRef.current = pinnedTabs;
  const showTaskModeRef = useRef(showTaskMode);
  showTaskModeRef.current = showTaskMode;
  useEffect(() => {
    (window as Window & { __imcodesTaskPairSplitModifiers?: ShortcutModifierKey[] }).__imcodesTaskPairSplitModifiers = resolvedTaskPairSplitModifiers;
    window.dispatchEvent(new CustomEvent('deck:task-pair-split-modifiers'));
  }, [resolvedTaskPairSplitModifiers]);
  const handlePairSplitRef = useRef(handlePairSplit);
  handlePairSplitRef.current = handlePairSplit;
  const resolvedMacVoiceModifierRef = useRef(resolvedMacVoiceModifier);
  resolvedMacVoiceModifierRef.current = resolvedMacVoiceModifier;
  setFallbackMacVoiceModifier(resolvedMacVoiceModifier);
  const orderedVisibleSubSessionsRef = useRef(visibleSubSessions);
  const openSubSessionWindowRef = useRef(openSubSessionWindow);
  openSubSessionWindowRef.current = openSubSessionWindow;
  const minimizeSubSessionWindowRef = useRef(minimizeSubSessionWindow);
  minimizeSubSessionWindowRef.current = minimizeSubSessionWindow;
  const closeAllSubSessionWindowsRef = useRef(closeAllSubSessionWindows);
  closeAllSubSessionWindowsRef.current = closeAllSubSessionWindows;
  const remoteDesktopWorkspaceOpenRef = useRef(remoteDesktopWorkspace.open);
  remoteDesktopWorkspaceOpenRef.current = remoteDesktopWorkspace.open;
  const remoteDesktopWorkspaceMinimizedRef = useRef(remoteDesktopWorkspaceMinimized);
  remoteDesktopWorkspaceMinimizedRef.current = remoteDesktopWorkspaceMinimized;
  const remoteDesktopWallMinimizedRef = useRef(remoteDesktopWallMinimized);
  remoteDesktopWallMinimizedRef.current = remoteDesktopWallMinimized;
  const daemonOnlineRef = useRef(daemonOnline);
  daemonOnlineRef.current = daemonOnline;
  const minimizeRemoteDesktopSurface = useCallback((
    selector: string,
    setMinimized: (value: boolean) => void,
  ) => {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      const fsEl = document.fullscreenElement;
      if ((fsEl.closest(selector) || fsEl.querySelector(selector)) && typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => {});
      }
    }
    setMinimized(true);
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      if (document.activeElement.closest(selector)) {
        document.activeElement.blur();
      }
    }
    lastAutoFocusedRef.current = null;
    setSubQuickFocusTick((prev) => prev + 1);
  }, []);
  const toggleCurrentServerRemoteDesktop = useCallback(async (eventTarget: EventTarget | null) => {
    if (isMobileRef.current) return;
    const targetEl = eventTarget instanceof Element ? eventTarget : null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const wallFocused = Boolean(
      targetEl?.closest('.remote-desktop-wall-window')
      || activeEl?.closest('.remote-desktop-wall-window'),
    );

    if (wallFocused && remoteDesktopWallOpenRef.current && !remoteDesktopWallMinimizedRef.current) {
      minimizeRemoteDesktopSurface('.remote-desktop-wall-window', setRemoteDesktopWallMinimized);
      return;
    }
    if (remoteDesktopWorkspaceOpenRef.current && !remoteDesktopWorkspaceMinimizedRef.current) {
      minimizeRemoteDesktopSurface('.remote-desktop-workspace-window', setRemoteDesktopWorkspaceMinimized);
      return;
    }

    const serverId = selectedServerIdRef.current;
    const shareTarget = selectedShareTargetNavRef.current;
    if (!serverId || manualDashboardRef.current || (shareTarget && shareTarget.kind !== 'server')) {
      showErrorToast(trans('remote_desktop.shortcut_no_server'));
      return;
    }

    const serverName = resolvedSelectedServerNameNavRef.current
      || serversRef.current.find((srv) => srv.id === serverId)?.name
      || serverId;
    let machinesSnapshot = peekMachinesSnapshot();
    if (!machinesSnapshot.loaded) {
      const refreshed = await reloadMachines().catch(() => null);
      const nextShareTarget = selectedShareTargetNavRef.current;
      if (
        selectedServerIdRef.current !== serverId
        || manualDashboardRef.current
        || (nextShareTarget && nextShareTarget.kind !== 'server')
      ) {
        return;
      }
      if (Array.isArray(refreshed)) {
        machinesSnapshot = { machines: refreshed, loaded: true };
      }
    }

    const ws = wsRef.current;
    const capabilities = ws && (typeof ws.targetsServer !== 'function' || ws.targetsServer(serverId))
      ? ws.getDaemonCapabilitySnapshot()?.capabilities
      : undefined;
    const resolution = resolveServerRemoteDesktopTarget({
      serverId,
      serverName,
      daemonOnline: daemonOnlineRef.current,
      capabilities,
      machines: machinesSnapshot.machines,
    });
    if (!resolution.target) {
      showErrorToast(
        resolution.unavailableReason === 'offline'
          ? trans('remote_desktop.citation_offline', { name: serverName })
          : resolution.unavailableReason === 'no_server'
            ? trans('remote_desktop.shortcut_no_server')
            : trans('remote_desktop.citation_unavailable', { name: serverName }),
      );
      return;
    }

    const hostKey = remoteDesktopHostKey(resolution.target);
    const isWallHost = Boolean(
      hostKey
      && !remoteDesktopWorkspaceRef.current.hosts[hostKey]
      && remoteDesktopWallOpenRef.current
      && remoteDesktopWallHostKeysRef.current.includes(hostKey),
    );
    if (isWallHost && !remoteDesktopWallMinimizedRef.current) {
      minimizeRemoteDesktopSurface('.remote-desktop-wall-window', setRemoteDesktopWallMinimized);
      return;
    }
    openRemoteDesktop(resolution.target);
  }, [minimizeRemoteDesktopSurface, openRemoteDesktop, showErrorToast, trans]);
  const toggleCurrentServerRemoteDesktopRef = useRef(toggleCurrentServerRemoteDesktop);
  toggleCurrentServerRemoteDesktopRef.current = toggleCurrentServerRemoteDesktop;
  const returnToMainWindow = useCallback(() => {
    if (isMobileRef.current) return;
    if (typeof document !== 'undefined' && document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      void document.exitFullscreen().catch(() => {});
    }
    closeAllSubSessionWindowsRef.current();
    if (remoteDesktopWorkspaceOpenRef.current && !remoteDesktopWorkspaceMinimizedRef.current) {
      setRemoteDesktopWorkspaceMinimized(true);
    }
    if (remoteDesktopWallOpenRef.current && !remoteDesktopWallMinimizedRef.current) {
      setRemoteDesktopWallMinimized(true);
    }
    setShowDesktopFileBrowser(false);
    setShowDesktopLocalWebPreview(false);
    setShowDiscussionsPage(false);
    setDiscussionInitialId(null);
    setDiscussionInitialTab('team');
    setShowRepoPage(false);
    setPreviewFileRequest(null);
    setShowCronManager(false);
    setShowCcPresetManager(false);
    setShowSharedContextManagement(false);
    closeControlledNodes();
    setShowCloudDocs(false);
    setShowSharedContextDiagnostics(false);
    setShowDownloadsModal(false);
    setShowSettingsPage(false);
    setShowUsageSummaryPage(false);
    setShowAdminPage(false);
    setRemoteDesktopGuestAccess(null);
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      if (document.activeElement.closest('.remote-desktop-workspace-window, .remote-desktop-wall-window, .subsession-window')) {
        document.activeElement.blur();
      }
    }
    lastAutoFocusedRef.current = null;
    if (activeSessionRef.current) {
      scheduleMainChatScrollToBottom(activeSessionRef.current);
    }
    setSubQuickFocusTick((prev) => prev + 1);
  }, [closeControlledNodes, scheduleMainChatScrollToBottom]);
  const returnToMainWindowRef = useRef(returnToMainWindow);
  returnToMainWindowRef.current = returnToMainWindow;
  const jumpToAskQuestionSession = useCallback((sessionName: string) => {
    setManualDashboard(false);
    setShowTaskMode(false);
    setShowRepoPage(false);
    setShowDownloadsModal(false);
    setShowSettingsPage(false);
    setShowUsageSummaryPage(false);
    setShowCronManager(false);
    setShowCcPresetManager(false);
    setShowAdminPage(false);
    setShowSharedContextManagement(false);
    closeControlledNodes();
    setShowCloudDocs(false);
    setShowSharedContextDiagnostics(false);
    setShowDiscussionsPage(false);
    if (remoteDesktopWorkspaceOpenRef.current && !remoteDesktopWorkspaceMinimizedRef.current) {
      setRemoteDesktopWorkspaceMinimized(true);
    }
    if (remoteDesktopWallOpenRef.current && !remoteDesktopWallMinimizedRef.current) {
      setRemoteDesktopWallMinimized(true);
    }
    if (isSubSessionName(sessionName)) {
      const pinnedPanel = pinnedPanels.find((panel) => (
        panel.type === 'subsession'
        && panel.props?.sessionName === sessionName
        && isPinnedPanelForServer(panel, selectedServerId)
      ));
      const sub = subSessionsRef.current.find((s) => s.sessionName === sessionName);
      if (pinnedPanel && !isMobileRef.current) {
        setSidebarCollapsed(false);
        if (pinnedPanel.props?.viewMode === 'terminal') {
          updatePinnedPanelProps(pinnedPanel.id, { viewMode: 'chat' });
        }
      } else if (sub) {
        if (
          sub.parentSession
          && sub.parentSession !== activeSessionRef.current
          && navigableMainSessionsRef.current.some((s) => s.name === sub.parentSession)
        ) {
          setActiveSession(sub.parentSession, { keepSubWindows: true });
        }
        openSubSessionWindow(sub.id, { scrollToBottom: true });
      } else {
        navigateToSession(sessionName, undefined, { scrollToBottom: true });
      }
    } else {
      const main = sessionsRef.current.find((s) => s.name === sessionName);
      const isTransport = main ? resolveSessionInfoRuntimeType(main) === 'transport' : false;
      if (!isTransport) {
        setViewModes((prev) => {
          if (prev[sessionName] === 'chat') return prev;
          const updated: Record<string, ViewMode> = { ...prev, [sessionName]: 'chat' };
          safeLocalStorageSetItem('rcc_viewModes', JSON.stringify(updated));
          return updated;
        });
      }
      selectMainSessionTab(sessionName);
    }
    setPendingQuestions((prev) => {
      const next = prev.filter((pq) => pq.sessionName !== sessionName);
      return next.length === prev.length ? prev : next;
    });
  }, [
    isPinnedPanelForServer,
    navigateToSession,
    openSubSessionWindow,
    pinnedPanels,
    selectMainSessionTab,
    selectedServerId,
    setActiveSession,
    updatePinnedPanelProps,
  ]);
  hasBlockingComposerOverlayRef.current = hasBlockingComposerOverlay;
  hasBlockingNavigationOverlayRef.current = hasBlockingNavigationOverlay;
  const hasBlockingMobileGestureOverlayRef = useRef(false);
  hasBlockingMobileGestureOverlayRef.current = hasBlockingComposerOverlay
    || mobileSidebarOpen
    || mobileRemoteSurfaceActive;
  const handleSelectServerNavRef = useRef(handleSelectServer);
  handleSelectServerNavRef.current = handleSelectServer;
  const handleOpenSharedEntryNavRef = useRef(handleOpenSharedEntry);
  handleOpenSharedEntryNavRef.current = handleOpenSharedEntry;
  const selectMainSessionTabNavRef = useRef(selectMainSessionTab);
  selectMainSessionTabNavRef.current = selectMainSessionTab;
  const recordExplicitMainSessionChoiceNavRef = useRef(recordExplicitMainSessionChoice);
  recordExplicitMainSessionChoiceNavRef.current = recordExplicitMainSessionChoice;
  const manualDashboardRef = useRef(manualDashboard);
  manualDashboardRef.current = manualDashboard;
  selectedShareTargetNavRef.current = selectedShareTarget;
  resolvedSelectedServerNameNavRef.current = resolvedSelectedServerName;
  const viewModeNavRef = useRef(viewMode);
  viewModeNavRef.current = viewMode;

  const serverSwitchFocusGuardRef = useRef<{ token: number; cleanup: () => void } | null>(null);
  const serverSwitchFocusTokenRef = useRef(0);
  const pendingAutoFocusTargetRef = useRef<{ key: string; sessionName: string; isSub: boolean } | null>(null);
  const attemptAutoFocusForTargetRef = useRef<(target: { key: string; sessionName: string; isSub: boolean } | null) => boolean>(() => false);

  const cancelServerSwitchFocusGuard = useCallback(() => {
    serverSwitchFocusTokenRef.current += 1;
    const active = serverSwitchFocusGuardRef.current;
    serverSwitchFocusGuardRef.current = null;
    active?.cleanup();
  }, []);

  const armServerSwitchFocusGuard = useCallback(() => {
    cancelServerSwitchFocusGuard();
    if (
      isMobileRef.current
      || hasBlockingComposerOverlayRef.current
      || hasDomBlockingOverlay()
      || manualDashboardRef.current
    ) {
      return;
    }
    const activeAtSwitch = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeAtSwitch?.closest?.('.floating-panel')) {
      return;
    }
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const token = serverSwitchFocusTokenRef.current;
    let timerId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (serverSwitchFocusTokenRef.current === token) {
        cancelServerSwitchFocusGuard();
      }
    }, 2500);
    let rafId: number | null = null;
    let disposed = false;

    const isNeutralActive = () => {
      const el = document.activeElement;
      return !el || el === document.body || el === document.documentElement;
    };

    const reassertIfEligible = () => {
      if (disposed || serverSwitchFocusTokenRef.current !== token) return;
      if (
        isMobileRef.current
        || hasBlockingComposerOverlayRef.current
        || hasDomBlockingOverlay()
        || manualDashboardRef.current
      ) {
        return;
      }
      const curActive = document.activeElement;
      if (curActive?.closest?.('.floating-panel')) {
        cancelServerSwitchFocusGuard();
        return;
      }
      if (isNeutralActive() && pendingAutoFocusTargetRef.current) {
        attemptAutoFocusForTargetRef.current(pendingAutoFocusTargetRef.current);
      }
    };

    const scheduleCheck = () => {
      if (disposed || serverSwitchFocusTokenRef.current !== token) return;
      queueMicrotask(reassertIfEligible);
      if (typeof requestAnimationFrame === 'function') {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        rafId = requestAnimationFrame(() => {
          rafId = null;
          reassertIfEligible();
        });
      }
    };

    const onPointerDown = (e: Event) => {
      const targetEl = e.target as Element | null;
      if (!targetEl?.closest?.('[contenteditable="true"], .session-input')) {
        cancelServerSwitchFocusGuard();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        cancelServerSwitchFocusGuard();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const targetEl = e.target as Element | null;
      if (!targetEl || targetEl === document.body || targetEl === document.documentElement) return;
      const pending = pendingAutoFocusTargetRef.current;
      const expectedEl = pending ? inputRefsMap.current.get(pending.sessionName) : null;
      if (expectedEl && (targetEl === expectedEl || expectedEl.contains(targetEl))) {
        return;
      }
      cancelServerSwitchFocusGuard();
    };

    const onFocusOut = () => {
      scheduleCheck();
    };

    const onSupervisionTaskPairs = () => {
      scheduleCheck();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    window.addEventListener('supervision:task-pairs', onSupervisionTaskPairs);

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      window.removeEventListener('supervision:task-pairs', onSupervisionTaskPairs);
    };

    serverSwitchFocusGuardRef.current = { token, cleanup };
  }, [cancelServerSwitchFocusGuard]);

  useEffect(() => () => cancelServerSwitchFocusGuard(), [cancelServerSwitchFocusGuard]);

  const activateServerFromNav = useCallback((
    targetServer: UnifiedServerItem,
    shortcutKeycaps: readonly string[],
  ) => {
    const currentServerId = sharedOpenIntentRef.current?.serverId ?? selectedServerIdRef.current;
    const hasActiveShare = selectedShareTargetNavRef.current !== null;
    const targetPlan = targetServer.isSharedIn
      ? resolvePreferredSharedEntryPlan(
          sharedEntriesRef.current,
          targetServer.id,
          lastSharedEntryIdByServerRef.current.get(targetServer.id) ?? null,
          targetServer.sharedEntry ?? null,
          deniedSharedEntryIdsRef.current,
        )
      : null;
    const targetSharedEntry = targetPlan?.entry ?? (targetServer.isSharedIn ? (targetServer.sharedEntry ?? null) : null);
    const wasInDashboard = manualDashboardRef.current;
    const wasInTaskMode = showTaskModeRef.current;
    if (wasInTaskMode) {
      setShowTaskMode(false);
    }
    const shouldActivate = targetServer.id !== currentServerId
      || (hasActiveShare && !targetServer.isSharedIn)
      || wasInDashboard
      || wasInTaskMode;
    if (!shouldActivate) return;

    setServerSwitchWatermark((prev) => ({
      serverId: targetServer.id,
      serverName: targetServer.name || targetServer.id,
      sharedEntryId: targetSharedEntry?.id ?? null,
      switchKind: 'server',
      shortcutKeycaps: [...shortcutKeycaps],
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    if (targetSharedEntry) {
      armServerSwitchFocusGuard();
      pendingServerSwitchScrollRef.current = targetServer.id;
      void handleOpenSharedEntryNavRef.current(targetSharedEntry, {
        preferredSessionName: targetPlan?.preferredSessionName,
        fallbackEntry: targetPlan?.fallbackEntry,
      });
    } else {
      armServerSwitchFocusGuard();
      pendingServerSwitchScrollRef.current = targetServer.id;
      void handleSelectServerNavRef.current(targetServer.id, targetServer.name);
    }
  }, [armServerSwitchFocusGuard]);

  const navigateServerByStep = useCallback((
    stepDelta: number,
    shortcutKeycaps: readonly string[],
    minCount = 1,
  ): boolean => {
    const serversList = unfoldedServersNavRef.current;
    const normalizedStep = Number.isFinite(stepDelta) ? Math.trunc(stepDelta) : 0;
    if (serversList.length < minCount || normalizedStep === 0) return false;
    const currentServerId = sharedOpenIntentRef.current?.serverId ?? selectedServerIdRef.current;
    const hasCurrent = currentServerId ? serversList.some((srv) => srv.id === currentServerId) : false;
    const hasActiveShare = selectedShareTargetNavRef.current !== null;
    const maxDistinct = hasCurrent
      ? (hasActiveShare ? serversList.length : Math.max(0, serversList.length - 1))
      : serversList.length;
    if (maxDistinct === 0) return minCount <= 1;
    const sign = normalizedStep >= 0 ? 1 : -1;
    const clampedAbs = Math.min(Math.abs(normalizedStep), maxDistinct);
    const nextId = cycleOrderedId(
      serversList.map((srv) => srv.id),
      currentServerId,
      sign * clampedAbs,
    );
    const nextServer = nextId ? serversList.find((srv) => srv.id === nextId) : null;
    if (nextServer && (nextServer.id !== currentServerId || (hasActiveShare && !nextServer.isSharedIn))) {
      activateServerFromNav(nextServer, shortcutKeycaps);
    }
    return true;
  }, [activateServerFromNav]);

  const navigateTabByStep = useCallback((
    stepDelta: number,
    watermarkKeycaps?: readonly string[],
    minCount = 1,
  ): boolean => {
    const serverId = selectedServerIdRef.current;
    if (!serverId || manualDashboardRef.current) return false;
    const tabsList = orderedTabsNavRef.current;
    const normalizedStep = Number.isFinite(stepDelta) ? Math.trunc(stepDelta) : 0;
    if (tabsList.length < minCount || normalizedStep === 0) return false;
    const activeName = activeSessionRef.current;
    const hasCurrent = activeName ? tabsList.some((session) => session.name === activeName) : false;
    const maxDistinct = hasCurrent ? Math.max(0, tabsList.length - 1) : tabsList.length;
    if (maxDistinct === 0) return minCount <= 1;
    const sign = normalizedStep >= 0 ? 1 : -1;
    const clampedAbs = Math.min(Math.abs(normalizedStep), maxDistinct);
    const nextName = cycleOrderedId(
      tabsList.map((session) => session.name),
      activeName,
      sign * clampedAbs,
    );
    if (nextName && nextName !== activeName) {
      const shareTarget = selectedShareTargetNavRef.current;
      if (watermarkKeycaps && (!shareTarget || shareTarget.kind === 'server')) {
        const nextSession = tabsList.find((session) => session.name === nextName);
        const serverName = resolvedSelectedServerNameNavRef.current
          || unifiedServersNavRef.current.find((srv) => srv.id === serverId)?.name
          || serverId;
        const sessionLabel = nextSession
          ? (nextSession.label || nextSession.project || nextSession.name)
          : nextName;
        setServerSwitchWatermark((prev) => ({
          serverId,
          serverName,
          sessionName: sessionLabel,
          switchKind: 'session',
          shortcutKeycaps: [...watermarkKeycaps],
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
      selectMainSessionTabNavRef.current(nextName);
    }
    return true;
  }, []);

  useEffect(() => {
    if (isMobile) return;
    const suppressedKeyUpCodes = new Set<string>();
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      const matched = matchNavigationShortcutBinding(e, resolvedShortcutSlotsRef.current);
      const quickSubMatch = matched
        ? null
        : matchSubSessionQuickShortcut(e, resolvedSubSessionQuickModifiersRef.current);
      const pairSplitMatch = matched || quickSubMatch
        ? null
        : matchTaskPairSplitQuickShortcut(e, resolvedTaskPairSplitModifiersRef.current);
      const mainTabMatch = matched || quickSubMatch || pairSplitMatch
        ? null
        : matchMainTabQuickShortcut(e, resolvedMainTabQuickModifiersRef.current);
      const serverMatch = matched || quickSubMatch || pairSplitMatch || mainTabMatch
        ? null
        : matchServerQuickShortcut(e, resolvedServerQuickModifiersRef.current);
      if (!matched && !quickSubMatch && !pairSplitMatch && !mainTabMatch && !serverMatch) {
        if (matchesSidebarToggleShortcut(e, isMacPlatform())) {
          if (!canHandleSidebarToggleShortcut(e.target, document.activeElement, {
            isMobile,
            isComposing: isImeComposingKeyEvent(e),
            hasBlockingOverlay: hasBlockingNavigationOverlayRef.current,
          })) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          handleToggleSidebar();
        }
        return;
      }

      if (matched?.action === 'subSessionCloseAll') {
        if (!canHandleReturnToMainWindowShortcut(e.target, document.activeElement, {
          isMobile,
          isComposing: isImeComposingKeyEvent(e),
        })) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        returnToMainWindowRef.current();
        return;
      }

      if (matched?.action === 'toggleTaskMode') {
        if (!canHandleToggleTaskModeShortcut(e.target, document.activeElement, {
          hasBlockingOverlay: hasBlockingNavigationOverlayRef.current,
          isMobile,
          isComposing: isImeComposingKeyEvent(e),
        })) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        markPinchHintUsed();
        setShowTaskMode((prev) => !prev);
        return;
      }

      if (matched?.action === 'toggleRemoteDesktop') {
        if (!canHandleToggleRemoteDesktopShortcut(e.target, document.activeElement, {
          hasBlockingOverlay: hasBlockingNavigationOverlayRef.current,
          isMobile,
          isComposing: isImeComposingKeyEvent(e),
        })) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        if (e.repeat) return;
        if (e.code) {
          suppressedKeyUpCodes.add(e.code);
        }
        void toggleCurrentServerRemoteDesktopRef.current(e.target);
        return;
      }

      const subId = focusedSubIdRef.current;
      const subRecord = subId ? subSessionsRef.current.find((item) => item.id === subId) : undefined;
      const allowSurfaceFallbackToChat = Boolean(mainTabMatch || serverMatch)
        && (!selectedServerIdRef.current || manualDashboardRef.current || showTaskModeRef.current);
      const targetViewMode = resolveFocusedKeyboardViewMode({
        target: e.target,
        activeElement: document.activeElement,
        focusedSubId: subId,
        isFocusedSubOpen: Boolean(subId && openSubIdsRef.current.has(subId)),
        focusedSubType: subRecord?.type ?? null,
        focusedSubSessionName: subRecord?.sessionName ?? null,
        inputRefs: inputRefsMap.current,
        fallbackMainViewMode: allowSurfaceFallbackToChat ? 'chat' : viewModeNavRef.current,
      });

      if (!canHandleGlobalNavigationShortcut(e.target, document.activeElement, {
        hasBlockingOverlay: hasBlockingNavigationOverlayRef.current,
        isMobile,
        isComposing: isImeComposingKeyEvent(e),
        viewMode: targetViewMode,
      })) {
        return;
      }

      if (quickSubMatch) {
        if (!selectedServerIdRef.current || manualDashboardRef.current || showTaskModeRef.current) return;
        // Active workspace exists: consume Option/Alt+Digit immediately (even if index is out-of-range)
        // so macOS never inserts printable Option characters into the focused composer.
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        const targetSub = orderedVisibleSubSessionsRef.current[quickSubMatch.index];
        if (!targetSub) return;
        lastAutoFocusedRef.current = null;
        if (openSubIdsRef.current.has(targetSub.id)) {
          minimizeSubSessionWindowRef.current(targetSub.id);
          setSubQuickFocusTick((prev) => prev + 1);
          return;
        }
        openSubSessionWindowRef.current(targetSub.id);
        setSubQuickFocusTick((prev) => prev + 1);
        if (targetSub.type === 'shell' || targetSub.type === 'script') {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              const win = Array.from(document.querySelectorAll<HTMLElement>('.subsession-window[data-subsession-id]'))
                .find((el) => el.dataset.subsessionId === targetSub.id) ?? null;
              const xtermInput = win?.querySelector('.xterm-helper-textarea') as HTMLElement | null;
              xtermInput?.focus({ preventScroll: true });
            });
          }
        }
        return;
      }

      if (pairSplitMatch) {
        if (!selectedServerIdRef.current || manualDashboardRef.current || showTaskModeRef.current) return;
        const snapshot = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
        const orderedRows = resolveOrderedTaskPairRows({
          snapshot,
          events: getCachedTimelineEvents(selectedServerIdRef.current, activeSessionRef.current),
          serverId: selectedServerIdRef.current,
        });
        const targetRow = orderedRows[pairSplitMatch.index];
        if (!targetRow || !isTaskPairSplittable(targetRow.payload)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        const taskId = String(targetRow.payload.taskId);
        const title = taskPairDisplayTitle(targetRow.payload.title, taskId, targetRow.payload.brief) ?? taskId;
        handlePairSplitRef.current({
          taskId,
          title,
          executor: String(targetRow.payload.executor),
          auditor: String(targetRow.payload.auditor),
          action: 'toggle',
        });
        return;
      }

      if (mainTabMatch) {
        if (!selectedServerIdRef.current) {
          if (!manualDashboardRef.current) return;
          const returnCtx = dashboardReturnWorkspaceRef.current;
          const liveOwnedServer = returnCtx
            ? unifiedServersNavRef.current.find((srv) => srv.id === returnCtx.serverId && !srv.isSharedIn)
            : undefined;
          if (!returnCtx || !liveOwnedServer) return;
          // Inside an authorized Dashboard-return workspace context: always consume the digit shortcut
          // even if out-of-range so macOS Option+Digit cannot fall through to printable characters.
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          suppressHoverPreviewsUntilPointerMove();
          const candidate = returnCtx.orderedTabs[mainTabMatch.index];
          if (!candidate) return;
          dashboardReturnWorkspaceRef.current = null;
          const cachedSession = readCachedServerSessions(returnCtx.serverId).find((s) => s.name === candidate.name);
          const sessionLabel = cachedSession
            ? (cachedSession.label || cachedSession.project || cachedSession.name)
            : candidate.label;
          const serverName = liveOwnedServer.name || returnCtx.serverName || returnCtx.serverId;
          const keycaps = [
            ...formatShortcutModifierKeycaps(resolvedMainTabQuickModifiersRef.current, isMacPlatform()),
            String(mainTabMatch.index + 1),
          ];
          setServerSwitchWatermark((prev) => ({
            serverId: returnCtx.serverId,
            serverName,
            sessionName: sessionLabel,
            switchKind: 'session',
            shortcutKeycaps: keycaps,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
          pendingDashboardTabCandidateRef.current = {
            serverId: returnCtx.serverId,
            sessionName: candidate.name,
            incognito: candidate.incognito || isIncognitoMainSessionName(returnCtx.serverId, candidate.name),
          };
          void handleSelectServerNavRef.current(returnCtx.serverId, liveOwnedServer.name, {
            preserveDashboardTabCandidate: true,
          });
          return;
        }

        // Active workspace exists: consume Option+Digit immediately (even if index is out-of-range)
        // so macOS never inserts printable Option characters into the focused composer.
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        const targetTab = orderedTabsNavRef.current[mainTabMatch.index];
        if (!targetTab) return;
        suppressHoverPreviewsUntilPointerMove();
        const wasInDashboard = manualDashboardRef.current;
        if (wasInDashboard) {
          setManualDashboard(false);
        }
        const wasInTaskMode = showTaskModeRef.current;
        if (wasInTaskMode) {
          setShowTaskMode(false);
        }
        const shareTarget = selectedShareTargetNavRef.current;
        const alreadyActiveMainTab = !wasInTaskMode
          && !wasInDashboard
          && activeSessionRef.current === targetTab.name;
        if (alreadyActiveMainTab) {
          if (!shareTarget || shareTarget.kind === 'server') {
            recordExplicitMainSessionChoiceNavRef.current(selectedServerIdRef.current, targetTab.name);
          }
          const hasOpenOverlay = openSubIdsRef.current.size > 0
            || (remoteDesktopWorkspaceOpenRef.current && !remoteDesktopWorkspaceMinimizedRef.current)
            || (remoteDesktopWallOpenRef.current && !remoteDesktopWallMinimizedRef.current);
          if (hasOpenOverlay) {
            returnToMainWindowRef.current();
          }
          return;
        }
        if (!shareTarget || shareTarget.kind === 'server') {
          const serverId = selectedServerIdRef.current;
          const serverName = resolvedSelectedServerNameNavRef.current
            || unifiedServersNavRef.current.find((srv) => srv.id === serverId)?.name
            || serverId;
          const sessionLabel = targetTab.label || targetTab.project || targetTab.name;
          const keycaps = [
            ...formatShortcutModifierKeycaps(resolvedMainTabQuickModifiersRef.current, isMacPlatform()),
            String(mainTabMatch.index + 1),
          ];
          setServerSwitchWatermark((prev) => ({
            serverId,
            serverName,
            sessionName: sessionLabel,
            switchKind: 'session',
            shortcutKeycaps: keycaps,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        }
        selectMainSessionTabNavRef.current(targetTab.name);
        return;
      }

      if (serverMatch) {
        if (unfoldedServersNavRef.current.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        suppressHoverPreviewsUntilPointerMove();
        const targetServer = unfoldedServersNavRef.current[serverMatch.index];
        if (!targetServer) return;
        const keycaps = [
          ...formatShortcutModifierKeycaps(resolvedServerQuickModifiersRef.current, isMacPlatform()),
          String(serverMatch.index + 1),
        ];
        activateServerFromNav(targetServer, keycaps);
        return;
      }

      if (!matched) return;
      const shortcutKeycaps = formatShortcutKeycaps(matched.chord, isMacPlatform());
      if (matched.action === 'serverPrev' || matched.action === 'serverNext') {
        if (!navigateServerByStep(matched.action === 'serverNext' ? 1 : -1, shortcutKeycaps)) return;
        suppressHoverPreviewsUntilPointerMove();
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        return;
      }

      if (showTaskModeRef.current) return;
      if (!navigateTabByStep(matched.action === 'tabNext' ? 1 : -1, shortcutKeycaps)) return;
      suppressHoverPreviewsUntilPointerMove();
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!e.code || !suppressedKeyUpCodes.delete(e.code)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onBlur = () => {
      suppressedKeyUpCodes.clear();
    };

    window.addEventListener('keydown', handler, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      suppressedKeyUpCodes.clear();
      window.removeEventListener('keydown', handler, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [activateServerFromNav, handleToggleSidebar, isMobile, markPinchHintUsed, navigateServerByStep, navigateTabByStep]);

  useEffect(() => {
    const onOpenSettings = () => {
      if (!authRef.current) return;
      setShowSettingsPage(true);
    };
    const onOpenSettingsKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !authRef.current) return;
      const isComposing = isImeComposingKeyEvent(e);
      if (!matchesOpenSettingsShortcut(e, isMacPlatform())) return;
      if (
        matchNavigationShortcutBinding(e, resolvedShortcutSlotsRef.current)
        || matchSubSessionQuickShortcut(e, resolvedSubSessionQuickModifiersRef.current)
        || matchTaskPairSplitQuickShortcut(e, resolvedTaskPairSplitModifiersRef.current)
        || matchMainTabQuickShortcut(e, resolvedMainTabQuickModifiersRef.current)
        || matchServerQuickShortcut(e, resolvedServerQuickModifiersRef.current)
      ) {
        return;
      }
      if (!canHandleOpenSettingsShortcut(e.target, document.activeElement, { isComposing })) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      setShowSettingsPage(true);
    };
    window.addEventListener('imcodes:open-settings', onOpenSettings);
    window.addEventListener('keydown', onOpenSettingsKeyDown, true);
    return () => {
      window.removeEventListener('imcodes:open-settings', onOpenSettings);
      window.removeEventListener('keydown', onOpenSettingsKeyDown, true);
    };
  }, []);

  useEffect(() => installMacVoiceShortcutListener({
    getTargetModifier: () => resolvedMacVoiceModifierRef.current,
    isBlocked: () => hasBlockingComposerOverlayRef.current,
    shouldEmitSingleTap: () => isAnyInlineVoiceComposerActive(),
    onSingleTap: () => {
      triggerMacVoiceComposerStopOnly();
    },
    onDoubleTap: () => {
      triggerRegisteredMacVoiceComposer();
    },
  }), []);

  const taskModeSwipeEnabledRef = useRef(false);

  useEffect(() => {
    mobileSwipeHudRef.current?.setProgress(null);
    return attachMobileNavigationGestures({
      isMobile,
      isBlocked: () => hasBlockingMobileGestureOverlayRef.current,
      shouldYieldTouchStart: (event) => canReserveTaskModeSwipeStart(
        event.target ?? null,
        event.touches,
        {
          enabled: taskModeSwipeEnabledRef.current,
          inTaskMode: showTaskModeRef.current,
          document,
        },
      ),
      getAvailableSteps: (direction) => resolveMobileSwipeTargets({
        servers: unfoldedServersNavRef.current,
        currentServerId: sharedOpenIntentRef.current?.serverId ?? selectedServerIdRef.current,
        hasActiveShareTarget: selectedShareTargetNavRef.current !== null,
        tabs: orderedTabsNavRef.current,
        activeSession: activeSessionRef.current,
        selectedServerId: selectedServerIdRef.current,
        manualDashboard: manualDashboardRef.current,
        verticalMaxSteps: 5,
        horizontalMaxSteps: 3,
      })[direction].length,
      onProgress: handleMobileGestureProgress,
      onAction: (action, step) => {
        const keycaps = getMobileNavigationGestureKeycaps(action, step);
        if (action === 'serverPrev' || action === 'serverNext') {
          navigateServerByStep(action === 'serverNext' ? step : -step, keycaps, 2);
          return;
        }
        navigateTabByStep(action === 'tabNext' ? step : -step, keycaps, 2);
      },
    });
  }, [isMobile, handleMobileGestureProgress, navigateServerByStep, navigateTabByStep]);

  useEffect(() => {
    if (!isMobile || hasBlockingComposerOverlay || mobileSidebarOpen || mobileRemoteSurfaceActive) {
      mobileSwipeHudRef.current?.setProgress(null);
    }
  }, [isMobile, hasBlockingComposerOverlay, mobileSidebarOpen, mobileRemoteSurfaceActive]);

  useEffect(() => {
    if (!serverSwitchWatermark) return;
    const isRestrictedTabWatermark =
      serverSwitchWatermark.switchKind !== 'server'
      && selectedShareTarget !== null
      && selectedShareTarget.kind !== 'server';
    const isPendingSharedTarget =
      serverSwitchWatermark.switchKind === 'server'
      && Boolean(
        serverSwitchWatermark.sharedEntryId
        && openingSharedEntryId === serverSwitchWatermark.sharedEntryId,
      );
    if (
      (manualDashboard && !isPendingSharedTarget)
      || (isRestrictedTabWatermark && !isPendingSharedTarget)
      || (!selectedServerId && !isPendingSharedTarget)
      || (selectedServerId && selectedServerId !== serverSwitchWatermark.serverId && !isPendingSharedTarget)
    ) {
      setServerSwitchWatermark(null);
    }
  }, [manualDashboard, openingSharedEntryId, selectedServerId, selectedShareTarget, serverSwitchWatermark]);

  // Desktop auto-focus composer input when switching servers, tabs, or sub-session windows.
  // Track requested navigation intent independently of whether the target is currently
  // focusable/blocked, so visiting a terminal, shell, dashboard, or blocked target
  // invalidates prior dedup tokens and restores focus cleanly upon returning or unblocking.
  const navigationIntentKey = useMemo(() => {
    if (isMobile || !selectedServerId || manualDashboard) return null;
    if (focusedSubId && openSubIds.has(focusedSubId)) {
      return `srv:${selectedServerId}:sub:${focusedSubId}`;
    }
    if (activeSession) {
      return `srv:${selectedServerId}:main:${activeSession}:view:${viewMode}`;
    }
    return null;
  }, [isMobile, selectedServerId, manualDashboard, focusedSubId, openSubIds, activeSession, viewMode]);

  const [subQuickFocusTick, setSubQuickFocusTick] = useState(0);
  if (lastNavIntentKeyRef.current !== navigationIntentKey) {
    lastNavIntentKeyRef.current = navigationIntentKey;
    lastAutoFocusedRef.current = null;
  }

  const autoFocusTarget = useMemo(() => {
    if (isMobile || !selectedServerId || manualDashboard) return null;
    if (focusedSubId && openSubIds.has(focusedSubId)) {
      const sub = subSessions.find((item) => item.id === focusedSubId);
      if (sub && (sub.type === 'shell' || sub.type === 'script')) return null;
      return {
        key: `srv:${selectedServerId}:sub:${focusedSubId}`,
        sessionName: sub ? sub.sessionName : `deck_sub_${focusedSubId}`,
        isSub: true,
      };
    }
    if (activeSession) {
      const mainSession = sessions.find((item) => item.name === activeSession);
      if (!mainSession) return null;
      if (mainSession.agentType === 'shell' || mainSession.agentType === 'script') return null;
      if (viewMode !== 'chat') return null;
      return {
        key: `srv:${selectedServerId}:main:${activeSession}:view:${viewMode}`,
        sessionName: activeSession,
        isSub: false,
      };
    }
    return null;
  }, [isMobile, selectedServerId, manualDashboard, focusedSubId, openSubIds, subSessions, activeSession, sessions, viewMode]);

  pendingAutoFocusTargetRef.current = autoFocusTarget;

  const attemptAutoFocusForTarget = useCallback((target: { key: string; sessionName: string; isSub: boolean } | null): boolean => {
    if (!target || isMobileRef.current || hasBlockingComposerOverlayRef.current || hasDomBlockingOverlay()) {
      return false;
    }
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl?.closest?.('.floating-panel')) {
      return false;
    }
    const inputEl = inputRefsMap.current.get(target.sessionName);
    if (!inputEl || !inputEl.isConnected) return false;
    const neutralActive = !activeEl || activeEl === document.body || activeEl === document.documentElement;
    const guardReassert = Boolean(serverSwitchFocusGuardRef.current && neutralActive);
    const prev = lastAutoFocusedRef.current;
    if (prev && prev.key === target.key && prev.element === inputEl && !guardReassert) {
      return true;
    }
    if (target.isSub) {
      const subWin = inputEl.closest?.('.subsession-window');
      if (subWin?.getAttribute('data-view-mode') === 'terminal') return false;
    }
    if (document.activeElement === inputEl) {
      lastAutoFocusedRef.current = { key: target.key, element: inputEl };
      return true;
    }
    const focused = focusComposerElement(inputEl);
    if (focused) {
      lastAutoFocusedRef.current = { key: target.key, element: inputEl };
    }
    return focused;
  }, []);
  attemptAutoFocusForTargetRef.current = attemptAutoFocusForTarget;

  const registerComposerInputRef = useCallback((sessionName: string, el: HTMLDivElement | null) => {
    if (el) {
      inputRefsMap.current.set(sessionName, el);
      const subWin = el.closest?.('.subsession-window');
      if (subWin?.getAttribute('data-view-mode') === 'terminal' && lastAutoFocusedRef.current?.element === el) {
        lastAutoFocusedRef.current = null;
      }
      const pending = pendingAutoFocusTargetRef.current;
      if (pending && pending.sessionName === sessionName) {
        attemptAutoFocusForTarget(pending);
      }
    } else {
      inputRefsMap.current.delete(sessionName);
    }
  }, [attemptAutoFocusForTarget]);

  useEffect(() => {
    if (!autoFocusTarget || hasBlockingComposerOverlay) return;
    const currentEl = inputRefsMap.current.get(autoFocusTarget.sessionName);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const neutralActive = !activeEl || activeEl === document.body || activeEl === document.documentElement;
    const guardReassert = Boolean(serverSwitchFocusGuardRef.current && neutralActive);
    const prev = lastAutoFocusedRef.current;
    if (prev && prev.key === autoFocusTarget.key && currentEl && prev.element === currentEl && currentEl.isConnected && !guardReassert) {
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let overlayCheckRafId: number | null = null;
    let observer: MutationObserver | null = null;

    const cleanupObservers = () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (overlayCheckRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(overlayCheckRafId);
        overlayCheckRafId = null;
      }
      observer?.disconnect();
      observer = null;
    };

    const attemptFocus = (): boolean => {
      if (cancelled) return false;
      const focused = attemptAutoFocusForTarget(autoFocusTarget);
      if (focused) {
        cleanupObservers();
      }
      return focused;
    };

    const watchDomOverlayIfBlocked = () => {
      if (cancelled || observer || typeof MutationObserver === 'undefined' || !document.body) return;
      if (!hasDomBlockingOverlay()) return;
      const runOverlayCheck = () => {
        overlayCheckRafId = null;
        if (cancelled) return;
        if (!hasDomBlockingOverlay()) {
          attemptFocus();
        }
      };
      observer = new MutationObserver(() => {
        if (cancelled) return;
        if (typeof requestAnimationFrame === 'function') {
          if (overlayCheckRafId !== null) return;
          overlayCheckRafId = requestAnimationFrame(runOverlayCheck);
        } else {
          runOverlayCheck();
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-modal', 'role', 'class', 'data-shortcut-recording'],
      });
    };

    if (!attemptFocus()) {
      watchDomOverlayIfBlocked();
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (!attemptFocus()) {
            watchDomOverlayIfBlocked();
          }
        });
      }
    }

    return () => {
      cancelled = true;
      cleanupObservers();
    };
  }, [attemptAutoFocusForTarget, autoFocusTarget, hasBlockingComposerOverlay, subQuickFocusTick]);

  const showTeamDiscussionGuide = shouldShowTeamDiscussionGuide(
    teamDiscussionGuidePref,
    sessionsLoaded,
    sessions.length,
    featureAnnouncementsPending
      || featureAnnouncementBlocked
      || !activeSession,
  );

  function scheduleResubscribe(items: Array<{ name: string; mode?: ViewMode }>) {
    const ws = wsRef.current;
    if (!ws?.connected || items.length === 0) return;
    for (const timer of resubscribeTimersRef.current) clearTimeout(timer);
    resubscribeTimersRef.current.clear();

    const unique = new Map<string, { name: string; mode?: ViewMode }>();
    for (const item of items) {
      if (!unique.has(item.name)) unique.set(item.name, item);
    }

    let index = 0;
    for (const item of unique.values()) {
      const timer = setTimeout(() => {
        resubscribeTimersRef.current.delete(timer);
        const liveWs = wsRef.current;
        if (!liveWs?.connected) return;
        try { liveWs.subscribeTerminal(item.name, item.mode === 'terminal'); } catch { return; }
        if (item.mode === 'chat') {
          try { liveWs.sendResize(item.name, 200, 50); } catch { /* ignore */ }
        }
      }, index * 120);
      resubscribeTimersRef.current.add(timer);
      index++;
    }
  }

  // Memoized sub-session mappings — avoids creating new arrays on every render,
  // which would defeat memo() on child components (SessionPane, SessionTree, pinned panels).
  const quickDelegationSessions = useStructuralIdentity(useMemo(() => effectiveMainSessions.map((session) => {
    const effectiveModel = resolveQuickAgentDelegationModel(
      session,
      detectedModels.get(session.name),
    );
    return effectiveModel && effectiveModel !== session.activeModel
      ? { ...session, activeModel: effectiveModel }
      : session;
  }), [detectedModels, effectiveMainSessions]));
  const subSessionsSlim = useStructuralIdentity(useMemo(() => subSessions.map((session) => ({
    sessionName: session.sessionName,
    type: session.type,
    label: session.label,
    state: session.state,
    parentSession: session.parentSession,
    activeModel: resolveQuickAgentDelegationModel(
      session,
      detectedModels.get(session.sessionName),
      subUsages.get(session.sessionName)?.model,
    ),
  })), [detectedModels, subSessions, subUsages]));
  const handleOpenWorkspacePro = useCallback(() => {
    if (nativeProUnlocked) void openNativeProSettings();
    else void openNativeProPaywall('session_tree');
  }, [nativeProUnlocked]);
  const handleOpenMobileDrawerPro = useCallback(() => {
    if (nativeProUnlocked) void openNativeProSettings();
    else void openNativeProPaywall('session_tree');
    closeSidebar();
  }, [closeSidebar, nativeProUnlocked]);
  const [sessionSummaries, setSessionSummaries] = useState<ReadonlyMap<string, WatchSessionSummaryEntry>>(
    () => watchProjectionStore.getSessionSummaries?.() ?? new Map(),
  );
  useEffect(() => watchProjectionStore.subscribeSessionSummaries?.(() => {
    setSessionSummaries(watchProjectionStore.getSessionSummaries());
  }) ?? (() => {}), []);
  const appLocale = i18n?.resolvedLanguage || i18n?.language || 'en';
  useEffect(() => {
    watchProjectionStore.setProUnlocked?.(nativeProUnlocked, appLocale);
  }, [appLocale, nativeProUnlocked]);
  useEffect(() => {
    if (!auth) {
      watchProjectionStore.setGlobalTasks?.([], {});
      return;
    }
    watchProjectionStore.setGlobalTasks?.(globalTaskSnapshot.activeTasks, globalTaskSnapshot.latestBrainTexts);
  }, [auth, globalTaskSnapshot.activeTasks, globalTaskSnapshot.latestBrainTexts]);
  const [watchLiveActivityHintVersion, setWatchLiveActivityHintVersion] = useState(0);
  useEffect(() => watchProjectionStore.subscribeLiveActivityHints?.(() => {
    setWatchLiveActivityHintVersion((prev) => prev + 1);
  }) ?? (() => {}), []);
  const liveActivityServerNamesById = useStructuralIdentity(useMemo(() => {
    const map: Record<string, string> = {};
    for (const srv of globalTaskSnapshot.servers) {
      if (srv.id && srv.name?.trim()) {
        map[srv.id] = srv.name.trim();
      }
    }
    for (const srv of unifiedServers) {
      if (srv.id && srv.name?.trim()) {
        map[srv.id] = srv.name.trim();
      }
    }
    return map;
  }, [globalTaskSnapshot.servers, unifiedServers]));
  const lastNativeProLiveActivityKeyRef = useRef('');
  const lastNativeProLiveActivityStateRef = useRef<LiveActivitySwitchTrackerSnapshot | null>(null);
  useEffect(() => {
    if (!hasNativeProPlugin()) return;
    if (shouldSkipNativeProLiveActivityUpdate(selectedServerId, sessionsLoaded)) return;
    const includeSubSessions = pushPreferences.includes(PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION);
    const sid = selectedServerId?.trim() || '';
    const locale = resolveAppPreferredLiveActivityLocale({
      i18nLocale: i18n?.resolvedLanguage || i18n?.language,
    });
    const visibleMainSessionsWithDetail = visibleMainSessions
      .filter((session) => session.incognito !== true && !(sid && isIncognitoMainSessionName(sid, session.name)))
      .map((session) => {
        const brainEntry = sid ? globalTaskSnapshot.latestBrainTexts[brainKey(sid, session.name)] : undefined;
        const brainText = brainEntry?.text;
        const brainTs = typeof brainEntry?.ts === 'number' && Number.isFinite(brainEntry.ts) ? brainEntry.ts : 0;
        const hint = watchProjectionStore.getLiveActivityMainSessionHint?.(session.name, sid || undefined);
        const hintTs = typeof hint?.updatedAt === 'number' && Number.isFinite(hint.updatedAt) ? hint.updatedAt : 0;
        const useHintDetail = Boolean(hint?.detail) && (!brainText || hintTs > brainTs);
        const detail = useHintDetail ? hint!.detail : (brainText || hint?.detail);
        const detailKind = useHintDetail ? hint?.detailKind : (brainText ? 'reply' : hint?.detailKind);
        return {
          ...session,
          ...(sid ? { serverId: sid } : {}),
          ...(detail ? { detail } : {}),
          ...(detail && detailKind ? { detailKind } : {}),
          ...(hint?.startedAt !== undefined ? { startedAt: hint.startedAt } : {}),
        };
      });
    const mergedMainSessions = mergeCrossServerActiveBrains({
      selectedServerId: sid,
      selectedMainSessions: visibleMainSessionsWithDetail,
      globalBrains: globalTaskSnapshot.brains,
      getBrainDetail: (serverId, sessionName) => globalTaskSnapshot.latestBrainTexts[brainKey(serverId, sessionName)]?.text,
      isIncognitoSession: isIncognitoMainSessionName,
    });
    const runningMain = mergedMainSessions.filter((session) => isWorkingSessionState(session.state));
    const runningSubs = subSessions.filter((session) => isWorkingSessionState(session.state));
    const projection = buildLiveActivityProjection(
      {
        visibleMainSessions: mergedMainSessions,
        subSessions,
        runningMain,
        runningSubs,
        pendingQuestions,
        activeTasks: globalTaskSnapshot.activeTasks,
        selectedServerId,
        globalBrains: globalTaskSnapshot.brains,
        serverNamesById: liveActivityServerNamesById,
      },
      { includeSubSessions, ...(locale ? { locale } : {}) },
    );
    const runningCount = projection.runningCount;
    const totalCount = projection.totalCount;
    const waitingCount = projection.waitingCount;
    const completedCount = normalizeLiveActivityCount(globalTaskSnapshot.stats?.h24?.completedCount);
    const urgentPrompt = projection.urgentPrompt || undefined;
    const activeInfo = (activeSession
      ? visibleMainSessionsWithDetail.find((session) => session.name === activeSession)
      : undefined) ?? runningMain[0] ?? visibleMainSessionsWithDetail[0];
    const activeLabel = projection.attentionItem?.label
      || activeInfo?.label?.trim()
      || activeInfo?.project?.trim()
      || activeInfo?.name
      || projection.activeItems[0]?.label
      || undefined;
    const activeItems = projection.activeItems;
    const focusedServerId = sid || undefined;
    const rawFocusedSession = focusedServerId ? (activeSession?.trim() || '') : '';
    const focusedSessionIsIncognito = Boolean(
      rawFocusedSession && focusedServerId && (
        visibleMainSessions.find((session) => session.name === rawFocusedSession)?.incognito === true
        || isIncognitoMainSessionName(focusedServerId, rawFocusedSession)
      ),
    );
    const focusedSessionName = rawFocusedSession && !focusedSessionIsIncognito ? rawFocusedSession : undefined;
    const nextTrackerState: LiveActivitySwitchTrackerSnapshot = {
      serverId: sid || null,
      runningCount,
      waitingCount,
      activeItems,
    };
    const suppressCompletionAlert = shouldSuppressLiveActivityCompletionAlert(
      lastNativeProLiveActivityStateRef.current,
      nextTrackerState,
    );
    const snapshotKey = JSON.stringify([runningCount, totalCount, waitingCount, completedCount ?? null, activeLabel ?? '', urgentPrompt ?? '', locale ?? '', focusedServerId ?? '', focusedSessionName ?? '', activeItems]);
    if (snapshotKey === lastNativeProLiveActivityKeyRef.current) {
      // Sync the confirmed hydrated server scope even when the deduplicated
      // payload matches what native already holds, so a later completion on
      // the new server is never misclassified as a server-switch drop.
      lastNativeProLiveActivityStateRef.current = nextTrackerState;
      return;
    }
    const timer = setTimeout(() => {
      lastNativeProLiveActivityKeyRef.current = snapshotKey;
      lastNativeProLiveActivityStateRef.current = nextTrackerState;
      void updateNativeProLiveActivity({
        runningCount,
        totalCount,
        waitingCount,
        ...(completedCount !== undefined ? { completedCount } : {}),
        ...(activeLabel ? { activeLabel } : {}),
        ...(urgentPrompt ? { urgentPrompt } : {}),
        ...(locale ? { locale } : {}),
        ...(focusedServerId ? { focusedServerId } : {}),
        ...(focusedSessionName ? { focusedSessionName } : {}),
        ...(suppressCompletionAlert ? { suppressCompletionAlert: true } : {}),
        activeItems,
        updatedAt: Date.now(),
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [activeSession, globalTaskSnapshot, i18n?.language, i18n?.resolvedLanguage, isIncognitoMainSessionName, liveActivityServerNamesById, pendingQuestions, pushPreferences, selectedServerId, sessionsLoaded, subSessions, visibleMainSessions, watchLiveActivityHintVersion]);

  const pcVoiceActiveTargetSessionKey = useMemo(() => {
    if (!auth || !selectedServerId || manualDashboard) return null;
    if (focusedSubId && openSubIds.has(focusedSubId)) {
      const sub = subSessions.find((item) => item.id === focusedSubId);
      return sub ? scopeIncognitoTimelineCacheKey(selectedServerId, sub.sessionName) : null;
    }
    if (activeSession) {
      const main = sessions.find((item) => item.name === activeSession);
      return main ? scopeIncognitoTimelineCacheKey(selectedServerId, main.name) : null;
    }
    return null;
  }, [activeSession, auth, focusedSubId, manualDashboard, openSubIds, selectedServerId, sessions, subSessions]);

  const pcVoiceResolveRef = useRef<() => GlobalVoiceActiveTarget | null>(() => null);
  const pcStatusPayloadResolveRef = useRef<() => PcAppActiveTargetIpcPayload>(() => null);
  const pcStatusTerminalTombstonesRef = useRef<Map<string, number>>(new Map());
  const pcStatusTombstonesUserRef = useRef<string>('');
  const nextPcTombstoneUser = typeof auth?.userId === 'string' ? auth.userId.trim() : '';
  if (nextPcTombstoneUser !== pcStatusTombstonesUserRef.current) {
    pcStatusTombstonesUserRef.current = nextPcTombstoneUser;
    pcStatusTerminalTombstonesRef.current.clear();
  }
  const sharedPcVoiceTargetParams = {
    authenticated: Boolean(auth),
    selectedServerId,
    serverName: selectedServerName ?? (selectedServerId ? liveActivityServerNamesById[selectedServerId] ?? null : null),
    manualDashboard,
    activeSession,
    focusedSubId,
    openSubIds,
    sessions,
    subSessions,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents: (srvId: string, sName: string) => peekTimelineStore(scopeIncognitoTimelineCacheKey(srvId, sName))?.events ?? [],
  };
  pcVoiceResolveRef.current = () => resolveGlobalVoiceActiveTarget(sharedPcVoiceTargetParams);
  pcStatusPayloadResolveRef.current = () => resolvePcAppDesktopStatusPayload({
    ...sharedPcVoiceTargetParams,
    userId: auth?.userId ?? null,
    globalTasks: globalTaskSnapshot.allTasks,
    localSnapshot: typeof window !== 'undefined'
      ? ((window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot ?? null)
      : null,
    serverNamesById: liveActivityServerNamesById,
    terminalTombstones: pcStatusTerminalTombstonesRef.current,
  });
  const pcVoiceLocaleRef = useRef<string | undefined>(undefined);
  pcVoiceLocaleRef.current = i18n?.resolvedLanguage ?? i18n?.language;
  const lastPcVoicePushKeyRef = useRef<string | null>(null);
  const lastPcVoiceIdentityRef = useRef<string | null>(null);
  const lastPcVoicePushAtRef = useRef<number>(0);
  const pcVoiceThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const computePcStatusIdentity = (payload: PcAppActiveTargetIpcPayload): string => {
    if (!payload) return 'null';
    const targetPart = 'sessionName' in payload
      ? `${payload.serverId}|${payload.sessionName}|${payload.label}|${payload.isSub ? '1' : '0'}|${payload.state}`
      : 'no-target';
    const tasksPart = Array.isArray(payload.activeTasks)
      ? payload.activeTasks
          .map((t) => `${t.serverId}:${t.stage}:${t.round}:${t.checklistImplemented}/${t.checklistAudited}/${t.checklistTotal}:${t.title}`)
          .join(',')
      : '';
    return `${targetPart}##${tasksPart}`;
  };

  const syncPcVoiceTarget = useCallback((forceImmediate: boolean) => {
    const voiceBridge = getPcAppBridge()?.voice;
    if (!voiceBridge?.setActiveTarget) return;
    const statusTickerSupported = isPcAppStatusTickerSupported();
    const resolvePayload = (): PcAppActiveTargetIpcPayload => (
      statusTickerSupported ? pcStatusPayloadResolveRef.current() : pcVoiceResolveRef.current()
    );
    const nextPayload = resolvePayload();
    const nextKey = nextPayload ? JSON.stringify(nextPayload) : 'null';
    if (nextKey === lastPcVoicePushKeyRef.current) return;
    const nextIdentity = computePcStatusIdentity(nextPayload);
    const identityChanged = nextIdentity !== lastPcVoiceIdentityRef.current;
    const now = Date.now();
    const pushNow = () => {
      if (pcVoiceThrottleTimerRef.current !== null) {
        clearTimeout(pcVoiceThrottleTimerRef.current);
        pcVoiceThrottleTimerRef.current = null;
      }
      const latestPayload = resolvePayload();
      const latestKey = latestPayload ? JSON.stringify(latestPayload) : 'null';
      if (latestKey === lastPcVoicePushKeyRef.current) return;
      const latestIdentity = computePcStatusIdentity(latestPayload);
      lastPcVoicePushKeyRef.current = latestKey;
      lastPcVoiceIdentityRef.current = latestIdentity;
      lastPcVoicePushAtRef.current = Date.now();
      void voiceBridge.setActiveTarget?.(latestPayload);
    };
    if (forceImmediate || identityChanged || nextPayload === null || now - lastPcVoicePushAtRef.current >= 250) {
      pushNow();
      return;
    }
    if (pcVoiceThrottleTimerRef.current === null) {
      const delay = Math.max(16, 250 - (now - lastPcVoicePushAtRef.current));
      pcVoiceThrottleTimerRef.current = setTimeout(pushNow, delay);
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail };
    const snap = win.__imcodesTaskPairSnapshot;
    if (!snap) return;
    const snapServerId = typeof snap.serverId === 'string' ? snap.serverId.trim() : '';
    const snapAuthScope = typeof snap.authorityScopeKey === 'string' ? snap.authorityScopeKey.trim() : '';
    const currentUserId = typeof auth?.userId === 'string' ? auth.userId.trim() : '';
    const currentServerId = typeof selectedServerId === 'string' ? selectedServerId.trim() : '';
    if (
      !currentUserId
      || !currentServerId
      || !activeSessionInfo
      || (snapServerId && snapServerId !== currentServerId)
      || (snapAuthScope && !snapAuthScope.startsWith(`${currentUserId}\u0000`))
    ) {
      win.__imcodesTaskPairSnapshot = undefined;
    }
  }, [auth?.userId, selectedServerId, activeSessionInfo?.project, activeSessionInfo?.name]);

  useEffect(() => {
    if (!getPcAppBridge()?.voice?.setActiveTarget || !isPcAppStatusTickerSupported()) return;
    const onSupervisionTaskPairs = () => {
      syncPcVoiceTarget(true);
    };
    window.addEventListener('supervision:task-pairs', onSupervisionTaskPairs);
    return () => {
      window.removeEventListener('supervision:task-pairs', onSupervisionTaskPairs);
    };
  }, [syncPcVoiceTarget]);

  useEffect(() => {
    if (!pcVoiceActiveTargetSessionKey || !getPcAppBridge()?.voice?.setActiveTarget) return;
    const store = getTimelineStore(pcVoiceActiveTargetSessionKey);
    const unsub = store.subscribe(() => {
      syncPcVoiceTarget(false);
    });
    return () => {
      unsub();
    };
  }, [pcVoiceActiveTargetSessionKey, syncPcVoiceTarget]);

  useEffect(() => {
    syncPcVoiceTarget(false);
  }, [
    globalTaskSnapshot.allTasks,
    activeSession,
    auth,
    closedQuestions,
    focusedSubId,
    liveActivityServerNamesById,
    manualDashboard,
    openSubIds,
    pendingQuestions,
    selectedServerId,
    selectedServerName,
    sessions,
    subSessions,
    syncPcVoiceTarget,
  ]);

  useEffect(() => () => {
    if (pcVoiceThrottleTimerRef.current !== null) {
      clearTimeout(pcVoiceThrottleTimerRef.current);
      pcVoiceThrottleTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const voiceBridge = getPcAppBridge()?.voice;
    if (!voiceBridge?.subscribeSendToActive) return;
    return voiceBridge.subscribeSendToActive((req) => {
      void (async () => {
        const result = await dispatchGlobalVoiceTextToActiveSession({
          ws: wsRef.current,
          serverId: selectedServerIdRef.current,
          liveTarget: pcVoiceResolveRef.current(),
          requestTarget: req?.target ?? null,
          text: req?.text ?? '',
          uiLocale: pcVoiceLocaleRef.current,
        });
        if (req?.requestId) {
          void voiceBridge.ackSendToActive?.(req.requestId, result);
        }
      })();
    });
  }, []);

  const hasRunningTask = useMemo(() => (
    activeGlobalTasks.length > 0
    || visibleMainSessions.some((session) => isWorkingSessionState(session.state))
    || subSessions.some((session) => isWorkingSessionState(session.state))
  ), [activeGlobalTasks, subSessions, visibleMainSessions]);
  const hasBlockingTaskModePinchOverlay = showTaskMode
    ? (
      pendingQuestions.length > 0
      || previewFileRequest !== null
      || (remoteDesktopWorkspace.open && !remoteDesktopWorkspaceMinimized)
      || (remoteDesktopWallOpen && !remoteDesktopWallMinimized)
    )
    : hasBlockingComposerOverlay;
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const taskModeOverlayRef = useRef<HTMLDivElement | null>(null);
  const taskModeGestureHudRef = useRef<TaskModeGestureHudHandle | null>(null);
  const prevShowTaskModeRef = useRef(showTaskMode);
  const taskModeReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swipeExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTaskModeTransitionRef = useRef<'pinch' | 'swipe'>('pinch');
  const [taskModeEntryKind, setTaskModeEntryKind] = useState<'pinch' | 'swipe'>('pinch');
  const taskModeTransitionSettledRef = useRef(false);
  const [swipeExitClosing, setSwipeExitClosing] = useState(false);
  const swipeExitClosingRef = useRef(swipeExitClosing);
  swipeExitClosingRef.current = swipeExitClosing;
  const swipeExitSuppressedRef = useRef(false);
  taskModeSwipeEnabledRef.current = Boolean(auth) && !hasBlockingTaskModePinchOverlay && !mobileSidebarOpen;
  const markTaskModeTransitionSettled = useCallback(() => {
    if (!taskModeTransitionSettledRef.current) {
      taskModeTransitionSettledRef.current = true;
      taskModeOverlayRef.current?.classList.add('is-transition-settled');
    }
  }, []);
  const clearSwipeExitClosing = useCallback(() => {
    if (swipeExitTimerRef.current) {
      clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = null;
    }
    swipeExitSuppressedRef.current = false;
    taskModeOverlayRef.current?.style.removeProperty('display');
    layoutRef.current?.style.removeProperty('--task-mode-swipe-exit-sign');
    if (swipeExitClosingRef.current) {
      setSwipeExitClosing(false);
    }
  }, []);
  const suppressSwipeExitClosingForGesture = useCallback(() => {
    if (swipeExitClosingRef.current && !swipeExitSuppressedRef.current) {
      swipeExitSuppressedRef.current = true;
      taskModeOverlayRef.current?.style.setProperty('display', 'none');
    }
  }, []);
  const clearTaskModeReturnClasses = useCallback((el: HTMLDivElement) => {
    el.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
    if (taskModeReturnTimerRef.current) {
      clearTimeout(taskModeReturnTimerRef.current);
      taskModeReturnTimerRef.current = null;
    }
  }, []);
  const handleTaskModePinchStart = useCallback(() => {
    suppressSwipeExitClosingForGesture();
    const el = layoutRef.current;
    if (el) clearTaskModeReturnClasses(el);
    if (showTaskModeRef.current) {
      markTaskModeTransitionSettled();
    }
  }, [suppressSwipeExitClosingForGesture, clearTaskModeReturnClasses, markTaskModeTransitionSettled]);
  const handleTaskModePinchTrigger = useCallback(() => {
    clearSwipeExitClosing();
    lastTaskModeTransitionRef.current = 'pinch';
    setTaskModeEntryKind('pinch');
    if (!showTaskModeRef.current) {
      taskModeTransitionSettledRef.current = false;
      taskModeOverlayRef.current?.classList.remove('is-transition-settled');
    }
  }, [clearSwipeExitClosing]);
  const handleTaskModeSwipeStart = useCallback((direction: 'enter' | 'exit') => {
    suppressSwipeExitClosingForGesture();
    const el = layoutRef.current;
    if (el) clearTaskModeReturnClasses(el);
    if (direction === 'exit') {
      markTaskModeTransitionSettled();
    }
  }, [suppressSwipeExitClosingForGesture, clearTaskModeReturnClasses, markTaskModeTransitionSettled]);
  const handleTaskModeSwipeTrigger = useCallback((state: SwipeGestureProgress, swipeSign: 1 | -1) => {
    lastTaskModeTransitionRef.current = 'swipe';
    const el = layoutRef.current;
    if (state.direction === 'enter') {
      clearSwipeExitClosing();
      el?.style.setProperty('--task-mode-swipe-enter-sign', String(swipeSign));
      setTaskModeEntryKind('swipe');
      taskModeTransitionSettledRef.current = false;
      taskModeOverlayRef.current?.classList.remove('is-transition-settled');
      return;
    }
    el?.style.setProperty('--task-mode-swipe-exit-sign', String(swipeSign));
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reducedMotion) {
      swipeExitSuppressedRef.current = false;
      taskModeOverlayRef.current?.style.removeProperty('display');
      setSwipeExitClosing(true);
      if (swipeExitTimerRef.current) clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = setTimeout(() => {
        swipeExitTimerRef.current = null;
        swipeExitSuppressedRef.current = false;
        layoutRef.current?.style.removeProperty('--task-mode-swipe-exit-sign');
        taskModeOverlayRef.current?.style.removeProperty('display');
        setSwipeExitClosing(false);
      }, 220);
    } else {
      clearSwipeExitClosing();
    }
  }, [clearSwipeExitClosing]);
  const handleTaskModePinchProgress = useCallback((state: PinchGestureProgress | null) => {
    taskModeGestureHudRef.current?.setPinchProgress(state);
  }, []);
  const handleTaskModeSwipeProgress = useCallback((state: SwipeGestureProgress | null) => {
    taskModeGestureHudRef.current?.setSwipeProgress(state);
  }, []);

  useEffect(() => {
    const prev = prevShowTaskModeRef.current;
    prevShowTaskModeRef.current = showTaskMode;
    const el = layoutRef.current;
    if (!el) return;
    if (showTaskMode) {
      clearSwipeExitClosing();
      clearTaskModeReturnClasses(el);
      return;
    }
    if (prev && !showTaskMode) {
      taskModeGestureHudRef.current?.clearLayoutVars();
      el.style.removeProperty('--task-mode-swipe-enter-sign');
      const returnClass = lastTaskModeTransitionRef.current === 'swipe'
        ? 'is-swipe-returning-task-mode'
        : 'is-pinch-returning-task-mode';
      lastTaskModeTransitionRef.current = 'pinch';
      setTaskModeEntryKind('pinch');
      taskModeTransitionSettledRef.current = false;
      taskModeOverlayRef.current?.classList.remove('is-transition-settled');
      el.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
      el.classList.add(returnClass);
      if (taskModeReturnTimerRef.current) clearTimeout(taskModeReturnTimerRef.current);
      taskModeReturnTimerRef.current = setTimeout(() => {
        taskModeReturnTimerRef.current = null;
        layoutRef.current?.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
      }, 360);
    }
  }, [showTaskMode, clearSwipeExitClosing, clearTaskModeReturnClasses]);

  useEffect(() => () => {
    if (taskModeReturnTimerRef.current) {
      clearTimeout(taskModeReturnTimerRef.current);
      taskModeReturnTimerRef.current = null;
    }
    if (swipeExitTimerRef.current) {
      clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = null;
    }
  }, []);

  useTaskModePinchGesture({
    enabled: Boolean(auth) && !hasBlockingTaskModePinchOverlay,
    showTaskMode,
    onToggleTaskMode: () => setShowTaskMode((prev) => !prev),
    onPinchUsed: markPinchHintUsed,
    onPinchProgress: handleTaskModePinchProgress,
  });

  useTaskModeSwipeGesture({
    enabled: Boolean(auth) && !hasBlockingTaskModePinchOverlay && !mobileSidebarOpen,
    showTaskMode,
    onToggleTaskMode: () => setShowTaskMode((prev) => !prev),
    onSwipeProgress: handleTaskModeSwipeProgress,
  });

  const peerAuditSettingsSessions = useMemo<PeerAuditSettingsSession[]>(() => subSessions
    .filter((session) => session.executionCloneKind !== EXECUTION_CLONE_KIND && typeof session.parentRunId !== 'string')
    .map((session) => ({
      sessionName: session.sessionName,
      parentSession: session.parentSession,
      type: session.type,
      runtimeType: session.runtimeType,
      label: session.label,
      state: session.state,
      sessionInstanceId: session.sessionInstanceId,
      runtimeEpoch: session.runtimeEpoch,
      activeModel: resolveQuickAgentDelegationModel(
        session,
        detectedModels.get(session.sessionName),
        subUsages.get(session.sessionName)?.model,
      ),
      requestedModel: session.requestedModel,
      modelDisplay: session.modelDisplay,
      providerId: session.providerId,
      closedAt: session.closedAt,
      ccPresetId: session.ccPresetId,
      executionCloneKind: session.executionCloneKind,
      parentRunId: session.parentRunId,
    })), [detectedModels, subSessions, subUsages]);
  const cronProject = useMemo(() => {
    const activeSub = subSessionsSlim.find((s) => s.sessionName === activeSession);
    const activeMain = sessions.find((s) => s.name === activeSession);
    const parentMain = activeSub ? sessions.find((s) => s.name === activeSub.parentSession) : null;
    return activeMain?.project ?? parentMain?.project ?? sessions[0]?.project ?? null;
  }, [activeSession, sessions, subSessionsSlim]);
  const activeSessionProject = useMemo(() => {
    if (!activeSession) return null;
    const activeSub = subSessionsSlim.find((s) => s.sessionName === activeSession);
    const activeMain = sessions.find((s) => s.name === activeSession);
    const parentMain = activeSub ? sessions.find((s) => s.name === activeSub.parentSession) : null;
    return activeMain?.project ?? parentMain?.project ?? null;
  }, [activeSession, sessions, subSessionsSlim]);
  const activeVoiceHotwordProjectKey = useMemo(
    () => (activeSessionProject ? encodeVoiceHotwordProjectKey(activeSessionProject, selectedServerId) : null),
    [activeSessionProject, selectedServerId],
  );
  const voiceHotwordServerNamesById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const srv of unifiedServers) {
      if (srv.id && srv.name) {
        map[srv.id] = srv.name;
      }
    }
    return map;
  }, [unifiedServers]);
  useEffect(() => {
    const scope = auth ? { userId: auth.userId, baseUrl: auth.baseUrl } : null;
    setVoiceHotwordsAuthScope(scope);
    setGlobalTaskModeAuthScope(scope);
  }, [auth]);
  useEffect(() => {
    if (!auth || (!hasNativeProPlugin() && !isPcAppStatusTickerSupported())) return;
    const releaseStream = globalTaskModeStore.acquire();
    const current = globalTaskModeStore.getState();
    setGlobalTaskSnapshot({
      allTasks: current.tasks,
      activeTasks: current.tasks.filter((t) => !t.isTerminal),
      brains: current.brains,
      servers: current.servers,
      latestBrainTexts: current.latestBrainTexts,
      stats: current.stats,
    });
    return () => {
      releaseStream();
    };
  }, [auth]);
  useEffect(() => {
    setActiveVoiceHotwordProject(activeVoiceHotwordProjectKey);
  }, [activeVoiceHotwordProjectKey]);
  useEffect(() => {
    return registerOpenVoiceHotwordsSettingsHandler((projectKey) => {
      setSettingsFocusTarget((prev) => ({
        section: 'voice-hotwords',
        projectKey: projectKey ?? null,
        token: (prev?.token ?? 0) + 1,
      }));
      setShowSettingsPage(true);
    });
  }, []);
  const cronJobCount = useCronJobCount({
    enabled: Boolean(nativeReady && auth && selectedServerId),
    serverId: selectedServerId,
    projectName: cronProject,
    ws: wsRef.current,
    connected,
    sharedSessionName: canonicalSharedSessionName,
    sharedScope: Boolean(selectedShareTarget),
  });
  const visibleOpenWindowIdsRef = useRef(visibleOpenWindowIds);
  visibleOpenWindowIdsRef.current = visibleOpenWindowIds;

  const handleQuoteCloudDoc = useCallback((target: CloudDocQuoteTarget) => {
    executeCloudDocQuote({
      target,
      openSubIds: visibleOpenWindowIdsRef.current,
      stack: stackRef.current,
      focusedSubId: focusedSubIdRef.current,
      subSessions: subSessionsRef.current,
      activeSession: activeSessionRef.current,
      isMobile: isMobileRef.current,
      showCloudDocs: showCloudDocsRef.current,
      getInputElement: (sessionName) => inputRefsMap.current.get(sessionName) ?? null,
      getWorkspaceBounds: getDesktopMaximizeBounds,
      bringSubToFront,
      setShowCloudDocs,
      setDesktopCloudDocsMaximized,
      requestCloudDocsGeometry: (geometry) => {
        setCloudDocsGeometryRequest((prev) => ({
          version: (prev?.version ?? 0) + 1,
          geometry,
        }));
      },
      appendComposerText: appendContentEditableTextPreservingNewlines,
      focusComposer: (el) => focusComposerElement(el, { moveCursorToEnd: true }),
      appendPendingPrefill: (sessionName, quoteText) => {
        setPendingPrefills((prev) => ({
          ...prev,
          [sessionName]: mergeCloudDocQuoteText(prev[sessionName] || '', quoteText),
        }));
      },
    });
  }, [bringSubToFront, getDesktopMaximizeBounds]);

  useEffect(() => subscribeCloudDocQuotes(handleQuoteCloudDoc), [handleQuoteCloudDoc]);

  const cloudDocsMainChatContext = useMemo<CloudDocsMainChatContext | null>(() => {
    if (!activeSessionInfo || !selectedServerId) return null;
    return {
      session: activeSessionInfo,
      sessions: quickDelegationSessions,
      subSessions: subSessionsSlim,
      ws: wsRef.current,
      connected,
      serverId: selectedServerId,
      quickData,
      detectedModel: detectedModels.get(activeSessionInfo.name),
    };
  }, [activeSessionInfo, connected, detectedModels, quickData, quickDelegationSessions, selectedServerId, subSessionsSlim]);

  const openShareDialogForServer = useCallback((server: ServerInfo) => {
    setShareDialogTarget({
      serverId: server.id,
      serverLabel: server.name,
      sessionName: '',
      tabLabel: server.name,
      fixedTarget: { kind: 'server', serverId: server.id },
    });
  }, []);

  const openShareDialogForSession = useCallback((session: SessionInfo, subSessionId?: string | null) => {
    if (!selectedServerId) return;
    const sub = subSessionId
      ? visibleSubSessions.find((item) => item.id === subSessionId || item.sessionName === session.name)
      : null;
    const tabLabel = sub
      ? (sub.label?.trim() || sub.sessionName)
      : (session.label?.trim() || session.project || session.name);
    setShareDialogTarget({
      serverId: selectedServerId,
      serverLabel: resolvedSelectedServerName,
      sessionName: sub?.sessionName ?? session.name,
      tabLabel,
      ...(sub ? {
        subSessionId: sub.id,
        subSessionDisplayName: sub.sessionName,
      } : {}),
    });
  }, [resolvedSelectedServerName, selectedServerId, visibleSubSessions]);
  const [subSessionVisualOrderIds, setSubSessionVisualOrderIds] = useState<string[]>([]);
  const handleSubSessionVisualOrderChange = useCallback((ids: string[]) => {
    setSubSessionVisualOrderIds((prev) => {
      if (prev.length === ids.length && prev.every((id, index) => id === ids[index])) return prev;
      return ids;
    });
  }, []);
  const orderedVisibleSubSessions = useMemo(() => {
    const byId = new Map(visibleSubSessions.map((sub) => [sub.id, sub]));
    const seen = new Set<string>();
    const ordered = subSessionVisualOrderIds
      .map((id) => byId.get(id))
      .filter((sub): sub is typeof visibleSubSessions[number] => {
        if (!sub || seen.has(sub.id)) return false;
        seen.add(sub.id);
        return true;
      });
    const remaining = visibleSubSessions.filter((sub) => !seen.has(sub.id));
    if (pinnedSubSessionIds.size > 0 && remaining.length > 1) {
      const pinned = remaining.filter((sub) => pinnedSubSessionIds.has(sub.id) || pinnedSubSessionIds.has(sub.sessionName));
      const unpinned = remaining.filter((sub) => !pinnedSubSessionIds.has(sub.id) && !pinnedSubSessionIds.has(sub.sessionName));
      return [...ordered, ...pinned, ...unpinned];
    }
    return [...ordered, ...remaining];
  }, [subSessionVisualOrderIds, visibleSubSessions, pinnedSubSessionIds]);
  orderedVisibleSubSessionsRef.current = orderedVisibleSubSessions;
  const visibleSubSessionAccentColors = useMemo(
    () => getSubSessionAccentColorMap(orderedVisibleSubSessions),
    [orderedVisibleSubSessions],
  );

  const visiblePinnedPanels = useMemo(() =>
    pinnedPanels.filter((p) => {
      if (!p.id || !p.props) return false;
      if (
        p.type === 'subsession'
        || p.type === LOCAL_WEB_PREVIEW_PANEL_TYPE
        || p.type === SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE
        || p.type === SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE
      ) {
        return isPinnedPanelForServer(p, selectedServerId);
      }
      return true;
    }),
    [isPinnedPanelForServer, pinnedPanels, selectedServerId]
  );

  const renderSidebarPinnedPanels = (onAfterPreview?: () => void) => {
    const sessionsLoading = !sessionsLoaded && Boolean(selectedServerId);
    const isTabShareScope = Boolean(selectedShareTarget && selectedShareTarget.kind !== 'server');
    const cachedSidebarScope = (!isTabShareScope && sessionsLoading && selectedServerId)
      ? lastKnownSidebarScopeByServerRef.current.get(selectedServerId)
      : undefined;
    const sidebarActiveSession = activeSession ?? cachedSidebarScope?.activeSession ?? null;
    const sidebarProjectDir = activeSessionInfo?.projectDir ?? cachedSidebarScope?.projectDir;
    const sharedCtx: PanelRenderContext = {
      ws: wsRef.current,
      connected,
      serverId: selectedServerId ?? '',
      subSessions,
      inputRefsMap,
      onPreviewFile: (request) => {
        handlePreviewFileRequest({ ...request, sourcePreviewLive: false });
        onAfterPreview?.();
      },
      onOpenNodeGroups: openControlledNodes,
      onOpenLocalWebPreview: openLocalWebPreviewFromChat,
      onCloudDocClick: openCloudDocPreview,
      onRemoteDesktopClick: handleOpenRemoteDesktopRef,
      onCollabJump: !selectedShareTarget && !selectedSharedEntryId ? handleCollabJump : undefined,
      onPreviewStateChange: handlePreviewStateChange,
      activeSession: sidebarActiveSession,
      activeProjectDir: sidebarProjectDir,
      sessionsLoading,
      sharedAccessRole: mainSharedAccessRole,
      shareTargetKind: selectedShareTarget?.kind ?? null,
      canManageFileShares: canManageServerFileShares,
      sharedSessionName: canonicalSharedSessionName,
      sessions,
      servers: orderedServers.map((s) => ({ id: s.id, name: s.name })),
      onQuote: (text) => {
        const inputEl = activeSession ? inputRefsMap.current.get(activeSession) : null;
        if (inputEl) {
          const quote = `> ${text.replace(/\n/g, '\n> ')}\n`;
          appendContentEditableTextPreservingNewlines(inputEl, quote);
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              if (inputEl.isConnected) {
                focusComposerElement(inputEl, { moveCaretToEnd: true });
              }
            });
          }
        }
      },
      t: trans,
      onAskAnswer: (sessionName, toolUseId, answer, eventId) => submitAskQuestionAnswer(sessionName, toolUseId, answer, eventId),
      updatePanelProps: updatePinnedPanelProps,
    };
    return visiblePinnedPanels.map((panel) => (
      <SidebarPinnedPanel
        key={panel.id}
        panel={panel}
        height={pinnedPanelHeights[panel.id] ?? 240}
        onUnpin={() => unpinPanel(panel)}
        onResize={(h) => savePinnedPanelHeight(panel.id, h)}
        ctx={sharedCtx}
      />
    ));
  };

  // Remember the last hydrated sidebar scope per owned server so switching back
  // renders cached FileBrowser/RepoPage immediately instead of flashing loading.
  useEffect(() => {
    if (!sessionsLoaded || !selectedServerId || selectedShareTarget) return;
    if (!activeSession || !activeSessionInfo?.projectDir) return;
    lastKnownSidebarScopeByServerRef.current.delete(selectedServerId);
    lastKnownSidebarScopeByServerRef.current.set(selectedServerId, {
      activeSession,
      projectDir: activeSessionInfo.projectDir,
    });
    while (lastKnownSidebarScopeByServerRef.current.size > 20) {
      const oldestKey = lastKnownSidebarScopeByServerRef.current.keys().next().value;
      if (oldestKey === undefined) break;
      lastKnownSidebarScopeByServerRef.current.delete(oldestKey);
    }
  }, [sessionsLoaded, selectedServerId, selectedShareTarget, activeSession, activeSessionInfo?.projectDir]);

  // Auto-pin file browser to sidebar on first session activation.
  // Respects user preference: once they have any pinned panels saved, don't interfere.
  const autoPinnedRef = useRef(false);
  useEffect(() => {
    if (autoPinnedRef.current || !activeSession || !activeSessionInfo?.projectDir) return;
    if (pinnedPanels.length > 0) { autoPinnedRef.current = true; return; } // user already has panels
    autoPinnedRef.current = true;
    pinPanel('filebrowser', { sessionName: activeSession, projectDir: activeSessionInfo.projectDir, serverId: selectedServerId });
    const activeSub = subSessionsSlim.find((s) => s.sessionName === activeSession);
    const activeMain = sessions.find((s) => s.name === activeSession);
    const parentMain = activeSub ? sessions.find((s) => s.name === activeSub.parentSession) : null;
    const cronProject = activeMain?.project ?? parentMain?.project ?? sessions[0]?.project;
    if (cronProject) {
      pinPanel('cronmanager', { sessionName: activeSession, projectName: cronProject, serverId: selectedServerId });
    }
  }, [activeSession, activeSessionInfo?.projectDir, pinnedPanels.length, pinPanel, selectedServerId]);

  // ── Git changes count for file browser badge ───────────────────────────
  // Uses useSharedGitChangesCount — sends lightweight summaryOnly requests when
  // no FileBrowser list consumer is open, and shares/reuses the cache with
  // FileBrowser and SubSessionWindow when paths match.
  const cachedBadgeScope = (!selectedShareTarget && !sessionsLoaded && selectedServerId)
    ? lastKnownSidebarScopeByServerRef.current.get(selectedServerId)
    : undefined;
  const badgeProjectDir = activeSessionInfo?.projectDir ?? cachedBadgeScope?.projectDir ?? null;
  const gitChangesCount = useSharedGitChangesCount(wsRef.current, badgeProjectDir, { serverId: selectedServerId });

  // Nudge the shared cache when the agent finishes a tool call or goes idle,
  // so the badge reflects new/modified files without waiting for the 30s poll.
  // The 5s TTL in the store dedupes bursty events across sessions.
  useEffect(() => {
    const ws = wsRef.current;
    const dir = activeSessionInfo?.projectDir;
    if (!ws || !connected || !dir) return;
    const unsub = ws.onMessage((msg) => {
      if (msg.type !== 'timeline.event') return;
      const evt = (msg as unknown as { event?: { type?: string; payload?: { state?: string } } }).event;
      if (evt?.type === 'tool.result' || (evt?.type === 'session.state' && evt.payload?.state === 'idle')) {
        requestSharedChangesCount(ws, dir, false, undefined, selectedServerIdRef.current);
      }
    });
    return () => { unsub(); };
  }, [activeSessionInfo?.projectDir, connected]);

  // ── Auto-detect repo for active session (with retry) ───────────────────
  // IMPORTANT: This useEffect MUST be before any conditional returns to avoid
  // React hooks ordering violation (hooks cannot be called conditionally).
  useEffect(() => {
    const ws = wsRef.current;
    const isTab = selectedShareTarget && selectedShareTarget.kind !== 'server';
    const rawDir = activeSessionInfo?.projectDir;
    const dir = isTab ? FS_SESSION_ROOT_PATH : rawDir;
    if (!ws || !dir || !connected) return;

    const existing = repoContextsRef.current.get(rawDir ?? dir) ?? (isTab ? repoContextsRef.current.get(FS_SESSION_ROOT_PATH) : undefined);
    // Already detected with a definitive status — no need to re-detect
    const TERMINAL_STATUSES = new Set(['ok', 'no_repo', 'cli_missing', 'cli_outdated', 'unauthorized', 'unknown_platform']);
    // Note: 'cli_error' is NOT terminal — it can be transient (rate limit, path mismatch, etc.)
    if (existing?.context?.status && TERMINAL_STATUSES.has(existing.context.status)) return;

    const sessionName = activeSessionInfo?.name;
    const opts = sessionName ? { sessionName } : undefined;

    // Delay initial detect to avoid browser rate limit on connect (burst of subscribes + timeline requests)
    const initialTimer = setTimeout(() => ws.repoDetect(dir, opts), 3_000);

    // Retry every 15s unless we get a definitive answer
    const interval = setInterval(() => {
      const ctx = repoContextsRef.current.get(rawDir ?? dir) ?? (isTab ? repoContextsRef.current.get(FS_SESSION_ROOT_PATH) : undefined);
      if (ctx?.context?.status && TERMINAL_STATUSES.has(ctx.context.status)) {
        clearInterval(interval);
        return;
      }
      ws.repoDetect(dir, opts);
    }, 15_000);

    return () => { clearTimeout(initialTimer); clearInterval(interval); };
  }, [activeSessionInfo?.name, activeSessionInfo?.projectDir, connected, selectedShareTarget]);

  // Show full-screen connecting indicator while waiting for initial WS + session data.
  // After 8s, show escape buttons so the user is never stuck.
  const [connectTimeout, setConnectTimeout] = useState(false);
  const hasEnteredAppShellRef = useRef(false);
  if (!auth) {
    hasEnteredAppShellRef.current = false;
  }
  const selectedServerInfo = selectedServerId
    ? servers.find((server) => server.id === selectedServerId) ?? null
    : null;
  // A confirmed offline daemon cannot satisfy the initial connection gate.
  // Keep server management (including deletion) available without waiting for WS.
  const selectedServerKnownOffline = serversLoaded && selectedServerInfo !== null && !isServerOnline(selectedServerInfo);
  // Once the app shell has mounted for this session, in-app server switches
  // keep the shell (and ServerIconBar) interactive and show the content-area
  // spinner instead of blanking the whole viewport behind the cold-boot gate.
  const showInitialConnectingGate = initialAuthVerificationPending || (
    !hasEnteredAppShellRef.current
    && !selectedServerKnownOffline
    && !pendingSharedPayload
    && visibleMainSessions.length === 0
    && shouldShowInitialConnectingGate(
      Boolean(auth),
      selectedServerId,
      connected,
      sessionsLoaded,
    )
  );
  if (auth && !showInitialConnectingGate) {
    hasEnteredAppShellRef.current = true;
  }
  const resolvedActiveSessionExists = hasResolvedActiveSession(activeSession, navigableMainSessions);
  const daemonVersionForDisplay = daemonStats?.daemonVersion ?? selectedServerInfo?.daemonVersion ?? null;
  const latestDaemonVersionForDisplay = daemonStats?.latestDaemonVersion ?? selectedServerInfo?.latestDaemonVersion ?? null;
  const daemonUpgradeRequest = selectedServerId
    ? daemonUpgradeRequests[selectedServerId] ?? { phase: 'idle' as const }
    : { phase: 'idle' as const };
  // What a confirmed upgrade will interrupt: the daemon's most recent block
  // receipt for this server (a manual attempt) or, failing that, the reason the
  // automatic trigger is currently waiting on one of the daemon's busy gates.
  const daemonUpgradeConfirmBlocked = {
    reason: daemonUpgradeRequest.phase === 'failed' && daemonUpgradeRequest.blockedReason
      ? daemonUpgradeRequest.blockedReason
      : (daemonStats?.autoUpgrade?.reason && isDaemonUpgradeBusyBlockReason(daemonStats.autoUpgrade.reason)
        ? daemonStats.autoUpgrade.reason
        : null),
    sessionNames: daemonUpgradeRequest.phase === 'failed' ? daemonUpgradeRequest.blockedSessionNames : undefined,
  };
  const busyDaemonSessionCount = sessions.filter((session) => session.state === 'running' || session.state === 'queued').length;
  const daemonBadgeState = getDaemonBadgeState(connected, connecting, daemonOnline, selectedServerInfo);
  const accountScope = buildAccountScope(auth?.baseUrl, auth?.userId);
  const matchingWs = selectedServerId && wsRef.current && (typeof wsRef.current.targetsServer !== 'function' || wsRef.current.targetsServer(selectedServerId))
    ? wsRef.current
    : null;

  useEffect(() => {
    if (!auth || !selectedServerId || connected || !isServerOnline(selectedServerInfo)) return;
    let stopped = false;
    const shouldPulse = () => {
      if (stopped) return false;
      if (!isServerOnline(selectedServerInfo)) return false;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
      return true;
    };
    const pulse = () => {
      if (!shouldPulse()) return;
      const ws = wsRef.current;
      // Do not abort a slow but still bounded ticket/open attempt every 5s.
      // WsClient owns its 30s ticket and 15s open deadlines and retry backoff.
      if (!ws || ws.connectionAttemptInFlight) return;
      ws.reconnectNow(true);
    };
    const initial = setTimeout(pulse, DAEMON_ONLINE_WS_RECOVERY_INITIAL_MS);
    const interval = setInterval(pulse, DAEMON_ONLINE_WS_RECOVERY_INTERVAL_MS);
    return () => {
      stopped = true;
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [
    auth,
    selectedServerId,
    selectedServerInfo,
    connected,
  ]);

  useEffect(() => {
    if (showInitialConnectingGate) {
      const t = setTimeout(() => setConnectTimeout(true), 5000);
      return () => { clearTimeout(t); setConnectTimeout(false); };
    }
    setConnectTimeout(false);
    return undefined;
  }, [showInitialConnectingGate]);

  if (showInitialConnectingGate) {
    const sharedRestoreError = sharedHashRestorePending && initialHashStateRef.current.sharedEntryId
      ? sharedEntriesError
      : null;
    return (
      <div style={{ position: 'fixed', inset: 0, width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#080b10', flexDirection: 'column', gap: 16 }}>
        <div class="spinner" style={{ width: 32, height: 32 }} />
        <div style={{ color: sharedRestoreError ? '#fca5a5' : '#64748b', fontSize: 14 }}>
          {sharedRestoreError ?? (connecting ? trans('common.reconnecting') : trans('common.loading'))}
        </div>
        {(connectTimeout || sharedRestoreError) && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button class="btn" style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }} onClick={handleBackToDashboard}>
              ← Back
            </button>
            <button class="btn" style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }} onClick={() => window.location.reload()}>
              Retry
            </button>
          </div>
        )}
      </div>
    );
  }

  const showSubSessionVerticalRail = !isMobile
    && Boolean(selectedServerId)
    && subSessionDesktopLayout === SUBSESSION_DESKTOP_LAYOUT.VERTICAL
    && subSessionsScopedToServer
    && Boolean(activeScopedSession)
    && visibleSubSessions.length > 0;
  const renderSubSessionVerticalRailHost = (side: SubSessionDesktopDockSide) => (
    showSubSessionVerticalRail
      && subSessionDesktopDockSide === side
      ? (
        <aside
          key={side}
          ref={setSubSessionVerticalRailHost}
          class={`subsession-vertical-rail-host subsession-vertical-rail-host-${side}`}
          data-testid="subsession-vertical-rail-host"
          data-dock-side={side}
          aria-label={trans('subsessionBar.vertical_rail')}
        />
      )
      : null
  );

  const renderTeamDiscussionRailHost = () => (
    !nonDeveloperMode
      && !isMobile
      && selectedServerId
      && visibleTeamDiscussions.length > 0
      && teamDiscussionLayout === TEAM_DISCUSSION_LAYOUT.RIGHT
      ? (
        <aside
          ref={setTeamDiscussionRailHost}
          class="team-discussion-rail-host"
          data-testid="team-discussion-rail-host"
          aria-label={trans('subsessionBar.team_right_rail')}
        />
      )
      : null
  );

  const renderMobileFoldedServerToggle = (group: readonly { id: string }[] = foldedServers) => (
    <FoldedServerToggle
      count={group.length}
      open={mobileFoldedOpen}
      containsActive={group.some((server) => server.id === selectedServerId)}
      onToggle={() => setMobileFoldedOpen((open) => !open)}
    />
  );
  const renderMobileMenuServer = (s: UnifiedServerItem) => (
    <MobileServerMenuItem
      key={s.id}
      server={s}
      presence={getServerPresence(s)}
      active={s.id === selectedServerId}
      pinned={pinnedServerIds.has(s.id)}
      returnHint={showSharedReturnGuide && s.id === sharedReturnServer?.id}
      pushEnabled={effectivePushEnabledServerIdSet.has(s.id)}
      sharedOut={managedSharedServerStateById.get(s.id)}
      onPrewarm={!s.isSharedIn ? () => prewarmServerTimeline(s.id) : undefined}
      onClick={() => { handleUnifiedServerSelect(s); closeMobileServerMenu(); }}
      onContextMenu={(e) => {
        e.preventDefault();
        closeMobileServerMenu();
        openUnifiedServerContextMenu(s, e.clientX, e.clientY);
      }}
    />
  );
  const renderMobileSidebarServer = (s: UnifiedServerItem | ServerInfo) => {
    const inDrawer = 'isSharedIn' in s;
    const presence = getServerPresence(s);
    const online = presence === 'online';
    const presenceColor = online ? '#4ade80' : presence === 'offline' ? '#475569' : '#94a3b8';
    const presenceSymbol = online ? '●' : presence === 'offline' ? '○' : '◌';
    const presenceLabel = online
      ? trans('server.online', { defaultValue: 'Online' })
      : presence === 'offline'
        ? trans('server.offline', { defaultValue: 'Offline' })
        : trans('server.status_unknown', { defaultValue: 'Status unknown' });
    const serverRemark = 'remark' in s ? (s.remark?.trim() || null) : null;
    const serverAccessibleLabel = serverRemark ? `${s.name} — ${serverRemark}` : s.name;
    return (
      <button
        key={s.id}
        class={`server-item${s.id === selectedServerId ? ' active' : ''}${online ? '' : ' offline'}${showSharedReturnGuide && s.id === sharedReturnServer?.id ? ' server-return-hint' : ''}`}
        title={serverAccessibleLabel}
        onPointerDown={() => {
          if (!inDrawer || !s.isSharedIn) prewarmServerTimeline(s.id);
        }}
        onMouseEnter={() => {
          if (!inDrawer || !s.isSharedIn) prewarmServerTimeline(s.id);
        }}
        onFocus={() => {
          if (!inDrawer || !s.isSharedIn) prewarmServerTimeline(s.id);
        }}
        onClick={() => {
          if (inDrawer) {
            handleUnifiedServerSelect(s);
            closeSidebar();
          } else {
            void handleSelectServer(s.id, s.name);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (inDrawer) {
            closeSidebar();
            openUnifiedServerContextMenu(s, e.clientX, e.clientY);
          } else {
            setServerCtxMenu({ server: s, x: e.clientX, y: e.clientY });
          }
        }}
      >
        <span
          class={`server-item-dot server-item-dot-${presence}`}
          style={{ color: presenceColor }}
          title={presenceLabel}
          aria-label={presenceLabel}
        >
          {presenceSymbol}
        </span>
        {pinnedServerIds.has(s.id) && (
          <span
            class="server-item-pin"
            aria-label={trans('session.pinned', { defaultValue: 'Pinned' })}
            title={trans('session.pinned', { defaultValue: 'Pinned' })}
          >
            📌
          </span>
        )}
        <span class="server-item-text">
          <span class="server-item-name">{s.name}</span>
          {serverRemark && (
            <span class="server-item-remark server-remark-subtitle" title={serverRemark}>
              {serverRemark}
            </span>
          )}
        </span>
        {s.accountBadge && (
          <span class="account-origin-badge" data-testid={`mobile-server-account-badge-${s.id}`}>
            {s.accountBadge}
          </span>
        )}
        {inDrawer && (s.isSharedIn ? (
          <SharedStateIndicator variant="shared-in" iconOnly />
        ) : (
          <>
            <PushStatusBadge enabled={effectivePushEnabledServerIdSet.has(s.id)} variant="inline" />
            <SharedStateIndicator state={managedSharedServerStateById.get(s.id) ?? null} iconOnly variant="shared-out" />
          </>
        ))}
      </button>
    );
  };

  const taskModeOnboardingShortcutMac = isMacPlatform();
  const taskModeOnboardingShortcutChord = !isMobile
    ? (resolvedShortcutSlots.toggleTaskMode.primary ?? resolvedShortcutSlots.toggleTaskMode.secondary)
    : null;
  const taskModeOnboardingShortcutKeycaps = taskModeOnboardingShortcutChord
    ? formatShortcutKeycaps(taskModeOnboardingShortcutChord, taskModeOnboardingShortcutMac)
    : [];
  const taskModeOnboardingShortcutLabel = taskModeOnboardingShortcutKeycaps.join(
    taskModeOnboardingShortcutMac ? '' : '+',
  );
  const taskModeOnboardingHintToken = '__IMCODES_TASK_MODE_SHORTCUT__';
  const taskModeOnboardingShortcutTemplate = !isMobile && taskModeOnboardingShortcutKeycaps.length > 0
    ? trans('taskMode.shortcut_hint', { shortcut: taskModeOnboardingHintToken })
    : '';
  const showTaskModeOnboardingHint = Boolean(auth)
    && hasRunningTask
    && !showTaskMode
    && !pinchHintUsed
    && !hasBlockingComposerOverlay
    && (isMobile ? pinchTouchSupported : taskModeOnboardingShortcutKeycaps.length > 0);

  return (
    <ChatMachinePresenceProvider
      scope={accountScope}
      servers={servers}
      onTerminalClick={handleOpenMachineTerminalRef}
      terminalLabel={trans('machine_terminal.open_from_citation')}
    >
    <NodeGroupsNavContext.Provider value={openControlledNodes}>
    <AskQuestionDismissContext.Provider value={askQuestionDismissal}>
    <div
      ref={layoutRef}
      class={`layout${isMobile ? ' layout-mobile' : ''}${isMobile && isExpandedMobile ? ' layout-mobile-expanded' : ''}${mobileRemoteSurfaceActive ? ' layout-mobile-remote-surface-active' : ''}`}
      data-non-developer-mode={nonDeveloperMode ? 'true' : undefined}
      key={selectedServerId ?? ''}
    >
      {/* Desktop flow: the vertical rail is a real root flex child, docked on either side of MainContent. */}
      {!isMobile && (
        <>
          <ServerIconBar
            servers={unifiedServers}
            activeServerId={selectedServerId}
            onSelectServer={handleSelectServer}
            onPrewarmServer={prewarmServerTimeline}
            onOpenSharedEntry={(entry) => void openSharedServerEntryPreferringLast(entry)}
            onServerContextMenu={(server, x, y) => setServerCtxMenu({ server: server as ServerInfo, x, y })}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={handleToggleSidebar}
            onDownloads={() => setShowDownloadsModal(true)}
            onSettings={() => setShowSettingsPage(true)}
            onHome={handleBackToDashboard}
            isAdmin={isAdmin}
            onAdmin={() => setShowAdminPage(true)}
            sharedServerStates={managedSharedServerStateById}
            returnHintServerId={showSharedReturnGuide ? sharedReturnServer?.id : null}
            pinnedServerIds={pinnedServerIds}
            foldedServerIds={foldedServerIds}
            foldedOpen={foldedOpen}
            onToggleFolded={toggleFoldedOpen}
            pushEnabledServerIds={effectivePushEnabledServerIdSet}
          />
          <Sidebar
            collapsed={sidebarCollapsed}
            serverId={selectedServerId}
            pinnedPanels={pinnedPanels}
            onDropPanel={(type, id) => {
              if (type === 'subsession') {
                const sub = subSessions.find(s => s.id === id);
                if (sub) pinPanel('subsession', { sessionName: sub.sessionName, label: sub.label, serverId: selectedServerId }, () => minimizeSubSessionWindow(id));
              }
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '8px 12px 0' }}>
              {hasNativeProPlugin() && (
                <button
                  type="button"
                  class={`btn desktop-pro-settings-btn ${nativeProUnlocked ? 'is-pro-unlocked' : 'is-pro-locked'}`}
                  data-testid="desktop-pro-settings-btn"
                  onClick={() => { void openNativeProSettings(); }}
                  title={trans('settings.pro_extension_manage')}
                  aria-label={trans('settings.pro_extension_manage')}
                >
                  <ProCrownGlyph size={11} />
                  <span>Pro</span>
                </button>
              )}
              <button
                class="btn"
                style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }}
                onClick={() => {
                  setSharedContextManagementProps((prev) => ({ ...prev, serverId: selectedServerId }));
                  setShowSharedContextManagement(true);
                }}
              >
                {trans('sharedContext.management.title')}
              </button>
              {canAccessEnterpriseConsole && (
                <button
                  type="button"
                  class="btn desktop-enterprise-console-btn"
                  data-testid="desktop-enterprise-console-btn"
                  style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }}
                  onClick={() => setShowEnterpriseConsole(true)}
                  title={enterprisePanelTitle}
                >
                  {enterprisePanelLabel}
                </button>
              )}
              {!selectedShareTarget && matchingWs && (
                <button
                  type="button"
                  class="btn desktop-cc-presets-btn"
                  data-testid="desktop-cc-presets-btn"
                  style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }}
                  onClick={openCcPresetManager}
                  title={trans('ccPreset.managerTitle')}
                >
                  {trans('ccPreset.toolbarButton')}
                </button>
              )}
              <div class="controlled-nodes-shortcut-group">
                <button
                  class="btn controlled-nodes-shortcut-main"
                  onClick={openControlledNodes}
                >
                  {trans('controlled_nodes.title')}
                </button>
                <ControlledNodeQuickMenu
                  onOpenRemoteDesktop={openRemoteDesktop}
                  onOpenTerminal={openMachineTerminal}
                  onOpenRemoteDesktopWall={openRemoteDesktopWall}
                  onConnectById={openRemoteDesktopById}
                  onCiteMachine={handleCiteMachineIntoComposer}
                  onCopyDirectLink={handleCopyMachineDirectLink}
                />
              </div>
              {/* Owner: a remote-desktop button right of the AI Desk dropdown on
                  desktop, the same control as the session toolbars. One
                  button only: the login-screen setup stays in the toolbar. */}
              <DaemonRemoteDesktopControl
                compact
                offerLoginScreenSetup={false}
                ws={matchingWs}
                serverId={selectedServerId}
                serverName={selectedServerInfo?.name}
                daemonOnline={daemonOnline}
                accountScope={accountScope}
                onOpen={openRemoteDesktop}
                canSetUp={!selectedShareTarget}
              />
              <button
                class="btn desktop-cloud-docs-marquee-btn"
                data-testid="desktop-cloud-docs-btn"
                onClick={() => setShowCloudDocs((prev) => !prev)}
                title={trans('cloud_docs.title', 'Cloud Docs')}
                aria-label={trans('cloud_docs.title', 'Cloud Docs')}
                aria-pressed={showCloudDocs}
              >
                <CloudDocsGlyphIcon size={17} />
              </button>
              <button
                type="button"
                class={`btn global-task-mode-entry-btn desktop-task-mode-btn${hasTaskModeAttention ? ' is-attention' : ''}`}
                data-testid="desktop-task-mode-btn"
                onClick={() => setShowTaskMode((prev) => !prev)}
                title={trans('taskMode.title', 'Task Mode')}
                aria-label={trans('taskMode.title', 'Task Mode')}
                aria-pressed={showTaskMode}
              >
                <TaskModeGlyphIcon size={16} />
                {taskModeBadgeCount > 0 && (
                  <span class="global-task-mode-badge" data-testid="desktop-task-mode-badge">
                    {taskModeBadgeCount}
                  </span>
                )}
              </button>
              {/* Session-list show/hide toggle — same as the mobile sidebar ⊞ button */}
              <button
                class="btn"
                style={{ background: '#334155', color: mobileHideTabBar ? '#64748b' : 'var(--chrome-accent)', fontSize: 12, marginLeft: 'auto' }}
                onClick={() => setMobileHideTabBar((p) => { const v = !p; localStorage.setItem('mobile_hide_tab_bar', v ? '1' : ''); return v; })}
                title={trans('sidebar.sessionTree', 'Session tree')}
                aria-pressed={!mobileHideTabBar}
              >⊞</button>
            </div>
            <SharedEntriesPanel
              entries={restrictedSharedEntries}
              groupServers={groupParticipantServers}
              activeServerId={hasActiveServerPrivatePolicy ? selectedServerId : null}
              loading={sharedEntriesLoading}
              error={sharedEntriesError}
              openingEntryId={openingSharedEntryId}
              onOpen={(entry) => void handleOpenSharedEntry(entry)}
              onRefresh={() => void refreshSharedEntries()}
              onTogglePrivateDeviceBlock={handleToggleSharedPrivateDeviceBlock}
            />
            {/* Session tree — hidden via the ⊞ list toggle above */}
            {!mobileHideTabBar && <SessionTree
              serverId={selectedServerId}
              sessions={visibleMainSessions}
              subSessions={mergedSubSessions}
              directSharedSubSessions={directSharedSubSessions}
              sharedSubSessionStates={managedSharedSubSessionNavStateById}
              activeSession={activeSession}
              unreadCounts={unreadCounts}
              idleFlashTokens={idleFlashTokens}
              p2pSessionLabels={p2pSessionLabels}
              sessionSummaries={sessionSummaries}
              proUnlocked={nativeProUnlocked}
              nativeProSupported={hasNativeProPlugin()}
              onOpenPro={handleOpenWorkspacePro}
              onSelectSession={(name) => {
                selectMainSessionTab(name);
              }}
              onSelectSubSession={(sub) => {
                selectSubSessionFromTree(sub);
              }}
              onNewSession={canCreateMainSession ? () => setShowNewSession(true) : undefined}
              onNewSubSession={canCreateSubSession ? () => setShowSubDialog(true) : undefined}
            />}

            {/* P2P ring progress — show active P2P runs */}
            {!nonDeveloperMode && discussions.filter((d) => d.state === 'running' || d.state === 'setup').filter((d) => d.id.startsWith('p2p_')).map((d) => (
              <P2pRingProgress
                key={d.id}
                completedRounds={Math.max(0, d.currentRound - 1)}
                totalRounds={d.maxRounds}
                completedHops={d.completedHops}
                totalHops={d.totalHops}
                activeHop={d.activeHop}
                activeRoundHop={d.activeRoundHop}
                status={d.state}
                modeKey={d.modeKey}
                onClick={() => runVersionSensitiveAction(trans('p2p.discussions.title'), () => { setDiscussionInitialId(d.fileId ?? null); setShowDiscussionsPage(true); })}
              />
            ))}

            {/* Pinned panels — server-bound panels filtered by current server; follow-current panels wait until target server hydrates */}
            {renderSidebarPinnedPanels()}
            <div style={{ marginTop: 'auto', padding: '10px 12px 6px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
              <AccountSwitcher
                compact
                accounts={savedAccounts}
                activeUserId={auth?.userId ?? null}
                maxAccounts={maxSavedAccounts}
                switchingUserId={switchingUserId}
                error={accountSwitchError}
                onSwitchAccount={handleSwitchAccount}
                onAddAccount={handleAddAccount}
                onSignOutAccount={handleSignOutAccount}
                onSignOutAll={handleSignOutAll}
              />
            </div>
          </Sidebar>
        </>
      )}

      {/* Sidebar — server list (mobile only; desktop uses ServerIconBar) */}
      <aside class={`sidebar${!isMobile ? ' sidebar-desktop-hidden' : ''}`}>
        <div class="sidebar-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span class="sidebar-brand-group">
            <span>IM.codes</span>
            {hasNativeProPlugin() && (
              <button
                type="button"
                class={`mobile-sidebar-hdr-btn mobile-sidebar-pro-btn ${nativeProUnlocked ? 'is-pro-unlocked' : 'is-pro-locked'}`}
                data-testid="sidebar-pro-settings-btn"
                onClick={() => { void openNativeProSettings(); }}
                title={trans('settings.pro_extension_manage')}
                aria-label={trans('settings.pro_extension_manage')}
              >
                <ProCrownGlyph size={10} />
                <span>Pro</span>
              </button>
            )}
          </span>
          <span class="sidebar-header-actions" style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            {isAdmin && (
              <button
                onClick={() => setShowAdminPage(true)}
                title="Admin"
                style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '14px', padding: '2px 4px', color: '#94a3b8' }}
              >&#x1f6e1;</button>
            )}
            <button
              onClick={() => setShowSettingsPage(true)}
              title="Settings"
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '14px', padding: '2px 4px', color: '#94a3b8' }}
            >&#x2699;</button>
          </span>
        </div>
        <div class="server-list">
          {unfoldedSidebarServers.map(renderMobileSidebarServer)}
          {renderMobileFoldedServerToggle(foldedSidebarServers)}
          {mobileFoldedOpen && foldedSidebarServers.map(renderMobileSidebarServer)}
          {servers.length === 0 && (
            <div style={{ padding: '12px 16px', fontSize: 12, color: '#475569' }}>No devices</div>
          )}
        </div>
        <div style={{ flex: 1 }} />
        {selectedServerInfo && (connected || daemonStats || daemonVersionForDisplay) && (
          <div class="sidebar-stats">
            <DaemonStatusCard
              currentVersion={daemonVersionForDisplay}
              latestVersion={latestDaemonVersionForDisplay}
              online={connected && daemonOnline}
              busySessions={busyDaemonSessionCount}
              upgrading={Boolean(daemonUpgrading)}
              requestState={daemonUpgradeRequest}
              autoUpgrade={daemonStats?.autoUpgrade ?? null}
              onUpgrade={() => handleUpgradeDaemon(selectedServerInfo)}
            />
            {daemonVersionForDisplay && (
              <div class="sidebar-stats-row">
                {/* Tooltip surfaces the full version (incl. dev counter) for support. */}
                <span style={{ color: '#94a3b8' }} title={`Daemon v${daemonVersionForDisplay}`}>
                  Daemon v{formatDaemonVersionShort(daemonVersionForDisplay)}
                </span>
                {daemonUpgrading && (
                  <span class="daemon-upgrading-badge" title={daemonUpgradingLabel(daemonUpgrading, trans, formatDaemonVersionShort)}>
                    <span class="daemon-upgrading-spinner" aria-hidden="true">⟳</span>
                    {daemonUpgradingLabel(daemonUpgrading, trans, formatDaemonVersionShort)}
                  </span>
                )}
              </div>
            )}
            {daemonStats && (
              <div class="sidebar-stats-row">
                <span style={{ color: { danger: '#f87171', warn: '#fbbf24', ok: '#4ade80', unknown: '#94a3b8' }[cpuSeverity(daemonStats.cpu) ?? 'unknown'] }}>
                  CPU {formatCpuPercent(daemonStats.cpu)}
                </span>
                <span style={{ color: '#a78bfa' }}>
                  Load {formatStatNumber(daemonStats.load1)}
                </span>
              </div>
            )}
            {daemonStats && (
              <div class="sidebar-stats-row">
                <span style={{ color: '#60a5fa' }}>
                  Mem {formatMemoryCompact(daemonStats.memUsed)}/{formatMemoryCompact(daemonStats.memTotal)}
                </span>
                {isDaemonMainLoopBusy(daemonStats) && (
                  <span style={{ color: '#fb923c' }} title="Main daemon event loop is busy">
                    Busy {Math.round(daemonStats.mainEventLoopBlockedMs ?? daemonStats.mainEventLoopLagMs ?? 0)}ms
                  </span>
                )}
                <span style={{ color: '#94a3b8' }}>
                  {formatDaemonUptime(daemonStats.uptime)}
                </span>
              </div>
            )}
          </div>
        )}
        <div style={{ padding: '12px 16px', borderTop: '1px solid #334155' }}>
          <div style={{ fontSize: 10, color: '#475569', marginBottom: 8, textAlign: 'center' }}>
            {(() => { try { const d = new Date(__BUILD_TIME__); return `Build: ${d.getMonth()+1}/${d.getDate()} ${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}`; } catch { return ''; } })()}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
            <LanguageSwitcher /><VoiceLanguageSwitcher /><R2RelayToggle />
          </div>
          <div style={{ marginBottom: 8 }}>
            <AccountSwitcher
              compact
              accounts={savedAccounts}
              activeUserId={auth?.userId ?? null}
              maxAccounts={maxSavedAccounts}
              switchingUserId={switchingUserId}
              error={accountSwitchError}
              onSwitchAccount={handleSwitchAccount}
              onAddAccount={handleAddAccount}
              onSignOutAccount={handleSignOutAccount}
              onSignOutAll={handleSignOutAll}
            />
          </div>
          <button class="btn btn-secondary" style={{ width: '100%', fontSize: 11 }} onClick={handleLogout}>
            Log Out
          </button>
        </div>
      </aside>

      {renderSubSessionVerticalRailHost(SUBSESSION_DESKTOP_DOCK_SIDE.LEFT)}

      {/* Main */}
      <main class="main">
        <PcAppUpdateBanner onOpenDownloads={() => setShowDownloadsModal(true)} />
        <AndroidUpdateBanner onOpenDownloads={() => setShowDownloadsModal(true)} />
        {!selectedServerId && !manualDashboard && (!serversLoaded || autoEnteringRecent || servers.length > 0) ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', flexDirection: 'column', gap: 12 }}>
            <div class="spinner" />
            <div>{trans('common.loading')}</div>
          </div>
        ) : !selectedServerId ? (
          <div style={{ position: 'relative', flex: 1, minHeight: 0, overflowY: 'auto' }}>
            {isMobile && (
              <button
                type="button"
                class="mobile-dashboard-menu-button"
                aria-label={trans('sidebar.expand')}
                aria-expanded={mobileSidebarOpen}
                onClick={toggleMobileSidebar}
              >≡</button>
            )}
            <Suspense fallback={<div style={{ textAlign: 'center', padding: 48, color: '#64748b' }}>Loading...</div>}>
              <DashboardPage
                servers={orderedServers}
                onSelectServer={handleSelectServer}
                onDeleteServer={(server) => setDeleteTarget(server)}
                onUpdateServerRemark={confirmUpdateServerRemark}
                onLogout={handleLogout}
                onOpenUsageSummary={() => setShowUsageSummaryPage(true)}
                onServersLoaded={applyServerInventory}
                sharedEntries={restrictedSharedEntries}
                sharedEntriesLoading={sharedEntriesLoading}
                sharedEntriesLoaded={sharedEntriesLoaded}
                sharedEntriesError={sharedEntriesError}
                openingSharedEntryId={openingSharedEntryId}
                onOpenSharedEntry={(entry) => void handleOpenSharedEntry(entry)}
                onRefreshSharedEntries={() => void refreshSharedEntries()}
                onTogglePrivateDeviceBlock={handleToggleSharedPrivateDeviceBlock}
                proUnlocked={nativeProUnlocked}
                nativeProSupported={hasNativeProPlugin()}
              />
            </Suspense>
          </div>
        ) : (
          <>
            {/* Mobile-only server switcher */}
            <div class={`mobile-server-bar${showSharedReturnGuide && sharedReturnServer && selectedShareTarget ? ' has-shared-return' : ''}`}>
              <button class="mobile-sidebar-toggle" aria-expanded={mobileSidebarOpen} onClick={toggleMobileSidebar}>≡</button>
              <div class="mobile-server-switcher-wrap">
                <button
                  type="button"
                  class={`mobile-server-btn${showSharedReturnGuide && sharedReturnServer && selectedShareTarget ? ' mobile-server-btn-return-hint' : ''}`}
                  aria-expanded={showMobileServerMenu}
                  aria-haspopup="menu"
                  onClick={toggleMobileServerMenu}
                  title={resolvedSelectedServerName ?? 'Server'}
                >
                  <span class="mobile-server-btn-icon" aria-hidden="true">☁</span>
                  <span class="mobile-server-btn-name">{resolvedSelectedServerName ?? 'Server'}</span>
                  {selectedServerIsSharedIn ? (
                    <SharedStateIndicator variant="shared-in" iconOnly />
                  ) : (
                    <SharedStateIndicator state={selectedServerSharedOutState} iconOnly variant="shared-out" />
                  )}
                  <ServerLatencyIndicator
                    connected={connected}
                    latencyMs={latencyMs}
                    className="mobile-server-latency"
                  />
                  <span class="mobile-server-btn-chevron" aria-hidden="true">▾</span>
                </button>
                {showMobileServerMenu && (
                  <>
                  <MobileServerMenu footer={<><LanguageSwitcher /><VoiceLanguageSwitcher /><R2RelayToggle /></>}>
                    <MobileServerMenuToolbar
                      onHome={() => {
                        closeMobileServerMenu();
                        handleBackToDashboard();
                      }}
                      onChangeServer={() => {
                        closeMobileServerMenu();
                        handleChangeServer();
                      }}
                      onOpenControlledNodes={() => {
                        closeMobileServerMenu();
                        openControlledNodes();
                      }}
                      onScanQr={() => {
                        closeMobileServerMenu();
                        setShowQrScanner(true);
                      }}
                      activeTab={mobileServerMenuTab}
                      onTabChange={(tab) => {
                        setMobileServerMenuTab(tab);
                        setMobileFoldedOpen(false);
                      }}
                    />
                    {mobileServerMenuTab === 'remote' ? (
                      <MobileRemoteDesktopMenuList
                        onSelect={(machine) => {
                          closeMobileServerMenu();
                          openRemoteDesktop(machine);
                        }}
                        onOpenTerminal={(machine) => {
                          closeMobileServerMenu();
                          openMachineTerminal(machine);
                        }}
                      />
                    ) : (
                      <>
                        {unfoldedServers.map(renderMobileMenuServer)}
                        {renderMobileFoldedServerToggle()}
                        {mobileFoldedOpen && foldedServers.length > 0 && (
                          <div class="mobile-server-menu-folded">
                            {foldedServers.map(renderMobileMenuServer)}
                          </div>
                        )}
                        {(restrictedSharedEntries.length > 0 || hasActiveServerPrivatePolicy || sharedEntriesError !== null) && (
                          <MobileSharedEntriesMenu
                            entries={restrictedSharedEntries}
                            groupServers={groupParticipantServers}
                            activeServerId={hasActiveServerPrivatePolicy ? selectedServerId : null}
                            loading={sharedEntriesLoading}
                            error={sharedEntriesError}
                            openingEntryId={openingSharedEntryId}
                            onOpen={(entry) => {
                              void handleOpenSharedEntry(entry);
                              closeMobileServerMenu();
                            }}
                            onRefresh={() => void refreshSharedEntries()}
                            onTogglePrivateDeviceBlock={handleToggleSharedPrivateDeviceBlock}
                          />
                        )}
                      </>
                    )}
                  </MobileServerMenu>
                  </>
                )}
              </div>
              {showSharedReturnGuide && sharedReturnServer && selectedShareTarget && (
                <button
                  type="button"
                  class="mobile-shared-return-btn"
                  data-testid="shared-return-quick-btn"
                  aria-label={trans('share.sharedWithMe.guideReturn', { server: sharedReturnServer.name })}
                  title={trans('share.sharedWithMe.guideReturn', { server: sharedReturnServer.name })}
                  onClick={() => void handleSelectServer(sharedReturnServer.id, sharedReturnServer.name)}
                >
                  ←
                </button>
              )}
              {hasNativeProPlugin() && (
                <ProPrestigeButton
                  proUnlocked={nativeProUnlocked}
                  iconOnly
                  size={12}
                  className="mobile-topbar-pro-btn"
                  testId="mobile-topbar-pro-btn"
                  title={nativeProUnlocked ? trans('settings.pro_extension_manage') : trans('pro.workspace_guide_hint', 'Unlock IM.codes Pro for AI workspace summaries & golden voice robot')}
                  ariaLabel={nativeProUnlocked ? trans('settings.pro_extension_manage') : trans('pro.try_pro', 'Try Pro')}
                  onClick={() => {
                    if (nativeProUnlocked) void openNativeProSettings();
                    else void openNativeProPaywall('mobile_topbar');
                  }}
                />
              )}
              <div class="mobile-server-actions">
                {/* Left of the file-manager button, on purpose: remote-desktop
                    launch/enable + quick-node dropdown are the first actions in this row. */}
                <div class="mobile-remote-desktop-group" data-testid="mobile-remote-desktop-group">
                  <DaemonRemoteDesktopControl
                    compact
                    offerLoginScreenSetup={false}
                    ws={matchingWs}
                    serverId={selectedServerId}
                    serverName={selectedServerInfo?.name}
                    daemonOnline={daemonOnline}
                    accountScope={accountScope}
                    onOpen={openRemoteDesktop}
                    canSetUp={!selectedShareTarget}
                  />
                  <ControlledNodeQuickMenu
                    onOpenRemoteDesktop={openRemoteDesktop}
                    onOpenTerminal={openMachineTerminal}
                    onOpenRemoteDesktopWall={openRemoteDesktopWall}
                    onConnectById={openRemoteDesktopById}
                    onCiteMachine={handleCiteMachineIntoComposer}
                    allowStandaloneWindow={false}
                  />
                </div>
                {activeSession && (
                  <button
                    class="view-toggle"
                    title="Files"
                    onClick={() => {
                      if (showMobileFileBrowser) setShowMobileFileBrowser(false);
                      else runVersionSensitiveAction(trans('picker.files'), () => setShowMobileFileBrowser(true));
                    }}
                    style={{ position: 'relative' }}
                  >
                    📁
                    {gitChangesCount > 0 && <span class="file-badge">{gitChangesCount}</span>}
                  </button>
                )}
                <button class="view-toggle" title={trans('localWebPreview.title')} onClick={() => setShowDesktopLocalWebPreview((o) => !o)} style={{ position: 'relative' }}>
                  🌐
                </button>
                <button
                  type="button"
                  class={`view-toggle global-task-mode-entry-btn mobile-task-mode-btn${hasTaskModeAttention ? ' is-attention' : ''}`}
                  data-testid="mobile-task-mode-btn"
                  title={trans('taskMode.title', 'Task Mode')}
                  aria-label={trans('taskMode.title', 'Task Mode')}
                  onClick={() => setShowTaskMode((prev) => !prev)}
                  aria-pressed={showTaskMode}
                >
                  <TaskModeGlyphIcon size={16} />
                  {taskModeBadgeCount > 0 && (
                    <span class="global-task-mode-badge" data-testid="mobile-task-mode-badge">
                      {taskModeBadgeCount}
                    </span>
                  )}
                </button>
                <button
                  class="view-toggle mobile-cloud-docs-marquee-btn"
                  data-testid="mobile-cloud-docs-btn"
                  title={trans('cloud_docs.title', 'Cloud Docs')}
                  aria-label={trans('cloud_docs.title', 'Cloud Docs')}
                  onClick={() => setShowCloudDocs((prev) => !prev)}
                  aria-pressed={showCloudDocs}
                >
                  <CloudDocsGlyphIcon size={17} />
                </button>
                {!isTransportSession && (
                  <button class="view-toggle" data-onboarding="view-toggle" onClick={toggleViewMode}>
                    {viewMode === 'chat' ? '⌨' : '💬'}
                  </button>
                )}
              </div>
            </div>
            {showMobileServerMenu && <div class="mobile-server-backdrop" onClick={closeMobileServerMenu} />}

            <SessionTabs
              sessions={visibleMainSessions}
              activeSession={activeSession}
              connected={connected}
              latencyMs={latencyMs}
              idleAlerts={idleAlerts}
              p2pSessionLabels={p2pSessionLabels}
              onAlertDismiss={(name) => dismissIdleAlerts([name])}
              onSelect={selectMainSessionTab}
              onNewSession={canCreateMainSession ? () => setShowNewSession(true) : undefined}
              onStopProject={handleStopProject}
              canStopProject={!selectedShareTarget || isSharedServerParticipant}
              onRestartProject={handleRestartProject}
              onOpenSessionSettings={(session) => setSettingsTarget({
                sessionName: session.name,
                sessionInstanceId: session.sessionInstanceId,
                runtimeEpoch: session.runtimeEpoch,
                activeModel: session.activeModel,
                requestedModel: session.requestedModel,
                modelDisplay: session.modelDisplay,
                providerId: session.providerId,
                label: session.label || '',
                description: session.description || '',
                cwd: session.projectDir || '',
                type: session.agentType || '',
                parentSession: null,
                transportConfig: session.transportConfig ?? null,
                supervisionMode: session.supervisionMode ?? null,
                canControlAutomaticSupervision: canSharedActorControlSession(session.sharedState)
                  && canSessionRoleOwnAutomaticSupervision(session.role),
                ...(nonDeveloperMode ? { openIntent: { surface: 'session' as const } } : {}),
              })}
              onCloneSession={(session) => setCloneSessionTarget(session)}
              canCloneSession={(_session) => !selectedShareTarget || isSharedServerParticipant}
              onShareSession={selectedShareTarget ? undefined : openShareDialogForSession}
              renameRequest={renameRequest}
              onRenameHandled={() => setRenameRequest(null)}
              onRenameSession={handleRenameSession}
              sessionsLoaded={sessionsLoaded}
              pinned={pinnedTabs}
              setPinnedArr={setPinnedTabsArr}
              tabOrder={tabOrder}
              setTabOrder={setTabOrder}
              tabOrderHydrated={tabOrderHydrated}
            />

            <div
              ref={desktopWorkspaceBoundsRef}
              data-testid="desktop-workspace-bounds"
              style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative', overflow: 'hidden' }}
            >
            {/* Desktop local preview shortcut — available even before a session is active */}
            {!isMobile && selectedServerId && !resolvedActiveSessionExists && (
              <div class="desktop-view-toggle">
                <ServerLatencyIndicator
                  connected={connected}
                  latencyMs={latencyMs}
                  className="desktop-server-latency"
                />
                <button
                  class="view-toggle"
                  title={trans('localWebPreview.title')}
                  onClick={() => setShowDesktopLocalWebPreview((o) => !o)}
                  style={{ position: 'relative' }}
                >
                  🌐
                </button>
                <DaemonRemoteDesktopControl
                  compact
                  ws={matchingWs}
                  serverId={selectedServerId}
                  serverName={selectedServerInfo?.name}
                  daemonOnline={daemonOnline}
                  accountScope={accountScope}
                  onOpen={openRemoteDesktop}
                  canSetUp={!selectedShareTarget}
                />
              </div>
            )}

            {/* Desktop view mode toggle — mobile uses the one in mobile-server-bar */}
            {!isMobile && resolvedActiveSessionExists && (
              <div class="desktop-view-toggle">
                <ServerLatencyIndicator
                  connected={connected}
                  latencyMs={latencyMs}
                  className="desktop-server-latency"
                />
                {/* Left of the file-manager button, on purpose: remote-desktop
                    launch/enable is the first action in this row. */}
                <DaemonRemoteDesktopControl
                  compact
                  ws={matchingWs}
                  serverId={selectedServerId}
                  serverName={selectedServerInfo?.name}
                  daemonOnline={daemonOnline}
                  accountScope={accountScope}
                  onOpen={openRemoteDesktop}
                  canSetUp={!selectedShareTarget}
                />
                <button
                  class="view-toggle"
                  title={trans('picker.files')}
                  onClick={() => {
                    if (showDesktopFileBrowser) setShowDesktopFileBrowser(false);
                    else runVersionSensitiveAction(trans('picker.files'), () => setShowDesktopFileBrowser(true));
                  }}
                  style={{ position: 'relative' }}
                >
                  📁
                  {gitChangesCount > 0 && <span class="file-badge">{gitChangesCount}</span>}
                </button>
                <button
                  class="view-toggle"
                  title={trans('localWebPreview.title')}
                  onClick={() => setShowDesktopLocalWebPreview((o) => !o)}
                  style={{ position: 'relative' }}
                >
                  🌐
                </button>
                <DesktopWindowMaximizeButton
                  class="view-toggle desktop-main-maximize-toggle"
                  data-testid="main-session-maximize-toggle"
                  maximized={subSessionBarCollapsed}
                  onClick={() => setSubSessionBarCollapsed((collapsed) => !collapsed)}
                />
                {!isTransportSession && (
                  <button class="view-toggle" data-onboarding="view-toggle" onClick={toggleViewMode}>
                    {viewMode === 'chat' ? '⌨ Terminal' : '💬 Chat'}
                  </button>
                )}
              </div>
            )}

            <div class="supervision-task-console-workspace">
              <div class="supervision-task-console-primary">
              {/* Session panes: visible brain sessions stay mounted; worker sessions remain addressable but hidden from main windows. */}
              {visibleMainSessions.map((s) => {
                const isMainSessionAuthorizedForPane = !selectedShareTarget
                  || selectedShareTarget.kind === 'server'
                  || (selectedShareTarget.kind === 'main' && selectedShareTarget.sessionName === s.name);
                const paneSession: SessionInfo = isMainSessionAuthorizedForPane
                  ? s
                  : {
                      ...s,
                      sharedState: {
                        targetKind: selectedShareTarget.kind,
                        effectiveRole: 'viewer',
                        status: s.sharedState?.status ?? 'active',
                        scopeLabel: s.sharedState?.scopeLabel ?? null,
                        activeDispatchId: null,
                      },
                    };
                return (
              <ErrorBoundary key={`eb-${selectedServerId ?? ''}:${s.name}`}>
              <SessionPane
                key={`${selectedServerId ?? ''}:${s.name}`}
                serverId={selectedServerId ?? ''}
                serverName={selectedServerInfo?.name}
                onOpenRemoteDesktop={openRemoteDesktop}
                onPendingQuestion={surfaceAskQuestionFromHistory}
                onReconcilePendingQuestions={reconcilePendingQuestionsFromHistory}
                onAskAnswer={(toolUseId, answer, eventId) => submitAskQuestionAnswer(s.name, toolUseId, answer, eventId)}
                session={paneSession}
                canManageFileShares={canManageServerFileShares && !isShareScopedState(s.sharedState)}
                sessions={quickDelegationSessions}
                subSessions={subSessionsSlim}
                ws={wsRef.current}
                connected={connected}
                isActive={!showTaskMode && s.name === activeSession}
                keyboardActive={!showTaskMode && s.name === activeSession && openSubIds.size === 0}
                viewMode={(viewModes[s.name] ?? defaultViewMode) as ViewMode}
                quickData={quickData}
                detectedModel={detectedModels.get(s.name)}
                onFitFn={(fn) => { termFitFnsRef.current.set(s.name, fn); }}
                onScrollBottomFn={(fn) => { termScrollFnsRef.current.set(s.name, fn); }}
                onFocusFn={(fn) => { termFocusFnsRef.current.set(s.name, fn); }}
                onChatScrollFn={(fn) => {
                  chatScrollFnsRef.current.set(s.name, fn);
                  if (pendingChatScrollSessionRef.current === s.name) {
                    runRegisteredMainChatScroll(s.name, fn, true);
                  }
                }}
                onInputRef={(el) => registerComposerInputRef(s.name, el)}
                onDiff={(apply) => registerDiffApplyer(s.name, apply)}
                onHistory={(apply) => registerHistoryApplyer(s.name, apply)}
                onStopProject={handleStopProject}
                onErrorToast={showErrorToast}
                onRestart={() => handleRestartProject(s.project)}
                onRenameSession={() => setRenameRequest(s.name)}
                onSettings={(openIntent) => setSettingsTarget({ sessionName: s.name, sessionInstanceId: s.sessionInstanceId, runtimeEpoch: s.runtimeEpoch, activeModel: s.activeModel, requestedModel: s.requestedModel, modelDisplay: s.modelDisplay, providerId: s.providerId, label: s.label || '', description: s.description || '', cwd: s.projectDir || '', type: s.agentType || '', parentSession: null, transportConfig: s.transportConfig ?? null, supervisionMode: s.supervisionMode ?? null, openIntent, canControlAutomaticSupervision: canSharedActorControlSession(s.sharedState) && canSessionRoleOwnAutomaticSupervision(s.role) })}
                onShareSession={selectedShareTarget ? undefined : openShareDialogForSession}
                sessionPinned={pinnedTabs.has(s.name)}
                stopBlockedByPinned={sessions.some((session) => session.project === s.project && pinnedTabs.has(session.name))}
                onToggleSessionPin={togglePinnedTab}
                onViewRepo={() => {
                  setActiveSession(s.name);
                  openRepoPage({ sessionId: s.name, projectDir: s.projectDir, initialTab: 'branches' });
                }}
                onTransportConfigSaved={(transportConfig) => {
                  setSessions((prev) => prev.map((session) => (
                    session.name === s.name ? { ...session, transportConfig } : session
                  )));
                }}
                getLatestSession={() => sessionsRef.current.find((session) => session.name === s.name) ?? s}
                onSessionSwitchCommit={(sessionName, baseline, applied) => {
                  pendingQuickSwitchCommitsRef.current.set(sessionName, { baseline, applied });
                }}
                onSessionSaved={(fields) => {
                  const switchGuard = pendingQuickSwitchCommitsRef.current.get(s.name) ?? null;
                  if (switchGuard) pendingQuickSwitchCommitsRef.current.delete(s.name);
                  setPendingDaemonModelSwitches((prev) => {
                    if (!prev.has(s.name)) return prev;
                    const next = new Map(prev);
                    next.delete(s.name);
                    return next;
                  });
                  setSessions((prev) => prev.map((session) => {
                    if (session.name !== s.name) return session;
                    if (switchGuard && isSessionSwitchSupersededBySync(session, switchGuard.baseline, switchGuard.applied)) {
                      return session;
                    }
                    const updated = { ...session };
                    if (fields.type !== undefined) {
                      updated.agentType = fields.type;
                      updated.runtimeType = getSessionRuntimeType(fields.type);
                      if (fields.type !== session.agentType) delete updated.qwenModel;
                    }
                    if (switchGuard?.applied?.runtimeEpoch !== undefined) {
                      updated.runtimeEpoch = switchGuard.applied.runtimeEpoch ?? undefined;
                    }
                    if (fields.ccPreset === null) delete updated.ccPreset;
                    else if (fields.ccPreset !== undefined) updated.ccPreset = fields.ccPreset;
                    if (fields.requestedModel === null) delete updated.requestedModel;
                    else if (fields.requestedModel !== undefined) updated.requestedModel = fields.requestedModel;
                    if (fields.activeModel === null) delete updated.activeModel;
                    else if (fields.activeModel !== undefined) updated.activeModel = fields.activeModel;
                    if (fields.modelDisplay === null) delete updated.modelDisplay;
                    else if (fields.modelDisplay !== undefined) updated.modelDisplay = fields.modelDisplay;
                    return updated;
                  }));
                }}
                onOpenCcPresetManager={!selectedShareTarget && matchingWs ? openCcPresetManager : undefined}
                onPreviewFile={(request) => handlePreviewFileRequest({ ...request, sourcePreviewLive: false })}
                onOpenLocalWebPreview={openLocalWebPreviewFromChat}
                onCloudDocClick={openCloudDocPreview}
                onRemoteDesktopClick={handleOpenRemoteDesktopRef}
                onCollabJump={!selectedShareTarget && !selectedSharedEntryId ? handleCollabJump : undefined}
                onAfterAction={focusTerminal}
                mobileFileBrowserOpen={s.name === activeSession ? showMobileFileBrowser : false}
                onMobileFileBrowserClose={() => setShowMobileFileBrowser(false)}
                onOpenNodeGroups={openControlledNodes}
                pendingPrefillText={pendingPrefills[s.name] ?? null}
                onPendingPrefillApplied={() => setPendingPrefills((prev) => {
                  if (!(s.name in prev)) return prev;
                  const next = { ...prev };
                  delete next[s.name];
                  return next;
                })}
                pendingTaskQuote={matchesPendingTaskQuoteTarget(pendingTaskQuote, selectedServerId, s.name)
                  ? { quote: pendingTaskQuote!.quote, nonce: pendingTaskQuote!.nonce }
                  : null}
                onPendingTaskQuoteConsumed={consumePendingTaskQuote}
                pendingVoiceOpenNonce={(!hasBlockingComposerOverlay && s.name === activeSession)
                  ? matchesPendingProVoiceTarget(
                    selectedServerId,
                    s.name,
                    openSubIds.size === 0 || (!isMobile && (!focusedSubId || !openSubIds.has(focusedSubId))),
                  )
                  : null}
                onPendingVoiceOpenConsumed={consumePendingProVoice}
                pendingCollapseOverlay={matchesPendingTaskPanelCollapse(
                  pendingTaskPanelCollapse,
                  selectedServerId,
                  s.name,
                ) ? pendingTaskPanelCollapse : null}
                onPendingCollapseConsumed={consumePendingTaskPanelCollapse}
                pendingSharedUpload={
                  pendingSharedUpload
                  && pendingSharedUpload.serverId === selectedServerId
                  && pendingSharedUpload.sessionName === s.name
                    ? pendingSharedUpload
                    : null
                }
                onPendingSharedUploadConsumed={handlePendingSharedUploadConsumed}
                onVersionSensitiveAction={runVersionSensitiveAction}
              />
              </ErrorBoundary>
                );
              })}

              {!resolvedActiveSessionExists && !sessionsLoaded && (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', flexDirection: 'column', gap: 12 }}>
                <div class="spinner" />
                <div>{connected ? 'Waiting for daemon...' : 'Connecting...'}</div>
              </div>
              )}
              {!resolvedActiveSessionExists && sessionsLoaded && (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 32 }}>⌨</div>
                <div>Select a session or start a new one</div>
                {canCreateMainSession && (
                  <button class="btn btn-primary" onClick={() => setShowNewSession(true)}>
                    + New Session
                  </button>
                )}
              </div>
              )}
              </div>
              {auth?.userId && selectedServerId && activeSessionInfo && (
                <SupervisionTaskPairSnapshotBridge
                  ws={wsRef.current}
                  connected={connected && daemonOnline}
                  userId={auth.userId}
                  serverId={selectedServerId}
                  projectName={activeSessionInfo.project}
                  coordinatorSessionName={activeSessionInfo.name}
                />
              )}
              {!nonDeveloperMode && showSupervisionTaskConsole && canViewTaskConsole && activeSessionInfo && (
                <SupervisionTaskConsole
                  key={`${auth.userId}:${selectedServerId}:${activeSessionInfo.project}:${activeSessionInfo.name}`}
                  ws={wsRef.current}
                  connected={connected && daemonOnline}
                  userId={auth.userId}
                  serverId={selectedServerId!}
                  projectName={activeSessionInfo.project}
                  coordinatorSessionName={activeSessionInfo.name}
                  mobile={isMobile}
                  readOnly={mainSharedAccessRole === 'viewer'}
                  onClose={closeSupervisionTaskConsole}
                  onNavigateSession={(sessionName) => {
                    navigateToSession(sessionName);
                    if (isMobile) closeSupervisionTaskConsole();
                  }}
                />
              )}
            </div>

            {/* Desktop floating file browser */}
            {!isMobile && showDesktopFileBrowser && wsRef.current && activeSessionInfo && (
              <FloatingPanel
                id="filebrowser"
                title={`📁 ${trans('picker.files')}`}
                onClose={() => setShowDesktopFileBrowser(false)}
                onPin={() => pinPanel('filebrowser', { sessionName: activeSession, projectDir: activeSessionInfo?.projectDir, serverId: selectedServerId }, () => setShowDesktopFileBrowser(false))}
                pinTooltip={trans('sidebar.pin_to_sidebar')}
                defaultW={420}
                defaultH={500}
                zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.fileBrowser, 5020)}
                onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.fileBrowser)}
                enableMaximize
                isMaximized={desktopFileBrowserMaximized}
                onToggleMaximized={() => {
                  setDesktopFileBrowserMaximized((prev) => !prev);
                  bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.fileBrowser);
                }}
                getMaximizeBounds={getDesktopMaximizeBounds}
                desktopLayoutCapable={desktopLayoutCapable}
              >
                <FileBrowser
                  ws={wsRef.current}
                  serverId={selectedServerId}
                  sessionName={activeSession ?? undefined}
                  scopeToSessionRoot={isTabShare}
                  readOnly={mainSharedAccessRole === 'viewer'}
                  canShare={canManageServerFileShares}
                  mode="file-multi"
                  layout="panel"
                  initialPath={activeSessionInfo.projectDir ?? '~'}
                  changesRootPath={activeSessionInfo.projectDir ?? undefined}
                  hideFooter={false}
                  onConfirm={(paths) => {
                    const cwd = activeSessionInfo.projectDir;
                    const rel = cwd
                      ? paths.map((p) => '@' + (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p) + ' ')
                      : paths.map((p) => '@' + p + ' ');
                    const inputEl = activeSession ? inputRefsMap.current.get(activeSession) : null;
                    if (inputEl) {
                      appendContentEditableTextPreservingNewlines(inputEl, rel.join(''));
                    }
                  }}
                  onClose={() => setShowDesktopFileBrowser(false)}
                  onOpenNodeGroups={openControlledNodes}
                />
              </FloatingPanel>
            )}

            {/* Desktop floating local web preview */}
            {showDesktopLocalWebPreview && selectedServerId && (
              <FloatingPanel
                id={`local-web-preview-${selectedServerId}`}
                title={trans('localWebPreview.title')}
                onClose={() => setShowDesktopLocalWebPreview(false)}
                onPin={
                  localWebPreviewPort.trim() && /^\d+$/.test(localWebPreviewPort.trim())
                    ? () => pinPanel(
                        LOCAL_WEB_PREVIEW_PANEL_TYPE,
                        { serverId: selectedServerId, port: localWebPreviewPort.trim(), path: normalizeLocalWebPreviewPath(localWebPreviewPath) },
                        () => setShowDesktopLocalWebPreview(false),
                      )
                    : undefined
                }
                pinTooltip={trans('sidebar.pin_to_sidebar')}
                defaultW={860}
                defaultH={640}
                zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.localWebPreview(selectedServerId), 5030)}
                onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.localWebPreview(selectedServerId))}
              >
                <LocalWebPreviewPanel
                  key={`${selectedServerId}:${localWebPreviewLaunchToken}`}
                  serverId={selectedServerId}
                  port={localWebPreviewPort}
                  path={localWebPreviewPath}
                  onDraftChange={({ port, path }) => {
                    setLocalWebPreviewPort(port);
                    setLocalWebPreviewPath(path);
                  }}
                />
              </FloatingPanel>
            )}

            {!nonDeveloperMode && appOpenSpecAutoDetailsOpen && (
              <OpenSpecAutoDeliverDetailsPanel
                projection={appOpenSpecAutoProjection}
                stopPending={appOpenSpecAutoDeliver.stopPending}
                continuePending={appOpenSpecAutoDeliver.continuePending}
                onClose={() => setAppOpenSpecAutoDetailsOpen(false)}
                onStop={confirmOpenSpecAutoStop}
                onContinue={() => { appOpenSpecAutoDeliver.continueRun(); }}
              />
            )}

            {/* Sub-session bar — hidden on desktop when sidebar is expanded (SessionTree shows sub-sessions there) */}
            {selectedServerId && (
              <SubSessionBar
                subSessions={mergedVisibleSubSessions}
                daemonBadgeState={daemonBadgeState}
                sharedSubSessionStates={managedSharedSubSessionStateById}
                openIds={openSubIds}
                maximizedIds={maximizedSubIds}
                desktopLayoutCapable={desktopLayoutCapable}
                desktopLayout={subSessionDesktopLayout}
                onDesktopLayoutChange={handleSubSessionDesktopLayoutChange}
                desktopDockSide={subSessionDesktopDockSide}
                onDesktopDockSideChange={handleSubSessionDesktopDockSideChange}
                verticalRailHost={showSubSessionVerticalRail ? subSessionVerticalRailHost : null}
                teamDiscussionLayout={teamDiscussionLayout}
                onTeamDiscussionLayoutChange={handleTeamDiscussionLayoutChange}
                teamDiscussionRailHost={teamDiscussionRailHost}
                collapsed={subSessionBarCollapsed}
                onCollapsedChange={setSubSessionBarCollapsed}
                onVisualOrderChange={handleSubSessionVisualOrderChange}
                idleFlashTokens={idleFlashTokens}
                onOpen={toggleSubSession}
                onFocus={bringSubToFront}
                onClose={closeSubSessionAndClearMaximized}
                onCloseAllOpen={closeAllSubSessionWindows}
                onRestoreQuickClosed={restoreQuickClosedSubSessionWindows}
                onOpenMaximized={openSubSessionMaximized}
                onMaximize={maximizeOpenSubSession}
                onRestore={restoreSubSession}
                onRestoreThenClose={minimizeSubSessionWindow}
                onRestart={restartSubSession}
                onRenameSubSession={(id, label) => renameSubSession(id, label ?? '')}
                pinnedSubSessionIds={pinnedSubSessionIds}
                onToggleSubSessionPin={togglePinnedSubSession}
                onNew={canCreateSubSession ? () => setShowSubDialog(true) : undefined}
                onViewAutoDeliver={() => runVersionSensitiveAction(trans('openspec.auto.list_title'), () => { setDiscussionInitialId(null); setDiscussionInitialTab('auto'); setShowDiscussionsPage(true); })}
                openSpecAutoProjection={(nonDeveloperMode ? appOpenSpecAutoHasActiveRun : appOpenSpecAutoRunbarVisible) ? appOpenSpecAutoProjection : null}
                openSpecAutoStopPending={appOpenSpecAutoDeliver.stopPending}
                openSpecAutoCompact={appOpenSpecAutoRunbarCompact}
                onOpenSpecAutoView={() => setAppOpenSpecAutoDetailsOpen(true)}
                onOpenSpecAutoStop={confirmOpenSpecAutoStop}
                onOpenSpecAutoToggleCompact={() => setAppOpenSpecAutoRunbarCompact((value) => !value)}
                onOpenSpecAutoHide={() => {
                  if (appOpenSpecAutoProjection) setAppOpenSpecAutoRunbarHiddenRunId(appOpenSpecAutoProjection.runId);
                }}
                nonDevActiveAutoDeliverRuns={nonDevActiveAutoDeliverList}
                onStopAutoDeliverRun={stopMachineAutoDeliverRun}
                onViewDiscussions={() => runVersionSensitiveAction(trans('p2p.discussions.title'), () => { setDiscussionInitialId(null); setDiscussionInitialTab('team'); setShowDiscussionsPage(true); })}
                onViewDiscussion={(fileId) => runVersionSensitiveAction(trans('p2p.discussions.title'), () => { setDiscussionInitialId(fileId); setDiscussionInitialTab('team'); setShowDiscussionsPage(true); })}
                discussions={visibleTeamDiscussions}
                nonDevActiveDiscussions={nonDevActiveMachineDiscussions}
                nonDevStoppingDiscussionIds={nonDevStoppingDiscussionIds}
                nonDevFailedStopDiscussionIds={nonDevFailedStopDiscussionIds}
                // Daemon-wide running count (NOT scoped to this
                // session) so the View Discussions (📋) button shows
                // a badge even when the user is viewing a session
                // unrelated to the running discussions. Lets the user
                // notice and click through without losing track.
                totalRunningDiscussions={discussions.filter(isBarActiveDiscussion).length}
                onStopDiscussion={(id) => {
                  switch (classifyDiscussionStop(id)) {
                    case 'local':
                      // Optimistic pending entry — no daemon run exists yet; drop it
                      // locally only. Never discussionStop('pending_*') (the daemon
                      // Map cannot resolve a pending id).
                      setDiscussions((prev) => prev.filter((d) => d.id !== id));
                      break;
                    case 'p2p-cancel':
                      if (nonDeveloperModeRef.current) {
                        const ws = wsRef.current;
                        if (!ws || !ws.connected) {
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                          break;
                        }
                        const prevTimer = discussionStopTimersRef.current.get(id);
                        if (prevTimer) clearTimeout(prevTimer);
                        setNonDevStoppingDiscussionIds((prev) => new Set(prev).add(id));
                        setNonDevFailedStopDiscussionIds((prev) => {
                          if (!prev.has(id)) return prev;
                          const next = new Set(prev);
                          next.delete(id);
                          return next;
                        });
                        const timer = setTimeout(() => {
                          discussionStopTimersRef.current.delete(id);
                          setNonDevStoppingDiscussionIds((prev) => {
                            if (!prev.has(id)) return prev;
                            const next = new Set(prev);
                            next.delete(id);
                            return next;
                          });
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                        }, 15_000);
                        discussionStopTimersRef.current.set(id, timer);
                        try {
                          ws.send({ type: P2P_WORKFLOW_MSG.CANCEL, runId: id.slice(4) });
                        } catch {
                          clearTimeout(timer);
                          discussionStopTimersRef.current.delete(id);
                          setNonDevStoppingDiscussionIds((prev) => {
                            const next = new Set(prev);
                            next.delete(id);
                            return next;
                          });
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                        }
                        break;
                      }
                      // P2P runs use p2p.cancel with the actual run ID (strip p2p_ prefix)
                      wsRef.current?.send({ type: P2P_WORKFLOW_MSG.CANCEL, runId: id.slice(4) });
                      setDiscussions((prev) => prev.filter((d) => d.id !== id));
                      break;
                    case 'daemon-stop':
                      if (nonDeveloperModeRef.current) {
                        const ws = wsRef.current;
                        if (!ws || !ws.connected) {
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                          break;
                        }
                        const prevTimer = discussionStopTimersRef.current.get(id);
                        if (prevTimer) clearTimeout(prevTimer);
                        setNonDevStoppingDiscussionIds((prev) => new Set(prev).add(id));
                        setNonDevFailedStopDiscussionIds((prev) => {
                          if (!prev.has(id)) return prev;
                          const next = new Set(prev);
                          next.delete(id);
                          return next;
                        });
                        const timer = setTimeout(() => {
                          discussionStopTimersRef.current.delete(id);
                          setNonDevStoppingDiscussionIds((prev) => {
                            if (!prev.has(id)) return prev;
                            const next = new Set(prev);
                            next.delete(id);
                            return next;
                          });
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                        }, 15_000);
                        discussionStopTimersRef.current.set(id, timer);
                        try {
                          ws.discussionStop(id);
                        } catch {
                          clearTimeout(timer);
                          discussionStopTimersRef.current.delete(id);
                          setNonDevStoppingDiscussionIds((prev) => {
                            const next = new Set(prev);
                            next.delete(id);
                            return next;
                          });
                          setNonDevFailedStopDiscussionIds((prev) => new Set(prev).add(id));
                        }
                        break;
                      }
                      wsRef.current?.discussionStop(id);
                      break;
                  }
                }}
                ws={wsRef.current}
                connected={connected}
                onDiff={registerDiffApplyer}
                onHistory={registerHistoryApplyer}
                serverId={selectedServerId}
                quickClosePersistenceScope={activeRootSession ?? activeSession ?? undefined}
                onViewRepo={() => openRepoPage()}
                onViewCron={() => runVersionSensitiveAction(trans('cron.title'), () => setShowCronManager(true))}
                cronJobCount={cronJobCount}
                subUsages={subUsages}
                detectedModels={detectedModels}
                focusedSubId={focusedSubId}
                quickData={quickData}
                sessions={quickDelegationSessions}
                allSubSessions={subSessionsSlim}
                p2pSessionLabels={p2pSessionLabels}
                onSubTransportConfigSaved={(subId, transportConfig) => updateSubLocal(subId, { transportConfig })}
              />
            )}
            </div>
          </>
        )}
      </main>

      {renderSubSessionVerticalRailHost(SUBSESSION_DESKTOP_DOCK_SIDE.RIGHT)}
      {renderTeamDiscussionRailHost()}

      {/* Mobile sidebar overlay — always mounted so pinned panels stay alive, shown/hidden via CSS */}
      {isMobile && (
        <div ref={sidebarOverlayRef} class={`mobile-sidebar-overlay${mobileSidebarOpen ? ' open' : ''}`} onPointerDown={(e) => { if (e.target === e.currentTarget) closeSidebar(); }}>
          <div ref={sidebarPanelRef} class="mobile-sidebar-panel">
            <div class="mobile-sidebar-header">
              <div class="mobile-sidebar-brand-group">
                <span style={{ fontWeight: 700, fontSize: 14, color: '#e2e8f0' }}>IM.codes</span>
                {hasNativeProPlugin() && (
                  <button
                    type="button"
                    class={`mobile-sidebar-hdr-btn mobile-sidebar-pro-btn ${nativeProUnlocked ? 'is-pro-unlocked' : 'is-pro-locked'}`}
                    data-testid="mobile-pro-settings-btn"
                    onClick={() => {
                      void openNativeProSettings();
                      closeSidebar();
                    }}
                    title={trans('settings.pro_extension_manage')}
                    aria-label={trans('settings.pro_extension_manage')}
                  >
                    <ProCrownGlyph size={10} />
                    <span>Pro</span>
                  </button>
                )}
              </div>
              <div class="mobile-sidebar-actions" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', minWidth: 0 }}>
                <button
                  class="mobile-sidebar-hdr-btn"
                  onClick={() => { handleBackToDashboard(); closeSidebar(); }}
                  title="Home"
                >🏠</button>
                <button
                  class="mobile-sidebar-hdr-btn"
                  data-testid="mobile-sidebar-downloads"
                  onClick={() => { setShowDownloadsModal(true); closeSidebar(); }}
                  title={trans('client_downloads.button_title')}
                  aria-label={trans('client_downloads.button_title')}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style={{ display: 'block' }} aria-hidden="true">
                    <path d="M12 3v12" />
                    <path d="M7 10l5 5 5-5" />
                    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                  </svg>
                </button>
                <button
                  class="mobile-sidebar-hdr-btn"
                  onClick={() => { setShowSettingsPage(true); closeSidebar(); }}
                  title="Settings"
                >⚙</button>
                {isAdmin && (
                  <button
                    class="mobile-sidebar-hdr-btn"
                    onClick={() => { setShowAdminPage(true); closeSidebar(); }}
                    title={trans('admin.title')}
                  >🛡</button>
                )}
                {canAccessEnterpriseConsole && (
                  <button
                    type="button"
                    class="mobile-sidebar-hdr-btn"
                    data-testid="mobile-enterprise-console-btn"
                    onClick={() => { setShowEnterpriseConsole(true); closeSidebar(); }}
                    title={enterprisePanelTitle}
                  >ENT</button>
                )}
                {selectedServerId && (
                  <button
                    class="mobile-sidebar-hdr-btn"
                    onClick={() => {
                      setSharedContextManagementProps((prev) => ({ ...prev, serverId: selectedServerId }));
                      setShowSharedContextManagement(true);
                      closeSidebar();
                    }}
                    title={trans('sharedContext.management.title')}
                  >MEM</button>
                )}
                {selectedServerId && !selectedShareTarget && matchingWs && (
                  <button
                    type="button"
                    class="mobile-sidebar-hdr-btn"
                    data-testid="mobile-cc-presets-btn"
                    onClick={() => {
                      openCcPresetManager();
                      closeSidebar();
                    }}
                    title={trans('ccPreset.managerTitle')}
                    aria-label={trans('ccPreset.managerTitle')}
                  >BYOK</button>
                )}
                {(unifiedServers.length > 0 || sharedEntriesLoading || sharedEntriesError !== null || restrictedSharedEntries.length > 0) && (
                  <button
                    class={`mobile-sidebar-hdr-btn${mobileHideServerBar ? '' : ' active'}`}
                    onClick={() => {
                      setMobileHideServerBar((p) => { const v = !p; saveMobileHideServerBar(v); return v; });
                      setMobileFoldedOpen(false);
                    }}
                    title="Server bar"
                    aria-pressed={!mobileHideServerBar}
                  >≡</button>
                )}
                {selectedServerId && (
                  <button
                    class={`mobile-sidebar-hdr-btn${mobileHideTabBar ? '' : ' active'}`}
                    onClick={() => setMobileHideTabBar((p) => { const v = !p; localStorage.setItem('mobile_hide_tab_bar', v ? '1' : ''); return v; })}
                    title="Session tabs"
                  >⊞</button>
                )}
                <button class="mobile-sidebar-close" onClick={() => closeSidebar()}>✕</button>
              </div>
            </div>
            <div class="mobile-sidebar-body">
              <ErrorBoundary>
              {/* Server switcher — collapsible via sidebar toggle */}
              {(unifiedServers.length > 0 || sharedEntriesLoading || sharedEntriesError !== null || restrictedSharedEntries.length > 0) && !mobileHideServerBar && (
                <div style={{ padding: '8px 12px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                  {unfoldedServers.map(renderMobileSidebarServer)}
                  {renderMobileFoldedServerToggle()}
                  {mobileFoldedOpen && foldedServers.map(renderMobileSidebarServer)}
                  <SharedEntriesPanel
                    entries={restrictedSharedEntries}
                    groupServers={groupParticipantServers}
                    activeServerId={hasActiveServerPrivatePolicy ? selectedServerId : null}
                    loading={sharedEntriesLoading}
                    error={sharedEntriesError}
                    openingEntryId={openingSharedEntryId}
                    onOpen={(entry) => void handleOpenSharedEntry(entry)}
                    onRefresh={() => void refreshSharedEntries()}
                    onTogglePrivateDeviceBlock={handleToggleSharedPrivateDeviceBlock}
                  />
                </div>
              )}
              {/* Session tree — collapsible via sidebar toggle */}
              {selectedServerId && !mobileHideTabBar && <SessionTree
                serverId={selectedServerId}
                sessions={visibleMainSessions}
                subSessions={mergedSubSessions}
                directSharedSubSessions={directSharedSubSessions}
                sharedSubSessionStates={managedSharedSubSessionNavStateById}
                activeSession={activeSession}
                unreadCounts={unreadCounts}
                idleFlashTokens={idleFlashTokens}
                p2pSessionLabels={p2pSessionLabels}
                sessionSummaries={sessionSummaries}
                proUnlocked={nativeProUnlocked}
                nativeProSupported={hasNativeProPlugin()}
                onOpenPro={handleOpenMobileDrawerPro}
                onSelectSession={(name) => {
                  selectMainSessionTab(name);
                  closeSidebar();
                }}
                onSelectSubSession={(sub) => {
                  selectSubSessionFromTree(sub);
                  closeSidebar();
                }}
                onNewSession={canCreateMainSession ? () => { setShowNewSession(true); closeSidebar(); } : undefined}
                onNewSubSession={canCreateSubSession ? () => { setShowSubDialog(true); closeSidebar(); } : undefined}
                height={sessionTreeHeight}
                onResizeHeight={saveSessionTreeHeight}
              />}
              {/* P2P ring progress */}
              {!nonDeveloperMode && selectedServerId && discussions.filter((d) => d.state === 'running' || d.state === 'setup').filter((d) => d.id.startsWith('p2p_')).map((d) => (
                <P2pRingProgress
                  key={d.id}
                  completedRounds={Math.max(0, d.currentRound - 1)}
                  totalRounds={d.maxRounds}
                  completedHops={d.completedHops}
                  totalHops={d.totalHops}
                  activeHop={d.activeHop}
                  activeRoundHop={d.activeRoundHop}
                  status={d.state}
                  modeKey={d.modeKey}
                  onClick={() => runVersionSensitiveAction(trans('p2p.discussions.title'), () => { setDiscussionInitialId(d.fileId ?? null); setShowDiscussionsPage(true); closeSidebar(); })}
                />
              ))}
              {/* Pinned panels — same as desktop sidebar */}
              {selectedServerId && renderSidebarPinnedPanels(closeSidebar)}
              </ErrorBoundary>
            </div>
            {/* Footer */}
            <div class="mobile-sidebar-footer">
              {selectedServerId && selectedServerInfo && (connected || daemonStats || daemonVersionForDisplay) && (
                <div class="mobile-sidebar-daemon-status">
                  <DaemonStatusCard
                    currentVersion={daemonVersionForDisplay}
                    latestVersion={latestDaemonVersionForDisplay}
                    online={connected && daemonOnline}
                    busySessions={busyDaemonSessionCount}
                    upgrading={Boolean(daemonUpgrading)}
                    requestState={daemonUpgradeRequest}
                    autoUpgrade={daemonStats?.autoUpgrade ?? null}
                    onUpgrade={() => handleUpgradeDaemon(selectedServerInfo)}
                    compact
                  />
                  <span title={daemonVersionForDisplay ? `v${daemonVersionForDisplay}` : undefined}>
                    {daemonVersionForDisplay && <span>v{formatDaemonVersionShort(daemonVersionForDisplay)}{daemonStats ? ' · ' : ''}</span>}
                    {daemonStats && <span>CPU {formatCpuPercent(daemonStats.cpu)} · Load {formatStatNumber(daemonStats.load1)}{isDaemonMainLoopBusy(daemonStats) ? ` · Busy ${Math.round(daemonStats.mainEventLoopBlockedMs ?? daemonStats.mainEventLoopLagMs ?? 0)}ms` : ''}</span>}
                  </span>
                  {daemonUpgrading && (
                    <span class="daemon-upgrading-badge" title={daemonUpgradingLabel(daemonUpgrading, trans, formatDaemonVersionShort)}>
                      <span class="daemon-upgrading-spinner" aria-hidden="true">⟳</span>
                      {daemonUpgradingLabel(daemonUpgrading, trans, formatDaemonVersionShort)}
                    </span>
                  )}
                  {isNative()
                    && (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.() === 'ios'
                    && !isNativeMacDesktop() && (
                    <button
                      type="button"
                      class="mobile-sidebar-watch-sync"
                      onClick={async () => {
                        try {
                          const snapshot = watchProjectionStore.getSnapshot();
                          const WB = await import('./plugins/watch-bridge.js');
                          await WB.default.syncSnapshot({ context: {
                            ...snapshot,
                            generatedAt: Date.now(),
                            apiKey: getApiKey() ?? '',
                          } } as any);
                          showSuccessToast(trans('sidebar.watch_synced', { defaultValue: 'Watch synced' }));
                        } catch (e: unknown) {
                          const msg = e instanceof Error ? e.message : String(e ?? '');
                          showErrorToast(msg || trans('common.disconnected', { defaultValue: 'Sync failed' }));
                        }
                      }}
                    >⌚</button>
                  )}
                </div>
              )}
              <div style={{ marginBottom: 8 }}>
                <AccountSwitcher
                  compact
                  accounts={savedAccounts}
                  activeUserId={auth?.userId ?? null}
                  maxAccounts={maxSavedAccounts}
                  switchingUserId={switchingUserId}
                  error={accountSwitchError}
                  onSwitchAccount={handleSwitchAccount}
                  onAddAccount={handleAddAccount}
                  onSignOutAccount={handleSignOutAccount}
                  onSignOutAll={handleSignOutAll}
                />
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <LanguageSwitcher /><VoiceLanguageSwitcher /><R2RelayToggle />
                <span style={{ fontSize: 10, color: '#475569' }}>
                  {(() => { try { const d = new Date(__BUILD_TIME__); return `${d.getMonth()+1}/${d.getDate()} ${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}`; } catch { return ''; } })()}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {!nonDeveloperMode && showDiscussionsPage && selectedServerId && (
        <FloatingPanel
          id="discussions"
          title={trans('p2p.discussions.title')}
          onClose={() => { setShowDiscussionsPage(false); setDiscussionInitialId(null); setDiscussionInitialTab('team'); }}
          defaultW={800}
          defaultH={600}
          zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.discussions, isMobile ? 6500 : 5040)}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.discussions)}
        >
          <Suspense fallback={<div style={{ textAlign: 'center', padding: 48, color: '#64748b' }}>Loading...</div>}>
            <DiscussionsPage
              ws={wsRef.current}
              serverId={selectedServerId}
              onBack={() => { setShowDiscussionsPage(false); setDiscussionInitialId(null); setDiscussionInitialTab('team'); }}
              initialSelectedId={discussionInitialId}
              initialTab={discussionInitialTab}
              liveDiscussions={discussions}
              // Audit fix (e940d73f-a8e / M7-A) — wire the active session
              // into requestScope. Without this, multi-project daemons fail
              // `resolveP2pDiscussionProjectScope` and every read returns
              // `missing_or_invalid_scope` → the UI shows "(加载失败)".
              // Single-project daemons fall through the size-1 fallback in
              // the daemon, which is why the bug only surfaces in
              // multi-project setups.
              //
              // The value MUST come from `useMemo` — see
              // `discussionsRequestScope` above. Inline object literals
              // here cause an infinite list-fetch loop inside
              // `DiscussionsPage`.
              requestScope={discussionsRequestScope}
              onStopDiscussion={(id) => {
                if (id.startsWith('p2p_')) {
                  wsRef.current?.send({ type: P2P_WORKFLOW_MSG.CANCEL, runId: id.slice(4) });
                  setDiscussions((prev) => prev.filter((d) => d.id !== id));
                } else {
                  wsRef.current?.discussionStop(id);
                }
              }}
            />
          </Suspense>
        </FloatingPanel>
      )}

      {!nonDeveloperMode && showRepoPage && wsRef.current && repoPanelProjectDir && (
        <FloatingPanel
          id="repo"
          title="Repository"
          onClose={() => setShowRepoPage(false)}
          onPin={() => pinPanel('repopage', { sessionName: repoPanelSessionId, projectDir: repoPanelProjectDir, serverId: selectedServerId }, () => setShowRepoPage(false))}
          pinTooltip={trans('sidebar.pin_to_sidebar')}
          defaultW={800}
          defaultH={600}
          zIndex={getDesktopWindowZIndex(
            repoPanelDesktopWindowId,
            repoPanelParentSubId
              ? getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.subSession(repoPanelParentSubId), 6000) + 1
              : 5050,
          )}
          onFocus={() => bringDesktopWindowToFront(repoPanelDesktopWindowId)}
        >
          <RepoPage key={`${selectedServerId ?? ''}:${isTabShare ? (repoPanelSessionId ?? '') : ''}:${repoPanelProjectDir}`} ws={wsRef.current} sessionId={repoPanelSessionId} projectDir={repoPanelProjectDir} serverId={selectedServerId} callbackTargets={buildRepoCallbackTargetOptions(repoPanelProjectDir, sessions, subSessions)} scopeToSessionRoot={isTabShare} readOnly={mainSharedAccessRole === 'viewer'} initialTab={repoPanelTarget?.initialTab} initialTabToken={repoPanelTarget?.initialTabToken} onBack={() => setShowRepoPage(false)} onCiEvent={(run) => {
            const id = Date.now();
            const icon = run.status === 'success' ? '✅' : '❌';
            const failurePath = [run.failedJobName, run.failedStepName].filter(Boolean).join(' → ');
            const message = failurePath || run.conclusion || run.status;
            setToasts((prev) => [...prev, {
              id,
              sessionName: repoPanelSessionId ?? '',
              project: `${icon} ${run.name}`,
              kind: 'notification',
              title: run.status === 'success' ? 'CI Passed' : 'CI Failed',
              message,
              openRepoLatest: run.status === 'failure',
              failedJobName: run.failedJobName,
              failedStepName: run.failedStepName,
            }]);
            setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 6000);
          }} focusLatestAction={repoFocusLatestAction} />
        </FloatingPanel>
      )}

      {/* Floating file preview — one file at a time, opened from pinned file
       *  browser OR from inside a chat message (SessionPane / SubSessionWindow).
       *
       *  Mobile fallback intentionally jumps above the sub-session window's
       *  `zIndex=6000` fallback. On mobile the desktop stack is a no-op (see
       *  `ensureDesktopWindow` early return) so the stack-managed z never gets
       *  assigned, and the FloatingPanel falls back to this value. With a
       *  fallback below the sub-session fallback rendered the SubSessionWindow
       *  ON TOP of the user-requested file preview — see user report
       *  "手机版 打开聊天里的文件预览被当前窗口盖住了". 6500 leaves clear
       *  breathing room for any future intermediate tier. Desktop keeps the
       *  5060 fallback while the higher managed desktop stack lifecycle takes
       *  over within one tick. */}
      {previewFileRequest && wsRef.current && (
        <FloatingPanel
          id="file-preview"
          title={previewFileRequest.path.split(/[/\\]/).pop() ?? 'Preview'}
          onClose={() => setPreviewFileRequest(null)}
          defaultW={700}
          defaultH={500}
          zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.filePreview, isMobile ? 6500 : 5060)}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.filePreview)}
        >
          <FileBrowser
            key={previewFileRequest.rootPath ?? getFilePreviewInitialPath(previewFileRequest)}
            ws={wsRef.current}
            serverId={selectedServerId ?? undefined}
            sessionName={previewFileRequest.sessionName ?? activeSession ?? undefined}
            scopeToSessionRoot={isTabShare}
            readOnly={mainSharedAccessRole === 'viewer'}
            canShare={canManageServerFileShares}
            mode="file-single"
            layout="panel"
            initialPath={getFilePreviewInitialPath(previewFileRequest)}
            changesRootPath={previewFileRequest.rootPath}
            initialPreview={previewFileRequest.preview ?? previewFileCache[previewFileRequest.path]?.preview}
            autoPreviewPath={previewFileRequest.path}
            autoPreviewPreferDiff={!!previewFileRequest.preferDiff}
            initialPreviewViewMode={normalizePreviewViewMode(previewFileRequest.previewViewMode ?? previewFileCache[previewFileRequest.path]?.previewViewMode)}
            skipAutoPreviewIfLoading={!!previewFileRequest.sourcePreviewLive}
            hideFooter
            onPreviewStateChange={handlePreviewStateChange}
            onConfirm={() => {}}
            onClose={() => setPreviewFileRequest(null)}
            onOpenNodeGroups={openControlledNodes}
          />
        </FloatingPanel>
      )}

      {showDownloadsModal && (
        <ClientDownloadsModal
          open={showDownloadsModal}
          onClose={() => setShowDownloadsModal(false)}
        />
      )}

      {showSettingsPage && (
        <div
          data-testid="settings-page-overlay"
          style={{
            position: 'fixed', inset: 0, zIndex: 9999, display: 'flex', flexDirection: 'column',
            width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', maxHeight: 'var(--vvh, var(--imcodes-ui-dvh))', minHeight: 0, boxSizing: 'border-box',
            background: '#080b10', paddingTop: 'var(--sat, 0px)', overflow: 'hidden',
          }}
        >
          <SettingsPage
            displayName={userDisplayName}
            username={username}
            hasPassword={userHasPassword}
            isAdmin={isAdmin}
            serverUrl={auth?.baseUrl ?? nativeServerUrl}
            activeProjectName={activeSessionProject}
            activeProjectKey={activeVoiceHotwordProjectKey}
            serverNamesById={voiceHotwordServerNamesById}
            focusTarget={settingsFocusTarget}
            shortcutOverrides={shortcutOverrides}
            onChangeShortcutOverrides={setShortcutOverrides}
            onBack={() => {
              setShowSettingsPage(false);
              setSettingsFocusTarget(null);
            }}
            onDisplayNameChanged={(name) => setUserDisplayName(name)}
            onUserAuthUpdated={(next) => {
              setUsername(next.username);
              setUserHasPassword(next.hasPassword);
            }}
            accounts={savedAccounts}
            activeUserId={auth?.userId ?? null}
            maxAccounts={maxSavedAccounts}
            switchingUserId={switchingUserId}
            accountSwitchError={accountSwitchError}
            onSwitchAccount={handleSwitchAccount}
            onAddAccount={handleAddAccount}
            onSignOutAccount={handleSignOutAccount}
            onSignOutAll={handleSignOutAll}
          />
        </div>
      )}

      {addAccountMode && (
        <div
          data-testid="add-account-overlay"
          style={{
            position: 'fixed', inset: 0, zIndex: 10000,
            width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', maxHeight: 'var(--vvh, var(--imcodes-ui-dvh))',
            background: '#080b10', paddingTop: 'var(--sat, 0px)', overflowY: 'auto', boxSizing: 'border-box',
          }}
        >
          <LoginPage
            serverUrl={auth.baseUrl || nativeServerUrl}
            beginAuthAttempt={beginAuthAttempt}
            onLoginSuccess={handleAppLoginSuccess}
            onCommitNativeLogin={handleCommitNativeLogin}
            onBeforeWebComplete={prepareWebAddAccountReload}
            addAccountMode
            onCancelAddAccount={() => {
              authMutationGenerationRef.current += 1;
              setAddAccountMode(false);
            }}
          />
        </div>
      )}

      {showUsageSummaryPage && (
        <div
          data-testid="usage-summary-overlay"
          style={{
            position: 'fixed', inset: 0, zIndex: 9999,
            width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', maxHeight: 'var(--vvh, var(--imcodes-ui-dvh))',
            background: '#080b10', paddingTop: 'var(--sat, 0px)', overflowY: 'auto', boxSizing: 'border-box',
          }}
        >
          <Suspense fallback={<div style={{ textAlign: 'center', padding: 48, color: '#64748b' }}>{trans('common.loading')}</div>}>
            <UsageSummaryPage onBack={() => setShowUsageSummaryPage(false)} />
          </Suspense>
        </div>
      )}

      {showCronManager && selectedServerId && cronProject && (
          <FloatingPanel
            id="cron"
            title={trans('cron.title')}
            onClose={() => setShowCronManager(false)}
            onPin={() => pinPanel('cronmanager', { sessionName: activeSession, projectName: cronProject, serverId: selectedServerId }, () => setShowCronManager(false))}
            pinTooltip={trans('sidebar.pin_to_sidebar')}
            defaultW={700}
            defaultH={550}
            zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.cronManager, 5070)}
            onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.cronManager)}
          >
            <CronManager
              serverId={selectedServerId}
              projectName={cronProject}
              windowZIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.cronManager, 5070)}
              onWindowFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.cronManager)}
              sessions={sessions}
              subSessions={subSessionsSlim}
              activeSession={activeSession}
              sharedSessionName={canonicalSharedSessionName}
              sharedScope={Boolean(selectedShareTarget)}
              readOnly={mainSharedAccessRole === 'viewer'}
              onNavigateSession={(sessionName, quote) => {
                setShowCronManager(false);
    setShowCcPresetManager(false);
                window.dispatchEvent(new CustomEvent('deck:navigate', { detail: { session: sessionName, quote } }));
              }}
              onBack={() => setShowCronManager(false)}
              onViewDiscussion={(fileId) => runVersionSensitiveAction(trans('p2p.discussions.title'), () => { setDiscussionInitialId(fileId); setShowDiscussionsPage(true); })}
              servers={orderedServers.map(s => ({ id: s.id, name: s.name }))}
              ws={wsRef.current}
            />
          </FloatingPanel>
      )}

      {showSharedContextManagement && (
        <FloatingPanel
          id="shared-context-management"
          title={trans('sharedContext.management.title')}
          onClose={() => setShowSharedContextManagement(false)}
          onPin={() => pinPanel(
            SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE,
            { ...sharedContextManagementProps, serverId: selectedServerId },
            () => setShowSharedContextManagement(false),
          )}
          pinTooltip={trans('sidebar.pin_to_sidebar')}
          defaultW={760}
          defaultH={620}
          zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.sharedContextManagement, 5080)}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.sharedContextManagement)}
          className="shared-context-floating-panel"
        >
          <SharedContextManagementPanel
            enterpriseId={typeof sharedContextManagementProps.enterpriseId === 'string' ? sharedContextManagementProps.enterpriseId : undefined}
            serverId={selectedServerId ?? undefined}
            ws={wsRef.current}
            onEnterpriseChange={(enterpriseId) => setSharedContextManagementProps((prev) => ({ ...prev, enterpriseId, serverId: selectedServerId }))}
            activeProjectDir={activeSessionInfo?.projectDir ?? null}
            memoryProjectCandidates={sessions
              .filter((session) => Boolean(session.projectDir))
              .map((session) => ({
                projectDir: session.projectDir,
                canonicalRepoId: session.contextNamespace?.projectId,
                displayName: session.label || session.project || session.name,
                sessionName: session.name,
                source: session.name === activeSession ? 'active_session' as const : 'recent_session' as const,
              }))}
          />
        </FloatingPanel>
      )}
      {showControlledNodes && !mobileRemoteSurfaceActive && (
        <FloatingPanel
          id="controlled-nodes"
          title={trans('controlled_nodes.title')}
          onClose={closeControlledNodes}
          defaultW={860}
          defaultH={680}
          zIndex={controlledNodesZIndex}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.controlledNodes)}
          className="controlled-nodes-floating-panel"
        >
          <ControlledNodesPanel
            isAdmin={isAdmin}
            onOpenRemoteDesktop={openRemoteDesktop}
            onOpenTerminal={openMachineTerminal}
            onOpenRemoteDesktopWall={openRemoteDesktopWall}
            onConnectById={openRemoteDesktopById}
            onScanQr={() => setShowQrScanner(true)}
            projectKey={activeSessionInfo?.contextNamespace?.projectId || activeSessionInfo?.project}
            initialNodeId={controlledNodesDeepLink?.nodeId}
            initialAction={controlledNodesDeepLink?.action}
            initialTab={controlledNodesInitialTab}
            initialTabNonce={controlledNodesTabNonce}
            remoteDesktopManager={remoteDesktopConnectionManager}
            companionMachines={companionMachines}
            primaryAccountBadge={primaryAccountBadge}
            onRefreshCompanionMachines={() => loadCompanionWorkspaces(companionAccountsRef.current)}
          />
        </FloatingPanel>
      )}
      {showCloudDocs && !mobileRemoteSurfaceActive && (
        <FloatingPanel
          id={DESKTOP_WINDOW_IDS.cloudDocs}
          title={trans('cloud_docs.title', 'Cloud Docs')}
          onClose={() => setShowCloudDocs(false)}
          defaultW={1080}
          defaultH={760}
          minW={420}
          minH={360}
          getDefaultGeometry={getDesktopMaximizeBounds}
          defaultVersion={2}
          zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.cloudDocs, isMobile ? 6520 : 5102)}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.cloudDocs)}
          onOpenNewWindow={!isMobile ? () => {
            if (openCloudDocsWindow()) setShowCloudDocs(false);
          } : undefined}
          openNewWindowTooltip={trans('cloud_docs.open_new_window', 'Open in new window')}
          enableMaximize
          maximizeFullViewport
          isMaximized={desktopCloudDocsMaximized}
          onToggleMaximized={() => setDesktopCloudDocsMaximized((current) => !current)}
          getMaximizeBounds={getDesktopMaximizeBounds}
          desktopLayoutCapable={desktopLayoutCapable}
          geometryRequest={cloudDocsGeometryRequest}
          hideTitleBar={isMobile && cloudDocsPreviewActive}
        >
          <CloudDocsPanel
            docRequest={cloudDocsRequest}
            onQuoteDoc={handleQuoteCloudDoc}
            mainChat={cloudDocsMainChatContext}
            onRemoteDesktopClick={handleOpenRemoteDesktopRef}
            companionAccounts={companionAccounts}
            primaryAccount={auth && primaryAccountBadge ? { userId: auth.userId, badge: primaryAccountBadge } : null}
            onPreviewActiveChange={setCloudDocsPreviewActive}
            onCloseMobilePanel={isMobile ? () => setShowCloudDocs(false) : undefined}
          />
        </FloatingPanel>
      )}

      {machineTerminalState.tabs.length > 0 && (
        <Suspense fallback={null}>
          <MachineTerminalPanel
            tabs={machineTerminalState.tabs}
            activeTabId={machineTerminalState.activeTabId}
            authUserId={auth?.userId ?? null}
            onSelectMachine={openMachineTerminal}
            onSelectTab={(tabId) => setMachineTerminalState((s) => ({ ...s, activeTabId: tabId }))}
            onCloseTab={(tabId) => setMachineTerminalState((s) => {
              const nextTabs = s.tabs.filter((t) => t.tabId !== tabId);
              const nextActive = s.activeTabId === tabId
                ? (nextTabs[nextTabs.length - 1]?.tabId ?? null)
                : s.activeTabId;
              return { tabs: nextTabs, activeTabId: nextActive };
            })}
            onChangeShell={(tabId, shell) => setMachineTerminalState((s) => {
              const targetTab = s.tabs.find((t) => t.tabId === tabId);
              if (targetTab) {
                writeMachineTerminalLastShell({
                  serverId: targetTab.machine.serverId,
                  accountScope: resolveMachineTerminalAccountScope(
                    targetTab.machine.accountUserId,
                    auth?.userId ?? null,
                  ),
                  shell,
                });
              }
              return {
                ...s,
                tabs: s.tabs.map((t) => (t.tabId === tabId ? { ...t, shell } : t)),
              };
            })}
            minimized={machineTerminalMinimized}
            onMinimize={() => setMachineTerminalMinimized(true)}
            onRestore={() => setMachineTerminalMinimized(false)}
            onClosePanel={() => {
              setMachineTerminalState({ tabs: [], activeTabId: null });
              setMachineTerminalMinimized(false);
              removeDesktopWindow(DESKTOP_WINDOW_IDS.machineTerminal);
            }}
            zIndex={getRemoteOverlayWindowZIndex(DESKTOP_WINDOW_IDS.machineTerminal, isMobile ? 6530 : 5110)}
            dockZIndex={remoteMinimizedDockZIndex}
            onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.machineTerminal)}
          />
        </Suspense>
      )}

      {remoteDesktopWorkspace.open && (
        <RemoteDesktopWorkspace
          state={remoteDesktopWorkspace}
          manager={remoteDesktopConnectionManager}
          quickData={quickData}
          mainChat={cloudDocsMainChatContext}
          onOpenDoc={openCloudDocPreview}
          onRemoteDesktopClick={handleOpenRemoteDesktopRef}
          ws={wsRef.current}
          minimized={remoteDesktopWorkspaceMinimized}
          zIndex={getRemoteOverlayWindowZIndex(
            REMOTE_DESKTOP_WORKSPACE_WINDOW_ID,
            isMobile ? 7000 : 5110,
          )}
          dockZIndex={remoteMinimizedDockZIndex}
          onFocus={() => bringDesktopWindowToFront(
            REMOTE_DESKTOP_WORKSPACE_WINDOW_ID,
          )}
          // A popup on a phone either never opens or opens as a tab with no
          // way back, so the tear-off action is desktop-only.
          allowStandaloneWindow={!isMobile}
          onOpenHost={openRemoteDesktop}
          onActivateTab={(tabId) => setRemoteDesktopWorkspace((current) => (
            activateRemoteDesktopWorkspaceTab(current, tabId)
          ))}
          onCloseHost={(hostKey) => setRemoteDesktopWorkspace((current) => {
            const next = closeRemoteDesktopWorkspaceHost(current, hostKey);
            if (!next.open) {
              setRemoteDesktopWorkspaceMinimized(false);
              removeDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID);
            }
            return next;
          })}
          onReorderHost={(hostKey, direction) => setRemoteDesktopWorkspace((current) => (
            reorderRemoteDesktopWorkspaceHost(current, hostKey, direction)
          ))}
          onMinimize={() => setRemoteDesktopWorkspaceMinimized(true)}
          onRestore={() => setRemoteDesktopWorkspaceMinimized(false)}
          onCloseWorkspace={() => {
            removeDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID);
            setRemoteDesktopWorkspace((current) => closeRemoteDesktopWorkspace(current));
            setRemoteDesktopWorkspaceMinimized(false);
          }}
          wallHostKeys={new Set(remoteDesktopWallHostKeys)}
        />
      )}

      {remoteDesktopWallOpen && (
        <RemoteDesktopWall
          manager={remoteDesktopConnectionManager}
          retainedHostKeys={new Set(remoteDesktopWorkspace.orderedHostKeys)}
          minimized={remoteDesktopWallMinimized}
          zIndex={getRemoteOverlayWindowZIndex(DESKTOP_WINDOW_IDS.remoteDesktopWall, isMobile ? 7000 : 5105)}
          dockZIndex={remoteMinimizedDockZIndex}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.remoteDesktopWall)}
          onMinimize={() => setRemoteDesktopWallMinimized(true)}
          onRestore={() => setRemoteDesktopWallMinimized(false)}
          onOpenStandalone={openRemoteDesktopWallStandalone}
          onConnectById={() => openRemoteDesktopById()}
          onOpenHost={openRemoteDesktop}
          onHostKeysChange={setRemoteDesktopWallHostKeys}
          onClose={closeRemoteDesktopWall}
        />
      )}

      {remoteDesktopGuestAccess && (
        <RemoteDesktopGuestAccess
          standalone={false}
          initialPublicNodeId={remoteDesktopGuestAccess.publicNodeId}
          serverUrl={auth?.baseUrl ?? nativeServerUrl}
          accountUserId={auth?.userId ?? null}
          beginAuthAttempt={beginAuthAttempt}
          onLoginSuccess={handleAppLoginSuccess}
          onWebLogin={() => {
            const expectedGeneration = authMutationGenerationRef.current;
            const targetServerUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current ?? window.location.origin;
            void apiFetch<{ id: string; r2RelayEnabled?: boolean }>('/api/auth/user/me').then((me) => {
              const currentTargetUrl = authRef.current?.baseUrl ?? nativeServerUrlRef.current ?? window.location.origin;
              if (
                !appMountedRef.current
                || authMutationGenerationRef.current !== expectedGeneration
                || currentTargetUrl !== targetServerUrl
              ) {
                return;
              }
              handleAppLoginSuccess(me.id, targetServerUrl, me.r2RelayEnabled === true, expectedGeneration);
            }).catch(() => {});
          }}
          zIndex={20000}
          onExit={() => setRemoteDesktopGuestAccess(null)}
        />
      )}

      {showSharedContextDiagnostics && (
        <FloatingPanel
          id="shared-context-diagnostics"
          title={trans('sharedContext.diagnostics.title')}
          onClose={() => setShowSharedContextDiagnostics(false)}
          onPin={() => pinPanel(
            SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE,
            { ...sharedContextDiagnosticsProps, serverId: selectedServerId },
            () => setShowSharedContextDiagnostics(false),
          )}
          pinTooltip={trans('sidebar.pin_to_sidebar')}
          defaultW={760}
          defaultH={620}
          zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.sharedContextDiagnostics, 5090)}
          onFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.sharedContextDiagnostics)}
        >
          <ContextDiagnosticsPanel
            enterpriseId={sharedContextDiagnosticsProps.enterpriseId}
            canonicalRepoId={sharedContextDiagnosticsProps.canonicalRepoId}
            workspaceId={sharedContextDiagnosticsProps.workspaceId}
            enrollmentId={sharedContextDiagnosticsProps.enrollmentId}
            language={sharedContextDiagnosticsProps.language}
            filePath={sharedContextDiagnosticsProps.filePath}
            onStateChange={(next) => setSharedContextDiagnosticsProps(next)}
          />
        </FloatingPanel>
      )}

      {showAdminPage && (
        <div
          data-testid="admin-page-overlay"
          style={{
            position: 'fixed', inset: 0, zIndex: 9999, display: 'flex', flexDirection: 'column',
            width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', maxHeight: 'var(--vvh, var(--imcodes-ui-dvh))', minHeight: 0, boxSizing: 'border-box',
            background: '#080b10', paddingTop: 'var(--sat, 0px)', overflow: 'hidden',
          }}
        >
          <AdminPage onBack={() => setShowAdminPage(false)} />
        </div>
      )}

      {showEnterpriseConsole && canAccessEnterpriseConsole && currentUserMe && EnterpriseConsoleComponent && (
        <div
          data-testid="enterprise-console-overlay"
          style={{
            position: 'fixed', inset: 0, zIndex: 9999, display: mobileRemoteSurfaceActive ? 'none' : 'flex', flexDirection: 'column',
            width: 'var(--imcodes-ui-vw, 100%)', height: 'var(--vvh, var(--imcodes-ui-dvh))', maxHeight: 'var(--vvh, var(--imcodes-ui-dvh))', minHeight: 0, boxSizing: 'border-box',
            background: '#080b10', paddingTop: 'var(--sat, 0px)', overflow: 'hidden',
          }}
        >
          <EnterpriseConsoleComponent
            onBack={() => setShowEnterpriseConsole(false)}
            me={currentUserMe}
            onOpenControlledNodes={openControlledNodesWithOptions}
          />
        </div>
      )}

      {showTaskModeOnboardingHint && (
        <button
          type="button"
          class={`pinch-task-mode-hint${isMobile ? '' : ' pinch-task-mode-hint--shortcut'}`}
          data-testid="pinch-task-mode-hint"
          data-hint-mode={isMobile ? 'pinch' : 'shortcut'}
          onClick={markPinchHintUsed}
          aria-label={isMobile
            ? trans('taskMode.pinch_hint')
            : trans('taskMode.shortcut_hint', { shortcut: taskModeOnboardingShortcutLabel })}
        >
          {isMobile ? (
            <>
              <span class="pinch-task-mode-hint-icon" aria-hidden="true">
                <span class="pinch-task-mode-hint-finger pinch-task-mode-hint-finger--left" />
                <span class="pinch-task-mode-hint-finger pinch-task-mode-hint-finger--right" />
              </span>
              <span class="pinch-task-mode-hint-text">{trans('taskMode.pinch_hint')}</span>
            </>
          ) : (() => {
            const tokenIndex = taskModeOnboardingShortcutTemplate.indexOf(taskModeOnboardingHintToken);
            const prefix = tokenIndex >= 0
              ? taskModeOnboardingShortcutTemplate.slice(0, tokenIndex).trim()
              : '';
            const suffix = tokenIndex >= 0
              ? taskModeOnboardingShortcutTemplate.slice(tokenIndex + taskModeOnboardingHintToken.length).trim()
              : taskModeOnboardingShortcutTemplate;
            return (
              <span class="pinch-task-mode-hint-text pinch-task-mode-hint-text--shortcut">
                {prefix && <span>{prefix}</span>}
                <span class="pinch-task-mode-hint-keys" data-testid="pinch-task-mode-hint-keys">
                  {taskModeOnboardingShortcutKeycaps.map((cap, idx) => (
                    <kbd key={`${cap}-${idx}`} class="pinch-task-mode-hint-kbd">{cap}</kbd>
                  ))}
                </span>
                {suffix && <span>{suffix}</span>}
              </span>
            );
          })()}
          <span class="pinch-task-mode-hint-dismiss" aria-hidden="true">×</span>
        </button>
      )}

      <TaskModeGestureHud
        ref={taskModeGestureHudRef}
        layoutRef={layoutRef}
        showTaskMode={showTaskMode}
        onPinchStart={handleTaskModePinchStart}
        onPinchTrigger={handleTaskModePinchTrigger}
        onSwipeStart={handleTaskModeSwipeStart}
        onSwipeTrigger={handleTaskModeSwipeTrigger}
      />

      {(showTaskMode || swipeExitClosing) && (
        <div
          ref={taskModeOverlayRef}
          class={`global-task-mode-overlay${taskModeEntryKind === 'swipe' ? ' is-swipe-enter' : ''}${taskModeTransitionSettledRef.current ? ' is-transition-settled' : ''}${!showTaskMode && swipeExitClosing ? ' is-swipe-exiting' : ''}`}
          style={swipeExitSuppressedRef.current ? { display: 'none' } : undefined}
          data-testid="global-task-mode-overlay"
          aria-hidden={!showTaskMode && swipeExitClosing ? 'true' : undefined}
          onAnimationEnd={markTaskModeTransitionSettled}
        >
          <GlobalTaskModeView
            onExit={() => {
              clearSwipeExitClosing();
              setShowTaskMode(false);
            }}
            onJumpToSession={handleJumpToGlobalTaskSession}
            pinnedServerIds={pinnedServerIds}
            pinnedSessionNames={pinnedTabs}
            serverOrder={serverOrder}
            tabOrder={tabOrder}
            proUnlocked={nativeProUnlocked}
          />
        </div>
      )}

      {showNewUserGuidePrompt && (
        <div class="ask-dialog-overlay" onClick={() => { setShowNewUserGuidePrompt(false); setGuidePromptSnoozed(true); }}>
          <div class="ask-dialog onboarding-choice-dialog" onClick={(e) => e.stopPropagation()}>
            <div class="onboarding-choice-title">{trans('onboarding.prompt.title')}</div>
            <div class="onboarding-choice-body">
              <div>{trans('onboarding.prompt.body_1')}</div>
              <div>{trans('onboarding.prompt.body_2')}</div>
            </div>
            <div class="ask-actions onboarding-choice-actions">
              <button
                class="ask-btn-submit"
                onClick={() => {
                  setShowNewUserGuidePrompt(false);
                  setGuidePromptSnoozed(false);
                  setShowNewUserGuide(true);
                }}
              >
                {trans('onboarding.prompt.beginner')}
              </button>
              <button
                class="ask-btn-cancel"
                onClick={() => {
                  setNewUserGuidePref((prev) => ({ ...prev, pending: false, disabled: true }));
                  setShowNewUserGuidePrompt(false);
                  setGuidePromptSnoozed(true);
                }}
              >
                {trans('onboarding.prompt.expert')}
              </button>
              <button
                class="ask-btn-cancel"
                onClick={() => {
                  setShowNewUserGuidePrompt(false);
                  setGuidePromptSnoozed(true);
                }}
              >
                {trans('onboarding.prompt.later')}
              </button>
            </div>
          </div>
        </div>
      )}

      <NewUserGuide
        open={showNewUserGuide}
        steps={newUserGuideSteps}
        onClose={() => {
          setShowNewUserGuide(false);
          setGuidePromptSnoozed(true);
        }}
        onComplete={() => {
          setShowNewUserGuide(false);
          setGuidePromptSnoozed(true);
          setNewUserGuidePref((prev) => ({ ...prev, pending: false, completed: true }));
        }}
      />

      <FeatureAnnouncementHost
        key={auth.userId}
        userId={auth.userId}
        sessionsLoaded={sessionsLoaded}
        hasActiveSession={!!activeSessionInfo}
        blockedByModal={featureAnnouncementBlocked}
        onPendingChange={setFeatureAnnouncementsPending}
      />

      <TeamDiscussionGuide
        open={showTeamDiscussionGuide}
        onDismiss={() => setTeamDiscussionGuidePref((prev) => ({ ...prev, dismissed: true }))}
      />

      {showNewSession && (
        <NewSessionDialog
          ws={wsRef.current}
          serverId={selectedServerId ?? ''}
          onClose={() => setShowNewSession(false)}
          onSessionStarted={(name) => { setActiveSession(name); setShowNewSession(false); }}
          isProviderConnected={isProviderConnected}
          onToast={showSuccessToast}
        />
      )}

      {shareDialogTarget && (
        <ShareSessionDialog
          target={shareDialogTarget}
          fixedTarget={shareDialogTarget.fixedTarget}
          existingServerShares={
            managedSharesState.serverId === shareDialogTarget.serverId
              ? managedSharesState.shares
              : []
          }
          existingServerSharesLoaded={
            managedSharesState.serverId === shareDialogTarget.serverId && managedSharesState.loaded
          }
          onClose={() => setShareDialogTarget(null)}
          onSharesChanged={() => {
            if (shareDialogTarget.serverId === selectedServerIdRef.current) void refreshManagedShares();
          }}
        />
      )}

      {/* Sub-session windows (floating) — only show if not pinned */}
      {retainedWindowSubs.slice(0, mountedWindowCount).map((sub) => {
        const windowVisible = visibleOpenWindowIds.has(sub.id) && !mobileRemoteSurfaceActive && !showTaskMode;
        const activePair = activeSplitPairRef.current?.taskId === activeSplitPairTaskId ? activeSplitPairRef.current : null;
        const pairRole = activePair?.executorSubId === sub.id ? 'executor' : activePair?.auditorSubId === sub.id ? 'auditor' : null;
        return (
          <div
            key={`${selectedServerId ?? ''}:${sub.id}`}
            data-subsession-retained={sub.id}
            style={{ display: windowVisible ? 'contents' : 'none' }}
          >
            <SubSessionWindow
              sub={sub}
              ws={wsRef.current}
              connected={connected}
              daemonOnline={daemonOnline}
              accountScope={accountScope}
              onOpenRemoteDesktop={openRemoteDesktop}
              remoteDesktopCanSetUp={!selectedShareTarget}
              canManageFileShares={canManageServerFileShares}
              active={windowVisible && (isMobile || focusedSubId === sub.id)}
              visible={windowVisible}
              showTaskPairPanel={pairRole !== 'executor'}
              pairTaskTitle={pairRole ? activePair?.title : null}
              pairRole={pairRole}
              taskPairPanelVisitKey={activeSplitPairRef.current?.executorSubId === sub.id ? activeSplitPairTaskId ?? undefined : undefined}
              onClosePairSplit={activeSplitPairTaskId && (
                activeSplitPairRef.current?.executorSubId === sub.id
                || activeSplitPairRef.current?.auditorSubId === sub.id
              ) ? () => {
                const pair = activeSplitPairRef.current;
                if (!pair || pair.taskId !== activeSplitPairTaskId) return;
                handlePairSplit({
                  taskId: pair.taskId,
                  executor: pair.executorSubId,
                  auditor: pair.auditorSubId,
                  action: 'close',
                });
              } : undefined}
              onPendingQuestion={surfaceAskQuestionFromHistory}
              onReconcilePendingQuestions={reconcilePendingQuestionsFromHistory}
              onAskAnswer={(toolUseId, answer, eventId) => submitAskQuestionAnswer(sub.sessionName, toolUseId, answer, eventId)}
              onViewModeChange={handleSubSessionViewModeChange}
              idleFlashToken={idleFlashTokens.get(sub.sessionName) ?? 0}
              onDiff={registerDiffApplyer}
              onHistory={registerHistoryApplyer}
              onMinimize={() => minimizeSubSessionWindow(sub.id)}
              onClose={() => closeSubSessionAndClearMaximized(sub.id)}
              maximized={maximizedSubIds.has(sub.id)}
              onToggleMaximized={() => {
                if (maximizedSubIdsRef.current.has(sub.id)) {
                  restoreSubSession(sub.id);
                } else {
                  maximizeOpenSubSession(sub.id);
                }
              }}
              onRestoreBeforeClose={() => clearSubSessionMaximized(sub.id)}
              getMaximizeBounds={getDesktopMaximizeBounds}
              desktopLayoutCapable={desktopLayoutCapable}
              onRestart={() => restartSubSession(sub.id)}
              onRename={() => {
                setRenameSubTarget({ id: sub.id, label: sub.label ?? null });
              }}
              onSettings={(openIntent) => setSettingsTarget({ sessionName: sub.sessionName, sessionInstanceId: sub.sessionInstanceId ?? undefined, runtimeEpoch: sub.runtimeEpoch ?? undefined, activeModel: sub.activeModel, requestedModel: sub.requestedModel, modelDisplay: sub.modelDisplay, providerId: sub.providerId, subId: sub.id, label: sub.label || '', description: sub.description || '', cwd: sub.cwd || '', type: sub.type, parentSession: sub.parentSession, transportConfig: sub.transportConfig ?? null, supervisionMode: sub.supervisionMode ?? null, openIntent, canControlAutomaticSupervision: false })}
              onShareSession={selectedShareTarget ? undefined : openShareDialogForSession}
              onViewRepo={() => openRepoPage({ sessionId: sub.sessionName, projectDir: sub.cwd, initialTab: 'branches', parentSubId: sub.id })}
              onTransportConfigSaved={(transportConfig) => updateSubLocal(sub.id, { transportConfig })}
              getLatestSession={() => getSubSessionSnapshotById(sub.id) ?? sub}
              onSessionSwitchCommit={(sessionName, baseline, applied) => {
                pendingQuickSwitchCommitsRef.current.set(sessionName, { baseline, applied });
              }}
              onSessionSaved={(fields) => {
                const switchGuard = pendingQuickSwitchCommitsRef.current.get(sub.sessionName) ?? null;
                if (switchGuard) pendingQuickSwitchCommitsRef.current.delete(sub.sessionName);
                setPendingDaemonModelSwitches((prev) => {
                  if (!prev.has(sub.sessionName)) return prev;
                  const next = new Map(prev);
                  next.delete(sub.sessionName);
                  return next;
                });
                updateSubLocal(
                  sub.id,
                  {
                    type: fields.type !== undefined ? fields.type : undefined,
                    runtimeType: fields.type !== undefined ? getSessionRuntimeType(fields.type) : undefined,
                    ...(switchGuard?.applied?.runtimeEpoch !== undefined ? { runtimeEpoch: switchGuard.applied.runtimeEpoch } : {}),
                    ccPresetId: fields.ccPreset !== undefined ? fields.ccPreset : undefined,
                    requestedModel: fields.requestedModel,
                    activeModel: fields.activeModel,
                    modelDisplay: fields.modelDisplay,
                  },
                  switchGuard,
                );
              }}
              onOpenCcPresetManager={!selectedShareTarget && matchingWs ? openCcPresetManager : undefined}
              onLiveSessionStateChange={(liveState) => updateSubLocal(sub.id, {
                state: liveState,
                ...(liveState === 'idle'
                  ? { authoritativeIdleAt: Date.now() }
                  : liveState === 'running'
                    ? { authoritativeIdleAt: undefined }
                    : {}),
              })}
              onPreviewFile={(request) => handlePreviewFileRequest({ ...request, sourcePreviewLive: false })}
              onOpenLocalWebPreview={openLocalWebPreviewFromChat}
              onCloudDocClick={openCloudDocPreview}
              onRemoteDesktopClick={handleOpenRemoteDesktopRef}
              onCollabJump={!selectedShareTarget && !selectedSharedEntryId ? handleCollabJump : undefined}
              zIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.subSession(sub.id), 6000)}
              onFocus={() => bringSubToFront(sub.id)}
              desktopFileBrowserZIndex={getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.subsessionFileBrowser(sub.id), getDesktopWindowZIndex(DESKTOP_WINDOW_IDS.subSession(sub.id), 6000) + 1)}
              onDesktopFileBrowserOpen={() => {
                runVersionSensitiveAction(trans('picker.files'), () => {
                  ensureDesktopWindow(DESKTOP_WINDOW_IDS.subSession(sub.id), {
                    kind: DESKTOP_WINDOW_KINDS.subSession,
                    subId: sub.id,
                    serverId: sub.serverId ?? selectedServerId ?? undefined,
                  });
                  ensureDesktopWindow(DESKTOP_WINDOW_IDS.subsessionFileBrowser(sub.id), {
                    kind: DESKTOP_WINDOW_KINDS.subsessionFileBrowser,
                    parentId: DESKTOP_WINDOW_IDS.subSession(sub.id),
                    subId: sub.id,
                    serverId: sub.serverId ?? selectedServerId ?? undefined,
                  }, { bringToFront: true });
                });
              }}
              onDesktopFileBrowserFocus={() => bringDesktopWindowToFront(DESKTOP_WINDOW_IDS.subsessionFileBrowser(sub.id))}
              onDesktopFileBrowserClose={() => removeDesktopWindow(DESKTOP_WINDOW_IDS.subsessionFileBrowser(sub.id))}
              onInputRef={(el) => registerComposerInputRef(sub.sessionName, el)}
              onChatScrollFn={(fn) => {
                subChatScrollFnsRef.current.set(sub.id, fn);
                if (pendingSubScrollIdsRef.current.has(sub.id)) {
                  runRegisteredSubChatScroll(sub.id, fn, true);
                }
              }}
              onPin={(vm) => pinPanel('subsession', { sessionName: sub.sessionName, viewMode: vm, label: sub.label, serverId: selectedServerId }, () => minimizeSubSessionWindow(sub.id))}
              sessions={quickDelegationSessions}
              subSessions={subSessionsSlim}
              serverId={selectedServerId ?? undefined}
              detectedModelHint={detectedModels.get(sub.sessionName)}
              inP2p={p2pSessionLabels.has(sub.sessionName)}
              sharedState={managedSharedSubSessionStateById.get(sub.id) ?? managedSharedSubSessionStateById.get(sub.sessionName)}
              accentColor={visibleSubSessionAccentColors.get(sub.id) ?? DEFAULT_SUBSESSION_ACCENT_COLOR}
              pendingPrefillText={pendingPrefills[sub.sessionName] ?? null}
              onPendingPrefillApplied={() => setPendingPrefills((prev) => {
                if (!(sub.sessionName in prev)) return prev;
                const next = { ...prev };
                delete next[sub.sessionName];
                return next;
              })}
              pendingTaskQuote={matchesPendingTaskQuoteTarget(pendingTaskQuote, selectedServerId, sub.sessionName, sub.id)
                ? { quote: pendingTaskQuote!.quote, nonce: pendingTaskQuote!.nonce }
                : null}
              onPendingTaskQuoteConsumed={consumePendingTaskQuote}
              pendingVoiceOpenNonce={(windowVisible && !hasBlockingComposerOverlay)
                ? matchesPendingProVoiceTarget(selectedServerId, sub.sessionName, windowVisible && (isMobile || focusedSubId === sub.id))
                : null}
              onPendingVoiceOpenConsumed={consumePendingProVoice}
              pendingCollapseOverlay={matchesPendingTaskPanelCollapse(
                pendingTaskPanelCollapse,
                selectedServerId,
                sub.sessionName,
              ) ? pendingTaskPanelCollapse : null}
              onPendingCollapseConsumed={consumePendingTaskPanelCollapse}
              onVersionSensitiveAction={runVersionSensitiveAction}
            />
          </div>
        );
      })}

      {showDiscussionDialog && wsRef.current && (
        <StartDiscussionDialog
          onStartRequested={handleStartDiscussion}
          defaultCwd={activeSessionInfo?.projectDir}
          existingSessions={subSessions.map((s): SubSessionOption => ({
            sessionName: s.sessionName,
            label: s.label ?? '',
            type: s.type,
          }))}
          savedPrefs={discussionPrefs}
          onClose={() => setShowDiscussionDialog(false)}
        />
      )}

      {pendingQuestions.length > 0 && wsRef.current && (() => {
        const deckItems: AskQuestionDeckItem[] = pendingQuestions.map((pq) => {
          const source = resolveAskQuestionSource(pq.sessionName, sessions, subSessions);
          return {
            pending: pq,
            sourceLabel: source.label,
            sourceParentLabel: source.parentLabel,
            sourceKind: source.kind,
            onJumpToSession: () => jumpToAskQuestionSession(pq.sessionName),
            onSubmit: (answer) => {
              submitAskQuestionAnswer(pq.sessionName, pq.toolUseId, answer, pq.eventId);
            },
            onDismiss: () => {
              dismissPendingQuestionCard(pq.sessionName, pq.toolUseId, pq.eventId);
            },
          };
        });
        const first = deckItems[0]!;
        return (
          <AskQuestionDialog
            pending={first.pending}
            sourceLabel={first.sourceLabel}
            sourceParentLabel={first.sourceParentLabel}
            sourceKind={first.sourceKind}
            onJumpToSession={first.onJumpToSession}
            onSubmit={first.onSubmit}
            onDismiss={first.onDismiss}
            pendingItems={deckItems}
          />
        );
      })()}

      {askAnswerFailure && (
        <AskAnswerFailedDialog
          failure={askAnswerFailure}
          onSendAsMessage={(answer) => {
            wsRef.current?.sendSessionMessage(askAnswerFailure.sessionName, answer);
            setAskAnswerFailure(null);
          }}
          onDismiss={() => setAskAnswerFailure(null)}
        />
      )}

      {serverCtxMenu?.server && (() => {
        const isOwned = ownedServerIdsRef.current.has(serverCtxMenu.server.id);
        return (
          <ServerContextMenu
            x={serverCtxMenu.x}
            y={serverCtxMenu.y}
            pinned={pinnedServerIds.has(serverCtxMenu.server.id)}
            folded={foldedServerIds.has(serverCtxMenu.server.id)}
            onToggleFold={() => toggleServerFolded(serverCtxMenu.server.id)}
            pushMuted={!effectivePushEnabledServerIdSet.has(serverCtxMenu.server.id)}
            onTogglePin={() => toggleServerPinned(serverCtxMenu.server.id)}
            onTogglePushMute={
              isOwned
                ? () => void handleToggleServerPushMute(serverCtxMenu.server.id)
                : undefined
            }
            onRename={isOwned ? () => setRenameServerTarget(serverCtxMenu.server) : undefined}
            onEditRemark={isOwned ? () => setRemarkServerTarget(serverCtxMenu.server) : undefined}
            onShare={isOwned ? () => openShareDialogForServer(serverCtxMenu.server) : undefined}
            onUpgrade={isOwned ? () => handleUpgradeDaemon(serverCtxMenu.server) : undefined}
            onUpgradeAll={isOwned && servers.length > 1 ? handleUpgradeAll : undefined}
            onDelete={isOwned ? () => setDeleteTarget(serverCtxMenu.server) : undefined}
            onClose={() => setServerCtxMenu(null)}
          />
        );
      })()}

      {daemonUpgradeConfirmTarget && (
        <DaemonUpgradeConfirmDialog
          busySessions={busyDaemonSessionCount}
          targetCount={daemonUpgradeConfirmTarget === 'all' ? servers.length : 1}
          blockedReason={daemonUpgradeConfirmTarget === 'all' ? null : daemonUpgradeConfirmBlocked.reason}
          blockedSessionNames={daemonUpgradeConfirmBlocked.sessionNames}
          onCancel={() => setDaemonUpgradeConfirmTarget(null)}
          onConfirm={() => void confirmDaemonUpgrade()}
        />
      )}

      {renameServerTarget && (
        <RenameServerDialog
          key={renameServerTarget.id}
          serverName={renameServerTarget.name}
          onConfirm={(name) => confirmRenameServer(renameServerTarget, name)}
          onCancel={() => setRenameServerTarget(null)}
        />
      )}

      {renameSubTarget && (
        <SubSessionRenameDialog
          targetId={renameSubTarget.id}
          initialLabel={renameSubTarget.label}
          exists={subSessions.some((sub) => sub.id === renameSubTarget.id)}
          onSubmit={(id, label) => renameSubSession(id, label ?? '')}
          onClose={() => setRenameSubTarget(null)}
        />
      )}

      {remarkServerTarget && (
        <EditServerRemarkDialog
          key={remarkServerTarget.id}
          serverName={remarkServerTarget.name}
          initialRemark={remarkServerTarget.remark}
          onConfirm={(remark) => confirmUpdateServerRemark(remarkServerTarget, remark)}
          onCancel={() => setRemarkServerTarget(null)}
        />
      )}

      {deleteTarget && (
        <DeleteServerDialog
          serverName={deleteTarget.name}
          onConfirm={() => handleDeleteServer(deleteTarget)}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {showCcPresetManager && selectedServerId && !selectedShareTarget && matchingWs && (
        <CcPresetManagerDialog
          ws={matchingWs}
          onClose={() => setShowCcPresetManager(false)}
          onToast={showSuccessToast}
        />
      )}

      {showSubDialog && canCreateSubSession && (
        <StartSubSessionDialog
          ws={wsRef.current}
          serverId={selectedServerId ?? undefined}
          defaultCwd={activeSessionInfo?.projectDir}
          allowedAgentTypes={poolAddTarget ? getSupportedSupervisionBackendOptions() : undefined}
          overlayClassName={poolAddTarget ? 'session-settings-child-overlay' : undefined}
          isProviderConnected={isProviderConnected}
          getRemoteSessions={getRemoteSessions}
          refreshSessions={refreshSessions}
          onToast={showSuccessToast}
          onStart={async (type, shellBin, cwd, label, extra) => {
            setShowSubDialog(false);
            setPoolAddTarget(null);
            const { launchCount, ...cleanExtra } = extra ?? {};
            const count = typeof launchCount === 'number' && launchCount > 1 ? launchCount : 1;
            const effectiveParent = (cleanExtra.parentSession as string | undefined)
              ?? activeSession
              ?? canonicalSharedSessionName
              ?? undefined;
            // A single launch keeps the existing auto-generated label exactly as
            // before (create() derives it). A multi-launch pre-computes every
            // label up front instead of relying on create()'s own duplicate-label
            // suffixing, which reads subSessions from this closure and would see
            // the SAME stale list (and mint the SAME suffix) for every iteration.
            const siblings = subSessions.filter((s) => s.parentSession === (effectiveParent ?? null));
            const iterationLabels = computeAutoLaunchLabels(siblings, type, label, count);
            for (let i = 0; i < iterationLabels.length; i++) {
              const iterationLabel = iterationLabels[i];
              let iterationExtra = cleanExtra;
              if (effectiveParent && iterationExtra.parentSession === undefined) {
                iterationExtra = { ...iterationExtra, parentSession: effectiveParent };
              }
              if (count > 1 && typeof iterationExtra.ocSessionKey === 'string' && iterationExtra.ocSessionKey) {
                iterationExtra = { ...iterationExtra, ocSessionKey: `${iterationExtra.ocSessionKey}-${i + 1}` };
              }
              const passedExtra = Object.keys(iterationExtra).length > 0 ? iterationExtra : undefined;
              const sub = await createSubSession(type, shellBin, cwd, iterationLabel, passedExtra);
              if (sub) {
                setOpenSubIds((prev) => new Set([...prev, sub.id]));
                bringSubToFront(sub.id);
              }
            }
          }}
          onClose={() => {
            setShowSubDialog(false);
            setPoolAddTarget(null);
          }}
        />
      )}

      {settingsTarget && selectedServerId && (() => {
        return (
        <SessionSettingsDialog
          surface={settingsTarget.openIntent?.surface === 'supervision' ? 'supervision' : 'session'}
          serverId={selectedServerId}
          sessionName={settingsTarget.sessionName}
          subSessionId={settingsTarget.subId}
          label={settingsTarget.label}
          description={settingsTarget.description}
          cwd={settingsTarget.cwd}
          type={settingsTarget.type}
          parentSession={settingsTarget.parentSession}
          canControlAutomaticSupervision={settingsTarget.canControlAutomaticSupervision}
          transportConfig={settingsTarget.transportConfig}
          supervisionMode={settingsTarget.supervisionMode}
          sessionInstanceId={settingsTarget.sessionInstanceId}
          runtimeEpoch={settingsTarget.runtimeEpoch}
          activeModel={settingsTarget.activeModel}
          requestedModel={settingsTarget.requestedModel}
          modelDisplay={settingsTarget.modelDisplay}
          providerId={settingsTarget.providerId}
          projectKey={settingsIdentityProjectKey(settingsTarget, sessions, subSessions)}
          peerAuditSessions={peerAuditSettingsSessions}
          poolSessionDialogOpen={poolAddTarget != null}
          onAddPoolSession={canCreateSubSession ? (pool) => {
            setPoolAddTarget(pool);
            setShowSubDialog(true);
          } : undefined}
          openIntent={settingsTarget.openIntent}
          ws={wsRef.current}
          onClose={() => setSettingsTarget(null)}
          onSaved={(fields) => {
            if (settingsTarget.subId) {
              // Sub-session: update local state to reflect saved label/description/cwd
              updateSubLocal(settingsTarget.subId, {
                type: fields.type !== undefined ? fields.type : undefined,
                runtimeType: fields.type !== undefined ? getSessionRuntimeType(fields.type) : undefined,
                ...(fields.type !== undefined && !isPresetCompatibleCrossSdkSwitch(settingsTarget.type, fields.type)
                  ? { ccPresetId: null }
                  : {}),
                label: fields.label !== undefined ? (fields.label ?? null) : undefined,
                description: fields.description !== undefined ? (fields.description ?? null) : undefined,
                cwd: fields.cwd !== undefined ? (fields.cwd ?? null) : undefined,
                transportConfig: fields.transportConfig !== undefined ? fields.transportConfig : undefined,
                requestedModel: fields.requestedModel,
                activeModel: fields.activeModel,
                modelDisplay: fields.modelDisplay,
              });
            } else {
              // Main session: update sessions list with saved fields
              setSessions((prev) => prev.map((s) => {
                if (s.name !== settingsTarget.sessionName) return s;
                const updated = { ...s };
                if (fields.type !== undefined) {
                  updated.agentType = fields.type;
                  updated.runtimeType = getSessionRuntimeType(fields.type);
                  if (fields.type !== s.agentType) delete updated.qwenModel;
                  if (!isPresetCompatibleCrossSdkSwitch(s.agentType, fields.type)) delete updated.ccPreset;
                }
                if (fields.label !== undefined) updated.label = fields.label ?? null;
                if (fields.description !== undefined) updated.description = fields.description ?? null;
                if (fields.cwd !== undefined) updated.projectDir = fields.cwd ?? updated.projectDir;
                if (fields.transportConfig !== undefined) updated.transportConfig = fields.transportConfig;
                if (fields.requestedModel === null) delete updated.requestedModel;
                else if (fields.requestedModel !== undefined) updated.requestedModel = fields.requestedModel;
                if (fields.activeModel === null) delete updated.activeModel;
                else if (fields.activeModel !== undefined) updated.activeModel = fields.activeModel;
                if (fields.modelDisplay === null) delete updated.modelDisplay;
                else if (fields.modelDisplay !== undefined) updated.modelDisplay = fields.modelDisplay;
                return updated;
              }));
            }
          }}
        />
        );
      })()}

      {cloneSessionTarget && selectedServerId && (
        <CloneSessionGroupDialog
          ws={wsRef.current}
          serverId={selectedServerId}
          sourceSession={sessions.find((session) => session.name === cloneSessionTarget.name) ?? cloneSessionTarget}
          sessions={sessions}
          subSessions={subSessions}
          onClose={() => setCloneSessionTarget(null)}
        />
      )}

      {pendingSharedPayload && (
        <ShareTargetModal
          payload={pendingSharedPayload}
          servers={orderedServers.map((s) => ({ id: s.id, name: s.name }))}
          selectedServerId={selectedServerId}
          sessions={visibleMainSessions}
          activeSession={activeSession}
          sessionsLoading={!sessionsLoaded && visibleMainSessions.length === 0 && Boolean(selectedServerId)}
          onSelectServer={handleSelectServerForShare}
          onSelectSession={handleConfirmShareTargetSession}
          onClose={() => handleDismissSharedPayload(pendingSharedPayload.id)}
        />
      )}

      {appUpdateNotice?.required && !appUpdateNotice.blocking && !appUpdateNotice.dismissed && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 10050,
            width: 'min(360px, calc(var(--imcodes-ui-vw, 100vw) - 32px))',
            background: '#14181f',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            borderRadius: 10,
            boxShadow: '0 18px 42px rgba(0,0,0,0.55)',
            padding: 14,
            color: '#e2e8f0',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 700 }}>{trans('appUpdate.banner_title', { defaultValue: 'IM.codes has been updated' })}</div>
          <div style={{ fontSize: 12, color: '#94a3b8', lineHeight: 1.45 }}>
            {trans('appUpdate.banner_body', { defaultValue: 'Refresh to use the latest version. Your sessions will stay available.' })}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button class="btn btn-secondary" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setAppUpdateNotice((prev) => prev ? { ...prev, dismissed: true } : prev)}>
              {trans('appUpdate.later', { defaultValue: 'Later' })}
            </button>
            <button class="btn btn-primary" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => { void reloadForAppUpdate(); }}>
              {appUpdateNotice.otaReady
                ? trans('pc_app_update.restart_and_update', { defaultValue: 'Restart & Update' })
                : trans('appUpdate.refresh', { defaultValue: 'Refresh' })}
            </button>
          </div>
        </div>
      )}

      {appUpdateNotice?.required && appUpdateNotice.blocking && (
        <div
          role="alertdialog"
          aria-modal="true"
          style={{
            position: 'fixed',
            inset: 0,
            width: 'var(--imcodes-ui-vw, 100%)',
            height: 'var(--vvh, var(--imcodes-ui-dvh))',
            boxSizing: 'border-box',
            zIndex: 10060,
            background: 'rgba(4, 6, 10, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            style={{
              width: 'min(460px, 100%)',
              background: '#14181f',
              border: '1px solid rgba(255, 255, 255, 0.16)',
              borderRadius: 12,
              boxShadow: '0 24px 60px rgba(0,0,0,0.55)',
              padding: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              color: '#e2e8f0',
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 800 }}>
              {appUpdateNotice.reason === 'chunk_load_failed'
                ? trans('appUpdate.chunk_title', { defaultValue: 'Refresh required' })
                : trans('appUpdate.blocking_title', { defaultValue: 'Refresh before continuing' })}
            </div>
            <div style={{ fontSize: 13, color: '#cbd5e1', lineHeight: 1.55 }}>
              {appUpdateNotice.reason === 'chunk_load_failed'
                ? trans('appUpdate.chunk_body', { defaultValue: 'This page is running an older frontend and could not load a required app file. Refresh to recover cleanly.' })
                : trans('appUpdate.blocking_body', {
                  defaultValue: '{{feature}} needs the latest frontend after the server update. Refresh to continue without the panel getting stuck.',
                  feature: appUpdateNotice.featureLabel ?? trans('common.this_feature', { defaultValue: 'This feature' }),
                })}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              {appUpdateNotice.reason !== 'chunk_load_failed' && (
                <button class="btn btn-secondary" onClick={() => setAppUpdateNotice((prev) => prev ? { ...prev, blocking: false, dismissed: true } : prev)}>
                  {trans('common.cancel', { defaultValue: 'Cancel' })}
                </button>
              )}
              <button class="btn btn-primary" onClick={() => { void reloadForAppUpdate(); }}>
                {appUpdateNotice.otaReady
                  ? trans('pc_app_update.restart_and_update', { defaultValue: 'Restart & Update' })
                  : trans('appUpdate.refresh_continue', { defaultValue: 'Refresh and continue' })}
              </button>
            </div>
          </div>
        </div>
      )}

      <DownloadTransferCenter />

      <CapabilityOperationNotice serverId={selectedServerId} />

      <RemoteDesktopWindowBlockedNotice />

      <CloudDocsWindowBlockedNotice />

      <NewDevicePushPrompt
        server={activeNewDevicePushPrompt}
        busy={newDevicePushSaving}
        onEnable={() => void handleRespondToNewDevicePushPrompt('enable')}
        onKeepMuted={() => void handleRespondToNewDevicePushPrompt('mute')}
        onDismiss={() => void handleRespondToNewDevicePushPrompt('dismiss')}
      />

      {(() => {
        const isAllowedWatermarkTarget =
          serverSwitchWatermark?.switchKind === 'server'
          || selectedShareTarget === null
          || selectedShareTarget.kind === 'server';
        const isPendingSharedTarget =
          serverSwitchWatermark !== null
          && serverSwitchWatermark.switchKind === 'server'
          && Boolean(
            serverSwitchWatermark.sharedEntryId
            && openingSharedEntryId === serverSwitchWatermark.sharedEntryId,
          );
        const watermarkTargetMatches =
          serverSwitchWatermark !== null
          && !manualDashboard
          && isAllowedWatermarkTarget
          && selectedServerId === serverSwitchWatermark.serverId
          && !isPendingSharedTarget;
        const isPendingSharedWatermark =
          isPendingSharedTarget
          && (manualDashboard || selectedServerId !== serverSwitchWatermark.serverId);
        const watermarkSessionName = watermarkTargetMatches
          ? (serverSwitchWatermark.sessionName !== undefined
            ? serverSwitchWatermark.sessionName
            : (activeSessionInfo
              ? (activeSessionInfo.label || activeSessionInfo.project || activeSessionInfo.name)
              : null))
          : null;
        const watermarkFallbackLabel = watermarkTargetMatches && !watermarkSessionName && !activeSessionInfo
          ? (sessionsLoaded
            ? trans('session.no_session', { defaultValue: 'No session' })
            : trans('common.loading', { defaultValue: 'Loading…' }))
          : isPendingSharedWatermark
            ? trans('common.loading', { defaultValue: 'Loading…' })
            : null;
        const mobileSwipeTargetInputRef = {
          current: {
            servers: unfoldedServers,
            currentServerId: sharedOpenIntentRef.current?.serverId ?? selectedServerId,
            hasActiveShareTarget: selectedShareTarget !== null,
            tabs: orderedVisibleMainSessions,
            activeSession,
            selectedServerId,
            manualDashboard,
          },
        };
        return (
          <>
            {isMobile && (
              <MobileSwipeHudOverlay
                ref={mobileSwipeHudRef}
                navInputRef={mobileSwipeTargetInputRef}
              />
            )}
            <ServerSwitchWatermark
              visible={serverSwitchWatermark !== null}
              triggerKey={serverSwitchWatermark?.nonce ?? 0}
              serverName={serverSwitchWatermark?.serverName ?? ''}
              sessionName={watermarkSessionName}
              switchKind={serverSwitchWatermark?.switchKind}
              fallbackLabel={watermarkFallbackLabel}
              shortcutKeycaps={serverSwitchWatermark?.shortcutKeycaps}
              onDismiss={dismissServerSwitchWatermark}
            />
          </>
        );
      })()}

      {/* First-install native UI scale onboarding card */}
      <UiScaleOnboardingCard />

      <QrScannerDialog
        open={showQrScanner}
        expectedOrigin={auth?.baseUrl ?? nativeServerUrl}
        onClose={() => setShowQrScanner(false)}
        onScanned={(payload) => {
          setShowQrScanner(false);
          setQrAuthModalTarget({ sessionId: payload.sessionId, qrSecret: payload.qrSecret });
        }}
      />

      {qrAuthModalTarget && (
        <QrAuthConfirmModal
          sessionId={qrAuthModalTarget.sessionId}
          qrSecret={qrAuthModalTarget.qrSecret}
          onClose={() => setQrAuthModalTarget(null)}
          onConfirmed={() => {
            void loadServers();
            void reloadMachines();
          }}
        />
      )}

      <OpenSpecAutoStopConfirmDialog
        open={openSpecAutoStopConfirmTarget !== null}
        message={trans('openspec.auto.confirm_stop')}
        cancelLabel={trans('common.cancel')}
        confirmLabel={trans('common.confirm')}
        onClose={() => setOpenSpecAutoStopConfirmTarget(null)}
        onConfirm={handleConfirmOpenSpecAutoStop}
      />

      {/* Toasts: idle completions + CC notifications */}
      {toasts.length > 0 && (
        <div class="toast-container">
          {toasts.map((t) => (
            <div
              key={t.id}
              class={`toast toast-${t.kind}`}
              role={t.kind === 'error' ? 'alert' : undefined}
              onClick={() => {
                if (t.openRepoLatest) {
                  const focus = {
                    token: Date.now(),
                    failedJobName: t.failedJobName,
                    failedStepName: t.failedStepName,
                  };
                  openRepoPage({ sessionId: t.sessionName || activeSession, initialTab: 'actions' });
                  setRepoFocusLatestAction(focus);
                }
                if (t.sessionName) {
                  // Reuse push notification navigation — handles sub-sessions, parent activation, etc.
                  window.dispatchEvent(new CustomEvent('deck:navigate', {
                    detail: { session: t.sessionName, serverId: selectedServerId },
                  }));
                }
                if (t.sessionName) {
                  dismissIdleAlerts([t.sessionName]);
                }
                setToasts((prev) => prev.filter((x) => x.id !== t.id));
              }}
            >
              <span class="toast-icon">{t.kind === 'notification' ? '🔔' : t.kind === 'error' ? '⚠' : '✓'}</span>
              <span class="toast-body">
                {t.kind === 'idle' ? (
                  <><strong>{t.project}</strong> {trans('toast.finished')}</>
                ) : t.kind === 'success' ? (
                  <strong>{t.title}</strong>
                ) : (
                  <><strong>{t.title || t.project}</strong>{t.message ? <> — {t.message}</> : null}</>
                )}
              </span>
              <button class="toast-close" onClick={(e) => { e.stopPropagation(); setToasts((prev) => prev.filter((x) => x.id !== t.id)); }}>✕</button>
            </div>
          ))}
        </div>
      )}
    </div>
    </AskQuestionDismissContext.Provider>
    </NodeGroupsNavContext.Provider>
    </ChatMachinePresenceProvider>
  );
}
