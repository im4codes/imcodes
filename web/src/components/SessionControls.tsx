import type { R2UploadPhase } from '../r2-resumable-upload.js';
import { useState, useRef, useEffect, useLayoutEffect, useCallback, useContext, useMemo, useImperativeHandle } from 'preact/hooks';
import { createPortal, forwardRef, memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type { ComponentChildren, JSX, RefObject } from 'preact';
import type { WsClient, ServerMessage, TimelineEvent } from '../ws-client.js';
import type { SessionInfo } from '../types.js';
import { QuickInputPanel } from './QuickInputPanel.js';
import { getNavigableHistory } from './QuickInputPanel.js';
import type { UseQuickDataResult, QuickInputTab } from './QuickInputPanel.js';
import {
  getModelCommandSuggestions,
  getQuickCommandDescriptionKey,
  getQuickPhraseSuggestions,
  getSlashCommandSuggestions,
  matchModelCommandTrigger,
  matchQuickPhraseTrigger,
  matchSlashCommandTrigger,
} from '../quick-commands.js';
import { FileBrowser } from './file-browser-lazy.js';
import { useNodeGroupsNav } from './node-groups-nav.js';
import { CloneSessionGroupDialog } from './CloneSessionGroupDialog.js';
import { ConfirmButton } from './ConfirmButton.js';
import { useSwipeBack } from '../hooks/useSwipeBack.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { consumePendingCeoDraft, useOpcHubTransientState } from '../stores/opc-hub-store.js';
import { useListboxNavigation } from '../hooks/useListboxNavigation.js';
import { FILE_RELAY_MODE, type FileRelayMode } from '@shared/r2-relay.js';
import {
  getCurrentServerDefaultUploadTransport,
  getFileRelayUser,
  isServerR2RelayEnabled,
  readServerDefaultUploadTransport,
  saveServerDefaultUploadTransport,
  subscribeR2RelayState,
} from '../r2-relay-preference.js';
import { SessionActionMenuIcon } from './SessionActionMenuIcon.js';
import { SupervisionHeartbeatBadge } from './SupervisionHeartbeatBadge.js';
import * as VoiceInput from './VoiceInput.js';
import * as RemoteVoiceClient from '../remote-voice-client.js';
import type { RemoteVoiceProviderInfo } from '@shared/remote-voice.js';
import { getLocalPcAppRemoteDeviceId } from '../remote-voice-provider.js';
import { formatRemoteEngineOptionLabel, resolveRemoteVoiceEngineOptions } from '../voice-engine-options.js';
import { normalizeVoiceWaveformLevel } from '../voice-waveform.js';
import { CollapsedQueuedPill } from './CollapsedQueuedPill.js';
import {
  formatActiveVoiceServiceLabel,
  formatRemoteVoiceFallbackReason,
  getActiveVoiceServiceFrom,
  getPendingFallbackDrainBudgetMsFrom,
  isIosNativePlatform,
  subscribeActiveVoiceServiceFrom,
  type ActiveVoiceServiceInfo,
} from '../voice-recognition-backend.js';
import { VoiceOverlay } from './VoiceOverlay.js';
import {
  createInlineVoiceHudLevelChannel,
  InlineVoiceHud,
  usePcAppVoiceHudMount,
  type InlineVoiceHudLevelChannel,
} from './InlineVoiceHud.js';
import { hasNativeProPlugin, polishTranscriptViaNativePro, triggerNativeProHapticSignature } from '../pro-extension.js';
import {
  encodeVoiceHotwordProjectKey,
  hasVoiceHotwordsSettingsHandler,
  openVoiceHotwordsSettings,
  type VoiceHotwordProjectInput,
} from '../voice-hotwords.js';
import {
  VoiceStreamingRobot,
  applyVoiceRobotLevel,
  clampVoiceRobotLevel,
  clearVoiceRobotLevel,
} from './VoiceStreamingRobot.js';
import { moveCaretToEnd, registerComposerFocusHandler, type FocusComposerOptions } from '../util/composer-focus.js';
import { triggerHaptic } from '../util/haptics.js';
import { formatByteSize } from '../util/byte-size.js';
import { INLINE_PASTE_TEXT_CHAR_LIMIT } from '../composer-inline-limit.js';
import {
  computeMobileKeyboardMaxHeight,
  encodeImeEditingKeyToTerminalInput,
  encodeRemoteDesktopKeyToTerminalInput,
} from '../remote-desktop-keyboard.js';
import { MobileComputerKeyboard } from './MobileComputerKeyboard.js';
import {
  useIosNativePasteOverlay,
  type IosPasteOutcome,
} from '../hooks/useIosNativePasteOverlay.js';
import {
  isIosNativePasteControlSupported,
  isNativeIosRuntime,
} from '../util/ios-paste-control.js';
import { readChatClipboardText } from '../util/dom-to-text.js';
import { isMacPlatform } from '../keyboard-shortcuts.js';
import {
  DICTATION_DRAFT_SAVE_INTERVAL_MS,
  deleteOwnedVoiceDictationDraft,
  preserveConflictingVoiceDictationDraft,
  readVoiceDictationDraft,
  writeOwnedVoiceDictationDraft,
} from '../voice-dictation-draft.js';
import {
  buildNotepadInlineMessage,
  buildNotepadTranscriptFileName,
  needsNotepadTranscriptAttachment,
  readVoiceNotepadDraft,
  type VoiceNotepadSendOutcome,
  type VoiceNotepadSendRequest,
} from '../voice-notepad.js';
import { AtPicker } from './AtPicker.js';
import { SkillSparkIcon } from '../chat-path-actions.js';
import { ChatMachinePresenceContext } from '../chat-machine-presence.js';
import { resolveMachineReferenceMachine } from '../remote-desktop-open.js';
import {
  COMPOSER_CARET_ANCHOR,
  COMPOSER_TOKEN_KIND_ATTR,
  COMPOSER_TOKEN_RAW_ATTR,
  appendComposerSegmentNodes,
  computeAtomicTokenDeletion,
  computeTokenCaretJump,
  ensureComposerTokenCaretAnchors,
  expandSelectionToTokenBoundaries,
  findClosestComposerTokenElement,
  isComposerTokenElement,
  logicalOffsetToDomTextOffset,
  needsComposerTokenDomSync,
  rangeIntersectsComposerToken,
  renderTextIntoComposerElement,
  resolveAdjacentTokenTextPoint,
  stripComposerCaretAnchors,
  type ComposerMachinePresence,
  type ComposerTokenRenderOptions,
} from '../util/composer-inline-tokens.js';
import { listAgentSkills } from '../api/agent-skills.js';
import type { AgentSkillEntry } from '@shared/agent-skills.js';
import {
  agentSkillSourceLabel,
  buildAgentSkillMarker,
  deduplicateAgentSkillMarkersAgainstText,
  deduplicateAgentSkills,
  filterAgentSkills,
  parseAgentSkillMarkers,
} from '@shared/agent-skill-references.js';
import { FS_SESSION_ROOT_PATH } from '../../../src/shared/transport/fs.js';
import { CURSOR_HEADLESS_MODEL_IDS } from '../../../src/shared/models/options.js';
import { QuickAgentDelegationDialog, type QuickAgentDelegationCandidate } from './QuickAgentDelegationDialog.js';
import { getActiveCssZoom, UI_SCALE_EVENT } from '../ui-scale.js';
import { clientPointToRectSpace, resolveCssZoomMetrics } from '../remote-desktop-coords.js';
import {
  applyContentEditableCaretTarget,
  placeContentEditableCaretAtPoint,
  resolveContentEditableCaretAtPoint,
} from '../zoom-caret.js';
import { useAliases } from '../hooks/useAliases.js';
import { insertAliasMarkerAtCaret } from '../util/alias-insert.js';
import { buildAliasSendExtra } from '../util/alias-send.js';
import { filterMachines, useMachines } from '../hooks/useMachines.js';
import { filterCollabServers, useCollabServers, type CollabServerOption } from '../hooks/useCollabServers.js';
import { buildServerComposerReference } from '@shared/server-reference.js';
import { matchInlineServerTrigger, stripInlineServerTrigger } from '../util/server-trigger.js';
import { buildServerSendExtra } from '../util/server-send.js';
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_SEND_STATUS,
  buildQuickCollabAllComposerReference,
  buildQuickCollabComposerReference,
  buildQuickCollabCouncilComposerReference,
  isQuickCollabAllMarker,
  isQuickCollabCouncilMarker,
  isQuickCollabSubSessionKey,
  parseLeadingQuickCollabMentions,
  resolveQuickCollabMainSessionDisplayName,
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import {
  QUICK_COLLAB_OPEN_MANAGER_EVENT,
  useQuickCollabAgents,
} from '../hooks/useQuickCollabAgents.js';
import { useAdvisoryCouncilMentions } from '../hooks/useAdvisoryCouncilMentions.js';
import { sendQuickCollabMessage } from '../api/quick-collab.js';
import {
  buildQuickCollabOriginAttachments,
  injectAttachmentRefsIntoDisplayText,
  prependAttachmentRefsToBody,
} from '../util/quick-collab-attachment-fanout.js';
import {
  buildQuickCollabSendExtra,
  formatQuickCollabQuotesPrefix,
  injectQuoteBlockIntoDisplayText,
} from '../util/quick-collab-send.js';
import { QuickCollabAgentsModal } from './QuickCollabAgentsModal.js';
import {
  formatOtherGroupBadge,
  type GroupedMachineSearchResult,
  MACHINE_GROUP_ALL,
  machineGroupsOf,
  machinesInGroup,
  resolveMachineGroup,
  searchMachinesAcrossGroups,
  stepMachineGroupTab,
  useRememberedMachineGroup,
} from '../machine-grouping.js';
import { MachineGroupTabs } from './MachineGroupTabs.js';
import { insertMachineMarkerAtCaret, insertPlainTextAtCaret } from '../util/machine-insert.js';
import { buildMachineSendExtra } from '../util/machine-send.js';
import { buildPinnedMachineEntries, type PinnedMachineEntry } from '../util/machine-targets.js';
import {
  isInlineMachineQueryPaste,
  matchInlineMachineTrigger,
  stripInlineMachineTrigger,
} from '../util/machine-trigger.js';
import {
  MACHINE_IDENTITY_UNAVAILABLE,
  buildMachineComposerReference,
  convertRemoteDesktopCitationsToComposerReferences,
} from '@shared/machine-reference.js';
import type { MachineListItem } from '../api/machines.js';
import { canOpenRemoteDesktopMachine } from '../remote-desktop-profile.js';
import { openRemoteDesktopWindow } from '../remote-desktop-window.js';
import { buildAliasMarker, parseAliasMarkers } from '@shared/alias-types.js';
import { formatCloudDocCitation } from '@shared/cloud-docs.js';
import { filterTaskPairReferences, matchTaskPairReferenceTrigger, openTaskPairReferences, replaceTaskPairReferenceTrigger, taskPairReferenceStatusKey, type TaskPairReference } from '../util/task-pair-reference.js';
import {
  filterCloudDocReferences,
  matchInlineCloudDocTrigger,
  mergeCloudDocReferences,
  normalizeCloudDocReferences,
  replaceInlineCloudDocTrigger,
  type CloudDocReferenceItem,
} from '../util/cloud-doc-reference.js';
import { CODEX_FAST_OFF_COMMAND, isCodexFastServiceTier } from '@shared/codex-service-tier.js';
import {
  computeModelDropdownStyle,
  readSafeAreaBottomPx,
  readSafeAreaLeftPx,
  readSafeAreaRightPx,
  readSafeAreaTopPx,
  resolveQuickSdkDropdownOptions,
} from '../util/model-dropdown-style.js';

export { computeModelDropdownStyle, resolveQuickSdkDropdownOptions };
import { isHttpFileRelayDisabledError, isInsufficientCapacityError } from '../upload-error.js';
import { MobileDpad, DPAD_ARROW_SEQUENCES } from './MobileDpad.js';
import { P2pConfigPanel } from './P2pConfigPanel.js';
import { useExecutionRouting } from '../hooks/useExecutionRouting.js';
import { boundedVisualViewportHeight, createSettledViewportUpdater } from '../visual-viewport.js';
import { getMobileKeyboardState, measureMobileKeyboardShrink } from '../mobile-keyboard.js';
import { buildExecutionTemplateLabel } from '../execution-template-label.js';
import { formatLabel, formatSessionTabLabel } from '../format-label.js';
import { buildOpenSpecTaskDeliveryPrompt, validateOpenSpecChangeSlug } from '@shared/openspec-auto-deliver.js';
import { OpenSpecAutoDeliverLauncher } from './OpenSpecAutoDeliver.js';
import { OpenSpecChangeRow } from './OpenSpecChangeRow.js';
import { requestActiveTimelineRefreshAfterUserAction } from '../hooks/useTimeline.js';
import { isIncognitoTimelineSession } from '../incognito-session-registry.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import { isRecommendedCombo, useP2pCustomCombos } from './p2p-combos.js';
import { parseBooleanish, usePref } from '../hooks/usePref.js';
import { useSupervisorDefaults } from '../hooks/useSupervisorDefaults.js';
import { useNonDeveloperMode, useNonDevSupervisionDisabledSessions } from '../hooks/useNonDeveloperMode.js';
import { SUPERVISION_AUTO_RESOLVE_ERROR } from '@shared/supervision-auto-resolve.js';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS, PREF_KEY_P2P_COMBO_CONFIRM_SKIP, p2pSessionConfigLegacyPrefKeys, p2pSessionConfigPrefKey } from '../constants/prefs.js';
import { VoiceMicIcon, type VoiceMicVisualMode } from './ActionIcons.js';
import { parseP2pSavedConfig, serializeP2pSavedConfig } from '../preferences/p2p-config-pref.js';
import { cancelSessionViaHttp, deleteAttachment, listCloudDocsApi } from '../api.js';
import { getPrimaryRelayOrigin, normalizeRelayOrigin } from '../multi-relay.js';
import { dispatchSessionSend } from '../session-send-transport.js';
import {
  cancelReconnectOutboxEntry,
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  getReconnectOutboxEntries,
  hasPendingReconnectOutboxEntries,
  hasReconnectOutboxEntry,
  isUnsentLocalOutboxEntry,
  markReconnectOutboxEntryHttpAccepted,
  markReconnectOutboxEntryRetryable,
  promoteAwaitingQueuedEntriesForTarget,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
  scheduleCoalescedTargetFlush,
  settleAwaitingLiveQueuedEntriesForScope,
  settleReconnectOutboxEntry,
  shouldTreatDuplicateAckAsAccepted,
  subscribeReconnectOutboxScope,
  updateReconnectOutboxEntryText,
} from '../util/reconnect-send-outbox.js';
import {
  formatSessionSendErrorMessage,
  isRetryableCommandFailedReason,
  isTerminalSessionSendError,
} from '../util/send-error-classification.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { SHARE_CANCEL_FAILED_EVENT, notifyShareCancelFailure, shareCancelFailureFromHttpError, trackShareCancelCommand } from '../share-cancel-feedback.js';
import { ComposerAttachmentBadge } from './ComposerAttachmentBadge.js';
import { forgetAttachmentPreview, getAttachmentPreviewScopeKey, rememberAttachmentPreview } from '../attachment-preview-cache.js';
import { buildTargetAccountKey, resolveStickyTargetAccountUserId, type StickyTargetAccountEntry } from '../stores/auth-scope.js';
import { safeSessionStorageGetItem, safeSessionStorageRemoveItem, safeSessionStorageSetItem } from '../local-storage-quota.js';
import { attachmentDownloadId } from '../attachment-refs.js';
import { formatTransferBytes, formatTransferDuration } from '../util/transfer-format.js';
import { DIRECT_FILE_TRANSFER_ERROR } from '@shared/direct-file-transfer.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import { getPcAppBridge, isAndroidDevice, isNativeMacDesktop, isPcAppInlineVoiceSupported, isPcAppVoicePermissionsGranted, type PcAppLocalNodeStatus, type PcAppVoiceInputDevice } from '../native-platform.js';
import { setBackgroundTransferKeepAliveLabels } from '../background-transfer-keepalive.js';
import { getUploadBackgroundEpoch, isUploadEnvironmentSuspended, subscribeToNativeUploadResume } from '../upload-suspend-wait.js';
import {
  deletePendingUpload,
  listPendingUploadsForKey,
  PENDING_UPLOAD_MAX_FILE_BYTES,
  persistPendingUploadFile,
} from '../pending-upload-store.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { registerMacVoiceComposerHandler } from '../mac-voice-shortcut.js';
import { DirectFileTransferFailure, FILE_UPLOAD_TRANSPORT_MODE, prewarmDirectFileLease, resolveResumableUploadIdentity, uploadFileWithDirectFallback, type FileUploadTransportMode } from '../direct-file-transfer.js';
import { autoResolveSessionSupervision, patchSessionSupervision } from '../api.js';
import {
  isImeComposingKeyEvent,
  shouldHealImeOnInputEvent,
  shouldHealImeOnKeyDownEvent,
} from '../ime-keyboard.js';
import { collectSettledQueuedIds } from '../session-controls-queue.js';
import { deriveSessionLiveStatus, isRunningSessionState } from '../session-live-status.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import {
  TRANSPORT_STOP_QUEUE_FIELDS,
  TRANSPORT_STOP_QUEUE_OUTCOMES,
  TRANSPORT_STOP_QUEUE_TIMEOUT_MS,
  TRANSPORT_QUEUE_COMMANDS,
  TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE,
} from '@shared/transport-queue-types.js';
import {
  queuedMessageDeliveryLabelKey,
  type QueueDeliveryPolicy,
  DEFAULT_SESSION_SEND_DELIVERY_MODE,
  SESSION_SEND_DELIVERY_MODES,
  SESSION_SEND_DELIVERY_USER_PREF_KEY,
  type SessionSendDeliveryMode,
} from '@shared/session-send-delivery.js';
import { MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';
import {
  buildTransportPendingSyncPatch,
  hasTransportPendingSyncSnapshot,
  normalizeTransportPendingEntries,
} from '../transport-queue.js';
import { canSharedActorControlSession, canSharedActorManageServer, formatSharedActorLabel } from '../tab-sharing-ui.js';
import { formatImcodesSendCommand } from '@shared/imcodes-send.js';
import { copyToClipboard } from '../util/clipboard.js';
import { resolveSessionInfoRuntimeType } from '../runtime-type.js';
import {
  buildP2pConfigSelection,
  P2P_CONFIG_MODE,
  COMBO_SEPARATOR,
  getEnabledP2pMemberNames,
  isComboMode,
  sanitizeP2pSavedConfig,
} from '@shared/p2p-modes.js';
import { P2P_CONFIG_ERROR, P2P_CONFIG_MSG } from '@shared/p2p-config-events.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import type { P2pSavedConfig } from '@shared/p2p-modes.js';
import { getQwenAuthTier, QWEN_AUTH_TIERS, QWEN_AUTH_TYPES } from '@shared/qwen-auth.js';
import { getKnownQwenModelDescription, getKnownQwenModelOptions } from '@shared/qwen-models.js';
import { AGY_MODEL_IDS, CLAUDE_CODE_MODEL_IDS, CODEX_MODEL_IDS, mergeModelSuggestions, normalizeClaudeCodeModelId } from '../../../src/shared/models/options.js';
import { CLAUDE_SDK_EFFORT_LEVELS, CODEX_SDK_EFFORT_LEVELS, COPILOT_SDK_EFFORT_LEVELS, MUSE_SDK_EFFORT_LEVELS, OPENCLAW_THINKING_LEVELS, QWEN_EFFORT_LEVELS, clampTransportEffort, formatEffortLevel, type TransportEffortLevel } from '@shared/effort-levels.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import { shortModelLabel } from '../model-label.js';
import { CUSTOM_PROVIDER_SDK_AGENT_TYPES } from '@shared/cc-presets.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '@shared/agent-types.js';
import { formatTransportModelLabel, useTransportModels, supportsDynamicTransportModels } from '../hooks/useTransportModels.js';
import { QuickSdkModelMenu, type QuickSdkSavedFields } from './QuickSdkModelMenu.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import type { SessionSwitchBaseline, SessionSwitchComparable } from '../session-state-updates.js';
import { isQuickSdkSwitchAllowed, supportsQuickModelTrigger } from './quick-sdk-model.js';
import { findQuickSdkCatalogChoice } from './quick-sdk-model.js';
import { getSessionAgentLabel } from './session-agent-options.js';
import { loadCodexModelPreference, loadLegacyCodexModelPreferenceForModelessSession, saveCodexModelPreference } from '../codex-model-preference.js';
import { saveAgyModelPreference } from '../agy-model-preference.js';
import { dispatchSessionModelSwitch } from '../session-model-switch.js';
import {
  canSessionRoleOwnAutomaticSupervision,
  extractSessionSupervisionSnapshot,
  hasInvalidSessionSupervisionSnapshot,
  isSupportedSupervisionTargetSessionType,
  normalizeSessionSupervisionSnapshot,
  SUPERVISION_MODE,
  type SessionSupervisionSnapshot,
  type SupervisionMode,
  evaluateAutomaticSupervisionEnablement,
} from '@shared/supervision-config.js';
import { FILE_TRANSFER_LIMITS } from '@shared/transport/file-transfer.js';
import {
  SESSION_MODEL_COMMAND,
  isSlashControlCommandText,
  shouldHideOptimisticUserMessageForSessionControl,
} from '@shared/session-control-commands.js';
import { resizeHandleHoverEvents } from './window-resize.js';
import type { SharedActorEnvelope } from '@shared/tab-sharing.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import {
  CODEBUDDY_CHINA_MODEL_FALLBACK,
  CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK,
  CODEBUDDY_PROVIDER_IDS,
  isCodeBuddyProviderId,
} from '@shared/codebuddy.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { isDoubaoCliProviderId } from '@shared/doubao-cli.js';
import { isTraeCliProviderId } from '@shared/trae-cli.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { COPILOT_FALLBACK_MODEL_IDS } from '@shared/copilot-models.js';
import {
  buildAgentDelegationOrchestrationPrompt,
  isDelegationUnsupportedControlText,
  type QuickAgentDelegationPreset,
} from '@shared/agent-delegation.js';
import {
  type SessionSettingsOpenIntent,
} from '../session-settings-open-intent.js';
import { releaseSharedFilesForFiles, type PendingSharedSessionUpload } from '../services/share-receiver.js';
import { usePcCaptureUploadConsumer } from '../hooks/usePcCaptureUploadConsumer.js';
import { recordPerfRender } from '../perf-render-debug.js';

export const COMPOSER_HEIGHT_STORAGE_KEY = 'imcodes_composer_height_v1';
export const ATTACHMENT_BADGE_COLLAPSE_THRESHOLD = 3;
export const ATTACHMENT_BADGE_COLLAPSED_VISIBLE_COUNT = 2;
const VOICE_HOLD_TAP_GUARD_MS = 280;
const EMBEDDED_VOICE_LONG_PRESS_MS = 450;
const EMBEDDED_VOICE_LONG_PRESS_MOVE_TOLERANCE_PX = 12;
const EMBEDDED_VOICE_TOUCH_CONTEXTMENU_GUARD_MS = 1200;
const AUTO_DICTATE_TOAST_MS = 1800;
const VOICE_HOLD_EARLY_PRIME_DELAY_MS = 140;
const VOICE_HOLD_EARLY_PRIME_RETRY_MS = 230;
const VOICE_HOLD_UNFOCUSED_DELAY_MS = 350;
const VOICE_HOLD_SLIDE_INTENT_MS = 180;
const VOICE_HOLD_SLIDE_PROMOTE_PX = 24;
const VOICE_HOLD_MOVE_SLOP_PX = 18;
const VOICE_HOLD_SCROLL_ABORT_PX = 40;
const VOICE_HOLD_CANCEL_THRESHOLD_PX = 44;
const VOICE_HOLD_EDIT_THRESHOLD_PX = 44;
const VOICE_HOLD_SLIDE_MAX_PX = 84;
const VOICE_HOLD_START_TIMEOUT_MS = 10_000;
const VOICE_HOLD_FAILED_DRAIN_TIMEOUT_MS = 2500;
const VOICE_HOLD_SEND_DRAIN_TIMEOUT_MS = 30_000;
const VOICE_HOLD_FALLBACK_FINALIZE_DRAIN_MS = 20_000; // Minimum local PCM finalize headroom on remote fallback.
const VOICE_HOLD_MAX_FALLBACK_FINALIZE_DRAIN_MS = 48_000; // Covers PC App 46s Qwen finalize ceiling + 2s slack.
const VOICE_HOLD_ORPHANED_DRAIN_MS = 28_000; // Allow the remote HTTP ASR final tail before a re-tap intervenes.
const VOICE_HOLD_DROP_ANIMATION_MS = 300;
export const VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX = 16;
const VOICE_HOLD_BAR_COUNT = 28;
const VOICE_HOLD_BAR_MIN_PX = 5;
const VOICE_HOLD_BAR_MAX_PX = 27;

interface VoiceHoldWaveformHandle {
  pushLevel: (level: number) => void;
  reset: () => void;
}

/**
 * Isolated 28-bar GPU-composited waveform (`scaleY` + `opacity` via DOM refs) so live audio
 * level ticks never re-render `SessionControls` or trigger layout reflow.
 */
const VoiceHoldWaveform = memo(
  forwardRef<VoiceHoldWaveformHandle, { recording: boolean; liveAudio: boolean; ended: boolean; starting?: boolean }>(
    function VoiceHoldWaveform({ recording, liveAudio, ended, starting = false }, ref) {
      const barElsRef = useRef<Array<HTMLSpanElement | null>>(Array(VOICE_HOLD_BAR_COUNT).fill(null));
      const levelsRef = useRef<number[]>(Array(VOICE_HOLD_BAR_COUNT).fill(0));

      const applyLevels = useCallback((levels: number[]) => {
        const els = barElsRef.current;
        for (let i = 0; i < VOICE_HOLD_BAR_COUNT; i++) {
          const el = els[i];
          if (!el) continue;
          const level = levels[i] ?? 0;
          const centerNorm = 1 - Math.abs((i / Math.max(1, VOICE_HOLD_BAR_COUNT - 1)) * 2 - 1);
          const envelope = 0.38 + 0.62 * Math.sin((centerNorm * Math.PI) / 2);
          const scale = (VOICE_HOLD_BAR_MIN_PX + level * 22 * envelope) / VOICE_HOLD_BAR_MAX_PX;
          el.style.transform = `scaleY(${scale.toFixed(6)})`;
          el.style.opacity = String(0.45 + level * 0.55);
        }
      }, []);

      useImperativeHandle(ref, () => ({
        pushLevel(level: number) {
          const prev = levelsRef.current;
          let isEmpty = true;
          for (let i = 0; i < prev.length; i++) {
            if (prev[i]! >= 0.01) {
              isEmpty = false;
              break;
            }
          }
          if (isEmpty && level > 0.01) {
            for (let i = 0; i < prev.length; i++) {
              prev[i] = level * (0.55 + ((i * 7) % 5) * 0.11);
            }
            applyLevels(prev);
            return;
          }
          prev.copyWithin(0, 1);
          prev[prev.length - 1] = level;
          applyLevels(prev);
        },
        reset() {
          levelsRef.current.fill(0);
          applyLevels(levelsRef.current);
        },
      }), [applyLevels]);

      useLayoutEffect(() => {
        applyLevels(levelsRef.current);
      }, [applyLevels]);

      return (
        <div
          class={`voice-hold-hud-waveform${starting ? ' is-starting' : ''}${recording && !liveAudio ? ' is-ambient-wave' : ''}${ended ? ' is-ended' : ''}`}
          aria-hidden="true"
        >
          {Array.from({ length: VOICE_HOLD_BAR_COUNT }, (_, idx) => (
            <span
              key={idx}
              ref={(el) => {
                barElsRef.current[idx] = el;
              }}
              class="voice-hold-hud-bar"
            />
          ))}
        </div>
      );
    },
  ),
);

interface VoiceHoldHudHandle {
  setDragX: (dragX: number) => void;
  pushLevel: (level: number) => void;
  resetBars: () => void;
  getBottomPx: () => number | null;
}

interface VoiceHoldHudProps {
  active: boolean;
  phase: 'starting' | 'recording' | 'ended' | 'draining' | 'dropping';
  zone: 'send' | 'cancel' | 'edit';
  dragXRef: RefObject<number>;
  dropY: number | null;
  bottomClearance: number | null;
  text: string;
  recognizing: boolean;
  liveAudio: boolean;
  modelLoading?: boolean;
  serviceLabel?: string;
  fallbackReason?: string | null;
  transcriptRef: RefObject<HTMLDivElement>;
  onClose: () => void;
}

/**
 * Isolated hold-to-talk HUD portal: high-frequency horizontal drag offset (`--voice-slide-x`)
 * and audio level bars mutate DOM refs directly without reconciling `SessionControls`.
 */
const VoiceHoldHud = memo(
  forwardRef<VoiceHoldHudHandle, VoiceHoldHudProps>(function VoiceHoldHud(
    { active, phase, zone, dragXRef, dropY, bottomClearance, text, recognizing, liveAudio, modelLoading = false, serviceLabel = '', fallbackReason = null, transcriptRef, onClose },
    ref,
  ) {
    const { t } = useTranslation();
    const hudElRef = useRef<HTMLDivElement | null>(null);
    const waveformRef = useRef<VoiceHoldWaveformHandle | null>(null);

    useImperativeHandle(ref, () => ({
      setDragX(dragX: number) {
        if (hudElRef.current) {
          hudElRef.current.style.setProperty('--voice-slide-x', `${dragX}px`);
        }
      },
      pushLevel(level: number) {
        waveformRef.current?.pushLevel(level);
        applyVoiceRobotLevel(transcriptRef.current, level);
      },
      resetBars() {
        waveformRef.current?.reset();
        clearVoiceRobotLevel(transcriptRef.current);
      },
      getBottomPx() {
        const rect = hudElRef.current?.getBoundingClientRect();
        return rect && Number.isFinite(rect.bottom) && rect.height > 0 ? rect.bottom : null;
      },
    }), []);

    if (!active || typeof document === 'undefined') return null;

    const voiceHoldStarting = phase === 'starting';
    const voiceHoldRecording = phase === 'recording';
    const voiceHoldEnded = phase === 'ended';
    const voiceHoldDraining = phase === 'draining';
    const voiceHoldDropping = phase === 'dropping';
    const voiceHoldActuallyRecognizing = (voiceHoldRecording && recognizing) || voiceHoldDraining;
    const voiceHoldStartingEmpty = voiceHoldStarting && !text.trim();
    const voiceHoldTranscriptDisplay = text.trim()
      ? text
      : voiceHoldEnded
        ? t('voice.no_speech')
        : voiceHoldDraining
          ? t('voice.buffering_hint')
          : voiceHoldStarting
            ? (modelLoading ? t('voice.loading_model') : t('voice.preparing_wait'))
            : voiceHoldRecording
              ? (voiceHoldActuallyRecognizing ? t('voice.buffering_hint') : t('voice.speak_now'))
              : '';
    const voiceHoldStatusLabel = voiceHoldEnded
      ? (text.trim() ? t('voice.ended') : t('voice.no_speech'))
      : voiceHoldStarting
        ? (modelLoading ? t('voice.loading_model') : t('voice.starting'))
        : voiceHoldActuallyRecognizing
          ? t('voice.recognizing')
          : t('voice.listening');

    return createPortal(
      <div
        ref={hudElRef}
        class={`voice-hold-hud voice-hold-hud-zone-${zone}${voiceHoldDropping ? ' is-dropping' : ''}`}
        data-zone={zone}
        data-phase={phase}
        style={{
          '--voice-slide-x': `${dragXRef.current ?? 0}px`,
          ...(dropY !== null ? { '--voice-drop-y': `${dropY}px` } : {}),
          ...(bottomClearance !== null ? { '--voice-hud-bottom-clearance': `${bottomClearance}px` } : {}),
        } as JSX.CSSProperties}
        role="status"
        aria-live="polite"
      >
        <div class="voice-hold-hud-atmosphere" aria-hidden="true">
          <div class="voice-hold-hud-aurora" />
          <div class="voice-hold-hud-aurora-core" />
        </div>
        <div class="voice-hold-hud-transcript-stage">
          <div ref={transcriptRef} class={`voice-hold-hud-transcript${voiceHoldStartingEmpty ? ' is-starting' : ''}`}>
            {voiceHoldTranscriptDisplay}
            <VoiceStreamingRobot active={voiceHoldActuallyRecognizing} />
          </div>
        </div>
        <div class="voice-hold-hud-card">
          <div class="voice-hold-hud-header">
            <button
              type="button"
              class="voice-hold-hud-close"
              aria-label={t('common.cancel')}
              onPointerUp={(event) => event.stopPropagation()}
              onTouchEnd={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onClose();
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
            <span class={`voice-hold-hud-recognizing${voiceHoldStarting ? ' is-starting' : ''}${voiceHoldActuallyRecognizing ? ' is-recognizing' : ''}${voiceHoldEnded ? ' is-ended' : ''}`}>
              {voiceHoldStarting ? (
                <span class="voice-hold-starting-spinner" aria-hidden="true" />
              ) : (
                <span
                  class={`voice-status-dot${voiceHoldRecording || voiceHoldDraining ? ' voice-status-dot-active' : ''}${voiceHoldActuallyRecognizing ? ' voice-status-dot-recognizing' : ''}${voiceHoldEnded ? ' voice-status-dot-ended' : ''}`}
                  aria-hidden="true"
                />
              )}
              {(voiceHoldRecording || voiceHoldDraining) && (
                <span class="voice-recognizing-dots" aria-hidden="true">
                  <i /><i /><i />
                </span>
              )}
              {voiceHoldStatusLabel && <span>{voiceHoldStatusLabel}</span>}
            </span>
            {serviceLabel && (
              <span
                class="voice-hold-hud-service"
                data-testid="voice-hold-service-badge"
                title={serviceLabel}
              >
                {serviceLabel}
              </span>
            )}
            {fallbackReason && (
              <span
                class="voice-hold-hud-fallback-reason"
                data-testid="voice-hold-fallback-reason"
                title={fallbackReason}
              >
                {fallbackReason}
              </span>
            )}
          </div>
          <div class={`voice-hold-hud-active-hint is-${zone}`}>
            {zone === 'cancel'
              ? t('voice.release_to_cancel')
              : zone === 'edit'
                ? t('voice.release_to_edit')
                : voiceHoldStarting
                  ? t('voice.preparing_wait')
                  : t('voice.release_to_send')}
          </div>
          <VoiceHoldWaveform
            ref={waveformRef}
            recording={voiceHoldRecording}
            liveAudio={liveAudio}
            ended={voiceHoldEnded}
            starting={voiceHoldStarting}
          />
          <div class="voice-hold-hud-zones">
            {(['cancel', 'send', 'edit'] as const).map((z) => {
              const isActive = zone === z;
              const label = z === 'cancel'
                ? t('voice.slide_left_cancel')
                : z === 'edit'
                  ? t('voice.slide_right_edit')
                  : t('voice.release_to_send');
              return (
                <div
                  key={z}
                  class={`voice-hold-zone voice-hold-zone-${z}${isActive ? ' is-active' : ''}`}
                  data-zone-target={z}
                >
                  {z === 'cancel' && (
                    <svg
                      class="voice-hold-zone-arrow"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M19 12H5" />
                      <path d="M12 19l-7-7 7-7" />
                    </svg>
                  )}
                  {z === 'send' && (
                    <svg
                      class="voice-hold-zone-arrow voice-hold-zone-send-icon"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.1"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M12 19V5" />
                      <path d="M5 12l7-7 7 7" />
                    </svg>
                  )}
                  <span class="voice-hold-zone-label">{label}</span>
                  {z === 'edit' && (
                    <svg
                      class="voice-hold-zone-arrow"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M5 12h14" />
                      <path d="M12 5l7 7-7 7" />
                    </svg>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>,
      document.body,
    );
  }),
);

function applyComposerVoiceTouchLock(el: HTMLDivElement | null, lockContentEditable: boolean): void {
  if (!el) return;
  const style = el.style as CSSStyleDeclaration & {
    webkitUserSelect?: string;
    webkitTouchCallout?: string;
    webkitUserModify?: string;
  };
  style.userSelect = 'none';
  style.setProperty('-webkit-user-select', 'none');
  style.webkitUserSelect = 'none';
  style.setProperty('-webkit-touch-callout', 'none');
  style.webkitTouchCallout = 'none';
  style.setProperty('-webkit-user-modify', 'read-only');
  style.webkitUserModify = 'read-only';
  if (lockContentEditable) {
    el.setAttribute('contenteditable', 'false');
  }
}

function clearComposerVoiceTouchLock(el: HTMLDivElement | null, disabled: boolean): void {
  if (!el) return;
  const composer = el.closest('.controls-composer');
  if (composer) {
    // Strip pending/holding classes synchronously so -webkit-user-modify: read-only !important
    // is lifted before el.focus() executes in the same pointerup/fallback user-gesture turn.
    composer.classList.remove('controls-composer-voice-pending', 'controls-composer-voice-holding');
  }
  const style = el.style as CSSStyleDeclaration & {
    webkitUserSelect?: string;
    webkitTouchCallout?: string;
    webkitUserModify?: string;
  };
  style.removeProperty('user-select');
  style.removeProperty('-webkit-user-select');
  style.removeProperty('-webkit-touch-callout');
  style.removeProperty('-webkit-user-modify');
  style.webkitUserSelect = '';
  style.webkitTouchCallout = '';
  style.webkitUserModify = '';
  el.setAttribute('contenteditable', disabled ? 'false' : 'true');
}

function prefersVoiceHoldReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Compute CSS pixel bottom padding needed so `.voice-hold-hud-card` and `.voice-hold-hud-zones`
 * sit cleanly above `.controls-composer` rather than under the holding finger.
 */
export function computeVoiceHoldBottomClearancePx(
  composerEl: HTMLElement | null,
  viewportHeightPx: number,
  cssZoom = 1,
): number | null {
  if (!composerEl) return null;
  if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) return null;
  const rect = composerEl.getBoundingClientRect();
  if (
    !rect
    || !Number.isFinite(rect.top)
    || !Number.isFinite(rect.bottom)
    || !Number.isFinite(rect.width)
    || !Number.isFinite(rect.height)
    || (rect.width <= 0 && rect.height <= 0)
  ) {
    return null;
  }
  const safeZoom = Number.isFinite(cssZoom) && cssZoom > 0 ? cssZoom : 1;
  const distanceFromBottomPx = (viewportHeightPx - rect.top) / safeZoom;
  if (!Number.isFinite(distanceFromBottomPx) || distanceFromBottomPx <= 0) {
    return null;
  }
  const clearance = Math.round(distanceFromBottomPx + VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX);
  return Number.isFinite(clearance) && clearance > 0 ? clearance : null;
}

/**
 * Compute fixed-position geometry for `.target-machine-dropdown`, giving desktop
 * viewports taller vertical breathing room while clamping strictly to available space.
 */
export function computeTargetMachineDropdownStyle(
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  viewportWidth: number,
  viewportHeight: number,
): JSX.CSSProperties {
  const isDesktop = viewportWidth > 640;
  const maxViewportWidth = viewportWidth > 16 ? viewportWidth - 16 : 240;
  const width = isDesktop
    ? Math.min(400, Math.max(320, maxViewportWidth))
    : Math.min(340, maxViewportWidth);
  let left = rect.left;
  if (left + width > viewportWidth - 8) left = rect.right - width;
  left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - width - 8)));

  const spaceAbove = Math.max(0, rect.top - 12);
  const spaceBelow = Math.max(0, viewportHeight - rect.bottom - 12);
  const preferredMaxHeight = isDesktop
    ? Math.min(760, Math.max(520, Math.round(viewportHeight * 0.72)))
    : 420;
  const resolveMaxHeight = (available: number) => (
    available > 0
      ? Math.min(preferredMaxHeight, available)
      : Math.min(preferredMaxHeight, 140)
  );

  if (spaceAbove >= spaceBelow) {
    return {
      position: 'fixed',
      left,
      bottom: Math.max(8, viewportHeight - rect.top + 6),
      width,
      maxHeight: resolveMaxHeight(spaceAbove),
      zIndex: 1200,
    };
  }

  return {
    position: 'fixed',
    left,
    top: Math.min(Math.max(8, rect.bottom + 6), Math.max(8, viewportHeight - Math.min(160, spaceBelow + 8))),
    width,
    maxHeight: resolveMaxHeight(spaceBelow),
    zIndex: 1200,
  };
}

function computeVoiceHoldDropOffsetPx(
  transcriptEl: HTMLElement | null,
  composerEl: HTMLElement | null,
): number | null {
  if (!transcriptEl || !composerEl) return null;
  const tRect = transcriptEl.getBoundingClientRect();
  const cRect = composerEl.getBoundingClientRect();
  if (!tRect || !cRect || (tRect.height <= 0 && tRect.width <= 0) || (cRect.height <= 0 && cRect.width <= 0)) {
    return null;
  }
  const tCenterY = tRect.top + tRect.height / 2;
  const cCenterY = cRect.top + cRect.height / 2;
  const delta = Math.round(cCenterY - tCenterY);
  return delta > 24 ? Math.min(delta, 560) : null;
}

const _localPrewarmSettlementListeners = new Set<() => void>();

function notifyLocalPrewarmSettled(): void {
  for (const listener of [..._localPrewarmSettlementListeners]) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

function subscribeVoiceInputReadiness(listener: () => void): () => void {
  _localPrewarmSettlementListeners.add(listener);
  const subscribeFn = readVoiceInputMethod<(cb: () => void) => () => void>('subscribePrimeReadiness');
  const unsubRemote = subscribeFn ? subscribeFn(listener) : null;
  return () => {
    _localPrewarmSettlementListeners.delete(listener);
    if (typeof unsubRemote === 'function') {
      try {
        unsubRemote();
      } catch {
        /* ignore */
      }
    }
  };
}

function prewarmVoiceInput(options?: { requestPermission?: boolean; forceRefresh?: boolean }): void {
  if (!Object.prototype.hasOwnProperty.call(VoiceInput, 'prewarm')) return;
  const fn = (VoiceInput as { prewarm?: (opts?: { requestPermission?: boolean; forceRefresh?: boolean }) => Promise<void> }).prewarm;
  if (typeof fn === 'function') {
    try {
      void Promise.resolve(fn(options))
        .catch(() => {})
        .finally(notifyLocalPrewarmSettled);
    } catch {
      /* ignore */
    }
  }
}

function readVoiceInputMethod<T extends (...args: never[]) => unknown>(key: string): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(VoiceInput, key)) return undefined;
  const candidate = (VoiceInput as Record<string, unknown>)[key];
  return typeof candidate === 'function' ? (candidate as T) : undefined;
}

function shouldPrimeVoiceInputEarlyHold(): boolean {
  const composerFn = readVoiceInputMethod<() => boolean>('needsComposerHoldGesturePrime');
  if (composerFn) return composerFn();
  const fn = readVoiceInputMethod<() => boolean>('needsPointerDownGesturePrime');
  if (fn) return fn();
  return shouldPrimeVoiceInputOnPointerDown();
}

function shouldPrimeVoiceInputOnPointerDown(): boolean {
  if (Object.prototype.hasOwnProperty.call(VoiceInput, 'needsNonBlockingComposerPointerDownPrime')) {
    const fn = (VoiceInput as { needsNonBlockingComposerPointerDownPrime?: () => boolean })
      .needsNonBlockingComposerPointerDownPrime;
    if (typeof fn === 'function') return fn();
  }
  if (Object.prototype.hasOwnProperty.call(VoiceInput, 'needsPointerDownGesturePrime')) {
    const fn = (VoiceInput as { needsPointerDownGesturePrime?: () => boolean }).needsPointerDownGesturePrime;
    if (typeof fn === 'function') return fn();
  }
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (typeof cap?.isNativePlatform === 'function' && cap.isNativePlatform()) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(VoiceInput, 'primeVoiceGesture')
    || Object.prototype.hasOwnProperty.call(VoiceInput, 'primeWebGesture');
}

function primeVoiceInputGesture(options?: {
  deferAudioPause?: boolean;
  projectKey?: VoiceHotwordProjectInput;
  interruptPendingStop?: boolean;
}): boolean {
  if (Object.prototype.hasOwnProperty.call(VoiceInput, 'primeVoiceGesture')) {
    const fn = (VoiceInput as {
      primeVoiceGesture?: (opts?: {
        deferAudioPause?: boolean;
        projectKey?: VoiceHotwordProjectInput;
        interruptPendingStop?: boolean;
      }) => boolean;
    }).primeVoiceGesture;
    if (typeof fn === 'function') return fn(options);
  }
  if (!Object.prototype.hasOwnProperty.call(VoiceInput, 'primeWebGesture')) return false;
  const fn = (VoiceInput as {
    primeWebGesture?: (opts?: {
      deferAudioPause?: boolean;
      projectKey?: VoiceHotwordProjectInput;
      interruptPendingStop?: boolean;
    }) => boolean;
  }).primeWebGesture;
  return typeof fn === 'function' ? fn(options) : false;
}

function cancelVoiceInputGesturePrime(): void {
  if (Object.prototype.hasOwnProperty.call(VoiceInput, 'cancelVoiceGesturePrime')) {
    const fn = (VoiceInput as { cancelVoiceGesturePrime?: () => void }).cancelVoiceGesturePrime;
    if (typeof fn === 'function') {
      fn();
      return;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(VoiceInput, 'cancelWebGesturePrime')) return;
  const fn = (VoiceInput as { cancelWebGesturePrime?: () => void }).cancelWebGesturePrime;
  if (typeof fn === 'function') fn();
}

function triggerVoiceHoldHaptic(
  style: VoiceInput.HapticFeedbackStyle = 'medium',
  durationMs = 20,
): void {
  if (Object.prototype.hasOwnProperty.call(VoiceInput, 'triggerHapticFeedback')) {
    const fn = (VoiceInput as {
      triggerHapticFeedback?: (ms?: number, style?: VoiceInput.HapticFeedbackStyle) => Promise<void>;
    }).triggerHapticFeedback;
    if (typeof fn === 'function') {
      void fn(durationMs, style);
      return;
    }
  }
  try {
    navigator.vibrate?.(durationMs);
  } catch {
    /* ignore */
  }
}
/**
 * Floor for the shared desktop composer height, matching the three-row resting
 * size the desktop stylesheet sets.
 *
 * It has to be enforced here as well as in CSS, not instead of it: once the
 * user has resized, the pinned height is written as an inline `minHeight` on
 * the input, and an inline style beats any stylesheet rule. A lower floor here
 * would let a drag — or a height stored before this floor existed — shrink the
 * composer back below three rows. `readStoredComposerHeight` re-clamps on read,
 * so raising this migrates older stored values on its own.
 *
 * Desktop-only in effect: the pinned height is not applied on mobile, and the
 * resize affordances that write it are hidden there.
 *
 * The value is the computed input height from `styles.css`: `(2 x 1.45em) +
 * 10px` at the composer's 13px font size = 48px. The box rests three rows tall
 * in total, with the control row underneath making up the third. If either the
 * type scale or the composer padding changes, both must move together.
 */
export const COMPOSER_HEIGHT_MIN_PX = 48;
export const COMPOSER_HEIGHT_MAX_PX = 360;
const COMPOSER_HEIGHT_STEP_PX = 16;
const COMPOSER_HEIGHT_EVENT = 'imcodes:composer-height';

function clampComposerHeight(height: number): number {
  return Math.min(COMPOSER_HEIGHT_MAX_PX, Math.max(COMPOSER_HEIGHT_MIN_PX, Math.round(height)));
}

function readStoredComposerHeight(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed = Number.parseInt(window.localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY) ?? '', 10);
    return Number.isFinite(parsed) ? clampComposerHeight(parsed) : null;
  } catch {
    return null;
  }
}

function broadcastComposerHeight(height: number): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<number>(COMPOSER_HEIGHT_EVENT, { detail: clampComposerHeight(height) }));
}

function persistComposerHeight(height: number): void {
  const next = clampComposerHeight(height);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, String(next));
  } catch {
    // Private browsing/storage denial must not disable live resizing.
  }
  broadcastComposerHeight(next);
}

function useSharedComposerHeight(): number | null {
  const [height, setHeight] = useState<number | null>(readStoredComposerHeight);

  useEffect(() => {
    const syncStoredHeight = (event: StorageEvent) => {
      if (event.key === COMPOSER_HEIGHT_STORAGE_KEY || event.key === null) {
        setHeight(readStoredComposerHeight());
      }
    };
    const syncLiveHeight = (event: Event) => {
      const next = (event as CustomEvent<number>).detail;
      if (Number.isFinite(next)) setHeight(clampComposerHeight(next));
    };
    window.addEventListener('storage', syncStoredHeight);
    window.addEventListener(COMPOSER_HEIGHT_EVENT, syncLiveHeight);
    setHeight(readStoredComposerHeight());
    return () => {
      window.removeEventListener('storage', syncStoredHeight);
      window.removeEventListener(COMPOSER_HEIGHT_EVENT, syncLiveHeight);
    };
  }, []);

  return height;
}

function isExecutionCloneTemplateLike(sub: { executionCloneKind?: string | null; parentRunId?: string | null }): boolean {
  return sub.executionCloneKind === EXECUTION_CLONE_KIND || typeof sub.parentRunId === 'string';
}

interface Props {
  ws: WsClient | null;
  activeSession: SessionInfo | null;
  /** React-owned browser/server WS state. Prefer this over ws.connected, which can change without a render. */
  connected?: boolean;
  inputRef?: RefObject<HTMLDivElement>;
  /** Called after each shortcut/action button click — use to restore focus to xterm on desktop. */
  onAfterAction?: () => void;
  /** Non-blocking error toast callback from parent shell. */
  onErrorToast?: (message: string) => void;
  /** Non-blocking success toast callback from parent shell. */
  onSuccessToast?: (message: string) => void;
  /** Open/focus the Task Console (e.g. after dispatching an OpenSpec delivery to Brain). */
  onOpenTaskConsole?: () => void;
  /** Jump to or open a target session/sub-session when clicking an `@Agent` capsule. */
  onCollabJump?: (target: CollabJumpTarget) => void;
  /** Called when stop is confirmed — immediately removes tab from state. */
  onStopProject?: (project: string) => void;
  /** Called when Rename is selected in the menu. */
  onRenameSession?: () => void;
  /** Called when Settings is selected in the menu. */
  onSettings?: (intent?: SessionSettingsOpenIntent) => void;
  /** Called to navigate directly to Voice Hotwords settings for this project/scope. */
  onOpenVoiceHotwordsSettings?: (projectKey: string | null) => void;
  /** Called when Share is selected in the send-adjacent more menu. */
  onShareSession?: (session: SessionInfo, subSessionId?: string | null) => void;
  /** Whether the active session tab is pinned. */
  sessionPinned?: boolean;
  /** Whether pinning also excludes the active sub-session from Task Pairs. */
  pinExcludesPairs?: boolean;
  /** Whether stopping the active project is blocked because one of its tabs is pinned. */
  stopBlockedByPinned?: boolean;
  /** Called when the active session should be pinned/unpinned from the menu. */
  onToggleSessionPin?: (sessionName: string) => void;
  /** Sub-session id when the active control surface belongs to a sub-session. */
  subSessionId?: string;
  /** Display name (rename label) for the active session — shown in placeholder. */
  sessionDisplayName?: string | null;
  /** Quick data hook result from parent (loaded once at app level). */
  quickData: UseQuickDataResult;
  /** Model detected from terminal output or usage events for the active session. */
  detectedModel?: string;
  /** Hide the shortcuts row (e.g. in chat mode). */
  hideShortcuts?: boolean;
  /** Hide workflow toolbar controls (Quick Audit, Supervision dropdown, OpenSpec) in mini floats and sub-session windows. */
  hideWorkflowControls?: boolean;
  /** Called after a message is sent — for local UX only (e.g. optimistic display).
   *  Does not emit timeline events. The `commandId` lets the consumer reconcile
   *  the optimistic bubble with the eventual command.ack / echoed user.message.
   *  `attachments` is the original attachment list so the pending bubble can
   *  surface the same badges the confirmed message will. `extra` is the raw
   *  session.send extras (p2p targets, mode, locale, etc.) — kept so the retry
   *  path can replay the original send faithfully. */
  onSend?: (
    sessionName: string,
    text: string,
    meta?: {
      commandId: string;
      attachments?: Array<Record<string, unknown>>;
      extra?: Record<string, unknown>;
      localFailure?: string;
      /** The user explicitly appended this row to the active turn. */
      queueAppend?: boolean;
    },
  ) => void;
  /** Remove an optimistic append row when provider admission is rejected. */
  onRemoveOptimisticMessage?: (commandId: string) => void;
  /** Flip a timeline optimistic bubble to retryable failed state when HTTP fallback rejects. */
  onSendFailed?: (commandId: string, error?: string) => void;
  /** Sub-session overrides — when set, menu actions use these instead of main session commands. */
  onSubRestart?: () => void;
  onSubNew?: () => void;
  onSubStop?: () => void;
  /** Legacy prop retained for callers that still pass thinking state for labels/timers. */
  activeThinking?: boolean;
  /** True while transport timeline tail shows an in-flight turn, even if session.state has not caught up. */
  activeTransportTurn?: boolean;
  /**
   * Materialized timeline for the controlled session. A committed user-message
   * or queue-delivery fact is stronger evidence than any stale queue snapshot:
   * once either exists, that clientMessageId must never remain editable in the
   * queue card. This also closes event-before-listener and reconnect/replay gaps.
   */
  transportTimelineEvents?: readonly TimelineEvent[];
  /**
   * Precomputed `collectSettledQueuedIds(transportTimelineEvents, …)`, supplied by
   * StableSessionControls so this component need not re-render (or rescan the
   * timeline) when only unrelated timeline events changed.
   */
  timelineSettledQueuedIds?: ReadonlySet<string>;
  /** Mobile: open full-screen file browser overlay. */
  mobileFileBrowserOpen?: boolean;
  /** Mobile: optional starting directory when revealing a deliverable folder. */
  mobileFileBrowserInitialPath?: string | null;
  onMobileFileBrowserClose?: () => void;
  /** Open Controlled Nodes management (passed through to FileBrowser / DocShareDialog). */
  onOpenNodeGroups?: () => void;
  /** All sessions — for @ picker agent list. */
  sessions?: SessionInfo[];
  /** Sub-sessions — for @ picker agent list (includes deck_sub_*).
   *  `executionTemplateEligible` / `executionTemplateIneligibleReason` are
   *  DAEMON-AUTHORITATIVE flags (optional; absent on legacy daemons) consumed
   *  by the OpenSpec Execute dropdown and the Team Settings template picker. */
  subSessions?: Array<{
    sessionName: string;
    type: string;
    /** Provider/env preset name (e.g. a custom-API preset). Optional/graceful —
     *  shown in the OpenSpec Execute candidate label when present. */
    ccPresetId?: string | null;
    label?: string | null;
    state: string;
    parentSession?: string | null;
    executionCloneKind?: string | null;
    parentRunId?: string | null;
    qwenModel?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    sessionInstanceId?: string | null;
    runtimeEpoch?: string | null;
    providerId?: string | null;
    agentType?: string | null;
    modelDisplay?: string | null;
    executionTemplateEligible?: boolean;
    executionTemplateIneligibleReason?: string;
  }>;
  /** Server ID — required for file upload. */
  serverId?: string;
  /** Target external relay origin (`null` for primary relay), independent of live WS readiness. */
  externalRelayOrigin?: string | null;
  /** Current server display name (used for Agent Host label in ^ picker). */
  serverName?: string | null;
  /** Open a controlled node's Remote Desktop workspace/window. */
  onOpenRemoteDesktop?: (machine: MachineListItem) => void;
  /** Optional larger drop target that should behave like the composer upload area. */
  fileDropTargetRef?: RefObject<HTMLElement>;
  /** Quoted text segments from chat messages. */
  quotes?: string[];
  /** Called to remove a quote by index. */
  onRemoveQuote?: (index: number) => void;
  /** Task-jump reference quote attached automatically from Task Mode (separate provenance from manual quotes). */
  taskQuote?: string | null;
  /** Called to remove the attached task-jump quote. */
  onRemoveTaskQuote?: () => void;
  /** Text to append into the input when arriving from "Go & quote". */
  pendingPrefillText?: string | null;
  /** Called after pendingPrefillText has been applied. */
  onPendingPrefillApplied?: () => void;
  /** Pending shared files/text from external app share target modal. */
  pendingSharedUpload?: PendingSharedSessionUpload | null;
  /** Called after pendingSharedUpload has been consumed by the target session composer. */
  onPendingSharedUploadConsumed?: (id: string) => void;
  /** Nonce for a native Pro voice intent targeting this session control surface. */
  pendingVoiceOpenNonce?: number | null;
  /** Called once pendingVoiceOpenNonce is consumed (or dropped on disabled target). */
  onPendingVoiceOpenConsumed?: (nonce: number) => void;
  /** Compact mode for sub-session cards — only input, @, ⚡, 📎, send. */
  compact?: boolean;
  /** Whether this full control surface is the active keyboard target for window-level shortcuts. */
  keyboardActive?: boolean;
  /** Monotonic nonce incremented by the owning pane's `@all` capsule to open this composer's quick-collab manager only. */
  quickCollabOpenNonce?: number;
  /** Notifies parent when the quick input panel opens/closes. */
  onQuickOpenChange?: (open: boolean) => void;
  /** Notifies parent when any floating overlay/dropdown is open. */
  onOverlayOpenChange?: (open: boolean) => void;
  /** Optional local optimistic update when transport config changes through quick controls. */
  onTransportConfigSaved?: (transportConfig: Record<string, unknown> | null) => void;
  /** Optional local optimistic update when quick SDK+model switcher changes provider/model. */
  onSessionSaved?: (fields: QuickSdkSavedFields) => void;
  getLatestSession?: () => SessionSwitchComparable | null | undefined;
  onSessionSwitchCommit?: (
    sessionName: string,
    baseline: SessionSwitchBaseline | null,
    applied: AppliedSessionRestartState | null,
  ) => void;
  /** Open the standalone CC Preset manager dialog (undefined for restricted shared actors). */
  onOpenCcPresetManager?: () => void;
  /** Gate version-sensitive panels when the loaded frontend is stale. */
  onVersionSensitiveAction?: (featureLabel: string, action: () => void) => void;
  /** Reports the current composer text to parent surfaces (e.g. footer actions). */
  onComposerTextChange?: (text: string) => void;
  /** Allow opening DocShare controls from embedded FileBrowser overlays (false for shared-in callers). */
  canManageFileShares?: boolean;
}

const MAX_UPLOAD_SIZE_MB = Math.round(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE / (1024 * 1024));
export const OPENSPEC_LIST_REQUEST_TIMEOUT_MS = 12_000;
const OPENSPEC_NON_CHANGE_DIR_NAMES = new Set(['archive']);
// Agent types never offered as execution-clone templates (no cloneable runtime).
// Mirrors `EXCLUDED_TYPES` in P2pConfigPanel's execution-template scan.
const OPENSPEC_EXEC_EXCLUDED_TYPES = new Set(['shell', 'script']);

/** OpenSpec Execute candidate label: session short name + SDK (agent type) +
 *  preset name, so identical-looking workers (w2…wN) are distinguishable. */
function formatExecLabel(shortName: string, sdk?: string | null, preset?: string | null, model?: string | null): string {
  return buildExecutionTemplateLabel({
    shortName,
    agentType: sdk,
    ccPreset: preset,
    modelDisplay: model,
  });
}

type OpenSpecTaskStatsSummary = {
  total: number;
  checked: number;
  unchecked: number;
};

function ComposerDeliveryModeIcon({ append }: { append: boolean }) {
  return append ? (
    <svg class="composer-delivery-mode-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M3.5 5.25h7.25M3.5 9.75h5.25" />
      <path d="M8.5 9.75h3.25a3.75 3.75 0 0 1 3.75 3.75v.75" />
      <path d="m12.75 14.1 1.65 1.65 2.85-3.25" />
    </svg>
  ) : (
    <svg class="composer-delivery-mode-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M3.25 5.25h7.5M3.25 9.5h6" />
      <circle cx="13.5" cy="13" r="3.5" />
      <path d="M13.5 11v2.25l1.5.9" />
    </svg>
  );
}

function ComposerUploadPlusIcon() {
  return (
    <svg class="composer-upload-plus-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 4.25v11.5M4.25 10h11.5" />
    </svg>
  );
}

function ComposerRelayUploadIcon() {
  return (
    <svg class="composer-upload-relay-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M6.25 12.25h7.5a2.75 2.75 0 0 0 .35-5.48A3.85 3.85 0 0 0 6.75 6a2.85 2.85 0 0 0-.5 6.25Z" />
      <path d="M10 15.75V7.75" />
      <path d="M7.85 9.9 10 7.75l2.15 2.15" />
      <circle cx="3.75" cy="15.75" r="1.25" />
      <circle cx="16.25" cy="15.75" r="1.25" />
      <path d="M4.85 14.85 6.95 12.6M15.15 14.85l-2.1-2.25" />
    </svg>
  );
}

interface ComposerUploadActionProps {
  layout?: 'menu' | 'split';
  buttonClass: string;
  r2RelayAvailable: boolean;
  uploadMenuOpen: boolean;
  androidMediaTransport?: FileRelayMode | null;
  onToggleMenu: () => void;
  onToggleAndroidMediaMenu?: (transport: FileRelayMode) => void;
  onOpenMenu: () => void;
  onDirectUpload: () => void;
  onRelayUpload: () => void;
  defaultTransport?: FileRelayMode | null;
  resolveDefaultTransport?: () => FileRelayMode | null;
  onClearDefaultTransport?: () => void;
  defaultCheckedLabel?: string;
  buttonTitle?: string;
  menuRef: { current: HTMLDivElement | null };
  scope: UploadScope;
  disabled: boolean;
  directLabel: string;
  relayLabel: string;
  chooseFilesLabel?: string;
  menuLabel: string;
  preferAlignRight: boolean;
  preferOpenDown?: boolean;
  preventPointerBlur?: boolean;
  showMediaActions?: boolean;
  takePhotoLabel?: string;
  photoLibraryLabel?: string;
  onTakePhoto?: (transport?: FileRelayMode) => void;
  onPhotoLibrary?: (transport?: FileRelayMode) => void;
}

interface UploadMenuPlacement {
  align: 'left' | 'right';
  vertical: 'up' | 'down';
  maxWidth?: number;
}

const UPLOAD_MENU_LONG_PRESS_MS = 450;
const UPLOAD_MENU_MOVE_CANCEL_PX = 10;
const UPLOAD_MENU_CLICK_GUARD_MS = 400;

function useComposerUploadMenuGesture(
  scope: UploadScope,
  enabled: boolean,
  canOpen: () => boolean,
  onOpenMenu: () => void,
  preventFocusLoss?: (e: { preventDefault(): void }) => void,
) {
  const pressRef = useRef<{
    button: HTMLButtonElement;
    opened: boolean;
    moved: boolean;
    cancelTimer: () => void;
    dispose: () => void;
  } | null>(null);
  const clickGuardRef = useRef<{ button: HTMLButtonElement; until: number } | null>(null);
  const reset = useCallback(() => {
    pressRef.current?.dispose();
    clickGuardRef.current = null;
  }, []);
  // A timer belongs to the exact composer and account where the press began.
  // If the button survives a scope change, consume the old press's click; a
  // fresh pointerdown always resets the guard.
  useLayoutEffect(() => () => {
    const button = pressRef.current?.button;
    reset();
    if (button) clickGuardRef.current = { button, until: Infinity };
  }, [scope.userId, scope.serverId, scope.sessionName, enabled, reset]);

  const eligible = () => enabled && scope.userId === getFileRelayUser() && canOpen();
  const guardClick = (button: HTMLButtonElement, until: number) => {
    clickGuardRef.current = { button, until };
  };
  const isGuarded = (button: HTMLButtonElement) => {
    const guard = clickGuardRef.current;
    return guard?.button === button && guard.until >= Date.now();
  };

  const onPointerDown = (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    preventFocusLoss?.(e);
    if (e.button !== 0 || e.isPrimary === false) return;
    reset();
    if (!eligible()) return;

    const button = e.currentTarget;
    const { pointerId, clientX, clientY } = e;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancelTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const press = {
      button,
      opened: false,
      moved: false,
      cancelTimer,
      dispose: () => {
        cancelTimer();
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', finish, true);
        window.removeEventListener('pointercancel', finish, true);
        window.removeEventListener('blur', reset);
        if (pressRef.current === press) pressRef.current = null;
      },
    };
    const movedTooFar = (ev: PointerEvent) =>
      Math.hypot(ev.clientX - clientX, ev.clientY - clientY) > UPLOAD_MENU_MOVE_CANCEL_PX;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || !movedTooFar(ev)) return;
      press.moved = true;
      cancelTimer();
      guardClick(button, Infinity);
    };
    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // Cover release outside the button, including browsers that omit a move.
      if (press.opened || press.moved || movedTooFar(ev) || ev.type === 'pointercancel') {
        guardClick(button, Date.now() + UPLOAD_MENU_CLICK_GUARD_MS);
      }
      press.dispose();
    };
    pressRef.current = press;
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', reset);
    timer = setTimeout(() => {
      timer = null;
      if (!eligible() || !button.isConnected || button.disabled) return;
      press.opened = true;
      // Keep suppression active for the entire hold, even if the finger stays
      // down for several seconds. The short guard starts at pointer release.
      guardClick(button, Infinity);
      onOpenMenu();
    }, UPLOAD_MENU_LONG_PRESS_MS);
  };

  const onContextMenu = (e: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
    if (!eligible()) return;
    e.preventDefault();
    e.stopPropagation();
    const button = e.currentTarget;
    if (isGuarded(button)) return;
    const press = pressRef.current;
    if (press?.button === button) {
      press.cancelTimer();
      if (press.moved) return;
      press.opened = true;
      guardClick(button, Infinity);
    } else {
      guardClick(button, Date.now() + UPLOAD_MENU_CLICK_GUARD_MS);
    }
    onOpenMenu();
  };
  const handleClick = (e: JSX.TargetedMouseEvent<HTMLButtonElement>, action: () => void) => {
    if (isGuarded(e.currentTarget)) {
      clickGuardRef.current = null;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (scope.userId !== getFileRelayUser() || e.currentTarget.disabled) return;
    action();
  };
  return { onPointerDown, onContextMenu, handleClick };
}

function ComposerUploadAction({
  layout = 'menu',
  buttonClass,
  r2RelayAvailable,
  uploadMenuOpen,
  androidMediaTransport = null,
  onToggleMenu,
  onToggleAndroidMediaMenu,
  onOpenMenu,
  onDirectUpload,
  onRelayUpload,
  defaultTransport = null,
  resolveDefaultTransport,
  onClearDefaultTransport,
  defaultCheckedLabel,
  buttonTitle,
  menuRef,
  scope,
  disabled,
  directLabel,
  relayLabel,
  chooseFilesLabel,
  menuLabel,
  preferAlignRight,
  preferOpenDown = false,
  preventPointerBlur = false,
  showMediaActions = false,
  takePhotoLabel,
  photoLibraryLabel,
  onTakePhoto,
  onPhotoLibrary,
}: ComposerUploadActionProps) {
  const preventFocusLoss = preventPointerBlur ? (e: { preventDefault(): void }) => e.preventDefault() : undefined;
  const menuElRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<UploadMenuPlacement | null>(null);

  const isSplit = layout === 'split';
  const hasAndroidMediaActions = Boolean(showMediaActions);
  const activeAndroidMediaTransport = hasAndroidMediaActions ? androidMediaTransport : null;
  const hasMenu = r2RelayAvailable || hasAndroidMediaActions;
  const gesture = useComposerUploadMenuGesture(
    scope,
    hasMenu && !disabled && (!isSplit || Boolean(defaultTransport)),
    () => !isSplit || Boolean(resolveDefaultTransport ? resolveDefaultTransport() : defaultTransport),
    onOpenMenu,
    preventFocusLoss,
  );
  const showMenuInCurrentLayout = uploadMenuOpen
    && !disabled
    && hasMenu
    && (!isSplit || Boolean(defaultTransport) || Boolean(activeAndroidMediaTransport));

  useLayoutEffect(() => {
    if (!showMenuInCurrentLayout) {
      setPlacement(null);
      return;
    }
    const updatePlacement = () => {
      const anchorEl = menuRef.current;
      const menuEl = menuElRef.current;
      if (!anchorEl || !menuEl || typeof window === 'undefined') return;
      const anchorRect = anchorEl.getBoundingClientRect();
      const menuRect = menuEl.getBoundingClientRect();
      let clipLeft = 0;
      let clipTop = 0;
      let clipRight = window.innerWidth || document.documentElement.clientWidth || 0;
      let clipBottom = window.innerHeight || document.documentElement.clientHeight || 0;
      for (let el = anchorEl.parentElement; el && el !== document.documentElement; el = el.parentElement) {
        const style = window.getComputedStyle(el);
        const overflowX = `${style.overflow} ${style.overflowX}`;
        const overflowY = `${style.overflow} ${style.overflowY}`;
        if (!/(hidden|clip|auto|scroll)/.test(`${overflowX} ${overflowY}`)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (/(hidden|clip|auto|scroll)/.test(overflowX)) {
          clipLeft = Math.max(clipLeft, rect.left);
          clipRight = Math.min(clipRight, rect.right);
        }
        if (/(hidden|clip|auto|scroll)/.test(overflowY)) {
          clipTop = Math.max(clipTop, rect.top);
          clipBottom = Math.min(clipBottom, rect.bottom);
        }
      }
      if ((anchorRect.width === 0 && anchorRect.height === 0) || clipRight <= clipLeft || clipBottom <= clipTop) {
        setPlacement({
          align: preferAlignRight ? 'right' : 'left',
          vertical: preferOpenDown ? 'down' : 'up',
        });
        return;
      }
      const rawZoom = getActiveCssZoom(anchorEl.ownerDocument);
      const cssZoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
      const rightwardSpace = Math.max(0, clipRight - anchorRect.left);
      const leftwardSpace = Math.max(0, anchorRect.right - clipLeft);
      const menuWidth = menuRect.width || 168 * cssZoom;
      let align: 'left' | 'right' = preferAlignRight ? 'right' : 'left';
      if (align === 'left' && rightwardSpace < menuWidth && leftwardSpace > rightwardSpace) {
        align = 'right';
      } else if (align === 'right' && leftwardSpace < menuWidth && rightwardSpace > leftwardSpace) {
        align = 'left';
      }
      const chosenWidthSpace = align === 'left' ? rightwardSpace : leftwardSpace;
      const chosenCssWidthSpace = chosenWidthSpace / cssZoom;
      const maxWidth = chosenCssWidthSpace > 8 ? Math.floor(chosenCssWidthSpace - 4) : undefined;

      const upwardSpace = Math.max(0, anchorRect.top - clipTop);
      const downwardSpace = Math.max(0, clipBottom - anchorRect.bottom);
      const neededHeight = (menuRect.height || 84 * cssZoom) + 6 * cssZoom;
      let vertical: 'up' | 'down' = preferOpenDown ? 'down' : 'up';
      if (vertical === 'up' && upwardSpace < neededHeight && downwardSpace > upwardSpace) {
        vertical = 'down';
      } else if (vertical === 'down' && downwardSpace < neededHeight && upwardSpace > downwardSpace) {
        vertical = 'up';
      }
      setPlacement({ align, vertical, ...(maxWidth !== undefined ? { maxWidth } : {}) });
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    window.addEventListener(UI_SCALE_EVENT, updatePlacement);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener(UI_SCALE_EVENT, updatePlacement);
    };
  }, [showMenuInCurrentLayout, preferAlignRight, preferOpenDown, menuRef]);

  if (!hasMenu) {
    return (
      <button
        type="button"
        class={buttonClass}
        onPointerDown={preventFocusLoss}
        onClick={onDirectUpload}
        disabled={disabled}
        title={directLabel}
        aria-label={directLabel}
      >
        {'\u{1F4CE}'}
      </button>
    );
  }
  const activeAlign = placement?.align ?? (preferAlignRight ? 'right' : 'left');
  const activeVertical = placement?.vertical ?? (preferOpenDown ? 'down' : 'up');
  const menuStyle = placement?.maxWidth !== undefined
    ? {
        maxWidth: `${placement.maxWidth}px`,
        ...(placement.maxWidth < 168 ? { minWidth: '0px' } : {}),
      }
    : undefined;
  const renderAndroidMediaMenu = (transport: FileRelayMode) => (
    <div
      ref={menuElRef}
      class={`composer-upload-menu is-align-${activeAlign} is-open-${activeVertical}`}
      style={menuStyle}
      role="menu"
      data-testid="composer-upload-menu"
      data-upload-transport={transport}
      aria-label={transport === FILE_RELAY_MODE.R2 ? relayLabel : directLabel}
    >
      <button
        type="button"
        role="menuitem"
        class="composer-upload-menu-item"
        data-testid="composer-upload-camera-btn"
        onPointerDown={preventFocusLoss}
        onClick={() => onTakePhoto?.(transport)}
      >
        <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F4F7}'}</span>
        <span class="composer-upload-menu-label">{takePhotoLabel}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        class="composer-upload-menu-item"
        data-testid="composer-upload-gallery-btn"
        onPointerDown={preventFocusLoss}
        onClick={() => onPhotoLibrary?.(transport)}
      >
        <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F5BC}\uFE0F'}</span>
        <span class="composer-upload-menu-label">{photoLibraryLabel}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        class="composer-upload-menu-item"
        data-testid="composer-upload-files-btn"
        onPointerDown={preventFocusLoss}
        onClick={() => {
          if (transport === FILE_RELAY_MODE.R2) {
            onRelayUpload();
          } else {
            onDirectUpload();
          }
        }}
      >
        <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F4CE}'}</span>
        <span class="composer-upload-menu-label">{chooseFilesLabel ?? directLabel}</span>
      </button>
    </div>
  );
  if (isSplit) {
    if (!r2RelayAvailable) {
      if (hasAndroidMediaActions) {
        return (
          <div ref={menuRef} class="composer-upload-menu-anchor">
            <button
              type="button"
              class={`${buttonClass} composer-upload-trigger`}
              data-testid="composer-upload-direct-btn"
              data-onboarding="composer-upload"
              aria-haspopup="menu"
              aria-expanded={showMenuInCurrentLayout && activeAndroidMediaTransport === FILE_RELAY_MODE.DIRECT}
              onPointerDown={preventFocusLoss}
              onClick={() => onToggleAndroidMediaMenu?.(FILE_RELAY_MODE.DIRECT)}
              disabled={disabled}
              title={directLabel}
              aria-label={directLabel}
            >
              {'\u{1F4CE}'}
            </button>
            {showMenuInCurrentLayout && renderAndroidMediaMenu(FILE_RELAY_MODE.DIRECT)}
          </div>
        );
      }
      return (
        <button
          type="button"
          class={buttonClass}
          data-onboarding="composer-upload"
          onPointerDown={preventFocusLoss}
          onClick={onDirectUpload}
          disabled={disabled}
          title={directLabel}
          aria-label={directLabel}
        >
          {'\u{1F4CE}'}
        </button>
      );
    }
    const isDirectDefault = defaultTransport === FILE_RELAY_MODE.DIRECT;
    const isRelayDefault = defaultTransport === FILE_RELAY_MODE.R2;
    return (
      <div ref={menuRef} class="composer-upload-menu-anchor composer-upload-split">
        <button
          type="button"
          class={`${buttonClass} composer-upload-trigger${isDirectDefault ? ' has-default-transport' : ''}`}
          data-testid="composer-upload-direct-btn"
          data-onboarding="composer-upload"
          data-default-transport={isDirectDefault ? FILE_RELAY_MODE.DIRECT : undefined}
          aria-haspopup={hasAndroidMediaActions || defaultTransport ? 'menu' : undefined}
          aria-expanded={
            hasAndroidMediaActions
              ? showMenuInCurrentLayout && activeAndroidMediaTransport === FILE_RELAY_MODE.DIRECT
              : defaultTransport
                ? showMenuInCurrentLayout
                : undefined
          }
          onPointerDown={gesture.onPointerDown}
          onClick={(e) => gesture.handleClick(e, () => {
            if (hasAndroidMediaActions && onToggleAndroidMediaMenu) {
              onToggleAndroidMediaMenu(FILE_RELAY_MODE.DIRECT);
            } else {
              onDirectUpload();
            }
          })}
          onContextMenu={gesture.onContextMenu}
          disabled={disabled}
          title={directLabel}
          aria-label={directLabel}
        >
          {'\u{1F4CE}'}
          {isDirectDefault && (
            <span class="composer-upload-default-dot is-direct" aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          class={`${buttonClass} composer-upload-trigger${isRelayDefault ? ' has-default-transport' : ''}`}
          data-testid="composer-r2-upload-btn"
          data-default-transport={isRelayDefault ? FILE_RELAY_MODE.R2 : undefined}
          aria-haspopup={hasAndroidMediaActions || defaultTransport ? 'menu' : undefined}
          aria-expanded={
            hasAndroidMediaActions
              ? showMenuInCurrentLayout && activeAndroidMediaTransport === FILE_RELAY_MODE.R2
              : defaultTransport
                ? showMenuInCurrentLayout
                : undefined
          }
          onPointerDown={gesture.onPointerDown}
          onClick={(e) => gesture.handleClick(e, () => {
            if (hasAndroidMediaActions && onToggleAndroidMediaMenu) {
              onToggleAndroidMediaMenu(FILE_RELAY_MODE.R2);
            } else {
              onRelayUpload();
            }
          })}
          onContextMenu={gesture.onContextMenu}
          disabled={disabled}
          title={relayLabel}
          aria-label={relayLabel}
        >
          <ComposerRelayUploadIcon />
          {isRelayDefault && (
            <span class="composer-upload-default-dot is-relay" aria-hidden="true" />
          )}
        </button>
        {showMenuInCurrentLayout && (
          activeAndroidMediaTransport
            ? renderAndroidMediaMenu(activeAndroidMediaTransport)
            : (
              <div
                ref={menuElRef}
                class={`composer-upload-menu is-align-${activeAlign} is-open-${activeVertical}`}
                style={menuStyle}
                role="menu"
                data-testid="composer-upload-menu"
                aria-label={menuLabel}
              >
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked="true"
                  class="composer-upload-menu-item composer-upload-menu-checkbox"
                  data-testid="composer-upload-default-toggle"
                  onPointerDown={preventFocusLoss}
                  onClick={() => onClearDefaultTransport?.()}
                >
                  <span class="composer-upload-menu-check" aria-hidden="true">{'\u2713'}</span>
                  <span class="composer-upload-menu-label">{defaultCheckedLabel}</span>
                </button>
              </div>
            )
        )}
      </div>
    );
  }
  const resolvedMenuTitle = buttonTitle || menuLabel;
  return (
    <div ref={menuRef} class="composer-upload-menu-anchor">
      <button
        type="button"
        class={`${buttonClass} composer-upload-trigger${defaultTransport ? ' has-default-transport' : ''}`}
        data-testid="composer-upload-menu-btn"
        data-onboarding="composer-upload"
        data-default-transport={defaultTransport ?? undefined}
        aria-haspopup="menu"
        aria-expanded={uploadMenuOpen}
        onPointerDown={gesture.onPointerDown}
        onClick={(e) => gesture.handleClick(e, () => {
          if (hasAndroidMediaActions) {
            onToggleMenu();
            return;
          }
          const activeDefault = resolveDefaultTransport ? resolveDefaultTransport() : defaultTransport;
          if (activeDefault === FILE_RELAY_MODE.DIRECT) {
            onDirectUpload();
            return;
          }
          if (activeDefault === FILE_RELAY_MODE.R2) {
            onRelayUpload();
            return;
          }
          onToggleMenu();
        })}
        onContextMenu={gesture.onContextMenu}
        disabled={disabled}
        title={resolvedMenuTitle}
        aria-label={resolvedMenuTitle}
      >
        <ComposerUploadPlusIcon />
        {defaultTransport && (
          <span
            class={`composer-upload-default-dot ${defaultTransport === FILE_RELAY_MODE.R2 ? 'is-relay' : 'is-direct'}`}
            aria-hidden="true"
          />
        )}
      </button>
      {uploadMenuOpen && !disabled && (
        <div
          ref={menuElRef}
          class={`composer-upload-menu is-align-${activeAlign} is-open-${activeVertical}`}
          style={menuStyle}
          role="menu"
          data-testid="composer-upload-menu"
          aria-label={menuLabel}
        >
          {hasAndroidMediaActions && (
            <>
              <button
                type="button"
                role="menuitem"
                class="composer-upload-menu-item"
                data-testid="composer-upload-camera-btn"
                onPointerDown={preventFocusLoss}
                onClick={() => onTakePhoto?.()}
              >
                <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F4F7}'}</span>
                <span class="composer-upload-menu-label">{takePhotoLabel}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="composer-upload-menu-item"
                data-testid="composer-upload-gallery-btn"
                onPointerDown={preventFocusLoss}
                onClick={() => onPhotoLibrary?.()}
              >
                <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F5BC}\uFE0F'}</span>
                <span class="composer-upload-menu-label">{photoLibraryLabel}</span>
              </button>
            </>
          )}
          <button
            type="button"
            role="menuitem"
            class={`composer-upload-menu-item${r2RelayAvailable && defaultTransport === FILE_RELAY_MODE.DIRECT ? ' is-active-default' : ''}`}
            data-testid="composer-upload-direct-btn"
            onPointerDown={preventFocusLoss}
            onClick={onDirectUpload}
          >
            <span class="composer-upload-menu-icon" aria-hidden="true">{'\u{1F4CE}'}</span>
            <span class="composer-upload-menu-label">{directLabel}</span>
          </button>
          {r2RelayAvailable && (
            <button
              type="button"
              role="menuitem"
              class={`composer-upload-menu-item${defaultTransport === FILE_RELAY_MODE.R2 ? ' is-active-default' : ''}`}
              data-testid="composer-r2-upload-btn"
              onPointerDown={preventFocusLoss}
              onClick={onRelayUpload}
            >
              <span class="composer-upload-menu-icon" aria-hidden="true">
                <ComposerRelayUploadIcon />
              </span>
              <span class="composer-upload-menu-label">{relayLabel}</span>
            </button>
          )}
          {r2RelayAvailable && defaultTransport && (
            <>
              <div class="composer-upload-menu-divider" role="separator" />
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked="true"
                class="composer-upload-menu-item composer-upload-menu-checkbox"
                data-testid="composer-upload-default-toggle"
                onPointerDown={preventFocusLoss}
                onClick={() => onClearDefaultTransport?.()}
              >
                <span class="composer-upload-menu-check" aria-hidden="true">{'\u2713'}</span>
                <span class="composer-upload-menu-label">{defaultCheckedLabel}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

type OpenSpecChangeListItem = {
  name: string;
  taskStats?: OpenSpecTaskStatsSummary;
};

type OpenSpecChangeListCacheEntry = {
  changes: OpenSpecChangeListItem[];
};

function buildOpenSpecChangeListCacheKey(serverId: string | undefined, changesPath: string): string {
  return `${serverId ?? 'local'}:${changesPath.replace(/[\\/]+$/, '')}`;
}

function normalizeOpenSpecTaskStats(value: unknown): OpenSpecTaskStatsSummary | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { total?: unknown; checked?: unknown; unchecked?: unknown };
  const total = typeof record.total === 'number' && Number.isFinite(record.total) ? Math.max(0, Math.trunc(record.total)) : null;
  const checked = typeof record.checked === 'number' && Number.isFinite(record.checked) ? Math.max(0, Math.trunc(record.checked)) : null;
  const unchecked = typeof record.unchecked === 'number' && Number.isFinite(record.unchecked) ? Math.max(0, Math.trunc(record.unchecked)) : null;
  if (total === null || checked === null || unchecked === null) return undefined;
  const safeChecked = Math.min(checked, total);
  return {
    total,
    checked: safeChecked,
    unchecked: Math.min(unchecked, total - safeChecked),
  };
}

function collectOpenSpecTaskStats(entries: ReadonlyArray<{ isDir?: unknown; name?: unknown; openSpecTaskStats?: unknown }> | undefined): Map<string, OpenSpecTaskStatsSummary> {
  const stats = new Map<string, OpenSpecTaskStatsSummary>();
  for (const entry of entries ?? []) {
    if (entry.isDir !== true || typeof entry.name !== 'string') continue;
    const normalized = normalizeOpenSpecTaskStats(entry.openSpecTaskStats);
    if (normalized) stats.set(entry.name, normalized);
  }
  return stats;
}

function openSpecTaskStatsCacheKey(changesPath: string, changeName: string): string {
  return `${changesPath.replace(/[\\/]+$/, '')}/${changeName}`;
}

function mergeOpenSpecTaskStats(
  changes: OpenSpecChangeListItem[],
  stats: Map<string, OpenSpecTaskStatsSummary> | null,
): OpenSpecChangeListItem[] {
  if (!stats || stats.size === 0) return changes;
  return changes.map((change) => {
    const taskStats = stats.get(change.name);
    return taskStats ? { ...change, taskStats } : change;
  });
}

const TRANSPORT_QUEUE_HIDDEN_KEY_PREFIX = 'imcodes:transport-queue-hidden:';
type LocalQueuedTransportEntry = QueueDeliveryPolicy & {
  clientMessageId: string;
  text: string;
  status?: 'sending' | 'queued' | 'failed';
  sharedActor?: SharedActorEnvelope;
  /** Queue version visible when this local optimistic entry was created. */
  queuedAfterVersion?: number;
  /** Creation time used to break same-version realtime empty snapshot races. */
  queuedAtMs?: number;
};

type RealtimeTransportQueueOverride = {
  sessionName: string;
  pendingEntries: LocalQueuedTransportEntry[];
  failedEntries: LocalQueuedTransportEntry[];
  version?: number;
};

function transportQueueHiddenStorageKey(serverId: string | undefined, sessionName: string): string {
  const serverPart = encodeURIComponent(serverId || 'local');
  const sessionPart = encodeURIComponent(sessionName);
  return `${TRANSPORT_QUEUE_HIDDEN_KEY_PREFIX}${serverPart}:${sessionPart}`;
}

function readTransportQueueHidden(serverId: string | undefined, sessionName: string | undefined): boolean {
  if (!sessionName) return false;
  try {
    return window.localStorage.getItem(transportQueueHiddenStorageKey(serverId, sessionName)) === '1';
  } catch {
    return false;
  }
}

function writeTransportQueueHidden(storageKey: string | null, hidden: boolean): void {
  if (!storageKey) return;
  try {
    window.localStorage.setItem(storageKey, hidden ? '1' : '0');
  } catch {
    // localStorage may be unavailable in privacy modes; keep in-memory state.
  }
}

function isModalKeyboardOwnerOpen(): boolean {
  if (typeof document === 'undefined') return false;
  // A lightbox owns Escape: it must close without changing the running
  // session. True modals and the HTML fullscreen preview have the same
  // exclusive keyboard ownership.
  return !!document.querySelector('[role="dialog"][aria-modal="true"], .fb-lightbox, .html-fullscreen-preview');
}

function isTextEntryKeyboardOwner(node: EventTarget | Node | null | undefined): boolean {
  if (!(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  return tag === 'INPUT'
    || tag === 'TEXTAREA'
    || tag === 'SELECT'
    || node.isContentEditable
    || node.getAttribute('contenteditable') === 'true'
    || node.classList.contains('xterm-helper-textarea');
}

type MenuAction = 'restart' | 'new' | 'stop';
type ModelChoice = string;

const IME_ESCAPE_CANCEL_GRACE_MS = 800;
/**
 * How long a voice-notepad send waits for the composer's attachment list to
 * catch up (its uploaded transcript present, a stale one gone) before
 * reporting the send as failed. Uploads and removals have already finished by
 * then; this only bounds a render.
 */
const NOTEPAD_ATTACHMENT_SEND_TIMEOUT_MS = 10_000;

interface PendingNotepadAttachmentSend {
  /** True once the composer's attachments are what this message needs. */
  ready: (attachments: readonly ComposerAttachmentRecord[]) => boolean;
  text: string;
  onAccepted: () => void;
  resolve: (outcome: VoiceNotepadSendOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

/*
 * R3 v2 PR-ρ — Composer attachments now carry a per-composer sequence
 * number `seq` (1, 2, 3, ...) so the user can reference them in chat
 * text via short tags like `#1`, `#2`. The badge UI surfaces the tag
 * (`#1 screenshot.png`) and the send-payload text-prepend uses
 * `#1:(/full/daemon/path)` so the LLM sees the short reference and the
 * exact path it can read. The counter resets naturally on send because
 * `clearComposer` clears the attachments array.
 */
type ComposerAttachment = { path: string; name: string; seq: number };
type ComposerAttachmentRecord = ComposerAttachment & { id?: string; serverId?: string };

interface MountedComposerSkill {
  marker: string;
  name: string;
  sourceLabel?: string;
}

function parseStoredMountedSkills(raw: string | null): MountedComposerSkill[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: MountedComposerSkill[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const marker = typeof (item as MountedComposerSkill).marker === 'string'
        ? (item as MountedComposerSkill).marker.trim()
        : '';
      const name = typeof (item as MountedComposerSkill).name === 'string'
        ? (item as MountedComposerSkill).name.trim()
        : '';
      const sourceLabel = typeof (item as MountedComposerSkill).sourceLabel === 'string'
        ? (item as MountedComposerSkill).sourceLabel!.trim()
        : undefined;
      if (!marker || !name || parseAgentSkillMarkers(marker).length === 0 || seen.has(marker)) continue;
      seen.add(marker);
      result.push(sourceLabel ? { marker, name, sourceLabel } : { marker, name });
    }
    return result;
  } catch {
    return [];
  }
}

function mountedSkillDisplayLabel(
  skill: MountedComposerSkill,
  allMounted: readonly MountedComposerSkill[],
): string {
  const hasDuplicateName = allMounted.some(
    (other) => other.marker !== skill.marker && other.name === skill.name,
  );
  if (hasDuplicateName && skill.sourceLabel) {
    return `${skill.name} (${skill.sourceLabel})`;
  }
  return skill.name;
}

function mergeMountedSkillMarkers(
  baseText: string,
  composerBody: string,
  mountedSkills: readonly MountedComposerSkill[],
  availableSkills: readonly AgentSkillEntry[],
): string {
  if (mountedSkills.length === 0) return baseText;
  const pendingMarkers = deduplicateAgentSkillMarkersAgainstText(
    mountedSkills.map((skill) => skill.marker),
    composerBody,
    availableSkills,
  );
  if (pendingMarkers.length === 0) return baseText;
  const skillRefs = pendingMarkers.join(' ');
  return baseText ? `${skillRefs} ${baseText}` : skillRefs;
}

/** Compact wireframe icon for Quick Peer Audit menu entries. */
function PeerAuditMenuIcon() {
  return (
    <svg
      class="session-action-menu-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.3 15.3 4.2 4.2" />
      <path d="m7.7 10.6 1.8 1.8 3.8-4" />
    </svg>
  );
}

/**
 * Renumber attachments so `seq` is `1..N` in array order. Used after
 * removing a middle attachment so the remaining ones renumber to stay
 * consecutive (otherwise `#1`, `#3`, `#5` gaps would confuse users).
 */
function renumberAttachments(list: ComposerAttachmentRecord[]): ComposerAttachmentRecord[] {
  return list.map((entry, index) => ({ ...entry, seq: index + 1 }));
}

function buildComposerDraftScope(
  activeSession: SessionInfo | null,
  subSessionId?: string,
  serverId?: string | null,
  externalRelayOrigin?: string | null,
): string | null {
  const sessionScope = subSessionId && subSessionId.trim()
    ? `sub:${subSessionId.trim()}`
    : (activeSession?.name?.trim() ? `session:${activeSession.name.trim()}` : null);
  if (!sessionScope) return null;
  const trimmedServerId = serverId?.trim() ?? '';
  const normalizedRelay = externalRelayOrigin ? normalizeRelayOrigin(externalRelayOrigin) : null;
  const prefix = normalizedRelay
    ? `relay:${normalizedRelay}:${trimmedServerId}`
    : trimmedServerId;
  return prefix ? `${prefix}:${sessionScope}` : sessionScope;
}

function buildPastedTextFileName(now = new Date()): string {
  const compact = now.toISOString().replace(/[:.]/g, '-');
  return `pasted-text-${compact}.txt`;
}

function dataTransferHasFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  try {
    return Array.from(dataTransfer.types ?? []).includes('Files');
  } catch {
    return false;
  }
}

type InlinePickerOwner = 'at' | 'alias' | 'machine' | 'server' | 'cloud_doc' | 'task_pair' | 'quick';
type QuickTriggerButtonKind = 'at' | 'phrase' | 'cloud_doc' | 'task_pair' | 'command';

const QUICK_TRIGGER_SYMBOLS: Record<QuickTriggerButtonKind, string> = {
  at: '@',
  phrase: '#',
  cloud_doc: '&',
  task_pair: '%',
  command: '/',
};

function matchesQuickTriggerSymbol(ch: string | undefined, kind: QuickTriggerButtonKind): boolean {
  if (!ch) return false;
  switch (kind) {
    case 'at': return ch === '@' || ch === '\uFF20';
    case 'phrase': return ch === '#' || ch === '\uFF03';
    case 'cloud_doc': return ch === '&' || ch === '\uFF06';
    case 'task_pair': return ch === '%' || ch === '\uFF05';
    case 'command': return ch === '/' || ch === '\uFF0F';
  }
}

interface ModelSeparatorBorrow {
  /** Exact text before the trigger's `start` offset (for typed `/model`, `''`). */
  prefix: string;
  /** Exact original suffix after the borrowed leading space (`originalSuffix === ' ' + remainingSuffix`). */
  remainingSuffix: string;
  /** True once the borrowed space was deleted (e.g. user backspaced past `/model `). */
  spaceDeleted?: boolean;
}

function matchesModelBorrowPrefix(
  text: string,
  start: number,
  borrow: ModelSeparatorBorrow | undefined,
): borrow is ModelSeparatorBorrow {
  return borrow !== undefined && text.slice(0, start) === borrow.prefix;
}

function restoreModelBorrowSuffix(
  text: string,
  start: number,
  suffix: string,
  borrow: ModelSeparatorBorrow | undefined,
  opts?: { requireSpaceDeleted?: boolean },
): { suffix: string; restored: boolean } {
  const needsRestore = opts?.requireSpaceDeleted ? Boolean(borrow?.spaceDeleted) : Boolean(borrow);
  if (needsRestore && matchesModelBorrowPrefix(text, start, borrow) && suffix === borrow.remainingSuffix) {
    return { suffix: ` ${suffix}`, restored: true };
  }
  return { suffix, restored: false };
}

function reconcileModelBorrow(
  text: string,
  start: number,
  caretOffset: number,
  borrow: ModelSeparatorBorrow | undefined,
  inModelStage: boolean,
): ModelSeparatorBorrow | undefined {
  if (!matchesModelBorrowPrefix(text, start, borrow)) return undefined;
  const tail = text.slice(caretOffset);
  if (tail === borrow.remainingSuffix) {
    return { ...borrow, spaceDeleted: !inModelStage };
  }
  if (!inModelStage && tail === ` ${borrow.remainingSuffix}`) {
    return { ...borrow, spaceDeleted: false };
  }
  return undefined;
}

interface ActiveButtonTrigger {
  kind: QuickTriggerButtonKind;
  owner: InlinePickerOwner;
  /** Start offset in preserveEditingLines text (includes auto-prepended leading space, if any). */
  start: number;
  /** Offset of the trigger symbol itself (`start + (addedLeadingSpace ? 1 : 0)`). */
  symbolStart: number;
  /** Exact text inserted by the button (or `/model ` after entering model stage). */
  insertedText: string;
  addedLeadingSpace: boolean;
  /** Original selected text replaced when the button was clicked, restored on empty toggle-off/switch. */
  replacedText: string;
  /** Composer snapshot captured when the bare trigger was inserted/updated. */
  textSnapshot: string;
  inModelStage?: boolean;
  /** Set when `/model` stage-1 reused an existing leading space from the original suffix. */
  modelBorrow?: ModelSeparatorBorrow;
}

type InlineTriggerRangeKind = QuickTriggerButtonKind | 'model' | 'alias' | 'machine' | 'server' | 'skill';

interface RecordedInlineTriggerRange {
  owner: InlinePickerOwner;
  kind: InlineTriggerRangeKind;
  /** Start offset including any auto-prepended leading space (for bare strip/cancel). */
  start: number;
  /** Offset of the trigger symbol itself. */
  symbolStart: number;
  /** End offset of the matched trigger + query slice. */
  end: number;
  /** Exact preserveEditingLines composer text snapshot when the range was recorded. */
  textSnapshot: string;
  /** Set when `/model` stage-1 reused an existing leading space from the original suffix. */
  modelBorrow?: ModelSeparatorBorrow;
}

interface SavedPickerSelection {
  owner: InlinePickerOwner;
  start: number;
  end: number;
}

function appendComposerNewline(parts: string[]): void {
  if (parts.length === 0 || parts[parts.length - 1] !== '\n') parts.push('\n');
}

export function readComposerElementText(
  root: HTMLElement,
  options?: { preserveEditingLines?: boolean },
): string {
  const preserveEditingLines = Boolean(options?.preserveEditingLines);
  const parts: string[] = [];
  let pendingBlockBreak = false;
  let hasContentBeforeBlock = false;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = stripComposerCaretAnchors(node.textContent ?? '');
      if (!preserveEditingLines) {
        parts.push(value);
        return;
      }
      if (pendingBlockBreak && value.length > 0) {
        parts.push('\n');
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (value.length > 0) hasContentBeforeBlock = true;
      parts.push(value);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.dataset?.inlineVoiceRobot === 'true') return;
    const tokenRaw = element.getAttribute?.(COMPOSER_TOKEN_RAW_ATTR);
    if (tokenRaw !== null && tokenRaw !== undefined) {
      if (!preserveEditingLines) {
        parts.push(tokenRaw);
        return;
      }
      if (pendingBlockBreak && tokenRaw.length > 0) {
        parts.push('\n');
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (tokenRaw.length > 0) hasContentBeforeBlock = true;
      parts.push(tokenRaw);
      return;
    }
    const tag = element.tagName;
    const isBlock = isComposerBlockTag(tag);
    if (tag === 'BR') {
      if (!preserveEditingLines) {
        appendComposerNewline(parts);
        return;
      }
      if (pendingBlockBreak) {
        parts.push('\n');
        pendingBlockBreak = false;
      }
      if (hasFollowingVisibleContentInBlock(element, root)) {
        parts.push('\n');
        hasContentBeforeBlock = false;
      } else {
        hasContentBeforeBlock = true;
      }
      return;
    }
    if (!preserveEditingLines) {
      if (isBlock && parts.length > 0) appendComposerNewline(parts);
      element.childNodes.forEach(walk);
      if (isBlock) appendComposerNewline(parts);
      return;
    }
    if (isBlock && (pendingBlockBreak || hasContentBeforeBlock)) {
      parts.push('\n');
      pendingBlockBreak = false;
      hasContentBeforeBlock = false;
    }
    element.childNodes.forEach(walk);
    if (isBlock) {
      pendingBlockBreak = true;
      hasContentBeforeBlock = false;
    }
  };
  root.childNodes.forEach(walk);
  const raw = parts.join('');
  return preserveEditingLines ? raw : raw.replace(/\n+$/g, '');
}

function setComposerElementText(
  root: HTMLElement,
  text: string,
  options?: ComposerTokenRenderOptions,
): void {
  renderTextIntoComposerElement(root, text, options);
}

function measureComposerOffsetAtPoint(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number,
  chipBias: 'start' | 'end' = 'end',
): number {
  let length = 0;
  let pendingBlockBreak = false;
  let hasContentBeforeBlock = false;
  let stopped = false;

  const walk = (node: Node): void => {
    if (stopped) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const full = node.textContent ?? '';
      const slice = stripComposerCaretAnchors(node === targetNode ? full.slice(0, targetOffset) : full);
      if (pendingBlockBreak && slice.length > 0) {
        length += 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (slice.length > 0) hasContentBeforeBlock = true;
      length += slice.length;
      if (node === targetNode) {
        stopped = true;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.dataset?.inlineVoiceRobot === 'true') return;
    const tokenRaw = element.getAttribute?.(COMPOSER_TOKEN_RAW_ATTR);
    if (tokenRaw !== null && tokenRaw !== undefined) {
      if (pendingBlockBreak && tokenRaw.length > 0) {
        length += 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (tokenRaw.length > 0) hasContentBeforeBlock = true;
      if (targetNode === element && targetOffset === 0) {
        stopped = true;
        return;
      }
      if (targetNode === element && targetOffset >= element.childNodes.length) {
        length += tokenRaw.length;
        stopped = true;
        return;
      }
      if (targetNode === element || element.contains(targetNode)) {
        // Points strictly inside an atomic chip (label text node, icon SVG, etc.):
        // bias 'start' maps to the chip's start boundary so non-collapsed selections
        // never drop a partially overlapped chip; bias 'end' maps to the chip's end.
        if (chipBias === 'end') {
          length += tokenRaw.length;
        }
        stopped = true;
        return;
      }
      length += tokenRaw.length;
      return;
    }
    const tag = element.tagName;
    const isBlock = isComposerBlockTag(tag);
    if (tag === 'BR') {
      if (pendingBlockBreak) {
        length += 1;
        pendingBlockBreak = false;
      }
      if (hasFollowingVisibleContentInBlock(element, root)) {
        length += 1;
        hasContentBeforeBlock = false;
      } else {
        hasContentBeforeBlock = true;
      }
      if (node === targetNode) stopped = true;
      return;
    }
    if (isBlock && (pendingBlockBreak || hasContentBeforeBlock)) {
      length += 1;
      pendingBlockBreak = false;
      hasContentBeforeBlock = false;
    }
    const maxChildren = node === targetNode ? Math.min(targetOffset, element.childNodes.length) : element.childNodes.length;
    for (let i = 0; i < maxChildren; i++) {
      walk(element.childNodes[i]);
      if (stopped) return;
    }
    if (node === targetNode) {
      stopped = true;
      return;
    }
    if (isBlock) {
      pendingBlockBreak = true;
      hasContentBeforeBlock = false;
    }
  };

  if (root === targetNode) {
    const maxChildren = Math.min(targetOffset, root.childNodes.length);
    for (let i = 0; i < maxChildren; i++) {
      walk(root.childNodes[i]);
      if (stopped) break;
    }
    return length;
  }

  for (let i = 0; i < root.childNodes.length; i++) {
    walk(root.childNodes[i]);
    if (stopped) break;
  }
  return length;
}

function measureComposerRangeOffsets(
  root: HTMLElement,
  range: Pick<AbstractRange, 'startContainer' | 'startOffset' | 'endContainer' | 'endOffset'>,
): { start: number; end: number } | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const isCollapsed = range.startContainer === range.endContainer && range.startOffset === range.endOffset;
  if (isCollapsed) {
    const off = measureComposerOffsetAtPoint(root, range.startContainer, range.startOffset, 'end');
    return { start: off, end: off };
  }
  const start = measureComposerOffsetAtPoint(root, range.startContainer, range.startOffset, 'start');
  const end = measureComposerOffsetAtPoint(root, range.endContainer, range.endOffset, 'end');
  return start <= end ? { start, end } : { start: end, end: start };
}

function getComposerSelectionOffsets(root: HTMLElement): { start: number; end: number } | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  try {
    return measureComposerRangeOffsets(root, sel.getRangeAt(0));
  } catch {
    return null;
  }
}

function getComposerAnchorAndFocusOffsets(root: HTMLElement): { anchor: number; focus: number } | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  try {
    if (sel.anchorNode && sel.focusNode && root.contains(sel.anchorNode) && root.contains(sel.focusNode)) {
      return {
        anchor: measureComposerOffsetAtPoint(root, sel.anchorNode, sel.anchorOffset),
        focus: measureComposerOffsetAtPoint(root, sel.focusNode, sel.focusOffset),
      };
    }
    const range = sel.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
      return null;
    }
    const start = measureComposerOffsetAtPoint(root, range.startContainer, range.startOffset);
    const end = range.collapsed
      ? start
      : measureComposerOffsetAtPoint(root, range.endContainer, range.endOffset);
    return { anchor: start, focus: end };
  } catch {
    return null;
  }
}

type ComposerOffsetBoundary =
  | { kind: 'text'; node: Text; offset: number }
  | { kind: 'before'; node: Node }
  | { kind: 'after'; node: Node };

function resolveComposerBoundaryAtOffset(
  root: HTMLElement,
  offset: number,
): ComposerOffsetBoundary | null {
  let remaining = Math.max(0, offset);
  let pendingBlockBreak = false;
  let hasContentBeforeBlock = false;
  let resolved: ComposerOffsetBoundary | null = null;

  const walk = (node: Node): void => {
    if (resolved) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const raw = textNode.textContent ?? '';
      const clean = stripComposerCaretAnchors(raw);
      const len = clean.length;
      if (len === 0) return;
      if (pendingBlockBreak && len > 0) {
        if (remaining > 0) remaining -= 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      hasContentBeforeBlock = true;
      if (remaining <= len) {
        resolved = { kind: 'text', node: textNode, offset: logicalOffsetToDomTextOffset(raw, remaining) };
        return;
      }
      remaining -= len;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.dataset?.inlineVoiceRobot === 'true') return;
    const tokenRaw = element.getAttribute?.(COMPOSER_TOKEN_RAW_ATTR);
    if (tokenRaw !== null && tokenRaw !== undefined) {
      if (pendingBlockBreak && tokenRaw.length > 0) {
        if (remaining > 0) remaining -= 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (tokenRaw.length > 0) hasContentBeforeBlock = true;
      if (remaining === 0) {
        const adjBefore = resolveAdjacentTokenTextPoint(element, 'before');
        resolved = adjBefore
          ? { kind: 'text', node: adjBefore.node, offset: adjBefore.offset }
          : { kind: 'before', node: element };
        return;
      }
      if (remaining <= tokenRaw.length) {
        const adjAfter = resolveAdjacentTokenTextPoint(element, 'after');
        resolved = adjAfter
          ? { kind: 'text', node: adjAfter.node, offset: adjAfter.offset }
          : { kind: 'after', node: element };
        return;
      }
      remaining -= tokenRaw.length;
      return;
    }
    const tag = element.tagName;
    const isBlock = isComposerBlockTag(tag);
    if (tag === 'BR') {
      if (pendingBlockBreak) {
        if (remaining > 0) remaining -= 1;
        pendingBlockBreak = false;
      }
      if (hasFollowingVisibleContentInBlock(element, root)) {
        if (remaining <= 0) {
          resolved = { kind: 'before', node: element };
          return;
        }
        remaining = Math.max(0, remaining - 1);
        hasContentBeforeBlock = false;
      } else {
        if (remaining <= 0) {
          resolved = { kind: 'before', node: element };
          return;
        }
        hasContentBeforeBlock = true;
      }
      return;
    }
    if (isBlock && (pendingBlockBreak || hasContentBeforeBlock)) {
      if (remaining > 0) remaining -= 1;
      pendingBlockBreak = false;
      hasContentBeforeBlock = false;
    }
    for (let i = 0; i < element.childNodes.length; i++) {
      walk(element.childNodes[i]);
      if (resolved) return;
    }
    if (isBlock) {
      pendingBlockBreak = true;
      hasContentBeforeBlock = false;
    }
  };

  for (let i = 0; i < root.childNodes.length; i++) {
    walk(root.childNodes[i]);
    if (resolved) break;
  }
  return resolved;
}

function toComposerDomPoint(root: HTMLElement, offset: number): { node: Node; offset: number } {
  const boundary = resolveComposerBoundaryAtOffset(root, offset);
  if (boundary?.kind === 'text') {
    return { node: boundary.node, offset: boundary.offset };
  }
  if (boundary?.kind === 'before' && boundary.node.parentNode) {
    const idx = Array.prototype.indexOf.call(boundary.node.parentNode.childNodes, boundary.node);
    return { node: boundary.node.parentNode, offset: Math.max(0, idx) };
  }
  if (boundary?.kind === 'after' && boundary.node.parentNode) {
    const idx = Array.prototype.indexOf.call(boundary.node.parentNode.childNodes, boundary.node);
    return { node: boundary.node.parentNode, offset: Math.max(0, idx + 1) };
  }
  return { node: root, offset: root.childNodes.length };
}

function moveComposerCaretToLineEdge(
  root: HTMLElement,
  edge: 'start' | 'end',
  extend: boolean,
): { start: number; end: number; textSnapshot: string } | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
  const text = readComposerElementText(root, { preserveEditingLines: true });
  const cur = getComposerAnchorAndFocusOffsets(root);
  const rawAnchor = cur ? cur.anchor : text.length;
  const rawFocus = cur ? cur.focus : text.length;
  const anchorOffset = Math.max(0, Math.min(rawAnchor, text.length));
  const focusOffset = Math.max(0, Math.min(rawFocus, text.length));
  const targetOffset = edge === 'start'
    ? (() => {
        const prevNl = focusOffset > 0 ? text.lastIndexOf('\n', focusOffset - 1) : -1;
        return prevNl >= 0 ? prevNl + 1 : 0;
      })()
    : (() => {
        const nextNl = text.indexOf('\n', focusOffset);
        return nextNl >= 0 ? nextNl : text.length;
      })();
  if (!extend) {
    setComposerCaretOffset(root, targetOffset);
    return { start: targetOffset, end: targetOffset, textSnapshot: text };
  }
  try {
    const sel = window.getSelection();
    if (!sel) return null;
    const anchorPt = toComposerDomPoint(root, anchorOffset);
    const focusPt = toComposerDomPoint(root, targetOffset);
    if (typeof sel.setBaseAndExtent === 'function') {
      sel.setBaseAndExtent(anchorPt.node, anchorPt.offset, focusPt.node, focusPt.offset);
    } else if (typeof document !== 'undefined' && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.setStart(anchorPt.node, anchorPt.offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      if (typeof sel.extend === 'function') {
        sel.extend(focusPt.node, focusPt.offset);
      } else {
        setComposerSelectionOffsets(root, Math.min(anchorOffset, targetOffset), Math.max(anchorOffset, targetOffset));
      }
    }
    return {
      start: Math.min(anchorOffset, targetOffset),
      end: Math.max(anchorOffset, targetOffset),
      textSnapshot: text,
    };
  } catch {
    return null;
  }
}

function setComposerSelectionOffsets(root: HTMLElement, start: number, end: number): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  try {
    const sel = window.getSelection();
    if (!sel || typeof document.createRange !== 'function') return;
    const normStart = Math.max(0, Math.min(start, end));
    const normEnd = Math.max(normStart, end);
    const range = document.createRange();
    const startBoundary = resolveComposerBoundaryAtOffset(root, normStart);
    if (startBoundary?.kind === 'text') {
      range.setStart(startBoundary.node, startBoundary.offset);
    } else if (startBoundary?.kind === 'before') {
      range.setStartBefore(startBoundary.node);
    } else if (startBoundary?.kind === 'after') {
      range.setStartAfter(startBoundary.node);
    } else {
      range.selectNodeContents(root);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    if (normEnd === normStart) {
      range.collapse(true);
    } else {
      const endBoundary = resolveComposerBoundaryAtOffset(root, normEnd);
      if (endBoundary?.kind === 'text') {
        range.setEnd(endBoundary.node, endBoundary.offset);
      } else if (endBoundary?.kind === 'before') {
        range.setEndBefore(endBoundary.node);
      } else if (endBoundary?.kind === 'after') {
        range.setEndAfter(endBoundary.node);
      } else {
        range.setEnd(root, root.childNodes.length);
      }
    }
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* ignore selection errors in environments lacking full Range support */
  }
}

function setComposerCaretOffset(root: HTMLElement, offset: number): void {
  setComposerSelectionOffsets(root, offset, offset);
}

/** Remap a user-moved or default caret/selection across a draining inline voice rewrite. */
function remapSelectionAcrossInlineVoiceDrain(
  priorSel: { start: number; end: number } | null,
  prefixLen: number,
  prevBeforeLen: number,
  newBeforeLen: number,
  maxLen: number,
): { start: number; end: number } {
  const clamp = (pos: number): number => Math.max(0, Math.min(pos, maxLen));
  if (!priorSel) {
    const caret = clamp(newBeforeLen);
    return { start: caret, end: caret };
  }
  if (priorSel.start === prevBeforeLen && priorSel.end === prevBeforeLen) {
    const caret = clamp(newBeforeLen);
    return { start: caret, end: caret };
  }
  const delta = newBeforeLen - prevBeforeLen;
  if (priorSel.start >= prevBeforeLen) {
    return {
      start: clamp(priorSel.start + delta),
      end: clamp(priorSel.end + delta),
    };
  }
  if (priorSel.end <= prefixLen) {
    return {
      start: clamp(priorSel.start),
      end: clamp(priorSel.end),
    };
  }
  const mapEndpoint = (pos: number, isRangeEnd: boolean): number => {
    if (pos > prevBeforeLen) return clamp(pos + delta);
    if (isRangeEnd && pos === prevBeforeLen) return clamp(newBeforeLen);
    if (pos < prefixLen) return clamp(pos);
    return clamp(Math.min(pos, newBeforeLen));
  };
  const mappedStart = mapEndpoint(priorSel.start, false);
  const mappedEnd = Math.max(mappedStart, mapEndpoint(priorSel.end, true));
  return { start: mappedStart, end: mappedEnd };
}

function createInlineVoiceRobotHost(): HTMLSpanElement {
  const host = document.createElement('span');
  host.className = 'controls-inline-voice-robot-host';
  host.setAttribute('contenteditable', 'false');
  host.dataset.inlineVoiceRobot = 'true';
  host.setAttribute('aria-hidden', 'true');
  return host;
}

function detachInlineVoiceRobotHost(host: HTMLSpanElement | null): void {
  if (!host) return;
  const parent = host.parentNode;
  if (!parent) return;
  host.remove();
  if (typeof (parent as Element).normalize === 'function') {
    (parent as Element).normalize();
  }
}

function resolveInlineVoiceRangeRect(
  root: HTMLElement,
  targetNode?: Node | null,
  caretOffsetInNode = 0,
  caretTextOffset?: number,
): DOMRect | null {
  if (targetNode && targetNode.isConnected) {
    if (targetNode.nodeType === Node.ELEMENT_NODE) {
      const rect = (targetNode as HTMLElement).getBoundingClientRect?.();
      if (rect && rect.height > 0.5) return rect;
    } else if (typeof document !== 'undefined' && typeof document.createRange === 'function') {
      try {
        const range = document.createRange();
        const maxLen = (targetNode.textContent ?? '').length;
        range.setStart(targetNode, Math.max(0, Math.min(caretOffsetInNode, maxLen)));
        range.collapse(true);
        const rect = getRangeClientRects(range)[0] ?? range.getBoundingClientRect?.();
        if (rect && rect.height > 0.5) return rect;
      } catch {
        // Fall through to text-offset range resolution.
      }
    }
  }
  if (
    caretTextOffset !== undefined
    && typeof document !== 'undefined'
    && typeof document.createRange === 'function'
  ) {
    const boundary = resolveComposerBoundaryAtOffset(root, Math.max(0, caretTextOffset));
    if (boundary) {
      try {
        const range = document.createRange();
        if (boundary.kind === 'text') {
          range.setStart(boundary.node, Math.min(boundary.offset, boundary.node.data.length));
        } else {
          range.setStartBefore(boundary.node);
        }
        range.collapse(true);
        const rect = getRangeClientRects(range)[0] ?? range.getBoundingClientRect?.();
        if (rect && rect.height > 0.5) return rect;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function scrollComposerToInlineVoiceTail(
  root: HTMLElement,
  targetNode?: Node | null,
  caretOffsetInNode = 0,
  atEnd = true,
  caretTextOffset?: number,
): void {
  if (atEnd) {
    root.scrollTop = root.scrollHeight;
    return;
  }
  const targetRect = resolveInlineVoiceRangeRect(root, targetNode, caretOffsetInNode, caretTextOffset);
  const rootRect = root.getBoundingClientRect?.();
  if (rootRect && rootRect.height > 0 && targetRect && targetRect.height > 0) {
    if (targetRect.bottom > rootRect.bottom - 4) {
      root.scrollTop += targetRect.bottom - rootRect.bottom + 8;
    } else if (targetRect.top < rootRect.top + 4) {
      root.scrollTop = Math.max(0, root.scrollTop - (rootRect.top - targetRect.top + 8));
    }
  }
}

const INLINE_VOICE_NETWORK_ERROR_RE = /^(?:network|network_offline|ws_closed|ws_error|ws_ticket_timeout|ws_ticket_failed|ws_open_timeout|ready_timeout|ws_heartbeat_timeout|ws_send_stalled|ws_send_failed|provider_offline|stop_drain_timeout|connect_failed|Speech recognition timed out)$/i;

function formatInlineVoiceError(
  err: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const trimmed = err.trim();
  if (!trimmed) return '';
  if (INLINE_VOICE_NETWORK_ERROR_RE.test(trimmed)) {
    return t('voice.network_error_stopped');
  }
  return trimmed;
}

function writeInlineVoiceSegmentDom(
  root: HTMLElement,
  before: string,
  after: string,
  robotHost: HTMLSpanElement | null,
  restoreCaret: boolean,
  tokenRenderOptions?: ComposerTokenRenderOptions,
): void {
  while (root.firstChild) {
    root.removeChild(root.firstChild);
  }
  const cleanBefore = before.replace(/\r\n?/g, '\n');
  const cleanAfter = after.replace(/\r\n?/g, '\n');
  if (robotHost) {
    appendComposerSegmentNodes(root, document, cleanBefore, tokenRenderOptions);
    root.appendChild(robotHost);
    appendComposerSegmentNodes(root, document, cleanAfter, tokenRenderOptions);
  } else {
    appendComposerSegmentNodes(root, document, `${cleanBefore}${cleanAfter}`, tokenRenderOptions);
  }
  if (restoreCaret && typeof window !== 'undefined' && typeof document !== 'undefined') {
    setComposerCaretOffset(root, cleanBefore.length);
  }
  const tailBoundary = resolveComposerBoundaryAtOffset(root, cleanBefore.length);
  const tailNode = robotHost
    ?? (tailBoundary?.kind === 'text' ? tailBoundary.node : tailBoundary?.node ?? root.lastChild);
  const tailOffset = tailBoundary?.kind === 'text' ? tailBoundary.offset : 0;
  scrollComposerToInlineVoiceTail(
    root,
    tailNode,
    tailOffset,
    cleanAfter.length === 0,
    cleanBefore.length,
  );
}

const COMPOSER_LINE_RECT_TOLERANCE_PX = 3;

function isCaretLineRect(rect: DOMRect | undefined): rect is DOMRect {
  return Boolean(rect && rect.height > 0.5);
}

function getRangeClientRects(range: Range): DOMRect[] {
  if (typeof range.getClientRects !== 'function') return [];
  return Array.from(range.getClientRects()).filter(isCaretLineRect);
}

function resolveComposerCaretRect(
  range: Range,
  upProbe: Range,
  downProbe: Range,
): DOMRect | null {
  const caretRects = getRangeClientRects(range);
  if (caretRects.length > 0) return caretRects[0];
  const downRects = getRangeClientRects(downProbe);
  if (downRects.length > 0) return downRects[0];
  const upRects = getRangeClientRects(upProbe);
  if (upRects.length > 0) return upRects[upRects.length - 1];
  return null;
}

function isComposerBlockTag(tagName: string): boolean {
  return tagName === 'DIV' || tagName === 'P' || tagName === 'LI';
}

function hasVisibleComposerNodeContent(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return stripComposerCaretAnchors(node.textContent ?? '').length > 0;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as HTMLElement;
  if (element.tagName === 'BR') return true;
  if (isComposerTokenElement(element)) return true;
  for (let i = 0; i < element.childNodes.length; i += 1) {
    if (hasVisibleComposerNodeContent(element.childNodes[i])) return true;
  }
  return false;
}

function hasFollowingVisibleContentInBlock(node: Node, root: HTMLElement): boolean {
  // Climb past transparent inline wrappers (span/b/i/etc.) while stopping at
  // the enclosing block boundary or composer root so a trailing sentinel <br>
  // inside a block does not double-count with the block's own line break.
  let current: Node | null = node;
  while (current && current !== root) {
    let sibling: Node | null = current.nextSibling;
    while (sibling) {
      if (hasVisibleComposerNodeContent(sibling)) return true;
      sibling = sibling.nextSibling;
    }
    const parent: Node | null = current.parentNode;
    if (!parent || parent === root) break;
    if (parent.nodeType === Node.ELEMENT_NODE && isComposerBlockTag((parent as HTMLElement).tagName)) {
      break;
    }
    current = parent;
  }
  return false;
}

function hasStructuralLineBreakRelativeToCaret(
  root: HTMLElement,
  range: Range,
  direction: 'up' | 'down',
): boolean {
  // Linearize structural line indices alongside the caret in document order so
  // `\n`, `<br>`, and block elements (`div`/`p`/`li`) are all detected even
  // when layout rects are absent (e.g. jsdom), without letting a trailing
  // sentinel `<br>` trap `ArrowDown`.
  let line = 0;
  let caretLine: number | null = null;
  let pendingBlockBreak = false;
  let hasContentBeforeBlock = false;

  const maybePlaceCaretAtBoundary = (container: Node, offset: number) => {
    if (caretLine === null && range.startContainer === container && range.startOffset === offset) {
      caretLine = line;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? '';
      if (pendingBlockBreak && value.length > 0) {
        line += 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (value.length > 0) hasContentBeforeBlock = true;
      if (range.startContainer === node) {
        const clampedOffset = Math.max(0, Math.min(range.startOffset, value.length));
        for (let i = 0; i < clampedOffset; i += 1) {
          if (value[i] === '\n') line += 1;
        }
        caretLine = line;
        for (let i = clampedOffset; i < value.length; i += 1) {
          if (value[i] === '\n') line += 1;
        }
      } else {
        for (let i = 0; i < value.length; i += 1) {
          if (value[i] === '\n') line += 1;
        }
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.dataset?.inlineVoiceRobot === 'true') return;
    if (isComposerTokenElement(element)) {
      if (pendingBlockBreak) {
        line += 1;
        pendingBlockBreak = false;
      }
      hasContentBeforeBlock = true;
      return;
    }
    const tag = element.tagName;
    if (tag === 'BR') {
      if (pendingBlockBreak) {
        line += 1;
        pendingBlockBreak = false;
      }
      if (hasFollowingVisibleContentInBlock(element, root)) {
        line += 1;
        hasContentBeforeBlock = false;
      } else {
        hasContentBeforeBlock = true;
      }
      return;
    }

    const isBlock = element !== root && isComposerBlockTag(tag);
    if (isBlock && (pendingBlockBreak || hasContentBeforeBlock)) {
      line += 1;
      pendingBlockBreak = false;
      hasContentBeforeBlock = false;
    }

    const children = element.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      maybePlaceCaretAtBoundary(element, i);
      walk(children[i]);
    }
    maybePlaceCaretAtBoundary(element, children.length);

    if (isBlock) {
      pendingBlockBreak = true;
      hasContentBeforeBlock = false;
    }
  };

  walk(root);
  if (caretLine === null) return false;
  return direction === 'up' ? caretLine > 0 : caretLine < line;
}

/**
 * Determine whether the collapsed selection caret in a `contenteditable` composer
 * currently sits on the first (`'up'`) or last (`'down'`) visual line.
 * Uses Range client rects when layout geometry exists (covering soft line wraps
 * as well as explicit breaks) and falls back to DOM structural line tracking.
 */
export function isCaretAtComposerLineBoundary(
  root: HTMLElement | null,
  direction: 'up' | 'down',
): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!root || !sel || sel.rangeCount === 0) return true;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return true;
  if (!sel.isCollapsed) return false;

  const upProbe = range.cloneRange();
  upProbe.selectNodeContents(root);
  upProbe.setEnd(range.startContainer, range.startOffset);

  const downProbe = range.cloneRange();
  downProbe.selectNodeContents(root);
  downProbe.setStart(range.endContainer, range.endOffset);

  const caretRect = resolveComposerCaretRect(range, upProbe, downProbe);
  if (caretRect) {
    const probeRects = getRangeClientRects(direction === 'up' ? upProbe : downProbe);
    if (probeRects.length === 0) return true;
    const hasOtherLine = probeRects.some((rect) => (
      direction === 'up'
        ? rect.top < caretRect.top - COMPOSER_LINE_RECT_TOLERANCE_PX
          && rect.bottom <= caretRect.top + COMPOSER_LINE_RECT_TOLERANCE_PX
        : rect.bottom > caretRect.bottom + COMPOSER_LINE_RECT_TOLERANCE_PX
          && rect.top >= caretRect.bottom - COMPOSER_LINE_RECT_TOLERANCE_PX
    ));
    return !hasOtherLine;
  }

  return !hasStructuralLineBreakRelativeToCaret(root, range, direction);
}

/**
 * Inline `;` alias-autocomplete trigger. Matches a single `;` that sits at a
 * word boundary (start of text or after whitespace) and is followed by ZERO or
 * more valid alias-name characters, capturing the typed query at the end of the
 * composer text. Zero chars means a bare `;` (at a word boundary) opens the
 * picker with the full alias list; each further char filters it. The char class
 * mirrors `ALIAS_NAME_PATTERN` (`\p{L}\p{N}._-`). A double `;;` (a marker
 * prefix) is excluded so re-editing an inserted `;;(name)` marker does not
 * re-open the picker. Returns the query (possibly empty) or `null` if not triggered.
 */
const ALIAS_INLINE_TRIGGER_RE = /(?:^|\s)[;\uFF1B]([\p{L}\p{N}._-]{0,20})$/u;
const TRAILING_AT_TRIGGER_RE = /[@\uFF20][^\s@\uFF20]*$/;
export function matchInlineAliasTrigger(text: string): string | null {
  const m = ALIAS_INLINE_TRIGGER_RE.exec(text);
  if (!m) return null;
  // Reject when the char just before the matched `;`/`；` is itself a `;`/`；`
  // (e.g. `;;(...)` or `；；` / mixed). The lead boundary already blocks
  // most cases, but `a;;x` would otherwise match on the second `;`.
  const semiIdx = text.length - 1 - m[1].length;
  const prevChar = semiIdx > 0 ? text[semiIdx - 1] : '';
  if (prevChar === ';' || prevChar === '\uFF1B') return null;
  return m[1];
}

/** Inline `$` / fullwidth `＄` skill autocomplete. Numeric-only queries stay ordinary amounts. */
export function matchInlineSkillTrigger(text: string): string | null {
  const m = /(?:^|\s)[$\uFF04]([a-z0-9._-]*)$/iu.exec(text);
  if (!m) return null;
  const query = m[1] ?? '';
  // A lone dollar is ordinary prose/currency; autocomplete starts once the
  // user has typed at least one skill-name character.
  if (!query) return null;
  if (query && /^\d[\d._-]*$/u.test(query)) return null;
  const dollarIdx = text.length - query.length - 1;
  const prevChar = dollarIdx > 0 ? text[dollarIdx - 1] : '';
  if (prevChar === '$' || prevChar === '\uFF04') return null;
  return query;
}

// Inline `;` alias dropdown styles — mirror the AtPicker dropdown look so the
// two inline autocompletes feel identical.
const aliasPickerContainerStyle: Record<string, string | number> = {
  position: 'absolute',
  bottom: '100%',
  left: 0,
  right: 0,
  maxHeight: 280,
  overflowY: 'auto',
  background: 'var(--light-bg-elevated, #14181f)',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
  borderRadius: 8,
  boxShadow: 'var(--light-shadow-lg, 0 -4px 16px rgba(0,0,0,0.48))',
  zIndex: 50,
  padding: '4px 0',
};
const aliasPickerGroupLabelStyle: Record<string, string | number> = {
  padding: '4px 10px 2px',
  fontSize: 10,
  fontWeight: 600,
  color: 'var(--light-text-muted, #64748b)',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
};
const aliasPickerItemStyle: Record<string, string | number> = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '5px 10px',
  cursor: 'pointer',
  fontSize: 13,
  color: 'var(--light-text, #e2e8f0)',
  whiteSpace: 'nowrap',
};
const aliasPickerItemHighlightStyle: Record<string, string | number> = {
  ...aliasPickerItemStyle,
  background: 'var(--light-bg-active, #334155)',
};
const aliasPickerDimStyle: Record<string, string | number> = {
  color: 'var(--light-text-muted, #64748b)',
  fontSize: 11,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  marginLeft: 4,
};
const aliasPickerEmptyStyle: Record<string, string | number> = {
  ...aliasPickerItemStyle,
  color: 'var(--light-text-muted, #64748b)',
  justifyContent: 'center',
  cursor: 'default',
};

function parseStoredComposerAttachments(raw: string | null): ComposerAttachmentRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    /*
     * R3 v2 PR-ρ — Backward-compat: pre-PR-ρ stored entries have
     * `{ path, name }` only (no `seq`). We renumber the surviving
     * entries 1..N in array order so the badge labels stay
     * consecutive across reloads even when the old entries lack
     * `seq`.
     */
    const list: ComposerAttachmentRecord[] = parsed.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const path = typeof (entry as { path?: unknown }).path === 'string'
        ? (entry as { path: string }).path.trim()
        : '';
      const name = typeof (entry as { name?: unknown }).name === 'string'
        ? (entry as { name: string }).name.trim()
        : '';
      if (!path || !name) return [];
      const id = typeof (entry as { id?: unknown }).id === 'string'
        ? (entry as { id: string }).id.trim()
        : undefined;
      const storedServerId = typeof (entry as { serverId?: unknown }).serverId === 'string'
        ? (entry as { serverId: string }).serverId.trim()
        : undefined;
      return [{ path, name, seq: 0, ...(id ? { id } : {}), ...(storedServerId ? { serverId: storedServerId } : {}) }];
    });
    return renumberAttachments(list);
  } catch {
    return [];
  }
}

// Keep the persisted-draft append primitive for single-completion callers and
// compatibility with older composer integrations.  Batched uploads call it
// first, then immediately rewrite the draft in selection order below.
// Best-effort: the transfer has already committed on the daemon, so a storage
// quota/security error must never turn a finished upload into "failed" (the
// guarded helpers keep an in-memory copy when storage refuses).
function appendStoredComposerAttachment(storageKey: string, attachment: ComposerAttachmentRecord): ComposerAttachmentRecord[] {
  const current = parseStoredComposerAttachments(safeSessionStorageGetItem(storageKey));
  const next = renumberAttachments([...current, attachment]);
  safeSessionStorageSetItem(storageKey, JSON.stringify(next), Number.MAX_SAFE_INTEGER);
  return next;
}

type ComposerUploadSnapshot = {
  uploads: ComposerUploadItem[];
  error: string | null;
};

type ComposerUploadItem = {
  id: string;
  scope: UploadScope;
  name: string;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  transport: FileUploadTransportMode;
  totalBytes: number;
  startedAt: number;
  lastSampleAt: number;
  lastSampleBytes: number;
  speedBps: number;
  updatedAt: number;
  /** The daemon path is recorded before the transient row can become done. */
  attachmentPath?: string;
  /** False when failure is permanent (e.g. expired content:// URI needing reselect). */
  retryable?: boolean;
  /** Tracks the wake epoch (connect + online + background) of the last auto-retry. */
  lastAutoRetryEpoch?: string;
  /** Number of automatic wake/reconnect retries attempted for this item. */
  autoRetryCount?: number;
  /** True when hydrated/queued while disconnected or suspended, waiting to start transport on reconnect/resume. */
  waitingForConnection?: boolean;
  phase?: 'preparing' | R2UploadPhase;
  /** True when initiated from the dedicated R2 Relay Upload action and preserved across queues/retries. */
  preferRelay?: boolean;
};

type ComposerUploadEntry = {
  snapshot: ComposerUploadSnapshot;
  listeners: Set<(snapshot: ComposerUploadSnapshot) => void>;
};

type UploadScope = {
  userId: string | null;
  serverId: string | null;
  sessionName: string | null;
};

type UploadMenuScope = UploadScope & {
  androidMediaTransport?: FileRelayMode | null;
};

type AndroidPickerInputKind = 'camera' | 'gallery' | 'android_files' | 'relay_files';

type PendingAndroidPickerRequest = {
  generation: number;
  inputKind: AndroidPickerInputKind;
  scope: UploadScope;
  mode: FileRelayMode;
};

type PendingUploadChoice = {
  files: File[];
  source: 'paste' | 'drop';
  scope: UploadScope;
};

function matchesUploadScope(a: UploadScope, b: UploadScope): boolean {
  return a.userId === b.userId && a.serverId === b.serverId && a.sessionName === b.sessionName;
}

function isComposerUploadInProgress(item: ComposerUploadItem): boolean {
  return item.status === 'uploading' || (item.status === 'done' && !item.attachmentPath);
}

function blocksComposerUploadSend(item: ComposerUploadItem): boolean {
  return isComposerUploadInProgress(item) || item.status === 'error';
}

const DEFAULT_COMPOSER_UPLOAD_STATE: ComposerUploadSnapshot = {
  uploads: [],
  error: null,
};
const MAX_COMPOSER_AUTO_RETRIES = 10;
const composerUploadStore = new Map<string, ComposerUploadEntry>();
const composerUploadAbortControllers = new Map<string, AbortController>();
// Keep the user-selected File alive for an explicit retry.  The transport's
// persisted clientUploadId then resumes the receiver's confirmed prefix rather
// than forcing the user to pick and resend the whole file after a transient
// direct+HTTP failure.
const composerUploadRetryFiles = new Map<string, File>();
const composerUploadClientIds = new Map<string, string>();
const recoveredPendingUploadIds = new Set<string>();
let composerUploadIdCounter = 0;
let composerUploadConnectEpoch = 0;
let composerUploadOnlineEpoch = 0;

function getComposerUploadWakeEpoch(): string {
  return `${composerUploadConnectEpoch}:${composerUploadOnlineEpoch}:${getUploadBackgroundEpoch()}`;
}

export function resetPendingUploadRecoveryForTests(): void {
  // Real uploads intentionally survive unmount; test teardown must cancel
  // outstanding persistence before forgetting its controller.
  for (const controller of composerUploadAbortControllers.values()) controller.abort();
  recoveredPendingUploadIds.clear();
  composerUploadClientIds.clear();
  composerUploadRetryFiles.clear();
  composerUploadAbortControllers.clear();
  composerUploadStore.clear();
  composerUploadConnectEpoch = 0;
  composerUploadOnlineEpoch = 0;
}

function createComposerUploadId(): string {
  composerUploadIdCounter += 1;
  return `upload-${composerUploadIdCounter}`;
}

function getComposerUploadEntry(key: string): ComposerUploadEntry {
  let entry = composerUploadStore.get(key);
  if (!entry) {
    entry = { snapshot: { ...DEFAULT_COMPOSER_UPLOAD_STATE }, listeners: new Set() };
    composerUploadStore.set(key, entry);
  }
  return entry;
}

function getComposerUploadSnapshot(key: string): ComposerUploadSnapshot {
  const snapshot = getComposerUploadEntry(key).snapshot;
  return { ...snapshot, uploads: snapshot.uploads.map((item) => ({ ...item })) };
}

function updateComposerUploadSnapshot(key: string, patch: Partial<ComposerUploadSnapshot>): void {
  const entry = getComposerUploadEntry(key);
  entry.snapshot = {
    ...entry.snapshot,
    ...patch,
    uploads: patch.uploads ? patch.uploads.map((item) => ({ ...item })) : entry.snapshot.uploads,
  };
  const next = getComposerUploadSnapshot(key);
  for (const listener of entry.listeners) listener(next);
}

function addComposerUploadItems(key: string, items: ComposerUploadItem[], replaceIds: readonly string[] = []): void {
  const entry = getComposerUploadEntry(key);
  const replaced = new Set(replaceIds);
  // Publish one snapshot so a retry never leaves the composer without a blocking row.
  updateComposerUploadSnapshot(key, {
    error: null,
    uploads: [...entry.snapshot.uploads.filter((item) => !replaced.has(item.id)), ...items],
  });
}

function updateComposerUploadItem(key: string, id: string, patch: Partial<ComposerUploadItem>): void {
  const entry = getComposerUploadEntry(key);
  updateComposerUploadSnapshot(key, {
    uploads: entry.snapshot.uploads.map((item) => (
      item.id === id ? { ...item, ...patch } : item
    )),
  });
}

function updateComposerUploadProgress(key: string, id: string, rawProgress: number, now = Date.now()): void {
  const entry = getComposerUploadEntry(key);
  const existing = entry.snapshot.uploads.find((item) => item.id === id);
  if (!existing) return;
  const clamped = Math.max(0, Math.min(100, Math.round(rawProgress)));
  const progress = Math.max(existing.progress, clamped);
  const transferredBytes = Math.round((existing.totalBytes * progress) / 100);
  const sampleElapsedMs = now - existing.lastSampleAt;
  let speedBps = existing.speedBps;
  let lastSampleAt = existing.lastSampleAt;
  let lastSampleBytes = existing.lastSampleBytes;
  if (transferredBytes > existing.lastSampleBytes && sampleElapsedMs >= 250) {
    const instantSpeed = ((transferredBytes - existing.lastSampleBytes) * 1000) / sampleElapsedMs;
    speedBps = existing.speedBps > 0
      ? (existing.speedBps * 0.7) + (instantSpeed * 0.3)
      : instantSpeed;
    lastSampleAt = now;
    lastSampleBytes = transferredBytes;
  }
  if (progress === existing.progress && speedBps === existing.speedBps) {
    return;
  }
  updateComposerUploadSnapshot(key, {
    uploads: entry.snapshot.uploads.map((item) => (
      item.id === id
        ? {
            ...item,
            progress,
            speedBps,
            lastSampleAt,
            lastSampleBytes,
            updatedAt: now,
          }
        : item
    )),
  });
}

export const __composerUploadProgressForTests = {
  addItems: addComposerUploadItems,
  updateProgress: updateComposerUploadProgress,
  getSnapshot: getComposerUploadSnapshot,
  subscribe: (key: string, listener: (snapshot: ComposerUploadSnapshot) => void) => {
    const entry = getComposerUploadEntry(key);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  },
};

function updateComposerUploadTransport(
  key: string,
  id: string,
  transport: FileUploadTransportMode,
  now = Date.now(),
): void {
  const entry = getComposerUploadEntry(key);
  updateComposerUploadSnapshot(key, {
    uploads: entry.snapshot.uploads.map((item) => {
      if (item.id !== id || item.transport === transport) return item;
      const enteringDirect = transport === FILE_UPLOAD_TRANSPORT_MODE.DIRECT;
      const restartingForRelay = transport === FILE_UPLOAD_TRANSPORT_MODE.FALLING_BACK
        || (transport === FILE_UPLOAD_TRANSPORT_MODE.RELAY
          && item.transport !== FILE_UPLOAD_TRANSPORT_MODE.FALLING_BACK);
      const resetPhase = enteringDirect || restartingForRelay;
      return {
        ...item,
        transport,
        ...(restartingForRelay ? { progress: 0 } : {}),
        ...(resetPhase ? {
          lastSampleAt: now,
          lastSampleBytes: 0,
          speedBps: 0,
        } : {}),
        updatedAt: now,
      };
    }),
  });
}

function removeComposerUploadItems(key: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const entry = getComposerUploadEntry(key);
  updateComposerUploadSnapshot(key, {
    uploads: entry.snapshot.uploads.filter((item) => !idSet.has(item.id)),
  });
}

function subscribeComposerUploadSnapshot(key: string, listener: (snapshot: ComposerUploadSnapshot) => void): () => void {
  const entry = getComposerUploadEntry(key);
  entry.listeners.add(listener);
  listener(getComposerUploadSnapshot(key));
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entry.snapshot.uploads.length === 0 && !entry.snapshot.error) {
      composerUploadStore.delete(key);
    }
  };
}
type CodexModelChoice = string;
type QwenModelChoice = string;
type P2pMode = string; // 'solo' | single modes | combo pipelines like 'brainstorm>discuss>plan' | typeof P2P_CONFIG_MODE

const MODEL_STORAGE_KEY = 'imcodes-model';
const QWEN_MODEL_STORAGE_KEY = 'imcodes-qwen-model';
const CODEX_MODELS: CodexModelChoice[] = [...CODEX_MODEL_IDS];
const CURSOR_HEADLESS_MODEL_SUGGESTIONS = [...CURSOR_HEADLESS_MODEL_IDS] as const;
const COPILOT_SDK_MODEL_SUGGESTIONS = [...COPILOT_FALLBACK_MODEL_IDS] as const;
const MUSE_SDK_MODEL_SUGGESTIONS = ['muse-spark-1.3', 'muse-spark', 'muse-wonder', 'muse-fast'] as const;
const AGY_SDK_MODEL_SUGGESTIONS = [...AGY_MODEL_IDS] as const;
const P2P_BASE_MODES = ['solo', 'audit', 'review', 'plan', 'brainstorm', 'discuss', P2P_CONFIG_MODE] as const;
const P2P_DROPDOWN_ROUND_OPTIONS = [1, 2, 3, 5] as const;
const P2P_MODE_I18N: Record<string, string> = { solo: 'p2p.mode_solo', audit: 'p2p.mode_audit', review: 'p2p.mode_review', plan: 'p2p.mode_plan', brainstorm: 'p2p.mode_brainstorm', discuss: 'p2p.mode_discuss', [P2P_CONFIG_MODE]: 'p2p.mode_config' };
const P2P_SINGLE_COLORS: Record<string, string> = { solo: 'var(--light-text, #dbe7f5)', audit: 'var(--light-warn, #f59e0b)', review: 'var(--light-info, #3b82f6)', plan: 'var(--light-info, #06b6d4)', brainstorm: 'var(--light-info, #a78bfa)', discuss: 'var(--light-success, #22c55e)', [P2P_CONFIG_MODE]: 'var(--light-text-muted, #94a3b8)' };
const P2P_SINGLE_HEX: Record<string, string> = { solo: '#dbe7f5', audit: '#f59e0b', review: '#3b82f6', plan: '#06b6d4', brainstorm: '#a78bfa', discuss: '#22c55e', [P2P_CONFIG_MODE]: '#94a3b8' };

function getP2pSoloDisplayLabel(): string {
  return 'Team';
}

function getP2pModeColor(mode: string): string {
  if (P2P_SINGLE_COLORS[mode]) return P2P_SINGLE_COLORS[mode];
  // Combo: use color of the last step (the deliverable)
  if (mode.includes(COMBO_SEPARATOR)) {
    const last = mode.split(COMBO_SEPARATOR).pop()?.trim();
    return last ? (P2P_SINGLE_COLORS[last] ?? 'var(--light-text-muted, #94a3b8)') : 'var(--light-text-muted, #94a3b8)';
  }
  return 'var(--light-text-muted, #94a3b8)';
}

function getP2pModeGlowColor(mode: string): string {
  if (P2P_SINGLE_HEX[mode]) return `${P2P_SINGLE_HEX[mode]}40`;
  if (mode.includes(COMBO_SEPARATOR)) {
    const last = mode.split(COMBO_SEPARATOR).pop()?.trim();
    const hex = last ? (P2P_SINGLE_HEX[last] ?? '#94a3b8') : '#94a3b8';
    return `${hex}40`;
  }
  return '#94a3b840';
}

function getP2pModeLabel(mode: string, t: (key: string) => string): string {
  if (mode === 'solo') return getP2pSoloDisplayLabel();
  if (P2P_MODE_I18N[mode]) return t(P2P_MODE_I18N[mode]);
  // Combo: join translated names with →
  if (mode.includes(COMBO_SEPARATOR)) {
    return mode.split(COMBO_SEPARATOR).map((m) => {
      const key = P2P_MODE_I18N[m.trim()];
      return key ? t(key) : m.trim();
    }).join('→');
  }
  return mode;
}

function getP2pMenuItemColor(mode: string, active: boolean): string {
  if (mode === 'solo') return active ? 'var(--light-info, #f8fafc)' : 'var(--light-text, #dbe7f5)';
  return getP2pModeColor(mode);
}

function getAnchoredOverlayStyle(
  trigger: DOMRect,
  minWidth: number,
  viewportWidth: number,
  viewportHeight: number,
): React.CSSProperties {
  const horizontalInset = 8;
  const verticalInset = 12;
  const triggerGap = 6;
  const preferredWidth = Math.max(minWidth, Math.ceil(trigger.width));
  const width = Math.min(preferredWidth, viewportWidth - horizontalInset * 2);
  const maxLeft = Math.max(horizontalInset, viewportWidth - width - horizontalInset);
  const left = Math.min(Math.max(trigger.right - width, horizontalInset), maxLeft);
  const rawAbove = Math.floor(trigger.top - verticalInset);
  const rawBelow = Math.floor(viewportHeight - trigger.bottom - verticalInset);
  const shouldOpenBelow = rawBelow >= 180 || rawBelow >= rawAbove;
  const availableAbove = Math.max(96, rawAbove);
  const availableBelow = Math.max(96, rawBelow);

  const style = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    width: `${Math.round(width)}px`,
    minWidth: `${Math.round(width)}px`,
    maxWidth: `${Math.round(width)}px`,
    maxHeight: `${shouldOpenBelow ? availableBelow : availableAbove}px`,
  } as React.CSSProperties;

  if (shouldOpenBelow) {
    style.top = `${Math.max(Math.round(trigger.bottom + triggerGap), horizontalInset)}px`;
    style.bottom = 'auto'; // clear CSS default bottom: calc(100% + 4px)
  } else {
    style.bottom = `${Math.max(viewportHeight - trigger.top + triggerGap, horizontalInset)}px`;
    style.top = 'auto';
  }

  return style;
}

interface PendingAtTarget {
  session: string;
  mode: string;
  label: string;
}

interface PendingDelegateTarget {
  session: string;
  label: string;
}

interface PendingSendPayload {
  text: string;
  extra: Record<string, unknown>;
  preservesMountedSkills?: boolean;
  delegation?: {
    targetSession: string;
    targetLabel: string;
    task: string;
  };
}

interface BuildSendPayloadOptions {
  textOverride?: string;
  modeOverride?: string;
  syntheticAtTargets?: PendingAtTarget[];
  syntheticConfigOverride?: {
    config: P2pSavedConfig;
    rounds: number;
    modeOverride: string;
  } | null;
}

interface PendingComboSendConfirmation {
  contextKey: string;
  payload: PendingSendPayload;
  modeLabel: string;
  clearComposer: boolean;
  retainOnRejection: boolean;
  onConfirmedAccepted?: () => void;
  onConfirmedRejected?: (reason?: string) => void;
  onCanceled?: () => void;
}

type ManualP2pTargetCandidate = {
  session: string;
  aliases: string[];
};

type ManualP2pResolveResult = {
  orderedTargets: Array<{ session: string; mode: string }>;
  cleanText: string;
};

type P2pConfigTab = 'participants' | 'combos' | 'execution';

type P2pConfigPersistResult = { ok: boolean; error?: string };

type PendingP2pConfigSave = {
  resolve: (result: P2pConfigPersistResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PendingTransportApproval = {
  sessionId: string;
  requestId: string;
  description: string;
  tool?: string;
  provider?: string;
  providerGeneration?: number;
  providerToolUseId?: string;
  inputPreview?: string;
};

// Enter moved after ↓ arrow
const SHORTCUTS: Array<{ label: string; title: string; data: string; wide?: boolean }> = [
  { label: 'Esc',  title: 'Escape',     data: '\x1b' },
  { label: '^C',   title: 'Ctrl+C',     data: '\x03' },
  { label: '^B²',  title: 'Ctrl+B ×2',  data: '\x02\x02' },
  { label: '↑',    title: 'Up arrow',   data: '\x1b[A' },
  { label: '↓',    title: 'Down arrow', data: '\x1b[B' },
  { label: '↵',    title: 'Enter',      data: '\r', wide: true },
  { label: 'Tab',  title: 'Tab',        data: '\t' },
  { label: '↑Tab', title: 'Shift+Tab',  data: '\x1b[Z' },
  { label: '/',    title: 'Slash',      data: '/' },
  { label: '⌫',    title: 'Backspace',  data: '\x7f' },
];

function loadModel(): ModelChoice | null {
  try {
    return normalizeClaudeCodeModelId(localStorage.getItem(MODEL_STORAGE_KEY)) ?? null;
  } catch { /* ignore */ }
  return null;
}

function loadQwenModel(): QwenModelChoice | null {
  try {
    const v = localStorage.getItem(QWEN_MODEL_STORAGE_KEY);
    if (v?.trim()) return v;
  } catch { /* ignore */ }
  return null;
}


function normalizeP2pMode(mode: string): string | null {
  const normalized = mode.trim().toLowerCase();
  if ((P2P_BASE_MODES as readonly string[]).includes(normalized)) return normalized;
  return isComboMode(normalized) ? normalized : null;
}

function buildManualP2pCandidates(
  sessions: SessionInfo[] | undefined,
  subSessions: Props['subSessions'],
): ManualP2pTargetCandidate[] {
  const main = (sessions ?? []).map((s) => ({
    session: s.name,
    aliases: [s.label, s.name].filter((v): v is string => !!v && v.trim().length > 0),
  }));
  const subs = (subSessions ?? []).map((s) => ({
    session: s.sessionName,
    aliases: [s.label, s.sessionName, s.sessionName.replace(/^deck_sub_/, '')].filter((v): v is string => !!v && v.trim().length > 0),
  }));
  return [...main, ...subs];
}

function extractManualP2pTargets(
  text: string,
  candidates: ManualP2pTargetCandidate[],
): ManualP2pResolveResult {
  if (!text.includes('@@')) return { orderedTargets: [], cleanText: text };

  const aliasMap = new Map<string, string | null>();
  for (const candidate of candidates) {
    for (const alias of candidate.aliases) {
      const key = alias.trim().toLowerCase();
      if (!key || key === 'all' || key === 'discuss' || key === 'p2p-config') continue;
      const existing = aliasMap.get(key);
      if (existing === undefined) aliasMap.set(key, candidate.session);
      else if (existing !== candidate.session) aliasMap.set(key, null);
    }
  }

  const orderedTargets: Array<{ session: string; mode: string }> = [];
  const cleanText = text.replace(/@@([^()\n]+?)\(([^()\n]+)\)/g, (match, rawAlias: string, rawMode: string) => {
    const mode = normalizeP2pMode(rawMode);
    if (!mode) return match;
    const alias = rawAlias.trim().toLowerCase();
    if (alias === 'all') {
      orderedTargets.push({ session: '__all__', mode });
      return '';
    }
    const session = aliasMap.get(alias);
    if (!session) return match;
    orderedTargets.push({ session, mode });
    return '';
  }).replace(/\s+/g, ' ').trim();

  return { orderedTargets, cleanText };
}

function useComposerFocusSubscription(
  composerFocusedRef: { current: boolean },
  subscribeFocus: (listener: (focused: boolean) => void) => () => void,
): boolean {
  const [focused, setFocused] = useState(() => composerFocusedRef.current);
  useEffect(() => {
    setFocused(composerFocusedRef.current);
    return subscribeFocus(setFocused);
  }, [composerFocusedRef, subscribeFocus]);
  return focused;
}

function computeUseCompactInlineVoiceButton({
  voiceAvailable,
  hasText,
  focused,
  inlineVoiceActive,
  isMobileLayout,
}: {
  voiceAvailable: boolean;
  hasText: boolean;
  focused: boolean;
  inlineVoiceActive: boolean;
  inlineDesktopVoice: boolean;
  isMobileLayout: boolean;
}): boolean {
  // Compact embedded actions inside `.controls-composer` are strictly mobile-only so
  // Desktop / iPad Safari keep `ComposerDesktopVoiceTrigger` stationary in the utility bar.
  return voiceAvailable
    && isMobileLayout
    && (hasText || focused || inlineVoiceActive);
}

interface ComposerTargetBubbleProps {
  visibleBase: boolean;
  composerFocusedRef: { current: boolean };
  subscribeFocus: (listener: (focused: boolean) => void) => () => void;
  composerTargetPath: string;
  composerParentName: string;
  composerTargetName: string;
}

const ComposerTargetBubble = memo(function ComposerTargetBubble({
  visibleBase,
  composerFocusedRef,
  subscribeFocus,
  composerTargetPath,
  composerParentName,
  composerTargetName,
}: ComposerTargetBubbleProps) {
  const { t } = useTranslation();
  const focused = useComposerFocusSubscription(composerFocusedRef, subscribeFocus);
  if (!visibleBase || !focused) return null;
  return (
    <div
      class="controls-target-bubble"
      role="status"
      aria-live="polite"
      aria-label={t('session.composer_target_aria', { name: composerTargetPath })}
    >
      <span class="controls-target-pulse" aria-hidden="true" />
      <span class="controls-target-label">{t('session.composer_target_label')}</span>
      <span class="controls-target-name" title={composerTargetPath}>
        {composerParentName && composerParentName !== composerTargetName && (
          <>
            <span class="controls-target-parent">{composerParentName}</span>
            <span class="controls-target-arrow" aria-hidden="true">→</span>
          </>
        )}
        <span class="controls-target-child">{composerTargetName}</span>
      </span>
    </div>
  );
});

interface ComposerTrailingActionsSectionProps {
  isMobileLayout: boolean;
  voiceAvailable: boolean;
  inlineDesktopVoice: boolean;
  hasText: boolean;
  inlineVoiceActive: boolean;
  autoDictate: boolean;
  composerFocusedRef: { current: boolean };
  subscribeFocus: (listener: (focused: boolean) => void) => () => void;
  embeddedVoiceButtonRef: { current: HTMLButtonElement | null };
  embeddedPasteButtonRef: { current: HTMLButtonElement | null };
  nativePasteOverlayActive: boolean;
  inputDisabled: boolean;
  sendDisabled: boolean;
  showEmbeddedMobileSendButton: boolean;
  hasVoiceNotepadDraft: boolean;
  onPointerDownVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onPointerMoveVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onPointerUpVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onPointerCancelVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onPointerLeaveVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onLostPointerCaptureVoice: (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => void;
  onContextMenuVoice: (e: JSX.TargetedMouseEvent<HTMLButtonElement>) => void;
  onClickVoice: () => void;
  onPasteClick: () => void;
  onSend: () => void;
  embeddedAttachmentNode: ComponentChildren;
}

const ComposerTrailingActionsSection = memo(function ComposerTrailingActionsSection({
  isMobileLayout,
  voiceAvailable,
  inlineDesktopVoice,
  hasText,
  inlineVoiceActive,
  autoDictate,
  composerFocusedRef,
  subscribeFocus,
  embeddedVoiceButtonRef,
  embeddedPasteButtonRef,
  nativePasteOverlayActive,
  inputDisabled,
  sendDisabled,
  showEmbeddedMobileSendButton,
  hasVoiceNotepadDraft,
  onPointerDownVoice,
  onPointerMoveVoice,
  onPointerUpVoice,
  onPointerCancelVoice,
  onPointerLeaveVoice,
  onLostPointerCaptureVoice,
  onContextMenuVoice,
  onClickVoice,
  onPasteClick,
  onSend,
  embeddedAttachmentNode,
}: ComposerTrailingActionsSectionProps) {
  const { t } = useTranslation();
  const focused = useComposerFocusSubscription(composerFocusedRef, subscribeFocus);
  const useCompactInlineVoiceButton = computeUseCompactInlineVoiceButton({
    voiceAvailable,
    hasText,
    focused,
    inlineVoiceActive,
    inlineDesktopVoice,
    isMobileLayout,
  });
  const showEmbeddedVoiceButton = voiceAvailable && isMobileLayout;
  const showEmbeddedPasteButton = isMobileLayout;
  const inlineReady = inlineVoiceActive || focused || hasText || inlineDesktopVoice;
  const voiceVisualMode: VoiceMicVisualMode = inlineVoiceActive
    ? 'active'
    : (inlineReady ? 'inline' : 'overlay');
  if (!showEmbeddedVoiceButton && !showEmbeddedPasteButton && !embeddedAttachmentNode && !showEmbeddedMobileSendButton) return null;
  return (
    <div class="controls-composer-trailing-actions">
      {showEmbeddedVoiceButton && (
        <button
          ref={embeddedVoiceButtonRef}
          class={`btn btn-voice btn-voice-embedded${useCompactInlineVoiceButton ? ' btn-voice-embedded-compact' : ''}${voiceVisualMode === 'active' ? ' btn-voice-inline-active' : (voiceVisualMode === 'inline' ? ' btn-voice-inline-ready' : '')}`}
          // Prevent touch-start blur and support >=450ms long-press auto-dictation toggle;
          // short tap activates on pointerup (or fallback click) and suppresses trailing click.
          onPointerDown={onPointerDownVoice}
          onPointerMove={onPointerMoveVoice}
          onPointerUp={onPointerUpVoice}
          onPointerCancel={onPointerCancelVoice}
          onPointerLeave={onPointerLeaveVoice}
          onLostPointerCapture={onLostPointerCaptureVoice}
          onContextMenu={onContextMenuVoice}
          onClick={onClickVoice}
          disabled={inputDisabled}
          aria-pressed={voiceVisualMode !== 'overlay' ? inlineVoiceActive : undefined}
          data-voice-trigger="embedded"
          data-onboarding="voice-input"
          data-voice-intent={voiceVisualMode === 'overlay' ? 'overlay' : 'inline'}
          data-voice-mode={useCompactInlineVoiceButton ? 'inline-compact' : undefined}
          data-auto-dictate={autoDictate ? 'true' : 'false'}
          data-inline-voice-active={inlineVoiceActive ? 'true' : undefined}
          data-notepad-draft={hasVoiceNotepadDraft ? 'true' : undefined}
          title={inlineVoiceActive ? t('voice.stop_voice') : (hasVoiceNotepadDraft ? t('voice.notepad_draft_indicator') : (inlineReady ? t('voice.inline_dictate_ready') : t('voice.voice_input')))}
          aria-label={inlineVoiceActive ? t('voice.stop_voice') : t('voice.voice_input')}
        >
          <VoiceMicIcon mode={voiceVisualMode} size={useCompactInlineVoiceButton ? 14 : 16} autoDictate={autoDictate} />
        </button>
      )}
      {showEmbeddedPasteButton && (
        <button
          ref={embeddedPasteButtonRef}
          type="button"
          class="btn btn-paste-embedded"
          data-testid="composer-paste-btn"
          data-native-paste-overlay={nativePasteOverlayActive ? 'active' : undefined}
          disabled={inputDisabled}
          aria-label={t('session.paste')}
          title={t('session.paste')}
          onPointerDown={(e) => {
            if (e.button !== undefined && e.button !== 0) return;
            e.preventDefault();
          }}
          onClick={onPasteClick}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            style={nativePasteOverlayActive ? { opacity: 0 } : undefined}
          >
            <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
          </svg>
        </button>
      )}
      {embeddedAttachmentNode}
      {showEmbeddedMobileSendButton && (
        <button
          type="button"
          class="btn btn-primary btn-send-embedded-compact"
          data-composer-send="mobile-compact"
          disabled={sendDisabled}
          aria-label={t('common.send')}
          title={t('common.send')}
          onPointerDown={(e) => {
            if (e.button !== undefined && e.button !== 0) return;
            e.preventDefault();
          }}
          onClick={onSend}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 19V5" />
            <path d="M5 12l7-7 7 7" />
          </svg>
        </button>
      )}
    </div>
  );
});

interface ComposerDesktopVoiceTriggerProps {
  isMobileLayout: boolean;
  voiceAvailable: boolean;
  inlineDesktopVoice: boolean;
  hasText: boolean;
  inlineVoiceActive: boolean;
  autoDictate: boolean;
  composerFocusedRef: { current: boolean };
  subscribeFocus: (listener: (focused: boolean) => void) => () => void;
  desktopVoiceButtonRef: { current: HTMLButtonElement | null };
  pendingDesktopVoiceFocusRef: { current: boolean };
  inputDisabled: boolean;
  hasVoiceNotepadDraft: boolean;
  onActivate: () => void;
  onToggleAutoDictate: () => void;
}

const ComposerDesktopVoiceTrigger = memo(function ComposerDesktopVoiceTrigger({
  isMobileLayout,
  voiceAvailable,
  inlineDesktopVoice,
  hasText,
  inlineVoiceActive,
  autoDictate,
  composerFocusedRef,
  subscribeFocus,
  desktopVoiceButtonRef,
  pendingDesktopVoiceFocusRef,
  inputDisabled,
  hasVoiceNotepadDraft,
  onActivate,
  onToggleAutoDictate,
}: ComposerDesktopVoiceTriggerProps) {
  const { t } = useTranslation();
  const focused = useComposerFocusSubscription(composerFocusedRef, subscribeFocus);
  const inlineReady = inlineVoiceActive || focused || hasText || inlineDesktopVoice;
  const voiceVisualMode: VoiceMicVisualMode = inlineVoiceActive
    ? 'active'
    : (inlineReady ? 'inline' : 'overlay');
  useLayoutEffect(() => {
    if (isMobileLayout || !voiceAvailable || inputDisabled) {
      pendingDesktopVoiceFocusRef.current = false;
      return;
    }
    if (!pendingDesktopVoiceFocusRef.current) return;
    pendingDesktopVoiceFocusRef.current = false;
    const btn = desktopVoiceButtonRef.current;
    if (!btn || !btn.isConnected || btn.disabled) return;
    try {
      btn.focus({ preventScroll: true });
    } catch {
      btn.focus();
    }
  }, [
    isMobileLayout,
    voiceAvailable,
    inputDisabled,
    pendingDesktopVoiceFocusRef,
    desktopVoiceButtonRef,
  ]);
  if (isMobileLayout || !voiceAvailable) return null;
  return (
    <button
      ref={desktopVoiceButtonRef}
      class={`btn btn-voice${voiceVisualMode === 'active' ? ' btn-voice-inline-active' : (voiceVisualMode === 'inline' ? ' btn-voice-inline-ready' : '')}`}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onActivate}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (inputDisabled) return;
        onToggleAutoDictate();
      }}
      disabled={inputDisabled}
      aria-pressed={voiceVisualMode !== 'overlay' ? inlineVoiceActive : undefined}
      data-voice-trigger="desktop"
      data-onboarding="voice-input"
      data-voice-intent={voiceVisualMode === 'overlay' ? 'overlay' : 'inline'}
      data-auto-dictate={autoDictate ? 'true' : 'false'}
      data-inline-voice-active={inlineVoiceActive ? 'true' : undefined}
      data-notepad-draft={hasVoiceNotepadDraft ? 'true' : undefined}
      title={inlineVoiceActive ? t('voice.stop_voice') : (hasVoiceNotepadDraft ? t('voice.notepad_draft_indicator') : (inlineReady ? t('voice.inline_dictate_ready') : t('voice.voice_input')))}
      aria-label={inlineVoiceActive ? t('voice.stop_voice') : t('voice.voice_input')}
    >
      <VoiceMicIcon mode={voiceVisualMode} size={15} autoDictate={autoDictate} />
    </button>
  );
});

export function SessionControls({ ws, activeSession, connected: connectedProp, inputRef, onAfterAction, onErrorToast, onSuccessToast, onOpenTaskConsole, onCollabJump, onStopProject, onRenameSession, onSettings, onOpenVoiceHotwordsSettings, onShareSession, sessionPinned = false, pinExcludesPairs = false, stopBlockedByPinned = false, onToggleSessionPin, subSessionId, sessionDisplayName, quickData, detectedModel, hideShortcuts, hideWorkflowControls = false, onSend, onRemoveOptimisticMessage, onSendFailed, onSubRestart, onSubNew, onSubStop, activeThinking = false, activeTransportTurn = false, transportTimelineEvents, timelineSettledQueuedIds: timelineSettledQueuedIdsProp, mobileFileBrowserOpen, mobileFileBrowserInitialPath, onMobileFileBrowserClose, onOpenNodeGroups, sessions, subSessions, serverId, externalRelayOrigin: externalRelayOriginProp, serverName, onOpenRemoteDesktop, fileDropTargetRef, quotes, onRemoveQuote, taskQuote, onRemoveTaskQuote, pendingPrefillText, onPendingPrefillApplied, pendingSharedUpload, onPendingSharedUploadConsumed, pendingVoiceOpenNonce, onPendingVoiceOpenConsumed, compact, keyboardActive, quickCollabOpenNonce, onQuickOpenChange, onOverlayOpenChange, onTransportConfigSaved, onSessionSaved, getLatestSession, onSessionSwitchCommit, onOpenCcPresetManager, onVersionSensitiveAction, onComposerTextChange, canManageFileShares = true }: Props) {
  const [quickCollabModalOpen, setQuickCollabModalOpen] = useState(false);
  const [quickCollabWakeHost, setQuickCollabWakeHost] = useState(true);
  const [quickCollabHasLeadingTargets, setQuickCollabHasLeadingTargets] = useState(false);
  const quickCollabInFlightKeysRef = useRef<Set<string>>(new Set());
  const latestActiveSessionRef = useRef<SessionInfo | null | undefined>(activeSession);
  latestActiveSessionRef.current = activeSession;
  const resolveLiveSession = useCallback(
    () => getLatestSession?.() ?? latestActiveSessionRef.current,
    [getLatestSession],
  );
  const resolvedVoiceHotwordProjectKey = useMemo(
    () => (activeSession?.project ? encodeVoiceHotwordProjectKey(activeSession.project, serverId) : null),
    [activeSession?.project, serverId],
  );
  const baseOpenNodeGroups = useNodeGroupsNav(onOpenNodeGroups);
  const handleOpenNodeGroupsFromBrowser = useCallback(() => {
    onMobileFileBrowserClose?.();
    setOpenSpecFolderPath(null);
    baseOpenNodeGroups?.();
  }, [onMobileFileBrowserClose, baseOpenNodeGroups]);
  recordPerfRender(activeSession?.name?.startsWith('deck_sub_') ? 'SessionControls:sub' : 'SessionControls:main');
  const { t, i18n } = useTranslation();
  const { enabled: nonDeveloperMode } = useNonDeveloperMode();
  const deliveryModePref = usePref<SessionSendDeliveryMode>(SESSION_SEND_DELIVERY_USER_PREF_KEY, {
    parse: (raw) => Object.values(SESSION_SEND_DELIVERY_MODES).includes(raw as SessionSendDeliveryMode)
      ? raw as SessionSendDeliveryMode
      : null,
  });
  const deliveryMode = deliveryModePref.value ?? DEFAULT_SESSION_SEND_DELIVERY_MODE;
  const directAppendMode = nonDeveloperMode || deliveryMode === SESSION_SEND_DELIVERY_MODES.APPEND;
  const swipeBackRef = useSwipeBack(onMobileFileBrowserClose);
  const [hasText, setHasText] = useState(false);
  const hasTextRef = useRef(false);
  hasTextRef.current = hasText;
  const lastComposerSelectionRef = useRef<{ start: number; end: number; textSnapshot: string } | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const composerFocusListenersRef = useRef<Set<(focused: boolean) => void>>(new Set());
  const embeddedVoiceButtonRef = useRef<HTMLButtonElement | null>(null);
  const embeddedPasteButtonRef = useRef<HTMLButtonElement | null>(null);
  const terminalPasteButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopVoiceButtonRef = useRef<HTMLButtonElement | null>(null);
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const onAfterActionRef = useRef(onAfterAction);
  onAfterActionRef.current = onAfterAction;
  const pendingDesktopVoiceFocusRef = useRef(false);
  const subscribeComposerFocus = useCallback((listener: (focused: boolean) => void) => {
    composerFocusListenersRef.current.add(listener);
    return () => {
      composerFocusListenersRef.current.delete(listener);
    };
  }, []);
  const [macDesktop, setMacDesktop] = useState(() => isNativeMacDesktop());
  const macDesktopRef = useRef(macDesktop);
  macDesktopRef.current = macDesktop;
  const [pcAppInlineVoice, setPcAppInlineVoice] = useState(() => isPcAppInlineVoiceSupported());
  const inlineDesktopVoice = macDesktop || pcAppInlineVoice;
  const inlineDesktopVoiceRef = useRef(inlineDesktopVoice);
  inlineDesktopVoiceRef.current = inlineDesktopVoice;
  useEffect(() => subscribeDeviceLayoutChange(() => {
    setMacDesktop(isNativeMacDesktop());
    setPcAppInlineVoice(isPcAppInlineVoiceSupported());
  }, { includeResize: false }), []);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const voiceOverlayInitialSnapshotRef = useRef('');
  const inlineDictationBaseTextRef = useRef('');
  const inlineDictationLastSaveAtRef = useRef(0);
  const inlineDictationLastSavedTextRef = useRef('');
  const [voiceOverlayInitialText, setVoiceOverlayInitialText] = useState<string | null>(null);
  const [voiceOverlayInitialBaseText, setVoiceOverlayInitialBaseText] = useState<string | null>(null);
  const [voiceOverlayAutoStart, setVoiceOverlayAutoStart] = useState(true);
  const [inlineVoiceActive, setInlineVoiceActive] = useState(false);
  const [inlineVoiceExpanded, setInlineVoiceExpanded] = useState(false);
  const [inlineVoiceRecognizing, setInlineVoiceRecognizing] = useState(false);
  const [voiceModelLoading, setVoiceModelLoading] = useState(false);
  const [inlineVoiceLevel, setInlineVoiceLevel] = useState(0);
  const [inlineVoicePermissionTarget, setInlineVoicePermissionTarget] = useState<'mic' | 'speech' | null>(null);
  const inlineVoiceActiveRef = useRef(false);
  const inlineVoiceTokenRef = useRef(0);
  const inlineVoicePolishTokenRef = useRef(0);
  const inlineVoiceDrainingTokenRef = useRef<number | null>(null);
  const resolvedInlinePolishProjectRef = useRef<string | undefined>(undefined);
  resolvedInlinePolishProjectRef.current = activeSession?.project?.trim() || undefined;
  const resolvedInlinePolishLanguageRef = useRef<string | undefined>(undefined);
  resolvedInlinePolishLanguageRef.current = (
    i18n?.resolvedLanguage
    || i18n?.language
    || (typeof document !== 'undefined' ? document.documentElement?.lang : '')
    || ''
  ).trim() || undefined;
  const quickDataDataRef = useRef(quickData.data);
  quickDataDataRef.current = quickData.data;
  const activeSessionIncognitoRef = useRef(false);
  const publishComposerTextRef = useRef<(text: string) => void>(() => {});
  const applyInlineVoiceSegmentUpdateRef = useRef<(
    target: HTMLElement,
    nextPartial: string,
    options: {
      preserveRobot: boolean;
      restoreCaretInDom: boolean;
      remapSelection: boolean;
      historySnapshotText: string;
    },
  ) => string>(() => '');
  const inlineVoiceRecognizingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inlineVoiceRobotHostRef = useRef<HTMLSpanElement | null>(null);
  const programmaticVoiceWriteRef = useRef(false);
  const composerTokenRenderOptionsRef = useRef<ComposerTokenRenderOptions>({});
  const inlineVoiceSegmentRef = useRef<{
    prefix: string;
    selectedText: string;
    suffix: string;
    partial: string;
    hasCommittedPartial: boolean;
    caretAfterSegment: number;
    lastWrittenEditingText: string;
  }>({
    prefix: '',
    selectedText: '',
    suffix: '',
    partial: '',
    hasCommittedPartial: false,
    caretAfterSegment: 0,
    lastWrittenEditingText: '',
  });
  const interruptInlineVoiceRef = useRef<(() => void) | null>(null);
  const invalidateInlineVoiceRef = useRef<(() => void) | null>(null);
  const writeComposerManualText = useCallback((el: HTMLElement | null, text: string) => {
    imeComposingRef.current = false;
    invalidateInlineVoiceRef.current?.();
    if (el) setComposerElementText(el, text, composerTokenRenderOptionsRef.current);
  }, []);
  const syncComposerTokenDom = useCallback((el: HTMLElement | null): boolean => {
    if (!el || imeComposingRef.current || programmaticVoiceWriteRef.current || inlineVoiceActiveRef.current) {
      return false;
    }
    const editingText = readComposerElementText(el, { preserveEditingLines: true });
    const renderOpts = composerTokenRenderOptionsRef.current;
    if (!needsComposerTokenDomSync(el, editingText, renderOpts)) {
      if (el.querySelector(`[${COMPOSER_TOKEN_RAW_ATTR}]`) && ensureComposerTokenCaretAnchors(el)) {
        const liveSel = getComposerSelectionOffsets(el);
        if (liveSel && liveSel.start === liveSel.end) {
          setComposerCaretOffset(el, liveSel.start);
        }
      }
      return false;
    }
    const liveSel = getComposerSelectionOffsets(el);
    renderTextIntoComposerElement(el, editingText, renderOpts);
    if (liveSel) {
      setComposerSelectionOffsets(el, liveSel.start, liveSel.end);
      lastComposerSelectionRef.current = {
        start: liveSel.start,
        end: liveSel.end,
        textSnapshot: editingText,
      };
    }
    return true;
  }, []);
  const [voiceHoldActive, setVoiceHoldActive] = useState(false);
  const [voiceHoldHudActive, setVoiceHoldHudActive] = useState(false);
  const [voiceHoldZone, setVoiceHoldZone] = useState<'send' | 'cancel' | 'edit'>('send');
  const voiceHoldDragXRef = useRef(0);
  const voiceHoldHudRef = useRef<VoiceHoldHudHandle | null>(null);
  const [voiceHoldDropY, setVoiceHoldDropY] = useState<number | null>(null);
  const [voiceHoldBottomClearance, setVoiceHoldBottomClearance] = useState<number | null>(null);
  const [voiceHoldText, setVoiceHoldText] = useState('');
  const [voiceHoldPhase, setVoiceHoldPhase] = useState<'starting' | 'recording' | 'ended' | 'draining' | 'dropping'>('starting');
  const [voiceHoldRecognizing, setVoiceHoldRecognizing] = useState(false);
  const [voiceHoldLiveAudio, setVoiceHoldLiveAudio] = useState(false);
  const [voiceHoldError, setVoiceHoldError] = useState<string | null>(null);
  const [activeVoiceService, setActiveVoiceService] = useState<ActiveVoiceServiceInfo | null>(() => getActiveVoiceServiceFrom(VoiceInput));
  const [voiceHoldService, setVoiceHoldService] = useState<ActiveVoiceServiceInfo | null>(null);
  const [remoteVoiceFallbackNotice, setRemoteVoiceFallbackNotice] = useState<string | null>(() => {
    if (!Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'getRemoteVoiceState')) return null;
    const fn = (RemoteVoiceClient as { getRemoteVoiceState?: () => { fallbackNotice?: string | null } }).getRemoteVoiceState;
    return typeof fn === 'function' ? fn()?.fallbackNotice ?? null : null;
  });
  const [remoteVoiceEngineState, setRemoteVoiceEngineState] = useState<{
    primaryDeviceId: string | null;
    providers: RemoteVoiceProviderInfo[];
  }>(() => {
    if (!Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'getRemoteVoiceState')) {
      return { primaryDeviceId: null, providers: [] };
    }
    const fn = (RemoteVoiceClient as {
      getRemoteVoiceState?: () => { primaryDeviceId?: string | null; providers?: RemoteVoiceProviderInfo[] };
    }).getRemoteVoiceState;
    const st = typeof fn === 'function' ? fn() : undefined;
    return {
      primaryDeviceId: st?.primaryDeviceId ?? null,
      providers: Array.isArray(st?.providers) ? st.providers : [],
    };
  });
  const inlineVoiceEngineSwitchRef = useRef<{
    active: boolean;
    seq: number;
    stopPromise: Promise<void> | null;
  }>({ active: false, seq: 0, stopPromise: null });

  useEffect(() => {
    setActiveVoiceService(getActiveVoiceServiceFrom(VoiceInput));
    return subscribeActiveVoiceServiceFrom(VoiceInput, (info) => {
      setActiveVoiceService(info);
      if (info && (voiceHoldActiveRef.current || voiceHoldTxRef.current !== null)) {
        setVoiceHoldService(info);
        if (info.isFallback && voiceHoldTxRef.current?.phase === 'draining') {
          const pendingFallbackBudget = getPendingFallbackDrainBudgetMsFrom(VoiceInput);
          const fallbackBudget = pendingFallbackBudget !== null
            ? pendingFallbackBudget + 2_000
            : VOICE_HOLD_FALLBACK_FINALIZE_DRAIN_MS;
          voiceHoldTxRef.current.extendDrainForFallback?.(fallbackBudget);
        }
      }
    });
  }, []);

  useEffect(() => {
    if (!Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'getRemoteVoiceState')
      && !Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'subscribeRemoteVoiceState')) {
      return undefined;
    }
    const readFn = Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'getRemoteVoiceState')
      ? (RemoteVoiceClient as {
          getRemoteVoiceState?: () => {
            fallbackNotice?: string | null;
            primaryDeviceId?: string | null;
            providers?: RemoteVoiceProviderInfo[];
          };
        }).getRemoteVoiceState
      : undefined;
    const applyState = (state: {
      fallbackNotice?: string | null;
      primaryDeviceId?: string | null;
      providers?: RemoteVoiceProviderInfo[];
    } | undefined) => {
      setRemoteVoiceFallbackNotice(state?.fallbackNotice ?? null);
      const nextPrimary = state?.primaryDeviceId ?? null;
      const nextProviders = Array.isArray(state?.providers) ? state.providers : [];
      setRemoteVoiceEngineState((prev) => (
        prev.primaryDeviceId === nextPrimary && prev.providers === nextProviders
          ? prev
          : { primaryDeviceId: nextPrimary, providers: nextProviders }
      ));
    };
    if (typeof readFn === 'function') {
      applyState(readFn());
    }
    const subFn = Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'subscribeRemoteVoiceState')
      ? (RemoteVoiceClient as {
          subscribeRemoteVoiceState?: (cb: (state: {
            fallbackNotice?: string | null;
            primaryDeviceId?: string | null;
            providers?: RemoteVoiceProviderInfo[];
          }) => void) => () => void;
        }).subscribeRemoteVoiceState
      : undefined;
    return typeof subFn === 'function'
      ? subFn((state) => {
          applyState(state);
        })
      : undefined;
  }, []);

  const isIosVoiceRuntime = isIosNativePlatform();
  const activeOrHoldVoiceService = voiceHoldService ?? activeVoiceService;
  const inlineVoiceServiceLabel = inlineVoiceActive
    ? formatActiveVoiceServiceLabel(activeVoiceService, t, isIosVoiceRuntime)
    : '';
  const voiceHudMount = usePcAppVoiceHudMount(inlineVoiceActive || voiceModelLoading);
  const inlineVoiceHudLevelRef = useRef<InlineVoiceHudLevelChannel | null>(null);
  if (!inlineVoiceHudLevelRef.current) {
    inlineVoiceHudLevelRef.current = createInlineVoiceHudLevelChannel();
  }
  const voiceHoldServiceLabel = voiceHoldHudActive
    ? formatActiveVoiceServiceLabel(activeOrHoldVoiceService, t, isIosVoiceRuntime)
    : '';
  const voiceHoldFallbackReason = voiceHoldHudActive && activeOrHoldVoiceService?.isFallback
    ? formatRemoteVoiceFallbackReason(remoteVoiceFallbackNotice)
    : null;
  const voiceHoldEarlyPrimeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldEarlyPrimeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldReadinessUnsubRef = useRef<(() => void) | null>(null);
  const voiceHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldSlideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldStartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldStartTimeoutOwnerRef = useRef<NonNullable<typeof voiceHoldTxRef.current> | null>(null);
  const voiceHoldRecognizingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldDropTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldDropCancelRef = useRef<(() => void) | null>(null);
  const voiceHoldAbortDrainRef = useRef<{ token: number; promise: Promise<void> } | null>(null);
  const voiceHoldAbortSeqRef = useRef(0);
  const voiceHoldPointerRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    wasFocused: boolean;
    pointerType: string;
    slideIntentDx: number | null;
    downAt: number;
    lastActivityAt: number;
    captureLost: boolean;
    waitingForDrain: boolean;
  } | null>(null);
  const pendingMobileInitialEndFocusRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    pointerType: string;
  } | null>(null);
  const composerTapStateRef = useRef<{
    x: number;
    y: number;
    moved: boolean;
    holdActivated: boolean;
    preFocusCaret: { node: Node; offset: number } | null;
  } | null>(null);
  const skipZoomCaretOnNextClickRef = useRef(false);
  const pendingTouchClickFocusConfirmRef = useRef<{
    until: number;
    caret: { node: Node; offset: number } | null;
    pendingAutoDictateActivation: boolean;
  } | null>(null);
  const voiceHoldPendingRef = useRef(false);
  const didPrimeVoiceGestureRef = useRef(false);
  const pendingPrimeCancelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceHoldActiveRef = useRef(false);
  const voiceHoldZoneRef = useRef<'send' | 'cancel' | 'edit'>('send');
  const voiceHoldTokenRef = useRef(0);
  const voiceHoldTxRef = useRef<{
    id: number;
    baseText: string;
    transcript: string;
    lastNonEmptyTranscript: string;
    draftScope: string | null;
    zone: 'send' | 'cancel' | 'edit';
    phase: 'starting' | 'recording' | 'ended' | 'draining' | 'dropping' | 'failed' | 'settled';
    error: string | null;
    pointerType: string;
    hudShownAt: number;
    readyHapticFired: boolean;
    didStartRecording: boolean;
    hadLiveAudio: boolean;
    settled: boolean;
    startSettled: boolean;
    restoredToComposer: boolean;
    pointerReleased: boolean;
    awaitingNativePermission: boolean;
    pointerEndedDuringPermissionPrompt: 'up' | 'cancel' | null;
    startPromise: Promise<boolean> | null;
    drainPromise: Promise<void> | null;
    drainStartedAt: number | null;
    interruptDrain: (() => void) | null;
    shrinkDrainToFailed: (() => void) | null;
    extendDrainForFallback: ((budgetMs?: number) => void) | null;
    fallbackDrainTargetMs: number;
  } | null>(null);
  const composerDraftScopeRef = useRef<string | null>(null);
  const voiceHoldLiveAudioRef = useRef(false);
  const voiceHoldTranscriptRef = useRef<HTMLDivElement | null>(null);
  const inputDisabledRef = useRef(false);
  const hasAttachmentOrDelegateRef = useRef(false);
  const voiceHoldReadyRef = useRef(false);
  const composerFocusedRef = useRef(false);
  const voiceWindowCleanupRef = useRef<(() => void) | null>(null);
  const voicePointerMoveHandlerRef = useRef<(event: PointerEvent) => void>(() => {});
  const voicePointerEndHandlerRef = useRef<(event: PointerEvent, cancelled?: boolean) => void>(() => {});
  const voiceHoldInterruptHandlerRef = useRef<() => void>(() => {});
  const handledVoicePointerEventsRef = useRef<WeakSet<Event>>(new WeakSet());
  const touchTapCompatShieldCleanupRef = useRef<(() => void) | null>(null);
  const suppressComposerClickFocusRef = useRef(false);
  const suppressComposerClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const postVoiceHoldClickGuardUntilRef = useRef(0);
  const embeddedVoicePressRef = useRef<{
    status: 'idle' | 'active' | 'long_pressed' | 'cancelled';
    pointerId: number | null;
    startX: number;
    startY: number;
    timerId: ReturnType<typeof setTimeout> | null;
    pointerType: string;
    suppressTrailingClick: boolean;
    suppressTimerId: ReturnType<typeof setTimeout> | null;
  }>({
    status: 'idle',
    pointerId: null,
    startX: 0,
    startY: 0,
    timerId: null,
    pointerType: '',
    suppressTrailingClick: false,
    suppressTimerId: null,
  });
  const lastEmbeddedTouchPointerTsRef = useRef(0);
  const suppressAutoDictateUntilBlurRef = useRef(false);
  const voiceOpenRef = useRef(voiceOpen);
  voiceOpenRef.current = voiceOpen;
  const stopInlineVoiceRef = useRef<(options?: {
    abort?: boolean;
    restoreCaret?: boolean;
    skipStateUpdate?: boolean;
    skipPolish?: boolean;
  }) => Promise<void>>(() => Promise.resolve());
  const [menuOpen, setMenuOpen] = useState(false);
  const [atPickerOpen, setAtPickerOpen] = useState(false);
  const atPickerOpenRef = useRef(atPickerOpen);
  atPickerOpenRef.current = atPickerOpen;
  const [atQuery, setAtQuery] = useState('');
  const [atPickerStage, setAtPickerStage] = useState<'choose' | 'files' | 'agents' | 'mode' | 'team' | 'aliases' | 'machines' | 'servers' | 'skills'>('choose');
  const atPickerStageRef = useRef(atPickerStage);
  atPickerStageRef.current = atPickerStage;
  const handleAtPickerStageChange = useCallback((stage: 'choose' | 'files' | 'agents' | 'mode' | 'team' | 'aliases' | 'machines' | 'servers' | 'skills') => {
    atPickerStageRef.current = stage;
    setAtPickerStage(stage);
  }, []);
  const atJustClosedRef = useRef(false);
  const atSelectionLockRef = useRef(false);
  const atSelectionSnapshotRef = useRef('');
  // Inline `;` alias autocomplete — mirrors the `@` picker's inline trigger.
  const [aliasPickerOpen, setAliasPickerOpen] = useState(false);
  const [aliasQuery, setAliasQuery] = useState('');
  const [aliasHighlightIdx, setAliasHighlightIdx] = useState(0);
  const aliasJustClosedRef = useRef(false);
  // Set for the input event immediately following a paste so pasted text ending
  // in `;name` never opens the inline alias picker (paste must not trigger).
  const aliasPasteSuppressRef = useRef(false);
  // Inline `:` / `：` server autocomplete — mirrors the inline `;` alias trigger,
  // inserting canonical `::(<serverId>)-(<name>) ` cross-server references.
  const [serverPickerOpen, setServerPickerOpen] = useState(false);
  const [serverQuery, setServerQuery] = useState('');
  const [serverHighlightIdx, setServerHighlightIdx] = useState(0);
  const serverJustClosedRef = useRef(false);
  const serverPasteSuppressRef = useRef(false);
  // Inline `^` machine autocomplete — mirrors the inline `;` alias trigger, but
  // for a `^^(name)` machine target marker. Connectivity is informational;
  // offline nodes remain selectable so a request can target their stable ref.
  const [machinePickerOpen, setMachinePickerOpen] = useState(false);
  const [machineQuery, setMachineQuery] = useState('');
  const [machineHighlightIdx, setMachineHighlightIdx] = useState(0);
  const machineJustClosedRef = useRef(false);
  // Set for the input event immediately following a paste so pasted text ending
  // in `^name` never opens the inline machine picker (paste must not trigger).
  const machinePasteSuppressRef = useRef(false);
  const [targetMachineOpen, setTargetMachineOpen] = useState(false);
  const targetMachineRef = useRef<HTMLDivElement>(null);
  const targetMachineButtonRef = useRef<HTMLButtonElement>(null);
  const targetMachineDropdownRef = useRef<HTMLDivElement>(null);
  const [targetMachineDropdownStyle, setTargetMachineDropdownStyle] = useState<JSX.CSSProperties | undefined>(undefined);
  const [targetMachineSelections, setTargetMachineSelections] = useState<Record<string, { nodeId: string; displayName: string }>>({});
  const pcAppLocalNodeBridge = getPcAppBridge()?.localNode;
  const isPcAppRuntime = Boolean(pcAppLocalNodeBridge);
  const [localNodeStatus, setLocalNodeStatus] = useState<PcAppLocalNodeStatus | null>(null);
  const [localNodeInstallError, setLocalNodeInstallError] = useState<string | null>(null);
  const [pendingLocalNodeActivation, setPendingLocalNodeActivation] = useState<{
    epoch: number;
    mode: 'target' | 'inline';
    sessionKey: string | null;
    origin: string;
    serverId: string | null;
    nodeId: string | null;
    localBoundServerId: string | null;
    inlineEpoch: number | null;
    inlinePrefix: string | null;
    deadlineAt: number;
  } | null>(null);
  const localNodeActivationEpochRef = useRef(0);
  const inlineMachineIntentEpochRef = useRef(0);
  const activeInlineMachinePrefixRef = useRef<string | null>(null);
  const machinePickerOpenRef = useRef(false);
  machinePickerOpenRef.current = machinePickerOpen;
  const currentTaskPairReferences = () => {
    const snapshot = (window as Window & { __imcodesTaskPairSnapshot?: { serverId?: string } }).__imcodesTaskPairSnapshot;
    return snapshot?.serverId && snapshot.serverId !== serverId ? [] : openTaskPairReferences(snapshot);
  };
  const [taskPairReferences, setTaskPairReferences] = useState<TaskPairReference[]>(currentTaskPairReferences);
  const [taskPairPickerOpen, setTaskPairPickerOpen] = useState(false);
  const [taskPairQuery, setTaskPairQuery] = useState('');
  const [taskPairHighlightIdx, setTaskPairHighlightIdx] = useState(0);
  const taskPairPickerRef = useRef<HTMLDivElement>(null);
  const taskPairJustClosedRef = useRef(false);
  // Quick phrases are user-input affordances. Programmatic composer writes and
  // paste may contain attachment-like `#...` text, so suppress their one
  // corresponding input event without disabling later keyboard edits.
  const quickPhraseInputSuppressRef = useRef(false);
  const [quickSuggestionKind, setQuickSuggestionKind] = useState<'command' | 'phrase' | 'model' | 'skill' | null>(null);
  const [quickSuggestionQuery, setQuickSuggestionQuery] = useState('');
  const [quickSuggestionHighlightIdx, setQuickSuggestionHighlightIdx] = useState(0);
  const agentSkillsContextKey = serverId
    ? `${serverId}\0${activeSession?.name ?? ''}\0${activeSession?.projectDir ?? ''}`
    : '';
  const agentSkillsContextKeyRef = useRef(agentSkillsContextKey);
  agentSkillsContextKeyRef.current = agentSkillsContextKey;
  const [agentSkillsState, setAgentSkillsState] = useState<{ contextKey: string; skills: AgentSkillEntry[] }>({
    contextKey: '',
    skills: [],
  });
  const [agentSkillsLoadingState, setAgentSkillsLoadingState] = useState<{ contextKey: string; loading: boolean }>({
    contextKey: '',
    loading: false,
  });
  const agentSkills = useMemo(
    () => (agentSkillsContextKey && agentSkillsState.contextKey === agentSkillsContextKey ? agentSkillsState.skills : []),
    [agentSkillsContextKey, agentSkillsState],
  );
  const agentSkillsLoading = Boolean(agentSkillsContextKey)
    && (agentSkillsLoadingState.contextKey !== agentSkillsContextKey || agentSkillsLoadingState.loading);
  const agentSkillsReqGenRef = useRef(0);
  const buttonPickerSelectionRef = useRef<SavedPickerSelection | null>(null);
  const activeButtonTriggerRef = useRef<ActiveButtonTrigger | null>(null);
  const inlineTriggerRangeRef = useRef<RecordedInlineTriggerRange | null>(null);
  const setInlineTriggerRange = useCallback((range: RecordedInlineTriggerRange | null) => {
    inlineTriggerRangeRef.current = range;
  }, []);
  const clearInlineTriggerRange = useCallback((owner?: InlinePickerOwner) => {
    if (!owner || inlineTriggerRangeRef.current?.owner === owner) {
      inlineTriggerRangeRef.current = null;
    }
  }, []);
  const resolveAtServerStageQuery = useCallback((textBeforeCaret: string, caretOffset: number): { index: number; query: string } | null => {
    if (!atPickerOpenRef.current || atPickerStageRef.current !== 'servers') return null;
    const activeAt = activeButtonTriggerRef.current?.kind === 'at' ? activeButtonTriggerRef.current : null;
    const trackedAt = inlineTriggerRangeRef.current?.owner === 'at' ? inlineTriggerRangeRef.current : null;
    const symbolStart = activeAt?.symbolStart ?? trackedAt?.symbolStart ?? -1;
    if (symbolStart < 0 || symbolStart >= caretOffset) return null;
    if (!/[@\uFF20]/u.test(textBeforeCaret[symbolStart] ?? '')) return null;
    const serverQuery = textBeforeCaret.slice(symbolStart + 1, caretOffset);
    if (/[\r\n@\uFF20]/u.test(serverQuery)) return null;
    return { index: symbolStart, query: serverQuery };
  }, []);
  const syncAtServerPickerAfterManualEdit = useCallback((editingText: string, caretOffset: number) => {
    if (!atPickerOpenRef.current || atPickerStageRef.current !== 'servers') return;
    const textBeforeCaret = editingText.slice(0, caretOffset);
    const resolved = resolveAtServerStageQuery(textBeforeCaret, caretOffset);
    if (!resolved) {
      activeButtonTriggerRef.current = null;
      clearInlineTriggerRange('at');
      setAtPickerOpen(false);
      handleAtPickerStageChange('choose');
      setAtQuery('');
      return;
    }
    setInlineTriggerRange({
      owner: 'at',
      kind: 'at',
      start: resolved.index,
      symbolStart: resolved.index,
      end: caretOffset,
      textSnapshot: editingText,
    });
    if (activeButtonTriggerRef.current?.kind === 'at') {
      const btn = activeButtonTriggerRef.current;
      activeButtonTriggerRef.current = {
        ...btn,
        textSnapshot: editingText,
        insertedText: editingText.slice(btn.start, caretOffset),
      };
    }
    setAtQuery(resolved.query);
  }, [clearInlineTriggerRange, handleAtPickerStageChange, resolveAtServerStageQuery, setInlineTriggerRange]);
  const consumeInlineTriggerRange = useCallback((
    owner: InlinePickerOwner,
    allowedKinds?: readonly InlineTriggerRangeKind[],
  ): RecordedInlineTriggerRange | null => {
    const rec = inlineTriggerRangeRef.current;
    if (!rec || rec.owner !== owner) return null;
    if (allowedKinds && !allowedKinds.includes(rec.kind)) return null;
    inlineTriggerRangeRef.current = null;
    return rec;
  }, []);
  const clearButtonPickerSelection = useCallback((owner?: InlinePickerOwner) => {
    if (!owner || buttonPickerSelectionRef.current?.owner === owner) {
      buttonPickerSelectionRef.current = null;
    }
    if (!owner || activeButtonTriggerRef.current?.owner === owner) {
      activeButtonTriggerRef.current = null;
    }
    if (!owner || inlineTriggerRangeRef.current?.owner === owner) {
      inlineTriggerRangeRef.current = null;
    }
  }, []);
  const getButtonPickerSelection = useCallback((owner: InlinePickerOwner): SavedPickerSelection | null => (
    buttonPickerSelectionRef.current?.owner === owner ? buttonPickerSelectionRef.current : null
  ), []);
  const consumeButtonPickerSelection = useCallback((owner: InlinePickerOwner): SavedPickerSelection | null => {
    const saved = buttonPickerSelectionRef.current;
    if (!saved || saved.owner !== owner) return null;
    buttonPickerSelectionRef.current = null;
    return saved;
  }, []);
  const consumeActiveButtonTrigger = useCallback((kind?: QuickTriggerButtonKind): ActiveButtonTrigger | null => {
    const active = activeButtonTriggerRef.current;
    if (!active || (kind && active.kind !== kind)) return null;
    activeButtonTriggerRef.current = null;
    return active;
  }, []);
  const matchActiveButtonTrigger = useCallback((textBeforeCaret: string): {
    kind: QuickTriggerButtonKind | 'model';
    query: string;
    trigger: ActiveButtonTrigger;
  } | null => {
    const active = activeButtonTriggerRef.current;
    if (!active) return null;
    if (textBeforeCaret.length < active.symbolStart + 1) {
      activeButtonTriggerRef.current = null;
      return null;
    }
    if (!matchesQuickTriggerSymbol(textBeforeCaret[active.symbolStart], active.kind)) {
      activeButtonTriggerRef.current = null;
      return null;
    }
    const tail = textBeforeCaret.slice(active.symbolStart + 1);
    if (active.kind === 'phrase') {
      if (/[\r\n]/u.test(tail)) {
        activeButtonTriggerRef.current = null;
        return null;
      }
      return { kind: 'phrase', query: tail, trigger: active };
    }
    if (active.kind === 'command') {
      const modelMatch = /^model\s+([^\r\n]*)$/iu.exec(tail);
      if (modelMatch) {
        active.inModelStage = true;
        return { kind: 'model', query: modelMatch[1] ?? '', trigger: active };
      }
      if (active.inModelStage) {
        active.inModelStage = false;
      }
      if (/[\s/\uFF0F]/u.test(tail)) {
        activeButtonTriggerRef.current = null;
        return null;
      }
      return { kind: 'command', query: tail, trigger: active };
    }
    if (active.kind === 'cloud_doc') {
      if (/[\s&\uFF06]/u.test(tail)) {
        activeButtonTriggerRef.current = null;
        return null;
      }
      return { kind: 'cloud_doc', query: tail, trigger: active };
    }
    if (active.kind === 'task_pair') {
      if (/[\s%\uFF05]/u.test(tail)) {
        activeButtonTriggerRef.current = null;
        return null;
      }
      return { kind: 'task_pair', query: tail, trigger: active };
    }
    if (active.kind === 'at' && atPickerStageRef.current === 'servers') {
      if (/[\r\n@\uFF20]/u.test(tail)) {
        activeButtonTriggerRef.current = null;
        return null;
      }
      return { kind: 'at', query: tail, trigger: active };
    }
    if (/[\s@\uFF20]/u.test(tail)) {
      activeButtonTriggerRef.current = null;
      return null;
    }
    return { kind: 'at', query: tail, trigger: active };
  }, []);
  const closeQuickSuggestions = useCallback(() => {
    clearButtonPickerSelection('quick');
    setQuickSuggestionKind(null);
    setQuickSuggestionQuery('');
    setQuickSuggestionHighlightIdx(0);
  }, [clearButtonPickerSelection]);
  useEffect(() => {
    const onSnapshot = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.authoritative === false) return;
      if (detail?.serverId && detail.serverId !== serverId) return;
      if (detail?.scopeReset || detail?.authorityUnavailable) {
        setTaskPairReferences([]);
        clearButtonPickerSelection('task_pair');
        setTaskPairPickerOpen(false);
        setTaskPairQuery('');
        return;
      }
      setTaskPairReferences(openTaskPairReferences(detail));
    };
    window.addEventListener('supervision:task-pairs', onSnapshot);
    return () => window.removeEventListener('supervision:task-pairs', onSnapshot);
  }, [clearButtonPickerSelection, serverId]);
  useEffect(() => {
    setTaskPairReferences(currentTaskPairReferences());
    clearButtonPickerSelection();
    setTaskPairPickerOpen(false);
    setTaskPairQuery('');
  }, [serverId, activeSession?.name, clearButtonPickerSelection]);
  const filteredTaskPairReferences = useMemo(
    () => filterTaskPairReferences(taskPairReferences, taskPairQuery),
    [taskPairReferences, taskPairQuery],
  );
  const {
    activeIndex: activeTaskPairIndex,
    handleNavigationKey: handleTaskPairNavigationKey,
  } = useListboxNavigation({
    activeIndex: taskPairHighlightIdx,
    containerRef: taskPairPickerRef,
    itemCount: filteredTaskPairReferences.length,
    open: taskPairPickerOpen,
    setActiveIndex: setTaskPairHighlightIdx,
  });
  // Inline `&` Cloud Docs search & citation picker.
  const [cloudDocPickerOpen, setCloudDocPickerOpen] = useState(false);
  const [cloudDocQuery, setCloudDocQuery] = useState('');
  const [cloudDocItems, setCloudDocItems] = useState<CloudDocReferenceItem[]>([]);
  const [cloudDocLoading, setCloudDocLoading] = useState(false);
  const [cloudDocError, setCloudDocError] = useState<string | null>(null);
  const [cloudDocHighlightIdx, setCloudDocHighlightIdx] = useState(0);
  const cloudDocPickerRef = useRef<HTMLDivElement>(null);
  const cloudDocJustClosedRef = useRef(false);
  const cloudDocPasteSuppressRef = useRef(false);
  const cloudDocImeCommitAtRef = useRef(0);
  const cloudDocInitialAbortRef = useRef<AbortController | null>(null);
  const cloudDocSearchAbortRef = useRef<AbortController | null>(null);
  const cloudDocCachedUnfilteredRef = useRef<CloudDocReferenceItem[] | null>(null);
  const closeCloudDocPicker = useCallback((withJustClosedGuard = false) => {
    cloudDocInitialAbortRef.current?.abort();
    cloudDocInitialAbortRef.current = null;
    cloudDocSearchAbortRef.current?.abort();
    cloudDocSearchAbortRef.current = null;
    cloudDocCachedUnfilteredRef.current = null;
    cloudDocImeCommitAtRef.current = 0;
    setCloudDocPickerOpen(false);
    setCloudDocQuery('');
    clearButtonPickerSelection('cloud_doc');
    setCloudDocItems((prev) => (prev.length === 0 ? prev : []));
    setCloudDocLoading(false);
    setCloudDocError(null);
    if (withJustClosedGuard) {
      cloudDocJustClosedRef.current = true;
      setTimeout(() => { cloudDocJustClosedRef.current = false; }, 150);
    }
  }, []);
  useEffect(() => {
    closeCloudDocPicker();
  }, [serverId, activeSession?.name, closeCloudDocPicker]);
  const cloudDocPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const cloudDocMatchedWs = ws && doesWsMatchTarget(ws, serverId, cloudDocPropRelayOrigin) ? ws : null;
  const cloudDocRelayOrigin = cloudDocPropRelayOrigin !== undefined
    ? cloudDocPropRelayOrigin
    : (cloudDocMatchedWs?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(cloudDocMatchedWs.getExternalRelayOrigin()) : null);
  const cloudDocAccountUserId = !cloudDocRelayOrigin ? cloudDocMatchedWs?.getExplicitAccountUserId?.() : undefined;
  useEffect(() => {
    if (!cloudDocPickerOpen || !activeSession) {
      cloudDocInitialAbortRef.current?.abort();
      cloudDocInitialAbortRef.current = null;
      return;
    }
    const controller = new AbortController();
    cloudDocInitialAbortRef.current?.abort();
    cloudDocInitialAbortRef.current = controller;
    setCloudDocLoading(true);
    setCloudDocError(null);
    void listCloudDocsApi({
      allFolders: true,
      signal: controller.signal,
      ...(cloudDocAccountUserId !== undefined ? { accountUserId: cloudDocAccountUserId } : {}),
    })
      .then((res) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        const normalized = normalizeCloudDocReferences(res);
        cloudDocCachedUnfilteredRef.current = normalized;
        setCloudDocItems((prev) => (prev.length > 0 ? mergeCloudDocReferences(normalized, prev) : normalized));
        setCloudDocError(null);
        setCloudDocLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setCloudDocError(err instanceof Error ? err.message : 'error');
        setCloudDocLoading(false);
      });
    return () => {
      controller.abort();
      if (cloudDocInitialAbortRef.current === controller) {
        cloudDocInitialAbortRef.current = null;
      }
    };
  }, [cloudDocPickerOpen, serverId, activeSession?.name, cloudDocAccountUserId]);
  useEffect(() => {
    if (!cloudDocPickerOpen || !activeSession) {
      cloudDocSearchAbortRef.current?.abort();
      cloudDocSearchAbortRef.current = null;
      return;
    }
    const trimmed = cloudDocQuery.trim();
    if (!trimmed) {
      cloudDocSearchAbortRef.current?.abort();
      cloudDocSearchAbortRef.current = null;
      if (cloudDocCachedUnfilteredRef.current) {
        setCloudDocItems(cloudDocCachedUnfilteredRef.current);
      }
      return;
    }
    const controller = new AbortController();
    cloudDocSearchAbortRef.current?.abort();
    cloudDocSearchAbortRef.current = controller;
    const timer = setTimeout(() => {
      if (controller.signal.aborted || !mountedRef.current) return;
      setCloudDocLoading(true);
      void listCloudDocsApi({
        allFolders: true,
        search: trimmed,
        signal: controller.signal,
        ...(cloudDocAccountUserId !== undefined ? { accountUserId: cloudDocAccountUserId } : {}),
      })
        .then((res) => {
          if (controller.signal.aborted || !mountedRef.current) return;
          const normalized = normalizeCloudDocReferences(res);
          const base = cloudDocCachedUnfilteredRef.current ?? [];
          setCloudDocItems(mergeCloudDocReferences(base, normalized));
          setCloudDocError(null);
          setCloudDocLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted || !mountedRef.current) return;
          if (err instanceof Error && err.name === 'AbortError') return;
          setCloudDocError(err instanceof Error ? err.message : 'error');
          setCloudDocLoading(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (cloudDocSearchAbortRef.current === controller) {
        cloudDocSearchAbortRef.current = null;
      }
    };
  }, [cloudDocPickerOpen, cloudDocQuery, serverId, activeSession?.name, cloudDocAccountUserId]);
  const filteredCloudDocs = useMemo(
    () => filterCloudDocReferences(cloudDocItems, cloudDocQuery),
    [cloudDocItems, cloudDocQuery],
  );
  const {
    activeIndex: activeCloudDocIndex,
    handleNavigationKey: handleCloudDocNavigationKey,
  } = useListboxNavigation({
    activeIndex: cloudDocHighlightIdx,
    containerRef: cloudDocPickerRef,
    itemCount: filteredCloudDocs.length,
    open: cloudDocPickerOpen,
    setActiveIndex: setCloudDocHighlightIdx,
  });
  const refreshAgentSkills = useCallback(() => {
    const targetContextKey = agentSkillsContextKey;
    if (agentSkillsContextKeyRef.current !== targetContextKey) return;
    const reqGen = ++agentSkillsReqGenRef.current;
    if (!serverId || !targetContextKey) {
      setAgentSkillsState({ contextKey: '', skills: [] });
      setAgentSkillsLoadingState({ contextKey: '', loading: false });
      return;
    }
    setAgentSkillsLoadingState({ contextKey: targetContextKey, loading: true });
    void listAgentSkills(
      serverId,
      activeSession ? { sessionName: activeSession.name, projectDir: activeSession.projectDir } : undefined,
    ).then((skills) => {
      if (agentSkillsContextKeyRef.current === targetContextKey && agentSkillsReqGenRef.current === reqGen) {
        setAgentSkillsState({ contextKey: targetContextKey, skills: deduplicateAgentSkills(skills) });
      }
    }).catch(() => {
      if (agentSkillsContextKeyRef.current === targetContextKey && agentSkillsReqGenRef.current === reqGen) {
        setAgentSkillsState({ contextKey: targetContextKey, skills: [] });
      }
    }).finally(() => {
      if (agentSkillsContextKeyRef.current === targetContextKey && agentSkillsReqGenRef.current === reqGen) {
        setAgentSkillsLoadingState({ contextKey: targetContextKey, loading: false });
      }
    });
  }, [agentSkillsContextKey, serverId, activeSession?.name, activeSession?.projectDir]);

  useEffect(() => {
    refreshAgentSkills();
    return () => {
      agentSkillsReqGenRef.current += 1;
    };
  }, [refreshAgentSkills]);
  const [modelOpen, setModelOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  const [peerAuditOpen, setPeerAuditOpen] = useState(false);
  const [quickDelegationError, setQuickDelegationError] = useState<string | null>(null);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickActiveTab, setQuickActiveTab] = useState<QuickInputTab>('quick');
  const [quickOpenTabRequest, setQuickOpenTabRequest] = useState<{ tab: QuickInputTab; seq: number } | null>(null);
  const quickTabSeqRef = useRef(0);
  const quickSkillsBtnRef = useRef<HTMLButtonElement>(null);
  const quickExtraAnchorRefs = useMemo(() => [quickSkillsBtnRef], []);
  const [p2pMode, setP2pMode] = useState<P2pMode>('solo');
  const [p2pExcludeSameType, setP2pExcludeSameType] = useState(true);
  const [p2pOpen, setP2pOpen] = useState(false);
  const [p2pConfigOpen, setP2pConfigOpen] = useState(false);
  const [p2pConfigInitialTab, setP2pConfigInitialTab] = useState<P2pConfigTab>('participants');
  const [p2pSavedConfig, setP2pSavedConfig] = useState<P2pSavedConfig | null>(null);
  const [openSpecOpen, setOpenSpecOpen] = useState(false);
  const [openSpecChanges, setOpenSpecChanges] = useState<OpenSpecChangeListItem[]>([]);
  const [openSpecLoading, setOpenSpecLoading] = useState(false);
  const [openSpecError, setOpenSpecError] = useState<string | null>(null);
  const [openSpecAuditMenu, setOpenSpecAuditMenu] = useState<string | null>(null);
  const [openSpecProposeMenuOpen, setOpenSpecProposeMenuOpen] = useState(false);
  // Per-change OpenSpec Execute dropdown: holds the change name whose Execute
  // menu is open (null = none), mirroring the per-change audit menu state.
  const [openSpecExecuteMenu, setOpenSpecExecuteMenu] = useState<string | null>(null);
  const [openSpecExpandedChange, setOpenSpecExpandedChange] = useState<string | null>(null);
  const [openSpecFolderPath, setOpenSpecFolderPath] = useState<string | null>(null);
  const [openSpecAutoLauncherChange, setOpenSpecAutoLauncherChange] = useState<string | null>(null);
  const [openSpecAutoDispatching, setOpenSpecAutoDispatching] = useState(false);
  const openSpecAutoDispatchPendingRef = useRef(false);
  const openSpecAutoDispatchGenRef = useRef(0);
  const cancelOpenSpecAutoDispatch = useCallback(() => {
    openSpecAutoDispatchGenRef.current += 1;
    openSpecAutoDispatchPendingRef.current = false;
    setOpenSpecAutoDispatching(false);
  }, []);
  useLayoutEffect(() => {
    cancelOpenSpecAutoDispatch();
    return () => {
      cancelOpenSpecAutoDispatch();
    };
  }, [activeSession?.name, serverId, openSpecOpen, openSpecAutoLauncherChange, cancelOpenSpecAutoDispatch]);
  const [openSpecLayoutTick, setOpenSpecLayoutTick] = useState(0);
  const [model, setModel] = useState<ModelChoice | null>(loadModel);
  const [codexModel, setCodexModel] = useState<CodexModelChoice | null>(loadCodexModelPreference);
  const [qwenModel, setQwenModel] = useState<QwenModelChoice | null>(loadQwenModel);
  const [editingQueuedMessageId, setEditingQueuedMessageId] = useState<string | null>(null);
  const queuedHiddenStorageKey = useMemo(() => (
    activeSession?.name ? transportQueueHiddenStorageKey(serverId, activeSession.name) : null
  ), [activeSession?.name, serverId]);
  const [queuedHintExpanded, setQueuedHintExpanded] = useState(() => (
    !readTransportQueueHidden(serverId, activeSession?.name)
  ));
  const toggleQueuedHintExpanded = useCallback(() => {
    setQueuedHintExpanded((expanded) => {
      const nextExpanded = !expanded;
      writeTransportQueueHidden(queuedHiddenStorageKey, !nextExpanded);
      return nextExpanded;
    });
  }, [queuedHiddenStorageKey]);
  const [optimisticQueuedEntries, setOptimisticQueuedEntries] = useState<LocalQueuedTransportEntry[] | null>(null);
  const optimisticQueuedEntriesRef = useRef<LocalQueuedTransportEntry[] | null>(null);
  optimisticQueuedEntriesRef.current = optimisticQueuedEntries;
  const optimisticQueuedPayloadsByIdRef = useRef<Map<string, {
    text: string;
    extra: Record<string, unknown>;
    uiLocale?: string;
    attachments?: Array<Record<string, unknown>>;
    queuedAfterVersion?: number;
    queuedAtMs?: number;
  }>>(new Map());
  const [reconnectOutboxRevision, setReconnectOutboxRevision] = useState(0);
  // Queue mutations are overlaid on top of the latest authoritative snapshot.
  // Keep removals as explicit tombstones: representing a deletion only by
  // omitting the item from `optimisticQueuedEntries` is insufficient when
  // another queued item remains, because the render merge starts from the
  // (temporarily stale) authoritative snapshot and would add the deleted item
  // straight back. This was visible as "delete does nothing" with 2+ queued
  // messages even though the daemon and SQLite deletion had succeeded.
  const [optimisticallyRemovedQueuedIds, setOptimisticallyRemovedQueuedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [realtimeQueueOverride, setRealtimeQueueOverride] = useState<RealtimeTransportQueueOverride | null>(null);
  const reconciledMissingAppendCommandIdsRef = useRef<Set<string>>(new Set());
  /**
   * How many authoritative queue snapshots this session has ACCEPTED.
   *
   * Append rollback restores the pre-click queue, which is the right answer only
   * while the click is still the newest thing that happened. Comparing queue
   * epoch/authority/version at rollback time cannot express that: an accepted
   * reset moves to a NEW epoch with version 0, which is not "newer" by any
   * ordering on versions. A monotonic count of accepted snapshots says exactly
   * what matters -- "authority has answered since you clicked" -- for an empty
   * snapshot, a partial one, a version bump and a reset alike.
   */
  const acceptedQueueSnapshotSeqRef = useRef(0);
  const lastRealtimeEmptyQueueSnapshotRef = useRef<{ sessionName: string; version?: number; observedAtMs: number } | null>(null);
  const failedQueuedCommandIdsRef = useRef<Set<string>>(new Set());
  const queueTranslationRef = useRef(t);
  queueTranslationRef.current = t;
  const pendingStopQueueRef = useRef<{ commandId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const queuedMutationRollbackRef = useRef<Map<string,
    | { type: 'edit' | 'undo'; entry: LocalQueuedTransportEntry }
    // `acceptedSnapshotSeq` is the accepted-snapshot count as it stood when the
    // click was made. Without it the rollback cannot tell "nothing happened
    // since" from "authority already answered", and a delayed error ack
    // restored a pre-click queue on top of newer truth.
    | {
      type: 'append';
      entries: LocalQueuedTransportEntry[];
      queue: LocalQueuedTransportEntry[];
      acceptedSnapshotSeq: number;
    }
  >>(new Map());
  // Command ids that have reached the timeline (a `user.message` event) and are
  // therefore NO LONGER queued — the timeline is the authoritative truth for
  // "delivered". The displayed queue filters these out so a delivered message
  // can never linger as an undismissable "Queued" zombie even when a stale
  // daemon `session.state` snapshot still lists it as pending (e.g. the resend /
  // auto-deliver "queued" emit that isn't superseded until the turn goes idle).
  // Only DELIVERED ids are added, so in-flight sends (no user.message yet) are
  // never hidden. Per-session: reset on session switch (the timeline replay
  // rebuilds it). Bounded to the most recent ids to cap long-session growth.
  const [settledQueuedIds, setSettledQueuedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mobileComposerMultiline, setMobileComposerMultiline] = useState(false);
  const [mobileComposerExpanded, setMobileComposerExpanded] = useState(false);
  const mobileComposerExpandedRef = useRef(false);
  const sharedComposerHeight = useSharedComposerHeight();
  const composerResizeCleanupRef = useRef<(() => void) | null>(null);
  const [confirm, setConfirm] = useState<MenuAction | null>(null);
  const [confirmLevel, setConfirmLevel] = useState(0); // 0=none, 1=first warning, 2=second warning (sub-session only)
  const [skipComboSendConfirm, setSkipComboSendConfirm] = useState(false);
  const [pendingComboSendConfirm, setPendingComboSendConfirm] = useState<PendingComboSendConfirmation | null>(null);
  const pendingComboSendConfirmRef = useRef<PendingComboSendConfirmation | null>(null);
  const [rememberComboSendChoice, setRememberComboSendChoice] = useState(false);
  const [pendingTransportApproval, setPendingTransportApproval] = useState<PendingTransportApproval | null>(null);
  const [fileDragActive, setFileDragActive] = useState(false);
  const controlsWrapperRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const aliasPickerRef = useRef<HTMLDivElement>(null);
  const machinePickerRef = useRef<HTMLDivElement>(null);
  const serverPickerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const modelDropdownRef = useRef<HTMLDivElement | null>(null);
  const modelButtonRef = useRef<HTMLButtonElement | null>(null);
  const [modelLayoutTick, setModelLayoutTick] = useState(0);
  const autoRef = useRef<HTMLDivElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);
  const p2pRef = useRef<HTMLDivElement>(null);
  const p2pDropdownRef = useRef<HTMLDivElement | null>(null);
  const openSpecRef = useRef<HTMLDivElement>(null);
  const openSpecDropdownRef = useRef<HTMLDivElement | null>(null);
  const openSpecSubmenuRef = useRef<HTMLDivElement | null>(null);
  const openSpecButtonRef = useRef<HTMLButtonElement | null>(null);
  const openSpecAuditButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const openSpecProposeButtonRef = useRef<HTMLButtonElement | null>(null);
  const openSpecExecuteButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const openSpecRequestIdRef = useRef<string | null>(null);
  const openSpecTaskStatsRequestIdRef = useRef<string | null>(null);
  const openSpecTaskStatsCacheRef = useRef<Map<string, OpenSpecTaskStatsSummary>>(new Map());
  const openSpecChangeListCacheRef = useRef<Map<string, OpenSpecChangeListCacheEntry>>(new Map());
  const openSpecRequestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quickWrapRef = useRef<HTMLDivElement>(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSessionLiveStatus = deriveSessionLiveStatus({
    sessionState: activeSession?.state,
    activeThinking,
    activeTransportTurn,
    isAgentless: activeSession?.agentType === 'shell' || activeSession?.agentType === 'script',
  });
  const showRunningSweep = !compact && activeSessionLiveStatus.sweep;
  const effectiveRuntimeType = activeSession ? resolveSessionInfoRuntimeType(activeSession) : undefined;
  const transportSendShouldQueue = effectiveRuntimeType === 'transport'
    && !!activeSession
    && activeSessionLiveStatus.busy;
  const activeSessionPendingEntries = effectiveRuntimeType === 'transport'
    ? normalizeTransportPendingEntries(
        activeSession?.transportPendingMessageEntries,
        undefined,
        activeSession?.name ?? '',
        {
          // This is already-normalized session state, not a raw daemon payload.
          hasEntriesField: Array.isArray(activeSession?.transportPendingMessageEntries)
            && (activeSession.transportPendingMessageEntries.length > 0
              || typeof activeSession.transportPendingMessageVersion === 'number'),
          hasMessagesField: false,
        },
      )
    : [];
  const activeSessionFailedEntries: LocalQueuedTransportEntry[] = effectiveRuntimeType === 'transport'
    ? (activeSession?.failedMessageEntries ?? []).map((entry) => ({ ...entry, status: 'failed' as const }))
    : [];
  const activeSessionPendingVersion = typeof activeSession?.transportPendingMessageVersion === 'number'
    ? activeSession.transportPendingMessageVersion
    : undefined;
  const shouldUseRealtimeQueueOverride = !!activeSession?.name
    && realtimeQueueOverride?.sessionName === activeSession.name
    && (
      realtimeQueueOverride.version === undefined
      || activeSessionPendingVersion === undefined
      || realtimeQueueOverride.version >= activeSessionPendingVersion
    );
  const incomingPendingTransportEntries = shouldUseRealtimeQueueOverride
    ? realtimeQueueOverride.pendingEntries
    : activeSessionPendingEntries;
  const incomingFailedTransportEntries = shouldUseRealtimeQueueOverride
    ? realtimeQueueOverride.failedEntries
    : activeSessionFailedEntries;
  const incomingQueuedTransportEntries: LocalQueuedTransportEntry[] = [
    ...incomingPendingTransportEntries,
    ...incomingFailedTransportEntries.filter((failed) => (
      !incomingPendingTransportEntries.some((pending) => pending.clientMessageId === failed.clientMessageId)
    )),
  ];
  const incomingQueuedTransportVersion = shouldUseRealtimeQueueOverride
    ? realtimeQueueOverride.version
    : activeSessionPendingVersion;
  const timelineSettledQueuedIds = useMemo(
    () => timelineSettledQueuedIdsProp ?? collectSettledQueuedIds(transportTimelineEvents, activeSession?.name),
    [activeSession?.name, timelineSettledQueuedIdsProp, transportTimelineEvents],
  );
  const queuedTransportEntries = useMemo<LocalQueuedTransportEntry[]>(() => {
    void reconnectOutboxRevision;
    const scopedOutboxWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOriginProp);
    const outboxQueuedEntries: LocalQueuedTransportEntry[] = activeSession?.name
      ? getReconnectOutboxEntries({
          externalRelayOrigin: externalRelayOriginProp,
          accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOriginProp),
          serverId,
          sessionName: activeSession.name,
        }, scopedOutboxWs)
          .filter((entry) => entry.transportQueuedMode === true)
          .map((entry) => ({
            clientMessageId: entry.commandId,
            text: entry.text,
            status: 'sending' as const,
            queuedAfterVersion: entry.queuedAfterVersion,
            queuedAtMs: entry.queuedAtMs,
          }))
      : [];
    let merged: LocalQueuedTransportEntry[];
    if (optimisticQueuedEntries === null) merged = incomingQueuedTransportEntries;
    else if (optimisticQueuedEntries.length === 0) merged = [];
    else if (incomingQueuedTransportEntries.length === 0) merged = optimisticQueuedEntries;
    else {
      const byId = new Map<string, LocalQueuedTransportEntry>();
      for (const entry of incomingQueuedTransportEntries) byId.set(entry.clientMessageId, entry);
      for (const entry of optimisticQueuedEntries) {
        byId.set(entry.clientMessageId, entry);
      }
      merged = [...byId.values()];
    }
    if (outboxQueuedEntries.length > 0) {
      const seenIds = new Set(merged.map((entry) => entry.clientMessageId));
      const extras = outboxQueuedEntries.filter((entry) => !seenIds.has(entry.clientMessageId));
      if (extras.length > 0) merged = [...merged, ...extras];
    }
    // Authoritative override: a message that reached the timeline is delivered,
    // so drop it from the queue even if a stale daemon snapshot still lists it.
    if (
      settledQueuedIds.size === 0
      && timelineSettledQueuedIds.size === 0
      && optimisticallyRemovedQueuedIds.size === 0
    ) return merged;
    const filtered = merged.filter((entry) => (
      !settledQueuedIds.has(entry.clientMessageId)
      && !timelineSettledQueuedIds.has(entry.clientMessageId)
      && !optimisticallyRemovedQueuedIds.has(entry.clientMessageId)
    ));
    return filtered.length === merged.length ? merged : filtered;
  }, [activeSession?.name, externalRelayOriginProp, incomingQueuedTransportEntries, optimisticQueuedEntries, optimisticallyRemovedQueuedIds, reconnectOutboxRevision, serverId, settledQueuedIds, timelineSettledQueuedIds, ws]);

  useEffect(() => {
    if (!activeSession?.name) return;
    const scopedOutboxWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOriginProp);
    return subscribeReconnectOutboxScope({
      externalRelayOrigin: externalRelayOriginProp,
      accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOriginProp),
      serverId,
      sessionName: activeSession.name,
    }, () => {
      setReconnectOutboxRevision((rev) => rev + 1);
    }, scopedOutboxWs);
  }, [activeSession?.name, externalRelayOriginProp, serverId, ws]);

  const prevConnectedForOutboxRef = useRef(connectedProp ?? !!ws?.connected);
  useEffect(() => {
    const isNowConnected = connectedProp ?? !!ws?.connected;
    const wasConnected = prevConnectedForOutboxRef.current;
    prevConnectedForOutboxRef.current = isNowConnected;
    const scopedOutboxWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOriginProp);
    if (wasConnected && !isNowConnected && (serverId || scopedOutboxWs)) {
      promoteAwaitingQueuedEntriesForTarget({
        externalRelayOrigin: externalRelayOriginProp,
        accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOriginProp),
        serverId,
      }, scopedOutboxWs);
    }
  }, [connectedProp, externalRelayOriginProp, serverId, ws]);

  // Settled ids and optimistic queue overlays are scoped to the active session.
  // Reset the local overlay on switch; canonical session/app state remains
  // responsible for retaining or clearing authoritative pending entries.
  useEffect(() => {
    setSettledQueuedIds(new Set());
    setOptimisticallyRemovedQueuedIds(new Set());
    setOptimisticQueuedEntries(null);
    setRealtimeQueueOverride(null);
    reconciledMissingAppendCommandIdsRef.current.clear();
    lastRealtimeEmptyQueueSnapshotRef.current = null;
    setEditingQueuedMessageId(null);
    queuedMutationRollbackRef.current.clear();
    failedQueuedCommandIdsRef.current.clear();
  }, [activeSession?.name]);

  const clearOpenSpecRequestTimer = useCallback(() => {
    if (openSpecRequestTimerRef.current) {
      clearTimeout(openSpecRequestTimerRef.current);
      openSpecRequestTimerRef.current = null;
    }
  }, []);

  const formatOpenSpecLoadError = useCallback((error?: string | null) => {
    const raw = error?.trim();
    if (!raw) return t('openspec.load_error');
    if (raw === FS_READ_ERROR_CODES.PREVIEW_BRIDGE_TIMEOUT || raw === FS_READ_ERROR_CODES.FS_LIST_TIMEOUT) {
      return t('openspec.load_timeout');
    }
    return raw;
  }, [t]);
  const queuedTransportMessages = queuedTransportEntries.map((entry) => entry.text);
  const sharedState = activeSession?.sharedState ?? null;
  // `outgoing` describes grants owned by the current user. Their viewer/
  // participant role belongs to the recipient and must never turn the owner's
  // own composer into a share-scoped, read-only surface.
  const isShareScopedSession = !!sharedState && sharedState.outgoing !== true;
  const isShellSession = activeSession?.agentType === 'shell' || activeSession?.agentType === 'script';
  const canSharedSessionSend = !isShareScopedSession
    || (sharedState?.status === 'active' && sharedState.effectiveRole === 'participant' && !isShellSession);
  const canManageSharedServer = canSharedActorManageServer(sharedState);
  // Session settings mutate the owner session, so shared access is a positive
  // role grant rather than a consequence of the menu being reachable. Active
  // participants use the owner's existing settings surface; viewers and stale
  // shares remain read-only.
  const canOpenSessionSettings = canSharedSessionSend;
  // A share viewer cannot dispatch anything, so appending is denied at the
  // bridge too. Offering the control would only produce a rollback plus a raw
  // denial code; participants and owners keep it.
  const activeQueuedTransportEntries = queuedTransportEntries.filter((entry) => entry.status !== 'failed');
  const appendableQueuedTransportEntries = canSharedSessionSend
    ? activeQueuedTransportEntries
    : [];
  const appendAllConfirmationScope = JSON.stringify({
    serverId: serverId ?? '',
    sessionName: activeSession?.name ?? '',
    subSessionId: subSessionId ?? '',
    queueEpoch: activeSession?.queueEpoch ?? '',
    queueAuthorityId: activeSession?.queueAuthorityId ?? '',
    version: incomingQueuedTransportVersion ?? null,
    entries: appendableQueuedTransportEntries.map((entry) => ({
      clientMessageId: entry.clientMessageId,
      text: entry.text,
      status: entry.status ?? 'queued',
    })),
  });
  const queuedTransportLatestMessage = queuedTransportMessages[queuedTransportMessages.length - 1] ?? '';
  const editingQueuedEntry = editingQueuedMessageId
    ? queuedTransportEntries.find((entry) => entry.clientMessageId === editingQueuedMessageId) ?? null
    : null;

  const isEditableQueuedEntry = useCallback((entry: { clientMessageId: string }) => (
    !!activeSession && !!entry.clientMessageId
  ), [activeSession]);
  // Internal ref for contenteditable — also written to the external inputRef
  const divRef = useRef<HTMLDivElement>(null);
  const stopComposerResize = useCallback(() => {
    composerResizeCleanupRef.current?.();
    composerResizeCleanupRef.current = null;
  }, []);

  // Only the top edge resizes now. The corner grip was removed when the
  // controls moved under the input: it had nowhere to sit that was not either
  // stranded mid-box or fighting Send for the bottom-right corner, and the top
  // border is the edge that actually moves when the composer grows.
  const startComposerTopResize = useCallback((
    event: JSX.TargetedPointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || window.innerWidth <= 640) return;
    event.preventDefault();
    stopComposerResize();
    setInlineVoiceExpanded(false);

    const startY = event.clientY;
    const startHeight = clampComposerHeight(
      sharedComposerHeight ?? divRef.current?.getBoundingClientRect().height ?? COMPOSER_HEIGHT_MIN_PX,
    );
    let latestHeight = startHeight;
    document.body.classList.add('composer-height-resizing', 'composer-height-resizing-top');

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const delta = startY - moveEvent.clientY;
      latestHeight = clampComposerHeight(startHeight + delta);
      broadcastComposerHeight(latestHeight);
    };
    const cleanupResize = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
      document.body.classList.remove('composer-height-resizing', 'composer-height-resizing-top');
    };
    const handlePointerEnd = () => {
      cleanupResize();
      composerResizeCleanupRef.current = null;
      persistComposerHeight(latestHeight);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    composerResizeCleanupRef.current = cleanupResize;
  }, [sharedComposerHeight, stopComposerResize]);

  const handleComposerResizeKeyDown = useCallback((event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const current = sharedComposerHeight
      ?? divRef.current?.getBoundingClientRect().height
      ?? COMPOSER_HEIGHT_MIN_PX;
    let next: number | null = null;
    if (event.key === 'ArrowUp') next = current + COMPOSER_HEIGHT_STEP_PX;
    if (event.key === 'ArrowDown') next = current - COMPOSER_HEIGHT_STEP_PX;
    if (event.key === 'Home') next = COMPOSER_HEIGHT_MIN_PX;
    if (event.key === 'End') next = COMPOSER_HEIGHT_MAX_PX;
    if (next === null) return;
    event.preventDefault();
    setInlineVoiceExpanded(false);
    persistComposerHeight(next);
  }, [sharedComposerHeight]);

  useEffect(() => () => stopComposerResize(), [stopComposerResize]);
  // Shared alias data — feeds compose-time resolution (A′) on send and the
  // inline `;` autocomplete. `aliasFiltered` is the name+description filtered
  // view for the current inline query; `aliasAll` is the full list used to
  // resolve markers into the out-of-band `resolvedAliases` map at send time.
  const {
    aliases: aliasAll,
    filtered: aliasFiltered,
    loaded: aliasLoaded,
    error: aliasError,
    refetch: refetchAliases,
  } = useAliases(aliasQuery);
  const {
    activeIndex: activeAliasIndex,
    handleNavigationKey: handleAliasNavigationKey,
  } = useListboxNavigation({
    activeIndex: aliasHighlightIdx,
    containerRef: aliasPickerRef,
    itemCount: aliasFiltered.length,
    open: aliasPickerOpen,
    setActiveIndex: setAliasHighlightIdx,
  });
  // Shared machine data — feeds compose-time resolution on send (the out-of-band
  // `resolvedMachines` hint) and the inline `^` autocomplete. `machineAll` is
  // the full list used to resolve markers at send time; `visibleMachines` applies
  // the remembered group filter (when groups exist) plus the inline `machineQuery`.
  // Unlike aliases there is NO fail-closed gate: an unresolved `^^(name)` marker
  // is left literal (a visible hint the server re-validates), so no loaded/error
  // state is needed here.
  const {
    machines: machineAll,
    loaded: machineLoaded,
    refetch: refetchMachines,
  } = useMachines();
  const { servers: collabServers, refetch: refetchServers } = useCollabServers();
  const chatMachinePresence = useContext(ChatMachinePresenceContext);
  const resolveComposerMachinePresence = useCallback((targetId: string): ComposerMachinePresence => {
    const serverCandidates = collabServers.map((s) => ({ id: s.serverId, name: s.name, status: s.status }));
    const directMachine = resolveMachineReferenceMachine(targetId, machineAll, serverCandidates)
      ?? resolveMachineReferenceMachine(targetId, chatMachinePresence.machines, chatMachinePresence.servers);
    if (directMachine) return directMachine.online ? 'online' : 'offline';
    const serverStatus = serverCandidates.find((server) => server.id === targetId)?.status
      ?? chatMachinePresence.servers.find((server) => server.id === targetId)?.status;
    return serverStatus === 'online' || serverStatus === 'offline' ? serverStatus : 'unknown';
  }, [chatMachinePresence.machines, chatMachinePresence.servers, collabServers, machineAll]);
  composerTokenRenderOptionsRef.current = { resolveMachinePresence: resolveComposerMachinePresence };
  useEffect(() => {
    syncComposerTokenDom(divRef.current);
  }, [resolveComposerMachinePresence, syncComposerTokenDom]);
  const serverFiltered = useMemo(
    () => filterCollabServers(collabServers, serverQuery),
    [collabServers, serverQuery],
  );
  const {
    activeIndex: activeServerIndex,
    handleNavigationKey: handleServerNavigationKey,
  } = useListboxNavigation({
    activeIndex: serverHighlightIdx,
    containerRef: serverPickerRef,
    itemCount: serverFiltered.length,
    open: serverPickerOpen,
    setActiveIndex: setServerHighlightIdx,
  });
  const inlineServerPickerVisible = serverPickerOpen && Boolean(activeSession);
  useEffect(() => {
    if (!inlineServerPickerVisible) return;
    void refetchServers().catch(() => undefined);
  }, [inlineServerPickerVisible, refetchServers]);
  useEffect(() => {
    clearInlineTriggerRange('server');
    clearButtonPickerSelection('server');
    setServerPickerOpen(false);
    setServerQuery('');
  }, [serverId, activeSession?.name, clearButtonPickerSelection, clearInlineTriggerRange]);
  useEffect(() => {
    if (!serverPickerOpen) return;
    const handleOutside = (target: EventTarget | null) => {
      const node = target instanceof Node ? target : null;
      if (!node) return;
      if (serverPickerRef.current?.contains(node) || divRef.current?.contains(node)) return;
      clearInlineTriggerRange('server');
      clearButtonPickerSelection('server');
      setServerPickerOpen(false);
      setServerQuery('');
    };
    const onPointerDown = (e: PointerEvent) => handleOutside(e.target);
    const onMouseDown = (e: MouseEvent) => handleOutside(e.target);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onMouseDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [clearButtonPickerSelection, clearInlineTriggerRange, serverPickerOpen]);
  const refreshLocalNodeStatus = useCallback(() => {
    if (!pcAppLocalNodeBridge?.getStatus) return;
    void pcAppLocalNodeBridge.getStatus()
      .then((next) => setLocalNodeStatus(next))
      .catch(() => {});
  }, [pcAppLocalNodeBridge]);
  useEffect(() => {
    if (!pcAppLocalNodeBridge) return;
    refreshLocalNodeStatus();
    const unsubscribe = pcAppLocalNodeBridge.onChanged?.((next) => {
      setLocalNodeStatus(next);
    });
    return () => unsubscribe?.();
  }, [pcAppLocalNodeBridge, refreshLocalNodeStatus]);

  // Refresh on each visible inline picker opening, not on query/group changes.
  // The shared machine resource keeps its current snapshot while reloading.
  const inlineMachinePickerVisible = machinePickerOpen && Boolean(activeSession);
  useEffect(() => {
    if (!inlineMachinePickerVisible) return;
    void refetchMachines().catch(() => undefined);
    refreshLocalNodeStatus();
  }, [inlineMachinePickerVisible, refetchMachines, refreshLocalNodeStatus]);

  const targetMachineSessionKey = activeSession?.name
    ? `${serverId ?? ''}:${activeSession.name}`
    : null;
  const selectedTargetMachineRaw = targetMachineSessionKey
    ? (targetMachineSelections[targetMachineSessionKey] ?? null)
    : null;
  const liveSelectedTargetMachine = useMemo(() => {
    if (!selectedTargetMachineRaw) return null;
    const matched = machineAll.find((m) => m.nodeId === selectedTargetMachineRaw.nodeId);
    if (matched?.nodeId) {
      return { nodeId: matched.nodeId, displayName: matched.displayName };
    }
    return machineLoaded ? null : selectedTargetMachineRaw;
  }, [machineAll, machineLoaded, selectedTargetMachineRaw]);
  useEffect(() => {
    if (targetMachineSessionKey && machineLoaded && selectedTargetMachineRaw && !liveSelectedTargetMachine) {
      setTargetMachineSelections((prev) => {
        const copy = { ...prev };
        delete copy[targetMachineSessionKey];
        return copy;
      });
    }
  }, [liveSelectedTargetMachine, machineLoaded, selectedTargetMachineRaw, targetMachineSessionKey]);
  const applyTargetMachineSelection = useCallback((next: { nodeId: string; displayName: string } | null) => {
    if (!targetMachineSessionKey) return;
    setTargetMachineSelections((prev) => {
      const copy = { ...prev };
      if (next) copy[targetMachineSessionKey] = next;
      else delete copy[targetMachineSessionKey];
      return copy;
    });
  }, [targetMachineSessionKey]);
  const invalidateInlineMachineIntent = useCallback(() => {
    inlineMachineIntentEpochRef.current += 1;
    activeInlineMachinePrefixRef.current = null;
    setPendingLocalNodeActivation((prev) => (prev?.mode === 'inline' ? null : prev));
  }, []);
  const dismissInlineMachinePicker = useCallback(() => {
    clearButtonPickerSelection('machine');
    setMachinePickerOpen(false);
    setMachineQuery('');
    invalidateInlineMachineIntent();
  }, [clearButtonPickerSelection, invalidateInlineMachineIntent]);
  const invalidatePendingLocalNodeActivation = useCallback(() => {
    localNodeActivationEpochRef.current += 1;
    invalidateInlineMachineIntent();
    setPendingLocalNodeActivation(null);
  }, [invalidateInlineMachineIntent]);
  const setCurrentTargetMachine = useCallback((next: { nodeId: string; displayName: string } | null) => {
    invalidatePendingLocalNodeActivation();
    setLocalNodeInstallError(null);
    applyTargetMachineSelection(next);
  }, [applyTargetMachineSelection, invalidatePendingLocalNodeActivation]);
  const currentWindowOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const latestTargetContextRef = useRef({
    sessionKey: targetMachineSessionKey,
    origin: currentWindowOrigin,
    serverId: serverId ?? null,
  });
  latestTargetContextRef.current = {
    sessionKey: targetMachineSessionKey,
    origin: currentWindowOrigin,
    serverId: serverId ?? null,
  };
  useEffect(() => {
    dismissInlineMachinePicker();
    invalidatePendingLocalNodeActivation();
  }, [targetMachineSessionKey, currentWindowOrigin, serverId, dismissInlineMachinePicker, invalidatePendingLocalNodeActivation]);

  const resolvedAgentServerName = useMemo(() => {
    const direct = serverName?.trim();
    if (direct) return direct;
    try {
      const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('rcc_server_name')?.trim() : '';
      if (stored) return stored;
    } catch {
      // Ignore storage access failures.
    }
    return serverId?.trim() || null;
  }, [serverId, serverName]);

  const [rememberedMachineGroup, setMachineGroup] = useRememberedMachineGroup(machinePickerOpen || targetMachineOpen);
  const machineGroups = useMemo(() => machineGroupsOf(machineAll), [machineAll]);
  const activeMachineGroup = useMemo(
    () => (machineGroups.length > 0 ? resolveMachineGroup(rememberedMachineGroup, machineAll) : MACHINE_GROUP_ALL),
    [machineAll, machineGroups.length, rememberedMachineGroup],
  );
  const machineGroupFiltered = useMemo(
    () => (machineGroups.length > 0 ? machinesInGroup(machineAll, activeMachineGroup) : machineAll),
    [activeMachineGroup, machineAll, machineGroups.length],
  );
  const targetMenuPinned = useMemo(
    () => buildPinnedMachineEntries({
      isPcApp: isPcAppRuntime,
      localNodeStatus,
      serverId,
      serverName: resolvedAgentServerName,
      machines: machineAll,
    }),
    [isPcAppRuntime, localNodeStatus, machineAll, resolvedAgentServerName, serverId],
  );
  const targetMenuMachines = useMemo(
    () => machineGroupFiltered.filter((m) => !targetMenuPinned.pinnedServerIds.has(m.serverId)),
    [machineGroupFiltered, targetMenuPinned.pinnedServerIds],
  );
  const inlineMachinePinned = useMemo(
    () => buildPinnedMachineEntries({
      isPcApp: isPcAppRuntime,
      localNodeStatus,
      serverId,
      serverName: resolvedAgentServerName,
      machines: machineAll,
      query: machineQuery,
    }),
    [isPcAppRuntime, localNodeStatus, machineAll, machineQuery, resolvedAgentServerName, serverId],
  );
  const selectInlineVisibleMachines = useCallback(
    (groupId: string): GroupedMachineSearchResult[] => {
      const grouped = searchMachinesAcrossGroups(
        machineAll,
        groupId,
        machineQuery,
        filterMachines,
        t('controlled_nodes.group_direct'),
      );
      return machineQuery.trim()
        ? grouped
        : grouped.filter((entry) => !inlineMachinePinned.pinnedServerIds.has(entry.machine.serverId));
    },
    [inlineMachinePinned.pinnedServerIds, machineAll, machineQuery, t],
  );
  const visibleMachines = useMemo(
    () => selectInlineVisibleMachines(activeMachineGroup),
    [activeMachineGroup, selectInlineVisibleMachines],
  );
  const inlinePinnedCount = inlineMachinePinned.pinned.length;
  const totalInlineMachineItems = inlinePinnedCount + visibleMachines.length;
  const inlineMachineSelectableIndices = useMemo(() => {
    const indices: number[] = [];
    inlineMachinePinned.pinned.forEach((entry, idx) => {
      const isMerged = entry.kind === 'this_computer_agent_node';
      const isAgent = entry.kind === 'agent_node';
      if (entry.nodeId || ((isAgent || isMerged) && entry.agentServerName) || (entry.kind === 'this_computer' && (entry.needsInstall || entry.canRebindToCurrentServer))) {
        indices.push(idx);
      }
    });
    visibleMachines.forEach((_, idx) => {
      indices.push(inlinePinnedCount + idx);
    });
    return indices;
  }, [inlineMachinePinned.pinned, inlinePinnedCount, visibleMachines]);
  const {
    activeIndex: activeMachineIndex,
    handleNavigationKey: handleMachineNavigationKey,
  } = useListboxNavigation({
    activeIndex: machineHighlightIdx,
    containerRef: machinePickerRef,
    itemCount: totalInlineMachineItems,
    open: machinePickerOpen,
    selectableIndices: inlineMachineSelectableIndices,
    setActiveIndex: setMachineHighlightIdx,
  });
  const publishComposerText = useCallback((text: string) => {
    onComposerTextChange?.(text);
    const hasLeading = Boolean(text && text.trimStart().startsWith('@') && !text.trimStart().startsWith('@@'));
    setQuickCollabHasLeadingTargets((prev) => (prev === hasLeading ? prev : hasLeading));
  }, [onComposerTextChange]);
  publishComposerTextRef.current = publishComposerText;
  // History navigation state
  const histIdxRef = useRef(-1);   // -1 = not navigating; 0 = most recent
  const draftRef = useRef('');      // saved unsent text while navigating
  const historyEditsRef = useRef<Map<number, string>>(new Map()); // per-index edits while browsing history
  const imeComposingRef = useRef(false);
  const lastImeCompositionAtRef = useRef(0);
  const attachmentDraftRef = useRef<ComposerAttachmentRecord[]>([]);
  const activeSessionIncognito = isIncognitoSession(activeSession)
    || (activeSession?.name ? isIncognitoTimelineSession(serverId ?? null, activeSession.name) : false);
  activeSessionIncognitoRef.current = activeSessionIncognito;
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const matchedWs = ws && doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin) ? ws : null;
  const matchedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (matchedWs ? normalizeRelayOrigin(matchedWs.getExternalRelayOrigin?.() ?? null) : null);
  const attachmentPreviewTargetKey = buildTargetAccountKey(matchedExternalRelayOrigin, serverId, activeSession?.name);
  const lastMatchedAttachmentAccountRef = useRef<StickyTargetAccountEntry | null>(null);
  const {
    accountUserId: attachmentPreviewAccountUserId,
    resolved: attachmentPreviewAccountResolved,
  } = resolveStickyTargetAccountUserId(lastMatchedAttachmentAccountRef, {
    targetKey: attachmentPreviewTargetKey,
    ws,
    matchedWs,
  });
  const composerDraftScope = buildComposerDraftScope(activeSession, subSessionId, serverId, matchedExternalRelayOrigin);
  composerDraftScopeRef.current = composerDraftScope;
  const composerPasteServerIdRef = useRef<string | null>(null);
  composerPasteServerIdRef.current = serverId ?? null;
  const composerPasteSessionNameRef = useRef<string | null>(null);
  composerPasteSessionNameRef.current = activeSession?.name ?? null;
  const composerPasteOwnerKey = `${String(getFileRelayUser() ?? '')}\0${matchedExternalRelayOrigin ?? ''}\0${serverId ?? ''}\0${activeSession?.name ?? ''}\0${composerDraftScope ?? ''}\0${activeSessionIncognito ? '1' : '0'}`;
  const composerPasteOwnerKeyRef = useRef<string>(composerPasteOwnerKey);
  const composerPasteEpochRef = useRef<number>(0);
  if (composerPasteOwnerKeyRef.current !== composerPasteOwnerKey) {
    composerPasteOwnerKeyRef.current = composerPasteOwnerKey;
    composerPasteEpochRef.current += 1;
  }
  const [nativePasteOverlaySupported, setNativePasteOverlaySupported] = useState(false);
  const [shellKeyboardOpen, setShellKeyboardOpen] = useState(false);
  const [shellKeyboardMaxHeight, setShellKeyboardMaxHeight] = useState<number | null>(null);
  useEffect(() => {
    histIdxRef.current = -1;
    draftRef.current = '';
    historyEditsRef.current.clear();
  }, [serverId, composerDraftScope, activeSessionIncognito]);
  const draftKey = !activeSessionIncognito && composerDraftScope ? `rcc_draft_${composerDraftScope}` : null;
  const attachmentDraftKey = !activeSessionIncognito && composerDraftScope ? `rcc_draft_attachments_${composerDraftScope}` : null;
  const attachmentDraftKeyRef = useRef<string | null>(attachmentDraftKey);
  attachmentDraftKeyRef.current = attachmentDraftKey;
  const skillDraftKey = !activeSessionIncognito && composerDraftScope
    ? `rcc_draft_skills_${composerDraftScope}`
    : null;
  const mountedSkillsContextKey = `${matchedExternalRelayOrigin ?? ''}\0${serverId ?? ''}\0${composerDraftScope ?? activeSession?.name ?? ''}\0${activeSessionIncognito ? 'incognito' : 'persisted'}`;
  const mountedRef = useRef(true);
  const composerUploadKey = composerDraftScope ? `composer:${composerDraftScope}` : 'composer:global';
  // A voice notepad's local draft is kept per session exactly like the
  // composer's own draft (main sessions and sub-sessions alike), and per
  // (relay, server), so two servers' same-named sessions never share one.
  const voiceNotepadDraftScope = !activeSessionIncognito && composerDraftScope
    ? composerDraftScope
    : null;
  const voiceNotepadDraftScopeRef = useRef<string | null>(voiceNotepadDraftScope);
  voiceNotepadDraftScopeRef.current = voiceNotepadDraftScope;
  const [hasVoiceNotepadDraft, setHasVoiceNotepadDraft] = useState(false);
  useEffect(() => {
    // Re-read when the overlay closes: that is when a notepad is left behind
    // (closed without sending) or settled (sent or discarded).
    if (voiceOpen) return;
    setHasVoiceNotepadDraft(
      !!voiceNotepadDraftScope && readVoiceNotepadDraft(voiceNotepadDraftScope) !== null,
    );
  }, [voiceNotepadDraftScope, voiceOpen]);
  // File upload state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const relayFileInputRef = useRef<HTMLInputElement>(null);
  const androidFileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const isAndroidRef = useRef(false);
  const androidPickerGenerationRef = useRef(0);
  const pendingAndroidPickerRequestsRef = useRef<Partial<Record<AndroidPickerInputKind, PendingAndroidPickerRequest>>>({});
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const [uploadMenuScope, setUploadMenuScope] = useState<UploadMenuScope | null>(null);
  const uploadMenuScopeRef = useRef<UploadMenuScope | null>(null);
  uploadMenuScopeRef.current = uploadMenuScope;
  const [pendingUploadChoice, setPendingUploadChoice] = useState<PendingUploadChoice | null>(null);
  const pendingUploadChoiceRef = useRef<PendingUploadChoice | null>(null);
  const [rememberUploadDefault, setRememberUploadDefault] = useState(false);
  const uploadChoiceDirectBtnRef = useRef<HTMLButtonElement>(null);
  const wasUploadChoiceOpenRef = useRef(false);
  const [, bumpRelayPrefsVersion] = useState(0);
  useLayoutEffect(() => (
    subscribeR2RelayState(() => {
      const nextR2Enabled = isServerR2RelayEnabled();
      const nextUserId = getFileRelayUser();
      const existing = pendingUploadChoiceRef.current;
      if (existing && (!nextR2Enabled || existing.scope.userId !== nextUserId)) {
        pendingUploadChoiceRef.current = null;
        setPendingUploadChoice(null);
        setRememberUploadDefault(false);
      }
      const existingMenu = uploadMenuScopeRef.current;
      if (
        existingMenu
        && (
          existingMenu.userId !== nextUserId
          || (!nextR2Enabled && (!isAndroidRef.current || existingMenu.androidMediaTransport !== FILE_RELAY_MODE.DIRECT))
        )
      ) {
        uploadMenuScopeRef.current = null;
        setUploadMenuScope(null);
      }
      for (const [kind, req] of Object.entries(pendingAndroidPickerRequestsRef.current) as Array<
        [AndroidPickerInputKind, PendingAndroidPickerRequest | undefined]
      >) {
        if (!req) continue;
        if (req.scope.userId !== nextUserId || (!nextR2Enabled && req.mode === FILE_RELAY_MODE.R2)) {
          delete pendingAndroidPickerRequestsRef.current[kind];
        }
      }
      bumpRelayPrefsVersion((v) => v + 1);
    })
  ), []);
  // Read relay enablement and per-machine default synchronously during render so first-frame
  // server/account transitions never reuse the previous machine's or account's transport default.
  const r2RelayAvailable = isServerR2RelayEnabled();
  const currentRelayUserId = getFileRelayUser();
  const quickCollabExternalRelayOrigin = matchedExternalRelayOrigin;
  const quickCollabExplicitAccountUserId = matchedWs?.getExplicitAccountUserId?.();
  const quickCollabAccountScope = quickCollabExplicitAccountUserId !== undefined
    ? (quickCollabExplicitAccountUserId ?? currentRelayUserId)
    : currentRelayUserId;
  const quickCollabPrimaryOrigin = getPrimaryRelayOrigin();
  const quickCollabRelayCacheScope = quickCollabExternalRelayOrigin ?? quickCollabPrimaryOrigin;
  const quickCollabAvailable = activeSession?.agentType !== 'shell'
    && activeSession?.agentType !== 'script'
    && Boolean(serverId)
    && Boolean(activeSession?.name)
    && !quickCollabExternalRelayOrigin
    && Boolean(quickCollabAccountScope);
  const quickCollabWindowKey = quickCollabAvailable
    ? `${quickCollabRelayCacheScope}\0${quickCollabAccountScope ?? ''}\0${serverId ?? ''}\0${activeSession?.name ?? ''}`
    : '';
  const liveQuickCollabWindowKeyRef = useRef(quickCollabWindowKey);
  liveQuickCollabWindowKeyRef.current = quickCollabWindowKey;
  const liveDraftKeyRef = useRef(draftKey);
  liveDraftKeyRef.current = draftKey;
  const quickCollab = useQuickCollabAgents(matchedWs, serverId, activeSession?.name, {
    accountScope: quickCollabAccountScope,
    ...(quickCollabExplicitAccountUserId !== undefined ? { accountUserId: quickCollabExplicitAccountUserId } : {}),
    relayOrigin: quickCollabExternalRelayOrigin,
    relayCacheScope: quickCollabRelayCacheScope,
    enabled: quickCollabAvailable,
  });
  const councilMentions = useAdvisoryCouncilMentions(
    matchedWs,
    serverId,
    activeSession?.name,
    subSessions,
    {
      enabled: quickCollabAvailable,
      isMainSession: !subSessionId,
      relayOrigin: quickCollabExternalRelayOrigin,
      accountUserId: quickCollabExplicitAccountUserId,
    },
  );
  const nonAdvisorQuickCollabAgents = useMemo(
    () => (councilMentions.councilSessionKeys.size > 0
      ? quickCollab.agents.filter((a) => !councilMentions.councilSessionKeys.has(`${a.targetServerId}\0${a.targetSessionKey}`))
      : quickCollab.agents),
    [councilMentions.councilSessionKeys, quickCollab.agents],
  );
  const quickCollabOpenedFromAtPickerRef = useRef(false);
  useEffect(() => {
    if (!quickCollabAvailable && quickCollabModalOpen) {
      setQuickCollabModalOpen(false);
    }
    if (!quickCollabModalOpen) {
      quickCollabOpenedFromAtPickerRef.current = false;
    }
  }, [quickCollabAvailable, quickCollabModalOpen]);
  const lastQuickCollabOpenNonceRef = useRef<number>(quickCollabOpenNonce ?? 0);
  useEffect(() => {
    const next = quickCollabOpenNonce ?? 0;
    if (next <= lastQuickCollabOpenNonceRef.current) return;
    lastQuickCollabOpenNonceRef.current = next;
    if (quickCollabAvailable) setQuickCollabModalOpen(true);
  }, [quickCollabAvailable, quickCollabOpenNonce]);
  useEffect(() => {
    if (!quickCollabAvailable || typeof window === 'undefined') return undefined;
    const onOpenManager = (event: Event) => {
      if (keyboardActive === false) return;
      const detail = (event as CustomEvent<{ serverId?: string; sessionName?: string; externalRelayOrigin?: string | null } | undefined>).detail;
      if (detail?.serverId !== undefined && detail.serverId !== serverId) return;
      if (detail?.sessionName !== undefined && detail.sessionName !== activeSession?.name) return;
      if (detail?.externalRelayOrigin !== undefined) {
        const expected = detail.externalRelayOrigin ? normalizeRelayOrigin(detail.externalRelayOrigin) : null;
        if (expected !== matchedExternalRelayOrigin) return;
      }
      setQuickCollabModalOpen(true);
    };
    window.addEventListener(QUICK_COLLAB_OPEN_MANAGER_EVENT, onOpenManager);
    return () => window.removeEventListener(QUICK_COLLAB_OPEN_MANAGER_EVENT, onOpenManager);
  }, [activeSession?.name, keyboardActive, matchedExternalRelayOrigin, quickCollabAvailable, serverId]);
  const currentUploadChoiceScope: UploadScope = {
    userId: currentRelayUserId,
    serverId: serverId ?? null,
    sessionName: activeSession?.name ?? null,
  };
  const effectiveDefaultUploadTransport = r2RelayAvailable && serverId
    ? readServerDefaultUploadTransport(currentRelayUserId, serverId)
    : null;
  const [uploadSnapshot, setUploadSnapshot] = useState(() => getComposerUploadSnapshot(composerUploadKey));
  const uploadRows = uploadSnapshot.uploads;
  // A row is pending until its resolved daemon path is attached to the
  // composer.  The path check closes the small render window between a
  // transfer settling and the attachment list update (and also fails closed
  // for any stale row restored from an older build).
  const uploading = uploadRows.some(isComposerUploadInProgress);
  const uploadNow = useNowTicker(uploading);
  const uploadError = uploadSnapshot.error;
  const [sendWarning, setSendWarning] = useState<string | null>(null);
  const lastSendWarningRef = useRef<string | null>(null);
  const [appendSuccessNotice, setAppendSuccessNotice] = useState<string | null>(null);
  const [deliveryModeNotice, setDeliveryModeNotice] = useState<{ append: boolean; message: string } | null>(null);
  const [autoDictateToast, setAutoDictateToast] = useState<{ enabled: boolean; message: string } | null>(null);
  const [supervisionModeNotice, setSupervisionModeNotice] = useState<string | null>(null);
  const [effortClampNotice, setEffortClampNotice] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<ComposerAttachmentRecord[]>([]);
  const [attachmentsExpanded, setAttachmentsExpanded] = useState(false);
  const [deletingAttachmentKeys, setDeletingAttachmentKeys] = useState<Set<string>>(() => new Set());
  const [mountedSkillsState, setMountedSkillsState] = useState<{
    contextKey: string;
    skills: MountedComposerSkill[];
  }>(() => ({
    contextKey: mountedSkillsContextKey,
    skills: skillDraftKey ? parseStoredMountedSkills(safeSessionStorageGetItem(skillDraftKey)) : [],
  }));
  const mountedSkills = mountedSkillsState.contextKey === mountedSkillsContextKey
    ? mountedSkillsState.skills
    : [];
  const mountedSkillMarkers = useMemo(
    () => new Set(mountedSkills.map((skill) => skill.marker)),
    [mountedSkills],
  );
  const [pendingDelegateTarget, setPendingDelegateTarget] = useState<PendingDelegateTarget | null>(null);
  const sendWarningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appendSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deliveryModeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoDictateToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const supervisionModeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const effortClampNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const effortClampAppliedRef = useRef<string | null>(null);
  const currentSupervisionKey = serverId && activeSession?.name ? `${serverId}::${activeSession.name}` : null;
  const currentSupervisionKeyRef = useRef<string | null>(currentSupervisionKey);
  currentSupervisionKeyRef.current = currentSupervisionKey;
  const [localTransportConfigsByKey, setLocalTransportConfigsByKey] = useState<Record<string, Record<string, unknown> | null>>({});
  const setLocalTransportConfigForKey = useCallback((sessionKey: string | null, config: Record<string, unknown> | null) => {
    if (!sessionKey) return;
    setLocalTransportConfigsByKey((prev) => ({ ...prev, [sessionKey]: config }));
  }, []);
  const prevActiveTransportRef = useRef<{ key: string | null; config: Record<string, unknown> | null | undefined }>({
    key: currentSupervisionKey,
    config: activeSession?.transportConfig,
  });
  useEffect(() => {
    const prev = prevActiveTransportRef.current;
    const nextConfig = activeSession?.transportConfig;
    prevActiveTransportRef.current = { key: currentSupervisionKey, config: nextConfig };
    if (!currentSupervisionKey) return;
    if (prev.key === currentSupervisionKey && prev.config === nextConfig) return;
    if (nextConfig !== undefined) {
      setLocalTransportConfigsByKey((map) => {
        if (!(currentSupervisionKey in map)) return map;
        const copy = { ...map };
        delete copy[currentSupervisionKey];
        return copy;
      });
    }
  }, [activeSession?.transportConfig, currentSupervisionKey]);
  const localTransportConfig = currentSupervisionKey && currentSupervisionKey in localTransportConfigsByKey
    ? localTransportConfigsByKey[currentSupervisionKey]
    : null;

  const setComposerVoicePending = useCallback((pending: boolean) => {
    voiceHoldPendingRef.current = pending;
    composerRef.current?.classList.toggle('controls-composer-voice-pending', pending);
  }, []);

  const updateComposerFocused = useCallback((focused: boolean) => {
    composerFocusedRef.current = focused;
    for (const listener of composerFocusListenersRef.current) {
      listener(focused);
    }
    if (mobileLayoutRef.current || voiceHoldReadyRef.current) {
      setComposerFocused((prev) => (prev === focused ? prev : focused));
    }
  }, []);

  const handleComposerBlur = useCallback((relatedTarget: EventTarget | null) => {
    imeComposingRef.current = false;
    if (relatedTarget !== desktopVoiceButtonRef.current) {
      pendingDesktopVoiceFocusRef.current = false;
    }
    updateComposerFocused(false);
  }, [updateComposerFocused]);

  const clearDeferredPrimeCancel = useCallback(() => {
    if (pendingPrimeCancelTimerRef.current !== null) {
      clearTimeout(pendingPrimeCancelTimerRef.current);
      pendingPrimeCancelTimerRef.current = null;
    }
  }, []);

  const flushDeferredPrimeCancel = useCallback(() => {
    if (pendingPrimeCancelTimerRef.current !== null) {
      clearTimeout(pendingPrimeCancelTimerRef.current);
      pendingPrimeCancelTimerRef.current = null;
      cancelVoiceInputGesturePrime();
    }
  }, []);

  const scheduleDeferredPrimeCancel = useCallback(() => {
    if (pendingPrimeCancelTimerRef.current !== null) {
      clearTimeout(pendingPrimeCancelTimerRef.current);
    }
    pendingPrimeCancelTimerRef.current = setTimeout(() => {
      pendingPrimeCancelTimerRef.current = null;
      cancelVoiceInputGesturePrime();
    }, 0);
  }, []);

  /**
   * Intentionally transition the composer out of unfocused read-only voice lock
   * into an editable `contenteditable="true"` state and focus it for typing.
   * Refuses while disabled or during an active/pending voice hold gesture.
   */
  const focusComposerForTyping = useCallback((options?: FocusComposerOptions): boolean => {
    const el = divRef.current;
    if (!el || !el.isConnected) return false;
    if (inputDisabledRef.current || voiceHoldPendingRef.current || voiceHoldActiveRef.current) {
      return false;
    }
    clearComposerVoiceTouchLock(el, false);
    composerFocusedRef.current = true;
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    if (document.activeElement !== el) {
      composerFocusedRef.current = false;
      updateComposerFocused(false);
      clearComposerVoiceTouchLock(el, inputDisabledRef.current || voiceHoldReadyRef.current);
      didPrimeVoiceGestureRef.current = false;
      clearDeferredPrimeCancel();
      cancelVoiceInputGesturePrime();
      return false;
    }
    if (options?.moveCursorToEnd) {
      moveCaretToEnd(el);
    }
    updateComposerFocused(true);
    const wasPrimed = didPrimeVoiceGestureRef.current;
    didPrimeVoiceGestureRef.current = false;
    if (wasPrimed) {
      scheduleDeferredPrimeCancel();
    }
    return true;
  }, [clearDeferredPrimeCancel, scheduleDeferredPrimeCancel, updateComposerFocused]);

  const confirmPendingTouchFocus = useCallback((consume: boolean): boolean => {
    const confirm = pendingTouchClickFocusConfirmRef.current;
    if (!confirm) return false;
    const el = divRef.current;
    if (
      !el
      || !el.isConnected
      || Date.now() > confirm.until
      || inputDisabledRef.current
      || voiceHoldPendingRef.current
      || voiceHoldActiveRef.current
      || suppressComposerClickFocusRef.current
    ) {
      pendingTouchClickFocusConfirmRef.current = null;
      return false;
    }
    if (consume) {
      pendingTouchClickFocusConfirmRef.current = null;
    }
    if (document.activeElement !== el || el.getAttribute('contenteditable') !== 'true') {
      const refocused = focusComposerForTyping(
        confirm.caret === null ? { moveCursorToEnd: true } : undefined,
      );
      if (refocused && confirm.caret) {
        applyContentEditableCaretTarget(el, confirm.caret);
      }
      return refocused;
    }
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    if (!composerFocusedRef.current) {
      updateComposerFocused(true);
    }
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    const hasSelectionInEl = Boolean(sel && sel.rangeCount > 0 && sel.focusNode && el.contains(sel.focusNode));
    if (inlineVoiceActiveRef.current) {
      return true;
    }
    if (confirm.caret) {
      const matchesConfirmCaret = hasSelectionInEl
        && sel!.isCollapsed
        && sel!.focusNode === confirm.caret.node
        && sel!.focusOffset === confirm.caret.offset;
      if (!matchesConfirmCaret) {
        applyContentEditableCaretTarget(el, confirm.caret);
      }
    } else if (!hasSelectionInEl) {
      moveCaretToEnd(el);
    }
    return true;
  }, [focusComposerForTyping, updateComposerFocused]);
  const focusComposerForTypingRef = useRef(focusComposerForTyping);
  focusComposerForTypingRef.current = focusComposerForTyping;

  // Keep external inputRef and focus handler in sync so external callers can enter typing mode.
  useEffect(() => {
    if (inputRef) (inputRef as { current: HTMLDivElement | null }).current = divRef.current;
    return registerComposerFocusHandler(divRef.current, focusComposerForTyping);
  }, [inputRef, focusComposerForTyping]);
  useEffect(() => () => {
    if (inputRef) (inputRef as { current: HTMLDivElement | null }).current = null;
  }, [inputRef]);

  const markImeActivity = useCallback(() => {
    lastImeCompositionAtRef.current = Date.now();
  }, []);

  const handleComposerCompositionStart = useCallback(() => {
    imeComposingRef.current = true;
    cloudDocImeCommitAtRef.current = 0;
    markImeActivity();
    if (!programmaticVoiceWriteRef.current) {
      invalidateInlineVoiceRef.current?.();
    }
  }, [markImeActivity]);

  const handleComposerCompositionEnd = useCallback(() => {
    const el = divRef.current;
    imeComposingRef.current = false;
    cloudDocImeCommitAtRef.current = Date.now();
    markImeActivity();
    if (!el) return;
    // Re-run onInput now that composition committed. On many mobile IMEs the
    // input event carrying the composed text fires WHILE isComposing is still
    // true (so the inline `;` alias + `@` triggers were suppressed) and no
    // input fires after compositionend — so a CJK query like `;服务` never
    // registers (while a plain edit like deleting a char does). Dispatching a
    // synthetic input re-evaluates the final committed text. Same pattern the
    // pending-prefill effect uses.
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, [markImeActivity]);

  const attachComposerDomRef = useCallback((node: HTMLDivElement | null) => {
    const prev = divRef.current;
    if (prev && prev !== node) {
      imeComposingRef.current = false;
      prev.removeEventListener('compositionstart', handleComposerCompositionStart);
      prev.removeEventListener('compositionupdate', markImeActivity);
      prev.removeEventListener('compositionend', handleComposerCompositionEnd);
    }
    divRef.current = node;
    if (node && node !== prev) {
      imeComposingRef.current = false;
      node.addEventListener('compositionstart', handleComposerCompositionStart);
      node.addEventListener('compositionupdate', markImeActivity);
      node.addEventListener('compositionend', handleComposerCompositionEnd);
    }
  }, [handleComposerCompositionStart, markImeActivity, handleComposerCompositionEnd]);

  useEffect(() => {
    imeComposingRef.current = false;
  }, [serverId, activeSession?.name]);

  useEffect(() => {
    const el = divRef.current;
    if (!el) return;
    const handleNativeBlur = (event: FocusEvent) => {
      handleComposerBlur(event.relatedTarget);
      closeQuickSuggestions();
      closeCloudDocPicker();
    };
    const handleSelectionChange = () => {
      if (typeof document === 'undefined' || document.activeElement !== el) return;
      if (programmaticVoiceWriteRef.current || inlineVoiceActiveRef.current) return;
      const sel = getComposerSelectionOffsets(el);
      if (!sel) return;
      lastComposerSelectionRef.current = {
        start: sel.start,
        end: sel.end,
        textSnapshot: readComposerElementText(el, { preserveEditingLines: true }),
      };
    };
    el.addEventListener('blur', handleNativeBlur);
    if (typeof document !== 'undefined') {
      document.addEventListener('selectionchange', handleSelectionChange);
    }
    return () => {
      el.removeEventListener('blur', handleNativeBlur);
      if (typeof document !== 'undefined') {
        document.removeEventListener('selectionchange', handleSelectionChange);
      }
    };
  }, [closeQuickSuggestions, closeCloudDocPicker, handleComposerBlur]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      composerPasteEpochRef.current += 1;
    };
  }, []);

  const opcTransient = useOpcHubTransientState();
  useEffect(() => {
    const draft = opcTransient.pendingCeoDraft;
    if (!draft || !divRef.current) return;
    const activeSessionName = activeSession?.name ?? null;
    if (draft.sessionName && draft.sessionName !== activeSessionName) return;
    if (draft.serverId && serverId && draft.serverId !== serverId) return;
    const existing = readComposerElementText(divRef.current);
    const nextText = existing.trim() ? `${existing}\n\n${draft.prompt}` : draft.prompt;
    quickPhraseInputSuppressRef.current = true;
    closeQuickSuggestions();
    writeComposerManualText(divRef.current, nextText);
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    divRef.current.dispatchEvent(new Event('input', { bubbles: true }));
    focusComposerForTyping({ moveCursorToEnd: true });
    consumePendingCeoDraft(draft.token);
  }, [activeSession?.name, closeQuickSuggestions, focusComposerForTyping, opcTransient.pendingCeoDraft, publishComposerText, serverId]);

  useEffect(() => {
    if (!pendingPrefillText || !divRef.current) return;
    const nextText = `${readComposerElementText(divRef.current)}${pendingPrefillText}`;
    quickPhraseInputSuppressRef.current = true;
    closeQuickSuggestions();
    writeComposerManualText(divRef.current, nextText);
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    divRef.current.dispatchEvent(new Event('input', { bubbles: true }));
    focusComposerForTyping({ moveCursorToEnd: true });
    onPendingPrefillApplied?.();
  }, [closeQuickSuggestions, focusComposerForTyping, pendingPrefillText, onPendingPrefillApplied, publishComposerText]);

  const clearSendWarning = useCallback(() => {
    if (sendWarningTimerRef.current) {
      clearTimeout(sendWarningTimerRef.current);
      sendWarningTimerRef.current = null;
    }
    lastSendWarningRef.current = null;
    setSendWarning(null);
  }, []);

  const showSendWarning = useCallback((message: string) => {
    if (sendWarningTimerRef.current) clearTimeout(sendWarningTimerRef.current);
    lastSendWarningRef.current = message;
    setSendWarning(message);
    sendWarningTimerRef.current = setTimeout(() => {
      sendWarningTimerRef.current = null;
      lastSendWarningRef.current = null;
      setSendWarning(null);
    }, 5000);
  }, []);
  const showAppendSuccessNotice = useCallback((message: string) => {
    if (appendSuccessTimerRef.current) clearTimeout(appendSuccessTimerRef.current);
    setAppendSuccessNotice(message);
    appendSuccessTimerRef.current = setTimeout(() => {
      appendSuccessTimerRef.current = null;
      setAppendSuccessNotice(null);
    }, 3500);
  }, []);
  const showDeliveryModeNotice = useCallback((append: boolean) => {
    if (deliveryModeNoticeTimerRef.current) clearTimeout(deliveryModeNoticeTimerRef.current);
    setDeliveryModeNotice({
      append,
      message: t(append ? 'session.delivery_mode_append_toast' : 'session.delivery_mode_queue_toast'),
    });
    deliveryModeNoticeTimerRef.current = setTimeout(() => {
      deliveryModeNoticeTimerRef.current = null;
      setDeliveryModeNotice(null);
    }, 2200);
  }, [t]);
  const showAutoDictateToast = useCallback((enabled: boolean) => {
    if (autoDictateToastTimerRef.current) clearTimeout(autoDictateToastTimerRef.current);
    setAutoDictateToast({
      enabled,
      message: t(enabled ? 'voice.auto_dictate_enabled_toast' : 'voice.auto_dictate_disabled_toast'),
    });
    autoDictateToastTimerRef.current = setTimeout(() => {
      autoDictateToastTimerRef.current = null;
      setAutoDictateToast(null);
    }, AUTO_DICTATE_TOAST_MS);
  }, [t]);
  const showSupervisionModeNotice = useCallback((mode: SupervisionMode) => {
    if (supervisionModeNoticeTimerRef.current) clearTimeout(supervisionModeNoticeTimerRef.current);
    setSupervisionModeNotice(t('session.supervision.modeSaved', {
      mode: t(`session.supervision.mode.${mode}`),
    }));
    supervisionModeNoticeTimerRef.current = setTimeout(() => {
      supervisionModeNoticeTimerRef.current = null;
      setSupervisionModeNotice(null);
    }, 3500);
  }, [t]);
  const showEffortClampNotice = useCallback((from: TransportEffortLevel, to: TransportEffortLevel) => {
    if (effortClampNoticeTimerRef.current) clearTimeout(effortClampNoticeTimerRef.current);
    setEffortClampNotice(t('session.thinking_clamped', { from: formatEffortLevel(from), to: formatEffortLevel(to) }));
    effortClampNoticeTimerRef.current = setTimeout(() => {
      effortClampNoticeTimerRef.current = null;
      setEffortClampNotice(null);
    }, 4500);
  }, [t]);
  useEffect(() => () => {
    if (pendingStopQueueRef.current) clearTimeout(pendingStopQueueRef.current.timer);
    pendingStopQueueRef.current = null;
  }, [activeSession?.name]);

  const transportQueueAppendFailedLabel = t('session.transport_queue_append_failed');

  // Persist input draft across unmount/remount (sub-session minimize/restore)
  const [hydratedAttachmentDraftKey, setHydratedAttachmentDraftKey] = useState<string | null>(null);
  useEffect(() => {
    if (!draftKey || !divRef.current) return;
    const saved = safeSessionStorageGetItem(draftKey);
    const dictationDraft = voiceNotepadDraftScope ? readVoiceDictationDraft(voiceNotepadDraftScope) : null;
    const shouldAutoRecoverDictation = Boolean(
      dictationDraft
      && dictationDraft.text !== saved
      && (
        !saved
        || (dictationDraft.baseText !== undefined && dictationDraft.baseText === saved)
      ),
    );
    const restored = shouldAutoRecoverDictation ? dictationDraft!.text : saved;
    if (restored) {
      writeComposerManualText(divRef.current, restored);
      setHasText(!!restored.trim());
      publishComposerText(restored);
      draftRef.current = restored;
      if (shouldAutoRecoverDictation) {
        safeSessionStorageSetItem(draftKey, restored);
      } else if (voiceNotepadDraftScope && dictationDraft && saved) {
        // Park any conflicting draft out of the active slot so subsequent edits/sends never overwrite it.
        preserveConflictingVoiceDictationDraft(voiceNotepadDraftScope, saved);
      }
    } else {
      setInlineVoiceExpanded(false);
      publishComposerText('');
    }
    syncMobileComposerMetrics();
    return () => {
      const text = divRef.current ? readComposerElementText(divRef.current) : '';
      if (draftKey) safeSessionStorageSetItem(draftKey, text);
    };
  }, [draftKey, publishComposerText, voiceNotepadDraftScope]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setHydratedAttachmentDraftKey(null);
    setAttachmentsExpanded(false);
    if (!attachmentDraftKey) {
      setAttachments([]);
      setAttachmentsExpanded(false);
      setMountedSkillsState({ contextKey: mountedSkillsContextKey, skills: [] });
      attachmentDraftRef.current = [];
      return;
    }
    const saved = parseStoredComposerAttachments(safeSessionStorageGetItem(attachmentDraftKey));
    setAttachments(saved);
    attachmentDraftRef.current = saved;
    setHydratedAttachmentDraftKey(attachmentDraftKey);
  }, [attachmentDraftKey]);

  useEffect(() => {
    attachmentDraftRef.current = attachments;
    if (attachments.length <= ATTACHMENT_BADGE_COLLAPSE_THRESHOLD) {
      setAttachmentsExpanded(false);
    }
    closeQuickSuggestions();
    if (!attachmentDraftKey || hydratedAttachmentDraftKey !== attachmentDraftKey) return;
    try {
      // Unbounded: the default draft cap would truncate this JSON.
      if (attachments.length > 0) safeSessionStorageSetItem(attachmentDraftKey, JSON.stringify(attachments), Number.MAX_SAFE_INTEGER);
      else safeSessionStorageRemoveItem(attachmentDraftKey);
    } catch {
      /* ignore */
    }
  }, [attachmentDraftKey, attachments, closeQuickSuggestions, hydratedAttachmentDraftKey]);

  useEffect(() => {
    if (!skillDraftKey) {
      setMountedSkillsState({ contextKey: mountedSkillsContextKey, skills: [] });
      return;
    }
    const saved = parseStoredMountedSkills(safeSessionStorageGetItem(skillDraftKey));
    setMountedSkillsState({ contextKey: mountedSkillsContextKey, skills: saved });
  }, [mountedSkillsContextKey, skillDraftKey]);

  useEffect(() => {
    if (!skillDraftKey || mountedSkillsState.contextKey !== mountedSkillsContextKey) return;
    try {
      if (mountedSkillsState.skills.length > 0) {
        safeSessionStorageSetItem(skillDraftKey, JSON.stringify(mountedSkillsState.skills), Number.MAX_SAFE_INTEGER);
      } else {
        safeSessionStorageRemoveItem(skillDraftKey);
      }
    } catch {
      /* ignore */
    }
  }, [mountedSkillsContextKey, mountedSkillsState, skillDraftKey]);

  useEffect(() => subscribeComposerUploadSnapshot(composerUploadKey, setUploadSnapshot), [composerUploadKey]);

  useEffect(() => () => {
    if (sendWarningTimerRef.current) clearTimeout(sendWarningTimerRef.current);
    if (appendSuccessTimerRef.current) clearTimeout(appendSuccessTimerRef.current);
    if (deliveryModeNoticeTimerRef.current) clearTimeout(deliveryModeNoticeTimerRef.current);
    if (autoDictateToastTimerRef.current) clearTimeout(autoDictateToastTimerRef.current);
    if (supervisionModeNoticeTimerRef.current) clearTimeout(supervisionModeNoticeTimerRef.current);
    if (effortClampNoticeTimerRef.current) clearTimeout(effortClampNoticeTimerRef.current);
  }, []);

  useEffect(() => {
    setPendingTransportApproval((current) => {
      if (!current) return current;
      if (effectiveRuntimeType !== 'transport') return null;
      return current.sessionId === activeSession?.name ? current : null;
    });
  }, [activeSession?.name, effectiveRuntimeType]);

  const connected = connectedProp ?? !!ws?.connected;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;

  useEffect(() => {
    if (!ws
      || !serverId
      || !activeSession
      || !connected
      || typeof ws.targetsServer !== 'function'
      || !ws.targetsServer(serverId)) return;
    return prewarmDirectFileLease(ws, serverId);
  }, [activeSession?.name, connected, serverId, ws]);

  useEffect(() => {
    if (!ws || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
    return ws.onMessage((msg) => {
      if (!activeSession || effectiveRuntimeType !== 'transport') return;
      if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
      if (msg.type === TRANSPORT_MSG.CHAT_APPROVAL && msg.sessionId === activeSession.name) {
        setPendingTransportApproval({
          sessionId: msg.sessionId,
          requestId: msg.requestId,
          description: msg.description,
          ...(msg.tool ? { tool: msg.tool } : {}),
          ...(msg.provider ? { provider: msg.provider } : {}),
          ...(typeof msg.providerGeneration === 'number' ? { providerGeneration: msg.providerGeneration } : {}),
          ...(msg.providerToolUseId ? { providerToolUseId: msg.providerToolUseId } : {}),
          ...(msg.inputPreview ? { inputPreview: msg.inputPreview } : {}),
        });
        return;
      }
      if (msg.type === TRANSPORT_MSG.APPROVAL_RESPONSE && msg.sessionId === activeSession.name) {
        setPendingTransportApproval((current) => (
          current?.sessionId === msg.sessionId && current.requestId === msg.requestId
            ? null
            : current
        ));
      }
    });
  }, [activeSession, effectiveRuntimeType, normalizedPropRelayOrigin, serverId, ws]);

  // Auto-sync model selector with detected model from terminal/ctx
  // Detection is the real-time truth — always override the selector
  useEffect(() => {
    if (!detectedModel) return;
    // CC models
    const normalizedClaudeModel = normalizeClaudeCodeModelId(detectedModel);
    if (normalizedClaudeModel) {
      if (model !== normalizedClaudeModel) setModel(normalizedClaudeModel);
    }
    // Codex models
    if (detectedModel.startsWith('gpt-')) {
      if (codexModel !== detectedModel) setCodexModel(detectedModel);
    }
    if (activeSession?.agentType === 'qwen' && detectedModel) {
      if (qwenModel !== detectedModel) setQwenModel(detectedModel as QwenModelChoice);
    }
  }, [activeSession?.agentType, detectedModel, qwenModel, codexModel, model]);

  useEffect(() => {
    if (activeSession?.agentType !== 'qwen') return;
    if (activeSession.qwenModel && qwenModel !== activeSession.qwenModel) {
      setQwenModel(activeSession.qwenModel);
    }
  }, [activeSession?.agentType, activeSession?.qwenModel, qwenModel]);

  const hasSession = !!activeSession;
  const canShowCloneGroupAction = !!activeSession
    && !subSessionId
    && !compact
    && activeSession.role === 'brain'
    && !activeSession.name.startsWith('deck_sub_')
    && activeSession.userCreated !== false
    && (!isShareScopedSession || canManageSharedServer);
  const canShowPinAction = !!activeSession
    && !compact
    && !!onToggleSessionPin;
  // Input only disabled when there's no session or the active share cannot dispatch messages.
  const inputDisabled = !hasSession || !canSharedSessionSend;
  inputDisabledRef.current = inputDisabled;
  const participantControlDisabled = !connected || !hasSession || !canSharedSessionSend;
  // A participant can use every session-scoped action except stopping the
  // session. Viewers and inactive shares remain read-only.
  const disabled = participantControlDisabled;
  const modelSwitchDisabled = participantControlDisabled;
  const openQuickTabOrToggle = useCallback((targetTab: QuickInputTab) => {
    if (targetTab === 'skills' && participantControlDisabled) return;
    setQuickOpen((currentlyOpen) => {
      if (currentlyOpen && quickActiveTab === targetTab) {
        return false;
      }
      quickTabSeqRef.current += 1;
      setQuickOpenTabRequest({ tab: targetTab, seq: quickTabSeqRef.current });
      return true;
    });
  }, [participantControlDisabled, quickActiveTab]);
  const [quickSdkSwitching, setQuickSdkSwitching] = useState(false);
  const quickSdkSplitAllowed = isQuickSdkSwitchAllowed({
    activeSession,
    serverId,
    activeSessionIncognito,
    canSharedSessionSend,
    modelSwitchDisabled,
  });
  const effectiveModelSwitchDisabled = modelSwitchDisabled || quickSdkSwitching;
  useEffect(() => {
    if (effectiveModelSwitchDisabled && modelOpen) {
      setModelOpen(false);
    }
  }, [effectiveModelSwitchDisabled, modelOpen]);
  const isClaudeCode = activeSession?.agentType === 'claude-code' || activeSession?.agentType === 'claude-code-sdk';
  const isShellLike = activeSession?.agentType === 'shell' || activeSession?.agentType === 'script';
  useEffect(() => {
    if (!isShellLike || hideShortcuts || compact) {
      setShellKeyboardOpen(false);
    }
  }, [compact, hideShortcuts, isShellLike]);
  const isTransport = effectiveRuntimeType === 'transport';
  const currentTransportConfig = localTransportConfig ?? activeSession?.transportConfig ?? null;
  const hasInvalidSupervisionConfig = hasInvalidSessionSupervisionSnapshot(currentTransportConfig);
  const supervisionSnapshot = extractSessionSupervisionSnapshot(currentTransportConfig);
  const {
    loaded: nonDevDisabledPrefLoaded,
    isManuallyDisabled: isNonDevSupervisionManuallyDisabled,
    setSessionDisabled: setNonDevSupervisionDisabled,
  } = useNonDevSupervisionDisabledSessions();
  const isNonDevUnconfiguredManualOff = !isShareScopedSession
    && !supervisionSnapshot
    && nonDeveloperMode
    && !!serverId
    && !!activeSession?.name
    && isNonDevSupervisionManuallyDisabled(serverId, activeSession.name);
  const quickSupervisionMode = isShareScopedSession
    ? activeSession?.supervisionMode ?? SUPERVISION_MODE.OFF
    : supervisionSnapshot?.mode ?? (isNonDevUnconfiguredManualOff ? SUPERVISION_MODE.OFF : SUPERVISION_MODE.SUPERVISED_AUDIT);
  const isPairEngineDisabledByDeployment = activeSession?.taskPairEngineEnvDisabled === true
    || ws?.isTaskPairEngineEnvDisabled?.() === true;
  const activeDaemonSupervisionMode = isShareScopedSession
    ? activeSession?.supervisionMode ?? SUPERVISION_MODE.OFF
    : extractSessionSupervisionSnapshot(activeSession?.transportConfig)?.mode ?? (isNonDevUnconfiguredManualOff ? SUPERVISION_MODE.OFF : SUPERVISION_MODE.SUPERVISED_AUDIT);
  const daemonTaskPairOffWhileSupposedlyOn = quickSupervisionMode !== SUPERVISION_MODE.OFF
    && activeSession?.taskPairEngineState === 'off'
    && activeDaemonSupervisionMode === quickSupervisionMode;
  const isPairEngineInactive = (quickSupervisionMode !== SUPERVISION_MODE.OFF
    && supervisionSnapshot?.pairEngine === 'legacy'
    && supervisionSnapshot?.nonDeveloperAutoCollaboration !== 'on')
    || daemonTaskPairOffWhileSupposedlyOn
    || isPairEngineDisabledByDeployment;
  const isNonDevSupervisionActive = quickSupervisionMode !== SUPERVISION_MODE.OFF
    && !isPairEngineInactive;
  const auditedSessionName = activeSession?.name ?? null;
  const supportsSupervisionSurface = !!(
    activeSession
    && serverId
    && isTransport
    && isSupportedSupervisionTargetSessionType(activeSession.agentType)
  );
  type SupervisionCoordEntry = {
    tail: Promise<void>;
    intentEpoch: number;
    pendingAutoEpoch: number | null;
    status: 'idle' | 'succeeded' | 'permanent_error' | 'transient_error';
    transientAttempts: number;
  };
  const supervisionCoordinatorRef = useRef<Map<string, SupervisionCoordEntry>>(new Map());
  const supervisionRetryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [nonDevRetryTick, setNonDevRetryTick] = useState(0);
  const prevConnectedForSupervisionRef = useRef<boolean>(connected);
  const prevNonDevModeForSupervisionRef = useRef<boolean>(nonDeveloperMode);
  const onTransportConfigSavedRef = useRef(onTransportConfigSaved);
  onTransportConfigSavedRef.current = onTransportConfigSaved;
  const showSendWarningRef = useRef(showSendWarning);
  showSendWarningRef.current = showSendWarning;
  const showSupervisionModeNoticeRef = useRef(showSupervisionModeNotice);
  showSupervisionModeNoticeRef.current = showSupervisionModeNotice;
  const tRef = useRef(t);
  tRef.current = t;

  const getSupervisionCoord = useCallback((sessionKey: string): SupervisionCoordEntry => {
    let entry = supervisionCoordinatorRef.current.get(sessionKey);
    if (!entry) {
      entry = {
        tail: Promise.resolve(),
        intentEpoch: 0,
        pendingAutoEpoch: null,
        status: 'idle',
        transientAttempts: 0,
      };
      supervisionCoordinatorRef.current.set(sessionKey, entry);
    }
    return entry;
  }, []);

  const clearSupervisionRetryTimer = useCallback((sessionKey: string) => {
    const existing = supervisionRetryTimersRef.current.get(sessionKey);
    if (existing !== undefined) {
      clearTimeout(existing);
      supervisionRetryTimersRef.current.delete(sessionKey);
    }
  }, []);

  useEffect(() => {
    if (!nonDeveloperMode) return;
    setOpenSpecOpen(false);
    setOpenSpecAutoLauncherChange(null);
    setAutoOpen(false);
    setP2pOpen(false);
    setP2pConfigOpen(false);
    setModelOpen(false);
    setThinkingOpen(false);
  }, [nonDeveloperMode]);

  useEffect(() => () => {
    for (const timer of supervisionRetryTimersRef.current.values()) clearTimeout(timer);
    supervisionRetryTimersRef.current.clear();
  }, []);

  useEffect(() => {
    const wasConnected = prevConnectedForSupervisionRef.current;
    prevConnectedForSupervisionRef.current = connected;
    const wasNonDev = prevNonDevModeForSupervisionRef.current;
    prevNonDevModeForSupervisionRef.current = nonDeveloperMode;
    if ((!wasConnected && connected) || (!wasNonDev && nonDeveloperMode)) {
      let resetAny = false;
      for (const [key, entry] of supervisionCoordinatorRef.current.entries()) {
        if (entry.status === 'transient_error' || entry.status === 'permanent_error') {
          entry.status = 'idle';
          entry.transientAttempts = 0;
          entry.pendingAutoEpoch = null;
          clearSupervisionRetryTimer(key);
          resetAny = true;
        }
      }
      if (resetAny) setNonDevRetryTick((n) => n + 1);
    }
  }, [clearSupervisionRetryTimer, connected, nonDeveloperMode]);
  const workflowControlsHidden = !!(hideWorkflowControls || subSessionId);
  const canQuickSupervision = !workflowControlsHidden && supportsSupervisionSurface;
  const canQuickPeerAudit = canQuickSupervision && !nonDeveloperMode;
  const canQuickViewSupervision = canQuickSupervision
    && canSessionRoleOwnAutomaticSupervision(activeSession?.role)
    && (!isShareScopedSession || (
      sharedState?.status === 'active'
      && sharedState.effectiveRole === 'participant'
    ));
  const canQuickControlSupervision = canQuickViewSupervision && canSharedActorControlSession(sharedState);
  const supervisorDefaultsPref = useSupervisorDefaults(
    canQuickControlSupervision,
    serverId && activeSession?.name ? { serverId, sessionName: activeSession.name } : null,
  );
  const isCodex = activeSession?.agentType === 'codex' || activeSession?.agentType === 'codex-sdk';
  const isQwen = activeSession?.agentType === 'qwen';
  const isCopilot = activeSession?.agentType === 'copilot-sdk';
  const isCursorHeadless = activeSession?.agentType === 'cursor-headless';
  const isDeepseekHarness = activeSession?.agentType === 'deepseek-harness';
  const isPi = activeSession?.agentType === 'pi';
  const isGrokSdk = activeSession?.agentType === 'grok-sdk';
  const isKimiSdk = activeSession?.agentType === 'kimi-sdk';
  const isHermesAgent = activeSession?.agentType === HERMES_AGENT_PROVIDER_ID;
  const isAgySdk = activeSession?.agentType === AGY_SDK_PROVIDER_ID;
  const isOpenCodeSdk = activeSession?.agentType === 'opencode-sdk';
  const isCodeBuddy = isCodeBuddyProviderId(activeSession?.agentType);
  const isTraeCli = isTraeCliProviderId(activeSession?.agentType);
  const isDoubaoCli = isDoubaoCliProviderId(activeSession?.agentType);
  const isMuseSdk = activeSession?.agentType === 'muse-code-sdk';
  const isClaudeCodeCliSdk = activeSession?.agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE;
  const supportsGenericTransportModelSelect = isCopilot || isCursorHeadless || isDeepseekHarness || isPi || isGrokSdk || isKimiSdk || isHermesAgent || isAgySdk || isOpenCodeSdk || isCodeBuddy || isTraeCli || isDoubaoCli || isMuseSdk || isClaudeCodeCliSdk;
  // Source-of-truth priority for the model picker:
  //   1. `useTransportModels` — live daemon probe via `transport.list_models`
  //      WS round-trip. Works uniformly for main sessions AND sub-sessions
  //      (sub-session SessionInfo records aren't hydrated with
  //      provider-specific availableModels, so we can't rely on activeSession).
  //   2. `activeSession?.{copilot,cursor}AvailableModels` — cached
  //      hydration set by `buildSessionList()` for main sessions (first
  //      paint before the WS probe reply arrives).
  //   3. Provider-specific fallback constants where available.
  const dynamicModelsAgentType = canSharedSessionSend && supportsDynamicTransportModels(activeSession?.agentType)
    ? activeSession!.agentType
    : null;
  const dynamicTransportModels = useTransportModels(
    matchedWs,
    dynamicModelsAgentType,
    activeSession && CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(activeSession.agentType)
      ? activeSession.ccPreset
      : undefined,
    activeSession?.name,
    serverId,
  );
  const sameSdkRefreshProps = {
    canRefreshSameSdkModels: Boolean(dynamicModelsAgentType),
    sameSdkModelsLoading: dynamicTransportModels.loading,
    sameSdkModelsError: dynamicTransportModels.error,
    sameSdkIsAuthenticated: dynamicTransportModels.isAuthenticated,
    onRefreshSameSdkModels: dynamicTransportModels.refresh,
  };
  const legacyCodexModel = loadLegacyCodexModelPreferenceForModelessSession(activeSession, detectedModel);
  const genericTransportModel = resolveEffectiveSessionModel(activeSession, detectedModel, legacyCodexModel) ?? null;
  const genericTransportModelSuggestions: readonly string[] = useMemo(() => {
    if (dynamicTransportModels.models.length > 0) {
      const dynamicModelIds = dynamicTransportModels.models.map((m) => m.id);
      if (isClaudeCodeCliSdk) {
        return genericTransportModel
          ? mergeModelSuggestions([genericTransportModel], dynamicModelIds)
          : dynamicModelIds;
      }
      return isMuseSdk
        ? mergeModelSuggestions(MUSE_SDK_MODEL_SUGGESTIONS, dynamicModelIds)
        : dynamicModelIds;
    }
    if (isClaudeCodeCliSdk) {
      return genericTransportModel ? [genericTransportModel] : CLAUDE_CODE_MODEL_IDS;
    }
    if (isCopilot) {
      const probed = activeSession?.copilotAvailableModels;
      if (probed && probed.length > 0) return probed;
      return COPILOT_SDK_MODEL_SUGGESTIONS;
    }
    if (isCursorHeadless) {
      const probed = activeSession?.cursorAvailableModels;
      if (probed && probed.length > 0) return probed;
      return CURSOR_HEADLESS_MODEL_SUGGESTIONS;
    }
    if (isMuseSdk) {
      return MUSE_SDK_MODEL_SUGGESTIONS;
    }
    if (isAgySdk) {
      return AGY_SDK_MODEL_SUGGESTIONS;
    }
    if (isKimiSdk || isHermesAgent || isGrokSdk || isTraeCli || isDoubaoCli) {
      return dynamicTransportModels.models.map((m) => m.id);
    }
    if (activeSession?.agentType === CODEBUDDY_PROVIDER_IDS.CHINA) {
      return CODEBUDDY_CHINA_MODEL_FALLBACK;
    }
    if (activeSession?.agentType === CODEBUDDY_PROVIDER_IDS.INTERNATIONAL) {
      return CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK;
    }
    return [];
  }, [
    dynamicTransportModels.models,
    isCopilot,
    isCursorHeadless,
    isGrokSdk,
    isKimiSdk,
    isHermesAgent,
    isAgySdk,
    isOpenCodeSdk,
    isCodeBuddy,
    isTraeCli,
    isDoubaoCli,
    isMuseSdk,
    isClaudeCodeCliSdk,
    genericTransportModel,
    activeSession?.agentType,
    activeSession?.copilotAvailableModels,
    activeSession?.cursorAvailableModels,
  ]);
  const displayedCodexModel = activeSession?.agentType === 'codex-sdk'
    ? genericTransportModel
    : (genericTransportModel ?? codexModel);
  const codexModelSuggestions: readonly string[] = useMemo(() => {
    if (activeSession?.ccPreset) {
      const candidates: string[] = [];
      if (displayedCodexModel) candidates.push(displayedCodexModel);
      if (activeSession.requestedModel && !candidates.includes(activeSession.requestedModel)) {
        candidates.push(activeSession.requestedModel);
      }
      if (activeSession.activeModel && !candidates.includes(activeSession.activeModel)) {
        candidates.push(activeSession.activeModel);
      }
      const dynamicIds = dynamicTransportModels.models.map((m) => m.id);
      const probed = activeSession.codexAvailableModels ?? [];
      const merged = mergeModelSuggestions(candidates, [...dynamicIds, ...probed]);
      return merged.length > 0 ? merged : (displayedCodexModel ? [displayedCodexModel] : []);
    }
    if (activeSession?.agentType !== 'codex-sdk') return CODEX_MODELS;
    if (dynamicTransportModels.models.length > 0) {
      return dynamicTransportModels.models.map((m) => m.id);
    }
    if (activeSession?.codexAvailableModels?.length) return activeSession.codexAvailableModels;
    return CODEX_MODELS;
  }, [
    activeSession?.agentType,
    activeSession?.ccPreset,
    activeSession?.requestedModel,
    activeSession?.activeModel,
    activeSession?.codexAvailableModels,
    displayedCodexModel,
    dynamicTransportModels.models,
  ]);
  const claudeSessionModel = activeSession?.agentType === 'claude-code-sdk'
    ? (resolveEffectiveSessionModel(activeSession, detectedModel) ?? null)
    : null;
  const claudePinnedModel = claudeSessionModel && (
    !!activeSession?.ccPreset
    || !normalizeClaudeCodeModelId(claudeSessionModel)
  )
    ? claudeSessionModel
    : null;
  const displayedClaudeModel = claudePinnedModel ?? model;
  const claudeModelSuggestions = useMemo(() => {
    const dynamicIds = dynamicTransportModels.models.map((candidate) => candidate.id);
    if (activeSession?.agentType === 'claude-code-sdk' && activeSession.ccPreset) {
      return mergeModelSuggestions(
        claudePinnedModel ? [claudePinnedModel] : [],
        dynamicIds,
      );
    }
    if (claudePinnedModel) {
      return activeSession?.agentType === 'claude-code-sdk'
        && dynamicTransportModels.hasLiveCatalog
        && dynamicIds.length > 0
        ? mergeModelSuggestions([claudePinnedModel], dynamicIds)
        : [claudePinnedModel];
    }
    return dynamicIds.length > 0 && activeSession?.agentType === 'claude-code-sdk'
      ? mergeModelSuggestions(CLAUDE_CODE_MODEL_IDS, dynamicIds)
      : CLAUDE_CODE_MODEL_IDS;
  }, [activeSession?.agentType, activeSession?.ccPreset, claudePinnedModel, dynamicTransportModels.hasLiveCatalog, dynamicTransportModels.models]);
  const qwenCompatibleApiSession = activeSession?.agentType === 'qwen'
    && (!!activeSession?.ccPreset || activeSession?.qwenAuthType === QWEN_AUTH_TYPES.API_KEY);
  const selectedDynamicModel = useMemo(
    () => dynamicTransportModels.models.find((candidate) => candidate.id === displayedCodexModel || candidate.id === genericTransportModel),
    [displayedCodexModel, genericTransportModel, dynamicTransportModels.models],
  );
  const thinkingLevels = useMemo((): readonly TransportEffortLevel[] => (
    activeSession?.agentType === 'claude-code-sdk'
      ? CLAUDE_SDK_EFFORT_LEVELS
      : activeSession?.agentType === 'codex-sdk'
        ? (selectedDynamicModel?.supportedEffortLevels ?? CODEX_SDK_EFFORT_LEVELS)
        : activeSession?.agentType === 'qwen'
          ? (qwenCompatibleApiSession ? ['high'] : QWEN_EFFORT_LEVELS)
          : activeSession?.agentType === 'copilot-sdk'
            ? COPILOT_SDK_EFFORT_LEVELS
          : activeSession?.agentType === 'muse-code-sdk'
            ? (selectedDynamicModel?.supportedEffortLevels ?? MUSE_SDK_EFFORT_LEVELS)
          : activeSession?.agentType === 'openclaw'
            ? OPENCLAW_THINKING_LEVELS
            : []
  ), [activeSession?.agentType, qwenCompatibleApiSession, selectedDynamicModel?.supportedEffortLevels]);
  const supportsThinking = thinkingLevels.length > 0;
  // Default the pill to a sensible value whenever the agent supports thinking
  // but the session doesn't yet have an `effort` persisted. Prefer 'high' if
  // the agent's level set includes it (true for every current transport type),
  // otherwise pick the last level which is conventionally the strongest.
  const defaultThinkingForAgent: TransportEffortLevel | undefined = supportsThinking
    ? (thinkingLevels.includes('high' as TransportEffortLevel)
        ? 'high'
        : thinkingLevels[thinkingLevels.length - 1])
    : undefined;
  const persistedThinking = activeSession?.effort as TransportEffortLevel | undefined;
  const currentThinking = persistedThinking && thinkingLevels.includes(persistedThinking)
    ? persistedThinking
    : defaultThinkingForAgent;
  const qwenTier = getQwenAuthTier(activeSession?.qwenAuthType);
  const qwenTierLabel = qwenTier === QWEN_AUTH_TIERS.FREE
    ? t('session.qwen_tier_free')
    : qwenTier === QWEN_AUTH_TIERS.PAID
      ? t('session.qwen_tier_paid')
      : qwenTier === QWEN_AUTH_TIERS.BYO
        ? t('session.qwen_tier_byo')
        : t('session.agentType.qwen');
  const qwenChoices = useMemo(() => {
    const known = getKnownQwenModelOptions(activeSession?.qwenAuthType);
    const shouldTrustKnownOnly = qwenTier === QWEN_AUTH_TIERS.FREE || qwenTier === QWEN_AUTH_TIERS.PAID;
    const dynamicIds = shouldTrustKnownOnly
      ? []
      : dynamicTransportModels.models.map((model) => model.id);
    const baseIds = shouldTrustKnownOnly
      ? known.map((model) => model.id)
      : activeSession?.qwenAvailableModels?.length
        ? [...activeSession.qwenAvailableModels]
        : activeSession?.qwenModel
          ? [activeSession.qwenModel]
          : known.map((model) => model.id);
    const ids = [...mergeModelSuggestions(baseIds, dynamicIds)];
    if (detectedModel && !ids.includes(detectedModel)) ids.unshift(detectedModel);
    if (qwenModel && !ids.includes(qwenModel)) ids.unshift(qwenModel);
    return ids.map((id) => ({
      id,
      description: known.find((model) => model.id === id)?.description ?? getKnownQwenModelDescription(id),
    }));
  }, [activeSession?.qwenAuthType, activeSession?.qwenAvailableModels, activeSession?.qwenModel, detectedModel, dynamicTransportModels.models, qwenModel, qwenTier]);
  const availableModelSuggestions: readonly string[] = isClaudeCode
    ? claudeModelSuggestions
    : isCodex
      ? codexModelSuggestions
      : isQwen
        ? qwenChoices.map((choice) => choice.id)
        : supportsGenericTransportModelSelect
          ? genericTransportModelSuggestions
          : [];
  const quickSuggestions = useMemo(() => {
    if (quickSuggestionKind === 'phrase') {
      return getQuickPhraseSuggestions(quickData.data.phrases, quickSuggestionQuery, t);
    }
    if (quickSuggestionKind === 'model') {
      return getModelCommandSuggestions(availableModelSuggestions, quickSuggestionQuery);
    }
    return getSlashCommandSuggestions(
      activeSession?.agentType ?? 'claude-code',
      quickData.data.commands,
      quickSuggestionQuery,
      t,
    );
  }, [
    activeSession?.agentType,
    availableModelSuggestions,
    quickData.data.commands,
    quickData.data.phrases,
    quickSuggestionKind,
    quickSuggestionQuery,
    t,
  ]);
  const skillSuggestions = useMemo(() => {
    if (quickSuggestionKind !== 'skill') return [] as AgentSkillEntry[];
    return filterAgentSkills(agentSkills, quickSuggestionQuery);
  }, [agentSkills, quickSuggestionKind, quickSuggestionQuery]);
  const quickSuggestionPickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (
      quickSuggestionKind === 'phrase'
      && quickSuggestions.length === 0
      && (activeButtonTriggerRef.current?.kind !== 'phrase' || quickData.data.phrases.length === 0)
    ) {
      closeQuickSuggestions();
    }
  }, [closeQuickSuggestions, quickData.data.phrases.length, quickSuggestionKind, quickSuggestions.length]);
  const {
    activeIndex: activeQuickSuggestionIndex,
    handleNavigationKey: handleQuickSuggestionNavigationKey,
  } = useListboxNavigation({
    activeIndex: quickSuggestionHighlightIdx,
    containerRef: quickSuggestionPickerRef,
    itemCount: quickSuggestionKind === 'skill' ? skillSuggestions.length : quickSuggestions.length,
    open: quickSuggestionKind !== null,
    setActiveIndex: setQuickSuggestionHighlightIdx,
  });
  const { allCombos } = useP2pCustomCombos();
  const comboMenuItems = useMemo(
    () => [...allCombos.presets.map((combo) => combo.key), ...allCombos.custom],
    [allCombos],
  );

  const comboSkipPref = usePref<boolean>(PREF_KEY_P2P_COMBO_CONFIRM_SKIP, { parse: parseBooleanish });
  useEffect(() => {
    if (comboSkipPref.value === true) setSkipComboSendConfirm(true);
  }, [comboSkipPref.value]);

  const autoDictatePref = usePref<boolean>(PREF_KEY_AUTO_DICTATE_ON_FOCUS, { parse: parseBooleanish });
  const autoDictatePrefRef = useRef(autoDictatePref);
  autoDictatePrefRef.current = autoDictatePref;
  const autoDictateEnabled = autoDictatePref.value === true;
  const [autoDictatePromptVisible, setAutoDictatePromptVisible] = useState(false);

  useEffect(() => {
    onQuickOpenChange?.(quickOpen);
    return () => onQuickOpenChange?.(false);
  }, [onQuickOpenChange, quickOpen]);

  const overlayOpen = quickOpen
    || menuOpen
    || modelOpen
    || autoOpen
    || thinkingOpen
    || atPickerOpen
    || targetMachineOpen
    || p2pOpen
    || p2pConfigOpen
    || openSpecOpen
    || cloneDialogOpen
    || openSpecAuditMenu !== null
    || openSpecProposeMenuOpen
    || !!openSpecFolderPath
    || voiceOpen
    || !!mobileFileBrowserOpen;

  useEffect(() => {
    onOverlayOpenChange?.(overlayOpen);
    return () => onOverlayOpenChange?.(false);
  }, [mobileFileBrowserOpen, onOverlayOpenChange, overlayOpen]);

  useEffect(() => {
    setQueuedHintExpanded(!readTransportQueueHidden(serverId, activeSession?.name));
  }, [activeSession?.name, serverId]);

  useEffect(() => {
    if (!editingQueuedMessageId) return;
    if (!queuedTransportEntries.some((entry) => entry.clientMessageId === editingQueuedMessageId)) {
      setEditingQueuedMessageId(null);
    }
  }, [editingQueuedMessageId, queuedTransportEntries]);

  const incomingQueuedTransportEntriesKey = useMemo(
    () => JSON.stringify(incomingQueuedTransportEntries),
    [incomingQueuedTransportEntries],
  );
  const lastIncomingQueuedTransportEntriesKeyRef = useRef(incomingQueuedTransportEntriesKey);
  const lastIncomingQueuedTransportEntriesCountRef = useRef(incomingQueuedTransportEntries.length);
  const lastIncomingQueuedTransportEntryIdsRef = useRef(new Set(incomingQueuedTransportEntries.map((entry) => entry.clientMessageId)));
  const lastIncomingQueuedTransportVersionRef = useRef(incomingQueuedTransportVersion);
  useEffect(() => {
    if (effectiveRuntimeType !== 'transport') {
      setOptimisticQueuedEntries(null);
      lastIncomingQueuedTransportEntriesKeyRef.current = incomingQueuedTransportEntriesKey;
      lastIncomingQueuedTransportEntriesCountRef.current = incomingQueuedTransportEntries.length;
      lastIncomingQueuedTransportEntryIdsRef.current = new Set(incomingQueuedTransportEntries.map((entry) => entry.clientMessageId));
      lastIncomingQueuedTransportVersionRef.current = incomingQueuedTransportVersion;
      return;
    }
    const previousIds = lastIncomingQueuedTransportEntryIdsRef.current;
    const previousCount = lastIncomingQueuedTransportEntriesCountRef.current;
    const previousVersion = lastIncomingQueuedTransportVersionRef.current;
    const incomingChanged = lastIncomingQueuedTransportEntriesKeyRef.current !== incomingQueuedTransportEntriesKey;
    const versionChanged = previousVersion !== incomingQueuedTransportVersion;
    const emptySnapshotAdvanced = incomingQueuedTransportEntries.length === 0
      && incomingQueuedTransportVersion !== undefined
      && versionChanged
      && (
        previousVersion === undefined
          ? incomingQueuedTransportVersion > 0
          : incomingQueuedTransportVersion === 0 || incomingQueuedTransportVersion >= previousVersion
      );
    const scopedOutboxWs = resolveMatchedReconnectWs(ws, serverId, externalRelayOriginProp);
    const outboxScopeFor = (targetSessionName: string) => ({
      externalRelayOrigin: externalRelayOriginProp,
      accountUserId: resolveScopedAccountUserId(ws, serverId, externalRelayOriginProp),
      serverId,
      sessionName: targetSessionName,
    });
    if (incomingChanged && incomingQueuedTransportEntries.length > 0) {
      const incomingIds = new Set(incomingQueuedTransportEntries.map((entry) => entry.clientMessageId));
      if (activeSession?.name) {
        const sc = outboxScopeFor(activeSession.name);
        for (const id of incomingIds) settleReconnectOutboxEntry(sc, id, scopedOutboxWs);
      }
      setOptimisticQueuedEntries((prev) => {
        if (!prev) return null;
        const remaining = prev.filter((entry) => !incomingIds.has(entry.clientMessageId));
        if (remaining.length === prev.length) return prev;
        return remaining.length > 0 ? remaining : null;
      });
    } else if ((incomingChanged && previousCount > 0 && incomingQueuedTransportEntries.length === 0) || emptySnapshotAdvanced) {
      const sc = activeSession?.name ? outboxScopeFor(activeSession.name) : null;
      if (sc && connected && scopedOutboxWs?.connected !== false) {
        settleAwaitingLiveQueuedEntriesForScope(sc, scopedOutboxWs);
      }
      setOptimisticQueuedEntries((prev) => {
        if (!prev) return null;
        const keep = (id: string) => Boolean(sc && hasReconnectOutboxEntry(sc, id, scopedOutboxWs));
        const remaining = emptySnapshotAdvanced
          ? prev.filter((entry) => keep(entry.clientMessageId))
          : prev.filter((entry) => !previousIds.has(entry.clientMessageId) || keep(entry.clientMessageId));
        if (remaining.length === prev.length) return prev;
        return remaining.length > 0 ? remaining : null;
      });
    }
    if (incomingQueuedTransportEntries.length === 0 && incomingQueuedTransportVersion !== undefined) {
      const sc = activeSession?.name ? outboxScopeFor(activeSession.name) : null;
      if (sc && connected && scopedOutboxWs?.connected !== false && emptySnapshotAdvanced) {
        settleAwaitingLiveQueuedEntriesForScope(sc, scopedOutboxWs);
      }
      setOptimisticQueuedEntries((prev) => {
        if (!prev) return null;
        const emptySnapshot = lastRealtimeEmptyQueueSnapshotRef.current;
        const remaining = prev.filter((entry) => (
          Boolean(sc && hasReconnectOutboxEntry(sc, entry.clientMessageId, scopedOutboxWs))
          || entry.queuedAfterVersion === undefined
          || incomingQueuedTransportVersion < entry.queuedAfterVersion
          || (
            incomingQueuedTransportVersion === entry.queuedAfterVersion
            && (
              !emptySnapshot
              || emptySnapshot.sessionName !== activeSession?.name
              || emptySnapshot.version !== incomingQueuedTransportVersion
              || entry.queuedAtMs === undefined
              || entry.queuedAtMs > emptySnapshot.observedAtMs
            )
          )
        ));
        if (remaining.length === prev.length) return prev;
        return remaining.length > 0 ? remaining : null;
      });
    }
    lastIncomingQueuedTransportEntriesKeyRef.current = incomingQueuedTransportEntriesKey;
    lastIncomingQueuedTransportEntriesCountRef.current = incomingQueuedTransportEntries.length;
    lastIncomingQueuedTransportEntryIdsRef.current = new Set(incomingQueuedTransportEntries.map((entry) => entry.clientMessageId));
    lastIncomingQueuedTransportVersionRef.current = incomingQueuedTransportVersion;
  }, [activeSession?.name, effectiveRuntimeType, incomingQueuedTransportEntries.length, incomingQueuedTransportEntriesKey, incomingQueuedTransportVersion, optimisticQueuedEntries]);

  // Keep the queue listener mounted for the lifetime of the session. Timeline
  // bursts update `activeSession` in the parent before every consumer has seen
  // the same burst; depending on the whole object here used to tear this
  // listener down between an authoritative empty queue snapshot and the
  // following `user.message`. The chat timeline (a separate listener) advanced,
  // while this queue card stayed stale until the sub-session window remounted.
  // Read mutable queue/session metadata through a ref so ordinary state merges
  // never create a live-delivery gap.
  const realtimeQueueStateRef = useRef({
    activeSession,
    incomingQueuedTransportEntries,
    incomingQueuedTransportVersion,
  });
  realtimeQueueStateRef.current = {
    activeSession,
    incomingQueuedTransportEntries,
    incomingQueuedTransportVersion,
  };

  useEffect(() => {
    const sessionName = activeSession?.name;
    if (!ws || !sessionName) return;
    const handleRealtimeQueueMessage = (msg: ServerMessage) => {
      if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
      const applyRealtimeQueueSnapshot = (payload: Record<string, unknown>, snapshotSessionName: string): boolean => {
        if (snapshotSessionName !== sessionName || !hasTransportPendingSyncSnapshot(payload)) return false;
        const current = realtimeQueueStateRef.current;
        const currentSession = current.activeSession;
        if (!currentSession || currentSession.name !== sessionName) return false;
        const patch = buildTransportPendingSyncPatch({
          transportPendingMessageEntries: current.incomingQueuedTransportEntries,
          transportPendingMessageVersion: current.incomingQueuedTransportVersion,
          queueEpoch: currentSession.queueEpoch,
          queueAuthorityId: currentSession.queueAuthorityId,
          failedMessageEntries: currentSession.failedMessageEntries,
          transportPendingSettledMessageIds: currentSession.transportPendingSettledMessageIds,
        }, payload, snapshotSessionName);
        if (Object.keys(patch).length === 0) return false;
        const pendingEntries = (patch.transportPendingMessageEntries ?? []).map((entry) => ({
          ...entry,
          status: 'queued' as const,
        }));
        const failedEntries = (patch.failedMessageEntries ?? []).map((entry) => ({
          ...entry,
          status: 'failed' as const,
        }));
        const queueReconcilesCommandId = typeof payload.queueReconcilesCommandId === 'string'
          ? payload.queueReconcilesCommandId.trim()
          : '';
        if (
          queueReconcilesCommandId
          && queuedMutationRollbackRef.current.get(queueReconcilesCommandId)?.type === 'append'
        ) {
          reconciledMissingAppendCommandIdsRef.current.add(queueReconcilesCommandId);
        }
        setRealtimeQueueOverride({
          sessionName: snapshotSessionName,
          pendingEntries,
          failedEntries,
          version: patch.transportPendingMessageVersion,
        });
        // Several authoritative frames can arrive in one websocket burst,
        // before React commits the state update above. Advance the mutable
        // reducer baseline synchronously so an older session_list/subsession
        // frame in that same burst cannot overwrite this snapshot and revive a
        // retired Retry card.
        realtimeQueueStateRef.current = {
          activeSession: {
            ...currentSession,
            queueEpoch: patch.queueEpoch,
            queueAuthorityId: patch.queueAuthorityId,
            transportPendingMessageVersion: patch.transportPendingMessageVersion,
            transportPendingMessageEntries: patch.transportPendingMessageEntries,
            failedMessageEntries: patch.failedMessageEntries,
          },
          incomingQueuedTransportEntries: [...pendingEntries, ...failedEntries],
          incomingQueuedTransportVersion: patch.transportPendingMessageVersion,
        };
        // Once an authoritative snapshot no longer contains an optimistically
        // removed id, its deletion is fully reconciled and the tombstone can be
        // discarded. Keep tombstones that are still present in a stale/equal
        // snapshot so those cards cannot flash back into the UI.
        const authoritativeIds = new Set(
          [...pendingEntries, ...failedEntries].map((entry) => entry.clientMessageId),
        );
        setOptimisticallyRemovedQueuedIds((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set([...prev].filter((id) => authoritativeIds.has(id)));
          return next.size === prev.size ? prev : next;
        });
        const scopedRtWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
        const rtScope = {
          externalRelayOrigin: normalizedPropRelayOrigin,
          accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
          serverId,
          sessionName: snapshotSessionName,
        };
        if (pendingEntries.length === 0) {
          lastRealtimeEmptyQueueSnapshotRef.current = {
            sessionName: snapshotSessionName,
            version: patch.transportPendingMessageVersion,
            observedAtMs: Date.now(),
          };
          if (connected && scopedRtWs?.connected !== false) {
            settleAwaitingLiveQueuedEntriesForScope(rtScope, scopedRtWs);
          }
          setOptimisticQueuedEntries((prev) => {
            if (!prev) return null;
            const remaining = prev.filter((entry) => hasReconnectOutboxEntry(rtScope, entry.clientMessageId, scopedRtWs));
            return remaining.length > 0 ? remaining : null;
          });
        } else {
          lastRealtimeEmptyQueueSnapshotRef.current = null;
          for (const entry of pendingEntries) settleReconnectOutboxEntry(rtScope, entry.clientMessageId, scopedRtWs);
        }
        acceptedQueueSnapshotSeqRef.current += 1;
        return true;
      };
      const removeLocalQueuedEntry = (commandId: string, text?: string) => {
        void text;
        if (!commandId) return;
        setOptimisticQueuedEntries((prev) => {
          if (!prev) return prev;
          const next = prev.filter((entry) => entry.clientMessageId !== commandId);
          if (next.length === prev.length) return prev;
          return next.length > 0 ? next : null;
        });
      };
      const markLocalQueuedEntry = (commandId: string, status: LocalQueuedTransportEntry['status']) => {
        if (!commandId) return;
        setOptimisticQueuedEntries((prev) => {
          if (!prev) return prev;
          let changed = false;
          const next = prev.map((entry) => {
            if (entry.clientMessageId !== commandId || entry.status === status) return entry;
            changed = true;
            return { ...entry, status };
          });
          return changed ? next : prev;
        });
      };
      const rememberSettledQueuedId = (commandId: string) => {
        if (!commandId) return;
        optimisticQueuedPayloadsByIdRef.current.delete(commandId);
        const scopedRtWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
        settleReconnectOutboxEntry({
          externalRelayOrigin: normalizedPropRelayOrigin,
          accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
          serverId,
          sessionName,
        }, commandId, scopedRtWs);
        setSettledQueuedIds((prev) => {
          if (prev.has(commandId)) return prev;
          const ids = [...prev, commandId];
          return new Set(ids.length > 500 ? ids.slice(-500) : ids);
        });
      };

      if (msg.type === 'session_list') {
        const session = msg.sessions.find((item) => item.name === sessionName);
        if (session) applyRealtimeQueueSnapshot(session as Record<string, unknown>, sessionName);
        return;
      }
      const applySubsessionPayload = (payload: Record<string, unknown>) => {
        const snapshotSessionName = typeof payload.sessionName === 'string'
          ? payload.sessionName
          : typeof payload.id === 'string'
            ? `deck_sub_${payload.id}`
            : '';
        if (snapshotSessionName !== sessionName) return;
        applyRealtimeQueueSnapshot(payload, snapshotSessionName);
      };
      if (msg.type === 'subsession.sync' || msg.type === 'subsession.created') {
        applySubsessionPayload(msg as unknown as Record<string, unknown>);
        return;
      }
      if (msg.type === SUBSESSION_CREATED_BATCH_MSG) {
        if (Array.isArray(msg.items)) {
          for (const item of msg.items) {
            if (item && typeof item === 'object') {
              applySubsessionPayload(item as unknown as Record<string, unknown>);
            }
          }
        }
        return;
      }
      if (msg.type === 'command.ack') {
        if (msg.session && msg.session !== sessionName) return;
        const stopPending = pendingStopQueueRef.current;
        if (stopPending?.commandId === msg.commandId) {
          clearTimeout(stopPending.timer);
          pendingStopQueueRef.current = null;
          const stopOutcome = (msg as unknown as Record<string, unknown>)[TRANSPORT_STOP_QUEUE_FIELDS.OUTCOME];
          if (msg.status === 'accepted' && stopOutcome === TRANSPORT_STOP_QUEUE_OUTCOMES.APPENDED) {
            showAppendSuccessNotice(queueTranslationRef.current('session.stop_appended_queue'));
          } else if (msg.status === 'accepted' && stopOutcome === TRANSPORT_STOP_QUEUE_OUTCOMES.STOPPED_AND_DISPATCHED) {
            showAppendSuccessNotice(queueTranslationRef.current('session.stop_queue_stopped'));
          } else if (stopOutcome !== TRANSPORT_STOP_QUEUE_OUTCOMES.ALREADY_DELIVERED) {
            // Old peers may acknowledge the real Stop receipt without a queue
            // outcome. Never invent a native-append success from that receipt.
            showSendWarning(msg.error || queueTranslationRef.current('session.stop_queue_unconfirmed'));
          }
        }
        const rollback = queuedMutationRollbackRef.current.get(msg.commandId);
        // Authority BEFORE rollback. The daemon also broadcasts this snapshot on
        // a timeline session.state for other subscribers, but that frame is
        // best-effort: when it was the only carrier, losing it meant the append
        // rollback restored a card the canonical queue no longer had, and the
        // next click answered "Queued message not found" again. The ack is the
        // reliable, replayable frame, so the snapshot it carries is applied here
        // first and the rollback then runs against post-reconciliation state.
        //
        // `applyRealtimeQueueSnapshot` is the SAME gate the timeline path uses:
        // it returns false for a foreign session, a payload with no snapshot, or
        // any epoch/authority/stale-version violation, so a rejected snapshot
        // can never clear a still-valid card.
        const ackReconcilesCommandId = typeof msg.queueReconcilesCommandId === 'string'
          ? msg.queueReconcilesCommandId.trim()
          : '';
        if (applyRealtimeQueueSnapshot(msg as unknown as Record<string, unknown>, sessionName)
          && ackReconcilesCommandId
          && queuedMutationRollbackRef.current.get(ackReconcilesCommandId)?.type === 'append') {
          reconciledMissingAppendCommandIdsRef.current.add(ackReconcilesCommandId);
          // The optimistic post-append array is obsolete the moment the queue
          // authority answers, and an EMPTY one hard-overrides the snapshot
          // rather than merging with it, so leaving it in place hid a survivor
          // the authority still listed. Dropping it lets the snapshot alone
          // decide: the missing card stays gone, the real one stays visible.
          setOptimisticQueuedEntries(null);
        }
        if (msg.status === 'error' || msg.status === 'conflict') {
          if (rollback) {
            if (rollback.type === 'undo') {
              setOptimisticallyRemovedQueuedIds((prev) => {
                if (!prev.has(rollback.entry.clientMessageId)) return prev;
                const next = new Set(prev);
                next.delete(rollback.entry.clientMessageId);
                return next;
              });
            } else if (rollback.type === 'append') {
              const rollbackIds = new Set(rollback.entries.map((entry) => entry.clientMessageId));
              setOptimisticallyRemovedQueuedIds((prev) => {
                if (![...rollbackIds].some((id) => prev.has(id))) return prev;
                const next = new Set(prev);
                for (const id of rollbackIds) next.delete(id);
                return next;
              });
              // Rollback restores the PRE-CLICK queue, which is only the right
              // answer while the click is still the newest thing that happened.
              // Two ways it stops being that:
              //
              //  - this ack carried a snapshot that reconciled this exact
              //    commandId (marked above), or
              //  - any authoritative snapshot was accepted AFTER the click,
              //    carrying no queueReconcilesCommandId of its own.
              //
              // The second case is how a ghost came back: click at v7, an
              // ordinary v9 snapshot retires the ghost, then a delayed/replayed
              // not-found ack arrives at v8. The ack snapshot is correctly
              // rejected as stale -- so it is NOT reconciliation -- and the
              // rollback then reinstated the v7 ghost over v9 and stamped it
              // with v9's version, which made it look authoritative.
              //
              // Comparing against the authority captured at click time settles
              // it without trusting the late ack's own version. A normal
              // provider error with no newer authority still rolls back.
              // Supersession is scoped to the ABSENT case, and deliberately so.
              //
              // A newer authoritative snapshot may legitimately omit a selected
              // row merely because this append reserved it. When admission then
              // fails for a provider reason, that row still exists and rollback
              // must put it back ahead of whatever arrived meanwhile -- an
              // existing contract, pinned by the ordering test above. So
              // "authority answered since the click" cannot supersede on its own.
              //
              // `queueReconcilesCommandId` is the discriminator: the daemon
              // attaches it only on the not_found branch, i.e. only when it has
              // established the selected rows are ABSENT, never for a provider
              // error. Combined with an accepted post-click snapshot it says
              // exactly what is needed -- the rows are gone AND newer truth is
              // already on screen -- so the pre-click queue must not return.
              //
              // Only the DECLARATION is taken from the ack here, never its queue
              // contents: a delayed or replayed not-found ack can be stale (its
              // own snapshot rightly rejected), yet it remains truthful about a
              // commandId this client issued. The displayed queue still comes
              // from the snapshot that was actually accepted.
              const appendSuperseded = reconciledMissingAppendCommandIdsRef.current.delete(msg.commandId)
                || (ackReconcilesCommandId === msg.commandId
                  && acceptedQueueSnapshotSeqRef.current > rollback.acceptedSnapshotSeq);
              if (appendSuperseded) {
                // The optimistic post-append array is obsolete, and an EMPTY one
                // hard-overrides the authoritative snapshot instead of merging
                // with it, which would hide a survivor the authority still lists.
                setOptimisticQueuedEntries(null);
              }
              if (!appendSuperseded) {
                // The queue row was moved into the timeline optimistically when
                // the user clicked Append. A genuine provider rejection returns
                // it to the queue, so remove that pending timeline projection in
                // the same reconciliation turn instead of showing it twice. A
                // not-found result superseded by newer authority keeps the row:
                // it may already be delivered and the exact echo/backfill owns
                // its final reconciliation.
                for (const entry of rollback.entries) {
                  onRemoveOptimisticMessage?.(entry.clientMessageId);
                }
                const rollbackQueueIds = new Set(rollback.queue.map((entry) => entry.clientMessageId));
                const restoreAppendQueue = (source: LocalQueuedTransportEntry[]) => [
                  ...rollback.queue,
                  ...source.filter((entry) => !rollbackQueueIds.has(entry.clientMessageId)),
                ];
                const currentQueue = realtimeQueueStateRef.current;
                const restored = restoreAppendQueue(currentQueue.incomingQueuedTransportEntries);
                // Keep the incoming/base order aligned with the optimistic
                // rollback. Merely returning an ordered optimistic array is not
                // enough: the merge map preserves the prior authoritative
                // insertion order for ids that exist in both arrays.
                setRealtimeQueueOverride({
                  sessionName,
                  pendingEntries: restored.filter((entry) => entry.status !== 'failed'),
                  failedEntries: restored.filter((entry) => entry.status === 'failed'),
                  version: currentQueue.incomingQueuedTransportVersion,
                });
                setOptimisticQueuedEntries((prev) => restoreAppendQueue(
                  prev ?? currentQueue.incomingQueuedTransportEntries,
                ));
              }
            }
            if (rollback.type !== 'append') {
              setOptimisticQueuedEntries((prev) => {
                const source = prev ?? realtimeQueueStateRef.current.incomingQueuedTransportEntries;
                if (rollback.type === 'edit') {
                  return source.map((entry) => (
                    entry.clientMessageId === rollback.entry.clientMessageId ? rollback.entry : entry
                  ));
                }
                const sourceIds = new Set(source.map((entry) => entry.clientMessageId));
                return sourceIds.has(rollback.entry.clientMessageId) ? source : [...source, rollback.entry];
              });
            }
            if (rollback.type === 'append') {
              showSendWarning(msg.error || transportQueueAppendFailedLabel);
            }
            queuedMutationRollbackRef.current.delete(msg.commandId);
          } else {
            const scopedRtWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
            const ackScope = {
              externalRelayOrigin: normalizedPropRelayOrigin,
              accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
              serverId,
              sessionName,
            };
            if (
              msg.status === 'error'
              && msg.error === 'duplicate_command_id'
              && shouldTreatDuplicateAckAsAccepted(ackScope, msg.commandId, scopedRtWs)
            ) {
              settleReconnectOutboxEntry(ackScope, msg.commandId, scopedRtWs, 'duplicate_retried');
              markLocalQueuedEntry(msg.commandId, 'queued');
            } else {
              markLocalQueuedEntry(msg.commandId, 'failed');
            }
          }
        } else {
          reconciledMissingAppendCommandIdsRef.current.delete(msg.commandId);
          failedQueuedCommandIdsRef.current.delete(msg.commandId);
          if (rollback) queuedMutationRollbackRef.current.delete(msg.commandId);
          markLocalQueuedEntry(msg.commandId, 'queued');
        }
        return;
      }
      if (msg.type === MSG_COMMAND_FAILED) {
        if (msg.session && msg.session !== sessionName) return;
        const scopedRtWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
        const failScope = {
          externalRelayOrigin: normalizedPropRelayOrigin,
          accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
          serverId,
          sessionName,
        };
        if (isRetryableCommandFailedReason(msg.reason, (msg as { retryable?: unknown }).retryable)) {
          const savedPayload = optimisticQueuedPayloadsByIdRef.current.get(msg.commandId);
          const matchingLocal = optimisticQueuedEntriesRef.current?.find((e) => e.clientMessageId === msg.commandId);
          if (savedPayload || matchingLocal) {
            enqueueReconnectOutboxEntry({
              scope: failScope,
              commandId: msg.commandId,
              text: savedPayload?.text ?? matchingLocal!.text,
              extra: savedPayload?.extra ?? { deliveryMode: SESSION_SEND_DELIVERY_MODES.QUEUE },
              ...(savedPayload?.uiLocale ? { uiLocale: savedPayload.uiLocale } : {}),
              ...(savedPayload?.attachments ? { attachments: savedPayload.attachments } : {}),
              transportQueuedMode: true,
              queuedAfterVersion: savedPayload?.queuedAfterVersion ?? matchingLocal?.queuedAfterVersion,
              queuedAtMs: savedPayload?.queuedAtMs ?? matchingLocal?.queuedAtMs,
              ws: scopedRtWs,
            });
          }
          markReconnectOutboxEntryRetryable(failScope, msg.commandId, undefined, scopedRtWs);
          return;
        }
        optimisticQueuedPayloadsByIdRef.current.delete(msg.commandId);
        settleReconnectOutboxEntry(failScope, msg.commandId, scopedRtWs);
        markLocalQueuedEntry(msg.commandId, 'failed');
        return;
      }
      const maybeQueueDelivery = msg as unknown as {
        type?: string;
        sessionName?: string;
        clientMessageId?: string;
      };
      if (maybeQueueDelivery.type === TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE) {
        // The wire validator requires sessionName on delivery facts — a frame
        // without one is malformed and must NOT default to clearing the active
        // session's optimistic entries.
        if (!maybeQueueDelivery.sessionName || maybeQueueDelivery.sessionName !== sessionName) return;
        const clientMessageId = typeof maybeQueueDelivery.clientMessageId === 'string'
          ? maybeQueueDelivery.clientMessageId.trim()
          : '';
        removeLocalQueuedEntry(clientMessageId);
        rememberSettledQueuedId(clientMessageId);
        return;
      }
      if (msg.type !== 'timeline.event') return;
      const event = msg.event;
      if (event.sessionId !== sessionName) return;
      if (event.type === 'user.message') {
        const clientMessageId = typeof event.payload.clientMessageId === 'string' ? event.payload.clientMessageId : '';
        const commandId = typeof event.payload.commandId === 'string' ? event.payload.commandId : '';
        const deliveredText = typeof event.payload.text === 'string' ? event.payload.text : undefined;
        // Settle/remove by BOTH ids. Queue entries — the authoritative snapshot
        // AND the realtime override — are keyed by clientMessageId, but the
        // recovery/resend drain path emits a user.message carrying BOTH commandId
        // and clientMessageId where commandId != clientMessageId. Settling only
        // commandId (the old behavior) missed the clientMessageId-keyed entries,
        // so a message that had already drained into the timeline stayed in the
        // queue card until the window remounted — the '不切窗口不清空' regression
        // once stale turns began draining via the recovery path.
        const idsToSettle = [clientMessageId, commandId].filter((v): v is string => !!v);
        for (const id of idsToSettle) {
          removeLocalQueuedEntry(id, deliveredText);
          rememberSettledQueuedId(id);
        }
      } else if (event.type === TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE) {
        const payload = event.payload as Record<string, unknown>;
        const clientMessageId = typeof payload.clientMessageId === 'string' ? payload.clientMessageId.trim() : '';
        removeLocalQueuedEntry(clientMessageId);
        rememberSettledQueuedId(clientMessageId);
      } else if (event.type === 'session.state') {
        const payload = event.payload as Record<string, unknown>;
        const hasPendingSnapshot = applyRealtimeQueueSnapshot(payload, sessionName);
        const queuedEntries = normalizeTransportPendingEntries(
          payload.pendingMessageEntries,
          undefined,
          sessionName,
          { hasEntriesField: Object.prototype.hasOwnProperty.call(payload, 'pendingMessageEntries') },
        );
        if (queuedEntries.length === 0) {
          if (hasPendingSnapshot) {
            const scopedRtWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
            const stateScope = {
              externalRelayOrigin: normalizedPropRelayOrigin,
              accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
              serverId,
              sessionName,
            };
            setOptimisticQueuedEntries((prev) => {
              if (!prev) return null;
              const remaining = prev.filter((entry) => hasReconnectOutboxEntry(stateScope, entry.clientMessageId, scopedRtWs));
              return remaining.length > 0 ? remaining : null;
            });
          }
          return;
        }
        const queuedIds = new Set(queuedEntries.map((entry) => entry.clientMessageId));
        setOptimisticQueuedEntries((prev) => {
          if (!prev) return prev;
          const next = prev.filter((entry) => !queuedIds.has(entry.clientMessageId));
          return next.length > 0 ? next : null;
        });
      }
    };
    return ws.onMessage(handleRealtimeQueueMessage);
  }, [activeSession?.name, normalizedPropRelayOrigin, onRemoveOptimisticMessage, serverId, showAppendSuccessNotice, showSendWarning, transportQueueAppendFailedLabel, ws]);

  // Reset P2P mode, delegation target, and pending combo confirmation across server/session context changes
  useEffect(() => { setP2pMode('solo'); setP2pOpen(false); }, [mountedSkillsContextKey]);
  useEffect(() => { setCloneDialogOpen(false); }, [mountedSkillsContextKey]);
  useEffect(() => {
    setPendingDelegateTarget(null);
    pendingComboSendConfirmRef.current = null;
    setPendingComboSendConfirm(null);
    setRememberComboSendChoice(false);
  }, [mountedSkillsContextKey]);
  useEffect(() => () => clearOpenSpecRequestTimer(), [clearOpenSpecRequestTimer]);
  useEffect(() => {
    clearOpenSpecRequestTimer();
    setOpenSpecOpen(false);
    setOpenSpecChanges([]);
    setOpenSpecError(null);
    setOpenSpecLoading(false);
    setOpenSpecAuditMenu(null);
    setOpenSpecProposeMenuOpen(false);
    setOpenSpecExpandedChange(null);
    setOpenSpecFolderPath(null);
    setOpenSpecAutoLauncherChange(null);
    openSpecRequestIdRef.current = null;
    openSpecTaskStatsRequestIdRef.current = null;
  }, [activeSession?.projectDir, clearOpenSpecRequestTimer]);

  // Close menus as soon as the pointer starts outside. On Android Chrome, waiting
  // for the synthesized click can leave a model dropdown in front of the next
  // sub-session tap after the viewport/layout shifts.
  useEffect(() => {
    if (!menuOpen && !modelOpen && !autoOpen && !p2pOpen && !thinkingOpen && !openSpecOpen && !targetMachineOpen) return;
    const handleOutsidePointer = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return;
      if (menuOpen && menuRef.current && !menuRef.current.contains(target)) {
        setMenuOpen(false);
        setConfirm(null);
        setConfirmLevel(0);
      }
      if (
        modelOpen
        && modelRef.current
        && !modelRef.current.contains(target)
        && !modelDropdownRef.current?.contains(target)
      ) {
        setModelOpen(false);
      }
      if (autoOpen && autoRef.current && !autoRef.current.contains(target)) {
        setAutoOpen(false);
      }
      if (thinkingOpen && thinkingRef.current && !thinkingRef.current.contains(target)) {
        setThinkingOpen(false);
      }
      if (
        p2pOpen
        && p2pRef.current
        && !p2pRef.current.contains(target)
        && !p2pDropdownRef.current?.contains(target)
      ) {
        setP2pOpen(false);
      }
      if (
        openSpecOpen
        && openSpecRef.current
        && !openSpecRef.current.contains(target)
        && !openSpecDropdownRef.current?.contains(target)
        && !openSpecSubmenuRef.current?.contains(target)
      ) {
        setOpenSpecOpen(false);
        cancelOpenSpecAutoDispatch();
        setOpenSpecAuditMenu(null);
        setOpenSpecProposeMenuOpen(false);
        setOpenSpecExecuteMenu(null);
        setOpenSpecAutoLauncherChange(null);
      }
      if (
        targetMachineOpen
        && targetMachineRef.current
        && !targetMachineRef.current.contains(target)
        && !targetMachineDropdownRef.current?.contains(target)
      ) {
        setTargetMachineOpen(false);
      }
    };
    const handlePointerDown = (e: PointerEvent) => handleOutsidePointer(e.target);
    const handleTouchStart = (e: TouchEvent) => handleOutsidePointer(e.target);
    const handleMouseDown = (e: MouseEvent) => handleOutsidePointer(e.target);
    const pointerOptions = { capture: true } as AddEventListenerOptions;
    const touchOptions = { capture: true, passive: true } as AddEventListenerOptions;
    document.addEventListener('pointerdown', handlePointerDown, pointerOptions);
    document.addEventListener('touchstart', handleTouchStart, touchOptions);
    document.addEventListener('mousedown', handleMouseDown, pointerOptions);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, pointerOptions);
      document.removeEventListener('touchstart', handleTouchStart, touchOptions);
      document.removeEventListener('mousedown', handleMouseDown, pointerOptions);
    };
  }, [autoOpen, menuOpen, modelOpen, openSpecOpen, p2pOpen, targetMachineOpen, thinkingOpen]);

  const updateTargetMachineDropdownPosition = useCallback(() => {
    const anchor = targetMachineButtonRef.current;
    if (!anchor || typeof window === 'undefined') return;
    setTargetMachineDropdownStyle(
      computeTargetMachineDropdownStyle(
        anchor.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
      ),
    );
  }, []);

  useLayoutEffect(() => {
    if (!targetMachineOpen) return;
    updateTargetMachineDropdownPosition();
  }, [targetMachineOpen, updateTargetMachineDropdownPosition]);

  useEffect(() => {
    if (!targetMachineOpen || typeof window === 'undefined') return;
    const onResizeOrScroll = () => updateTargetMachineDropdownPosition();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setTargetMachineOpen(false);
      targetMachineButtonRef.current?.focus();
    };
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [targetMachineOpen, updateTargetMachineDropdownPosition]);

  const quickAutoModeClass = quickSupervisionMode === SUPERVISION_MODE.SUPERVISED
    ? 'shortcut-btn-auto-supervised shortcut-btn-auto-active'
    : quickSupervisionMode === SUPERVISION_MODE.SUPERVISED_AUDIT
      ? 'shortcut-btn-auto-audit shortcut-btn-auto-active'
      : 'shortcut-btn-auto-off';
  const quickSupervisionLabel = quickSupervisionMode === SUPERVISION_MODE.SUPERVISED
    ? t('session.supervision.mode.supervised')
    : quickSupervisionMode === SUPERVISION_MODE.SUPERVISED_AUDIT
      ? t('session.supervision.quickAuditLabel')
      : t('session.supervision.quickLabel');

  const applyPersistedSupervisionForSession = useCallback((
    sessionKey: string,
    transportConfig: Record<string, unknown> | null,
  ) => {
    setLocalTransportConfigForKey(sessionKey, transportConfig);
    if (currentSupervisionKeyRef.current === sessionKey) {
      onTransportConfigSavedRef.current?.(transportConfig);
    }
  }, [setLocalTransportConfigForKey]);

  const handleQuickSupervisionModeSelect = useCallback(async (nextMode: SupervisionMode) => {
    if (!activeSession || !serverId || !canQuickControlSupervision) return;
    const targetServerId = serverId;
    const targetSessionName = activeSession.name;
    const targetKey = `${targetServerId}::${targetSessionName}`;

    const openSettingsForMode = () => {
      setAutoOpen(false);
      onSettings?.({
        surface: 'supervision',
        ...(nextMode === SUPERVISION_MODE.SUPERVISED_AUDIT
          ? { supervisionMode: SUPERVISION_MODE.SUPERVISED_AUDIT }
          : {}),
      });
    };

    const coord = getSupervisionCoord(targetKey);
    clearSupervisionRetryTimer(targetKey);
    coord.intentEpoch += 1;
    const myEpoch = coord.intentEpoch;

    if (nextMode === SUPERVISION_MODE.OFF) {
      setNonDevSupervisionDisabled(targetServerId, targetSessionName, true);
      const nextSnapshot = supervisionSnapshot
        ? (() => {
            const {
              auditTargetSessionName: _legacyTarget,
              auditTargetFingerprint: _legacyFingerprint,
              peerAuditPromptVersion: _legacyPrompt,
              nonDeveloperAutoCollaboration: _previousNonDevIntent,
              ...automaticSnapshot
            } = supervisionSnapshot;
            return {
              ...automaticSnapshot,
              ...(nonDeveloperMode ? { nonDeveloperAutoCollaboration: 'off' as const } : {}),
              mode: SUPERVISION_MODE.OFF,
            };
          })()
        : {
            mode: SUPERVISION_MODE.OFF,
            ...(nonDeveloperMode ? { nonDeveloperAutoCollaboration: 'off' as const } : {}),
          };

      const runOff = coord.tail.catch(() => undefined).then(async () => {
        if (coord.intentEpoch !== myEpoch) return;
        try {
          const persistedTransportConfig = await patchSessionSupervision(targetServerId, targetSessionName, nextSnapshot);
          if (coord.intentEpoch !== myEpoch) return;
          coord.status = 'idle';
          coord.transientAttempts = 0;
          applyPersistedSupervisionForSession(targetKey, persistedTransportConfig);
          setAutoOpen(false);
          if (currentSupervisionKeyRef.current === targetKey) {
            showSupervisionModeNoticeRef.current(nextMode);
          }
        } catch {
          if (coord.intentEpoch !== myEpoch) return;
          if (currentSupervisionKeyRef.current === targetKey) {
            showSendWarningRef.current(tRef.current('session.supervision.modeSaveFailed'));
          }
        }
      });
      coord.tail = runOff;
      await runOff;
      return;
    }

    setNonDevSupervisionDisabled(targetServerId, targetSessionName, false);

    if (nonDeveloperMode && typeof autoResolveSessionSupervision === 'function') {
      if (isPairEngineDisabledByDeployment) {
        coord.status = 'permanent_error';
        return;
      }
      const initialSnapJson = JSON.stringify(supervisionSnapshot);
      let fallbackToDirectPatch = false;
      const runAutoOn = coord.tail.catch(() => undefined).then(async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (coord.intentEpoch !== myEpoch) return;
          let resolved;
          try {
            resolved = await autoResolveSessionSupervision(targetServerId, targetSessionName);
          } catch (err) {
            resolved = {
              ok: false as const,
              error: 'auto_resolve_failed',
              message: err instanceof Error ? err.message : String(err),
            };
          }
          if (coord.intentEpoch !== myEpoch) return;
          if (resolved.ok) {
            coord.status = 'succeeded';
            coord.transientAttempts = 0;
            applyPersistedSupervisionForSession(targetKey, resolved.transportConfig);
            setAutoOpen(false);
            if (currentSupervisionKeyRef.current === targetKey) {
              showSupervisionModeNoticeRef.current(nextMode);
            }
            return;
          }
          if (resolved.error === 'stale_session_version' || resolved.status === 409) {
            if (resolved.transportConfig !== undefined) {
              applyPersistedSupervisionForSession(targetKey, resolved.transportConfig);
            }
            const returnedSnapJson = JSON.stringify(extractSessionSupervisionSnapshot(resolved.transportConfig ?? null));
            // Only retry a still-valid explicit ON intent when supervision itself did not change concurrently.
            if (attempt === 0 && returnedSnapJson === initialSnapJson) {
              continue;
            }
            return;
          }
          if (resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED) {
            coord.status = 'permanent_error';
            return;
          }
          if (resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET) {
            // Audit mode can be enabled without a preset/pool via Brain-identical fallback;
            // fall through to the direct pool-less patchSessionSupervision write path below.
            fallbackToDirectPatch = true;
            return;
          }
          if (resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER) {
            coord.status = 'permanent_error';
            if (currentSupervisionKeyRef.current === targetKey) {
              showSendWarningRef.current(tRef.current('session.supervision.no_logged_in_provider'));
            }
            return;
          }
          if (currentSupervisionKeyRef.current === targetKey) {
            showSendWarningRef.current(tRef.current('session.supervision.modeSaveFailed'));
          }
          return;
        }
      });
      coord.tail = runAutoOn;
      await runAutoOn;
      if (!fallbackToDirectPatch || coord.intentEpoch !== myEpoch) return;
    }

    // Share-scoped rows never see the owner's actual stored snapshot (see
    // `quickSupervisionMode` above), so `supervisionSnapshot` is always empty
    // here and the branch below falls through to `supervisorDefaultsPref`,
    // the owner's account-level runtime config exposed read/write to a
    // participant via the scoped defaults endpoint. The server independently
    // re-derives its own authoritative existing-snapshot merge (or accepts
    // this as a fresh config when the session was never configured before),
    // so a participant can never overwrite fields it cannot see.
    if (hasInvalidSupervisionConfig) {
      openSettingsForMode();
      return;
    }

    let nextSnapshot: Partial<SessionSupervisionSnapshot> | null = null;
    if (supervisionSnapshot) {
      const {
        auditTargetSessionName: _legacyTarget,
        auditTargetFingerprint: _legacyFingerprint,
        peerAuditPromptVersion: _legacyPrompt,
        nonDeveloperAutoCollaboration: _previousNonDevIntent,
        ...automaticSnapshot
      } = supervisionSnapshot;
      nextSnapshot = {
        ...automaticSnapshot,
        ...(nonDeveloperMode ? { nonDeveloperAutoCollaboration: 'on' as const } : {}),
        mode: nextMode,
      };
    } else {
      const defaults = supervisorDefaultsPref.value ?? (supervisorDefaultsPref.loaded ? null : await supervisorDefaultsPref.reload());
      nextSnapshot = defaults
        ? {
            mode: nextMode,
            ...(nonDeveloperMode ? { nonDeveloperAutoCollaboration: 'on' as const } : {}),
            backend: defaults.backend,
            model: defaults.model,
            timeoutMs: defaults.timeoutMs,
            promptVersion: defaults.promptVersion,
            maxAutoContinueStreak: defaults.maxAutoContinueStreak,
            maxAutoContinueTotal: defaults.maxAutoContinueTotal,
            // Carry the configured pools through. Dropping them here would both
            // lose the operator's choice and make the pool gate below unsatisfiable
            // for any session enabled straight from defaults.
            executionPools: defaults.executionPools,
          }
        : normalizeSessionSupervisionSnapshot({
            mode: nextMode,
            ...(nonDeveloperMode ? { nonDeveloperAutoCollaboration: 'on' as const } : {}),
          });
    }

    // Fail closed on execution pools, asking the SAME shared question the
    // authoritative save entry asks, so the toggle can never enable a mode the
    // server will refuse. Guidance is already localized in shared/, so it is
    // not restated here as seven more web-only strings.
    const poolGate = evaluateAutomaticSupervisionEnablement({
      mode: nextMode,
      executionPools: (nextSnapshot as Partial<SessionSupervisionSnapshot>)?.executionPools ?? null,
      uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
    });
    if (!poolGate.ok) {
      showSendWarning(poolGate.guidance);
      openSettingsForMode();
      return;
    }

    const runManualOn = coord.tail.catch(() => undefined).then(async () => {
      if (coord.intentEpoch !== myEpoch) return;
      try {
        const persistedTransportConfig = await patchSessionSupervision(targetServerId, targetSessionName, nextSnapshot!);
        if (coord.intentEpoch !== myEpoch) return;
        coord.status = 'succeeded';
        coord.transientAttempts = 0;
        applyPersistedSupervisionForSession(targetKey, persistedTransportConfig);
        setAutoOpen(false);
        if (currentSupervisionKeyRef.current === targetKey) {
          showSupervisionModeNoticeRef.current(nextMode);
        }
      } catch {
        if (coord.intentEpoch !== myEpoch) return;
        if (currentSupervisionKeyRef.current === targetKey) {
          showSendWarningRef.current(tRef.current('session.supervision.modeSaveFailed'));
        }
      }
    });
    coord.tail = runManualOn;
    await runManualOn;
  }, [
    activeSession,
    applyPersistedSupervisionForSession,
    canQuickControlSupervision,
    clearSupervisionRetryTimer,
    getSupervisionCoord,
    hasInvalidSupervisionConfig,
    i18n?.language,
    i18n?.resolvedLanguage,
    isPairEngineDisabledByDeployment,
    nonDeveloperMode,
    onSettings,
    serverId,
    setNonDevSupervisionDisabled,
    showSendWarning,
    supervisionSnapshot,
    supervisorDefaultsPref.loaded,
    supervisorDefaultsPref.reload,
    supervisorDefaultsPref.value,
  ]);

  // Non-Developer Mode: close developer popups immediately on entry, and automatically
  // enable Background Supervision (supervised_audit) on eligible sessions unless the user
  // manually turned it off for this session. Zero-touch resolves models from logged-in SDKs.
  useEffect(() => {
    if (!nonDeveloperMode) return;
    setAutoOpen(false);
    setPeerAuditOpen(false);
    setOpenSpecOpen(false);
    setModelOpen(false);
    setThinkingOpen(false);
    setP2pOpen(false);
  }, [nonDeveloperMode]);

  useEffect(() => {
    if (!nonDeveloperMode || !canQuickViewSupervision || !canQuickControlSupervision) return;
    if (!serverId || !activeSession?.name || !connected) return;
    if (supervisionSnapshot || isPairEngineDisabledByDeployment || hasInvalidSupervisionConfig) return;
    if (!nonDevDisabledPrefLoaded) return;
    if (isNonDevSupervisionManuallyDisabled(serverId, activeSession.name)) return;
    if (typeof autoResolveSessionSupervision !== 'function') return;

    const targetServerId = serverId;
    const targetSessionName = activeSession.name;
    const attemptKey = `${targetServerId}::${targetSessionName}`;
    const coord = getSupervisionCoord(attemptKey);
    if (coord.status === 'succeeded' || coord.status === 'permanent_error') return;
    if (coord.status === 'transient_error' && coord.transientAttempts >= 3) return;
    if (supervisionRetryTimersRef.current.has(attemptKey)) return;
    if (coord.pendingAutoEpoch === coord.intentEpoch) return;

    const myEpoch = coord.intentEpoch;
    coord.pendingAutoEpoch = myEpoch;
    const runAutoEnable = coord.tail.catch(() => undefined).then(async () => {
      if (coord.intentEpoch !== myEpoch) return;
      let resolved;
      try {
        resolved = await autoResolveSessionSupervision(targetServerId, targetSessionName);
      } catch (err) {
        resolved = {
          ok: false as const,
          error: 'auto_resolve_failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (coord.pendingAutoEpoch === myEpoch) {
        coord.pendingAutoEpoch = null;
      }
      if (coord.intentEpoch !== myEpoch) return;

      if (resolved.ok) {
        coord.status = 'succeeded';
        coord.transientAttempts = 0;
        applyPersistedSupervisionForSession(attemptKey, resolved.transportConfig);
        return;
      }
      if (resolved.error === 'stale_session_version' || resolved.status === 409) {
        coord.status = 'succeeded';
        if (resolved.transportConfig) {
          applyPersistedSupervisionForSession(attemptKey, resolved.transportConfig);
        }
        return;
      }
      if (
        resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER
        || resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET
        || resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED
      ) {
        coord.status = 'permanent_error';
        if (
          resolved.error === SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER
          && currentSupervisionKeyRef.current === attemptKey
        ) {
          showSendWarningRef.current(tRef.current('session.supervision.no_logged_in_provider'));
        }
        return;
      }
      // Transient failure (daemon offline, timeout, 5xx, network) — bounded retry.
      coord.status = 'transient_error';
      coord.transientAttempts += 1;
      if (coord.transientAttempts < 3) {
        clearSupervisionRetryTimer(attemptKey);
        const timer = setTimeout(() => {
          supervisionRetryTimersRef.current.delete(attemptKey);
          setNonDevRetryTick((n) => n + 1);
        }, coord.transientAttempts * 1500);
        supervisionRetryTimersRef.current.set(attemptKey, timer);
      }
    });
    coord.tail = runAutoEnable;
  }, [
    activeSession?.name,
    applyPersistedSupervisionForSession,
    canQuickControlSupervision,
    canQuickViewSupervision,
    clearSupervisionRetryTimer,
    connected,
    getSupervisionCoord,
    hasInvalidSupervisionConfig,
    isNonDevSupervisionActive,
    isNonDevSupervisionManuallyDisabled,
    isPairEngineDisabledByDeployment,
    nonDevDisabledPrefLoaded,
    nonDevRetryTick,
    nonDeveloperMode,
    serverId,
  ]);

  const getText = () => (divRef.current ? readComposerElementText(divRef.current) : '').trim();

  const getCaretLineBoundary = (direction: 'up' | 'down') => (
    isCaretAtComposerLineBoundary(divRef.current, direction)
  );

  const syncHistoryEditOrDraft = useCallback((text: string, history?: readonly string[]) => {
    const idx = histIdxRef.current;
    if (idx === -1) {
      const prevDraft = draftRef.current;
      draftRef.current = text;
      if (!text.trim() && !voiceOpenRef.current && voiceNotepadDraftScopeRef.current) {
        const ownedBase = inlineDictationLastSavedTextRef.current
          ? inlineDictationBaseTextRef.current
          : undefined;
        deleteOwnedVoiceDictationDraft({
          scope: voiceNotepadDraftScopeRef.current,
          ownedText: inlineDictationLastSavedTextRef.current || prevDraft || undefined,
          baseText: ownedBase,
        });
        inlineDictationLastSavedTextRef.current = '';
        inlineDictationLastSaveAtRef.current = 0;
      }
      return;
    }
    const original = history?.[idx];
    if (original !== undefined && text === original) {
      historyEditsRef.current.delete(idx);
    } else {
      historyEditsRef.current.set(idx, text);
    }
  }, []);

  const mobileComposerStyleRef = useRef<{
    root: HTMLDivElement;
    innerWidth: number;
    cssZoom: string;
    rootClassName: string;
    styleCssText: string;
    lineHeight: number;
    verticalPadding: number;
    multilineThreshold: number;
  } | null>(null);
  const mobileComposerMetricsSnapshotRef = useRef<{
    root: HTMLDivElement;
    html: string;
    trailingCount: number;
    clientWidth: number;
    innerWidth: number;
    cssZoom: string;
    styleCssText: string;
  } | null>(null);
  const responsiveMetricsWidthRef = useRef<number>(
    typeof window !== 'undefined' ? window.innerWidth : 0,
  );
  const responsiveComposerWidthRef = useRef<number>(0);

  const syncMobileComposerMetrics = useCallback(() => {
    if (typeof window === 'undefined' || window.innerWidth > 640) {
      mobileComposerMetricsSnapshotRef.current = null;
      setMobileComposerMultiline((prev) => (prev ? false : prev));
      return;
    }
    // Skip the reflow while an IME is composing: reading scrollHeight to flip the
    // multiline class realigns the composer box, which displaces the caret on
    // every compositionupdate / candidate-bar toggle (a major "focus jumps"
    // cause when typing CJK). The `input` event fired after `compositionend`
    // (imeComposingRef already false) runs the deferred final sync.
    if (imeComposingRef.current || mobileComposerExpandedRef.current) return;
    const root = divRef.current;
    if (!root) return;
    const innerWidth = window.innerWidth;
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    const cssZoom = docEl?.style?.zoom || '';
    const rootClassName = docEl?.className || '';
    const styleCssText = root.style?.cssText || '';
    const childCount = root.childNodes.length;
    const cachedStyle = mobileComposerStyleRef.current;
    let verticalPadding: number;
    let multilineThreshold: number;
    if (
      cachedStyle
      && cachedStyle.root === root
      && cachedStyle.innerWidth === innerWidth
      && cachedStyle.cssZoom === cssZoom
      && cachedStyle.rootClassName === rootClassName
      && cachedStyle.styleCssText === styleCssText
      && cachedStyle.verticalPadding > 0
    ) {
      verticalPadding = cachedStyle.verticalPadding;
      multilineThreshold = cachedStyle.multilineThreshold;
    } else {
      const computed = window.getComputedStyle(root);
      const lineHeight = Number.parseFloat(computed.lineHeight || '') || 20;
      verticalPadding = (Number.parseFloat(computed.paddingTop || '') || 0)
        + (Number.parseFloat(computed.paddingBottom || '') || 0);
      multilineThreshold = lineHeight + verticalPadding + Math.max(lineHeight * 0.65, 12);
      if (verticalPadding > 0) {
        mobileComposerStyleRef.current = {
          root,
          innerWidth,
          cssZoom,
          rootClassName,
          styleCssText,
          lineHeight,
          verticalPadding,
          multilineThreshold,
        };
      }
    }
    // When real styles are active (verticalPadding > 0) and the composer has no
    // child nodes at all, empty placeholder text must never trigger multiline.
    // (Keeps unstyled jsdom metric mocks where verticalPadding === 0 intact.)
    if (verticalPadding > 0 && childCount === 0) {
      mobileComposerMetricsSnapshotRef.current = null;
      setMobileComposerMultiline((prev) => (prev ? false : prev));
      return;
    }
    const hasEmbeddedVoice = VoiceInput.isAvailable();
    const hasEmbeddedSend = readComposerElementText(root).trim().length > 0
      || hasAttachmentOrDelegateRef.current;
    const singleLineAttachmentSlots = serverId
      ? (isServerR2RelayEnabled() ? 2 : 1)
      : 0;
    const singleLineTrailingCount = singleLineAttachmentSlots
      + (hasEmbeddedVoice ? 1 : 0)
      + 1 // mobile paste button
      + (hasEmbeddedSend ? 1 : 0);
    const html = root.innerHTML;
    const clientWidth = root.clientWidth;
    responsiveComposerWidthRef.current = clientWidth;
    const prevSnapshot = mobileComposerMetricsSnapshotRef.current;
    if (
      verticalPadding > 0
      && prevSnapshot
      && prevSnapshot.root === root
      && prevSnapshot.html === html
      && prevSnapshot.trailingCount === singleLineTrailingCount
      && prevSnapshot.clientWidth === clientWidth
      && prevSnapshot.innerWidth === innerWidth
      && prevSnapshot.cssZoom === cssZoom
      && prevSnapshot.styleCssText === styleCssText
    ) {
      return;
    }
    // Require real second-line clearance beyond single-line font/ascender/subpixel
    // variance (mobile 16px * 1.45 = 23.2px + 14px padding = 37.2px for 1 line vs
    // 60.4px for 2 lines; ~52.3px avoids both false positives and late flips).
    let measuredScrollHeight: number;
    const inMultilineDom = !!root.closest('.controls-mobile-multiline');
    if (singleLineTrailingCount > 0) {
      // Measure against the single-line trailing padding so removing the embedded
      // attachment button or switching multiline input to full-width bottom-bar
      // layout does not reclaim padding-right width and cause single/multiline
      // oscillation near the right edge.
      const desiredClass = `controls-input-with-trailing-${singleLineTrailingCount}`;
      const hasTrailing = root.classList.contains('controls-input-with-trailing');
      const hasDesired = root.classList.contains(desiredClass);
      const hasOther = [1, 2, 3, 4, 5].some(
        (n) => n !== singleLineTrailingCount && root.classList.contains(`controls-input-with-trailing-${n}`),
      );
      if (!hasTrailing || !hasDesired || hasOther || inMultilineDom) {
        const prevClassName = root.className;
        root.classList.remove('controls-input-with-trailing-1', 'controls-input-with-trailing-2', 'controls-input-with-trailing-3', 'controls-input-with-trailing-4', 'controls-input-with-trailing-5');
        root.classList.add('controls-input', 'controls-input-with-trailing', desiredClass, 'controls-input-measuring-singleline');
        try {
          measuredScrollHeight = root.scrollHeight;
        } finally {
          root.className = prevClassName;
        }
      } else {
        measuredScrollHeight = root.scrollHeight;
      }
    } else {
      measuredScrollHeight = root.scrollHeight;
    }
    if (verticalPadding > 0) {
      mobileComposerMetricsSnapshotRef.current = {
        root,
        html,
        trailingCount: singleLineTrailingCount,
        clientWidth,
        innerWidth,
        cssZoom,
        styleCssText,
      };
    }
    const nextMultiline = measuredScrollHeight > multilineThreshold;
    setMobileComposerMultiline((prev) => (prev === nextMultiline ? prev : nextMultiline));
  }, [serverId]);

  const fillInput = useCallback((text: string, focus = true) => {
    dismissInlineMachinePicker();
    if (divRef.current) {
      writeComposerManualText(divRef.current, text);
      if (focus) focusComposerForTyping({ moveCursorToEnd: true });
    }
    if (!text.trim()) setInlineVoiceExpanded(false);
    setHasText(!!text.trim());
    publishComposerText(text);
    syncMobileComposerMetrics();
  }, [dismissInlineMachinePicker, focusComposerForTyping, publishComposerText, syncMobileComposerMetrics]);

  const replaceComposerRange = useCallback((
    start: number,
    end: number,
    rawSnippet: string,
    opts?: { trailingSpace?: boolean | 'if_after'; leadingSpaceIfNeeded?: boolean; syncHistory?: boolean },
  ): string => {
    const el = divRef.current;
    const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
    const safeStart = Math.min(Math.max(0, start), current.length);
    const safeEnd = Math.min(Math.max(safeStart, end), current.length);
    const before = current.slice(0, safeStart);
    const after = current.slice(safeEnd);
    const leadSpace = opts?.leadingSpaceIfNeeded && before && !/\s$/.test(before) ? ' ' : '';
    const afterStartsWithSpace = after.length > 0 && /^\s/.test(after);
    const trailingSpaceMode = opts?.trailingSpace ?? true;
    const tailSpace = trailingSpaceMode === 'if_after'
      ? (after.length > 0 && !afterStartsWithSpace ? ' ' : '')
      : (trailingSpaceMode && !afterStartsWithSpace ? ' ' : '');
    const inserted = `${leadSpace}${rawSnippet}${tailSpace}`;
    const nextText = `${before}${inserted}${after}`;
    const caretOffset = before.length + inserted.length;
    if (el) {
      writeComposerManualText(el, nextText);
      focusComposerForTyping();
      setComposerCaretOffset(el, caretOffset);
    }
    if (!nextText.trim()) setInlineVoiceExpanded(false);
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    syncMobileComposerMetrics();
    if (opts?.syncHistory) {
      const activeHistory = getNavigableHistory(
        quickData.data,
        activeSessionIncognito ? undefined : activeSession?.name,
      );
      syncHistoryEditOrDraft(nextText, activeHistory);
    }
    return nextText;
  }, [
    activeSession?.name,
    activeSessionIncognito,
    focusComposerForTyping,
    publishComposerText,
    quickData.data,
    syncHistoryEditOrDraft,
    syncMobileComposerMetrics,
    writeComposerManualText,
  ]);

  const applyButtonPickerInsertion = useCallback((
    rawSnippet: string,
    saved: SavedPickerSelection,
    opts?: { trailingSpace?: boolean | 'if_after'; syncHistory?: boolean },
  ): string => replaceComposerRange(saved.start, saved.end, rawSnippet, {
    ...opts,
    leadingSpaceIfNeeded: true,
  }), [replaceComposerRange]);

  const resolveTriggerReplaceRange = useCallback((
    kind: QuickTriggerButtonKind,
    active: ActiveButtonTrigger | null,
    opts?: { includeLeadingSpace?: boolean; recorded?: RecordedInlineTriggerRange | null },
  ): { start: number; end: number; text: string; stale?: boolean } | null => {
    const el = divRef.current;
    if (!el) return null;
    const text = readComposerElementText(el, { preserveEditingLines: true });
    const recorded = opts?.recorded !== undefined ? opts.recorded : inlineTriggerRangeRef.current;
    const recordedMatchesKind = recorded !== null && (
      recorded.kind === kind
      || (kind === 'command' && recorded.kind === 'model')
    );
    if (recordedMatchesKind && recorded) {
      if (text !== recorded.textSnapshot) {
        return { start: recorded.symbolStart, end: recorded.end, text, stale: true };
      }
      const start = opts?.includeLeadingSpace ? recorded.start : recorded.symbolStart;
      if (
        recorded.symbolStart < text.length
        && recorded.end <= text.length
        && matchesQuickTriggerSymbol(text[recorded.symbolStart], kind)
      ) {
        return { start, end: recorded.end, text };
      }
      return { start: recorded.symbolStart, end: recorded.end, text, stale: true };
    }
    if (active && active.kind === kind) {
      if (text !== active.textSnapshot) {
        return { start: active.symbolStart, end: active.start + active.insertedText.length, text, stale: true };
      }
      const end = active.start + active.insertedText.length;
      if (
        active.symbolStart < text.length
        && end <= text.length
        && matchesQuickTriggerSymbol(text[active.symbolStart], kind)
      ) {
        return { start: opts?.includeLeadingSpace ? active.start : active.symbolStart, end, text };
      }
      return { start: active.symbolStart, end, text, stale: true };
    }
    const caret = getComposerSelectionOffsets(el)?.end ?? text.length;
    const textBeforeCaret = text.slice(0, caret);
    if (kind === 'at') {
      const m = TRAILING_AT_TRIGGER_RE.exec(textBeforeCaret);
      if (m) return { start: m.index, end: caret, text };
    } else if (kind === 'cloud_doc') {
      const q = matchInlineCloudDocTrigger(textBeforeCaret);
      if (q !== null) return { start: Math.max(0, caret - q.length - 1), end: caret, text };
    } else if (kind === 'task_pair') {
      const q = matchTaskPairReferenceTrigger(textBeforeCaret);
      if (q !== null) return { start: Math.max(0, caret - q.length - 1), end: caret, text };
    } else if (kind === 'phrase') {
      const q = matchQuickPhraseTrigger(textBeforeCaret);
      if (q !== null) return { start: 0, end: caret, text };
    } else if (kind === 'command') {
      const mq = matchModelCommandTrigger(textBeforeCaret);
      if (mq !== null) return { start: 0, end: caret, text };
      const sq = matchSlashCommandTrigger(textBeforeCaret, t, activeSession?.agentType);
      if (sq !== null) return { start: 0, end: caret, text };
    }
    return null;
  }, [activeSession?.agentType, t]);

  const removeBareActiveButtonTrigger = useCallback((onlyKind?: QuickTriggerButtonKind, currentQuery = ''): boolean => {
    const active = activeButtonTriggerRef.current;
    if (!active || (onlyKind && active.kind !== onlyKind)) return false;
    activeButtonTriggerRef.current = null;
    clearButtonPickerSelection(active.owner);
    if (currentQuery.length > 0) return false;
    const el = divRef.current;
    if (!el) return false;
    const current = readComposerElementText(el, { preserveEditingLines: true });
    const end = active.start + active.insertedText.length;
    if (
      current !== active.textSnapshot
      || current.slice(active.start, end) !== active.insertedText
    ) {
      return false;
    }
    const liveSel = getComposerSelectionOffsets(el);
    const before = current.slice(0, active.start);
    const baseAfter = current.slice(end);
    const { suffix: after, restored: restoreBorrowedSpace } = restoreModelBorrowSuffix(
      current,
      active.start,
      baseAfter,
      active.modelBorrow,
      { requireSpaceDeleted: true },
    );
    const nextText = `${before}${active.replacedText}${after}`;
    const delta = active.insertedText.length - active.replacedText.length - (restoreBorrowedSpace ? 1 : 0);
    writeComposerManualText(el, nextText);
    const borrowCaretEnd = active.modelBorrow && !active.modelBorrow.spaceDeleted ? end + 1 : end;
    if (liveSel && liveSel.start === liveSel.end && liveSel.end > borrowCaretEnd) {
      setComposerCaretOffset(el, Math.max(0, liveSel.end - delta));
    } else if (liveSel && liveSel.start === liveSel.end && liveSel.end <= active.start) {
      setComposerCaretOffset(el, liveSel.end);
    } else {
      const nextCaret = active.start + active.replacedText.length;
      if (active.replacedText.length > 0) {
        setComposerSelectionOffsets(el, active.start, nextCaret);
      } else {
        setComposerCaretOffset(el, nextCaret);
      }
    }
    const nextHasText = !!nextText.trim();
    hasTextRef.current = nextHasText;
    setHasText(nextHasText);
    if (!nextHasText) setInlineVoiceExpanded(false);
    publishComposerText(nextText);
    syncMobileComposerMetrics();
    return true;
  }, [clearButtonPickerSelection, publishComposerText, syncMobileComposerMetrics, writeComposerManualText]);

  const selectQuickSuggestion = (value: string) => {
    const savedButtonSelection = getButtonPickerSelection('quick');
    const activeTrigger = activeButtonTriggerRef.current?.owner === 'quick'
      ? activeButtonTriggerRef.current
      : null;
    const recordedRange = inlineTriggerRangeRef.current?.owner === 'quick'
      ? inlineTriggerRangeRef.current
      : null;
    const activeHistory = getNavigableHistory(
      quickData.data,
      activeSessionIncognito ? undefined : activeSession?.name,
    );
    const triggerKind: QuickTriggerButtonKind = quickSuggestionKind === 'phrase' ? 'phrase' : 'command';
    const range = resolveTriggerReplaceRange(triggerKind, activeTrigger, { recorded: recordedRange });
    const borrowCandidate = recordedRange?.modelBorrow ?? activeTrigger?.modelBorrow;
    const borrowStart = recordedRange?.start ?? activeTrigger?.start ?? range?.start ?? 0;
    const resolvedAfter = range && !range.stale && quickSuggestionKind !== 'phrase'
      ? restoreModelBorrowSuffix(
        range.text,
        borrowStart,
        range.text.slice(range.end),
        borrowCandidate,
        { requireSpaceDeleted: quickSuggestionKind !== 'model' },
      )
      : null;
    if (quickSuggestionKind === 'command' && value.toLocaleLowerCase() === SESSION_MODEL_COMMAND) {
      if (range && !range.stale) {
        const after = resolvedAfter ? resolvedAfter.suffix : range.text.slice(range.end);
        const borrowedTrailingSpace = after.startsWith(' ');
        const inserted = borrowedTrailingSpace ? SESSION_MODEL_COMMAND : `${SESSION_MODEL_COMMAND} `;
        const nextText = `${range.text.slice(0, range.start)}${inserted}${after}`;
        const modelRangeEnd = range.start + SESSION_MODEL_COMMAND.length + 1;
        const triggerStart = activeTrigger ? activeTrigger.start : range.start;
        const modelBorrow: ModelSeparatorBorrow | undefined = borrowedTrailingSpace
          ? {
            prefix: range.text.slice(0, triggerStart),
            remainingSuffix: after.slice(1),
            spaceDeleted: false,
          }
          : undefined;
        const el = divRef.current;
        if (el) {
          writeComposerManualText(el, nextText);
          focusComposerForTyping();
          setComposerCaretOffset(el, modelRangeEnd);
        }
        setHasText(!!nextText.trim());
        publishComposerText(nextText);
        syncMobileComposerMetrics();
        syncHistoryEditOrDraft(nextText, activeHistory);
        if (activeTrigger) {
          activeButtonTriggerRef.current = {
            ...activeTrigger,
            insertedText: `${activeTrigger.addedLeadingSpace ? ' ' : ''}${inserted}`,
            textSnapshot: nextText,
            inModelStage: true,
            modelBorrow,
          };
        }
        setInlineTriggerRange({
          owner: 'quick',
          kind: 'model',
          start: triggerStart,
          symbolStart: range.start,
          end: modelRangeEnd,
          textSnapshot: nextText,
          ...(modelBorrow ? { modelBorrow } : {}),
        });
        setQuickSuggestionKind('model');
        setQuickSuggestionQuery('');
        setQuickSuggestionHighlightIdx(0);
        if (supportsDynamicTransportModels(activeSession?.agentType)) {
          dynamicTransportModels.refresh();
        }
        return;
      }
      if (savedButtonSelection) {
        setQuickSuggestionKind('model');
        setQuickSuggestionQuery('');
        setQuickSuggestionHighlightIdx(0);
        if (supportsDynamicTransportModels(activeSession?.agentType)) {
          dynamicTransportModels.refresh();
        }
        return;
      }
      // Stale/unmatched range: close cleanly instead of overwriting the whole draft.
      closeQuickSuggestions();
      return;
    }
    const nextValue = quickSuggestionKind === 'model' ? `${SESSION_MODEL_COMMAND} ${value}` : value;
    if (range) {
      const restoreBorrowedSpace = Boolean(resolvedAfter?.restored);
      consumeActiveButtonTrigger();
      consumeButtonPickerSelection('quick');
      clearInlineTriggerRange('quick');
      setQuickSuggestionKind(null);
      setQuickSuggestionQuery('');
      setQuickSuggestionHighlightIdx(0);
      if (range.stale) return;
      if (restoreBorrowedSpace && resolvedAfter) {
        const before = range.text.slice(0, range.start);
        const after = resolvedAfter.suffix;
        const nextText = `${before}${nextValue}${after}`;
        const caretOffset = before.length + nextValue.length;
        const el = divRef.current;
        if (el) {
          writeComposerManualText(el, nextText);
          focusComposerForTyping();
          setComposerCaretOffset(el, caretOffset);
        }
        if (!nextText.trim()) setInlineVoiceExpanded(false);
        setHasText(!!nextText.trim());
        publishComposerText(nextText);
        syncMobileComposerMetrics();
        syncHistoryEditOrDraft(nextText, activeHistory);
        return;
      }
      replaceComposerRange(range.start, range.end, nextValue, {
        trailingSpace: 'if_after',
        leadingSpaceIfNeeded: false,
        syncHistory: true,
      });
      return;
    }
    if (savedButtonSelection) {
      consumeButtonPickerSelection('quick');
      clearInlineTriggerRange('quick');
      setQuickSuggestionKind(null);
      setQuickSuggestionQuery('');
      setQuickSuggestionHighlightIdx(0);
      applyButtonPickerInsertion(nextValue, savedButtonSelection, { trailingSpace: 'if_after', syncHistory: true });
      return;
    }
    consumeActiveButtonTrigger();
    clearInlineTriggerRange('quick');
    setQuickSuggestionKind(null);
    setQuickSuggestionQuery('');
    setQuickSuggestionHighlightIdx(0);
  };

  const insertSkillMarker = useCallback((skill: AgentSkillEntry, opts?: { stripTrailingTrigger?: boolean }) => {
    const marker = buildAgentSkillMarker(skill, agentSkills);
    const el = divRef.current;
    const current = el ? readComposerElementText(el) : '';
    let prefixBeforeCaret = current;
    let baseTextForFallback = current;
    let hasSelectionInside = false;

    if (opts?.stripTrailingTrigger) {
      const stripped = current.replace(/(?:^|\s)[$\uFF04][a-z0-9._-]*$/iu, (match) => (/^\s/.test(match) ? match[0]! : ''));
      prefixBeforeCaret = stripped;
      baseTextForFallback = stripped;
      if (el) {
        writeComposerManualText(el, stripped);
        focusComposerForTyping({ moveCursorToEnd: true });
      }
    } else if (el) {
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)) {
          hasSelectionInside = true;
          try {
            const caretOff = measureComposerOffsetAtPoint(el, sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset);
            prefixBeforeCaret = readComposerElementText(el, { preserveEditingLines: true }).slice(0, caretOff);
          } catch { /* fall back to full composer text */ }
        }
      }
      if (!hasSelectionInside) {
        focusComposerForTyping({ moveCursorToEnd: true });
      }
    }

    const leadingSpace = prefixBeforeCaret && !/\s$/.test(prefixBeforeCaret) ? ' ' : '';
    const snippet = `${leadingSpace}${marker} `;
    if (insertPlainTextAtCaret(snippet)) {
      if (el) syncComposerTokenDom(el);
      const nextText = el ? readComposerElementText(el) : snippet;
      setHasText(!!nextText.trim());
      publishComposerText(nextText);
      syncMobileComposerMetrics();
      return;
    }

    const fallbackSpace = baseTextForFallback && !/\s$/.test(baseTextForFallback) ? ' ' : '';
    fillInput(`${baseTextForFallback}${fallbackSpace}${marker} `);
  }, [agentSkills, fillInput, focusComposerForTyping, publishComposerText, syncComposerTokenDom, syncMobileComposerMetrics]);

  const mountComposerSkill = useCallback((skill: AgentSkillEntry) => {
    if (participantControlDisabled || isShellLike) return;
    const marker = buildAgentSkillMarker(skill, agentSkills);
    if (!marker || parseAgentSkillMarkers(marker).length === 0) return;
    const sourceLabel = agentSkillSourceLabel(skill);
    setMountedSkillsState((prev) => {
      const base = prev.contextKey === mountedSkillsContextKey ? prev.skills : [];
      if (base.some((entry) => entry.marker === marker)) {
        return prev.contextKey === mountedSkillsContextKey
          ? prev
          : { contextKey: mountedSkillsContextKey, skills: base };
      }
      return {
        contextKey: mountedSkillsContextKey,
        skills: [...base, { marker, name: skill.name, ...(sourceLabel ? { sourceLabel } : {}) }],
      };
    });
  }, [agentSkills, isShellLike, mountedSkillsContextKey, participantControlDisabled]);

  const unmountComposerSkill = useCallback((marker: string) => {
    setMountedSkillsState((prev) => {
      const base = prev.contextKey === mountedSkillsContextKey ? prev.skills : [];
      return {
        contextKey: mountedSkillsContextKey,
        skills: base.filter((entry) => entry.marker !== marker),
      };
    });
  }, [mountedSkillsContextKey]);

  const selectSkillSuggestion = useCallback((skill: AgentSkillEntry) => {
    const savedButtonSelection = consumeButtonPickerSelection('quick');
    const recordedRange = consumeInlineTriggerRange('quick', ['skill']);
    if (savedButtonSelection) {
      applyButtonPickerInsertion(buildAgentSkillMarker(skill, agentSkills), savedButtonSelection);
      closeQuickSuggestions();
      return;
    }
    if (recordedRange) {
      const el = divRef.current;
      const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
      if (current !== recordedRange.textSnapshot) {
        closeQuickSuggestions();
        return;
      }
      if (recordedRange.end < recordedRange.textSnapshot.length) {
        replaceComposerRange(recordedRange.symbolStart, recordedRange.end, buildAgentSkillMarker(skill, agentSkills), {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
        closeQuickSuggestions();
        return;
      }
    }
    insertSkillMarker(skill, { stripTrailingTrigger: true });
    closeQuickSuggestions();
  }, [agentSkills, applyButtonPickerInsertion, closeQuickSuggestions, consumeButtonPickerSelection, consumeInlineTriggerRange, insertSkillMarker, replaceComposerRange]);

  const appendToInput = (paths: string[]) => {
    if (!paths.length) return;
    closeQuickSuggestions();
    dismissInlineMachinePicker();
    const suffix = paths.join(' ');
    let nextText = suffix;
    if (divRef.current) {
      const current = readComposerElementText(divRef.current);
      nextText = current ? `${current} ${suffix}` : suffix;
      writeComposerManualText(divRef.current, nextText);
      focusComposerForTyping({ moveCursorToEnd: true });
    }
    setHasText(true);
    publishComposerText(nextText);
    syncMobileComposerMetrics();
  };

  /**
   * Insert a `;;(name)` alias marker at the caret via the shared, value-secret
   * helper (never the resolved value; never sends). When the inline `;query`
   * fragment is still present at the end of the composer (the inline `;`
   * autocomplete path), it is stripped first so we don't leave a stray `;dep`
   * before the inserted marker. Used by both the inline picker and the
   * `@别名` category.
   */
  const insertAliasMarker = useCallback((
    name: string,
    savedButtonSelection?: SavedPickerSelection | null,
    recordedRange?: RecordedInlineTriggerRange | null,
  ) => {
    invalidateInlineMachineIntent();
    if (recordedRange) {
      const el = divRef.current;
      const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
      if (current !== recordedRange.textSnapshot) return;
      if (recordedRange.end < recordedRange.textSnapshot.length) {
        replaceComposerRange(recordedRange.symbolStart, recordedRange.end, buildAliasMarker(name), {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
        return;
      }
    }
    if (savedButtonSelection) {
      applyButtonPickerInsertion(buildAliasMarker(name), savedButtonSelection);
      return;
    }
    const el = divRef.current;
    if (el) {
      const current = readComposerElementText(el);
      // Strip a trailing inline `;query` fragment (the inline `;` autocomplete
      // path), keeping any boundary whitespace that preceded the `;`. When no
      // such fragment is present (the `@别名` path), the text is unchanged.
      const stripped = current.replace(/(^|\s)[;\uFF1B][\p{L}\p{N}._-]{0,20}$/u, (_m, lead: string) => lead);
      writeComposerManualText(el, stripped);
      focusComposerForTyping({ moveCursorToEnd: true });
    }
    insertAliasMarkerAtCaret(name);
    if (el) {
      syncComposerTokenDom(el);
      ensureComposerTokenCaretAnchors(el);
    }
    const nextText = el ? readComposerElementText(el) : '';
    if (el) {
      setComposerCaretOffset(el, nextText.length);
    }
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    syncMobileComposerMetrics();
  }, [applyButtonPickerInsertion, focusComposerForTyping, invalidateInlineMachineIntent, publishComposerText, replaceComposerRange, syncComposerTokenDom, syncMobileComposerMetrics]);

  const insertServerMarker = useCallback((
    server: Pick<CollabServerOption, 'serverId' | 'name'>,
    options?: {
      owner?: 'at' | 'server';
      savedButtonSelection?: SavedPickerSelection | null;
      activeTrigger?: ActiveButtonTrigger | null;
      recordedRange?: RecordedInlineTriggerRange | null;
    },
  ): string | null => {
    const owner = options?.owner ?? 'server';
    const marker = buildServerComposerReference(server.serverId, server.name);
    if (owner === 'at') {
      const range = resolveTriggerReplaceRange('at', options?.activeTrigger ?? null, {
        recorded: options?.recordedRange ?? null,
      });
      if (range?.stale) return null;
      if (range) {
        return replaceComposerRange(range.start, range.end, marker, {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
      }
    } else if (options?.recordedRange) {
      const el = divRef.current;
      const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
      if (current !== options.recordedRange.textSnapshot) return null;
      const sym = current[options.recordedRange.symbolStart];
      if (
        options.recordedRange.symbolStart >= 0
        && options.recordedRange.symbolStart < current.length
        && options.recordedRange.end <= current.length
        && (sym === ':' || sym === '\uFF1A')
      ) {
        return replaceComposerRange(options.recordedRange.symbolStart, options.recordedRange.end, marker, {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
      }
      return null;
    }
    if (options?.savedButtonSelection) {
      return applyButtonPickerInsertion(marker, options.savedButtonSelection);
    }
    const el = divRef.current;
    const text = el ? readComposerElementText(el) : '';
    const before = owner === 'at'
      ? text.replace(TRAILING_AT_TRIGGER_RE, '')
      : stripInlineServerTrigger(text);
    const nextText = `${before}${before && !/\s$/u.test(before) ? ' ' : ''}${marker} `;
    if (el) {
      writeComposerManualText(el, nextText);
      focusComposerForTyping();
      setComposerCaretOffset(el, nextText.length);
    }
    setHasText(true);
    publishComposerText(nextText);
    return nextText;
  }, [applyButtonPickerInsertion, focusComposerForTyping, publishComposerText, replaceComposerRange, resolveTriggerReplaceRange]);

  const insertTaskPairReference = useCallback((
    title: string,
    savedButtonSelection?: SavedPickerSelection | null,
    activeTrigger?: ActiveButtonTrigger | null,
    recordedRange?: RecordedInlineTriggerRange | null,
  ) => {
    const range = resolveTriggerReplaceRange('task_pair', activeTrigger ?? null, { recorded: recordedRange });
    if (range) {
      if (range.stale) return;
      replaceComposerRange(range.start, range.end, `%${title}`, {
        trailingSpace: true,
        leadingSpaceIfNeeded: false,
      });
      return;
    }
    if (savedButtonSelection) {
      applyButtonPickerInsertion(`%${title}`, savedButtonSelection);
      return;
    }
    const el = divRef.current;
    const current = el ? readComposerElementText(el) : '';
    fillInput(replaceTaskPairReferenceTrigger(current, title));
  }, [applyButtonPickerInsertion, fillInput, replaceComposerRange, resolveTriggerReplaceRange]);

  const insertCloudDocReference = useCallback((
    doc: { id: string; name: string },
    savedButtonSelection?: SavedPickerSelection | null,
    activeTrigger?: ActiveButtonTrigger | null,
    recordedRange?: RecordedInlineTriggerRange | null,
  ) => {
    const range = resolveTriggerReplaceRange('cloud_doc', activeTrigger ?? null, { recorded: recordedRange });
    if (range) {
      if (range.stale) return;
      replaceComposerRange(range.start, range.end, formatCloudDocCitation(doc.name, doc.id), {
        trailingSpace: true,
        leadingSpaceIfNeeded: false,
      });
      return;
    }
    if (savedButtonSelection) {
      applyButtonPickerInsertion(formatCloudDocCitation(doc.name, doc.id), savedButtonSelection);
      return;
    }
    const el = divRef.current;
    const current = el ? readComposerElementText(el) : '';
    fillInput(replaceInlineCloudDocTrigger(current, doc));
  }, [applyButtonPickerInsertion, fillInput, replaceComposerRange, resolveTriggerReplaceRange]);

  /**
   * Insert a `^^(nodeId)-(displayName)` machine reference at the caret via the
   * shared helper (stable marker plus render-only note; never resolves or sends),
   * mirroring `insertAliasMarker`.
   * When the inline `^query` fragment is still present at the end of the composer
   * (the inline `^` autocomplete path), it is stripped first so we don't leave a
   * stray `^dep` before the inserted marker. Used by both the inline picker and
   * the `@machine` category.
   */
  const applyComposerMachineInsert = useCallback((
    nodeId: string,
    displayName: string,
    savedButtonSelection?: SavedPickerSelection | null,
    recordedRange?: RecordedInlineTriggerRange | null,
    capabilities?: readonly unknown[],
  ) => {
    const refOptions = capabilities !== undefined ? { capabilities } : undefined;
    if (recordedRange) {
      const el = divRef.current;
      const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
      if (current !== recordedRange.textSnapshot) return;
      if (recordedRange.end < recordedRange.textSnapshot.length) {
        replaceComposerRange(recordedRange.symbolStart, recordedRange.end, buildMachineComposerReference(nodeId, displayName, refOptions), {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
        return;
      }
    }
    if (savedButtonSelection) {
      applyButtonPickerInsertion(buildMachineComposerReference(nodeId, displayName, refOptions), savedButtonSelection);
      return;
    }
    const el = divRef.current;
    if (el) {
      const current = readComposerElementText(el);
      // Strip a trailing inline `^query` fragment (the inline `^` autocomplete
      // path), keeping any boundary whitespace. When no such fragment is present
      // (the `@machine` path), the text is unchanged.
      const stripped = stripInlineMachineTrigger(current);
      writeComposerManualText(el, stripped);
      focusComposerForTyping({ moveCursorToEnd: true });
    }
    insertMachineMarkerAtCaret(nodeId, displayName, refOptions);
    if (el) {
      syncComposerTokenDom(el);
      ensureComposerTokenCaretAnchors(el);
    }
    const nextText = el ? readComposerElementText(el) : '';
    if (el) {
      setComposerCaretOffset(el, nextText.length);
    }
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    syncMobileComposerMetrics();
  }, [applyButtonPickerInsertion, focusComposerForTyping, publishComposerText, replaceComposerRange, syncComposerTokenDom, syncMobileComposerMetrics]);

  const insertMachineMarker = useCallback((
    nodeId: string,
    displayName: string,
    savedButtonSelection?: SavedPickerSelection | null,
    recordedRange?: RecordedInlineTriggerRange | null,
    capabilities?: readonly unknown[],
  ) => {
    invalidatePendingLocalNodeActivation();
    applyComposerMachineInsert(nodeId, displayName, savedButtonSelection, recordedRange, capabilities);
  }, [applyComposerMachineInsert, invalidatePendingLocalNodeActivation]);

  const insertAgentHostLabel = useCallback((
    agentHostName: string,
    savedButtonSelection?: SavedPickerSelection | null,
    recordedRange?: RecordedInlineTriggerRange | null,
  ) => {
    invalidatePendingLocalNodeActivation();
    if (recordedRange) {
      const el = divRef.current;
      const current = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
      if (current !== recordedRange.textSnapshot) return;
      if (recordedRange.end < recordedRange.textSnapshot.length) {
        replaceComposerRange(recordedRange.symbolStart, recordedRange.end, t('target_machine.agent_host_insert', { name: agentHostName }), {
          trailingSpace: true,
          leadingSpaceIfNeeded: false,
        });
        return;
      }
    }
    if (savedButtonSelection) {
      applyButtonPickerInsertion(t('target_machine.agent_host_insert', { name: agentHostName }), savedButtonSelection);
      return;
    }
    const el = divRef.current;
    if (el) {
      const current = readComposerElementText(el);
      const stripped = stripInlineMachineTrigger(current);
      writeComposerManualText(el, stripped);
      focusComposerForTyping({ moveCursorToEnd: true });
    }
    insertPlainTextAtCaret(t('target_machine.agent_host_insert', { name: agentHostName }));
    if (el) syncComposerTokenDom(el);
    const nextText = el ? readComposerElementText(el) : '';
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    syncMobileComposerMetrics();
  }, [applyButtonPickerInsertion, focusComposerForTyping, invalidatePendingLocalNodeActivation, publishComposerText, replaceComposerRange, syncComposerTokenDom, syncMobileComposerMetrics, t]);

  const handleOpenMachineRemoteDesktop = useCallback((machine: MachineListItem) => {
    if (!canOpenRemoteDesktopMachine(machine)) return;
    if (onOpenRemoteDesktop) {
      onOpenRemoteDesktop(machine);
    } else {
      openRemoteDesktopWindow(machine.serverId);
    }
  }, [onOpenRemoteDesktop]);

  const isLocalNodeActivationContextValid = useCallback((
    attemptEpoch: number,
    initiated: {
      mode: 'target' | 'inline';
      sessionKey: string | null;
      origin: string;
      serverId: string | null;
      inlineEpoch: number | null;
      inlinePrefix: string | null;
    },
  ): boolean => {
    if (localNodeActivationEpochRef.current !== attemptEpoch) return false;
    const ctx = latestTargetContextRef.current;
    if (
      ctx.sessionKey !== initiated.sessionKey
      || ctx.origin !== initiated.origin
      || ctx.serverId !== initiated.serverId
    ) {
      return false;
    }
    if (initiated.mode === 'inline') {
      if (initiated.inlineEpoch !== inlineMachineIntentEpochRef.current) return false;
      if (!machinePickerOpenRef.current) return false;
      const currentText = divRef.current ? readComposerElementText(divRef.current) : '';
      if (matchInlineMachineTrigger(currentText) === null) return false;
      if (stripInlineMachineTrigger(currentText) !== (initiated.inlinePrefix ?? '')) return false;
    }
    return true;
  }, []);

  const completeLocalNodeActivation = useCallback((
    attemptEpoch: number,
    initiated: {
      mode: 'target' | 'inline';
      sessionKey: string | null;
      origin: string;
      serverId: string | null;
      inlineEpoch: number | null;
      inlinePrefix: string | null;
    },
    mode: 'target' | 'inline',
    matched: { nodeId: string; displayName: string },
  ): boolean => {
    if (!isLocalNodeActivationContextValid(attemptEpoch, initiated)) return false;
    invalidatePendingLocalNodeActivation();
    if (mode === 'target') {
      applyTargetMachineSelection({ nodeId: matched.nodeId, displayName: matched.displayName });
      setTargetMachineOpen(false);
    } else {
      setMachinePickerOpen(false);
      setMachineQuery('');
      applyComposerMachineInsert(matched.nodeId, matched.displayName);
    }
    return true;
  }, [applyComposerMachineInsert, applyTargetMachineSelection, invalidatePendingLocalNodeActivation, isLocalNodeActivationContextValid]);

  const handleEnableThisComputer = useCallback(async (mode: 'target' | 'inline', rebindFromOrigin?: string | null) => {
    if (!pcAppLocalNodeBridge?.installThisComputer) return;
    if (
      rebindFromOrigin !== undefined
      && rebindFromOrigin !== null
      && typeof window !== 'undefined'
      && typeof window.confirm === 'function'
    ) {
      const toOrigin = window.location.origin;
      if (!window.confirm(t('target_machine.rebind_confirm', { fromOrigin: rebindFromOrigin || toOrigin, toOrigin }))) {
        return;
      }
    }
    const currentText = divRef.current ? readComposerElementText(divRef.current) : '';
    const inlinePrefix = mode === 'inline'
      ? (machinePickerOpenRef.current && matchInlineMachineTrigger(currentText) !== null
        ? stripInlineMachineTrigger(currentText)
        : null)
      : null;
    if (mode === 'inline' && inlinePrefix === null) {
      return;
    }
    activeInlineMachinePrefixRef.current = mode === 'inline' ? inlinePrefix : null;
    const initiated = {
      mode,
      sessionKey: targetMachineSessionKey,
      origin: typeof window !== 'undefined' ? window.location.origin : '',
      serverId: serverId ?? null,
      inlineEpoch: mode === 'inline' ? inlineMachineIntentEpochRef.current : null,
      inlinePrefix,
    };
    const attemptEpoch = localNodeActivationEpochRef.current + 1;
    localNodeActivationEpochRef.current = attemptEpoch;
    setPendingLocalNodeActivation(null);
    setLocalNodeInstallError(null);
    try {
      const res = await pcAppLocalNodeBridge.installThisComputer();
      const ctxNow = latestTargetContextRef.current;
      const sameServerOrigin = ctxNow.origin === initiated.origin && ctxNow.serverId === initiated.serverId;
      if (!res.ok) {
        if (isLocalNodeActivationContextValid(attemptEpoch, initiated)) {
          setLocalNodeInstallError(t(`target_machine.error.${res.errorCode}`));
        }
        if (sameServerOrigin) refreshLocalNodeStatus();
        return;
      }
      if (sameServerOrigin) refreshLocalNodeStatus();
      if (!isLocalNodeActivationContextValid(attemptEpoch, initiated)) {
        // Keep machine inventory current even after the inline draft insert was cancelled.
        if (sameServerOrigin && localNodeActivationEpochRef.current === attemptEpoch) {
          void refetchMachines();
        }
        return;
      }
      const refreshed = await refetchMachines();
      if (!isLocalNodeActivationContextValid(attemptEpoch, initiated)) {
        return;
      }
      const list = refreshed ?? machineAll;
      const matched = (res.nodeId ? list.find((m) => m.nodeId === res.nodeId) : undefined)
        ?? (res.localBoundServerId ? list.find((m) => m.hostServerId === res.localBoundServerId) : undefined);
      if (matched?.nodeId && matched.online === true) {
        completeLocalNodeActivation(attemptEpoch, initiated, mode, {
          nodeId: matched.nodeId,
          displayName: matched.displayName,
        });
        return;
      }
      setPendingLocalNodeActivation({
        epoch: attemptEpoch,
        mode,
        sessionKey: initiated.sessionKey,
        origin: initiated.origin,
        serverId: initiated.serverId,
        nodeId: res.nodeId ?? matched?.nodeId ?? null,
        localBoundServerId: res.localBoundServerId ?? null,
        inlineEpoch: initiated.inlineEpoch,
        inlinePrefix: initiated.inlinePrefix,
        deadlineAt: Date.now() + 45_000,
      });
    } catch {
      if (isLocalNodeActivationContextValid(attemptEpoch, initiated)) {
        setLocalNodeInstallError(t('target_machine.error.install_failed'));
      }
    }
  }, [
    completeLocalNodeActivation,
    isLocalNodeActivationContextValid,
    machineAll,
    pcAppLocalNodeBridge,
    refetchMachines,
    refreshLocalNodeStatus,
    serverId,
    t,
    targetMachineSessionKey,
  ]);

  const pendingLocalNodeActivationHandlersRef = useRef({
    completeLocalNodeActivation,
    invalidatePendingLocalNodeActivation,
    isLocalNodeActivationContextValid,
    localNodeStatus,
    refetchMachines,
    refreshLocalNodeStatus,
    t,
  });
  pendingLocalNodeActivationHandlersRef.current = {
    completeLocalNodeActivation,
    invalidatePendingLocalNodeActivation,
    isLocalNodeActivationContextValid,
    localNodeStatus,
    refetchMachines,
    refreshLocalNodeStatus,
    t,
  };

  useEffect(() => {
    if (!pendingLocalNodeActivation) return;
    if (!isLocalNodeActivationContextValid(pendingLocalNodeActivation.epoch, pendingLocalNodeActivation)) {
      setPendingLocalNodeActivation(null);
      return;
    }
    const targetNodeId = pendingLocalNodeActivation.nodeId ?? localNodeStatus?.nodeId ?? null;
    const targetBoundServerId = pendingLocalNodeActivation.localBoundServerId ?? localNodeStatus?.localBoundServerId ?? null;
    const matched = (targetNodeId ? machineAll.find((m) => m.nodeId === targetNodeId) : undefined)
      ?? (targetBoundServerId ? machineAll.find((m) => m.hostServerId === targetBoundServerId) : undefined);
    if (matched?.nodeId && matched.online === true) {
      completeLocalNodeActivation(
        pendingLocalNodeActivation.epoch,
        pendingLocalNodeActivation,
        pendingLocalNodeActivation.mode,
        { nodeId: matched.nodeId, displayName: matched.displayName },
      );
      return;
    }
    if (Date.now() >= pendingLocalNodeActivation.deadlineAt) {
      invalidatePendingLocalNodeActivation();
      setLocalNodeInstallError(t('target_machine.error.online_timeout'));
    }
  }, [
    completeLocalNodeActivation,
    invalidatePendingLocalNodeActivation,
    isLocalNodeActivationContextValid,
    localNodeStatus?.localBoundServerId,
    localNodeStatus?.nodeId,
    machineAll,
    pendingLocalNodeActivation,
    t,
  ]);

  useEffect(() => {
    if (!pendingLocalNodeActivation) return;
    const pendingSnapshot = pendingLocalNodeActivation;
    const timer = window.setInterval(() => {
      const h = pendingLocalNodeActivationHandlersRef.current;
      if (!h.isLocalNodeActivationContextValid(pendingSnapshot.epoch, pendingSnapshot)) {
        setPendingLocalNodeActivation(null);
        return;
      }
      if (Date.now() >= pendingSnapshot.deadlineAt) {
        h.invalidatePendingLocalNodeActivation();
        setLocalNodeInstallError(h.t('target_machine.error.online_timeout'));
        return;
      }
      h.refreshLocalNodeStatus();
      void h.refetchMachines().then((nextList) => {
        if (!nextList) return;
        const latest = pendingLocalNodeActivationHandlersRef.current;
        if (!latest.isLocalNodeActivationContextValid(pendingSnapshot.epoch, pendingSnapshot)) {
          return;
        }
        const pollNodeId = pendingSnapshot.nodeId ?? latest.localNodeStatus?.nodeId ?? null;
        const pollBoundServerId = pendingSnapshot.localBoundServerId ?? latest.localNodeStatus?.localBoundServerId ?? null;
        const onlineMatch = (pollNodeId ? nextList.find((m) => m.nodeId === pollNodeId) : undefined)
          ?? (pollBoundServerId ? nextList.find((m) => m.hostServerId === pollBoundServerId) : undefined);
        if (onlineMatch?.nodeId && onlineMatch.online === true) {
          latest.completeLocalNodeActivation(
            pendingSnapshot.epoch,
            pendingSnapshot,
            pendingSnapshot.mode,
            { nodeId: onlineMatch.nodeId, displayName: onlineMatch.displayName },
          );
        }
      }).catch(() => {});
    }, 1200);
    return () => window.clearInterval(timer);
  }, [pendingLocalNodeActivation]);

  const activateInlinePinnedEntry = useCallback((entry: PinnedMachineEntry): boolean => {
    const isMerged = entry.kind === 'this_computer_agent_node';
    const isAgent = entry.kind === 'agent_node';
    const label = entry.kind === 'this_computer'
      ? t('target_machine.this_computer')
      : isMerged
        ? t('target_machine.this_computer_agent_node')
        : t('target_machine.agent_node');
    if (entry.nodeId) {
      const savedButtonSelection = consumeButtonPickerSelection('machine');
      const recordedRange = consumeInlineTriggerRange('machine', ['machine']);
      setMachinePickerOpen(false);
      setMachineQuery('');
      insertMachineMarker(
        entry.nodeId,
        entry.displayName || label,
        savedButtonSelection,
        recordedRange,
        entry.machine?.capabilities,
      );
      return true;
    }
    if ((isAgent || isMerged) && entry.agentServerName) {
      const savedButtonSelection = consumeButtonPickerSelection('machine');
      const recordedRange = consumeInlineTriggerRange('machine', ['machine']);
      setMachinePickerOpen(false);
      setMachineQuery('');
      insertAgentHostLabel(entry.agentServerName, savedButtonSelection, recordedRange);
      return true;
    }
    if (entry.kind === 'this_computer' && (entry.needsInstall || entry.canRebindToCurrentServer)) {
      void handleEnableThisComputer('inline', entry.canRebindToCurrentServer ? (entry.identityServerOrigin ?? '') : null);
      return true;
    }
    return false;
  }, [consumeButtonPickerSelection, consumeInlineTriggerRange, handleEnableThisComputer, insertAgentHostLabel, insertMachineMarker, t]);

  const toComposerReference = useCallback((path: string) => {
    const cwd = activeSession?.projectDir;
    if (cwd) {
      const unixPrefix = `${cwd}/`;
      const winPrefix = `${cwd}\\`;
      if (path.startsWith(unixPrefix)) return `@${path.slice(unixPrefix.length)}`;
      if (path.startsWith(winPrefix)) return `@${path.slice(winPrefix.length).replace(/\\/g, '/')}`;
    }
    return `@${path.replace(/\\/g, '/')}`;
  }, [activeSession?.projectDir]);

  const openSpecChangesPath = useMemo(() => {
    const cwd = activeSession?.projectDir
      ?? (isShareScopedSession ? FS_SESSION_ROOT_PATH : undefined);
    if (!cwd) return null;
    return `${cwd.replace(/[\\/]+$/, '')}/openspec/changes`;
  }, [activeSession?.projectDir, isShareScopedSession]);
  const openSpecChangeListCacheKey = useMemo(() => (
    openSpecChangesPath ? buildOpenSpecChangeListCacheKey(serverId, openSpecChangesPath) : null
  ), [openSpecChangesPath, serverId]);

  const openOpenSpecChangeFolder = useCallback((changeName: string) => {
    if (!openSpecChangesPath) return;
    setOpenSpecFolderPath(`${openSpecChangesPath}/${changeName}`);
    setOpenSpecAuditMenu(null);
    setOpenSpecProposeMenuOpen(false);
    setOpenSpecExecuteMenu(null);
    setOpenSpecAutoLauncherChange(null);
    setOpenSpecOpen(false);
  }, [openSpecChangesPath]);

  const openOpenSpecAutoLauncher = useCallback((changeName: string) => {
    cancelOpenSpecAutoDispatch();
    setOpenSpecAuditMenu(null);
    setOpenSpecProposeMenuOpen(false);
    setOpenSpecExecuteMenu(null);
    setOpenSpecAutoLauncherChange(changeName);
  }, [cancelOpenSpecAutoDispatch]);

  const openP2pConfigPanel = useCallback((tab: P2pConfigTab = 'participants') => {
    const open = () => {
      setP2pConfigInitialTab(tab);
      setP2pConfigOpen(true);
    };
    if (onVersionSensitiveAction) onVersionSensitiveAction(t('p2p.settings_title', 'Team settings'), open);
    else open();
  }, [onVersionSensitiveAction, t]);

  const refreshOpenSpecChanges = useCallback(() => {
    clearOpenSpecRequestTimer();
    openSpecRequestIdRef.current = null;
    openSpecTaskStatsRequestIdRef.current = null;
    if (!ws || !openSpecChangesPath) {
      setOpenSpecLoading(false);
      setOpenSpecChanges([]);
      setOpenSpecError(null);
      return;
    }
    const cached = openSpecChangeListCacheKey
      ? openSpecChangeListCacheRef.current.get(openSpecChangeListCacheKey)
      : undefined;
    if (cached) {
      setOpenSpecChanges(cached.changes);
    }
    setOpenSpecLoading(true);
    setOpenSpecError(null);
    let requestId: string;
    try {
      requestId = ws.fsListDir(openSpecChangesPath, false, false);
    } catch {
      setOpenSpecLoading(false);
      if (!cached) setOpenSpecChanges([]);
      setOpenSpecError(t('openspec.load_unavailable'));
      return;
    }
    openSpecRequestIdRef.current = requestId;
    openSpecRequestTimerRef.current = setTimeout(() => {
      if (openSpecRequestIdRef.current !== requestId) return;
      openSpecRequestIdRef.current = null;
      openSpecTaskStatsRequestIdRef.current = null;
      openSpecRequestTimerRef.current = null;
      setOpenSpecLoading(false);
      if (!cached) setOpenSpecChanges([]);
      setOpenSpecError(t('openspec.load_timeout'));
    }, OPENSPEC_LIST_REQUEST_TIMEOUT_MS);
  }, [clearOpenSpecRequestTimer, openSpecChangeListCacheKey, openSpecChangesPath, t, ws]);

  const insertOpenSpecPrompt = useCallback((kind: 'audit_implementation' | 'audit_spec' | 'implement' | 'propose_from_discussion' | 'propose_from_description', reference?: string) => {
    const prompt = kind === 'audit_implementation'
      ? t('openspec.audit_implementation_prompt', { reference })
      : kind === 'audit_spec'
        ? t('openspec.audit_spec_prompt', { reference })
        : kind === 'implement'
          ? t('openspec.implement_prompt', { reference })
          : kind === 'propose_from_discussion'
            ? t('openspec.propose_from_discussion_prompt')
            : t('openspec.propose_from_description_prompt');
    appendToInput([prompt]);
  }, [t]);

  const openSpecDropdownStyle = useMemo(() => {
    if (!openSpecOpen || typeof window === 'undefined') return undefined;
    const rect = (openSpecButtonRef.current ?? openSpecRef.current)?.getBoundingClientRect();
    if (!rect) {
      // Fallback: position at bottom-right so portaled dropdown is never off-screen
      return { position: 'fixed', bottom: '60px', right: '12px', maxHeight: 'calc(var(--imcodes-ui-vh, 100vh) * 0.6)', zIndex: 2147483646 } as const;
    }
    const availableHeight = Math.max(96, Math.floor(rect.top - 12));
    if (window.innerWidth > 640) {
      const rightOffset = Math.max(window.innerWidth - rect.right, 8);
      return {
        position: 'fixed',
        right: rightOffset,
        bottom: Math.max(window.innerHeight - rect.top + 4, 8),
        maxHeight: `${availableHeight}px`,
        maxWidth: `${window.innerWidth - rightOffset - 8}px`,
        zIndex: 2147483646,
      } as const;
    }
    return {
      ...getAnchoredOverlayStyle(rect, window.innerWidth - 16, window.innerWidth, window.innerHeight),
      zIndex: 2147483646,
    } as const;
  }, [openSpecLayoutTick, openSpecOpen]);

  const isOpenSpecMobile = useMemo(
    () => typeof window !== 'undefined' && window.innerWidth <= 640,
    [openSpecLayoutTick, openSpecOpen],
  );

  const getOpenSpecSubmenuStyle = useCallback((trigger: HTMLElement | null, minWidth: number): React.CSSProperties => {
    if (!trigger || typeof window === 'undefined') {
      // Fallback: position at center-bottom so portaled submenu is never off-screen
      return { position: 'fixed', bottom: '80px', left: '50%', transform: 'translateX(-50%)', minWidth: `${minWidth}px`, zIndex: 2147483647 } as React.CSSProperties;
    }
    return {
      ...getAnchoredOverlayStyle(trigger.getBoundingClientRect(), minWidth, window.innerWidth, window.innerHeight),
      zIndex: 2147483647,
    } as React.CSSProperties;
  }, []);

  const renderOpenSpecSubmenu = useCallback((content: ComponentChildren, trigger: HTMLElement | null, minWidth: number) => {
    if (isOpenSpecMobile) {
      return (
        <div class="menu-dropdown openspec-submenu openspec-submenu-inline">
          {content}
        </div>
      );
    }
    if (typeof document === 'undefined') return null;
    return createPortal(
      <div
        class="menu-dropdown openspec-submenu"
        ref={openSpecSubmenuRef}
        style={getOpenSpecSubmenuStyle(trigger, minWidth)}
      >
        {content}
      </div>,
      document.body,
    );
  }, [getOpenSpecSubmenuStyle, isOpenSpecMobile]);

  const renderP2pDropdown = useCallback((content: ComponentChildren) => {
    const dropdown = (
      <div class="menu-dropdown menu-dropdown-p2p" ref={p2pDropdownRef} data-testid="p2p-dropdown">
        {content}
      </div>
    );
    if (isOpenSpecMobile && typeof document !== 'undefined') {
      return createPortal(dropdown, document.body);
    }
    return dropdown;
  }, [isOpenSpecMobile]);

  const renderOpenSpecDropdown = useCallback((content: ComponentChildren) => {
    if (isOpenSpecMobile) {
      if (typeof document === 'undefined') return null;
      return createPortal(
        <div
          class="menu-dropdown menu-dropdown-openspec menu-dropdown-openspec-inline"
          ref={openSpecDropdownRef}
        >
          <div class="openspec-mobile-header">
            <span class="openspec-mobile-title">{t('openspec.title')}</span>
            <button
              class="openspec-mobile-close"
              onClick={() => {
                clearOpenSpecRequestTimer();
                openSpecRequestIdRef.current = null;
                openSpecTaskStatsRequestIdRef.current = null;
                setOpenSpecLoading(false);
                setOpenSpecOpen(false);
                setOpenSpecAuditMenu(null);
                setOpenSpecProposeMenuOpen(false);
                setOpenSpecExecuteMenu(null);
              }}
            >
              ✕
            </button>
          </div>
          {content}
        </div>,
        document.body,
      );
    }
    if (typeof document === 'undefined') return null;
    return createPortal(
      <div
        class="menu-dropdown menu-dropdown-openspec"
        ref={openSpecDropdownRef}
        style={openSpecDropdownStyle}
      >
        {content}
      </div>,
      document.body,
    );
  }, [clearOpenSpecRequestTimer, isOpenSpecMobile, openSpecDropdownStyle, t]);

  useEffect(() => {
    if (!openSpecOpen || typeof window === 'undefined') return;
    const refreshLayout = () => setOpenSpecLayoutTick((tick) => tick + 1);
    const viewport = window.visualViewport;
    window.addEventListener('resize', refreshLayout);
    viewport?.addEventListener('resize', refreshLayout);
    viewport?.addEventListener('scroll', refreshLayout);
    return () => {
      window.removeEventListener('resize', refreshLayout);
      viewport?.removeEventListener('resize', refreshLayout);
      viewport?.removeEventListener('scroll', refreshLayout);
    };
  }, [openSpecOpen]);

  useEffect(() => {
    if (!modelOpen || typeof window === 'undefined') return;
    const refreshLayout = () => setModelLayoutTick((tick) => tick + 1);
    const viewport = window.visualViewport;
    window.addEventListener('resize', refreshLayout);
    window.addEventListener('scroll', refreshLayout, true);
    viewport?.addEventListener('resize', refreshLayout);
    viewport?.addEventListener('scroll', refreshLayout);
    return () => {
      window.removeEventListener('resize', refreshLayout);
      window.removeEventListener('scroll', refreshLayout, true);
      viewport?.removeEventListener('resize', refreshLayout);
      viewport?.removeEventListener('scroll', refreshLayout);
    };
  }, [modelOpen]);

  const modelDropdownStyle = useMemo((): JSX.CSSProperties | undefined => {
    if (!modelOpen || typeof window === 'undefined') return undefined;
    const trigger = modelButtonRef.current ?? modelRef.current;
    if (!trigger) return undefined;
    const rect = trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const effectiveWidth = viewport?.width ? Math.min(window.innerWidth, viewport.width) : window.innerWidth;
    return computeModelDropdownStyle(rect, {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      visualViewportWidth: viewport?.width,
      visualViewportHeight: viewport?.height,
      visualViewportOffsetTop: viewport?.offsetTop,
      visualViewportOffsetLeft: viewport?.offsetLeft,
      safeAreaTop: readSafeAreaTopPx(),
      safeAreaBottom: readSafeAreaBottomPx(),
      safeAreaLeft: readSafeAreaLeftPx(),
      safeAreaRight: readSafeAreaRightPx(),
    }, quickSdkSplitAllowed ? resolveQuickSdkDropdownOptions(effectiveWidth) : undefined);
  }, [modelLayoutTick, modelOpen, quickSdkSplitAllowed]);

  const renderModelDropdown = useCallback((content: ComponentChildren) => {
    const dropdown = (
      <div
        class="menu-dropdown menu-dropdown-models"
        ref={modelDropdownRef}
        style={modelDropdownStyle}
      >
        {content}
      </div>
    );
    if (typeof document !== 'undefined') {
      return createPortal(dropdown, document.body);
    }
    return dropdown;
  }, [modelDropdownStyle]);

  const activeSub = (subSessions ?? []).find((s) => s.sessionName === activeSession?.name);
  const rootSession = activeSub?.parentSession || activeSession?.name || '';
  const quickDelegationTeamMembers = useMemo(() => new Set(
    p2pSavedConfig?.sessions
      ? getEnabledP2pMemberNames(p2pSavedConfig.sessions, { scopeSession: rootSession })
      : [],
  ), [p2pSavedConfig, rootSession]);
  const quickDelegationCandidates = useMemo<QuickAgentDelegationCandidate[]>(() => {
    // Match the ordinary @agent picker: the current root session and its
    // direct sub-sessions form one delegation group. `session.project` is not
    // a safe UI scope here because daemon worker records can share the project
    // name while belonging to hidden/legacy session generations.
    if (!activeSession?.name || !rootSession) return [];
    const byName = new Map<string, QuickAgentDelegationCandidate>();
    const add = (candidate: QuickAgentDelegationCandidate) => {
      if (candidate.sessionName === activeSession?.name) return;
      if (candidate.agentType === 'shell' || candidate.agentType === 'script') return;
      if (!byName.has(candidate.sessionName)) byName.set(candidate.sessionName, candidate);
    };
    for (const session of sessions ?? []) {
      if (session.name !== rootSession) continue;
      add({
        sessionName: session.name,
        agentType: session.agentType,
        label: session.label,
        model: resolveEffectiveSessionModel(session),
        teamMember: quickDelegationTeamMembers.has(session.name),
      });
    }
    for (const session of subSessions ?? []) {
      if (session.parentSession !== rootSession) continue;
      add({
        sessionName: session.sessionName,
        agentType: session.type,
        label: session.label,
        model: resolveEffectiveSessionModel(session),
        teamMember: quickDelegationTeamMembers.has(session.sessionName),
      });
    }
    return [...byName.values()];
  }, [activeSession?.name, quickDelegationTeamMembers, rootSession, sessions, subSessions]);

  // ── Dedicated execution routing preference ──────────────────────────────
  // Reads the SHARED preference (the same one Team Settings edits). Generic
  // execution dispatch now lives in UsageFooter; SessionControls still
  // consumes the preference for P2P/Team and
  // OpenSpec-specific execution surfaces.
  const executionRouting = useExecutionRouting(serverId ?? null);
  const configuredExecutionSession = executionRouting.templateSessionName;
  const executionSessionDisplayName = useMemo(() => {
    if (!configuredExecutionSession) return null;
    const sub = (subSessions ?? []).find((s) => s.sessionName === configuredExecutionSession);
    if (sub && !isExecutionCloneTemplateLike(sub)) return buildExecutionTemplateLabel({
      shortName: sub.label || sub.sessionName.split('_').pop() || sub.sessionName,
      agentType: sub.type,
      ccPreset: sub.ccPresetId,
      qwenModel: sub.qwenModel,
      requestedModel: sub.requestedModel,
      activeModel: sub.activeModel,
      modelDisplay: sub.modelDisplay,
    });
    return null;
  }, [configuredExecutionSession, subSessions]);
  const hasValidExecutionDefault = Boolean(
    configuredExecutionSession
    && executionSessionDisplayName
    && configuredExecutionSession !== activeSession?.name,
  );

  // ── OpenSpec left-panel Execute dropdown routing (task 2.4) ──────────────
  // Unlike the GENERIC dropdown, the OpenSpec Execute dropdown is an ACTION +
  // contextual-editor surface for the SAME shared dedicated-execution-routing
  // preference. It:
  //   - pins the valid saved execution template session FIRST,
  //   - lists eligible non-current / non-main sub-sessions below it,
  //   - can SET or CLEAR the shared default (clear is allowed HERE per design
  //     Decision 2 — it is NOT allowed in the generic dropdown), and
  //   - dispatches the OpenSpec-specific implement prompt (current change) to a
  //     chosen session.
  // Eligibility is DAEMON-AUTHORITATIVE (`executionTemplateEligible` + reason);
  // the UI renders the flag and never recomputes eligibility client-side. This
  // mirrors the P2pConfigPanel template scan.
  const openSpecExecutionTemplateScan = useMemo(() => {
    const eligible: Array<{ sessionName: string; shortName: string; sdk: string; preset: string | null; model: string | null }> = [];
    const seen = new Set<string>();
    const push = (sessionName: string, shortName: string, sdk: string, preset: string | null, model: string | null) => {
      if (seen.has(sessionName)) return;
      seen.add(sessionName);
      eligible.push({ sessionName, shortName, sdk, preset, model });
    };
    // GROUP-SCOPED: execution targets are attached non-main sub-sessions only.
    // Main sessions (brain/orchestrator/worker `wN`) are not execution templates.
    // Attached sub-sessions of THIS group only (strict parentSession === group root;
    // a sub-session with no/other parent is NOT in the current group and is excluded).
    for (const s of subSessions ?? []) {
      if (OPENSPEC_EXEC_EXCLUDED_TYPES.has(s.type)) continue;
      if (s.sessionName === activeSession?.name) continue;
      if (!rootSession || s.parentSession !== rootSession) continue;
      if (isExecutionCloneTemplateLike(s)) continue;
      if (s.executionTemplateEligible === false) continue;
      push(
        s.sessionName,
        s.label || s.sessionName.split('_').pop() || s.sessionName,
        s.type,
        s.ccPresetId ?? null,
        resolveEffectiveSessionModel(s) ?? null,
      );
    }
    return eligible;
  }, [subSessions, activeSession?.name, rootSession]);

  // The pinned/default item: the saved template, but only when it still resolves
  // to a valid (display-resolvable, non-current) session in this project.
  const openSpecPinnedExecutionSession = useMemo(() => {
    if (!hasValidExecutionDefault || !configuredExecutionSession || !executionSessionDisplayName) return null;
    const sub = (subSessions ?? []).find((s) => s.sessionName === configuredExecutionSession);
    if (!sub || isExecutionCloneTemplateLike(sub)) return null;
    return {
      sessionName: configuredExecutionSession,
      shortName: sub.label || sub.sessionName.split('_').pop() || sub.sessionName,
      sdk: sub.type,
      preset: sub.ccPresetId ?? null,
      model: resolveEffectiveSessionModel(sub) ?? null,
    };
  }, [hasValidExecutionDefault, configuredExecutionSession, executionSessionDisplayName, subSessions]);

  // Eligible sessions to list BELOW the pinned default (de-duplicated against it).
  const openSpecExecutionCandidates = useMemo(() => (
    openSpecExecutionTemplateScan.filter((c) => c.sessionName !== openSpecPinnedExecutionSession?.sessionName)
  ), [openSpecExecutionTemplateScan, openSpecPinnedExecutionSession]);

  // Dispatch the OpenSpec implement prompt for `changeNameArg` to `target`.
  // This is OpenSpec-specific wording (reuses `openspec.implement_prompt`), in
  // contrast to the generic dispatch above. Reuses the plain cross-session send.
  // The change is now always known per-row (passed in by the Execute button).
  const dispatchOpenSpecExecution = useCallback((target: string, changeNameArg: string) => {
    if (!ws || !openSpecChangesPath || !changeNameArg || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return;
    const reference = toComposerReference(`${openSpecChangesPath}/${changeNameArg}`);
    const prompt = t('openspec.implement_prompt', { reference });
    ws.sendSessionMessage(target, prompt);
  }, [ws, serverId, normalizedPropRelayOrigin, openSpecChangesPath, toComposerReference, t]);

  // Build the per-change Execute dropdown content. Same dispatch/set-default/
  // clear menu the global footer used to render, but the change is bound per
  // row so there is no "no change selected" state and no disabled guards.
  const buildOpenSpecExecuteMenuContent = useCallback((changeName: string): ComponentChildren => (
    <div role="menu" data-testid={`openspec-execute-menu-${changeName}`}>
      <div class="p2p-menu-section-label">{t('openspec.execute.dispatch_heading')}</div>
      {openSpecPinnedExecutionSession && (
        <button
          type="button"
          role="menuitem"
          class="menu-item openspec-execute-pinned"
          data-testid="openspec-execute-pinned"
          onClick={() => {
            dispatchOpenSpecExecution(openSpecPinnedExecutionSession.sessionName, changeName);
            setOpenSpecExecuteMenu(null);
            setOpenSpecOpen(false);
          }}
        >
          <span aria-hidden="true">★ </span>
          {t('openspec.execute.dispatch_to', { name: formatExecLabel(openSpecPinnedExecutionSession.shortName, openSpecPinnedExecutionSession.sdk, openSpecPinnedExecutionSession.preset, openSpecPinnedExecutionSession.model) })}
        </button>
      )}
      {openSpecExecutionCandidates.map((candidate) => (
        <button
          key={candidate.sessionName}
          type="button"
          role="menuitem"
          class="menu-item"
          data-testid={`openspec-execute-session-${candidate.sessionName}`}
          onClick={() => {
            dispatchOpenSpecExecution(candidate.sessionName, changeName);
            setOpenSpecExecuteMenu(null);
            setOpenSpecOpen(false);
          }}
        >
          {t('openspec.execute.dispatch_to', { name: formatExecLabel(candidate.shortName, candidate.sdk, candidate.preset, candidate.model) })}
        </button>
      ))}
      {!openSpecPinnedExecutionSession && openSpecExecutionCandidates.length === 0 && (
        <div class="p2p-menu-section-label openspec-section-meta" data-testid="openspec-execute-empty">
          {t('openspec.execute.no_sessions')}
        </div>
      )}
      <div class="openspec-execute-divider" role="separator" />
      <div class="p2p-menu-section-label">{t('openspec.execute.default_heading')}</div>
      {openSpecExecutionCandidates.map((candidate) => (
        <button
          key={`set-${candidate.sessionName}`}
          type="button"
          role="menuitem"
          class="menu-item"
          data-testid={`openspec-execute-set-${candidate.sessionName}`}
          onClick={() => {
            void executionRouting.setTemplateSessionName(candidate.sessionName);
            setOpenSpecExecuteMenu(null);
          }}
        >
          {t('openspec.execute.set_default', { name: formatExecLabel(candidate.shortName, candidate.sdk, candidate.preset, candidate.model) })}
        </button>
      ))}
      {openSpecPinnedExecutionSession && (
        <button
          type="button"
          role="menuitem"
          class="menu-item openspec-execute-clear"
          data-testid="openspec-execute-clear"
          onClick={() => {
            void executionRouting.setTemplateSessionName(null);
            setOpenSpecExecuteMenu(null);
          }}
        >
          {t('openspec.execute.clear_default')}
        </button>
      )}
    </div>
  ), [t, openSpecPinnedExecutionSession, openSpecExecutionCandidates, dispatchOpenSpecExecution, executionRouting]);

  const hasConfiguredP2pParticipants = useMemo(() => {
    if (!p2pSavedConfig?.sessions) return false;
    return getEnabledP2pMemberNames(p2pSavedConfig.sessions, { scopeSession: rootSession }).length > 0;
  }, [p2pSavedConfig, rootSession]);

  // A session that is itself an enabled P2P participant ("member") must not
  // start its own Team discussion from its Team dropdown — discussions spawn
  // their own sub-sessions, so a member launching one would nest the team
  // under a participant. The host/root session (the launcher) is never a
  // member. When this is true we reject the combo/workflow launch and steer
  // the user to start the discussion from another (non-member) session.
  const isCurrentSessionP2pMember = useMemo(() => {
    const name = activeSession?.name;
    if (!name || name === rootSession) return false;
    const entry = sanitizeP2pSavedConfig(p2pSavedConfig ?? { sessions: {}, rounds: 1 }, { scopeSession: rootSession }).sessions[name];
    return !!entry?.enabled && entry.mode !== 'skip';
  }, [activeSession?.name, rootSession, p2pSavedConfig]);

  // P2P config is per server + main-session (sub-sessions follow parent), stored on server for cross-device sync.
  const p2pConfigKey = rootSession ? p2pSessionConfigPrefKey(rootSession, serverId) : null;
  const p2pSavedConfigPref = usePref<P2pSavedConfig>(p2pConfigKey, {
    legacyKey: rootSession ? p2pSessionConfigLegacyPrefKeys(rootSession) : undefined,
    parse: parseP2pSavedConfig,
    serialize: serializeP2pSavedConfig,
  });
  const lastDaemonP2pSyncRef = useRef<string>('');
  const pendingP2pConfigSavesRef = useRef<Map<string, PendingP2pConfigSave>>(new Map());
  const resolvePendingP2pConfigSave = useCallback((requestId: string, result: P2pConfigPersistResult) => {
    const pending = pendingP2pConfigSavesRef.current.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingP2pConfigSavesRef.current.delete(requestId);
    pending.resolve(result);
  }, []);
  const rejectAllPendingP2pConfigSaves = useCallback((error: string) => {
    for (const [requestId, pending] of pendingP2pConfigSavesRef.current.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error });
      pendingP2pConfigSavesRef.current.delete(requestId);
    }
  }, []);
  const persistP2pConfigToDaemon = useCallback((
    scopeSession: string,
    config: P2pSavedConfig,
    options?: { awaitAck?: boolean },
  ): Promise<P2pConfigPersistResult> => {
    if (!ws || !canSharedSessionSend || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) {
      return Promise.resolve({ ok: false, error: P2P_CONFIG_ERROR.SAVE_TIMEOUT });
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? `p2p-config-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const awaitAck = options?.awaitAck !== false;
    if (!awaitAck) {
      try {
        ws.send({ type: P2P_CONFIG_MSG.SAVE, requestId, scopeSession, config });
        return Promise.resolve({ ok: true });
      } catch {
        return Promise.resolve({ ok: false, error: P2P_CONFIG_ERROR.SAVE_TIMEOUT });
      }
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolvePendingP2pConfigSave(requestId, { ok: false, error: P2P_CONFIG_ERROR.SAVE_TIMEOUT });
      }, 3000);
      pendingP2pConfigSavesRef.current.set(requestId, { resolve, timer });
      try {
        ws.send({ type: P2P_CONFIG_MSG.SAVE, requestId, scopeSession, config });
      } catch {
        resolvePendingP2pConfigSave(requestId, { ok: false, error: P2P_CONFIG_ERROR.SAVE_TIMEOUT });
      }
    });
  }, [canSharedSessionSend, normalizedPropRelayOrigin, resolvePendingP2pConfigSave, serverId, ws]);

  const handleP2pDropdownRoundsChange = useCallback((nextRounds: number) => {
    const cfg: P2pSavedConfig = sanitizeP2pSavedConfig({
      ...(p2pSavedConfig ?? { sessions: {}, rounds: 1 }),
      rounds: nextRounds,
      updatedAt: Date.now(),
    }, { scopeSession: rootSession });
    setP2pSavedConfig(cfg);
    void p2pSavedConfigPref.save(cfg).catch(() => {});
    if (rootSession) {
      void persistP2pConfigToDaemon(rootSession, cfg, { awaitAck: false });
    }
  }, [p2pSavedConfig, p2pSavedConfigPref, persistP2pConfigToDaemon, rootSession]);

  useEffect(() => {
    setP2pSavedConfig(p2pSavedConfigPref.value
      ? sanitizeP2pSavedConfig(p2pSavedConfigPref.value, { scopeSession: rootSession })
      : null);
  }, [p2pSavedConfigPref.value, rootSession]);

  useEffect(() => {
    if (!ws || !rootSession || !p2pSavedConfig) return;
    const signature = `${serverId ?? ''}:${rootSession}:${JSON.stringify(p2pSavedConfig)}`;
    if (lastDaemonP2pSyncRef.current === signature) return;
    void persistP2pConfigToDaemon(rootSession, p2pSavedConfig, { awaitAck: false }).then((result) => {
      if (result.ok) {
        lastDaemonP2pSyncRef.current = signature;
      }
    });
  }, [persistP2pConfigToDaemon, rootSession, p2pSavedConfig, serverId, ws]);

  useEffect(() => {
    return () => {
      rejectAllPendingP2pConfigSaves(P2P_CONFIG_ERROR.SAVE_TIMEOUT);
    };
  }, [rejectAllPendingP2pConfigSaves]);

  useEffect(() => {
    if (!ws) return;
    return ws.onMessage((msg: ServerMessage) => {
      if (msg.type === P2P_CONFIG_MSG.SAVE_RESPONSE) {
        resolvePendingP2pConfigSave(msg.requestId, { ok: msg.ok, error: msg.error });
        return;
      }
      if (msg.type === DAEMON_MSG.DISCONNECTED || (msg.type === 'session.event' && msg.event === 'disconnected')) {
        const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
        if (scopedWs) {
          promoteAwaitingQueuedEntriesForTarget({
            externalRelayOrigin: normalizedPropRelayOrigin,
            accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
            serverId,
          }, scopedWs);
        }
        if (msg.type !== DAEMON_MSG.DISCONNECTED) return;
        rejectAllPendingP2pConfigSaves(P2P_CONFIG_ERROR.SAVE_TIMEOUT);
        if (openSpecRequestIdRef.current) {
          clearOpenSpecRequestTimer();
          openSpecRequestIdRef.current = null;
          openSpecTaskStatsRequestIdRef.current = null;
          setOpenSpecLoading(false);
          setOpenSpecError(t('openspec.load_unavailable'));
        }
        return;
      }
      if (msg.type === DAEMON_MSG.RECONNECTED || (msg.type === 'session.event' && msg.event === 'connected')) {
        const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
        if (scopedWs) {
          scheduleCoalescedTargetFlush({
            externalRelayOrigin: normalizedPropRelayOrigin,
            accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
            serverId,
          }, { force: true, ws: scopedWs });
        }
      }
      if (msg.type === DAEMON_MSG.RECONNECTED) {
        lastDaemonP2pSyncRef.current = '';
        if (rootSession && p2pSavedConfig) {
          void persistP2pConfigToDaemon(rootSession, p2pSavedConfig, { awaitAck: false }).then((result) => {
            if (result.ok) {
              lastDaemonP2pSyncRef.current = `${serverId ?? ''}:${rootSession}:${JSON.stringify(p2pSavedConfig)}`;
            }
          });
        }
        if (openSpecOpen) refreshOpenSpecChanges();
        return;
      }
      if (msg.type !== 'fs.ls_response') return;
      const statsRequestId = openSpecTaskStatsRequestIdRef.current;
      if (statsRequestId && msg.requestId === statsRequestId) {
        openSpecTaskStatsRequestIdRef.current = null;
        if (msg.status !== 'ok') return;
        const stats = collectOpenSpecTaskStats(msg.entries);
        if (openSpecChangesPath && stats.size > 0) {
          for (const [changeName, taskStats] of stats.entries()) {
            openSpecTaskStatsCacheRef.current.set(openSpecTaskStatsCacheKey(openSpecChangesPath, changeName), taskStats);
          }
        }
        setOpenSpecChanges((current) => {
          const next = mergeOpenSpecTaskStats(current, stats);
          if (openSpecChangeListCacheKey && next.length > 0) {
            openSpecChangeListCacheRef.current.set(openSpecChangeListCacheKey, { changes: next });
          }
          return next;
        });
        return;
      }
      const requestId = openSpecRequestIdRef.current;
      if (!requestId || msg.requestId !== requestId) return;
      openSpecRequestIdRef.current = null;
      clearOpenSpecRequestTimer();
      setOpenSpecLoading(false);
      if (msg.status === 'error') {
        const errorText = msg.error ?? null;
        if (errorText === FS_READ_ERROR_CODES.FORBIDDEN_PATH || /enoent|not found|no such file/i.test(errorText ?? '')) {
          if (openSpecChangeListCacheKey) openSpecChangeListCacheRef.current.delete(openSpecChangeListCacheKey);
          setOpenSpecChanges([]);
          setOpenSpecError(null);
          return;
        }
        setOpenSpecError(formatOpenSpecLoadError(errorText));
        return;
      }
      const changes = (msg.entries ?? [])
        .filter((entry) => entry.isDir && !OPENSPEC_NON_CHANGE_DIR_NAMES.has(entry.name))
        .map((entry) => ({
          name: entry.name,
          taskStats: openSpecChangesPath
            ? openSpecTaskStatsCacheRef.current.get(openSpecTaskStatsCacheKey(openSpecChangesPath, entry.name))
            : undefined,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      setOpenSpecChanges(changes);
      if (openSpecChangeListCacheKey) {
        openSpecChangeListCacheRef.current.set(openSpecChangeListCacheKey, { changes });
      }
      setOpenSpecError(null);
      if (ws && openSpecChangesPath && changes.length > 0) {
        try {
          openSpecTaskStatsRequestIdRef.current = ws.fsListDir(openSpecChangesPath, false, false, { includeOpenSpecTaskStats: true });
        } catch {
          openSpecTaskStatsRequestIdRef.current = null;
        }
      }
    });
  }, [clearOpenSpecRequestTimer, formatOpenSpecLoadError, openSpecChangeListCacheKey, openSpecChangesPath, openSpecOpen, persistP2pConfigToDaemon, p2pSavedConfig, refreshOpenSpecChanges, rejectAllPendingP2pConfigSaves, resolvePendingP2pConfigSave, rootSession, serverId, t, ws]);

  useEffect(() => {
    if (!hasConfiguredP2pParticipants && isComboMode(p2pMode)) {
      setP2pMode('solo');
    }
  }, [hasConfiguredP2pParticipants, p2pMode]);

  /** Build a short display label for the input box — prefer sub-session label over raw ID. */
  const buildAgentLabel = (session: string, mode: string) => {
    const modeLabel = mode === P2P_CONFIG_MODE
      ? t('p2p.mode_config')
      : t(`p2p.mode.${mode}`);
    if (session === '__all__') return `@@all(${modeLabel})`;
    const sub = (subSessions ?? []).find(s => s.sessionName === session);
    const display = sub?.label || session.replace(/^deck_sub_/, '');
    return `@@${display}(${modeLabel})`;
  };

  const buildDelegateLabel = useCallback((session: string) => {
    const sub = (subSessions ?? []).find(s => s.sessionName === session);
    const main = (sessions ?? []).find(s => s.name === session);
    return sub?.label || main?.label || session.replace(/^deck_sub_/, '').split('_').pop() || session;
  }, [sessions, subSessions]);

  /** Pending @-selected P2P targets + their display labels for removal at send time. */
  const pendingAtTargetsRef = useRef<PendingAtTarget[]>([]);
  /** Custom config/rounds override from @@all+ picker (cleared on send). */
  const pendingConfigOverrideRef = useRef<{ config: P2pSavedConfig; rounds: number; modeOverride: string } | null>(null);

  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * Extract @-picked agent targets in the order they appear in the textbox.
   * This lets users reorder or delete @@agent(mode) labels manually before send.
   */
  const extractOrderedAtTargets = (text: string, pendingTargets: PendingAtTarget[]) => {
    if (pendingTargets.length === 0) return { orderedTargets: [] as PendingAtTarget[], cleanText: text };

    const labelQueues = new Map<string, PendingAtTarget[]>();
    for (const target of pendingTargets) {
      const queue = labelQueues.get(target.label);
      if (queue) queue.push(target);
      else labelQueues.set(target.label, [target]);
    }

    const labels = [...labelQueues.keys()].sort((a, b) => b.length - a.length);
    if (labels.length === 0) return { orderedTargets: [] as PendingAtTarget[], cleanText: text };

    const matcher = new RegExp(labels.map(escapeRegExp).join('|'), 'g');
    const orderedTargets: PendingAtTarget[] = [];
    const cleanText = text.replace(matcher, (match) => {
      const queue = labelQueues.get(match);
      const target = queue?.shift();
      if (target) orderedTargets.push(target);
      return '';
    }).replace(/\s+/g, ' ').trim();

    return { orderedTargets, cleanText };
  };

  const applySavedP2pConfigSelection = useCallback((extra: Record<string, unknown>, mode: string, _userText?: string) => {
    if (!p2pSavedConfig || (mode !== P2P_CONFIG_MODE && !isComboMode(mode))) return;
    const selection = buildP2pConfigSelection(sanitizeP2pSavedConfig(p2pSavedConfig, { scopeSession: rootSession }), mode);
    extra.p2pSessionConfig = selection.config.sessions;
    extra.p2pRounds = selection.rounds;
    if (selection.config.extraPrompt) extra.p2pExtraPrompt = selection.config.extraPrompt;
    if (selection.config.hopTimeoutMinutes != null) extra.p2pHopTimeoutMs = Math.min(selection.config.hopTimeoutMinutes * 60_000, 600_000);
  }, [activeSession?.name, activeSession?.projectDir, i18n?.language, p2pSavedConfig, rootSession, ws]);

  const buildSendPayload = useCallback((options?: string | BuildSendPayloadOptions): PendingSendPayload | null => {
    const normalizedOptions: BuildSendPayloadOptions =
      typeof options === 'string' ? { modeOverride: options } : (options ?? {});
    let text = normalizedOptions.textOverride ?? getText();
    // Capture the user's OWN composed body BEFORE any synthetic @-prefix,
    // delegation/P2P rewrite, quote block, or attachment refs are concatenated.
    // Alias markers (A′) resolve against THIS body only — a `;;(secret)` buried
    // in a quoted historical message or attachment path must never pull the
    // current user's alias value into resolvedAliases (audit finding Cx1-3).
    const composerBody = text;
    if (normalizedOptions.syntheticAtTargets && normalizedOptions.syntheticAtTargets.length > 0) {
      const syntheticPrefix = normalizedOptions.syntheticAtTargets.map((target) => target.label).join(' ');
      text = text ? `${syntheticPrefix} ${text}` : syntheticPrefix;
    }
    const effectiveMode = normalizedOptions.modeOverride ?? p2pMode;
    const syntheticModeOverride = normalizedOptions.syntheticConfigOverride?.modeOverride;
    const allowEmptyCombo = (
      (!!normalizedOptions.modeOverride && isComboMode(normalizedOptions.modeOverride)) ||
      (!!syntheticModeOverride && isComboMode(syntheticModeOverride))
    );
    const hasMountedSkills = !isShellLike && mountedSkills.length > 0;
    const isDelegationSend = Boolean(pendingDelegateTarget && !normalizedOptions.syntheticAtTargets);
    const isRawSlashControl = !isDelegationSend
      && !isShellLike
      && isSlashControlCommandText(composerBody);
    if (((!text && attachments.length === 0 && !hasMountedSkills && !pendingDelegateTarget) && !allowEmptyCombo) || !activeSession) return null;

    // Build P2P routing as structured WS fields — keep text clean for display.
    const extra: Record<string, unknown> = {};
    const pendingTargets = normalizedOptions.syntheticAtTargets
      ? [...normalizedOptions.syntheticAtTargets]
      : [...pendingAtTargetsRef.current];

    let delegation: PendingSendPayload['delegation'];
    if (isDelegationSend && pendingDelegateTarget) {
      const rawTask = text.trim();
      const task = !isShellLike && !isDelegationUnsupportedControlText(rawTask)
        ? mergeMountedSkillMarkers(rawTask, composerBody, mountedSkills, agentSkills)
        : rawTask;
      delegation = {
        targetSession: pendingDelegateTarget.session,
        targetLabel: pendingDelegateTarget.label,
        task,
      };
      text = buildAgentDelegationOrchestrationPrompt({
        targetSession: pendingDelegateTarget.session,
        targetLabel: pendingDelegateTarget.label,
        task,
        uiLocale: i18n.resolvedLanguage ?? i18n.language,
      });
    } else if (pendingTargets.length > 0) {
      // @ picker was used — derive routing from the visible textbox order, then strip matched labels.
      const { orderedTargets, cleanText } = extractOrderedAtTargets(text, pendingTargets);
      text = cleanText;
      if (orderedTargets.length > 0) {
        extra.p2pAtTargets = orderedTargets.map(({ session, mode }) => ({ session, mode }));
      }
      // Attach config data when any target uses config mode
      const hasConfigTarget = orderedTargets.some(t => t.mode === 'config');
      if (extra.p2pAtTargets && hasConfigTarget) {
        const override = normalizedOptions.syntheticConfigOverride ?? pendingConfigOverrideRef.current;
        const cfg = override?.config
          ? sanitizeP2pSavedConfig(override.config, { scopeSession: rootSession })
          : (p2pSavedConfig ? sanitizeP2pSavedConfig(p2pSavedConfig, { scopeSession: rootSession }) : null);
        if (cfg) {
          extra.p2pSessionConfig = cfg.sessions;
          extra.p2pRounds = override?.rounds ?? cfg.rounds ?? 1;
          if (cfg.extraPrompt) extra.p2pExtraPrompt = cfg.extraPrompt;
          if (cfg.hopTimeoutMinutes != null) extra.p2pHopTimeoutMs = Math.min(cfg.hopTimeoutMinutes * 60_000, 600_000);
        }
        // For non-config mode overrides (single or combo), send as p2pMode so the daemon uses it
        if (override?.modeOverride && override.modeOverride !== 'config') {
          extra.p2pMode = override.modeOverride;
        }
      }
    } else {
      const manual = extractManualP2pTargets(text, buildManualP2pCandidates(sessions, subSessions));
      if (manual.orderedTargets.length > 0) {
        text = manual.cleanText;
        extra.p2pAtTargets = manual.orderedTargets;
      } else if (effectiveMode !== 'solo' && !text.includes('@@')) {
        // Dropdown P2P mode — daemon handles expansion
        if (effectiveMode === P2P_CONFIG_MODE) {
          extra.p2pMode = 'config';
        } else {
          extra.p2pMode = effectiveMode;
          if (p2pExcludeSameType) extra.p2pExcludeSameType = true;
        }
        applySavedP2pConfigSelection(extra, effectiveMode, text);
      }
    }

    // Pass user locale for P2P language instruction
    if (extra.p2pAtTargets || extra.p2pMode) {
      extra.p2pLocale = i18n?.language ?? 'en';
      // Dedicated execution routing (task 2.7): forward the resolved per-project
      // routing preference so the daemon final-execution stage can delegate
      // implementation work to an ephemeral execution clone. Disabled/absent
      // keeps the run's existing in-session execution path byte-identical.
      // Carry the resolved global limits alongside the template identity so the
      // daemon normalizer can honor user-configured caps/timeouts instead of
      // falling back to fixed defaults (item 14).
      if (executionRouting.enabled && executionRouting.templateSessionName) {
        extra.dedicatedExecutionRouting = {
          enabled: true,
          templateSessionName: executionRouting.templateSessionName,
          maxParallelClones: executionRouting.limits.maxParallelClones,
          maxQueuedClones: executionRouting.limits.maxQueuedClones,
          cloneHardTimeoutMs: executionRouting.limits.cloneHardTimeoutMs,
          cloneRetentionMs: executionRouting.limits.cloneRetentionMs,
        };
      }
    }

    if (isShellLike) {
      extra.verbatim = true;
    }

    // Prepend quotes (delegation sends must be a clean task only; validation blocks quotes).
    const effectiveQuotes = [
      ...(quotes ?? []),
      ...(taskQuote ? [taskQuote] : []),
    ];
    if (!pendingDelegateTarget && effectiveQuotes.length > 0 && !isShellLike) {
      const quoteBlock = effectiveQuotes.map((q) => `> ${q.replace(/\n/g, '\n> ')}`).join('\n\n');
      text = text ? `${quoteBlock}\n\n${text}` : quoteBlock;
    }
    // Prepend mounted skill markers whenever delegation did not already merge
    // them (including synthetic Team combo/workflow launches that override a
    // pending @ delegate target) and this is not a raw slash control command.
    if (!delegation && !isShellLike && !isRawSlashControl && mountedSkills.length > 0) {
      text = mergeMountedSkillMarkers(text, composerBody, mountedSkills, agentSkills);
    }
    // Prepend attachment references.
    // R3 v2 PR-ρ/υ — Keep the compact user-facing tag (`#1`, `#2`, ...)
    // but map it to the full daemon path, not just the display filename.
    // The path is what the receiving LLM can actually open.
    if (!pendingDelegateTarget && attachments.length > 0) {
      if (!isShellLike) {
        const refs = attachments.map((a) => `#${a.seq}:(${a.path})`).join(' ');
        text = text ? `${refs} ${text}` : refs;
      } else if (!text) {
        text = attachments.map((a) => a.path).join(' ');
      }
    }
    // Compose-time alias resolution (A′). Resolve ONLY against the user's own
    // composed body (`composerBody`) — NOT the concatenated `text` that now also
    // carries quotes / attachment refs / synthetic prefixes — so a `;;(secret)`
    // inside quoted history or an attachment path can't leak the current user's
    // alias value (Cx1-3). The final `text` keeps its markers as-is; the map
    // rides in `extra` so it reaches the daemon via BOTH the WS send and the
    // HTTP fallback (see sendSessionMessage), but never the composer or the
    // optimistic/timeline user bubble. Attached only when a marker actually
    // resolved, so ordinary sends stay byte-identical.
    //
    // Fail-safe (Cx1-4): if the body references markers but the alias list is
    // not successfully loaded (still loading or errored), do NOT send a stale/
    // empty map — that would silently deliver literal markers. Block with a
    // recoverable inline warning and kick off a refetch instead.
    if (parseAliasMarkers(composerBody).length > 0 && (!aliasLoaded || aliasError != null)) {
      showSendWarning(t('alias.error.list_unavailable'));
      refetchAliases();
      return null;
    }
    Object.assign(extra, buildAliasSendExtra(composerBody, aliasAll));
    // Compose-time machine resolution (out-of-band `resolvedMachines` hint).
    // Resolved against the user's own composed body only (parity with aliases).
    // No fail-closed gate: an unresolved `^^(name)` marker stays literal/visible
    // and is simply not resolved — the server re-validates every serverId.
    if (!isShellLike) {
      Object.assign(extra, buildMachineSendExtra(composerBody, machineAll, liveSelectedTargetMachine));
      Object.assign(extra, buildServerSendExtra(composerBody, collabServers));
      if (quickCollabAvailable) Object.assign(extra, buildQuickCollabSendExtra(composerBody, quickCollab.agents));
    }
    return {
      text,
      extra,
      ...(isRawSlashControl && hasMountedSkills ? { preservesMountedSkills: true } : {}),
      ...(delegation ? { delegation } : {}),
    };
  }, [activeSession, agentSkills, aliasAll, aliasError, aliasLoaded, collabServers, isShellLike, liveSelectedTargetMachine, machineAll, quickCollab.agents, applySavedP2pConfigSelection, attachments, mountedSkills, pendingDelegateTarget, executionRouting.enabled, executionRouting.templateSessionName, executionRouting.limits, i18n?.language, onRemoveQuote, onRemoveTaskQuote, p2pExcludeSameType, p2pMode, p2pSavedConfig, quotes, refetchAliases, rootSession, sessions, showSendWarning, subSessions, t, taskQuote]);

  const buildModeOnlySendPayload = useCallback((rawText: string, modeOverride?: string): PendingSendPayload | null => {
    const text = rawText.trim();
    const effectiveMode = modeOverride ?? p2pMode;
    const allowEmptyCombo = !!modeOverride && isComboMode(modeOverride);
    if ((!text && !allowEmptyCombo) || !activeSession) return null;

    const extra: Record<string, unknown> = {};
    const manual = extractManualP2pTargets(text, buildManualP2pCandidates(sessions, subSessions));
    let cleanText = manual.cleanText;

    if (manual.orderedTargets.length > 0) {
      extra.p2pAtTargets = manual.orderedTargets;
    } else if (effectiveMode !== 'solo' && !text.includes('@@')) {
      extra.p2pMode = effectiveMode === P2P_CONFIG_MODE ? 'config' : effectiveMode;
      if (p2pExcludeSameType && effectiveMode !== P2P_CONFIG_MODE) extra.p2pExcludeSameType = true;
      applySavedP2pConfigSelection(extra, effectiveMode, cleanText);
    }

    if (extra.p2pAtTargets || extra.p2pMode) {
      extra.p2pLocale = i18n?.language ?? 'en';
    }

    // Compose-time alias resolution (A′) — same contract + fail-safe as
    // buildSendPayload. `cleanText` is the user's body with @-targets stripped;
    // there are no quotes/attachments on this path, so it IS the composed body.
    if (parseAliasMarkers(cleanText).length > 0 && (!aliasLoaded || aliasError != null)) {
      showSendWarning(t('alias.error.list_unavailable'));
      refetchAliases();
      return null;
    }
    Object.assign(extra, buildAliasSendExtra(cleanText, aliasAll));
    // Compose-time machine resolution — same contract as buildSendPayload, no
    // fail-closed gate (unresolved markers stay literal).
    if (!isShellLike) {
      Object.assign(extra, buildMachineSendExtra(cleanText, machineAll, liveSelectedTargetMachine));
      Object.assign(extra, buildServerSendExtra(cleanText, collabServers));
      if (quickCollabAvailable) Object.assign(extra, buildQuickCollabSendExtra(cleanText, quickCollab.agents));
    }
    return { text: cleanText, extra };
  }, [activeSession, aliasAll, aliasError, aliasLoaded, collabServers, isShellLike, liveSelectedTargetMachine, machineAll, quickCollab.agents, applySavedP2pConfigSelection, i18n?.language, p2pExcludeSameType, p2pMode, p2pSavedConfig, refetchAliases, sessions, showSendWarning, subSessions, t]);

  const makeCommandId = useCallback(() => (
    globalThis.crypto?.randomUUID?.() ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`
  ), []);

  const cancelActiveTransportTurn = useCallback((commandId = makeCommandId(), stopQueueIds?: string[]): string | null => {
    if (!activeSession) return null;
    const cancelAccountUserId = matchedExternalRelayOrigin
      ? null
      : (matchedWs?.getExplicitAccountUserId?.() ?? (typeof getFileRelayUser() === 'string' ? getFileRelayUser() : null));
    const cancelScope = {
      session: activeSession.name,
      serverId: serverId ?? null,
      externalRelayOrigin: matchedExternalRelayOrigin ?? null,
      accountUserId: cancelAccountUserId,
    };
    trackShareCancelCommand(commandId, cancelScope);
    const payload = {
      sessionName: activeSession.name,
      commandId,
      ...(stopQueueIds ? { [TRANSPORT_STOP_QUEUE_FIELDS.IDS]: stopQueueIds } : {}),
      ...(activeSession.sharedState?.activeDispatchId ? { observedDispatchId: activeSession.sharedState.activeDispatchId } : {}),
    };
    if (!ws) {
      if (!serverId) return null;
      void cancelSessionViaHttp(
        serverId,
        payload,
        ...(matchedExternalRelayOrigin ? [{ externalRelayOrigin: matchedExternalRelayOrigin }] : []),
      ).catch((fallbackErr) => {
        const refusal = shareCancelFailureFromHttpError(fallbackErr);
        if (refusal) notifyShareCancelFailure({ ...refusal, commandId, ...cancelScope });
        console.warn('session.cancel HTTP fallback failed', fallbackErr);
      });
      requestActiveTimelineRefreshAfterUserAction();
      return commandId;
    }
    if (!doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) {
      return null;
    }
    try {
      ws.sendSessionCommandUrgent('cancel', payload);
      requestActiveTimelineRefreshAfterUserAction();
    } catch (err) {
      if (!serverId) throw err;
      const explicitAccountUserId = matchedExternalRelayOrigin ? undefined : ws.getExplicitAccountUserId?.();
      void cancelSessionViaHttp(
        serverId,
        payload,
        ...(matchedExternalRelayOrigin
          ? [{ externalRelayOrigin: matchedExternalRelayOrigin }]
          : (explicitAccountUserId !== undefined ? [{ accountUserId: explicitAccountUserId }] : [])),
      ).catch((fallbackErr) => {
        const refusal = shareCancelFailureFromHttpError(fallbackErr);
        if (refusal) notifyShareCancelFailure({ ...refusal, commandId, ...cancelScope });
        console.warn('session.cancel HTTP fallback failed', fallbackErr);
      });
      requestActiveTimelineRefreshAfterUserAction();
    }
    return commandId;
  }, [activeSession, makeCommandId, matchedExternalRelayOrigin, normalizedPropRelayOrigin, serverId, ws]);

  // Optimistic stop feedback. The cancel command is fire-and-forget on a
  // priority lane (server/daemon never queue it), but the button only flips
  // colour/state after the session.state round-trip + the provider actually
  // interrupting the model (up to ~1.5s for the Claude SDK). Without local
  // feedback the tap looks ignored. Fire on pointerdown (don't wait for the
  // ~300ms synthetic click, which is also dispatched late when streaming
  // jank keeps the main thread busy) and show a "stopping" pulse instantly.
  const [stopRequested, setStopRequested] = useState(false);
  const stopPressGuardRef = useRef(0);
  // A pointer activation dispatches pointerdown and then click. Queue append
  // removes the optimistic rows during pointerdown, so a delayed click must
  // still be recognized as the same activation instead of seeing an empty
  // queue and turning into a real cancel. Keep this event-correlated; a time
  // window is insufficient when streaming work stalls the main thread.
  const stopPointerActivationRef = useRef(false);

  const showStopFeedback = useCallback(() => {
    stopPressGuardRef.current = Date.now();
    setStopRequested(true);
  }, []);

  // A refused Stop must not keep the optimistic "stopping" pulse: the toast says
  // why, and the button is ready for another tap.
  useEffect(() => {
    const onRefused = (event: Event) => {
      const detail = (event as CustomEvent<{
        session?: string;
        serverId?: string | null;
        externalRelayOrigin?: string | null;
        accountUserId?: string | null;
        shareTargetKey?: string | null;
      }>).detail;
      if (!detail || !detail.serverId || detail.serverId !== serverId) return;
      if (detail.externalRelayOrigin === undefined || (detail.externalRelayOrigin ?? null) !== (matchedExternalRelayOrigin ?? null)) return;
      const expectedAccountUserId = matchedExternalRelayOrigin
        ? null
        : (matchedWs?.getExplicitAccountUserId?.() ?? (typeof getFileRelayUser() === 'string' ? getFileRelayUser() : null));
      if (detail.accountUserId === undefined || (detail.accountUserId ?? null) !== (expectedAccountUserId ?? null)) return;
      if (activeSession?.sharedState && detail.shareTargetKey === undefined) return;
      if (detail.shareTargetKey !== undefined) {
        const currentShareKind = activeSession?.sharedState?.targetKind ?? null;
        if (currentShareKind === null && detail.shareTargetKey !== null) return;
        if (currentShareKind !== null && detail.shareTargetKey === null) return;
      }
      if (detail.session && detail.session === activeSession?.name) setStopRequested(false);
    };
    window.addEventListener(SHARE_CANCEL_FAILED_EVENT, onRefused);
    return () => window.removeEventListener(SHARE_CANCEL_FAILED_EVENT, onRefused);
  }, [activeSession?.name, activeSession?.sharedState, matchedExternalRelayOrigin, serverId, ws]);

  const handleStopPress = useCallback((options?: { haptic?: boolean }) => {
    const now = Date.now();
    if (now - stopPressGuardRef.current < 600) return; // dedupe pointerdown + click
    if (options?.haptic) triggerHaptic('medium', 20);
    showStopFeedback();
    cancelActiveTransportTurn();
  }, [cancelActiveTransportTurn, showStopFeedback]);

  const escapeKeyboardOwnerOpen = atPickerOpen
    || aliasPickerOpen
    || machinePickerOpen
    || serverPickerOpen
    || targetMachineOpen
    || taskPairPickerOpen
    || cloudDocPickerOpen
    || quickSuggestionKind !== null
    || quickOpen
    || modelOpen
    || autoOpen
    || thinkingOpen
    || cloneDialogOpen
    || voiceOpen
    || p2pOpen
    || p2pConfigOpen
    || openSpecOpen
    || !!mobileFileBrowserOpen;

  const isSharedEscapeBlocked = useCallback((e: KeyboardEvent): boolean => {
    if (e.key !== 'Escape') return true;
    if (e.repeat) return true;
    if (e.defaultPrevented) return true;
    if (imeComposingRef.current || isImeComposingKeyEvent(e)) return true;
    if (Date.now() - lastImeCompositionAtRef.current < IME_ESCAPE_CANCEL_GRACE_MS) return true;
    if (escapeKeyboardOwnerOpen || isModalKeyboardOwnerOpen()) return true;

    const composer = divRef.current;
    const target = e.target instanceof Node ? e.target : null;
    const active = typeof document !== 'undefined' && document.activeElement instanceof Node
      ? document.activeElement
      : null;
    const targetIsComposer = !!composer && !!target && composer.contains(target);
    const activeIsComposer = !!composer && !!active && composer.contains(active);

    // If a different text entry owns focus (rename input, picker field, hidden
    // terminal helper textarea, etc.), Esc belongs to that owner, not to the
    // composer voice input or transport turn. Window/body/chat-surface focus is allowed.
    if (target && isTextEntryKeyboardOwner(target) && !targetIsComposer) return true;
    if (active && isTextEntryKeyboardOwner(active) && !activeIsComposer) return true;

    return false;
  }, [escapeKeyboardOwnerOpen]);

  const shouldProtectTransportEscape = useCallback((e: KeyboardEvent): boolean => {
    if (isSharedEscapeBlocked(e)) return true;
    return inlineVoiceActiveRef.current
      || voiceHoldActiveRef.current
      || voiceHoldPendingRef.current
      || voiceModelLoading;
  }, [isSharedEscapeBlocked, voiceModelLoading]);

  // Clear the optimistic state once the turn actually settles (session leaves
  // the running state) or after a safety timeout so a stuck turn re-enables it.
  useEffect(() => {
    if (!stopRequested) return;
    if (!isRunningSessionState(activeSession?.state)) { setStopRequested(false); return; }
    const timer = setTimeout(() => setStopRequested(false), 4000);
    return () => clearTimeout(timer);
  }, [stopRequested, activeSession?.state]);

  const sendSessionMessage = useCallback((
    text: string,
    extra: Record<string, unknown> = {},
    commandId = makeCommandId(),
    callbacks?: {
      onHttpFailure?: (err: unknown) => void;
      onHttpSuccess?: () => void;
      onDispatched?: (transport: 'ws' | 'http') => void;
      /** True for non-chat modal launchers (e.g. OpenSpec Auto Deliver) that must surface 503/offline errors immediately so the user can retry the modal. */
      directFailureReporting?: boolean;
    },
  ): string | null => {
    if (!activeSession) return null;
    if (effectiveRuntimeType === 'transport' && text.trim() === '/stop') {
      showStopFeedback();
      return cancelActiveTransportTurn(commandId);
    }
    const payload = {
      sessionName: activeSession.name,
      text,
      ...extra,
      uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
      commandId,
    };
    const scopedWs = resolveMatchedReconnectWs(ws, serverId, normalizedPropRelayOrigin);
    const sendScope = {
      externalRelayOrigin: normalizedPropRelayOrigin,
      accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
      serverId,
      sessionName: activeSession.name,
    };
    let sendSettled = false;
    const markSendFailed = (err: unknown) => {
      sendSettled = true;
      console.warn('session.send HTTP fallback failed', err);
      optimisticQueuedPayloadsByIdRef.current.delete(commandId);
      settleReconnectOutboxEntry(sendScope, commandId, scopedWs);
      failedQueuedCommandIdsRef.current.add(commandId);
      setOptimisticQueuedEntries((prev) => {
        if (!prev) return prev;
        let changed = false;
        const next = prev.map((entry) => {
          if (entry.clientMessageId !== commandId || entry.status === 'failed') return entry;
          changed = true;
          return { ...entry, status: 'failed' as const };
        });
        return changed ? next : prev;
      });
      onSendFailed?.(commandId, formatSessionSendErrorMessage(err));
      callbacks?.onHttpFailure?.(err);
    };
    const handleTransientFailure = (err: unknown) => {
      if (sendSettled) return;
      console.warn('session.send transient failure; keeping queued for reconnect retry', err);
      enqueueReconnectOutboxEntry({
        scope: sendScope,
        commandId,
        text,
        extra,
        uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
        ws: scopedWs,
        onTerminalError: (_id, termErr) => markSendFailed(termErr),
        onHttpSuccess: () => callbacks?.onHttpSuccess?.(),
        onDispatched: (_id, t) => callbacks?.onDispatched?.(t),
      });
      markReconnectOutboxEntryRetryable(sendScope, commandId, undefined, scopedWs);
    };
    if (ws && !scopedWs) {
      const mismatchErr = new Error('WebSocket target server mismatch');
      markSendFailed(mismatchErr);
      showSendWarning(formatSessionSendErrorMessage(mismatchErr));
      return null;
    }
    if (!scopedWs && !serverId) {
      // Truly unreachable: neither a matching WebSocket nor a serverId for HTTP/outbox delivery.
      showSendWarning(t('session.send_failed_disconnected'));
      return null;
    }
    // Single-flight FIFO: when disconnected or when this scope already has a
    // pending/in-flight outbox head, enqueue FIRST and let the serial outbox
    // dispatcher send in strict order instead of racing a second HTTP POST.
    if (!callbacks?.directFailureReporting && (!scopedWs || !scopedWs.connected || hasPendingReconnectOutboxEntries(sendScope, scopedWs))) {
      const canDispatchNow = Boolean(scopedWs?.connected || serverId);
      if (!canDispatchNow) {
        enqueueReconnectOutboxEntry({
          scope: sendScope,
          commandId,
          text,
          extra,
          uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
          ws: scopedWs,
          onTerminalError: (_id, termErr) => markSendFailed(termErr),
          onHttpSuccess: () => callbacks?.onHttpSuccess?.(),
          onDispatched: (_id, t) => callbacks?.onDispatched?.(t),
        });
        requestActiveTimelineRefreshAfterUserAction();
        return commandId;
      }
      enqueueReconnectOutboxEntry({
        scope: sendScope,
        commandId,
        text,
        extra,
        uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
        initialNextRetryAtMs: Date.now(),
        ws: scopedWs,
        onTerminalError: (_id, termErr) => markSendFailed(termErr),
        onHttpSuccess: () => callbacks?.onHttpSuccess?.(),
        onDispatched: (_id, t) => callbacks?.onDispatched?.(t),
      });
      void flushReconnectOutboxForScope(sendScope, { ws: scopedWs });
      requestActiveTimelineRefreshAfterUserAction();
      return commandId;
    }
    const transport = dispatchSessionSend(
      ws,
      serverId,
      payload,
      markSendFailed,
      () => {
        markReconnectOutboxEntryHttpAccepted(sendScope, commandId, scopedWs);
        callbacks?.onHttpSuccess?.();
      },
      {
        ...(normalizedPropRelayOrigin !== undefined ? { externalRelayOrigin: normalizedPropRelayOrigin } : {}),
        ...(!callbacks?.directFailureReporting ? { onTransientHttpFailure: handleTransientFailure } : {}),
      },
    );
    callbacks?.onDispatched?.(transport);
    requestActiveTimelineRefreshAfterUserAction();
    return commandId;
  }, [activeSession, cancelActiveTransportTurn, effectiveRuntimeType, i18n?.language, i18n?.resolvedLanguage, makeCommandId, normalizedPropRelayOrigin, onSendFailed, serverId, showStopFeedback, ws]);

  // Provider model metadata is authoritative when available. If a persisted
  // effort is no longer supported after switching models, immediately clamp
  // it and tell the daemon so the next turn cannot send an invalid value.
  useEffect(() => {
    if (keyboardActive === false) return;
    const supported = selectedDynamicModel?.supportedEffortLevels;
    const current = activeSession?.effort as TransportEffortLevel | undefined;
    if (activeSession?.agentType !== 'codex-sdk' || !supported?.length || !current) return;
    const clamped = clampTransportEffort(current, supported);
    if (!clamped || clamped === current) return;
    const key = `${matchedExternalRelayOrigin ?? ''}:${serverId ?? ''}:${activeSession.name}:${selectedDynamicModel?.id}:${current}->${clamped}`;
    if (effortClampAppliedRef.current === key) return;
    effortClampAppliedRef.current = key;
    sendSessionMessage(`/thinking ${clamped}`);
    showEffortClampNotice(current, clamped);
  }, [activeSession?.agentType, activeSession?.effort, activeSession?.name, keyboardActive, matchedExternalRelayOrigin, selectedDynamicModel?.id, selectedDynamicModel?.supportedEffortLevels, sendSessionMessage, serverId, showEffortClampNotice]);

  const sendQueuedMessageMutation = useCallback((
    type: 'session.edit_queued_message' | 'session.undo_queued_message' | typeof TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
    payload: Record<string, unknown>,
  ) => {
    if (!ws || !activeSession || !doesWsMatchTarget(ws, serverId, normalizedPropRelayOrigin)) return false;
    const commandId = globalThis.crypto?.randomUUID?.() ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const frame = {
      type,
      sessionName: activeSession.name,
      commandId,
      ...payload,
    };
    if (typeof ws.sendChecked === 'function') {
      if (!ws.sendChecked(frame)) return false;
    } else {
      ws.send(frame);
    }
    return commandId;
  }, [activeSession, normalizedPropRelayOrigin, serverId, ws]);

  const getUploadSendWarning = useCallback(() => {
    const { uploads } = getComposerUploadSnapshot(composerUploadKey);
    const blockingUpload = uploads.find(blocksComposerUploadSend);
    if (blockingUpload) {
      return t(blockingUpload.status === 'error' ? 'upload.send_blocked_failed' : 'upload.uploading');
    }
    // The live transfer may have settled before its daemon path reaches the rendered draft.
    if (uploading) return t('upload.uploading');
    const choice = pendingUploadChoiceRef.current;
    if (choice && !inputDisabledRef.current && serverId && isServerR2RelayEnabled()
      && matchesUploadScope(choice.scope, {
        userId: getFileRelayUser(),
        serverId,
        sessionName: activeSession?.name ?? null,
      })) {
      return t('upload.send_blocked_choice');
    }
    return null;
  }, [activeSession?.name, composerUploadKey, serverId, t, uploading]);

  const finalizeSend = useCallback((
    payload: PendingSendPayload,
    options?: {
      clearComposer?: boolean;
      programmaticDelegation?: boolean;
      retainOnRejection?: boolean;
      onHttpFailure?: (err: unknown) => void;
      onHttpSuccess?: () => void;
      onDispatched?: (transport: 'ws' | 'http') => void;
    },
  ): 'accepted' | 'rejected' => {
    if (!activeSession) {
      showSendWarning(t('session.send_target_unavailable'));
      return 'rejected';
    }
    const uploadWarning = options?.programmaticDelegation ? null : getUploadSendWarning();
    if (uploadWarning) {
      showSendWarning(uploadWarning);
      return 'rejected';
    }
    const isP2pSend = (
      Array.isArray(payload.extra.p2pAtTargets) && payload.extra.p2pAtTargets.length > 0
      || (typeof payload.extra.p2pMode === 'string' && payload.extra.p2pMode.length > 0)
      || (payload.extra.p2pSessionConfig != null && typeof payload.extra.p2pSessionConfig === 'object')
    );
    const isDelegationSend = Boolean(payload.delegation);
    const isOrdinaryTransportSend = effectiveRuntimeType === 'transport'
      && !isP2pSend
      && !isDelegationSend
      && !isSlashControlCommandText(payload.text);
    const directAppendRequested = isOrdinaryTransportSend && directAppendMode;
    const effectiveSendExtra = isOrdinaryTransportSend
      ? {
          ...payload.extra,
          deliveryMode: directAppendRequested
            ? SESSION_SEND_DELIVERY_MODES.APPEND
            : SESSION_SEND_DELIVERY_MODES.QUEUE,
        }
      : payload.extra;
    const clearComposerState = (clearOpts?: { preserveMountedSkills?: boolean }) => {
      pendingAtTargetsRef.current = [];
      pendingConfigOverrideRef.current = null;
      setPendingDelegateTarget(null);
      if (divRef.current) writeComposerManualText(divRef.current, '');
      lastComposerSelectionRef.current = null;
      hasTextRef.current = false;
      setHasText(false);
      setInlineVoiceExpanded(false);
      publishComposerText('');
      setMobileComposerExpanded(false);
      setMobileComposerMultiline(false);
      setAttachments([]);
      setAttachmentsExpanded(false);
      if (!clearOpts?.preserveMountedSkills) {
        setMountedSkillsState({ contextKey: mountedSkillsContextKey, skills: [] });
      }
      if (quotes && quotes.length > 0) {
        for (let i = quotes.length - 1; i >= 0; i--) onRemoveQuote?.(i);
      }
      if (taskQuote) onRemoveTaskQuote?.();
      atSelectionLockRef.current = false;
      atSelectionSnapshotRef.current = '';
      setAliasPickerOpen(false);
      setAliasQuery('');
      setServerPickerOpen(false);
      setServerQuery('');
      clearInlineTriggerRange('server');
      dismissInlineMachinePicker();
      setQuickSuggestionKind(null);
      setQuickSuggestionQuery('');
      histIdxRef.current = -1;
      draftRef.current = '';
      historyEditsRef.current.clear();
      if (draftKey) safeSessionStorageRemoveItem(draftKey);
      if (voiceNotepadDraftScopeRef.current) {
        const ownedBase = inlineDictationLastSavedTextRef.current
          ? inlineDictationBaseTextRef.current
          : undefined;
        deleteOwnedVoiceDictationDraft({
          scope: voiceNotepadDraftScopeRef.current,
          ownedText: inlineDictationLastSavedTextRef.current || payload.text || undefined,
          currentText: payload.text,
          baseText: ownedBase,
        });
        inlineDictationLastSavedTextRef.current = '';
        inlineDictationLastSaveAtRef.current = 0;
      }
      if (attachmentDraftKey) safeSessionStorageRemoveItem(attachmentDraftKey);
      if (skillDraftKey && !clearOpts?.preserveMountedSkills) safeSessionStorageRemoveItem(skillDraftKey);
    };
    if (effectiveRuntimeType === 'transport' && !isP2pSend && !isDelegationSend && payload.text.trim() === '/stop') {
      showStopFeedback();
      if (!cancelActiveTransportTurn()) {
        showSendWarning(t('session.stop_queue_unconfirmed'));
        return 'rejected';
      }
      if (options?.clearComposer) clearComposerState({ preserveMountedSkills: Boolean(payload.preservesMountedSkills) });
      return 'accepted';
    }
    if (editingQueuedMessageId && effectiveRuntimeType === 'transport' && !options?.programmaticDelegation) {
      const editScope = {
        externalRelayOrigin: normalizedPropRelayOrigin,
        accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
        serverId,
        sessionName: activeSession.name,
      };
      if (isUnsentLocalOutboxEntry(editScope, editingQueuedMessageId, matchedWs)) {
        updateReconnectOutboxEntryText(editScope, editingQueuedMessageId, payload.text, buildAliasSendExtra(payload.text, aliasAll), matchedWs);
        setEditingQueuedMessageId(null);
        setOptimisticQueuedEntries((prev) => {
          const source = prev ?? incomingQueuedTransportEntries;
          return source.map((entry) => (
            entry.clientMessageId === editingQueuedMessageId
              ? { ...entry, text: payload.text }
              : entry
          ));
        });
        if (options?.clearComposer) {
          clearComposerState({ preserveMountedSkills: Boolean(payload.preservesMountedSkills) });
        }
        return 'accepted';
      }
      const previousEntry = queuedTransportEntries.find((entry) => entry.clientMessageId === editingQueuedMessageId);
      let mutationCommandId: string | false = false;
      try {
        mutationCommandId = sendQueuedMessageMutation('session.edit_queued_message', {
          clientMessageId: editingQueuedMessageId,
          text: payload.text,
          // The daemon drops the previous expansion (it belongs to the old
          // text) and re-expands from this; without it an edited message that
          // still references an alias loses its value.
          ...buildAliasSendExtra(payload.text, aliasAll),
        });
        if (!mutationCommandId) {
          showSendWarning(t('session.send_failed_disconnected'));
          return 'rejected';
        }
      } catch (err) {
        showSendWarning(formatSessionSendErrorMessage(err) || t('session.send_failed_disconnected'));
        return 'rejected';
      }
      if (previousEntry) {
        queuedMutationRollbackRef.current.set(mutationCommandId, { type: 'edit', entry: previousEntry });
      }
      setEditingQueuedMessageId(null);
      setOptimisticQueuedEntries((prev) => {
      const source = prev ?? incomingQueuedTransportEntries;
      return source.map((entry) => (
        entry.clientMessageId === editingQueuedMessageId
          ? { ...entry, text: payload.text }
            : entry
        ));
      });
      if (options?.clearComposer) {
        clearComposerState({ preserveMountedSkills: Boolean(payload.preservesMountedSkills) });
      }
      return 'accepted';
    }
    const commandId = makeCommandId();
    const shouldShowAsQueued = effectiveRuntimeType === 'transport'
      && transportSendShouldQueue
      && !directAppendRequested
      && !isP2pSend
      && !isDelegationSend
      && !isSlashControlCommandText(payload.text);
    let localFailure: string | undefined;
    let dispatchedTransport: 'ws' | 'http' | null = null;
    try {
      if (!sendSessionMessage(payload.text, effectiveSendExtra, commandId, {
        onHttpFailure: options?.onHttpFailure,
        onHttpSuccess: options?.onHttpSuccess,
        onDispatched: (t) => {
          dispatchedTransport = t;
          options?.onDispatched?.(t);
        },
        directFailureReporting: options?.programmaticDelegation,
      })) {
        if (!lastSendWarningRef.current) showSendWarning(t('session.send_failed_disconnected'));
        return 'rejected';
      }
    } catch (err) {
      if (options?.programmaticDelegation || isTerminalSessionSendError(err)) {
        localFailure = formatSessionSendErrorMessage(err);
        if (!options?.programmaticDelegation) showSendWarning(localFailure);
      } else {
        enqueueReconnectOutboxEntry({
          scope: {
            externalRelayOrigin: normalizedPropRelayOrigin,
            accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
            serverId,
            sessionName: activeSession.name,
          },
          commandId,
          text: payload.text,
          extra: effectiveSendExtra,
          uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
          ws: matchedWs,
          everOfflineOrFailed: true,
          ...(shouldShowAsQueued ? { transportQueuedMode: true, queuedAfterVersion: incomingQueuedTransportVersion } : {}),
          onTerminalError: (_id, termErr) => {
            onSendFailed?.(commandId, formatSessionSendErrorMessage(termErr));
          },
        });
      }
    }
    const activeIncognitoNow = isIncognitoSession(activeSession)
      || isIncognitoTimelineSession(serverId ?? null, activeSession.name);
    if (!localFailure && !activeIncognitoNow) quickData.recordHistory(payload.delegation?.task ?? payload.text, activeSession.name);
    // An Append-mode send is headed INTO the running turn, not behind it, so it
    // belongs in the timeline immediately (optimistic bubble reconciled by the
    // daemon's user.message for the same id), not in the FIFO card strip.
    // Parking it as a queue card made it vanish whenever a snapshot/delivery
    // frame retired the card before the timeline echo arrived.
    if (shouldShowAsQueued) {
      const queuedAtMs = Date.now();
      if (!localFailure) {
        optimisticQueuedPayloadsByIdRef.current.set(commandId, {
          text: payload.text,
          extra: effectiveSendExtra,
          ...(i18n?.resolvedLanguage ?? i18n?.language ? { uiLocale: i18n?.resolvedLanguage ?? i18n?.language } : {}),
          queuedAfterVersion: incomingQueuedTransportVersion,
          queuedAtMs,
        });
      }
      const liveWsQueued = !localFailure && connected && dispatchedTransport === 'ws';
      if (!localFailure) {
        enqueueReconnectOutboxEntry({
          scope: {
            externalRelayOrigin: normalizedPropRelayOrigin,
            accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
            serverId,
            sessionName: activeSession.name,
          },
          commandId,
          text: payload.text,
          extra: effectiveSendExtra,
          uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
          ws: matchedWs,
          transportQueuedMode: true,
          queuedAfterVersion: incomingQueuedTransportVersion,
          queuedAtMs,
          ...(liveWsQueued ? { lastTransport: 'ws' as const, awaitingLiveAck: true, parkedByTimeline: true } : { everOfflineOrFailed: true }),
          onTerminalError: (_id, termErr) => {
            optimisticQueuedPayloadsByIdRef.current.delete(commandId);
            failedQueuedCommandIdsRef.current.add(commandId);
            setOptimisticQueuedEntries((prev) => {
              if (!prev) return prev;
              let changed = false;
              const next = prev.map((entry) => {
                if (entry.clientMessageId !== commandId || entry.status === 'failed') return entry;
                changed = true;
                return { ...entry, status: 'failed' as const };
              });
              return changed ? next : prev;
            });
            onSendFailed?.(commandId, formatSessionSendErrorMessage(termErr));
          },
        });
      }
      setOptimisticQueuedEntries((prev) => {
        const source = prev ?? incomingQueuedTransportEntries;
        if (source.some((entry) => entry.clientMessageId === commandId)) return source;
        return [...source, {
          clientMessageId: commandId,
          text: payload.text,
          status: localFailure || failedQueuedCommandIdsRef.current.has(commandId) ? 'failed' : 'sending',
          queuedAfterVersion: incomingQueuedTransportVersion,
          queuedAtMs,
        }];
      });
    }
    // Snapshot attachments before clearComposer wipes them so the optimistic
    // bubble surfaces the same badges the confirmed message will.
    const attachmentSnapshot = !options?.programmaticDelegation && attachments.length > 0
      ? attachments.map((a) => ({
          // Keep the opaque upload handle in the timeline payload.  The
          // daemonPath remains for provider/model file access, but must never
          // be used as the browser download identifier (it exposes a host path
          // and is rejected by the authenticated upload route).
          id: attachmentDownloadId(a.id, a.path) ?? a.id ?? a.path,
          daemonPath: a.path,
          originalName: a.name,
      }))
      : undefined;
    const suppressOptimisticUserBubble = shouldHideOptimisticUserMessageForSessionControl(payload.text) && !localFailure;
    if (!shouldShowAsQueued && !suppressOptimisticUserBubble) {
      onSend?.(activeSession.name, payload.text, {
        commandId,
        ...(attachmentSnapshot ? { attachments: attachmentSnapshot } : {}),
        ...(effectiveSendExtra && Object.keys(effectiveSendExtra).length > 0 ? { extra: effectiveSendExtra } : {}),
        ...(localFailure ? { localFailure } : {}),
      });
    }
    if (options?.clearComposer && (!localFailure || !options.retainOnRejection)) {
      clearComposerState({ preserveMountedSkills: Boolean(payload.preservesMountedSkills || localFailure) });
    }
    return localFailure ? 'rejected' : 'accepted';
  }, [activeSession, attachmentDraftKey, cancelActiveTransportTurn, directAppendMode, dismissInlineMachinePicker, draftKey, editingQueuedMessageId, effectiveRuntimeType, getUploadSendWarning, incomingQueuedTransportEntries, incomingQueuedTransportVersion, makeCommandId, mountedSkillsContextKey, onRemoveQuote, onRemoveTaskQuote, onSend, publishComposerText, quickData, queuedTransportEntries, quotes, sendQueuedMessageMutation, sendSessionMessage, serverId, showSendWarning, showStopFeedback, skillDraftKey, t, taskQuote, transportSendShouldQueue]);

  const handleQueuedMessageEdit = useCallback((entry: { clientMessageId: string; text: string }) => {
    if (!isEditableQueuedEntry(entry)) return;
    histIdxRef.current = -1;
    historyEditsRef.current.clear();
    fillInput(entry.text);
    setEditingQueuedMessageId(entry.clientMessageId);
  }, [isEditableQueuedEntry]);

  const handleQueuedMessageDelete = useCallback((entry: { clientMessageId: string; text: string }) => {
    if (!activeSession || !isEditableQueuedEntry(entry)) return;
    const delScope = {
      externalRelayOrigin: normalizedPropRelayOrigin,
      accountUserId: resolveScopedAccountUserId(ws, serverId, normalizedPropRelayOrigin),
      serverId,
      sessionName: activeSession.name,
    };
    const cancelledLocally = isUnsentLocalOutboxEntry(delScope, entry.clientMessageId, matchedWs)
      && cancelReconnectOutboxEntry(delScope, entry.clientMessageId, matchedWs);
    if (cancelledLocally) {
      if (editingQueuedMessageId === entry.clientMessageId || (!editingQueuedMessageId && getText() === entry.text)) {
        dismissInlineMachinePicker();
        if (divRef.current) writeComposerManualText(divRef.current, '');
        lastComposerSelectionRef.current = null;
        hasTextRef.current = false;
        setHasText(false);
        setInlineVoiceExpanded(false);
        publishComposerText('');
        setMobileComposerExpanded(false);
        setMobileComposerMultiline(false);
        histIdxRef.current = -1;
        draftRef.current = '';
        historyEditsRef.current.clear();
      }
      if (editingQueuedMessageId === entry.clientMessageId) setEditingQueuedMessageId(null);
      setOptimisticQueuedEntries((prev) => {
        if (!prev) return null;
        const next = prev.filter((item) => item.clientMessageId !== entry.clientMessageId);
        return next.length > 0 ? next : null;
      });
      return;
    }
    if (editingQueuedMessageId === entry.clientMessageId || (!editingQueuedMessageId && getText() === entry.text)) {
      dismissInlineMachinePicker();
      if (divRef.current) writeComposerManualText(divRef.current, '');
      lastComposerSelectionRef.current = null;
      hasTextRef.current = false;
      setHasText(false);
      setInlineVoiceExpanded(false);
      publishComposerText('');
      setMobileComposerExpanded(false);
      setMobileComposerMultiline(false);
      histIdxRef.current = -1;
      draftRef.current = '';
      historyEditsRef.current.clear();
    }
    if (editingQueuedMessageId === entry.clientMessageId) setEditingQueuedMessageId(null);
    // ALWAYS ask the backend to drop it — even when the entry still looks "local"
    // (present optimistically but not yet echoed in the authoritative snapshot).
    // The WS enqueue for this message is ordered BEFORE this delete, so the daemon
    // has almost always ALREADY persisted it to the SQLite queue. The old
    // "local => remove locally and skip the backend undo" shortcut is exactly why
    // deletes didn't reach the backend: the message reappeared on the next
    // authoritative snapshot and stayed queued server-side. Deleting a message the
    // backend never received is safe — the daemon treats an absent id as an
    // idempotent success, so no rollback fires.
    let mutationCommandId: string | false = false;
    try {
      mutationCommandId = sendQueuedMessageMutation('session.undo_queued_message', {
        clientMessageId: entry.clientMessageId,
      });
    } catch {
      return;
    }
    // Without a mutation command there is no authoritative cancellation. Keep
    // the row visible rather than pretending a local-only delete succeeded.
    if (!mutationCommandId) return;
    queuedMutationRollbackRef.current.set(mutationCommandId, { type: 'undo', entry: { ...entry, status: 'queued' } });
    setOptimisticQueuedEntries((prev) => {
      const source = prev ?? incomingQueuedTransportEntries;
      return source.filter((item) => item.clientMessageId !== entry.clientMessageId);
    });
    setOptimisticallyRemovedQueuedIds((prev) => {
      if (prev.has(entry.clientMessageId)) return prev;
      return new Set([...prev, entry.clientMessageId]);
    });
  }, [editingQueuedMessageId, incomingQueuedTransportEntries, isEditableQueuedEntry, publishComposerText, sendQueuedMessageMutation]);

  const handleQueuedMessagesAppend = useCallback((entries: LocalQueuedTransportEntry[]): boolean => {
    if (!activeSession) return false;
    const appendable = entries.filter((entry) => (
      entry.status !== 'failed' && isEditableQueuedEntry(entry)
    ));
    if (appendable.length === 0) return false;
    let mutationCommandId: string | false = false;
    try {
      mutationCommandId = sendQueuedMessageMutation(TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES, {
        clientMessageIds: appendable.map((entry) => entry.clientMessageId),
      });
    } catch {
      mutationCommandId = false;
    }
    if (!mutationCommandId) {
      showSendWarning(transportQueueAppendFailedLabel);
      return false;
    }
    queuedMutationRollbackRef.current.set(mutationCommandId, {
      type: 'append',
      entries: appendable.map((entry) => ({ ...entry, status: 'queued' })),
      queue: queuedTransportEntries.map((entry) => ({ ...entry })),
      acceptedSnapshotSeq: acceptedQueueSnapshotSeqRef.current,
    });
    // Move the selected rows into the visible conversation immediately. The
    // daemon emits the same clientMessageId after provider admission, so the
    // normal optimistic reconciliation replaces these rows without duplication.
    // If admission rejects, the ack path above removes them while restoring the
    // queue. This keeps correctness authoritative without making the user wait
    // for the provider round-trip (or a best-effort timeline broadcast).
    for (const entry of appendable) {
      onSend?.(activeSession.name, entry.text, {
        commandId: entry.clientMessageId,
        queueAppend: true,
      });
    }
    const appendIds = new Set(appendable.map((entry) => entry.clientMessageId));
    setOptimisticQueuedEntries((prev) => {
      const source = prev ?? incomingQueuedTransportEntries;
      return source.filter((entry) => !appendIds.has(entry.clientMessageId));
    });
    setOptimisticallyRemovedQueuedIds((prev) => new Set([...prev, ...appendIds]));
    return true;
  }, [activeSession, incomingQueuedTransportEntries, isEditableQueuedEntry, onSend, queuedTransportEntries, sendQueuedMessageMutation, showSendWarning, transportQueueAppendFailedLabel]);

  const handleStopButtonPress = useCallback((options?: { haptic?: boolean }) => {
    if (!isTransport) {
      if (!ws || !activeSession || inputDisabled || activeSession.state === 'stopped') return;
      const now = Date.now();
      if (now - stopPressGuardRef.current < 600) return;
      if (options?.haptic) triggerHaptic('medium', 20);
      showStopFeedback();
      const interruptKey = (activeSession.agentType === 'codex' || isShellLike)
        ? '\x03'
        : '\x1b';
      ws.sendInput(activeSession.name, interruptKey);
      onAfterAction?.();
      return;
    }
    const queued = queuedTransportEntries.filter((entry) => entry.status !== 'failed');
    if (queued.length > 0) {
      if (pendingStopQueueRef.current) return;
      const now = Date.now();
      if (now - stopPressGuardRef.current < 600) return;
      stopPressGuardRef.current = now;
      if (options?.haptic) triggerHaptic('medium', 20);
      const commandId = makeCommandId();
      const timer = setTimeout(() => {
        if (pendingStopQueueRef.current?.commandId !== commandId) return;
        pendingStopQueueRef.current = null;
        showSendWarning(t('session.stop_queue_unconfirmed'));
      }, TRANSPORT_STOP_QUEUE_TIMEOUT_MS * 3);
      // Stop is sent on the priority lane. The daemon owns native admission,
      // definitive refusal and confirmed cancel; the browser never resends text.
      pendingStopQueueRef.current = { commandId, timer };
      try {
        if (!cancelActiveTransportTurn(commandId, queued.map((entry) => entry.clientMessageId))) throw new Error('Stop unavailable');
        showAppendSuccessNotice(t('session.stop_queue_pending'));
      } catch {
        clearTimeout(timer);
        pendingStopQueueRef.current = null;
        showSendWarning(t('session.stop_queue_unconfirmed'));
      }
      return;
    }
    handleStopPress(options);
  }, [activeSession, cancelActiveTransportTurn, handleStopPress, inputDisabled, isShellLike, isTransport, makeCommandId, onAfterAction, queuedTransportEntries, showAppendSuccessNotice, showSendWarning, showStopFeedback, t, ws]);

  const handleInlineVoiceEscape = useCallback((e: KeyboardEvent): boolean => {
    if (isSharedEscapeBlocked(e)) return false;
    if (!inlineVoiceActiveRef.current) return false;
    e.preventDefault();
    e.stopPropagation();
    stopInlineVoiceRef.current({ abort: false, restoreCaret: true });
    return true;
  }, [isSharedEscapeBlocked]);

  // Escape and the visible Stop button must share the same queue-first policy.
  // Keeping a separate direct-cancel path here would let one Escape press skip
  // queued messages even though the button correctly appends them first.
  const handleTransportEscapeCancel = useCallback((e: KeyboardEvent): boolean => {
    if (
      effectiveRuntimeType !== 'transport'
      || !isRunningSessionState(activeSession?.state)
      || shouldProtectTransportEscape(e)
    ) {
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    handleStopButtonPress();
    return true;
  }, [activeSession?.state, effectiveRuntimeType, handleStopButtonPress, shouldProtectTransportEscape]);

  useEffect(() => {
    const enabled = !compact && (keyboardActive ?? true);
    if (!enabled) return;
    const handler = (e: KeyboardEvent) => {
      if (handleInlineVoiceEscape(e)) return;
      handleTransportEscapeCancel(e);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [compact, handleInlineVoiceEscape, handleTransportEscapeCancel, keyboardActive]);

  const handleQueuedMessageRetry = useCallback((entry: LocalQueuedTransportEntry) => {
    if (entry.status !== 'failed') return;
    let commandId: string | null = null;
    try {
      // Re-resolve the markers in the retried text. The failed entry's text
      // keeps its `;;(name)` markers (values never live on the timeline), so a
      // bare resend would deliver the literal marker to a legend agent and
      // fail closed on shell/script. Resolving here — instead of replaying a
      // stored map — also keeps alias VALUES out of queue component state and
      // picks up any edit made since the original send.
      commandId = sendSessionMessage(entry.text, buildAliasSendExtra(entry.text, aliasAll));
    } catch {
      commandId = null;
    }
    if (!commandId) return;
    let dismissCommandId: string | false = false;
    try {
      dismissCommandId = sendQueuedMessageMutation('session.undo_queued_message', {
        clientMessageId: entry.clientMessageId,
      });
    } catch {
      dismissCommandId = false;
    }
    if (dismissCommandId) {
      queuedMutationRollbackRef.current.set(dismissCommandId, { type: 'undo', entry });
      setOptimisticallyRemovedQueuedIds((prev) => new Set([...prev, entry.clientMessageId]));
    }
    setOptimisticQueuedEntries((prev) => {
      const source = prev ?? incomingQueuedTransportEntries;
      const next = source.filter((item) => item.clientMessageId !== entry.clientMessageId);
      next.push({
        clientMessageId: commandId,
        text: entry.text,
        status: failedQueuedCommandIdsRef.current.has(commandId) ? 'failed' : 'sending',
        queuedAfterVersion: incomingQueuedTransportVersion,
        queuedAtMs: Date.now(),
      });
      return next;
    });
  }, [aliasAll, incomingQueuedTransportEntries, incomingQueuedTransportVersion, sendQueuedMessageMutation, sendSessionMessage]);

  const maybePersistComboSendSkip = useCallback(() => {
    if (!rememberComboSendChoice) return;
    setSkipComboSendConfirm(true);
    void comboSkipPref.save(true).catch(() => {});
  }, [comboSkipPref, rememberComboSendChoice]);

  const getSendValidationError = useCallback((payload: PendingSendPayload): string | null => {
    const text = (payload.delegation?.task ?? payload.text).trim();
    if (payload.delegation) {
      if (!text) return t('delegation.warning_empty_task');
      if (isDelegationUnsupportedControlText(text)) return t('delegation.warning_control_command');
      if (attachments.length > 0) return t('delegation.warning_attachments');
      if ((quotes?.length ?? 0) > 0 || Boolean(taskQuote)) return t('delegation.warning_quotes');
      if (/(^|\s)@[^@\s][^\s]*/.test(text)) return t('delegation.warning_file_refs');
      if (text.includes('@@') || p2pMode !== 'solo' || pendingAtTargetsRef.current.length > 0 || pendingConfigOverrideRef.current) {
        return t('delegation.warning_p2p_tokens');
      }
    }
    const routedModes: string[] = [];
    const directMode = payload.extra.p2pMode;
    if (typeof directMode === 'string') routedModes.push(directMode);
    const atTargets = payload.extra.p2pAtTargets;
    if (Array.isArray(atTargets)) {
      for (const target of atTargets) {
        if (target && typeof target === 'object' && 'mode' in target && typeof target.mode === 'string') {
          routedModes.push(target.mode);
        }
      }
    }
    if (!text && routedModes.some((mode) => isComboMode(mode))) {
      return t('p2p.combo_empty_message_warning');
    }
    if (!hasConfiguredP2pParticipants && routedModes.some((mode) => isComboMode(mode))) {
      return t('p2p.combo_requires_participants_hint');
    }
    return null;
  }, [attachments.length, hasConfiguredP2pParticipants, p2pMode, quotes, t, taskQuote]);

  const requestSend = useCallback((
    payload: PendingSendPayload | null,
    options?: {
      clearComposer?: boolean;
      retainOnRejection?: boolean;
      onConfirmedAccepted?: () => void;
      onConfirmedRejected?: (reason?: string) => void;
      onCanceled?: () => void;
    },
  ): 'accepted' | 'pending' | 'rejected' => {
    closeQuickSuggestions();
    if (!payload) {
      if (!activeSession) {
        showSendWarning(t('session.send_target_unavailable'));
      }
      return 'rejected';
    }
    const validationError = getSendValidationError(payload);
    if (validationError) {
      showSendWarning(validationError);
      return 'rejected';
    }
    clearSendWarning();
    const comboMode = typeof payload.extra.p2pMode === 'string' ? payload.extra.p2pMode : null;
    if (comboMode && isComboMode(comboMode) && !skipComboSendConfirm) {
      const uploadWarning = getUploadSendWarning();
      if (uploadWarning) {
        showSendWarning(uploadWarning);
        return 'rejected';
      }
      setRememberComboSendChoice(false);
      const confirmation: PendingComboSendConfirmation = {
        contextKey: mountedSkillsContextKey,
        payload,
        modeLabel: getP2pModeLabel(comboMode, t),
        clearComposer: !!options?.clearComposer,
        retainOnRejection: !!options?.retainOnRejection,
        onConfirmedAccepted: options?.onConfirmedAccepted,
        onConfirmedRejected: options?.onConfirmedRejected,
        onCanceled: options?.onCanceled,
      };
      pendingComboSendConfirmRef.current = confirmation;
      setPendingComboSendConfirm(confirmation);
      return 'pending';
    }
    return finalizeSend(payload, options);
  }, [activeSession, clearSendWarning, closeQuickSuggestions, finalizeSend, getSendValidationError, getUploadSendWarning, mountedSkillsContextKey, showSendWarning, skipComboSendConfirm, t]);

  const setVoiceInputModelLoadingHandler = useCallback(
    (cb: ((loading: boolean, variant?: string) => void) | null) => {
      if (Object.prototype.hasOwnProperty.call(VoiceInput, 'onModelLoading')) {
        VoiceInput.onModelLoading?.(cb);
      }
    },
    [],
  );
  const setVoiceInputAudioLevelHandler = useCallback(
    (cb: ((level: number) => void) | null) => {
      if (Object.prototype.hasOwnProperty.call(VoiceInput, 'onAudioLevel')) {
        VoiceInput.onAudioLevel?.(cb);
      }
    },
    [],
  );

  const applyInlineVoiceSegmentUpdate = useCallback((
    target: HTMLElement,
    nextPartial: string,
    options: {
      preserveRobot: boolean;
      restoreCaretInDom: boolean;
      remapSelection: boolean;
      historySnapshotText: string;
    },
  ): string => {
    const seg = inlineVoiceSegmentRef.current;
    const prevBeforeLen = seg.caretAfterSegment;
    const prefixLen = seg.prefix.replace(/\r\n?/g, '\n').length;
    const isFocused = typeof document !== 'undefined' && document.activeElement === target;
    const liveSel = options.remapSelection ? getComposerSelectionOffsets(target) : null;
    const savedSel = options.remapSelection
      && !liveSel
      && lastComposerSelectionRef.current?.textSnapshot === options.historySnapshotText
      ? { start: lastComposerSelectionRef.current.start, end: lastComposerSelectionRef.current.end }
      : null;
    const priorSel = options.remapSelection ? (liveSel ?? savedSel) : null;

    seg.hasCommittedPartial = true;
    seg.partial = nextPartial;
    const needSep = seg.prefix.length > 0
      && !/[\s\n]$/.test(seg.prefix)
      && nextPartial.length > 0
      && !/^[,.!?;:，。！？；：\s]/.test(nextPartial);
    const sep = needSep ? ' ' : '';
    const before = `${seg.prefix}${sep}${nextPartial}`;
    const newBeforeLen = before.replace(/\r\n?/g, '\n').length;
    seg.caretAfterSegment = newBeforeLen;

    programmaticVoiceWriteRef.current = true;
    try {
      writeInlineVoiceSegmentDom(
        target,
        before,
        seg.suffix,
        options.preserveRobot ? inlineVoiceRobotHostRef.current : null,
        options.restoreCaretInDom && isFocused,
        composerTokenRenderOptionsRef.current,
      );
      const currentEditingAfterWrite = readComposerElementText(target, { preserveEditingLines: true });
      seg.lastWrittenEditingText = currentEditingAfterWrite;
      if (options.remapSelection) {
        const mappedSel = remapSelectionAcrossInlineVoiceDrain(
          priorSel,
          prefixLen,
          prevBeforeLen,
          newBeforeLen,
          currentEditingAfterWrite.length,
        );
        if (isFocused || liveSel !== null) {
          setComposerSelectionOffsets(target, mappedSel.start, mappedSel.end);
        }
        lastComposerSelectionRef.current = {
          start: mappedSel.start,
          end: mappedSel.end,
          textSnapshot: currentEditingAfterWrite,
        };
      }
    } finally {
      programmaticVoiceWriteRef.current = false;
    }

    const currentPlain = readComposerElementText(target);
    const currentEditing = seg.lastWrittenEditingText;
    const nextHasText = !!currentPlain.trim();
    hasTextRef.current = nextHasText;
    setHasText(nextHasText);
    publishComposerTextRef.current(currentPlain);
    syncHistoryEditOrDraft(
      currentEditing,
      getNavigableHistory(
        quickDataDataRef.current,
        activeSessionIncognitoRef.current ? undefined : resolveLiveSession()?.name ?? undefined,
      ),
    );
    const inlineScope = voiceNotepadDraftScopeRef.current;
    if (inlineScope && currentEditing.trim()) {
      const nowMs = Date.now();
      if (
        currentEditing !== inlineDictationLastSavedTextRef.current
        && nowMs - inlineDictationLastSaveAtRef.current >= DICTATION_DRAFT_SAVE_INTERVAL_MS
      ) {
        if (writeOwnedVoiceDictationDraft({
          scope: inlineScope,
          text: currentEditing,
          baseText: inlineDictationBaseTextRef.current,
          ownedText: inlineDictationLastSavedTextRef.current || undefined,
          source: 'inline',
        }, undefined, nowMs)) {
          inlineDictationLastSavedTextRef.current = currentEditing;
          inlineDictationLastSaveAtRef.current = nowMs;
        }
      }
    }
    syncMobileComposerMetrics();
    scrollComposerToInlineVoiceTail(
      target,
      options.preserveRobot ? inlineVoiceRobotHostRef.current : null,
      0,
      newBeforeLen >= currentEditing.length,
      newBeforeLen,
    );
    return currentEditing;
  }, [resolveLiveSession, syncHistoryEditOrDraft, syncMobileComposerMetrics]);
  applyInlineVoiceSegmentUpdateRef.current = applyInlineVoiceSegmentUpdate;

  const stopInlineVoice = useCallback((options?: {
    abort?: boolean;
    restoreCaret?: boolean;
    skipStateUpdate?: boolean;
    skipPolish?: boolean;
  }): Promise<void> => {
    const abort = options?.abort ?? true;
    const skipPolish = options?.skipPolish ?? false;
    const wasActive = inlineVoiceActiveRef.current;
    const activeToken = inlineVoiceTokenRef.current;
    inlineVoicePolishTokenRef.current += 1;
    if (abort) {
      inlineVoiceEngineSwitchRef.current.active = false;
      inlineVoiceEngineSwitchRef.current.stopPromise = null;
      inlineVoiceEngineSwitchRef.current.seq += 1;
      inlineVoiceTokenRef.current += 1;
      inlineVoiceDrainingTokenRef.current = null;
    } else if (wasActive) {
      // Keep the active token valid while VoiceInput.stopListening({ abort: false }) drains trailing results.
      inlineVoiceDrainingTokenRef.current = activeToken;
    }
    if (inlineVoiceRecognizingTimerRef.current !== null) {
      clearTimeout(inlineVoiceRecognizingTimerRef.current);
      inlineVoiceRecognizingTimerRef.current = null;
    }
    inlineVoiceActiveRef.current = false;
    if (
      composerFocusedRef.current
      || (typeof document !== 'undefined' && !!divRef.current && document.activeElement === divRef.current)
    ) {
      suppressAutoDictateUntilBlurRef.current = true;
    }
    if (!options?.skipStateUpdate) {
      setInlineVoiceActive(false);
      setInlineVoiceRecognizing(false);
      setInlineVoiceLevel(0);
      setVoiceModelLoading(false);
      inlineVoiceHudLevelRef.current?.reset();
    }
    if (wasActive) {
      setVoiceInputAudioLevelHandler(null);
      setVoiceInputModelLoadingHandler(null);
    }
    const caretTarget = inlineVoiceSegmentRef.current.caretAfterSegment;
    detachInlineVoiceRobotHost(inlineVoiceRobotHostRef.current);
    if (divRef.current) {
      const stoppedText = readComposerElementText(divRef.current, { preserveEditingLines: true });
      const clampedCaret = Math.min(caretTarget, stoppedText.length);
      lastComposerSelectionRef.current = {
        start: clampedCaret,
        end: clampedCaret,
        textSnapshot: stoppedText,
      };
      if (
        options?.restoreCaret
        && typeof document !== 'undefined'
        && document.activeElement === divRef.current
      ) {
        setComposerCaretOffset(divRef.current, clampedCaret);
      }
      if (!stoppedText.trim()) {
        setInlineVoiceExpanded(false);
        if (wasActive && voiceNotepadDraftScopeRef.current) {
          deleteOwnedVoiceDictationDraft({
            scope: voiceNotepadDraftScopeRef.current,
            ownedText: inlineDictationLastSavedTextRef.current || undefined,
            baseText: inlineDictationLastSavedTextRef.current ? inlineDictationBaseTextRef.current : undefined,
          });
          inlineDictationLastSavedTextRef.current = '';
          inlineDictationLastSaveAtRef.current = 0;
        }
      } else {
        if (wasActive && voiceNotepadDraftScopeRef.current) {
          const nowMs = Date.now();
          if (writeOwnedVoiceDictationDraft({
            scope: voiceNotepadDraftScopeRef.current,
            text: stoppedText,
            baseText: inlineDictationBaseTextRef.current,
            ownedText: inlineDictationLastSavedTextRef.current || undefined,
            source: 'inline',
          }, undefined, nowMs)) {
            inlineDictationLastSavedTextRef.current = stoppedText;
            inlineDictationLastSaveAtRef.current = nowMs;
          }
        }
        scrollComposerToInlineVoiceTail(
          divRef.current,
          null,
          0,
          clampedCaret >= stoppedText.length,
          clampedCaret,
        );
      }
    }
    if (wasActive) {
      return Promise.resolve(VoiceInput.stopListening({ abort }))
        .catch(() => {})
        .then(() => {
          if (abort || inlineVoiceDrainingTokenRef.current !== activeToken || inlineVoiceTokenRef.current !== activeToken) {
            return;
          }
          inlineVoiceDrainingTokenRef.current = null;
          if (skipPolish || inlineVoiceEngineSwitchRef.current.active) {
            return;
          }
          const completedToken = ++inlineVoiceTokenRef.current;
          if (!mountedRef.current || !hasNativeProPlugin()) return;
          const target = divRef.current;
          if (!target || !target.isConnected) return;
          const seg = inlineVoiceSegmentRef.current;
          const rawDictated = seg.partial;
          if (!seg.hasCommittedPartial || !rawDictated.trim()) return;
          const expectedSnapshot = readComposerElementText(target, { preserveEditingLines: true });
          if (expectedSnapshot !== seg.lastWrittenEditingText) return;

          const polishToken = ++inlineVoicePolishTokenRef.current;
          const polishLanguage = resolvedInlinePolishLanguageRef.current;
          const polishProject = resolvedInlinePolishProjectRef.current;
          const polishContext = (polishLanguage || polishProject)
            ? {
                ...(polishLanguage ? { language: polishLanguage } : {}),
                ...(polishProject ? { project: polishProject } : {}),
              }
            : undefined;

          void polishTranscriptViaNativePro(rawDictated, polishContext)
            .then((polished) => {
              if (!mountedRef.current) return;
              if (inlineVoicePolishTokenRef.current !== polishToken) return;
              if (inlineVoiceTokenRef.current !== completedToken) return;
              if (inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current !== null) return;
              const liveEl = divRef.current;
              if (!liveEl || !liveEl.isConnected) return;
              const currentSnapshot = readComposerElementText(liveEl, { preserveEditingLines: true });
              if (currentSnapshot !== expectedSnapshot) return;
              if (!polished.trim() || polished === rawDictated) return;

              applyInlineVoiceSegmentUpdateRef.current(liveEl, polished, {
                preserveRobot: false,
                restoreCaretInDom: false,
                remapSelection: true,
                historySnapshotText: expectedSnapshot,
              });
            })
            .catch(() => {});
        });
    }
    return Promise.resolve();
  }, []);
  stopInlineVoiceRef.current = stopInlineVoice;

  const insertQuickCollabMarker = useCallback((
    agent: Pick<QuickCollabAgentDto, 'targetServerId' | 'targetSessionKey' | 'effectiveAlias'>,
    options?: {
      savedButtonSelection?: SavedPickerSelection | null;
      activeTrigger?: ActiveButtonTrigger | null;
      recordedRange?: RecordedInlineTriggerRange | null;
      preserveTrailingText?: boolean;
    },
  ): string | null => {
    const marker = buildQuickCollabComposerReference(
      agent.targetServerId,
      agent.targetSessionKey,
      agent.effectiveAlias,
    );
    const shouldResolveRange = !options?.preserveTrailingText
      || options.activeTrigger?.kind === 'at'
      || options.recordedRange?.kind === 'at';
    const range = shouldResolveRange
      ? resolveTriggerReplaceRange('at', options?.activeTrigger ?? null, {
          recorded: options?.recordedRange ?? null,
        })
      : null;
    if (range?.stale) return null;
    if (range) {
      return replaceComposerRange(range.start, range.end, marker, {
        trailingSpace: true,
        leadingSpaceIfNeeded: false,
      });
    }
    if (options?.savedButtonSelection) {
      return applyButtonPickerInsertion(marker, options.savedButtonSelection);
    }
    const el = divRef.current;
    const text = el
      ? readComposerElementText(el, options?.preserveTrailingText ? { preserveEditingLines: true } : undefined)
      : '';
    const before = options?.preserveTrailingText ? text : text.replace(TRAILING_AT_TRIGGER_RE, '');
    const nextText = `${before}${before && !/\s$/u.test(before) ? ' ' : ''}${marker} `;
    if (el) {
      writeComposerManualText(el, nextText);
      focusComposerForTyping();
      setComposerCaretOffset(el, nextText.length);
    }
    setHasText(true);
    publishComposerText(nextText);
    return nextText;
  }, [applyButtonPickerInsertion, focusComposerForTyping, publishComposerText, replaceComposerRange, resolveTriggerReplaceRange]);

  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const taskQuoteRef = useRef(taskQuote);
  taskQuoteRef.current = taskQuote;

  const handleSend = useCallback(() => {
    inlineVoicePolishTokenRef.current += 1;
    suppressAutoDictateUntilBlurRef.current = false;
    if (inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current !== null) {
      stopInlineVoice({ abort: true, restoreCaret: false });
    }
    // Leading `@alias` / canonical `@(server/session)-(alias)` group send:
    // dispatches directly via POST /api/quick-collab/send?serverId=... without waking current window AI.
    if (
      quickCollabAvailable
      && !editingQueuedMessageId
      && !pendingDelegateTarget
      && serverId
      && activeSession?.name
    ) {
      const rawBody = divRef.current ? readComposerElementText(divRef.current).trim() : '';
      if (rawBody.startsWith('@') && !isSlashControlCommandText(rawBody)) {
        const parsedMembers = nonAdvisorQuickCollabAgents.map((a) => ({
          serverId: a.targetServerId,
          sessionKey: a.targetSessionKey,
          kind: a.targetKind,
          effectiveAlias: a.effectiveAlias,
          defaultName: a.defaultName,
          missing: a.missing,
        }));
        const parsedLead = parseLeadingQuickCollabMentions(rawBody, parsedMembers, councilMentions.councilMembers);
        if (parsedLead.isAll && parsedLead.isCouncil) {
          showSendWarning(t('quick_collab.error_all_and_council_conflict'));
          return;
        }
        if (parsedLead.isCouncil && parsedLead.targets.length === 0) {
          showSendWarning(t('advisoryCouncil.error_empty_council'));
          return;
        }
        if (parsedLead.isAll && parsedLead.targets.length === 0) {
          showSendWarning(t('quick_collab.error_empty_roster'));
          return;
        }
        const sentQuotesSnapshot = quotes ? quotes.slice() : [];
        const sentTaskQuoteSnapshot = taskQuote ?? null;
        const quotePrefix = formatQuickCollabQuotesPrefix(sentQuotesSnapshot, sentTaskQuoteSnapshot);
        if (parsedLead.targets.length > 0 && (parsedLead.body.length > 0 || quotePrefix.quotes.length > 0 || attachments.length > 0 || uploading)) {
          if (
            uploading
            || mountedSkills.length > 0
          ) {
            showSendWarning(t('quick_collab.error_unsupported_attachments'));
            return;
          }
          const sentWindowKey = liveQuickCollabWindowKeyRef.current;
          if (!sentWindowKey || quickCollabInFlightKeysRef.current.has(sentWindowKey)) return;
          if (parsedLead.targets.length > QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND) {
            showSendWarning(t('quick_collab.error_too_many_targets', { max: QUICK_COLLAB_LIMITS.MAX_TARGETS_PER_SEND }));
            return;
          }
          quickCollabInFlightKeysRef.current.add(sentWindowKey);
          const hostServerId = serverId;
          const hostSessionKey = activeSession.name;
          const sentDraftKey = draftKey;
          const sentAttachmentDraftKey = attachmentDraftKey;
          const sentRawBody = rawBody;
          const sentWakeHost = quickCollabWakeHost;
          const sentAttachments = attachments.slice();
          const hasAttachments = sentAttachments.length > 0;
          const bodyWithQuotes = quotePrefix.block
            ? (parsedLead.body ? `${quotePrefix.block}\n\n${parsedLead.body}` : quotePrefix.block)
            : parsedLead.body;
          const displayWithQuotes = quotePrefix.block
            ? injectQuoteBlockIntoDisplayText(parsedLead.displayText, parsedLead.body, quotePrefix.block)
            : parsedLead.displayText;
          const hostBody = hasAttachments
            ? prependAttachmentRefsToBody(bodyWithQuotes, sentAttachments)
            : bodyWithQuotes;
          const hostDisplayText = hasAttachments
            ? injectAttachmentRefsIntoDisplayText(displayWithQuotes, bodyWithQuotes, sentAttachments)
            : displayWithQuotes;
          const originAttachments = hasAttachments
            ? buildQuickCollabOriginAttachments(sentAttachments)
            : undefined;
          const bindTargetsSnapshot = (!parsedLead.isAll && !parsedLead.isCouncil) || hasAttachments;
          void sendQuickCollabMessage(
            {
              hostServerId,
              hostSessionKey,
              body: hostBody,
              displayText: hostDisplayText,
              ...(originAttachments ? { originAttachments } : {}),
              ...(parsedLead.isAll ? { all: true } : {}),
              ...(parsedLead.isCouncil ? { council: true } : {}),
              wakeHostOnReply: sentWakeHost,
              targets: bindTargetsSnapshot
                ? parsedLead.targets.map((tgt) => ({
                    serverId: tgt.serverId,
                    sessionKey: tgt.sessionKey,
                    alias: tgt.effectiveAlias,
                  }))
                : [],
            },
            {
              relayOrigin: quickCollabExternalRelayOrigin,
              ...(quickCollabExplicitAccountUserId !== undefined ? { accountUserId: quickCollabExplicitAccountUserId } : {}),
            },
          ).then((res) => {
            const sameWindow = liveQuickCollabWindowKeyRef.current === sentWindowKey;
            const currentBody = divRef.current ? readComposerElementText(divRef.current).trim() : '';
            if (sameWindow && liveDraftKeyRef.current === sentDraftKey && currentBody === sentRawBody) {
              if (divRef.current) writeComposerManualText(divRef.current, '');
              lastComposerSelectionRef.current = null;
              hasTextRef.current = false;
              setHasText(false);
              publishComposerText('');
              if (sentDraftKey) safeSessionStorageRemoveItem(sentDraftKey);
            }
            const sameAttachments = attachmentDraftRef.current.length === sentAttachments.length
              && attachmentDraftRef.current.every((a, i) => a.path === sentAttachments[i]?.path && a.id === sentAttachments[i]?.id);
            if (sameWindow && hasAttachments && sameAttachments) {
              setAttachments([]);
              setAttachmentsExpanded(false);
              attachmentDraftRef.current = [];
              if (sentAttachmentDraftKey) safeSessionStorageRemoveItem(sentAttachmentDraftKey);
            }
            if (sameWindow && sentQuotesSnapshot.length > 0) {
              const liveQuotes = quotesRef.current ?? [];
              const prefixMatches = liveQuotes.length >= sentQuotesSnapshot.length
                && sentQuotesSnapshot.every((q, i) => liveQuotes[i] === q);
              if (prefixMatches) {
                for (let i = sentQuotesSnapshot.length - 1; i >= 0; i -= 1) {
                  onRemoveQuote?.(i);
                }
              }
            }
            if (sameWindow && sentTaskQuoteSnapshot && taskQuoteRef.current === sentTaskQuoteSnapshot) {
              onRemoveTaskQuote?.();
            }
            if (!sameWindow) return;
            clearSendWarning();
            const failed = res.results.filter((r) => r.status === QUICK_COLLAB_SEND_STATUS.FAILED);
            const queued = res.results.filter((r) => r.status === QUICK_COLLAB_SEND_STATUS.QUEUED);
            if (failed.length > 0) {
              showSendWarning(t('quick_collab.send_partial_failed', { count: failed.length }));
            } else if (queued.length > 0) {
              onSuccessToast?.(t('quick_collab.send_queued', { count: queued.length }));
            }
          }).catch((err) => {
            if (liveQuickCollabWindowKeyRef.current === sentWindowKey) {
              showSendWarning(err instanceof Error ? err.message : t('quick_collab.error_generic'));
            }
          }).finally(() => {
            quickCollabInFlightKeysRef.current.delete(sentWindowKey);
          });
          return;
        }
      }
    }
    const outcome = requestSend(buildSendPayload(), { clearComposer: true });
    if (outcome === 'rejected' && !inputDisabledRef.current && divRef.current) {
      const el = divRef.current;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (
        !composerFocusedRef.current
        || el.getAttribute('contenteditable') !== 'true'
        || active !== el
      ) {
        focusComposerForTyping({ moveCursorToEnd: true });
      }
    }
  }, [activeSession?.name, attachmentDraftKey, attachments, buildSendPayload, clearSendWarning, councilMentions.councilMembers, draftKey, editingQueuedMessageId, focusComposerForTyping, mountedSkills.length, nonAdvisorQuickCollabAgents, onRemoveQuote, onRemoveTaskQuote, onSuccessToast, pendingDelegateTarget, publishComposerText, quickCollabAvailable, quickCollabExplicitAccountUserId, quickCollabExternalRelayOrigin, quickCollabWakeHost, quotes, requestSend, serverId, showSendWarning, t, taskQuote, uploading]);

  const handleQuickAgentDelegationDispatch = useCallback((input: {
    sessionName: string;
    label: string;
    task: string;
    preset: QuickAgentDelegationPreset;
  }) => {
    const task = input.task.trim();
    if (!task) {
      setQuickDelegationError(t('delegation.warning_empty_task'));
      return;
    }
    if (isDelegationUnsupportedControlText(task)) {
      setQuickDelegationError(t('delegation.warning_control_command'));
      return;
    }
    setQuickDelegationError(null);
    const outcome = finalizeSend({
      text: buildAgentDelegationOrchestrationPrompt({
        targetSession: input.sessionName,
        targetLabel: input.label,
        task,
        auditCycle: input.preset === 'audit',
        uiLocale: i18n.resolvedLanguage ?? i18n.language,
      }),
      extra: {},
      delegation: {
        targetSession: input.sessionName,
        targetLabel: input.label,
        task,
      },
    }, { programmaticDelegation: true });
    if (outcome === 'accepted') {
      setPeerAuditOpen(false);
      return;
    }
    setQuickDelegationError(t('peerAuditQuick.sendFailed'));
  }, [finalizeSend, i18n.language, i18n.resolvedLanguage, t]);

  const handleDirectComboSelect = useCallback((mode: string, roundsOverride?: number) => {
    setP2pOpen(false);
    if (isCurrentSessionP2pMember) {
      showSendWarning(t('p2p.member_cannot_initiate_discussion'));
      return;
    }
    const selection = p2pSavedConfig
      ? buildP2pConfigSelection(sanitizeP2pSavedConfig(p2pSavedConfig, { scopeSession: rootSession }), mode, roundsOverride ?? p2pSavedConfig.rounds ?? 1)
      : null;
    const payloadOptions: BuildSendPayloadOptions = selection
      ? {
          modeOverride: mode,
          syntheticAtTargets: [{
            session: '__all__',
            mode: 'config',
            label: selection.rounds > 1 ? `@@all(${selection.modeOverride} ×${selection.rounds})` : `@@all(${selection.modeOverride})`,
          }],
          syntheticConfigOverride: selection,
        }
      : { modeOverride: mode };
    requestSend(buildSendPayload(payloadOptions), { clearComposer: true });
  }, [buildSendPayload, isCurrentSessionP2pMember, p2pSavedConfig, requestSend, rootSession, showSendWarning, t]);

  const handleComboSendCancel = useCallback(() => {
    const pending = pendingComboSendConfirmRef.current;
    maybePersistComboSendSkip();
    pendingComboSendConfirmRef.current = null;
    setPendingComboSendConfirm(null);
    setRememberComboSendChoice(false);
    pending?.onCanceled?.();
  }, [maybePersistComboSendSkip]);

  const handleComboSendConfirm = useCallback(() => {
    const pending = pendingComboSendConfirmRef.current;
    if (!pending) return;
    // Consume the authority before sending. A repeated click or stale handler
    // can therefore never dispatch the same voice transcript twice.
    pendingComboSendConfirmRef.current = null;
    setPendingComboSendConfirm(null);
    setRememberComboSendChoice(false);
    if (pending.contextKey !== mountedSkillsContextKey) return;
    maybePersistComboSendSkip();
    const outcome = finalizeSend(pending.payload, {
      clearComposer: pending.clearComposer,
      retainOnRejection: pending.retainOnRejection,
    });
    if (outcome === 'accepted') pending.onConfirmedAccepted?.();
    else pending.onConfirmedRejected?.(lastSendWarningRef.current ?? undefined);
  }, [finalizeSend, maybePersistComboSendSkip, mountedSkillsContextKey]);

  const sendOpenSpecPrompt = useCallback((
    text: string,
    callbacks?: {
      onHttpFailure?: (err: unknown) => void;
      onHttpSuccess?: () => void;
      onDispatched?: (transport: 'ws' | 'http') => void;
      /** True for non-chat modal launchers (e.g. OpenSpec Auto Deliver) that must surface 503/offline errors immediately so the user can retry the modal. */
      directFailureReporting?: boolean;
    },
  ): 'accepted' | 'rejected' => {
    return finalizeSend(
      { text, extra: {} },
      { clearComposer: false, programmaticDelegation: true, ...callbacks },
    );
  }, [finalizeSend]);

  const launchOpenSpecAutoDeliver = useCallback((changeName: string, options: { autoCommitPush: boolean }) => {
    if (openSpecAutoDispatchPendingRef.current) return;
    const slugResult = validateOpenSpecChangeSlug(changeName);
    if (!slugResult.ok) {
      onErrorToast?.(t('openspec.auto.invalid_change_name'));
      return;
    }
    const prompt = buildOpenSpecTaskDeliveryPrompt({
      changeName: slugResult.value,
      autoCommitPush: options.autoCommitPush,
      locale: i18n.language,
    });
    const dispatchGen = ++openSpecAutoDispatchGenRef.current;
    let dispatchedTransport: 'ws' | 'http' | null = null;
    const finishSuccess = () => {
      if (openSpecAutoDispatchGenRef.current !== dispatchGen) return;
      openSpecAutoDispatchPendingRef.current = false;
      setOpenSpecAutoDispatching(false);
      setOpenSpecAutoLauncherChange(null);
      setOpenSpecOpen(false);
      onOpenTaskConsole?.();
      onSuccessToast?.(t('openspec.auto.dispatched_toast', { changeName: slugResult.value }));
    };
    const finishFailure = () => {
      if (openSpecAutoDispatchGenRef.current !== dispatchGen) return;
      openSpecAutoDispatchPendingRef.current = false;
      setOpenSpecAutoDispatching(false);
      onErrorToast?.(t('openspec.auto.error.launch_failed'));
    };
    const outcome = sendOpenSpecPrompt(prompt, {
      onDispatched: (transport) => {
        dispatchedTransport = transport;
      },
      onHttpSuccess: finishSuccess,
      onHttpFailure: finishFailure,
    });
    if (outcome !== 'accepted') {
      finishFailure();
      return;
    }
    if (dispatchedTransport === 'http') {
      openSpecAutoDispatchPendingRef.current = true;
      setOpenSpecAutoDispatching(true);
      return;
    }
    finishSuccess();
  }, [i18n.language, onErrorToast, onOpenTaskConsole, onSuccessToast, sendOpenSpecPrompt, t]);

  // Voice is an alternate editor for the same composer, not a separate send
  // lane. Reuse the ordinary payload builder so the current attachment/quote/
  // routing snapshot is sent and cleared with the same success semantics.
  const handleVoiceSend = useCallback((
    voiceText: string,
    options?: {
      onRejected?: (reason?: string) => void;
      onPendingCanceled?: () => void;
      reopenOverlay?: boolean;
    },
  ) => {
    const reopenWithText = () => {
      if (!options?.reopenOverlay) return;
      setVoiceOverlayInitialText(voiceText);
      setVoiceOverlayAutoStart(false);
      setVoiceOpen(true);
    };
    const outcome = requestSend(buildSendPayload({ textOverride: voiceText }), {
      clearComposer: true,
      retainOnRejection: true,
      onConfirmedAccepted: () => {
        if (voiceNotepadDraftScopeRef.current) {
          deleteOwnedVoiceDictationDraft({
            scope: voiceNotepadDraftScopeRef.current,
            ownedText: inlineDictationLastSavedTextRef.current || voiceText || undefined,
            currentText: voiceText,
            baseText: inlineDictationLastSavedTextRef.current ? inlineDictationBaseTextRef.current : undefined,
          });
          inlineDictationLastSavedTextRef.current = '';
          inlineDictationLastSaveAtRef.current = 0;
        }
        setVoiceOpen(false);
        setVoiceOverlayInitialText(null);
        setVoiceOverlayInitialBaseText(null);
        setVoiceOverlayAutoStart(true);
      },
      onConfirmedRejected: (reason) => {
        reopenWithText();
        options?.onRejected?.(reason);
      },
      onCanceled: () => {
        clearSendWarning();
        reopenWithText();
        options?.onPendingCanceled?.();
      },
    });
    if (outcome === 'rejected') {
      options?.onRejected?.(lastSendWarningRef.current ?? undefined);
    }
    return outcome;
  }, [buildSendPayload, clearSendWarning, requestSend]);

  const handleVoiceOverlaySend = useCallback(
    (voiceText: string) => handleVoiceSend(voiceText, { reopenOverlay: true }),
    [handleVoiceSend],
  );
  const getLastSendWarning = useCallback(() => lastSendWarningRef.current, []);

  const handleVoicePendingClose = useCallback((pendingText: string) => {
    if (divRef.current) {
      writeComposerManualText(divRef.current, pendingText);
    }
    hasTextRef.current = !!pendingText.trim();
    setHasText(!!pendingText.trim());
    publishComposerText(pendingText);
    draftRef.current = pendingText;
    if (draftKey) safeSessionStorageSetItem(draftKey, pendingText);
    setVoiceOverlayInitialText(pendingText);
    setVoiceOverlayInitialBaseText(null);
    setVoiceOverlayAutoStart(false);
    setVoiceOpen(false);
  }, [draftKey, publishComposerText]);

  const handleVoiceDismissWithDraft = useCallback((unsentText: string): boolean => {
    if (!unsentText.trim()) return true;
    const el = divRef.current;
    const currentComposer = el ? readComposerElementText(el) : '';
    const openingSnapshot = voiceOverlayInitialSnapshotRef.current;
    if (currentComposer.trim() && currentComposer !== openingSnapshot) {
      return false;
    }
    if (el) {
      writeComposerManualText(el, unsentText);
    }
    hasTextRef.current = true;
    setHasText(true);
    publishComposerText(unsentText);
    draftRef.current = unsentText;
    if (draftKey) safeSessionStorageSetItem(draftKey, unsentText);
    syncMobileComposerMetrics();
    return true;
  }, [draftKey, publishComposerText, syncMobileComposerMetrics]);

  // Flush active inline dictation to crash-safe localStorage before WKWebView hides or reloads.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const flushInlineDictation = () => {
      if (!inlineVoiceActiveRef.current) return;
      const scope = voiceNotepadDraftScopeRef.current;
      const el = divRef.current;
      if (!scope || !el) return;
      const text = readComposerElementText(el, { preserveEditingLines: true });
      if (!text.trim()) return;
      const nowMs = Date.now();
      if (writeOwnedVoiceDictationDraft({
        scope,
        text,
        baseText: inlineDictationBaseTextRef.current,
        ownedText: inlineDictationLastSavedTextRef.current || undefined,
        source: 'inline',
      }, undefined, nowMs)) {
        inlineDictationLastSavedTextRef.current = text;
        inlineDictationLastSaveAtRef.current = nowMs;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushInlineDictation();
    };
    window.addEventListener('pagehide', flushInlineDictation);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushInlineDictation);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const openStandardVoiceOverlay = useCallback(() => {
    if (inputDisabledRef.current) return;
    clearDeferredPrimeCancel();
    didPrimeVoiceGestureRef.current = false;
    if (!hasVoiceNotepadDraft && VoiceInput.isAvailable()) {
      primeVoiceInputGesture({ deferAudioPause: false, projectKey: resolvedVoiceHotwordProjectKey });
    }
    clearSendWarning();
    voiceOverlayInitialSnapshotRef.current = divRef.current ? readComposerElementText(divRef.current) : '';
    setVoiceOverlayInitialText(null);
    setVoiceOverlayInitialBaseText(null);
    setVoiceOverlayAutoStart(true);
    setVoiceOpen(true);
  }, [clearDeferredPrimeCancel, clearSendWarning, hasVoiceNotepadDraft, resolvedVoiceHotwordProjectKey]);

  const pulseInlineRecognizing = useCallback(() => {
    setInlineVoiceRecognizing(true);
    if (inlineVoiceRecognizingTimerRef.current !== null) {
      clearTimeout(inlineVoiceRecognizingTimerRef.current);
    }
    inlineVoiceRecognizingTimerRef.current = setTimeout(() => {
      inlineVoiceRecognizingTimerRef.current = null;
      setInlineVoiceRecognizing(false);
    }, 900);
  }, []);

  const interruptInlineVoiceForManualEdit = useCallback(() => {
    inlineVoicePolishTokenRef.current += 1;
    if (!inlineVoiceActiveRef.current && inlineVoiceDrainingTokenRef.current === null) return;
    const wasActive = inlineVoiceActiveRef.current;
    inlineVoiceTokenRef.current += 1;
    inlineVoiceDrainingTokenRef.current = null;
    if (inlineVoiceRecognizingTimerRef.current !== null) {
      clearTimeout(inlineVoiceRecognizingTimerRef.current);
      inlineVoiceRecognizingTimerRef.current = null;
    }
    inlineVoiceActiveRef.current = false;
    if (
      composerFocusedRef.current
      || (typeof document !== 'undefined' && !!divRef.current && document.activeElement === divRef.current)
    ) {
      suppressAutoDictateUntilBlurRef.current = true;
    }
    setInlineVoiceActive(false);
    setInlineVoiceRecognizing(false);
    setInlineVoiceLevel(0);
    setVoiceModelLoading(false);
    inlineVoiceHudLevelRef.current?.reset();
    setVoiceInputAudioLevelHandler(null);
    setVoiceInputModelLoadingHandler(null);
    // Detach the robot badge without rewriting root text so browser-inserted edits stay intact.
    detachInlineVoiceRobotHost(inlineVoiceRobotHostRef.current);
    if (wasActive) {
      void Promise.resolve(VoiceInput.stopListening({ abort: true })).catch(() => {});
    }
  }, []);
  interruptInlineVoiceRef.current = interruptInlineVoiceForManualEdit;
  const invalidateInlineVoiceIfPendingEdit = useCallback((options?: { onlyIfTextChanged?: boolean }) => {
    if (programmaticVoiceWriteRef.current) return;
    const el = divRef.current;
    if (
      options?.onlyIfTextChanged
      && !imeComposingRef.current
      && inlineVoiceActiveRef.current
      && el
      && readComposerElementText(el, { preserveEditingLines: true }) === inlineVoiceSegmentRef.current.lastWrittenEditingText
    ) {
      return;
    }
    inlineVoicePolishTokenRef.current += 1;
    if (inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current !== null) {
      interruptInlineVoiceForManualEdit();
    }
  }, [interruptInlineVoiceForManualEdit]);
  invalidateInlineVoiceRef.current = invalidateInlineVoiceIfPendingEdit;

  const startInlineVoice = useCallback((): boolean => {
    if (inputDisabledRef.current || !VoiceInput.isAvailable()) return false;
    const el = divRef.current;
    if (!el || !el.isConnected) return false;
    clearDeferredPrimeCancel();
    didPrimeVoiceGestureRef.current = false;
    const liveSel = getComposerSelectionOffsets(el);
    const initialText = readComposerElementText(el, { preserveEditingLines: true });
    const savedSel = !liveSel && lastComposerSelectionRef.current?.textSnapshot === initialText
      ? { start: lastComposerSelectionRef.current.start, end: lastComposerSelectionRef.current.end }
      : null;
    const existingSel = liveSel ?? savedSel;
    if (typeof document === 'undefined' || document.activeElement !== el) {
      focusComposerForTyping(existingSel ? undefined : { moveCursorToEnd: true });
      clearDeferredPrimeCancel();
      didPrimeVoiceGestureRef.current = false;
      if (existingSel) {
        setComposerSelectionOffsets(el, existingSel.start, existingSel.end);
      }
    }
    const fullText = readComposerElementText(el, { preserveEditingLines: true });
    inlineDictationBaseTextRef.current = fullText;
    if (voiceNotepadDraftScopeRef.current) {
      preserveConflictingVoiceDictationDraft(voiceNotepadDraftScopeRef.current, fullText);
    }
    const start = existingSel ? Math.min(existingSel.start, fullText.length) : fullText.length;
    const end = existingSel ? Math.min(existingSel.end, fullText.length) : fullText.length;
    const prefix = fullText.slice(0, start);
    const selectedText = fullText.slice(start, end);
    const suffix = fullText.slice(end);
    const robotHost = inlineVoiceRobotHostRef.current ?? createInlineVoiceRobotHost();
    inlineVoiceRobotHostRef.current = robotHost;
    inlineVoiceSegmentRef.current = {
      prefix,
      selectedText,
      suffix,
      partial: '',
      hasCommittedPartial: false,
      caretAfterSegment: start + selectedText.length,
      lastWrittenEditingText: (prefix + selectedText + suffix).replace(/\r\n?/g, '\n'),
    };

    programmaticVoiceWriteRef.current = true;
    try {
      writeInlineVoiceSegmentDom(el, prefix + selectedText, suffix, robotHost, true);
      inlineVoiceSegmentRef.current.lastWrittenEditingText = readComposerElementText(el, { preserveEditingLines: true });
    } finally {
      programmaticVoiceWriteRef.current = false;
    }

    const token = ++inlineVoiceTokenRef.current;
    inlineVoicePolishTokenRef.current += 1;
    inlineVoiceDrainingTokenRef.current = null;
    inlineVoiceActiveRef.current = true;
    setInlineVoiceActive(true);
    setInlineVoiceExpanded(true);
    setInlineVoiceRecognizing(false);
    setInlineVoiceLevel(0);
    setVoiceModelLoading(false);
    inlineVoiceHudLevelRef.current?.reset();
    setInlineVoicePermissionTarget(null);
    readVoiceInputMethod<(opts?: { keepIfPrimed?: boolean }) => void>('markVoicePressTimestamp')?.({ keepIfPrimed: true });
    primeVoiceInputGesture({
      deferAudioPause: false,
      projectKey: resolvedVoiceHotwordProjectKey,
      interruptPendingStop: true,
    });

    setVoiceInputModelLoadingHandler((loading) => {
      if (!mountedRef.current || inlineVoiceTokenRef.current !== token || !inlineVoiceActiveRef.current) return;
      if (loading) {
        inlineVoiceHudLevelRef.current?.reset();
      }
      setVoiceModelLoading(loading);
    });

    setVoiceInputAudioLevelHandler((rawLevel) => {
      if (!mountedRef.current || inlineVoiceTokenRef.current !== token || !inlineVoiceActiveRef.current) return;
      inlineVoiceHudLevelRef.current?.push(rawLevel);
      setInlineVoiceLevel(clampVoiceRobotLevel(rawLevel));
    });

    let started = false;
    let errorReported = false;
    void Promise.resolve(VoiceInput.startListening(
      (partial) => {
        const isCurrentToken = inlineVoiceTokenRef.current === token;
        const isActiveOrDraining = inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current === token;
        if (!isCurrentToken || !isActiveOrDraining) return;
        const target = divRef.current;
        if (!target) return;
        const seg = inlineVoiceSegmentRef.current;
        const isDraining = !inlineVoiceActiveRef.current;
        if (isDraining) {
          const currentDomEditing = readComposerElementText(target, { preserveEditingLines: true });
          if (currentDomEditing !== seg.lastWrittenEditingText) {
            inlineVoiceTokenRef.current += 1;
            inlineVoiceDrainingTokenRef.current = null;
            return;
          }
        }
        if (!partial && !seg.hasCommittedPartial) return;
        applyInlineVoiceSegmentUpdate(target, partial, {
          preserveRobot: inlineVoiceActiveRef.current,
          restoreCaretInDom: !isDraining,
          remapSelection: isDraining,
          historySnapshotText: seg.lastWrittenEditingText,
        });
        if (inlineVoiceActiveRef.current) {
          pulseInlineRecognizing();
        }
      },
      (listening) => {
        if (inlineVoiceTokenRef.current !== token) return;
        if (listening) {
          started = true;
          return;
        }
        if (started && inlineVoiceActiveRef.current) {
          stopInlineVoice({
            abort: false,
            restoreCaret: typeof document !== 'undefined' && document.activeElement === divRef.current,
          });
        }
      },
      (err) => {
        if (inlineVoiceTokenRef.current !== token) return;
        errorReported = true;
        stopInlineVoice({
          abort: true,
          restoreCaret: typeof document !== 'undefined' && document.activeElement === divRef.current,
        });
        const trimmedErr = err?.trim() ?? '';
        if (trimmedErr && VoiceInput.isVoicePermissionErrorText(trimmedErr)) {
          setInlineVoicePermissionTarget(VoiceInput.getPcAppPermissionDeniedTarget?.() ?? 'mic');
        } else if (trimmedErr) {
          showSendWarning(formatInlineVoiceError(trimmedErr, t));
        }
      },
      { projectKey: resolvedVoiceHotwordProjectKey, interruptPendingStop: true },
    )).then((ok) => {
      if (inlineVoiceTokenRef.current !== token) return;
      if (ok === false && inlineVoiceActiveRef.current) {
        stopInlineVoice({
          abort: true,
          restoreCaret: typeof document !== 'undefined' && document.activeElement === divRef.current,
        });
        if (!errorReported) {
          showSendWarning(t('voice.network_error_stopped'));
        }
      }
    }).catch(() => {
      if (inlineVoiceTokenRef.current !== token) return;
      if (inlineVoiceActiveRef.current) {
        stopInlineVoice({
          abort: true,
          restoreCaret: typeof document !== 'undefined' && document.activeElement === divRef.current,
        });
        if (!errorReported) {
          showSendWarning(t('voice.network_error_stopped'));
        }
      }
    });

    return true;
  }, [
    applyInlineVoiceSegmentUpdate,
    focusComposerForTyping,
    pulseInlineRecognizing,
    resolvedVoiceHotwordProjectKey,
    showSendWarning,
    stopInlineVoice,
    t,
  ]);

  const maybeTriggerAutoDictateOnComposerActivation = useCallback((userInitiated: boolean) => {
    if (!userInitiated || inputDisabledRef.current || !VoiceInput.isAvailable()) return;
    const activeHoldTx = voiceHoldTxRef.current;
    const hasLiveVoiceHold = !!activeHoldTx
      && (activeHoldTx.phase === 'starting' || activeHoldTx.phase === 'recording' || activeHoldTx.phase === 'ended');
    if (
      voiceHoldPendingRef.current
      || voiceHoldActiveRef.current
      || hasLiveVoiceHold
      || inlineVoiceActiveRef.current
      || composerTapStateRef.current?.holdActivated
      || Date.now() < postVoiceHoldClickGuardUntilRef.current
    ) {
      return;
    }
    const pref = autoDictatePrefRef.current;
    if (!pref.loaded) return;
    if (pref.value === null) {
      setAutoDictatePromptVisible(true);
      return;
    }
    if (pref.value === true && !suppressAutoDictateUntilBlurRef.current) {
      if (startInlineVoice()) {
        suppressAutoDictateUntilBlurRef.current = true;
      }
    }
  }, [startInlineVoice]);

  const handleQuickGrantVoicePermission = useCallback(async () => {
    const bridge = getPcAppBridge();
    if (!bridge?.voice) return;
    const before = typeof bridge.voice.getPermissions === 'function'
      ? await bridge.voice.getPermissions().catch(() => null)
      : null;
    const canPrompt = Boolean(
      before && (before.mic === 'not-determined' || before.speech === 'not-determined'),
    );
    if (canPrompt) {
      const after = await bridge.voice.requestPermissions?.().catch(() => null);
      if (isPcAppVoicePermissionsGranted(after)) {
        setInlineVoicePermissionTarget(null);
        VoiceInput.clearPcAppPermissionDeniedTarget?.();
        startInlineVoice();
        return;
      }
      const target: 'microphone' | 'speech' = after?.mic !== 'granted'
        ? 'microphone'
        : (inlineVoicePermissionTarget === 'speech' || (after?.speech !== 'granted' && after?.speech !== 'unavailable')
            ? 'speech'
            : 'microphone');
      await bridge.voice.openPrivacySettings?.(target).catch(() => false);
      return;
    }
    const target: 'microphone' | 'speech' = before?.mic !== 'granted'
      ? (inlineVoicePermissionTarget === 'speech' ? 'speech' : 'microphone')
      : (inlineVoicePermissionTarget === 'speech' || (before?.speech !== 'granted' && before?.speech !== 'unavailable')
          ? 'speech'
          : 'microphone');
    await bridge.voice.openPrivacySettings?.(target).catch(() => false);
  }, [inlineVoicePermissionTarget, startInlineVoice]);

  const handleVoiceButtonActivate = useCallback(() => {
    if (inputDisabledRef.current) return;
    const composerHasText = hasTextRef.current
      || !!(divRef.current && readComposerElementText(divRef.current).trim());
    const composerIsFocused = composerFocusedRef.current
      || (typeof document !== 'undefined' && !!divRef.current && document.activeElement === divRef.current);
    if (
      composerHasText
      || composerIsFocused
      || inlineVoiceActiveRef.current
      || inlineDesktopVoiceRef.current
      || isNativeMacDesktop()
      || isPcAppInlineVoiceSupported()
    ) {
      if (inlineVoiceActiveRef.current) {
        stopInlineVoice({ abort: false, restoreCaret: true });
      } else {
        startInlineVoice();
      }
      return;
    }
    openStandardVoiceOverlay();
  }, [openStandardVoiceOverlay, startInlineVoice, stopInlineVoice]);

  const cancelEmbeddedVoiceTimer = useCallback(() => {
    const press = embeddedVoicePressRef.current;
    if (press.timerId !== null) {
      clearTimeout(press.timerId);
      press.timerId = null;
    }
  }, []);

  const clearEmbeddedVoiceClickSuppression = useCallback(() => {
    const press = embeddedVoicePressRef.current;
    if (press.suppressTimerId !== null) {
      clearTimeout(press.suppressTimerId);
      press.suppressTimerId = null;
    }
    press.suppressTrailingClick = false;
  }, []);

  const armEmbeddedVoiceClickSuppression = useCallback(() => {
    const press = embeddedVoicePressRef.current;
    press.suppressTrailingClick = true;
    if (press.suppressTimerId !== null) {
      clearTimeout(press.suppressTimerId);
    }
    press.suppressTimerId = setTimeout(() => {
      press.suppressTimerId = null;
      press.suppressTrailingClick = false;
    }, 400);
  }, []);

  const clearEmbeddedVoicePress = useCallback((options?: { keepSuppression?: boolean }) => {
    cancelEmbeddedVoiceTimer();
    const press = embeddedVoicePressRef.current;
    press.status = 'idle';
    press.pointerId = null;
    press.pointerType = '';
    if (!options?.keepSuppression) {
      clearEmbeddedVoiceClickSuppression();
    }
  }, [cancelEmbeddedVoiceTimer, clearEmbeddedVoiceClickSuppression]);

  const handleToggleAutoDictateFromMic = useCallback(() => {
    if (inputDisabledRef.current) return;
    const next = !(autoDictatePrefRef.current.value === true);
    setAutoDictatePromptVisible(false);
    void autoDictatePrefRef.current.save(next);
    if (!next) {
      suppressAutoDictateUntilBlurRef.current = true;
      if (inlineVoiceActiveRef.current) {
        stopInlineVoice({ abort: false, restoreCaret: true });
      }
    } else {
      suppressAutoDictateUntilBlurRef.current = false;
    }
    showAutoDictateToast(next);
    if (hasNativeProPlugin()) {
      void triggerNativeProHapticSignature('step');
    } else {
      triggerHaptic('light', 12);
    }
  }, [showAutoDictateToast, stopInlineVoice]);

  const isClientPointOutsideButton = useCallback((el: HTMLButtonElement, clientX?: number, clientY?: number): boolean => {
    if (typeof clientX !== 'number' || typeof clientY !== 'number') return false;
    const rect = el.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
  }, []);

  const handleEmbeddedVoicePointerDown = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    if (inputDisabledRef.current) return;
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    clearEmbeddedVoicePress();

    const press = embeddedVoicePressRef.current;
    const pointerType = e.pointerType ?? '';
    const pointerId = e.pointerId ?? null;
    press.status = 'active';
    press.pointerId = pointerId;
    press.startX = e.clientX ?? 0;
    press.startY = e.clientY ?? 0;
    press.pointerType = pointerType;
    if (pointerType === 'touch') {
      lastEmbeddedTouchPointerTsRef.current = Date.now();
    } else {
      lastEmbeddedTouchPointerTsRef.current = 0;
    }
    if (pointerId !== null && typeof e.currentTarget?.setPointerCapture === 'function') {
      try {
        e.currentTarget.setPointerCapture(pointerId);
      } catch {
        // Synthetic test events may lack an active browser pointerId.
      }
    }
    press.timerId = setTimeout(() => {
      const current = embeddedVoicePressRef.current;
      current.timerId = null;
      if (current.status !== 'active' || current.pointerId !== pointerId || inputDisabledRef.current) return;
      current.status = 'long_pressed';
      armEmbeddedVoiceClickSuppression();
      handleToggleAutoDictateFromMic();
    }, EMBEDDED_VOICE_LONG_PRESS_MS);
  }, [armEmbeddedVoiceClickSuppression, clearEmbeddedVoicePress, handleToggleAutoDictateFromMic]);

  const handleEmbeddedVoicePointerMove = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    const press = embeddedVoicePressRef.current;
    if (press.status !== 'active') return;
    if (press.pointerId !== null && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    const dx = (e.clientX ?? 0) - press.startX;
    const dy = (e.clientY ?? 0) - press.startY;
    const movedPastThreshold = Math.hypot(dx, dy) > EMBEDDED_VOICE_LONG_PRESS_MOVE_TOLERANCE_PX;
    const leftBoundsOnPointer = (press.pointerType === 'mouse' || press.pointerType === 'pen')
      && isClientPointOutsideButton(e.currentTarget, e.clientX, e.clientY);
    if (movedPastThreshold || leftBoundsOnPointer) {
      cancelEmbeddedVoiceTimer();
      press.status = 'cancelled';
      armEmbeddedVoiceClickSuppression();
    }
  }, [armEmbeddedVoiceClickSuppression, cancelEmbeddedVoiceTimer, isClientPointOutsideButton]);

  const handleEmbeddedVoicePointerUp = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    const press = embeddedVoicePressRef.current;
    if (press.pointerId !== null && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    if (press.pointerId !== null && typeof e.currentTarget?.hasPointerCapture === 'function') {
      try {
        if (e.currentTarget.hasPointerCapture(press.pointerId)) {
          e.currentTarget.releasePointerCapture(press.pointerId);
        }
      } catch {
        // Ignore synthetic events.
      }
    }
    if (press.pointerType === 'touch') {
      lastEmbeddedTouchPointerTsRef.current = Date.now();
    }
    const prevStatus = press.status;
    clearEmbeddedVoicePress({ keepSuppression: true });
    if (prevStatus === 'cancelled' || prevStatus === 'long_pressed') {
      armEmbeddedVoiceClickSuppression();
      return;
    }
    if (prevStatus !== 'active' || inputDisabledRef.current) {
      clearEmbeddedVoiceClickSuppression();
      return;
    }
    if (isClientPointOutsideButton(e.currentTarget, e.clientX, e.clientY)) {
      armEmbeddedVoiceClickSuppression();
      return;
    }
    armEmbeddedVoiceClickSuppression();
    handleVoiceButtonActivate();
  }, [armEmbeddedVoiceClickSuppression, clearEmbeddedVoiceClickSuppression, clearEmbeddedVoicePress, handleVoiceButtonActivate, isClientPointOutsideButton]);

  const handleEmbeddedVoicePointerCancel = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    const press = embeddedVoicePressRef.current;
    if (press.pointerId !== null && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    if (press.pointerType === 'touch') {
      lastEmbeddedTouchPointerTsRef.current = Date.now();
    }
    const hadGesture = press.status !== 'idle';
    clearEmbeddedVoicePress({ keepSuppression: hadGesture });
    if (hadGesture) {
      armEmbeddedVoiceClickSuppression();
    }
  }, [armEmbeddedVoiceClickSuppression, clearEmbeddedVoicePress]);

  const handleEmbeddedVoicePointerLeave = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    const press = embeddedVoicePressRef.current;
    if (press.status !== 'active') return;
    if (press.pointerId !== null && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    if (press.pointerId !== null && typeof e.currentTarget?.hasPointerCapture === 'function') {
      try {
        if (e.currentTarget.hasPointerCapture(press.pointerId)) return;
      } catch {
        // Ignore synthetic events.
      }
    }
    if (press.pointerType === 'touch') {
      lastEmbeddedTouchPointerTsRef.current = Date.now();
    }
    clearEmbeddedVoicePress({ keepSuppression: true });
    armEmbeddedVoiceClickSuppression();
  }, [armEmbeddedVoiceClickSuppression, clearEmbeddedVoicePress]);

  const handleEmbeddedVoiceLostPointerCapture = useCallback((e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    const press = embeddedVoicePressRef.current;
    if (press.status !== 'active') return;
    if (press.pointerId !== null && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    if (press.pointerType === 'touch') {
      lastEmbeddedTouchPointerTsRef.current = Date.now();
    }
    clearEmbeddedVoicePress({ keepSuppression: true });
    armEmbeddedVoiceClickSuppression();
  }, [armEmbeddedVoiceClickSuppression, clearEmbeddedVoicePress]);

  const handleEmbeddedVoiceClick = useCallback(() => {
    cancelEmbeddedVoiceTimer();
    const press = embeddedVoicePressRef.current;
    if (press.suppressTrailingClick || press.status === 'cancelled' || press.status === 'long_pressed') {
      clearEmbeddedVoicePress();
      return;
    }
    clearEmbeddedVoicePress();
    handleVoiceButtonActivate();
  }, [cancelEmbeddedVoiceTimer, clearEmbeddedVoicePress, handleVoiceButtonActivate]);

  const handleEmbeddedVoiceContextMenu = useCallback((e: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (inputDisabledRef.current) return;
    const press = embeddedVoicePressRef.current;
    if (
      press.status === 'long_pressed'
      || press.pointerType === 'touch'
      || (Date.now() - lastEmbeddedTouchPointerTsRef.current) < EMBEDDED_VOICE_TOUCH_CONTEXTMENU_GUARD_MS
    ) {
      return;
    }
    clearEmbeddedVoicePress();
    handleToggleAutoDictateFromMic();
  }, [clearEmbeddedVoicePress, handleToggleAutoDictateFromMic]);

  const keyboardActiveRef = useRef(keyboardActive);
  keyboardActiveRef.current = keyboardActive;
  const pendingDelegateTargetRef = useRef(pendingDelegateTarget);
  pendingDelegateTargetRef.current = pendingDelegateTarget;
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  const handleMacVoiceShortcutTrigger = useCallback((): boolean => {
    if (inputDisabledRef.current || !VoiceInput.isAvailable()) return false;
    if (inlineVoiceActiveRef.current) {
      stopInlineVoice({ abort: true, restoreCaret: false });
      const currentText = divRef.current ? readComposerElementText(divRef.current).trim() : '';
      if (currentText.length > 0 || attachmentDraftRef.current.length > 0 || pendingDelegateTargetRef.current) {
        handleSendRef.current();
      }
      return true;
    }
    return startInlineVoice();
  }, [startInlineVoice, stopInlineVoice]);

  const handleMacVoiceShortcutStopOnly = useCallback((): boolean => {
    if (inputDisabledRef.current || !inlineVoiceActiveRef.current) return false;
    stopInlineVoice({ abort: false, restoreCaret: true });
    return true;
  }, [stopInlineVoice]);

  useEffect(() => registerMacVoiceComposerHandler({
    isActive: () => keyboardActiveRef.current !== false,
    isInlineVoiceActive: () => inlineVoiceActiveRef.current,
    isFocused: () => composerFocusedRef.current || (
      typeof document !== 'undefined' && !!divRef.current && document.activeElement === divRef.current
    ),
    triggerToggleOrSubmit: handleMacVoiceShortcutTrigger,
    stopWithoutSubmit: handleMacVoiceShortcutStopOnly,
  }), [handleMacVoiceShortcutStopOnly, handleMacVoiceShortcutTrigger]);

  const consumedVoiceOpenNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (typeof pendingVoiceOpenNonce !== 'number') return;
    if (consumedVoiceOpenNonceRef.current === pendingVoiceOpenNonce) return;
    if (inputDisabled) return;
    consumedVoiceOpenNonceRef.current = pendingVoiceOpenNonce;
    onPendingVoiceOpenConsumed?.(pendingVoiceOpenNonce);
    if (inlineVoiceActiveRef.current) {
      focusComposerForTyping({ moveCursorToEnd: true });
      return;
    }
    if (!startInlineVoice()) {
      openStandardVoiceOverlay();
    }
  }, [focusComposerForTyping, inputDisabled, onPendingVoiceOpenConsumed, openStandardVoiceOverlay, pendingVoiceOpenNonce, startInlineVoice]);

  useEffect(() => {
    if (inputDisabled) {
      pendingDesktopVoiceFocusRef.current = false;
      updateComposerFocused(false);
    }
    if (inputDisabled && (inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current !== null)) {
      stopInlineVoice({ abort: true, restoreCaret: false });
    }
  }, [inputDisabled, stopInlineVoice, updateComposerFocused]);

  useEffect(() => () => {
    if (inlineVoiceActiveRef.current || inlineVoiceDrainingTokenRef.current !== null) {
      stopInlineVoice({ abort: true, restoreCaret: false, skipStateUpdate: !mountedRef.current });
    }
  }, [activeSession?.name, stopInlineVoice]);

  const clearVoiceHoldStartTimeout = useCallback((expectedTx?: NonNullable<typeof voiceHoldTxRef.current>) => {
    if (expectedTx && voiceHoldStartTimeoutOwnerRef.current !== expectedTx) {
      return;
    }
    if (voiceHoldStartTimeoutRef.current !== null) {
      clearTimeout(voiceHoldStartTimeoutRef.current);
      voiceHoldStartTimeoutRef.current = null;
    }
    voiceHoldStartTimeoutOwnerRef.current = null;
  }, []);

  const clearVoiceHoldDropTimer = useCallback(() => {
    if (voiceHoldDropTimerRef.current !== null) {
      clearTimeout(voiceHoldDropTimerRef.current);
      voiceHoldDropTimerRef.current = null;
    }
    if (voiceHoldDropCancelRef.current !== null) {
      const cancel = voiceHoldDropCancelRef.current;
      voiceHoldDropCancelRef.current = null;
      cancel();
    }
  }, []);

  const clearVoiceHoldEarlyPrime = useCallback(() => {
    if (voiceHoldEarlyPrimeTimerRef.current !== null) {
      clearTimeout(voiceHoldEarlyPrimeTimerRef.current);
      voiceHoldEarlyPrimeTimerRef.current = null;
    }
    if (voiceHoldEarlyPrimeRetryTimerRef.current !== null) {
      clearTimeout(voiceHoldEarlyPrimeRetryTimerRef.current);
      voiceHoldEarlyPrimeRetryTimerRef.current = null;
    }
    if (voiceHoldReadinessUnsubRef.current !== null) {
      const unsub = voiceHoldReadinessUnsubRef.current;
      voiceHoldReadinessUnsubRef.current = null;
      unsub();
    }
  }, []);

  const clearVoiceHoldTimers = useCallback((preserveDrop = false) => {
    clearVoiceHoldEarlyPrime();
    if (voiceHoldTimerRef.current !== null) {
      clearTimeout(voiceHoldTimerRef.current);
      voiceHoldTimerRef.current = null;
    }
    if (voiceHoldSlideTimerRef.current !== null) {
      clearTimeout(voiceHoldSlideTimerRef.current);
      voiceHoldSlideTimerRef.current = null;
    }
    clearVoiceHoldStartTimeout();
    if (voiceHoldRecognizingTimerRef.current !== null) {
      clearTimeout(voiceHoldRecognizingTimerRef.current);
      voiceHoldRecognizingTimerRef.current = null;
    }
    if (!preserveDrop) clearVoiceHoldDropTimer();
  }, [clearVoiceHoldDropTimer, clearVoiceHoldEarlyPrime, clearVoiceHoldStartTimeout]);

  const trackVoiceHoldAbortDrain = useCallback((stopTask: Promise<unknown>): Promise<void> => {
    const token = ++voiceHoldAbortSeqRef.current;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bounded = Promise.race([
      Promise.resolve(stopTask).then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          resolve();
        }, 2_000);
      }),
    ]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (voiceHoldAbortDrainRef.current?.token === token) {
        voiceHoldAbortDrainRef.current = null;
      }
    });
    voiceHoldAbortDrainRef.current = { token, promise: bounded };
    return bounded;
  }, []);

  const clearComposerVoiceWindowListeners = useCallback(() => {
    voiceWindowCleanupRef.current?.();
    voiceWindowCleanupRef.current = null;
  }, []);

  const attachComposerVoiceWindowListeners = useCallback(() => {
    clearComposerVoiceWindowListeners();
    if (typeof window === 'undefined') return;
    const onWinPointerMove = (e: Event) => voicePointerMoveHandlerRef.current(e as PointerEvent);
    const onWinPointerUp = (e: Event) => voicePointerEndHandlerRef.current(e as PointerEvent, false);
    const onWinPointerCancel = (e: Event) => voicePointerEndHandlerRef.current(e as PointerEvent, true);
    const onWinTouchMove = (e: Event) => {
      if ((voiceHoldPendingRef.current || voiceHoldActiveRef.current) && e.cancelable) {
        e.preventDefault();
      }
    };
    let touchEndTimer: ReturnType<typeof setTimeout> | null = null;
    const onWinTouchEnd = (event: TouchEvent) => {
      const pointer = voiceHoldPointerRef.current;
      if (pointer?.pointerType !== 'touch' || event.touches.length !== 0 || touchEndTimer !== null) return;
      // Give pointerup/pointercancel precedence when the browser delivers both events.
      touchEndTimer = setTimeout(() => {
        touchEndTimer = null;
        if (voiceHoldPointerRef.current === pointer) voiceHoldInterruptHandlerRef.current();
      }, 32);
    };
    window.addEventListener('pointermove', onWinPointerMove);
    window.addEventListener('pointerup', onWinPointerUp);
    window.addEventListener('pointercancel', onWinPointerCancel);
    window.addEventListener('touchmove', onWinTouchMove, { passive: false });
    window.addEventListener('touchend', onWinTouchEnd);
    window.addEventListener('touchcancel', onWinTouchEnd);
    voiceWindowCleanupRef.current = () => {
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerCancel);
      window.removeEventListener('touchmove', onWinTouchMove);
      window.removeEventListener('touchend', onWinTouchEnd);
      window.removeEventListener('touchcancel', onWinTouchEnd);
      if (touchEndTimer !== null) clearTimeout(touchEndTimer);
    };
  }, [clearComposerVoiceWindowListeners]);

  const pulseVoiceHoldRecognizing = useCallback((durationMs = 1500) => {
    const activePhase = voiceHoldTxRef.current?.phase;
    if (!voiceHoldActiveRef.current || (activePhase !== 'starting' && activePhase !== 'recording')) return;
    setVoiceHoldRecognizing(true);
    if (voiceHoldRecognizingTimerRef.current !== null) {
      clearTimeout(voiceHoldRecognizingTimerRef.current);
    }
    voiceHoldRecognizingTimerRef.current = setTimeout(() => {
      voiceHoldRecognizingTimerRef.current = null;
      if (voiceHoldActiveRef.current) setVoiceHoldRecognizing(false);
    }, durationMs);
  }, []);

  const armPostVoiceHoldClickSuppression = useCallback((suppressFocus: boolean) => {
    postVoiceHoldClickGuardUntilRef.current = Date.now() + 600;
    if (!suppressFocus) return;
    suppressComposerClickFocusRef.current = true;
    if (suppressComposerClickTimerRef.current !== null) {
      clearTimeout(suppressComposerClickTimerRef.current);
    }
    suppressComposerClickTimerRef.current = setTimeout(() => {
      suppressComposerClickTimerRef.current = null;
      suppressComposerClickFocusRef.current = false;
    }, 500);
  }, []);

  const releaseVoiceHoldInteraction = useCallback((preserveDrop = false) => {
    voiceHoldPointerRef.current = null;
    setComposerVoicePending(false);
    voiceHoldActiveRef.current = false;
    voiceHoldLiveAudioRef.current = false;
    clearVoiceHoldTimers(preserveDrop);
    clearComposerVoiceWindowListeners();
    clearComposerVoiceTouchLock(
      divRef.current,
      inputDisabledRef.current || (voiceHoldReadyRef.current && !composerFocusedRef.current),
    );
    VoiceInput.onAudioLevel(null);
    setVoiceInputModelLoadingHandler(null);
    if (mountedRef.current) {
      setVoiceHoldLiveAudio(false);
      setVoiceHoldRecognizing(false);
      setVoiceHoldActive(false);
      setVoiceModelLoading(false);
    }
  }, [clearComposerVoiceWindowListeners, clearVoiceHoldTimers, setComposerVoicePending]);

  const measureVoiceHoldBottomClearance = useCallback((): number | null => {
    const composerEl = composerRef.current
      ?? (divRef.current?.closest('.controls-composer') as HTMLElement | null)
      ?? divRef.current;
    const viewportHeightPx = voiceHoldHudRef.current?.getBottomPx()
      ?? (typeof window !== 'undefined'
        ? (window.visualViewport?.height || window.innerHeight || document.documentElement?.clientHeight || 0)
        : 0);
    return computeVoiceHoldBottomClearancePx(composerEl, viewportHeightPx, getActiveCssZoom());
  }, []);

  useLayoutEffect(() => {
    if (!voiceHoldHudActive) return;
    const update = () => {
      const next = measureVoiceHoldBottomClearance();
      setVoiceHoldBottomClearance((prev) => (prev === next ? prev : next));
    };
    update();
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', update);
    }
    vv?.addEventListener('resize', update);
    const composerEl = composerRef.current ?? divRef.current;
    const observer = typeof ResizeObserver === 'function' && composerEl
      ? new ResizeObserver(update)
      : null;
    if (observer && composerEl) observer.observe(composerEl);
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', update);
      }
      vv?.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [measureVoiceHoldBottomClearance, voiceHoldHudActive, mobileComposerExpanded]);

  const closeVoiceHoldHud = useCallback(() => {
    clearVoiceHoldDropTimer();
    voiceHoldDragXRef.current = 0;
    voiceHoldHudRef.current?.setDragX(0);
    voiceHoldHudRef.current?.resetBars();
    if (mountedRef.current) {
      setVoiceHoldHudActive(false);
      setVoiceHoldPhase('starting');
      setVoiceHoldZone('send');
      setVoiceHoldDropY(null);
      setVoiceHoldBottomClearance(null);
      setVoiceHoldService(null);
    }
  }, [clearVoiceHoldDropTimer]);

  const resetVoiceHoldInteractionState = useCallback(() => {
    releaseVoiceHoldInteraction();
    closeVoiceHoldHud();
  }, [closeVoiceHoldHud, releaseVoiceHoldInteraction]);

  const disarmTouchTapCompatMouseShield = useCallback(() => {
    touchTapCompatShieldCleanupRef.current?.();
    touchTapCompatShieldCleanupRef.current = null;
  }, []);

  const confirmPendingTouchFocusAndAutoDictate = useCallback((): boolean => {
    const pendingAutoDictateFromTap = Boolean(pendingTouchClickFocusConfirmRef.current?.pendingAutoDictateActivation);
    const confirmed = confirmPendingTouchFocus(true);
    if (confirmed && pendingAutoDictateFromTap) {
      maybeTriggerAutoDictateOnComposerActivation(true);
    }
    return confirmed;
  }, [confirmPendingTouchFocus, maybeTriggerAutoDictateOnComposerActivation]);

  /**
   * Focusing the composer synchronously on a short touch `pointerup` or failed-hold
   * click fallback (or initial mobile tap focus) can trigger `.input-focused` /
   * `.subcard-bar` hiding and shift the composer downward before the browser
   * dispatches compatibility `mousedown` / `click`. Guard against that stale
   * compatibility `mousedown` landing on `.chat-view` (`tabIndex={-1}`) and stealing
   * focus back out of the composer, and shield against the paired compatibility
   * `click` landing outside the composer on shifted chat content (e.g.
   * `.chat-local-image-preview-img`, `.chat-attachment-dl`).
   */
  const armTouchTapCompatMouseShield = useCallback(() => {
    disarmTouchTapCompatMouseShield();
    if (typeof document === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('pointerdown', onNewInteraction, true);
      document.removeEventListener('touchstart', onNewInteraction, true);
      document.removeEventListener('keydown', onNewInteraction, true);
      document.removeEventListener('mousedown', onCompatMouseDown, true);
      document.removeEventListener('click', onCompatClick, true);
      if (touchTapCompatShieldCleanupRef.current === cleanup) {
        touchTapCompatShieldCleanupRef.current = null;
      }
    };
    const onNewInteraction = () => {
      pendingTouchClickFocusConfirmRef.current = null;
      cleanup();
    };
    const onCompatMouseDown = (ev: MouseEvent) => {
      const el = divRef.current;
      if (!el) return;
      const targetInsideEl = ev.target instanceof Node && el.contains(ev.target);
      if (document.activeElement === el || (pendingTouchClickFocusConfirmRef.current !== null && !targetInsideEl)) {
        ev.preventDefault();
      }
    };
    const onCompatClick = (ev: MouseEvent) => {
      const el = divRef.current;
      const target = ev.target;
      const insideComposerOrBanner = !!(
        (el && target instanceof Node && el.contains(target))
        || (target instanceof Element && target.closest('.voice-hold-error-banner'))
      );
      if (!insideComposerOrBanner) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation?.();
        confirmPendingTouchFocusAndAutoDictate();
      } else if (el && target instanceof Node && !el.contains(target)) {
        pendingTouchClickFocusConfirmRef.current = null;
      }
      cleanup();
    };
    document.addEventListener('pointerdown', onNewInteraction, true);
    document.addEventListener('touchstart', onNewInteraction, { capture: true, passive: true });
    document.addEventListener('keydown', onNewInteraction, true);
    document.addEventListener('mousedown', onCompatMouseDown, true);
    document.addEventListener('click', onCompatClick, true);
    timer = setTimeout(cleanup, 500);
    touchTapCompatShieldCleanupRef.current = cleanup;
  }, [confirmPendingTouchFocusAndAutoDictate, disarmTouchTapCompatMouseShield]);

  /** Restore editability and focus the composer on any short tap or failed hold. */
  const fallbackToComposerClick = useCallback((
    pointerType?: string,
    tapCoords?: { x: number; y: number; preFocusCaret?: { node: Node; offset: number } | null } | null,
    options?: { triggerAutoDictate?: boolean },
  ) => {
    pendingMobileInitialEndFocusRef.current = null;
    skipZoomCaretOnNextClickRef.current = true;
    const tapState = composerTapStateRef.current;
    composerTapStateRef.current = null;
    if (!mountedRef.current || inputDisabledRef.current) {
      pendingTouchClickFocusConfirmRef.current = null;
      didPrimeVoiceGestureRef.current = false;
      clearDeferredPrimeCancel();
      cancelVoiceInputGesturePrime();
      return;
    }
    suppressComposerClickFocusRef.current = false;
    if (suppressComposerClickTimerRef.current !== null) {
      clearTimeout(suppressComposerClickTimerRef.current);
      suppressComposerClickTimerRef.current = null;
    }
    const el = divRef.current;
    const resolvedTapCaret = (
      el
      && tapCoords
      && !tapState?.moved
      && !imeComposingRef.current
      && (el.textContent?.length ?? 0) > 0
    )
      ? (
          tapCoords.preFocusCaret
          ?? tapState?.preFocusCaret
          ?? (!(tapCoords.x === 0 && tapCoords.y === 0)
            ? resolveContentEditableCaretAtPoint(el, tapCoords.x, tapCoords.y)
            : null)
        )
      : null;
    const shouldTriggerAutoDictate = options?.triggerAutoDictate === true;
    if (pointerType === 'touch') {
      pendingTouchClickFocusConfirmRef.current = {
        until: Date.now() + 600,
        caret: resolvedTapCaret,
        pendingAutoDictateActivation: shouldTriggerAutoDictate,
      };
      armTouchTapCompatMouseShield();
    } else {
      pendingTouchClickFocusConfirmRef.current = null;
    }
    const focused = focusComposerForTyping({ moveCursorToEnd: true });
    if (!focused) {
      didPrimeVoiceGestureRef.current = false;
      clearDeferredPrimeCancel();
      cancelVoiceInputGesturePrime();
      return;
    }
    if (pendingTouchClickFocusConfirmRef.current) {
      pendingTouchClickFocusConfirmRef.current.pendingAutoDictateActivation = false;
    }
    if (el && resolvedTapCaret && el.getAttribute('contenteditable') === 'true') {
      applyContentEditableCaretTarget(el, resolvedTapCaret);
    }
    if (shouldTriggerAutoDictate) {
      maybeTriggerAutoDictateOnComposerActivation(true);
    }
  }, [armTouchTapCompatMouseShield, clearDeferredPrimeCancel, focusComposerForTyping, maybeTriggerAutoDictateOnComposerActivation]);

  const updateVoiceHoldZoneFromDx = useCallback((
    tx: NonNullable<typeof voiceHoldTxRef.current>,
    dx: number,
    hapticOnChange = true,
  ) => {
    const clampedDragX = Math.round(Math.max(-VOICE_HOLD_SLIDE_MAX_PX, Math.min(VOICE_HOLD_SLIDE_MAX_PX, dx)));
    voiceHoldDragXRef.current = clampedDragX;
    voiceHoldHudRef.current?.setDragX(clampedDragX);
    let nextZone: 'send' | 'cancel' | 'edit' = 'send';
    if (dx <= -VOICE_HOLD_CANCEL_THRESHOLD_PX) nextZone = 'cancel';
    else if (dx >= VOICE_HOLD_EDIT_THRESHOLD_PX) nextZone = 'edit';

    if (nextZone !== tx.zone) {
      tx.zone = nextZone;
      voiceHoldZoneRef.current = nextZone;
      setVoiceHoldZone(nextZone);
      if (hapticOnChange) {
        triggerVoiceHoldHaptic('selection', 12);
      }
    }
  }, []);

  const waitForVoiceHoldDrop = useCallback((): Promise<boolean> => {
    clearVoiceHoldDropTimer();
    if (prefersVoiceHoldReducedMotion()) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let finished = false;
      const cancel = () => {
        if (finished) return;
        finished = true;
        resolve(false);
      };
      voiceHoldDropCancelRef.current = cancel;
      voiceHoldDropTimerRef.current = setTimeout(() => {
        voiceHoldDropTimerRef.current = null;
        if (voiceHoldDropCancelRef.current === cancel) {
          voiceHoldDropCancelRef.current = null;
        }
        if (!finished) {
          finished = true;
          resolve(true);
        }
      }, VOICE_HOLD_DROP_ANIMATION_MS);
    });
  }, [clearVoiceHoldDropTimer]);

  const restoreVoiceHoldToComposer = useCallback((text: string, protectTouchCompat = false, focus = true) => {
    if (!mountedRef.current) return;
    suppressComposerClickFocusRef.current = false;
    if (suppressComposerClickTimerRef.current !== null) {
      clearTimeout(suppressComposerClickTimerRef.current);
      suppressComposerClickTimerRef.current = null;
    }
    suppressAutoDictateUntilBlurRef.current = true;
    armPostVoiceHoldClickSuppression(false);
    if (protectTouchCompat && !inputDisabledRef.current) {
      armTouchTapCompatMouseShield();
    }
    fillInput(text, focus);
    syncHistoryEditOrDraft(
      text,
      getNavigableHistory(quickData.data, activeSessionIncognito ? undefined : activeSession?.name),
    );
    if (draftKey) safeSessionStorageSetItem(draftKey, text);
  }, [
    activeSession?.name,
    activeSessionIncognito,
    armPostVoiceHoldClickSuppression,
    armTouchTapCompatMouseShield,
    draftKey,
    fillInput,
    quickData.data,
    syncHistoryEditOrDraft,
  ]);

  const buildVoiceHoldCombinedText = (base: string, spoken: string): string => {
    const trimmedSpoken = spoken.trim();
    if (!trimmedSpoken) return base;
    if (!base) return trimmedSpoken;
    return `${base}${base.endsWith(' ') || base.endsWith('\n') ? '' : ' '}${trimmedSpoken}`;
  };

  const hasRecoverableVoiceHoldData = (
    tx: NonNullable<typeof voiceHoldTxRef.current> | null | undefined,
  ): boolean => Boolean(tx && (tx.hadLiveAudio || tx.transcript.trim() || tx.lastNonEmptyTranscript.trim()));

  const rescueVoiceHoldToComposer = useCallback((
    tx: NonNullable<typeof voiceHoldTxRef.current>,
    preserveDraftEdits = false,
  ) => {
    if (
      tx.restoredToComposer
      || !mountedRef.current
      || voiceHoldTxRef.current !== tx
      || tx.draftScope !== composerDraftScopeRef.current
    ) {
      return;
    }
    const recoveredSpoken = tx.transcript.trim() || tx.lastNonEmptyTranscript.trim();
    const baseText = preserveDraftEdits && divRef.current ? readComposerElementText(divRef.current) : tx.baseText;
    if (!recoveredSpoken) {
      if (!baseText) return;
      const currentComposer = divRef.current ? readComposerElementText(divRef.current) : '';
      if (currentComposer === baseText) {
        tx.restoredToComposer = true;
        return;
      }
    }
    tx.restoredToComposer = true;
    const rescuedText = buildVoiceHoldCombinedText(baseText, recoveredSpoken);
    restoreVoiceHoldToComposer(rescuedText, !preserveDraftEdits && tx.pointerType === 'touch', !preserveDraftEdits);
  }, [restoreVoiceHoldToComposer]);

  const releaseVoiceHoldCaptureOnly = useCallback(() => {
    voiceHoldActiveRef.current = false;
    voiceHoldLiveAudioRef.current = false;
    clearVoiceHoldStartTimeout();
    if (voiceHoldRecognizingTimerRef.current !== null) {
      clearTimeout(voiceHoldRecognizingTimerRef.current);
      voiceHoldRecognizingTimerRef.current = null;
    }
    VoiceInput.onAudioLevel(null);
    setVoiceInputModelLoadingHandler(null);
    if (mountedRef.current) {
      setVoiceHoldLiveAudio(false);
      setVoiceHoldRecognizing(false);
      setVoiceHoldActive(false);
      setVoiceModelLoading(false);
    }
  }, [clearVoiceHoldStartTimeout]);

  const retireOrphanedVoiceHold = useCallback((options?: { preservePendingPointer?: boolean }) => {
    const preservePtr = options?.preservePendingPointer === true && voiceHoldPointerRef.current !== null;
    const tx = voiceHoldTxRef.current;
    if (!tx && (!voiceHoldPointerRef.current || preservePtr)) return;
    if (!preservePtr) {
      pendingTouchClickFocusConfirmRef.current = null;
      didPrimeVoiceGestureRef.current = false;
      clearDeferredPrimeCancel();
      cancelVoiceInputGesturePrime();
    }
    if (tx && !tx.settled) {
      rescueVoiceHoldToComposer(tx, true);
      tx.settled = true;
      tx.phase = 'settled';
      tx.interruptDrain?.();
      const abortTask = Promise.resolve(VoiceInput.stopListening({ abort: true })).catch(() => {});
      void trackVoiceHoldAbortDrain(abortTask);
      if (preservePtr) {
        didPrimeVoiceGestureRef.current = false;
      }
    }
    if (voiceHoldTxRef.current === tx) {
      voiceHoldTxRef.current = null;
    }
    if (preservePtr) {
      releaseVoiceHoldCaptureOnly();
      closeVoiceHoldHud();
      return;
    }
    armPostVoiceHoldClickSuppression(false);
    resetVoiceHoldInteractionState();
  }, [
    armPostVoiceHoldClickSuppression,
    clearDeferredPrimeCancel,
    closeVoiceHoldHud,
    releaseVoiceHoldCaptureOnly,
    rescueVoiceHoldToComposer,
    resetVoiceHoldInteractionState,
    trackVoiceHoldAbortDrain,
  ]);
  voiceHoldInterruptHandlerRef.current = retireOrphanedVoiceHold;

  // Lifecycle events must still be observed after pointer listeners detach for the final drain.
  useEffect(() => {
    const interrupt = () => voiceHoldInterruptHandlerRef.current();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') interrupt();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', interrupt);
    window.addEventListener('blur', interrupt);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', interrupt);
      window.removeEventListener('blur', interrupt);
    };
  }, []);

  const finalizeVoiceHold = useCallback((
    tx: NonNullable<typeof voiceHoldTxRef.current>,
    outcome: 'send' | 'cancel' | 'edit' | 'failed',
  ): Promise<void> => {
    if (tx.drainPromise !== null) return tx.drainPromise;

    const didPreRecordingFallback =
      !tx.didStartRecording
      && (outcome === 'failed' || outcome === 'cancel');
    armPostVoiceHoldClickSuppression(!didPreRecordingFallback);

    const shouldKeepHudForDrain = outcome === 'send' || outcome === 'edit';
    if (shouldKeepHudForDrain) {
      releaseVoiceHoldInteraction();
      voiceHoldHudRef.current?.resetBars();
      if (mountedRef.current) {
        setVoiceHoldPhase('draining');
        setVoiceHoldHudActive(true);
      }
    } else {
      resetVoiceHoldInteractionState();
    }

    // Any hold that never succeeded in active capture falls back to typing focus
    // (regardless of slide zone), whereas explicit slide-to-cancel after active
    // recording stops cleanly without popping open the keyboard.
    if (didPreRecordingFallback) {
      fallbackToComposerClick(tx.pointerType);
    }

    const abortMode = outcome === 'cancel' || outcome === 'failed';
    if (outcome === 'cancel') {
      if (tx.didStartRecording) {
        triggerVoiceHoldHaptic('warning', 15);
      }
      // Cancel discards immediately: detach the active transaction right away so
      // another hold or short tap never waits on slow/hung native stop/start drains.
      tx.settled = true;
      tx.phase = 'settled';
      if (voiceHoldTxRef.current === tx) {
        voiceHoldTxRef.current = null;
      }
      const stopTask = Promise.resolve(VoiceInput.stopListening({ abort: true })).catch(() => {});
      tx.drainPromise = trackVoiceHoldAbortDrain(stopTask);
      return tx.drainPromise;
    }

    tx.phase = outcome === 'failed' ? 'failed' : 'draining';
    tx.drainStartedAt = Date.now();

    tx.drainPromise = (async () => {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      let startWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        // Always join the idempotent VoiceInput.stopListening() barrier BEFORE
        // awaiting startPromise:
        // 1. If native start is still pending (permission / first PCM / startingCall),
        //    stopListening immediately aborts it via the generation barrier.
        // Preserve a delayed final tail within the drain budget. A wedged provider
        // or native bridge must still release the HUD and the composer.
        let stopRejected = false;
        const handleStopRejection = (err: unknown) => {
          stopRejected = true;
          if (!tx.settled && voiceHoldTxRef.current === tx && tx.error === null) {
            tx.error = (err instanceof Error && err.message.trim()) || 'stop_failed';
            tx.phase = 'failed';
            if (mountedRef.current) {
              setVoiceHoldError(tx.error);
            }
          }
        };
        let stopTask: Promise<void>;
        try {
          stopTask = Promise.resolve(
            VoiceInput.stopListening(abortMode ? { abort: true } : undefined),
          ).catch(handleStopRejection);
        } catch (err) {
          handleStopRejection(err);
          stopTask = Promise.resolve();
        }
        if (!tx.startPromise) {
          await Promise.resolve();
        }
        if (tx.settled || voiceHoldTxRef.current !== tx) return;
        const work = (async () => {
          const started = tx.startPromise ? await tx.startPromise : false;
          await stopTask;
          return started;
        })();

        const result = await Promise.race([
          work,
          new Promise<'timeout' | 'interrupted'>((resolve) => {
            tx.interruptDrain = () => resolve('interrupted');
            tx.shrinkDrainToFailed = () => {
              if (startWatchdogTimer !== null) {
                clearTimeout(startWatchdogTimer);
                startWatchdogTimer = null;
              }
              if (drainTimer !== null) {
                clearTimeout(drainTimer);
                drainTimer = null;
              }
              const elapsed = tx.drainStartedAt != null ? Date.now() - tx.drainStartedAt : 0;
              const remaining = Math.max(0, VOICE_HOLD_FAILED_DRAIN_TIMEOUT_MS - elapsed);
              drainTimer = setTimeout(() => resolve('timeout'), remaining);
            };
            tx.extendDrainForFallback = (budgetMs?: number) => {
              if (tx.settled || voiceHoldTxRef.current !== tx) return;
              const targetBudgetMs = Math.min(
                VOICE_HOLD_MAX_FALLBACK_FINALIZE_DRAIN_MS,
                Math.max(VOICE_HOLD_FALLBACK_FINALIZE_DRAIN_MS, budgetMs ?? VOICE_HOLD_FALLBACK_FINALIZE_DRAIN_MS),
              );
              const elapsed = tx.drainStartedAt != null ? Date.now() - tx.drainStartedAt : 0;
              const currentDeadlineMs = tx.fallbackDrainTargetMs > 0
                ? tx.fallbackDrainTargetMs
                : VOICE_HOLD_SEND_DRAIN_TIMEOUT_MS;
              const remaining = Math.max(0, currentDeadlineMs - elapsed);
              if (remaining >= targetBudgetMs) return;
              tx.fallbackDrainTargetMs = elapsed + targetBudgetMs;
              if (startWatchdogTimer !== null) {
                clearTimeout(startWatchdogTimer);
                startWatchdogTimer = null;
              }
              if (drainTimer !== null) {
                clearTimeout(drainTimer);
                drainTimer = null;
              }
              drainTimer = setTimeout(() => resolve('timeout'), targetBudgetMs);
            };
            drainTimer = setTimeout(
              () => resolve('timeout'),
              outcome === 'failed' ? VOICE_HOLD_FAILED_DRAIN_TIMEOUT_MS : VOICE_HOLD_SEND_DRAIN_TIMEOUT_MS,
            );
            if (outcome !== 'failed' && getActiveVoiceServiceFrom(VoiceInput)?.isFallback) {
              const pendingFallbackBudget = getPendingFallbackDrainBudgetMsFrom(VoiceInput);
              const fallbackBudget = pendingFallbackBudget !== null
                ? pendingFallbackBudget + 2_000
                : VOICE_HOLD_FALLBACK_FINALIZE_DRAIN_MS;
              tx.extendDrainForFallback(fallbackBudget);
            }
            if (
              outcome !== 'failed'
              && !hasRecoverableVoiceHoldData(tx)
            ) {
              startWatchdogTimer = setTimeout(() => {
                startWatchdogTimer = null;
                if (
                  voiceHoldTxRef.current === tx
                  && !tx.settled
                  && !hasRecoverableVoiceHoldData(tx)
                ) {
                  if (tx.error === null) {
                    tx.error = 'Speech recognition timed out';
                    tx.phase = 'failed';
                    if (mountedRef.current) {
                      setVoiceHoldError(tx.error);
                    }
                  }
                  resolve('timeout');
                }
              }, VOICE_HOLD_START_TIMEOUT_MS);
            }
          }),
        ]);
        if (startWatchdogTimer !== null) {
          clearTimeout(startWatchdogTimer);
          startWatchdogTimer = null;
        }
        if (drainTimer !== null) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        tx.interruptDrain = null;
        tx.shrinkDrainToFailed = null;
        tx.extendDrainForFallback = null;
        if (tx.settled || voiceHoldTxRef.current !== tx || result === 'interrupted') return;
        if (result === 'timeout') {
          const hasPendingNewPointer = voiceHoldPointerRef.current !== null;
          if (outcome !== 'failed' && tx.error === null && mountedRef.current) {
            tx.error = 'Speech recognition timed out';
            setVoiceHoldError(tx.error);
          }
          retireOrphanedVoiceHold({ preservePendingPointer: hasPendingNewPointer });
          if (!hasPendingNewPointer && !didPreRecordingFallback && !tx.didStartRecording && mountedRef.current) {
            fallbackToComposerClick(tx.pointerType);
          }
          return;
        }
        const started = result;

        const spoken = tx.transcript.trim() || tx.lastNonEmptyTranscript.trim();
        if (
          stopRejected
          || outcome === 'failed'
          || tx.phase === 'failed'
          || (!started && !spoken)
          || (!tx.didStartRecording && !spoken)
          || tx.error !== null
          || !mountedRef.current
        ) {
          if (
            mountedRef.current
            && outcome !== 'failed'
            && tx.error === null
            && (stopRejected || (!started && !spoken) || (!tx.didStartRecording && !spoken))
          ) {
            const backendErr = readVoiceInputMethod<() => string | null>('getLastError')?.()?.trim();
            tx.error = backendErr || (!started && !spoken ? 'Speech recognition failed to start' : 'Speech recognition did not start');
            setVoiceHoldError(tx.error);
          }
          rescueVoiceHoldToComposer(tx);
          if (
            !didPreRecordingFallback
            && ((!started && !spoken) || (!tx.didStartRecording && !spoken) || tx.error !== null || stopRejected)
            && !tx.didStartRecording
            && mountedRef.current
            && voiceHoldPointerRef.current === null
          ) {
            fallbackToComposerClick(tx.pointerType);
          }
          tx.settled = true;
          tx.phase = 'settled';
          if (tx.error === null && mountedRef.current) {
            setVoiceHoldError((prev) => (prev === 'Previous voice input is still finishing' ? null : prev));
          }
          closeVoiceHoldHud();
          return;
        }

        const combined = buildVoiceHoldCombinedText(tx.baseText, spoken);

        if (outcome === 'edit') {
          triggerVoiceHoldHaptic('light', 12);
          tx.settled = true;
          tx.phase = 'settled';
          if (tx.error === null && mountedRef.current) {
            setVoiceHoldError((prev) => (prev === 'Previous voice input is still finishing' ? null : prev));
          }
          closeVoiceHoldHud();
          if (voiceHoldPointerRef.current) {
            // The first hold is opening the overlay; the composer can no longer
            // adopt a second pointer's speculative capture.
            releaseVoiceHoldInteraction();
            didPrimeVoiceGestureRef.current = false;
            cancelVoiceInputGesturePrime();
          }
          clearSendWarning();
          const handoffScope = voiceNotepadDraftScopeRef.current;
          if (handoffScope && combined.trim() && combined !== tx.baseText) {
            writeOwnedVoiceDictationDraft({
              scope: handoffScope,
              text: combined,
              baseText: tx.baseText,
              source: 'overlay',
            });
          }
          voiceOverlayInitialSnapshotRef.current = tx.baseText;
          setVoiceOverlayInitialText(combined);
          setVoiceOverlayInitialBaseText(tx.baseText);
          setVoiceOverlayAutoStart(false);
          setVoiceOpen(true);
          return;
        }
        if (spoken && combined.trim()) {
          const dropY = computeVoiceHoldDropOffsetPx(voiceHoldTranscriptRef.current, divRef.current);
          tx.phase = 'dropping';
          if (mountedRef.current) {
            setVoiceHoldDropY(dropY);
            setVoiceHoldPhase('dropping');
          }
          const completed = await waitForVoiceHoldDrop();
          if (!completed || tx.settled || tx.error !== null || !mountedRef.current) {
            if (!tx.settled && mountedRef.current && voiceHoldTxRef.current === tx) {
              rescueVoiceHoldToComposer(tx);
            }
            return;
          }
          tx.settled = true;
          tx.phase = 'settled';
          if (tx.error === null && mountedRef.current) {
            setVoiceHoldError((prev) => (prev === 'Previous voice input is still finishing' ? null : prev));
          }
          closeVoiceHoldHud();
          const finalText = combined.trim();
          const restoreFromModal = () => restoreVoiceHoldToComposer(finalText, false);
          const sendOutcome = handleVoiceSend(finalText, {
            onRejected: restoreFromModal,
            onPendingCanceled: restoreFromModal,
          });
          if (sendOutcome === 'rejected') {
            restoreVoiceHoldToComposer(finalText, tx.pointerType === 'touch');
          } else {
            triggerVoiceHoldHaptic('success', 18);
          }
          return;
        }
        const backendErr = readVoiceInputMethod<() => string | null>('getLastError')?.()?.trim();
        if (!spoken && (tx.hadLiveAudio || backendErr) && tx.error === null && mountedRef.current) {
          tx.error = backendErr || 'No speech recognized';
          setVoiceHoldError(tx.error);
        } else if (tx.error === null && mountedRef.current) {
          setVoiceHoldError((prev) => (prev === 'Previous voice input is still finishing' ? null : prev));
        }
        tx.settled = true;
        tx.phase = 'settled';
        closeVoiceHoldHud();
      } finally {
        tx.interruptDrain = null;
        tx.shrinkDrainToFailed = null;
        tx.extendDrainForFallback = null;
        if (startWatchdogTimer !== null) {
          clearTimeout(startWatchdogTimer);
          startWatchdogTimer = null;
        }
        if (drainTimer !== null) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        if (!tx.settled) {
          tx.settled = true;
          tx.phase = 'settled';
        }
        if (mountedRef.current && voiceHoldTxRef.current === tx) {
          closeVoiceHoldHud();
        }
        if (voiceHoldTxRef.current === tx) {
          voiceHoldTxRef.current = null;
        }
      }
    })();

    return tx.drainPromise;
  }, [
    armPostVoiceHoldClickSuppression,
    closeVoiceHoldHud,
    fallbackToComposerClick,
    handleVoiceSend,
    releaseVoiceHoldInteraction,
    rescueVoiceHoldToComposer,
    resetVoiceHoldInteractionState,
    retireOrphanedVoiceHold,
    restoreVoiceHoldToComposer,
    waitForVoiceHoldDrop,
  ]);

  const handleComposerVoiceLostPointerCapture = useCallback((event: PointerEvent) => {
    if (handledVoicePointerEventsRef.current.has(event)) return;
    handledVoicePointerEventsRef.current.add(event);
    if (event.isPrimary === false) return;
    const ptr = voiceHoldPointerRef.current;
    if (!ptr) return;
    if (event.pointerId !== undefined && event.pointerId !== ptr.id) return;
    // Capture loss is non-terminal across pending/primed/starting/recording:
    // keep the hold timer, primed capture, and window pointerup/cancel tracking alive.
    ptr.captureLost = true;
  }, []);

  /** Transition a pending pointer press into active voice capture (shared by hold timer and slide promotion). */
  const activateComposerVoiceHold = useCallback(function activate(
    ptr: NonNullable<typeof voiceHoldPointerRef.current>,
    initialDx = 0,
    captureTarget?: EventTarget | null,
  ) {
    if (voiceHoldPointerRef.current !== ptr || ptr.waitingForDrain) return;
    pendingTouchClickFocusConfirmRef.current = null;
    clearDeferredPrimeCancel();
    if (voiceHoldTxRef.current?.settled) {
      voiceHoldTxRef.current = null;
    }
    const previous = voiceHoldTxRef.current;
    clearVoiceHoldTimers(false);
    if (previous) {
      if (!previous.settled) {
        rescueVoiceHoldToComposer(previous, true);
        previous.settled = true;
        previous.phase = 'settled';
        previous.interruptDrain?.();
      }
      if (voiceHoldTxRef.current === previous) {
        voiceHoldTxRef.current = null;
      }
      closeVoiceHoldHud();
    }
    pendingMobileInitialEndFocusRef.current = null;
    didPrimeVoiceGestureRef.current = false;
    setComposerVoicePending(false);
    if (!mountedRef.current || inputDisabledRef.current || voiceOpenRef.current) {
      voiceHoldPointerRef.current = null;
      clearComposerVoiceWindowListeners();
      cancelVoiceInputGesturePrime();
      clearComposerVoiceTouchLock(
        divRef.current,
        inputDisabledRef.current || (voiceHoldReadyRef.current && !composerFocusedRef.current),
      );
      return;
    }
    setVoiceHoldError((prev) => (prev === null ? prev : null));

    // Dismiss any active keyboard, selection, or iOS magnifying loupe before starting voice capture.
    suppressAutoDictateUntilBlurRef.current = false;
    suppressComposerClickFocusRef.current = false;
    if (suppressComposerClickTimerRef.current !== null) {
      clearTimeout(suppressComposerClickTimerRef.current);
      suppressComposerClickTimerRef.current = null;
    }
    updateComposerFocused(false);
    applyComposerVoiceTouchLock(divRef.current, true);
    try { divRef.current?.blur(); } catch { /* ignore */ }
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
    readVoiceInputMethod<(opts?: { keepIfPrimed?: boolean }) => void>('markVoicePressTimestamp')?.({ keepIfPrimed: true });
    triggerVoiceHoldHaptic('medium', 20);

    // Defer setPointerCapture until hold actually activates so normal taps and scrolling stay interference-free.
    const captureEl = captureTarget instanceof HTMLElement ? captureTarget : divRef.current;
    try {
      captureEl?.setPointerCapture?.(ptr.id);
    } catch { /* ignore unsupported pointer capture */ }

    const base = divRef.current ? readComposerElementText(divRef.current) : '';
    const tx = {
      id: ++voiceHoldTokenRef.current,
      baseText: base,
      transcript: '',
      lastNonEmptyTranscript: '',
      draftScope: composerDraftScopeRef.current,
      zone: 'send' as 'send' | 'cancel' | 'edit',
      phase: 'starting' as 'starting' | 'recording' | 'ended' | 'draining' | 'dropping' | 'failed' | 'settled',
      error: null as string | null,
      pointerType: ptr.pointerType,
      hudShownAt: Date.now(),
      readyHapticFired: false,
      didStartRecording: false,
      hadLiveAudio: false,
      settled: false,
      startSettled: false,
      restoredToComposer: false,
      pointerReleased: false,
      awaitingNativePermission: false,
      pointerEndedDuringPermissionPrompt: null as 'up' | 'cancel' | null,
      startPromise: null as Promise<boolean> | null,
      drainPromise: null as Promise<void> | null,
      drainStartedAt: null as number | null,
      interruptDrain: null as (() => void) | null,
      shrinkDrainToFailed: null as (() => void) | null,
      extendDrainForFallback: null as ((budgetMs?: number) => void) | null,
      fallbackDrainTargetMs: 0,
    };
    voiceHoldTxRef.current = tx;
    voiceHoldActiveRef.current = true;
    if (composerTapStateRef.current) {
      composerTapStateRef.current.holdActivated = true;
    }
    armPostVoiceHoldClickSuppression(false);
    voiceHoldZoneRef.current = 'send';
    voiceHoldLiveAudioRef.current = false;
    voiceHoldDragXRef.current = 0;
    voiceHoldHudRef.current?.resetBars();
    voiceHoldHudRef.current?.setDragX(0);
    setVoiceHoldText('');
    setVoiceHoldZone('send');
    setVoiceHoldDropY(null);
    setVoiceHoldBottomClearance(measureVoiceHoldBottomClearance());
    setVoiceHoldPhase('starting');
    setVoiceHoldLiveAudio(false);
    setVoiceHoldRecognizing(false);
    setVoiceHoldActive(true);
    setVoiceHoldHudActive(true);
    setVoiceHoldService(getActiveVoiceServiceFrom(VoiceInput));
    if (initialDx !== 0) {
      updateVoiceHoldZoneFromDx(tx, initialDx, false);
    }

    const failTransaction = (errCode: string) => {
      if (voiceHoldTxRef.current !== tx || tx.settled || tx.error !== null) return;
      clearVoiceHoldStartTimeout(tx);
      tx.phase = 'failed';
      tx.error = errCode || 'permission_denied';
      if (mountedRef.current) {
        setVoiceHoldError(tx.error);
      }
      rescueVoiceHoldToComposer(tx);
      if (tx.drainPromise !== null) {
        closeVoiceHoldHud();
        tx.shrinkDrainToFailed?.();
        if (!tx.didStartRecording) {
          void Promise.resolve(VoiceInput.stopListening({ abort: true })).catch(() => {});
        }
        return;
      }
      void finalizeVoiceHold(tx, 'failed');
    };

    const beginVoiceHoldCapture = () => {
      if (voiceHoldTxRef.current !== tx || tx.settled || tx.error !== null) return;
      clearVoiceHoldStartTimeout();
      voiceHoldStartTimeoutOwnerRef.current = tx;
      voiceHoldStartTimeoutRef.current = setTimeout(() => {
        if (voiceHoldStartTimeoutOwnerRef.current !== tx) return;
        voiceHoldStartTimeoutRef.current = null;
        voiceHoldStartTimeoutOwnerRef.current = null;
        if (
          voiceHoldTxRef.current === tx
          && tx.phase === 'starting'
          && !tx.settled
          && tx.drainPromise === null
        ) {
          failTransaction('Speech recognition timed out');
        }
      }, VOICE_HOLD_START_TIMEOUT_MS);

      setVoiceInputModelLoadingHandler((loading) => {
        if (
          !mountedRef.current
          || voiceHoldTxRef.current !== tx
          || tx.settled
          || tx.error !== null
          || (tx.phase !== 'starting' && tx.phase !== 'recording')
        ) return;
        setVoiceModelLoading(loading);
      });

      VoiceInput.onAudioLevel((rawLevel) => {
        if (
          !mountedRef.current
          || voiceHoldTxRef.current !== tx
          || tx.settled
          || tx.error !== null
          || (tx.phase !== 'starting' && tx.phase !== 'recording')
        ) return;
        const raw = Math.max(0, Math.min(1, Number.isFinite(rawLevel) ? rawLevel : 0));
        const level = normalizeVoiceWaveformLevel(raw);
        if (level > 0.02 || raw > 0.025) {
          tx.hadLiveAudio = true;
          if (!voiceHoldLiveAudioRef.current) {
            voiceHoldLiveAudioRef.current = true;
            setVoiceHoldLiveAudio(true);
          }
        }
        if (raw > 0.025) pulseVoiceHoldRecognizing(1800);
        voiceHoldHudRef.current?.pushLevel(level);
      });

      tx.startPromise = VoiceInput.startListening(
        (partial) => {
          if (voiceHoldTxRef.current !== tx || tx.settled || tx.error !== null) return;
          tx.transcript = partial;
          if (partial.trim()) {
            tx.lastNonEmptyTranscript = partial;
          }
          if (tx.phase === 'starting' && partial.trim()) {
            clearVoiceHoldStartTimeout(tx);
            tx.didStartRecording = true;
            tx.phase = 'recording';
            if (mountedRef.current) {
              setVoiceHoldPhase('recording');
            }
          }
          if (
            mountedRef.current
            && voiceHoldTxRef.current === tx
            && (tx.phase === 'starting' || tx.phase === 'recording' || tx.phase === 'draining')
          ) {
            setVoiceHoldText(partial);
            if (tx.phase === 'starting' || tx.phase === 'recording') {
              pulseVoiceHoldRecognizing(900);
            }
          }
        },
        (listening) => {
          if (voiceHoldTxRef.current !== tx || tx.settled || tx.error !== null) return;
          if (listening) {
            if (tx.phase !== 'starting' && tx.phase !== 'recording') return;
            const wasStarting = tx.phase === 'starting';
            clearVoiceHoldStartTimeout(tx);
            tx.didStartRecording = true;
            tx.phase = 'recording';
            if (wasStarting && !tx.readyHapticFired && Date.now() - tx.hudShownAt >= 120) {
              tx.readyHapticFired = true;
              triggerVoiceHoldHaptic('light', 12);
            }
            if (mountedRef.current) {
              setVoiceHoldPhase('recording');
            }
            return;
          }
          if (tx.phase === 'starting' && !tx.didStartRecording) {
            failTransaction('permission_denied');
            return;
          }
          if (tx.phase !== 'recording') return;
          tx.phase = 'ended';
          if (voiceHoldRecognizingTimerRef.current !== null) {
            clearTimeout(voiceHoldRecognizingTimerRef.current);
            voiceHoldRecognizingTimerRef.current = null;
          }
          voiceHoldLiveAudioRef.current = false;
          voiceHoldHudRef.current?.resetBars();
          if (mountedRef.current) {
            setVoiceHoldPhase('ended');
            setVoiceHoldRecognizing(false);
            setVoiceHoldLiveAudio(false);
          }
        },
        (err) => {
          failTransaction(err || 'permission_denied');
        },
        { projectKey: resolvedVoiceHotwordProjectKey },
      ).then(
        (started) => {
          tx.startSettled = true;
          if (voiceHoldTxRef.current !== tx || tx.settled) {
            return false;
          }
          const spoken = Boolean(tx.transcript.trim() || tx.lastNonEmptyTranscript.trim());
          if ((!started && !spoken) || tx.error !== null) {
            clearVoiceHoldStartTimeout(tx);
            if (tx.drainPromise === null) {
              failTransaction(tx.error ?? 'permission_denied');
            }
            return false;
          }
          if (tx.didStartRecording && tx.phase === 'starting') {
            clearVoiceHoldStartTimeout(tx);
            tx.phase = 'recording';
          }
          return true;
        },
        (err) => {
          tx.startSettled = true;
          if (voiceHoldTxRef.current !== tx || tx.settled) {
            return false;
          }
          clearVoiceHoldStartTimeout(tx);
          if (tx.drainPromise === null) {
            failTransaction(err instanceof Error ? err.message : 'permission_denied');
          }
          return false;
        },
      );
    };

    const isCapacitorNativeFn = readVoiceInputMethod<() => boolean>('isCapacitorNative');
    const ensureNativeMicPermissionForHoldFn = readVoiceInputMethod<() => Promise<{ granted: boolean; prompted: boolean }>>(
      'ensureNativeMicPermissionForHold',
    );
    const isNativeMicPermissionKnownGrantedFn = readVoiceInputMethod<() => boolean>(
      'isNativeMicPermissionKnownGranted',
    );
    const shouldPreflightNativeMic =
      isCapacitorNativeFn?.() === true
      && typeof ensureNativeMicPermissionForHoldFn === 'function'
      && isNativeMicPermissionKnownGrantedFn?.() !== true;

    if (shouldPreflightNativeMic && ensureNativeMicPermissionForHoldFn) {
      tx.awaitingNativePermission = true;
      void ensureNativeMicPermissionForHoldFn().then(
        ({ granted, prompted }) => {
          tx.awaitingNativePermission = false;
          if (!mountedRef.current || voiceHoldTxRef.current !== tx || tx.settled || tx.phase === 'failed') {
            return;
          }
          if (!granted) {
            failTransaction('permission_denied');
            return;
          }
          if (prompted) {
            // System permission dialog interrupted touch input: settle quietly with no error
            // so the user's very next hold starts recording right away.
            clearVoiceHoldStartTimeout(tx);
            tx.settled = true;
            tx.phase = 'settled';
            if (voiceHoldTxRef.current === tx) {
              voiceHoldTxRef.current = null;
            }
            resetVoiceHoldInteractionState();
            closeVoiceHoldHud();
            return;
          }
          const endedDuringCheck = tx.pointerEndedDuringPermissionPrompt;
          if (endedDuringCheck === 'cancel') {
            void finalizeVoiceHold(tx, 'cancel');
            return;
          }
          if (endedDuringCheck === 'up') {
            fallbackToComposerClick(tx.pointerType);
            clearVoiceHoldStartTimeout(tx);
            tx.settled = true;
            tx.phase = 'settled';
            if (voiceHoldTxRef.current === tx) {
              voiceHoldTxRef.current = null;
            }
            resetVoiceHoldInteractionState();
            closeVoiceHoldHud();
            return;
          }
          beginVoiceHoldCapture();
        },
        () => {
          tx.awaitingNativePermission = false;
          failTransaction('permission_denied');
        },
      );
      return;
    }

    beginVoiceHoldCapture();
  }, [
    clearComposerVoiceWindowListeners,
    clearDeferredPrimeCancel,
    clearVoiceHoldStartTimeout,
    closeVoiceHoldHud,
    fallbackToComposerClick,
    finalizeVoiceHold,
    pulseVoiceHoldRecognizing,
    resolvedVoiceHotwordProjectKey,
    retireOrphanedVoiceHold,
    updateVoiceHoldZoneFromDx,
  ]);

  const handleComposerVoicePointerDown = useCallback((event: PointerEvent) => {
    if (handledVoicePointerEventsRef.current.has(event)) return;
    handledVoicePointerEventsRef.current.add(event);
    skipZoomCaretOnNextClickRef.current = false;
    if (event.isPrimary !== false && (event.button === undefined || event.button === 0)) {
      pendingTouchClickFocusConfirmRef.current = null;
      flushDeferredPrimeCancel();
      const el = divRef.current;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const isAlreadyFocused = !!el && (active === el || (active !== null && el.contains(active)));
      const tapX = event.clientX ?? 0;
      const tapY = event.clientY ?? 0;
      // Resolve caret target before focus/focusin triggers mobile layout shift (e.g. hiding subcard-bar).
      const preFocusCaret = el
        && !isAlreadyFocused
        && !imeComposingRef.current
        && (el.textContent?.length ?? 0) > 0
        && !(tapX === 0 && tapY === 0)
        ? resolveContentEditableCaretAtPoint(el, tapX, tapY)
        : null;
      composerTapStateRef.current = { x: tapX, y: tapY, moved: false, holdActivated: false, preFocusCaret };
      postVoiceHoldClickGuardUntilRef.current = 0;
      if (!isAlreadyFocused) {
        suppressAutoDictateUntilBlurRef.current = false;
      }
    }
    suppressComposerClickFocusRef.current = false;
    if (suppressComposerClickTimerRef.current !== null) {
      clearTimeout(suppressComposerClickTimerRef.current);
      suppressComposerClickTimerRef.current = null;
    }
    const mobile = typeof window !== 'undefined' && window.innerWidth <= 640;
    if (!mobile || inputDisabled || voiceOpen) return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.isPrimary === false) return;

    const priorTx = voiceHoldTxRef.current;
    const drainStartedAt = priorTx?.drainStartedAt;
    const staleDrain = drainStartedAt != null && Date.now() - drainStartedAt >= VOICE_HOLD_ORPHANED_DRAIN_MS;
    const staleUnstartedOrFailedDrain = drainStartedAt != null
      && Date.now() - drainStartedAt >= VOICE_HOLD_FAILED_DRAIN_TIMEOUT_MS
      && (priorTx?.phase === 'failed' || !hasRecoverableVoiceHoldData(priorTx));
    if (voiceHoldActiveRef.current || voiceHoldPendingRef.current || voiceHoldPointerRef.current !== null || staleDrain || staleUnstartedOrFailedDrain) {
      // A primary pointerdown cannot legitimately begin while a previous primary pointer
      // is still physically held; recover any orphaned pending/active lease whose
      // terminal pointerup/pointercancel was lost after capture loss or OS interruption.
      retireOrphanedVoiceHold();
    }
    if (voiceHoldTxRef.current && !voiceHoldActiveRef.current && !voiceHoldPendingRef.current) {
      // Any new primary pointer gesture (including native focused taps while an earlier
      // hold is still draining) detaches pointer-end ownership from the prior transaction.
      voiceHoldTxRef.current.pointerReleased = true;
    }

    const el = divRef.current;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const isFocusedEditable = !!el
      && (active === el || (active !== null && el.contains(active)))
      && el.getAttribute('contenteditable') !== 'false';
    if (isFocusedEditable) {
      // Once the composer is focused / IME is active, all taps, moves, and
      // long-presses stay 100% native so selection, cursor placement, and
      // copy/paste callouts are never hijacked by voice capture or touch locks.
      pendingMobileInitialEndFocusRef.current = null;
      return;
    }

    // Track initial unfocused mobile tap intent regardless of VoiceInput availability so
    // the first tap onto an already contenteditable="true" composer places caret at END
    // even when browser mousedown/focus fires before click.
    pendingMobileInitialEndFocusRef.current = {
      pointerId: event.pointerId ?? 1,
      startX: event.clientX ?? 0,
      startY: event.clientY ?? 0,
      pointerType: event.pointerType || 'touch',
    };

    if (!VoiceInput.isAvailable()) return;
    // Never call event.preventDefault() on pointerdown: doing so suppresses
    // iOS/Android native tap-to-focus and prevents the soft keyboard / IME
    // from opening when tapping the composer. While an earlier drain settles,
    // pointerdown still tracks short taps cleanly and falls back to typing if
    // hold cannot acquire the mic.
    setVoiceHoldError((prev) => (prev === null ? prev : null));
    const pointerId = event.pointerId ?? 1;
    const pointerType = event.pointerType || 'touch';
    const startX = event.clientX ?? 0;
    const startY = event.clientY ?? 0;
    const now = Date.now();
    const ptr = {
      id: pointerId,
      startX,
      startY,
      wasFocused: false,
      pointerType,
      slideIntentDx: null as number | null,
      downAt: now,
      lastActivityAt: now,
      captureLost: false,
      waitingForDrain: false,
    };
    voiceHoldPointerRef.current = ptr;
    setComposerVoicePending(true);
    applyComposerVoiceTouchLock(el, false);
    attachComposerVoiceWindowListeners();
    const prior = voiceHoldTxRef.current;
    const activeAbortDrain = voiceHoldAbortDrainRef.current;
    const canPrimeForHold = (tx: typeof voiceHoldTxRef.current): boolean =>
      !tx || tx.phase === 'draining' || tx.phase === 'dropping' || tx.phase === 'settled' || tx.phase === 'failed';
    if (canPrimeForHold(prior) && shouldPrimeVoiceInputOnPointerDown()) {
      didPrimeVoiceGestureRef.current = primeVoiceInputGesture({
        deferAudioPause: true,
        projectKey: resolvedVoiceHotwordProjectKey,
      });
    }

    clearVoiceHoldTimers(prior?.drainPromise != null);
    if (!didPrimeVoiceGestureRef.current) {
      const attemptLateSilentPrime = (allowBeforeDelay: boolean): boolean => {
        if (
          voiceHoldPointerRef.current !== ptr
          || ptr.waitingForDrain
          || !mountedRef.current
          || inputDisabledRef.current
          || voiceOpenRef.current
        ) {
          clearVoiceHoldEarlyPrime();
          return false;
        }
        if (didPrimeVoiceGestureRef.current) {
          clearVoiceHoldEarlyPrime();
          return true;
        }
        if (!canPrimeForHold(voiceHoldTxRef.current)) return false;
        const elapsed = Date.now() - ptr.downAt;
        const ready = elapsed >= VOICE_HOLD_EARLY_PRIME_DELAY_MS
          ? shouldPrimeVoiceInputEarlyHold()
          : (allowBeforeDelay && shouldPrimeVoiceInputOnPointerDown());
        if (!ready) return false;
        didPrimeVoiceGestureRef.current = primeVoiceInputGesture({
          deferAudioPause: true,
          projectKey: resolvedVoiceHotwordProjectKey,
        });
        if (didPrimeVoiceGestureRef.current) {
          clearVoiceHoldEarlyPrime();
        }
        return didPrimeVoiceGestureRef.current;
      };

      if (activeAbortDrain) {
        void activeAbortDrain.promise.finally(() => {
          void attemptLateSilentPrime(true);
        });
      }

      voiceHoldReadinessUnsubRef.current = subscribeVoiceInputReadiness(() => {
        void attemptLateSilentPrime(true);
      });
      voiceHoldEarlyPrimeTimerRef.current = setTimeout(() => {
        voiceHoldEarlyPrimeTimerRef.current = null;
        void attemptLateSilentPrime(false);
      }, VOICE_HOLD_EARLY_PRIME_DELAY_MS);
      voiceHoldEarlyPrimeRetryTimerRef.current = setTimeout(() => {
        voiceHoldEarlyPrimeRetryTimerRef.current = null;
        void attemptLateSilentPrime(false);
      }, VOICE_HOLD_EARLY_PRIME_RETRY_MS);
    }

    voiceHoldTimerRef.current = setTimeout(() => {
      activateComposerVoiceHold(ptr, 0, el);
    }, VOICE_HOLD_UNFOCUSED_DELAY_MS);
  }, [
    inputDisabled,
    voiceOpen,
    activateComposerVoiceHold,
    attachComposerVoiceWindowListeners,
    clearVoiceHoldEarlyPrime,
    clearVoiceHoldTimers,
    flushDeferredPrimeCancel,
    resolvedVoiceHotwordProjectKey,
    retireOrphanedVoiceHold,
    setComposerVoicePending,
  ]);

  const handleComposerVoicePointerMove = useCallback((event: PointerEvent) => {
    if (handledVoicePointerEventsRef.current.has(event)) return;
    handledVoicePointerEventsRef.current.add(event);
    if (event.isPrimary === false) return;
    const tap = composerTapStateRef.current;
    if (tap && !tap.moved && Math.hypot((event.clientX ?? 0) - tap.x, (event.clientY ?? 0) - tap.y) > 6) {
      tap.moved = true;
    }
    const ptr = voiceHoldPointerRef.current;
    const tx = voiceHoldTxRef.current;
    if (ptr && event.pointerId !== undefined && event.pointerId !== ptr.id) return;
    if (!ptr && (!tx || tx.pointerReleased)) {
      const pendingEndFocus = pendingMobileInitialEndFocusRef.current;
      if (pendingEndFocus && (event.pointerId === undefined || event.pointerId === pendingEndFocus.pointerId)) {
        const dist = Math.hypot((event.clientX ?? 0) - pendingEndFocus.startX, (event.clientY ?? 0) - pendingEndFocus.startY);
        if (dist > VOICE_HOLD_MOVE_SLOP_PX) {
          pendingMobileInitialEndFocusRef.current = null;
        }
      }
      return;
    }
    if (ptr) {
      ptr.lastActivityAt = Date.now();
    }

    if (!tx || (ptr && tx.drainPromise !== null)) {
      if (!ptr) return;
      const dx = (event.clientX ?? 0) - ptr.startX;
      const dy = (event.clientY ?? 0) - ptr.startY;
      const dist = Math.hypot(dx, dy);
      const elapsed = Date.now() - ptr.downAt;
      const hasHorizontalSlideIntent =
        !ptr.wasFocused
        && Math.abs(dx) >= VOICE_HOLD_SLIDE_PROMOTE_PX
        && Math.abs(dx) > Math.abs(dy) * 1.2;

      // Never start mic capture inside the <=280ms tap protection window;
      // past 180ms recognize horizontal intent and promote once the tap guard clears.
      if (hasHorizontalSlideIntent && elapsed >= VOICE_HOLD_TAP_GUARD_MS) {
        ptr.slideIntentDx = dx;
        if (event.cancelable) event.preventDefault();
        activateComposerVoiceHold(ptr, dx, divRef.current);
        return;
      }
      if (hasHorizontalSlideIntent && elapsed >= VOICE_HOLD_SLIDE_INTENT_MS) {
        ptr.slideIntentDx = dx;
        if (voiceHoldSlideTimerRef.current === null) {
          const remainingMs = Math.max(1, VOICE_HOLD_TAP_GUARD_MS - elapsed);
          voiceHoldSlideTimerRef.current = setTimeout(() => {
            voiceHoldSlideTimerRef.current = null;
            activateComposerVoiceHold(ptr, ptr.slideIntentDx ?? 0, divRef.current);
          }, remainingMs);
        }
        return;
      }
      ptr.slideIntentDx = null;
      if (voiceHoldSlideTimerRef.current !== null) {
        clearTimeout(voiceHoldSlideTimerRef.current);
        voiceHoldSlideTimerRef.current = null;
      }
      if (dist > VOICE_HOLD_MOVE_SLOP_PX) {
        const isStrongVerticalScroll =
          Math.abs(dy) >= VOICE_HOLD_SCROLL_ABORT_PX
          && Math.abs(dy) > Math.abs(dx) * 1.5;
        if (tx) releaseVoiceHoldInteraction(true);
        else resetVoiceHoldInteractionState();
        if (!isStrongVerticalScroll) {
          fallbackToComposerClick(ptr.pointerType);
        } else {
          didPrimeVoiceGestureRef.current = false;
          cancelVoiceInputGesturePrime();
        }
      }
      return;
    }
    if (tx.phase !== 'starting' && tx.phase !== 'recording' && tx.phase !== 'ended') {
      if (tx.phase === 'failed') {
        void finalizeVoiceHold(tx, 'failed');
      }
      return;
    }
    if (!ptr) return;

    const dx = (event.clientX ?? 0) - ptr.startX;
    event.preventDefault();
    updateVoiceHoldZoneFromDx(tx, dx);
  }, [
    activateComposerVoiceHold,
    fallbackToComposerClick,
    finalizeVoiceHold,
    releaseVoiceHoldInteraction,
    resetVoiceHoldInteractionState,
    updateVoiceHoldZoneFromDx,
  ]);

  const handleComposerVoicePointerEnd = useCallback((event: PointerEvent, cancelled = false) => {
    if (handledVoicePointerEventsRef.current.has(event)) return;
    handledVoicePointerEventsRef.current.add(event);
    if (event.isPrimary === false) return;
    const ptr = voiceHoldPointerRef.current;
    const tx = voiceHoldTxRef.current;
    if (ptr && event.pointerId !== undefined && event.pointerId !== ptr.id) return;
    if (!ptr && (!tx || tx.pointerReleased)) {
      const pendingEndFocus = pendingMobileInitialEndFocusRef.current;
      if (
        pendingEndFocus
        && (event.pointerId === undefined || event.pointerId === pendingEndFocus.pointerId)
      ) {
        if (cancelled) {
          pendingMobileInitialEndFocusRef.current = null;
        } else if ((event.pointerType || pendingEndFocus.pointerType) === 'touch') {
          armTouchTapCompatMouseShield();
        }
      }
      return;
    }
    const resolvedPointerType = ptr?.pointerType || event.pointerType || tx?.pointerType || 'touch';
    voiceHoldPointerRef.current = null;
    setComposerVoicePending(false);

    if (voiceHoldTimerRef.current !== null || voiceHoldSlideTimerRef.current !== null
      || !tx || ptr?.waitingForDrain) {
      const wasWaitingConfirmedHold = Boolean(ptr?.waitingForDrain);
      clearVoiceHoldTimers(tx?.drainPromise != null);
      clearComposerVoiceWindowListeners();
      if (wasWaitingConfirmedHold) {
        if (!cancelled && mountedRef.current && !inputDisabledRef.current && !voiceOpenRef.current) {
          setVoiceHoldError('Previous voice input is still finishing');
          fallbackToComposerClick(resolvedPointerType);
        } else if (cancelled) {
          didPrimeVoiceGestureRef.current = false;
          clearDeferredPrimeCancel();
          cancelVoiceInputGesturePrime();
          clearComposerVoiceTouchLock(
            divRef.current,
            inputDisabledRef.current || (voiceHoldReadyRef.current && !composerFocusedRef.current),
          );
          armPostVoiceHoldClickSuppression(false);
        }
        return;
      }
      // Any short release or pending pointercancel before active recording focuses typing immediately,
      // then cleans up any primed gesture after focus is in place.
      // Resolve caret on pre-focus layout right before focusComposerForTyping triggers focusin shift.
      const el = divRef.current;
      const tapState = composerTapStateRef.current;
      const tapX = event.clientX ?? ptr?.startX ?? 0;
      const tapY = event.clientY ?? ptr?.startY ?? 0;
      const preFocusCaret = !cancelled
        && !tapState?.moved
        && el
        && document.activeElement !== el
        && !imeComposingRef.current
        && (el.textContent?.length ?? 0) > 0
        && !(tapX === 0 && tapY === 0)
        ? (tapState?.preFocusCaret ?? resolveContentEditableCaretAtPoint(el, tapX, tapY) ?? null)
        : null;
      const tapCoords = !cancelled
        ? { x: tapX, y: tapY, preFocusCaret }
        : null;
      fallbackToComposerClick(resolvedPointerType, tapCoords, { triggerAutoDictate: !cancelled && !tapState?.moved });
      return;
    }

    clearComposerVoiceWindowListeners();
    if (tx.settled || tx.drainPromise !== null) {
      tx.pointerReleased = true;
      if (!tx.didStartRecording && (tx.phase === 'failed' || tx.error !== null)) {
        armPostVoiceHoldClickSuppression(false);
        fallbackToComposerClick(resolvedPointerType);
      } else if (!tx.restoredToComposer) {
        armPostVoiceHoldClickSuppression(true);
        try { divRef.current?.blur(); } catch { /* ignore */ }
      } else {
        armPostVoiceHoldClickSuppression(false);
      }
      return;
    }
    tx.pointerReleased = true;
    if (tx.awaitingNativePermission) {
      event.preventDefault();
      tx.pointerEndedDuringPermissionPrompt = cancelled ? 'cancel' : 'up';
      applyComposerVoiceTouchLock(divRef.current, false);
      return;
    }
    event.preventDefault();
    if ((cancelled || tx.error !== null) && !tx.didStartRecording) {
      armPostVoiceHoldClickSuppression(false);
      try { divRef.current?.blur(); } catch { /* ignore */ }
      void finalizeVoiceHold(tx, 'failed');
      return;
    }
    if (cancelled && tx.zone !== 'cancel') {
      retireOrphanedVoiceHold();
      return;
    }
    armPostVoiceHoldClickSuppression(true);
    try { divRef.current?.blur(); } catch { /* ignore */ }
    void finalizeVoiceHold(tx, tx.error !== null ? 'failed' : tx.zone);
  }, [
    armPostVoiceHoldClickSuppression,
    armTouchTapCompatMouseShield,
    clearComposerVoiceWindowListeners,
    fallbackToComposerClick,
    finalizeVoiceHold,
    retireOrphanedVoiceHold,
  ]);

  voicePointerMoveHandlerRef.current = handleComposerVoicePointerMove;
  voicePointerEndHandlerRef.current = handleComposerVoicePointerEnd;

  useEffect(() => {
    const el = divRef.current;
    if (!el) return;
    const onDown = (e: Event) => handleComposerVoicePointerDown(e as PointerEvent);
    const onMove = (e: Event) => handleComposerVoicePointerMove(e as PointerEvent);
    const onUp = (e: Event) => handleComposerVoicePointerEnd(e as PointerEvent, false);
    const onCancel = (e: Event) => handleComposerVoicePointerEnd(e as PointerEvent, true);
    const onLostCapture = (e: Event) => handleComposerVoiceLostPointerCapture(e as PointerEvent);
    const onSelectStart = (e: Event) => {
      if (voiceHoldPendingRef.current || voiceHoldActiveRef.current) {
        e.preventDefault();
      }
    };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('lostpointercapture', onLostCapture);
    el.addEventListener('selectstart', onSelectStart);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.removeEventListener('lostpointercapture', onLostCapture);
      el.removeEventListener('selectstart', onSelectStart);
    };
  }, [handleComposerVoiceLostPointerCapture, handleComposerVoicePointerDown, handleComposerVoicePointerMove, handleComposerVoicePointerEnd]);

  useEffect(() => {
    const initialEl = divRef.current;
    return () => {
      if (suppressComposerClickTimerRef.current !== null) {
        clearTimeout(suppressComposerClickTimerRef.current);
        suppressComposerClickTimerRef.current = null;
      }
      clearEmbeddedVoicePress();
      suppressComposerClickFocusRef.current = false;
      postVoiceHoldClickGuardUntilRef.current = 0;
      disarmTouchTapCompatMouseShield();
      clearVoiceHoldTimers();
      clearComposerVoiceWindowListeners();
      didPrimeVoiceGestureRef.current = false;
      clearDeferredPrimeCancel();
      cancelVoiceInputGesturePrime();
      voiceHoldPointerRef.current = null;
      voiceHoldPendingRef.current = false;
      clearComposerVoiceTouchLock(divRef.current ?? initialEl, inputDisabledRef.current);
      const tx = voiceHoldTxRef.current;
      if (tx) {
        tx.settled = true;
        tx.phase = 'settled';
        tx.interruptDrain?.();
        voiceHoldTxRef.current = null;
      }
      if (voiceHoldActiveRef.current || tx) {
        voiceHoldActiveRef.current = false;
        VoiceInput.onAudioLevel(null);
        setVoiceInputModelLoadingHandler(null);
        setVoiceModelLoading(false);
        void VoiceInput.stopListening({ abort: true }).catch(() => {});
      }
    };
  }, [clearComposerVoiceWindowListeners, clearDeferredPrimeCancel, clearVoiceHoldTimers, disarmTouchTapCompatMouseShield]);

  useLayoutEffect(() => {
    if (!inlineVoiceActive && !inlineVoiceExpanded) return;
    const target = divRef.current;
    if (!target) return;
    const scrollForCurrentSegment = (root: HTMLElement) => {
      const liveSeg = inlineVoiceSegmentRef.current;
      const currentText = readComposerElementText(root, { preserveEditingLines: true });
      const atEnd = inlineVoiceActiveRef.current
        ? liveSeg.suffix.length === 0
        : liveSeg.caretAfterSegment >= currentText.length;
      scrollComposerToInlineVoiceTail(
        root,
        inlineVoiceActiveRef.current ? inlineVoiceRobotHostRef.current : null,
        0,
        atEnd,
        liveSeg.caretAfterSegment,
      );
    };
    scrollForCurrentSegment(target);
    if (typeof requestAnimationFrame !== 'function') return;
    const rafId = requestAnimationFrame(() => {
      if (!mountedRef.current || !divRef.current) return;
      scrollForCurrentSegment(divRef.current);
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [inlineVoiceActive, inlineVoiceExpanded]);

  useLayoutEffect(() => {
    if (!voiceHoldHudActive || voiceHoldPhase === 'dropping') return;
    const el = voiceHoldTranscriptRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [voiceHoldHudActive, voiceHoldPhase, voiceHoldText]);

  const applyAtomicComposerDeletion = (el: HTMLElement, nextText: string, nextCaret: number) => {
    invalidateInlineVoiceIfPendingEdit({ onlyIfTextChanged: true });
    writeComposerManualText(el, nextText);
    setComposerCaretOffset(el, nextCaret);
    const normalizedPlain = nextText.replace(/\n+$/g, '');
    const nextHasText = !!normalizedPlain.trim();
    hasTextRef.current = nextHasText;
    setHasText(nextHasText);
    if (!nextHasText) setInlineVoiceExpanded(false);
    publishComposerText(normalizedPlain);
    syncHistoryEditOrDraft(
      nextText,
      getNavigableHistory(quickData.data, activeSessionIncognito ? undefined : activeSession?.name),
    );
    syncMobileComposerMetrics();
    lastComposerSelectionRef.current = {
      start: nextCaret,
      end: nextCaret,
      textSnapshot: nextText,
    };
    if (sendWarning) clearSendWarning();
  };

  const handleComposerBeforeInput = (event: Event) => {
    const ie = event as InputEvent;
    if (imeComposingRef.current || ie.isComposing === true) return;
    if (ie.inputType !== 'deleteContentBackward' && ie.inputType !== 'deleteContentForward') return;
    const el = divRef.current;
    if (!el) return;
    const direction: 'backward' | 'forward' = ie.inputType === 'deleteContentForward' ? 'forward' : 'backward';
    let sel = getComposerSelectionOffsets(el);
    if (typeof ie.getTargetRanges === 'function') {
      const targetRanges = ie.getTargetRanges();
      if (targetRanges && targetRanges.length > 0) {
        const mapped = measureComposerRangeOffsets(el, targetRanges[0]!);
        if (mapped) sel = mapped;
      }
    }
    if (!sel) return;
    const currentText = readComposerElementText(el, { preserveEditingLines: true });
    const deletion = computeAtomicTokenDeletion(currentText, sel.start, sel.end, direction);
    if (!deletion) return;
    ie.preventDefault();
    applyAtomicComposerDeletion(el, deletion.nextText, deletion.nextCaret);
  };

  const handleComposerCopyOrCut = (event: Event, isCut: boolean) => {
    const ce = event as ClipboardEvent;
    if (isCut && (imeComposingRef.current || (ce as Event & { isComposing?: boolean }).isComposing === true)) {
      return;
    }
    const el = divRef.current;
    if (!el || typeof window === 'undefined' || typeof window.getSelection !== 'function') return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed || !el.contains(range.startContainer) || !el.contains(range.endContainer)) return;
    const intersectsToken = rangeIntersectsComposerToken(el, range);
    if (!intersectsToken && range.toString().indexOf(COMPOSER_CARET_ANCHOR) === -1) {
      return;
    }
    const mapped = measureComposerRangeOffsets(el, range);
    if (!mapped) return;
    const currentText = readComposerElementText(el, { preserveEditingLines: true });
    if (!ce.clipboardData) return;
    if (!intersectsToken) {
      const cleaned = currentText.slice(mapped.start, mapped.end);
      ce.clipboardData.setData('text/plain', cleaned);
      ce.preventDefault();
      if (isCut) {
        const nextText = `${currentText.slice(0, mapped.start)}${currentText.slice(mapped.end)}`;
        applyAtomicComposerDeletion(el, nextText, mapped.start);
      }
      return;
    }
    const expanded = expandSelectionToTokenBoundaries(currentText, mapped.start, mapped.end);
    const raw = currentText.slice(expanded.start, expanded.end);
    ce.clipboardData.setData('text/plain', raw);
    ce.preventDefault();
    if (isCut) {
      const deletion = computeAtomicTokenDeletion(currentText, mapped.start, mapped.end, 'backward');
      if (deletion) {
        applyAtomicComposerDeletion(el, deletion.nextText, deletion.nextCaret);
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (imeComposingRef.current && shouldHealImeOnKeyDownEvent(e)) {
      imeComposingRef.current = false;
    }
    if (imeComposingRef.current || isImeComposingKeyEvent(e)) return;

    // When @ picker is open, it owns Enter/Arrow/Escape (including ←/→ on the top quick-collab strip).
    if (
      atPickerOpen
      && (
        e.key === 'Enter'
        || e.key === 'ArrowUp'
        || e.key === 'ArrowDown'
        || e.key === 'Escape'
        || (quickCollabAvailable && atPickerStageRef.current === 'choose' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
      )
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (quickSuggestionKind !== null) {
      if (handleQuickSuggestionNavigationKey(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearButtonPickerSelection('quick');
        setQuickSuggestionKind(null);
        setQuickSuggestionQuery('');
        return;
      }
      if (quickSuggestionKind === 'skill' && (e.key === 'Tab' || e.key === 'Enter')) {
        if (skillSuggestions.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const skill = skillSuggestions[activeQuickSuggestionIndex];
          if (skill) selectSkillSuggestion(skill);
          return;
        }
        // A failed/empty skill lookup must not consume Enter; it remains the
        // ordinary send key so typing can continue without a dead composer.
        if (e.key === 'Tab') return;
      }
      const exactCommand = quickSuggestionKind === 'command'
        ? quickSuggestions.find(
            (command) => command.toLocaleLowerCase() === `/${quickSuggestionQuery}`.toLocaleLowerCase(),
          )
        : undefined;
      if (e.key === 'Enter' && exactCommand?.toLocaleLowerCase() === SESSION_MODEL_COMMAND) {
        e.preventDefault();
        e.stopPropagation();
        selectQuickSuggestion(exactCommand);
        return;
      }
      if (quickSuggestionKind === 'command' && e.key === 'Enter' && quickSuggestions.some(
        (command) => command.toLocaleLowerCase() === `/${quickSuggestionQuery}`.toLocaleLowerCase(),
      )) {
        // A fully typed command keeps the established one-Enter send behavior.
        // Only incomplete queries (or Tab) are claimed as autocomplete picks.
        clearButtonPickerSelection('quick');
        setQuickSuggestionKind(null);
        setQuickSuggestionQuery('');
      } else if ((e.key === 'Tab' || e.key === 'Enter') && quickSuggestions.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const suggestion = quickSuggestions[activeQuickSuggestionIndex];
        if (suggestion) selectQuickSuggestion(suggestion);
        return;
      }
    }

    // When the inline `;` alias picker is open, it owns Enter/Tab/Arrow/Escape.
    // Enter/Tab on a highlighted row inserts the marker; with no results Enter
    // still falls through to normal send (the picker only claims Enter when it
    // can accept something). With the picker CLOSED, none of this runs and
    // Enter reaches the normal send path below.
    if (aliasPickerOpen) {
      if (handleAliasNavigationKey(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearButtonPickerSelection('alias');
        setAliasPickerOpen(false);
        setAliasQuery('');
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && aliasFiltered.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const chosen = aliasFiltered[activeAliasIndex];
        const savedButtonSelection = consumeButtonPickerSelection('alias');
        const recordedRange = consumeInlineTriggerRange('alias', ['alias']);
        setAliasPickerOpen(false);
        setAliasQuery('');
        aliasJustClosedRef.current = true;
        setTimeout(() => { aliasJustClosedRef.current = false; }, 150);
        if (chosen) insertAliasMarker(chosen.name, savedButtonSelection, recordedRange);
        return;
      }
    }

    // When the inline `:` / `：` server picker is open, it owns Enter/Tab/Arrow/Escape.
    if (serverPickerOpen) {
      if (handleServerNavigationKey(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearInlineTriggerRange('server');
        clearButtonPickerSelection('server');
        setServerPickerOpen(false);
        setServerQuery('');
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && serverFiltered.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const chosen = serverFiltered[activeServerIndex];
        const savedButtonSelection = consumeButtonPickerSelection('server');
        const recordedRange = consumeInlineTriggerRange('server', ['server']);
        setServerPickerOpen(false);
        setServerQuery('');
        serverJustClosedRef.current = true;
        setTimeout(() => { serverJustClosedRef.current = false; }, 150);
        if (chosen) {
          insertServerMarker(chosen, { owner: 'server', savedButtonSelection, recordedRange });
        }
        return;
      }
    }

    // When the inline `^` machine picker is open, it owns Enter/Tab/Arrow/Escape,
    // mirroring the alias picker. Online state never changes selectability.
    if (machinePickerOpen) {
      const selectableCount = inlineMachineSelectableIndices.length;
      if (handleMachineNavigationKey(e)) return;
      if (machineGroups.length > 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === 'ArrowLeft' ? -1 : 1;
        const nextGroup = stepMachineGroupTab(machineAll, activeMachineGroup, delta);
        const nextGroupVisibleCount = selectInlineVisibleMachines(nextGroup).length;
        setMachineGroup(nextGroup);
        setMachineHighlightIdx(nextGroupVisibleCount > 0 ? inlinePinnedCount : 0);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismissInlineMachinePicker();
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && selectableCount > 0 && inlineMachineSelectableIndices.includes(activeMachineIndex)) {
        e.preventDefault();
        e.stopPropagation();
        machineJustClosedRef.current = true;
        setTimeout(() => { machineJustClosedRef.current = false; }, 150);
        if (activeMachineIndex < inlinePinnedCount) {
          const pinnedEntry = inlineMachinePinned.pinned[activeMachineIndex];
          if (pinnedEntry) activateInlinePinnedEntry(pinnedEntry);
        } else {
          const chosen = visibleMachines[activeMachineIndex - inlinePinnedCount]?.machine;
          const savedButtonSelection = consumeButtonPickerSelection('machine');
          const recordedRange = consumeInlineTriggerRange('machine', ['machine']);
          setMachinePickerOpen(false);
          setMachineQuery('');
          if (chosen?.nodeId) {
            insertMachineMarker(chosen.nodeId, chosen.displayName, savedButtonSelection, recordedRange, chosen.capabilities);
          }
        }
        return;
      }
    }

    if (taskPairPickerOpen) {
      if (handleTaskPairNavigationKey(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearButtonPickerSelection('task_pair');
        setTaskPairPickerOpen(false);
        setTaskPairQuery('');
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && filteredTaskPairReferences.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const chosen = filteredTaskPairReferences[activeTaskPairIndex];
        const savedButtonSelection = consumeButtonPickerSelection('task_pair');
        const activeTrigger = consumeActiveButtonTrigger('task_pair');
        const recordedRange = consumeInlineTriggerRange('task_pair', ['task_pair']);
        setTaskPairPickerOpen(false);
        setTaskPairQuery('');
        taskPairJustClosedRef.current = true;
        setTimeout(() => { taskPairJustClosedRef.current = false; }, 150);
        if (chosen) insertTaskPairReference(chosen.title, savedButtonSelection, activeTrigger, recordedRange);
        return;
      }
    }

    if (cloudDocPickerOpen) {
      const isPostCompositionCommitWindow = cloudDocImeCommitAtRef.current > 0
        && Date.now() - cloudDocImeCommitAtRef.current < 80;
      const isImeCommitKey = !e.ctrlKey && !e.metaKey && !e.altKey
        && ((e.key === 'Enter' && !e.shiftKey) || e.key === ' ' || e.key === 'Tab');
      if (isPostCompositionCommitWindow && isImeCommitKey) {
        // WebKit fires compositionend before the trailing IME commit keydown with
        // isComposing=false; absorb one commit keystroke without selecting or closing.
        cloudDocImeCommitAtRef.current = 0;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      cloudDocImeCommitAtRef.current = 0;
      if (handleCloudDocNavigationKey(e)) return;
      if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        closeCloudDocPicker();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeCloudDocPicker();
        return;
      }
      if (e.key === 'Tab' && filteredCloudDocs.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const chosen = filteredCloudDocs[activeCloudDocIndex];
        const savedButtonSelection = consumeButtonPickerSelection('cloud_doc');
        const activeTrigger = consumeActiveButtonTrigger('cloud_doc');
        const recordedRange = consumeInlineTriggerRange('cloud_doc', ['cloud_doc']);
        closeCloudDocPicker(true);
        if (chosen) insertCloudDocReference(chosen, savedButtonSelection, activeTrigger, recordedRange);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        const chosen = filteredCloudDocs[activeCloudDocIndex];
        const savedButtonSelection = consumeButtonPickerSelection('cloud_doc');
        const activeTrigger = consumeActiveButtonTrigger('cloud_doc');
        const recordedRange = consumeInlineTriggerRange('cloud_doc', ['cloud_doc']);
        closeCloudDocPicker(true);
        if (chosen) insertCloudDocReference(chosen, savedButtonSelection, activeTrigger, recordedRange);
        return;
      }
    }

    if (e.key === 'Escape' && (handleInlineVoiceEscape(e) || handleTransportEscapeCancel(e))) {
      return;
    }

    // Block Enter right after the machine picker closes (the same Enter that
    // accepted a row must not also send).
    if (e.key === 'Enter' && machineJustClosedRef.current) {
      e.preventDefault();
      machineJustClosedRef.current = false;
      return;
    }

    // Block Enter right after the alias picker closes (the same Enter that
    // accepted a row must not also send).
    if (e.key === 'Enter' && aliasJustClosedRef.current) {
      e.preventDefault();
      aliasJustClosedRef.current = false;
      return;
    }
    if (e.key === 'Enter' && serverJustClosedRef.current) {
      e.preventDefault();
      serverJustClosedRef.current = false;
      return;
    }
    if (e.key === 'Enter' && taskPairJustClosedRef.current) {
      e.preventDefault();
      taskPairJustClosedRef.current = false;
      return;
    }
    if (e.key === 'Enter' && cloudDocJustClosedRef.current) {
      e.preventDefault();
      cloudDocJustClosedRef.current = false;
      return;
    }

    // Block Enter right after picker closes (prevents accidental send from the same Enter that selected)
    if (e.key === 'Enter' && (atJustClosedRef.current || atSelectionLockRef.current)) {
      e.preventDefault();
      atJustClosedRef.current = false;
      atSelectionLockRef.current = false;
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend();
      return;
    }

    if (!e.defaultPrevented && isMacPlatform() && e.ctrlKey && !e.metaKey && !e.altKey) {
      const keyLower = e.key.toLowerCase();
      const isCtrlA = keyLower === 'a' || (e.key.length !== 1 && e.code === 'KeyA');
      const isCtrlE = keyLower === 'e' || (e.key.length !== 1 && e.code === 'KeyE');
      if (isCtrlA || isCtrlE) {
        if (divRef.current) {
          const updated = moveComposerCaretToLineEdge(
            divRef.current,
            isCtrlA ? 'start' : 'end',
            e.shiftKey,
          );
          if (updated) lastComposerSelectionRef.current = updated;
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    // Use session-scoped history, falling back to global history if session has no entries.
    // Never look up per-session history under an incognito session's name.
    const history = getNavigableHistory(quickData.data, activeSessionIncognito ? undefined : activeSession?.name);
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      && !e.metaKey
      && !e.ctrlKey
      && !e.altKey
      && !e.shiftKey
      && history.length > 0
    ) {
      // Only intercept when caret is on first/last visual line to avoid breaking multiline editing
      const atTop = getCaretLineBoundary('up');
      const atBottom = getCaretLineBoundary('down');

      if (e.key === 'ArrowUp' && atTop) {
        e.preventDefault();
        const currentText = divRef.current
          ? readComposerElementText(divRef.current, { preserveEditingLines: true })
          : '';
        syncHistoryEditOrDraft(currentText, history);
        if (histIdxRef.current === -1 && draftKey) {
          safeSessionStorageSetItem(draftKey, draftRef.current);
        }
        const next = Math.min(histIdxRef.current + 1, history.length - 1);
        if (next !== histIdxRef.current || histIdxRef.current === -1) {
          histIdxRef.current = next;
          fillInput(historyEditsRef.current.get(next) ?? history[next]);
        }
        return;
      }

      if (e.key === 'ArrowDown' && atBottom) {
        e.preventDefault();
        if (histIdxRef.current === -1) return;
        const currentText = divRef.current
          ? readComposerElementText(divRef.current, { preserveEditingLines: true })
          : '';
        syncHistoryEditOrDraft(currentText, history);
        const next = histIdxRef.current - 1;
        if (next < 0) {
          histIdxRef.current = -1;
          fillInput(draftRef.current);
        } else {
          histIdxRef.current = next;
          fillInput(historyEditsRef.current.get(next) ?? history[next]);
        }
        return;
      }
    }

    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const el = divRef.current;
      if (el) {
        const sel = getComposerSelectionOffsets(el);
        if (sel) {
          const currentText = readComposerElementText(el, { preserveEditingLines: true });
          const direction: 'backward' | 'forward' = e.key === 'Delete' ? 'forward' : 'backward';
          const deletion = computeAtomicTokenDeletion(currentText, sel.start, sel.end, direction);
          if (deletion) {
            e.preventDefault();
            e.stopPropagation();
            applyAtomicComposerDeletion(el, deletion.nextText, deletion.nextCaret);
            return;
          }
        }
      }
    }

    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const el = divRef.current;
      if (el) {
        const sel = getComposerSelectionOffsets(el);
        if (sel && sel.start === sel.end) {
          const currentText = readComposerElementText(el, { preserveEditingLines: true });
          const nextCaret = computeTokenCaretJump(currentText, sel.start, e.key === 'ArrowLeft' ? 'left' : 'right');
          if (nextCaret !== null) {
            e.preventDefault();
            setComposerCaretOffset(el, nextCaret);
            lastComposerSelectionRef.current = {
              start: nextCaret,
              end: nextCaret,
              textSnapshot: currentText,
            };
            return;
          }
        }
      }
    }
  };

  // On mobile, focusing contenteditable can scroll the document body — force it back
  const handleFocus = () => {
    pendingDesktopVoiceFocusRef.current = false;
    if (inputDisabledRef.current) {
      updateComposerFocused(false);
      return;
    }
    updateComposerFocused(true);
    if (window.scrollY !== 0) window.scrollTo(0, 0);
    if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
    if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
  };

  const handleBlur = (event: JSX.TargetedFocusEvent<HTMLDivElement>) => {
    pendingMobileInitialEndFocusRef.current = null;
    composerTapStateRef.current = null;
    skipZoomCaretOnNextClickRef.current = false;
    suppressAutoDictateUntilBlurRef.current = false;
    handleComposerBlur(event.relatedTarget);
    closeQuickSuggestions();
  };

  const startComposerUploads = useCallback(async (
    entries: ReadonlyArray<{
      file: File;
      clientUploadId?: string;
      fromPersistedStore?: boolean;
      autoRetryEpoch?: string;
      autoRetryCount?: number;
      preferRelay?: boolean;
    }>,
    replaceIds: readonly string[] = [],
    options?: {
      requireAll?: boolean;
      signal?: AbortSignal;
      accountUserId?: string | null;
      onProgress?: (loaded: number, total: number) => void;
    },
  ): Promise<boolean> => {
    if (entries.length === 0 || !serverId) return false;
    const isStrictCaptureUpload = Boolean(options?.signal);
    setBackgroundTransferKeepAliveLabels({
      title: t('upload.bg_notification_title'),
      text: t('upload.bg_notification_text'),
    });
    const uploadKey = composerUploadKey;
    const uploadAttachmentDraftKey = attachmentDraftKey;
    const uploadScope: UploadScope = { userId: getFileRelayUser(), serverId, sessionName: activeSession?.name ?? null };
    const uploadSessionName = activeSession?.name || undefined;
    const uploadExternalRelayOrigin = matchedExternalRelayOrigin;
    const uploadAccountUserId = attachmentPreviewAccountUserId;
    const uploadAccountResolved = attachmentPreviewAccountResolved;
    const prepared = entries.map((entry) => {
      const now = Date.now();
      const id = createComposerUploadId();
      const clientUploadId = entry.clientUploadId ?? resolveResumableUploadIdentity({
        serverId,
        ...(uploadSessionName ? { sessionName: uploadSessionName } : {}),
        file: entry.file,
      }).clientUploadId;
      return {
        file: entry.file,
        clientUploadId,
        fromPersistedStore: !!entry.fromPersistedStore,
        autoRetryCount: entry.autoRetryCount ?? 0,
        preferRelay: !!entry.preferRelay,
        item: {
          id,
          scope: uploadScope,
          name: entry.file.name || 'file',
          progress: 0,
          status: 'uploading' as const,
          phase: 'preparing' as const,
          transport: entry.preferRelay ? FILE_UPLOAD_TRANSPORT_MODE.RELAY : FILE_UPLOAD_TRANSPORT_MODE.CONNECTING,
          totalBytes: entry.file.size,
          startedAt: now,
          lastSampleAt: now,
          lastSampleBytes: 0,
          speedBps: 0,
          updatedAt: now,
          ...(entry.preferRelay ? { preferRelay: true } : {}),
          ...(entry.autoRetryEpoch ? { lastAutoRetryEpoch: entry.autoRetryEpoch } : {}),
          ...(entry.autoRetryCount ? { autoRetryCount: entry.autoRetryCount } : {}),
        },
      };
    });
    for (const entry of prepared) {
      composerUploadRetryFiles.set(entry.item.id, entry.file);
      composerUploadClientIds.set(entry.item.id, entry.clientUploadId);
    }
    for (const id of replaceIds) {
      composerUploadRetryFiles.delete(id);
      composerUploadClientIds.delete(id);
    }
    addComposerUploadItems(uploadKey, prepared.map((entry) => entry.item), replaceIds);

    const settledUploadIds: string[] = [];
    // Uploads run concurrently, but composer sequence numbers follow the
    // user's selection order rather than whichever transfer happens to finish
    // first.  Keep each completed path immediately, then project the completed
    // subset in `prepared` order before the transient row becomes `done`.
    const completedAttachments = new Map<string, ComposerAttachmentRecord>();
    const uploadedAttachments = await Promise.all(prepared.map(async (entry): Promise<ComposerAttachmentRecord | null> => {
      const { file: initialFile, clientUploadId, fromPersistedStore, autoRetryCount, preferRelay, item: uploadItem } = entry;
      let effectiveFile = initialFile;
      let phase: ComposerUploadItem['phase'] = 'preparing';
      const setPhase = (next: ComposerUploadItem['phase']) => {
        phase = next;
        updateComposerUploadItem(uploadKey, uploadItem.id, { phase: next });
      };
      const attemptStartEpoch = getComposerUploadWakeEpoch();
      const abortController = new AbortController();
      const onExternalAbort = () => abortController.abort();
      if (options?.signal) {
        if (options.signal.aborted) abortController.abort();
        else options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const persistAbortController = new AbortController();
      const onUploadAbortForPersist = () => persistAbortController.abort();
      abortController.signal.addEventListener('abort', onUploadAbortForPersist, { once: true });
      composerUploadAbortControllers.set(uploadItem.id, abortController);
      try {
        // Stream 4 MiB chunks into IndexedDB (up to 128 MiB total budget) on both
        // web and native before starting transport so the upload survives
        // app-switching, WebView reload, and OS temporary-URI eviction.
        if (!isStrictCaptureUpload && !fromPersistedStore && !activeSessionIncognito && initialFile.size <= PENDING_UPLOAD_MAX_FILE_BYTES) {
          const persisted = await persistPendingUploadFile({
            clientUploadId,
            serverId,
            sessionName: uploadSessionName ?? '',
            composerKey: uploadKey,
            file: initialFile,
            signal: persistAbortController.signal,
            ...(preferRelay ? { preferRelay: true } : {}),
          }).catch((err) => {
            if (err instanceof Error && (err.name === 'AbortError' || err.name === 'NotReadableError')) {
              throw err;
            }
            return { persisted: false, snapshotFile: null as File | null };
          });
          if (abortController.signal.aborted) {
            void deletePendingUpload(clientUploadId);
            throw new DOMException('Aborted', 'AbortError');
          }
          if (persisted.snapshotFile) {
            effectiveFile = persisted.snapshotFile;
            composerUploadRetryFiles.set(uploadItem.id, effectiveFile);
            if (effectiveFile !== initialFile) {
              void releaseSharedFilesForFiles([initialFile]);
            }
          }
        }

        setPhase(undefined);
        if (
          !connectedRef.current
          || isUploadEnvironmentSuspended()
          || getFileRelayUser() !== uploadScope.userId
        ) {
          if (isStrictCaptureUpload) {
            persistAbortController.abort();
            composerUploadClientIds.delete(uploadItem.id);
            composerUploadRetryFiles.delete(uploadItem.id);
            removeComposerUploadItems(uploadKey, [uploadItem.id]);
            settledUploadIds.push(uploadItem.id);
            return null;
          }
          updateComposerUploadItem(uploadKey, uploadItem.id, {
            status: 'uploading',
            waitingForConnection: true,
          });
          return null;
        }

        const result = await uploadFileWithDirectFallback({
          ws,
          serverId,
          ...(options?.accountUserId ? { accountUserId: options.accountUserId } : {}),
          ...(uploadSessionName ? { sessionName: uploadSessionName } : {}),
          file: effectiveFile,
          clientUploadId,
          ...(preferRelay ? { preferRelay: true } : {}),
          onProgress: (pct) => {
            updateComposerUploadProgress(uploadKey, uploadItem.id, pct);
            options?.onProgress?.(pct, 100);
          },
          onMode: (transport) => {
            updateComposerUploadTransport(uploadKey, uploadItem.id, transport);
          },
          onR2Phase: setPhase,
          signal: abortController.signal,
        });
        if (
          isStrictCaptureUpload && (
            abortController.signal.aborted
            || options?.signal?.aborted
            || !mountedRef.current
            || attachmentDraftKeyRef.current !== uploadAttachmentDraftKey
            || getFileRelayUser() !== uploadScope.userId
          )
        ) {
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
          void releaseSharedFilesForFiles([effectiveFile]);
          composerUploadClientIds.delete(uploadItem.id);
          removeComposerUploadItems(uploadKey, [uploadItem.id]);
          settledUploadIds.push(uploadItem.id);
          return null;
        }
        const daemonPath = typeof result.attachment?.daemonPath === 'string'
          ? result.attachment.daemonPath.trim()
          : '';
        // A transfer is not composer-complete until the daemon path has been
        // committed to the attachment list.  In particular, status recovery,
        // relay fallback, retry, and reconnect all resolve through this same
        // branch; marking the progress row done first briefly enabled Send
        // while `attachments` was still empty, which produced text-only sends.
        if (!daemonPath) throw new Error('attachment_path_missing');
        persistAbortController.abort();
        void deletePendingUpload(clientUploadId);
        composerUploadClientIds.delete(uploadItem.id);
        const attachment: ComposerAttachmentRecord = {
          path: daemonPath,
          name: effectiveFile.name,
          seq: 0,
          ...(result.attachment.id ? { id: result.attachment.id } : {}),
          ...(result.attachment.serverId ? { serverId: result.attachment.serverId } : { serverId }),
        };
        if (uploadAccountResolved) {
          rememberAttachmentPreview(daemonPath, effectiveFile, {
            externalRelayOrigin: uploadExternalRelayOrigin,
            ...(uploadAccountUserId !== undefined ? { accountUserId: uploadAccountUserId } : {}),
            serverId: attachment.serverId || serverId,
            sessionName: uploadSessionName ?? null,
          });
        }
        completedAttachments.set(uploadItem.id, attachment);
        const orderedCompleted = prepared
          .map((preparedEntry) => completedAttachments.get(preparedEntry.item.id))
          .filter((item): item is ComposerAttachmentRecord => !!item);
        const completedPaths = new Set(orderedCompleted.map((item) => item.path));
        if (uploadAttachmentDraftKey) {
          appendStoredComposerAttachment(uploadAttachmentDraftKey, attachment);
          const stored = parseStoredComposerAttachments(safeSessionStorageGetItem(uploadAttachmentDraftKey));
          const next = renumberAttachments([
            ...stored.filter((item) => !completedPaths.has(item.path)),
            ...orderedCompleted,
          ]);
          // Unbounded: the default draft cap would truncate this JSON.
          safeSessionStorageSetItem(uploadAttachmentDraftKey, JSON.stringify(next), Number.MAX_SAFE_INTEGER);
          if (mountedRef.current && attachmentDraftKeyRef.current === uploadAttachmentDraftKey) {
            setAttachments(next);
          }
        } else {
          setAttachments((prev) => renumberAttachments([
            ...prev.filter((item) => !completedPaths.has(item.path)),
            ...orderedCompleted,
          ]));
        }
        // Keep the path on the transient row as a second invariant: a render
        // that observes `done` can never be mistaken for a sendable upload
        // without a resolved daemon path.
        updateComposerUploadProgress(uploadKey, uploadItem.id, 100);
        updateComposerUploadItem(uploadKey, uploadItem.id, { status: 'done', attachmentPath: daemonPath });
        void releaseSharedFilesForFiles([effectiveFile]);
        settledUploadIds.push(uploadItem.id);
        return attachment;
      } catch (err) {
        if (abortController.signal.aborted) {
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
          void releaseSharedFilesForFiles([effectiveFile]);
          composerUploadClientIds.delete(uploadItem.id);
          removeComposerUploadItems(uploadKey, [uploadItem.id]);
          settledUploadIds.push(uploadItem.id);
          return null;
        }
        console.error('[upload] failed', { phase: phase ?? 'transport' });
        const body = err instanceof Error ? err.message : String(err);
        let errorMessage: string;
        let retryable = true;
        if ((err instanceof Error && err.name === 'NotReadableError') || body.includes('NotReadableError')) {
          errorMessage = t('upload.file_unreadable_reselect');
          retryable = false;
          persistAbortController.abort();
          if (!fromPersistedStore) {
            void deletePendingUpload(clientUploadId);
          }
        } else if (err instanceof DirectFileTransferFailure && err.code === 'relay_size_limit') {
          errorMessage = t('upload.direct_required_large', { max: MAX_UPLOAD_SIZE_MB });
          retryable = false;
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
        } else if (
          (err instanceof DirectFileTransferFailure
            && err.code === DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY)
          || isInsufficientCapacityError(body)
        ) {
          errorMessage = t('upload.insufficient_capacity');
        } else if (body.includes('daemon_offline')) {
          errorMessage = t('upload.daemon_offline');
        } else if (isHttpFileRelayDisabledError(err)) {
          errorMessage = t('upload.http_file_relay_disabled');
          retryable = false;
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
        } else if (body.includes('file_too_large')) {
          errorMessage = t('upload.file_too_large', { max: MAX_UPLOAD_SIZE_MB });
          retryable = false;
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
        } else {
          errorMessage = t('upload.upload_failed');
        }
        if (isStrictCaptureUpload) {
          retryable = false;
          persistAbortController.abort();
          void deletePendingUpload(clientUploadId);
          settledUploadIds.push(uploadItem.id);
        }
        updateComposerUploadItem(uploadKey, uploadItem.id, { status: 'error', retryable, waitingForConnection: false });
        if (!retryable) {
          void releaseSharedFilesForFiles([effectiveFile]);
        }
        updateComposerUploadSnapshot(uploadKey, { error: errorMessage });
        setTimeout(() => updateComposerUploadSnapshot(uploadKey, { error: null }), 5000);
        if (
          retryable
          && getComposerUploadWakeEpoch() !== attemptStartEpoch
          && connectedRef.current
          && !isUploadEnvironmentSuspended()
          && autoRetryCount < MAX_COMPOSER_AUTO_RETRIES
        ) {
          queueMicrotask(() => {
            if (mountedRef.current) autoRetryFailedUploadsRef.current();
          });
        }
        return null;
      } finally {
        options?.signal?.removeEventListener('abort', onExternalAbort);
        abortController.signal.removeEventListener('abort', onUploadAbortForPersist);
        composerUploadAbortControllers.delete(uploadItem.id);
        recoveredPendingUploadIds.delete(clientUploadId);
      }
    }));

    const successfulAttachments = uploadedAttachments.filter((entry): entry is ComposerAttachmentRecord => !!entry);
    // Successful/canceled rows are transient.  Failed rows deliberately stay
    // visible with a retry action: removing every row here made a 99%-phase
    // failure disappear immediately and look like a silent success/failure.
    removeComposerUploadItems(uploadKey, settledUploadIds);
    for (const id of settledUploadIds) {
      composerUploadRetryFiles.delete(id);
      composerUploadClientIds.delete(id);
    }
    return options?.requireAll
      ? successfulAttachments.length === prepared.length
      : successfulAttachments.length > 0;
  }, [activeSession?.name, activeSessionIncognito, attachmentDraftKey, attachmentPreviewAccountResolved, attachmentPreviewAccountUserId, composerUploadKey, matchedExternalRelayOrigin, serverId, t, ws]);

  const uploadAttachmentFiles = useCallback(async (
    files: readonly File[],
    options?: {
      preferRelay?: boolean;
      requireAll?: boolean;
      signal?: AbortSignal;
      accountUserId?: string | null;
      onProgress?: (loaded: number, total: number) => void;
    },
  ): Promise<boolean> => (
    startComposerUploads(
      files.map((file) => ({ file, ...(options?.preferRelay ? { preferRelay: true } : {}) })),
      [],
      (options?.requireAll || options?.signal || options?.accountUserId || options?.onProgress)
        ? {
            ...(options.requireAll ? { requireAll: true } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.accountUserId ? { accountUserId: options.accountUserId } : {}),
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          }
        : undefined,
    )
  ), [startComposerUploads]);
  const uploadAttachmentFilesRef = useRef(uploadAttachmentFiles);
  uploadAttachmentFilesRef.current = uploadAttachmentFiles;


  const handleCancelUpload = useCallback((item: ComposerUploadItem) => {
    const clientUploadId = composerUploadClientIds.get(item.id);
    if (clientUploadId) {
      recoveredPendingUploadIds.delete(clientUploadId);
      void deletePendingUpload(clientUploadId);
      composerUploadClientIds.delete(item.id);
    }
    const controller = composerUploadAbortControllers.get(item.id);
    if (controller) {
      controller.abort();
    }
    if (item.waitingForConnection || !controller) {
      const fileToRelease = composerUploadRetryFiles.get(item.id);
      composerUploadRetryFiles.delete(item.id);
      if (fileToRelease) void releaseSharedFilesForFiles([fileToRelease]);
      composerUploadAbortControllers.delete(item.id);
      removeComposerUploadItems(composerUploadKey, [item.id]);
    }
  }, [composerUploadKey]);

  const handleRetryUpload = useCallback((item: ComposerUploadItem) => {
    const file = composerUploadRetryFiles.get(item.id);
    if (!file) return;
    const clientUploadId = composerUploadClientIds.get(item.id);
    void startComposerUploads([{
      file,
      clientUploadId,
      fromPersistedStore: true,
      ...(item.preferRelay ? { preferRelay: true } : {}),
    }], [item.id]);
  }, [startComposerUploads]);

  const handleDismissFailedUpload = useCallback((item: ComposerUploadItem) => {
    const clientUploadId = composerUploadClientIds.get(item.id);
    if (clientUploadId) {
      recoveredPendingUploadIds.delete(clientUploadId);
      void deletePendingUpload(clientUploadId);
      composerUploadClientIds.delete(item.id);
    }
    const fileToRelease = composerUploadRetryFiles.get(item.id);
    composerUploadRetryFiles.delete(item.id);
    if (fileToRelease) void releaseSharedFilesForFiles([fileToRelease]);
    removeComposerUploadItems(composerUploadKey, [item.id]);
  }, [composerUploadKey]);

  const autoRetryFailedUploads = useCallback((waitingOnly = false) => {
    if (!connected || ws?.connected === false || isUploadEnvironmentSuspended()) return;
    const scope: UploadScope = { userId: getFileRelayUser(), serverId: serverId ?? null, sessionName: activeSession?.name ?? null };
    const wakeEpoch = getComposerUploadWakeEpoch();
    const snapshot = getComposerUploadSnapshot(composerUploadKey);
    const candidates = snapshot.uploads.filter((item) => {
      if (!matchesUploadScope(item.scope, scope) || !composerUploadRetryFiles.has(item.id)) return false;
      if (item.status === 'uploading' && item.waitingForConnection) return true;
      if (waitingOnly) return false;
      return item.status === 'error'
        && item.retryable !== false
        && item.lastAutoRetryEpoch !== wakeEpoch
        && (item.autoRetryCount ?? 0) < MAX_COMPOSER_AUTO_RETRIES;
    });
    if (candidates.length === 0) return;
    const entries: Array<{
      file: File;
      clientUploadId?: string;
      fromPersistedStore?: boolean;
      autoRetryEpoch?: string;
      autoRetryCount?: number;
      preferRelay?: boolean;
    }> = [];
    const replaceIds: string[] = [];
    for (const item of candidates) {
      const file = composerUploadRetryFiles.get(item.id);
      if (!file) continue;
      const clientUploadId = composerUploadClientIds.get(item.id);
      replaceIds.push(item.id);
      entries.push({
        file,
        clientUploadId,
        fromPersistedStore: true,
        ...(item.preferRelay ? { preferRelay: true } : {}),
        ...(item.status === 'error'
          ? { autoRetryEpoch: wakeEpoch, autoRetryCount: (item.autoRetryCount ?? 0) + 1 }
          : {}),
      });
    }
    void startComposerUploads(entries, replaceIds);
  }, [activeSession?.name, composerUploadKey, connected, serverId, startComposerUploads, ws]);

  const autoRetryFailedUploadsRef = useRef(autoRetryFailedUploads);
  autoRetryFailedUploadsRef.current = autoRetryFailedUploads;
  const startComposerUploadsRef = useRef(startComposerUploads);
  startComposerUploadsRef.current = startComposerUploads;
  const prevConnectedForUploadRetryRef = useRef(connected);

  useEffect(() => {
    const wasConnected = prevConnectedForUploadRetryRef.current;
    prevConnectedForUploadRetryRef.current = connected;
    if (!wasConnected && connected) {
      composerUploadConnectEpoch += 1;
    }
    if (!connected) return;
    autoRetryFailedUploadsRef.current(wasConnected);
    const onWake = () => autoRetryFailedUploadsRef.current(false);
    const unsubscribeNativeResume = subscribeToNativeUploadResume(() => {
      // The native resume handler may replace a stale WebSocket in this turn.
      queueMicrotask(() => {
        if (mountedRef.current) autoRetryFailedUploadsRef.current(true);
      });
    });
    const onOnline = () => {
      composerUploadOnlineEpoch += 1;
      autoRetryFailedUploadsRef.current(false);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onWake);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWake);
      window.addEventListener('pageshow', onWake);
      window.addEventListener('online', onOnline);
    }
    return () => {
      unsubscribeNativeResume();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onWake);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWake);
        window.removeEventListener('pageshow', onWake);
        window.removeEventListener('online', onOnline);
      }
    };
  }, [composerUploadKey, connected, currentRelayUserId, serverId]);

  useEffect(() => {
    if (!serverId || !composerUploadKey || activeSessionIncognito) return;
    if (attachmentDraftKey && hydratedAttachmentDraftKey !== attachmentDraftKey) return;
    let canceled = false;
    void listPendingUploadsForKey(composerUploadKey, serverId).then((entries) => {
      if (canceled || entries.length === 0) return;
      const snapshot = getComposerUploadSnapshot(composerUploadKey);
      const activeClientIds = new Set(
        snapshot.uploads
          .map((item) => composerUploadClientIds.get(item.id))
          .filter((id): id is string => !!id),
      );
      const pending = entries.filter(({ meta }) => {
        if (activeClientIds.has(meta.clientUploadId)) return false;
        if (recoveredPendingUploadIds.has(meta.clientUploadId)) return false;
        recoveredPendingUploadIds.add(meta.clientUploadId);
        return true;
      });
      if (pending.length === 0) return;
      void startComposerUploadsRef.current(
        pending.map(({ meta, file }) => ({
          file,
          clientUploadId: meta.clientUploadId,
          fromPersistedStore: true,
          ...(meta.preferRelay ? { preferRelay: true } : {}),
        })),
      );
    });
    return () => {
      canceled = true;
    };
  }, [activeSessionIncognito, attachmentDraftKey, composerUploadKey, connected, hydratedAttachmentDraftKey, serverId]);

  const handleRemoveAttachment = useCallback(async (attachment: ComposerAttachmentRecord) => {
    closeQuickSuggestions();
    const attachmentKey = attachment.id ?? attachment.path;
    if (deletingAttachmentKeys.has(attachmentKey)) return;
    const inferredId = attachment.id ?? attachment.path.split(/[\\/]/).pop();
    setDeletingAttachmentKeys((current) => new Set(current).add(attachmentKey));
    try {
      if (inferredId && (attachment.serverId || serverId)) {
        const externalRelayOrigin = matchedExternalRelayOrigin;
        if (isShareScopedSession && activeSession?.name) {
          if (externalRelayOrigin) {
            await deleteAttachment(attachment.serverId || serverId!, inferredId, activeSession.name, { externalRelayOrigin });
          } else {
            await deleteAttachment(attachment.serverId || serverId!, inferredId, activeSession.name);
          }
        } else if (externalRelayOrigin) {
          await deleteAttachment(attachment.serverId || serverId!, inferredId, undefined, { externalRelayOrigin });
        } else {
          await deleteAttachment(attachment.serverId || serverId!, inferredId);
        }
      }
      setAttachments((current) => renumberAttachments(current.filter((entry) => entry !== attachment)));
      if (attachmentPreviewAccountResolved) {
        forgetAttachmentPreview(attachment.path, undefined, {
          externalRelayOrigin: matchedExternalRelayOrigin,
          ...(attachmentPreviewAccountUserId !== undefined ? { accountUserId: attachmentPreviewAccountUserId } : {}),
          serverId: attachment.serverId || serverId || null,
          sessionName: activeSession?.name ?? null,
        });
      }
    } catch (error) {
      console.error('[upload] delete failed:', error);
      updateComposerUploadSnapshot(composerUploadKey, { error: t('upload.delete_failed') });
      setTimeout(() => updateComposerUploadSnapshot(composerUploadKey, { error: null }), 5000);
    } finally {
      setDeletingAttachmentKeys((current) => {
        const next = new Set(current);
        next.delete(attachmentKey);
        return next;
      });
    }
  }, [activeSession?.name, attachmentPreviewAccountResolved, attachmentPreviewAccountUserId, closeQuickSuggestions, composerUploadKey, deletingAttachmentKeys, isShareScopedSession, matchedExternalRelayOrigin, serverId, t]);

  // Voice notepad, after review. A short transcript is one ordinary message
  // through the same send path as dictation. A long one is uploaded as a
  // Markdown file through the same attachment flow a long paste takes, and
  // the message carries the instruction plus the file's reference -- exactly
  // what attaching the file by hand and typing the instruction would send.
  //
  // An uploaded transcript is the notepad's, not the composer's: a retry of
  // the same transcript reuses it, an edited or now-short transcript removes
  // it first, and closing the overlay without sending removes it -- so it can
  // never ride along with some later message.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const notepadUploadRef = useRef<{ transcript: string; fileName: string } | null>(null);
  const abandonedNotepadUploadsRef = useRef(new Set<string>());
  const pendingNotepadAttachmentSendRef = useRef<PendingNotepadAttachmentSend | null>(null);
  const [notepadAttachmentSendTick, setNotepadAttachmentSendTick] = useState(0);

  const sendVoiceNotepadMessage = useCallback((text: string, onAccepted: () => void): VoiceNotepadSendOutcome => {
    const accepted = () => {
      // The composer, uploaded transcript included, has just been cleared.
      notepadUploadRef.current = null;
      onAccepted();
    };
    const outcome = requestSend(buildSendPayload({ textOverride: text }), {
      clearComposer: true,
      retainOnRejection: true,
      onConfirmedAccepted: () => {
        accepted();
        setVoiceOpen(false);
      },
    });
    if (outcome === 'accepted') accepted();
    return outcome;
  }, [buildSendPayload, requestSend]);

  /** Send once the composer's attachments are what the message needs. */
  const sendVoiceNotepadWhenReady = useCallback((
    ready: (attachments: readonly ComposerAttachmentRecord[]) => boolean,
    text: string,
    onAccepted: () => void,
  ): Promise<VoiceNotepadSendOutcome> => new Promise((resolve) => {
    const previous = pendingNotepadAttachmentSendRef.current;
    if (previous) {
      clearTimeout(previous.timer);
      previous.resolve('rejected');
    }
    const pending: PendingNotepadAttachmentSend = {
      ready,
      text,
      onAccepted,
      resolve,
      timer: setTimeout(() => {
        if (pendingNotepadAttachmentSendRef.current !== pending) return;
        pendingNotepadAttachmentSendRef.current = null;
        resolve('rejected');
      }, NOTEPAD_ATTACHMENT_SEND_TIMEOUT_MS),
    };
    pendingNotepadAttachmentSendRef.current = pending;
    setNotepadAttachmentSendTick((tick) => tick + 1);
  }), []);

  const handleVoiceNotepadSend = useCallback(async (
    request: VoiceNotepadSendRequest,
  ): Promise<VoiceNotepadSendOutcome> => {
    const transcript = request.transcript.trim();
    if (!transcript) return 'rejected';
    const attachAsFile = !isShellLike && needsNotepadTranscriptAttachment(transcript);
    if (attachAsFile && !serverId) {
      showSendWarning(t('upload.long_text_requires_attachment'));
      return 'rejected';
    }
    const previous = notepadUploadRef.current;
    const reuse = !!previous && attachAsFile && previous.transcript === transcript
      && attachmentsRef.current.some((attachment) => attachment.name === previous.fileName);
    let staleFileName: string | null = null;
    if (previous && !reuse) {
      notepadUploadRef.current = null;
      staleFileName = previous.fileName;
      const stale = attachmentsRef.current.find((attachment) => attachment.name === previous.fileName);
      if (stale) await handleRemoveAttachment(stale);
      else abandonedNotepadUploadsRef.current.add(previous.fileName);
    }
    const withoutStale = (list: readonly ComposerAttachmentRecord[]) => (
      !staleFileName || !list.some((attachment) => attachment.name === staleFileName)
    );
    if (!attachAsFile) {
      return sendVoiceNotepadWhenReady(
        withoutStale,
        buildNotepadInlineMessage(request.instruction, t('voice.notepad_transcript_label'), transcript),
        request.onAccepted,
      );
    }
    let fileName: string;
    if (reuse && previous) {
      fileName = previous.fileName;
    } else {
      fileName = buildNotepadTranscriptFileName();
      const uploaded = await uploadAttachmentFiles([
        new File([transcript], fileName, { type: 'text/markdown' }),
      ]);
      if (!uploaded) return 'rejected';
      notepadUploadRef.current = { transcript, fileName };
    }
    const reference = t('voice.notepad_transcript_attached', { name: fileName });
    const instruction = request.instruction.trim();
    return sendVoiceNotepadWhenReady(
      (list) => withoutStale(list) && list.some((attachment) => attachment.name === fileName),
      instruction ? `${instruction}\n\n${reference}` : reference,
      request.onAccepted,
    );
  }, [handleRemoveAttachment, isShellLike, sendVoiceNotepadWhenReady, serverId, showSendWarning, t, uploadAttachmentFiles]);

  // Attachment changes land on later renders: send a waiting notepad once
  // the composer is ready for it, and remove abandoned notepad uploads.
  useEffect(() => {
    const pending = pendingNotepadAttachmentSendRef.current;
    if (pending && pending.ready(attachments)) {
      pendingNotepadAttachmentSendRef.current = null;
      clearTimeout(pending.timer);
      pending.resolve(sendVoiceNotepadMessage(pending.text, pending.onAccepted));
    }
    const abandoned = abandonedNotepadUploadsRef.current;
    if (abandoned.size === 0) return;
    for (const attachment of attachments) {
      if (!abandoned.has(attachment.name)) continue;
      abandoned.delete(attachment.name);
      void handleRemoveAttachment(attachment);
    }
  }, [attachments, handleRemoveAttachment, notepadAttachmentSendTick, sendVoiceNotepadMessage]);

  // Closed without sending: the notepad stays as a local draft, and its
  // uploaded transcript leaves the composer. A send already under way keeps
  // its file.
  useEffect(() => {
    if (voiceOpen) return;
    const upload = notepadUploadRef.current;
    if (!upload || pendingNotepadAttachmentSendRef.current) return;
    notepadUploadRef.current = null;
    abandonedNotepadUploadsRef.current.add(upload.fileName);
    setNotepadAttachmentSendTick((tick) => tick + 1);
  }, [voiceOpen]);

  useEffect(() => () => {
    const pending = pendingNotepadAttachmentSendRef.current;
    if (!pending) return;
    pendingNotepadAttachmentSendRef.current = null;
    clearTimeout(pending.timer);
    pending.resolve('rejected');
  }, []);

  const handleFileUpload = useCallback(async (
    files: FileList | null,
    options?: { preferRelay?: boolean },
  ) => {
    if (!files || files.length === 0) return;
    closeQuickSuggestions();
    await uploadAttachmentFiles(Array.from(files), options);
  }, [closeQuickSuggestions, uploadAttachmentFiles]);

  const requestOrUploadFiles = useCallback((files: FileList | File[] | null, source: 'paste' | 'drop') => {
    if (!files || files.length === 0 || inputDisabled) return;
    // Snapshot FileList synchronously before clipboard/DataTransfer clears after event dispatch.
    const snapshot = Array.from(files);
    closeQuickSuggestions();
    const liveR2Available = isServerR2RelayEnabled();
    const liveUserId = getFileRelayUser();
    const liveScope: UploadScope = {
      userId: liveUserId,
      serverId: serverId ?? null,
      sessionName: activeSession?.name ?? null,
    };
    const liveDefaultTransport = liveR2Available && serverId
      ? readServerDefaultUploadTransport(liveUserId, serverId)
      : null;
    if (liveR2Available && serverId) {
      if (liveDefaultTransport === FILE_RELAY_MODE.DIRECT) {
        void uploadAttachmentFiles(snapshot);
        return;
      }
      if (liveDefaultTransport === FILE_RELAY_MODE.R2) {
        void uploadAttachmentFiles(snapshot, { preferRelay: true });
        return;
      }
      const prev = pendingUploadChoiceRef.current;
      const sameScopePrev = prev && matchesUploadScope(prev.scope, liveScope) ? prev : null;
      if (!sameScopePrev) setRememberUploadDefault(false);
      const next: PendingUploadChoice = {
        files: sameScopePrev ? [...sameScopePrev.files, ...snapshot] : snapshot,
        source,
        scope: liveScope,
      };
      pendingUploadChoiceRef.current = next;
      setPendingUploadChoice(next);
      return;
    }
    void uploadAttachmentFiles(snapshot);
  }, [activeSession?.name, closeQuickSuggestions, inputDisabled, serverId, uploadAttachmentFiles]);
  const requestOrUploadFilesRef = useRef(requestOrUploadFiles);
  requestOrUploadFilesRef.current = requestOrUploadFiles;

  const appendSharedTextToComposer = useCallback((sharedText: string) => {
    if (!divRef.current) return;
    const currentText = readComposerElementText(divRef.current);
    const nextText = currentText.trim().length === 0
      ? sharedText
      : `${currentText}${currentText.endsWith('\n') || currentText.endsWith(' ') ? '' : '\n'}${sharedText}`;
    quickPhraseInputSuppressRef.current = true;
    writeComposerManualText(divRef.current, nextText);
    setHasText(!!nextText.trim());
    publishComposerText(nextText);
    if (draftKey) safeSessionStorageSetItem(draftKey, nextText);
    divRef.current.dispatchEvent(new Event('input', { bubbles: true }));
  }, [draftKey, publishComposerText]);

  const appendSharedAttachmentsToComposer = useCallback((records: readonly ComposerAttachmentRecord[]) => {
    if (records.length === 0) return;
    setAttachments((prev) => renumberAttachments([
      ...prev.filter((item) => !records.some((next) => next.path === item.path)),
      ...records,
    ]));
  }, []);

  usePcCaptureUploadConsumer({
    pendingSharedUpload,
    onPendingSharedUploadConsumed,
    activeSessionName: activeSession?.name ?? null,
    serverId,
    externalRelayOrigin: matchedExternalRelayOrigin,
    accountUserId: matchedExternalRelayOrigin ? null : (matchedWs?.getExplicitAccountUserId?.() ?? null),
    uiLocale: i18n?.resolvedLanguage ?? i18n?.language,
    composerUploadKey,
    attachmentDraftKey: attachmentDraftKey ?? null,
    hydratedAttachmentDraftKey: hydratedAttachmentDraftKey ?? null,
    inputDisabled,
    isShellLike,
    ws: matchedWs,
    divRef,
    uploadAttachmentFiles,
    appendTextToComposer: appendSharedTextToComposer,
    appendAttachmentsToComposer: appendSharedAttachmentsToComposer,
    focusComposer: () => focusComposerForTyping({ moveCursorToEnd: true }),
    closeQuickSuggestions,
    makeCommandId,
    onSend,
    onSendFailed,
  });

  const handleFileDragEnter = useCallback((e: DragEvent) => {
    if (inputDisabled || !dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = serverId ? 'copy' : 'none';
    setFileDragActive(true);
  }, [inputDisabled, serverId]);

  const handleFileDragOver = useCallback((e: DragEvent) => {
    if (inputDisabled || !dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = serverId ? 'copy' : 'none';
    setFileDragActive(true);
  }, [inputDisabled, serverId]);

  const handleFileDragLeave = useCallback((e: DragEvent) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const current = e.currentTarget as Node | null;
    const related = e.relatedTarget as Node | null;
    if (current && related && current.contains(related)) return;
    setFileDragActive(false);
  }, []);

  const handleFileDrop = useCallback((e: DragEvent) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setFileDragActive(false);
    if (inputDisabled) return;
    requestOrUploadFiles(e.dataTransfer?.files ?? null, 'drop');
  }, [inputDisabled, requestOrUploadFiles]);

  useEffect(() => {
    const target = fileDropTargetRef?.current;
    if (!target) return;
    target.addEventListener('dragenter', handleFileDragEnter, true);
    target.addEventListener('dragover', handleFileDragOver, true);
    target.addEventListener('dragleave', handleFileDragLeave, true);
    target.addEventListener('drop', handleFileDrop, true);
    return () => {
      target.removeEventListener('dragenter', handleFileDragEnter, true);
      target.removeEventListener('dragover', handleFileDragOver, true);
      target.removeEventListener('dragleave', handleFileDragLeave, true);
      target.removeEventListener('drop', handleFileDrop, true);
    };
  }, [fileDropTargetRef, handleFileDragEnter, handleFileDragLeave, handleFileDragOver, handleFileDrop]);

  const syncInlineMachinePicker = (
    text: string,
    allowTrigger: boolean,
    fullText?: string,
    caretEnd?: number,
  ) => {
    const machineTrigger = allowTrigger ? matchInlineMachineTrigger(text) : null;
    if (machineTrigger !== null) {
      if (
        activeInlineMachinePrefixRef.current !== null
        && stripInlineMachineTrigger(text) !== activeInlineMachinePrefixRef.current
      ) {
        invalidateInlineMachineIntent();
      }
      const end = caretEnd ?? text.length;
      const symbolStart = Math.max(0, end - machineTrigger.length - 1);
      setInlineTriggerRange({
        owner: 'machine',
        kind: 'machine',
        start: symbolStart,
        symbolStart,
        end,
        textSnapshot: fullText ?? text,
      });
      setMachineQuery(machineTrigger);
      setMachineHighlightIdx(0);
      setMachinePickerOpen(true);
    } else if (machinePickerOpenRef.current || activeInlineMachinePrefixRef.current !== null) {
      clearInlineTriggerRange('machine');
      dismissInlineMachinePicker();
    }
  };

  const captureComposerPasteOwner = () => ({
    epoch: composerPasteEpochRef.current,
    ownerKey: composerPasteOwnerKeyRef.current,
    userId: getFileRelayUser(),
    serverId: composerPasteServerIdRef.current,
    sessionName: composerPasteSessionNameRef.current,
    draftScope: composerDraftScopeRef.current,
    incognito: activeSessionIncognitoRef.current,
  });

  const isCurrentComposerPasteOwner = (captured: ReturnType<typeof captureComposerPasteOwner>): boolean => {
    if (!mountedRef.current || inputDisabledRef.current) return false;
    if (composerPasteEpochRef.current !== captured.epoch) return false;
    if (composerPasteOwnerKeyRef.current !== captured.ownerKey) return false;
    if (getFileRelayUser() !== captured.userId) return false;
    if (composerPasteServerIdRef.current !== captured.serverId) return false;
    if (composerPasteSessionNameRef.current !== captured.sessionName) return false;
    if (composerDraftScopeRef.current !== captured.draftScope) return false;
    if (activeSessionIncognitoRef.current !== captured.incognito) return false;
    return true;
  };

  const insertPastedText = (
    rawText: string,
    options?: { requireFocusedForExecCommand?: boolean },
  ) => {
    if (!rawText) return;
    const text = convertRemoteDesktopCitationsToComposerReferences(rawText);
    if (text.length > INLINE_PASTE_TEXT_CHAR_LIMIT && !isShellLike) {
      if (machinePickerOpenRef.current || activeInlineMachinePrefixRef.current !== null) {
        dismissInlineMachinePicker();
      }
      if (!serverId) {
        showSendWarning(t('upload.long_text_requires_attachment'));
        return;
      }
      const pasteOwner = captureComposerPasteOwner();
      const fileName = buildPastedTextFileName();
      const textFile = new File([text], fileName, { type: 'text/plain' });
      void (async () => {
        const uploaded = await uploadAttachmentFilesRef.current([textFile]);
        if (uploaded && isCurrentComposerPasteOwner(pasteOwner)) {
          showSendWarningRef.current(tRef.current('upload.long_text_attached', { name: fileName }));
          focusComposerForTypingRef.current();
        }
      })();
      return;
    }
    // `execCommand('insertText')` fires a native `input` event; flag it so
    // paste never opens the inline `;` alias picker or a closed `^` machine
    // picker. Only when `^` is already open outside IME composition and the
    // pasted text is a single-token machine query fragment do we trim outer
    // whitespace and allow `^` trigger updates; multi-word/multi-line prose,
    // converted citations, and embedded `^` text keep raw bytes and dismiss.
    const wasMachinePickerOpen = machinePickerOpenRef.current;
    const trimmedPaste = text.trim();
    const allowMachineTriggerPaste = (
      wasMachinePickerOpen
      && !imeComposingRef.current
      && isInlineMachineQueryPaste(trimmedPaste)
    );
    const effectivePasteText = allowMachineTriggerPaste ? trimmedPaste : text;
    if (!allowMachineTriggerPaste) {
      dismissInlineMachinePicker();
      machinePasteSuppressRef.current = true;
    } else {
      machinePasteSuppressRef.current = false;
    }
    aliasPasteSuppressRef.current = true;
    clearInlineTriggerRange('server');
    clearButtonPickerSelection('server');
    setServerPickerOpen(false);
    setServerQuery('');
    serverPasteSuppressRef.current = true;
    cloudDocPasteSuppressRef.current = true;
    quickPhraseInputSuppressRef.current = true;
    let inserted = false;
    const canExecInsert = !options?.requireFocusedForExecCommand || (!!divRef.current && (
      document.activeElement === divRef.current
      || divRef.current.contains(document.activeElement)
    ));
    if (canExecInsert) {
      try {
        inserted = document.execCommand('insertText', false, effectivePasteText);
      } catch {
        inserted = false;
      }
    }
    if (!inserted && divRef.current) {
      const current = readComposerElementText(divRef.current, { preserveEditingLines: true });
      const isServerStageOpen = atPickerOpenRef.current && atPickerStageRef.current === 'servers';
      let next: string;
      let nextCaret: number;
      let syncServerStage = false;
      if (isServerStageOpen) {
        const liveSel = getComposerSelectionOffsets(divRef.current);
        const trackedAt = inlineTriggerRangeRef.current?.owner === 'at' ? inlineTriggerRangeRef.current : null;
        const activeAt = activeButtonTriggerRef.current?.kind === 'at' ? activeButtonTriggerRef.current : null;
        let sel: { start: number; end: number } | null = null;
        if (liveSel) {
          sel = {
            start: Math.max(0, Math.min(liveSel.start, current.length)),
            end: Math.max(0, Math.min(liveSel.end, current.length)),
          };
          if (sel.end < sel.start) sel = { start: sel.end, end: sel.start };
        } else if (trackedAt && trackedAt.textSnapshot === current) {
          const pos = Math.max(0, Math.min(trackedAt.end, current.length));
          sel = { start: pos, end: pos };
        } else if (activeAt && activeAt.textSnapshot === current) {
          const pos = Math.max(0, Math.min(activeAt.start + activeAt.insertedText.length, current.length));
          sel = { start: pos, end: pos };
        }
        if (sel) {
          next = `${current.slice(0, sel.start)}${effectivePasteText}${current.slice(sel.end)}`;
          nextCaret = sel.start + effectivePasteText.length;
          syncServerStage = true;
        } else {
          // Snapshot is stale and no live selection is available: keep pasted
          // text intact and close the server picker rather than guessing a suffix.
          next = current + effectivePasteText;
          nextCaret = next.length;
          activeButtonTriggerRef.current = null;
          clearInlineTriggerRange('at');
          setAtPickerOpen(false);
          handleAtPickerStageChange('choose');
          setAtQuery('');
        }
      } else {
        next = current + effectivePasteText;
        nextCaret = next.length;
      }
      writeComposerManualText(divRef.current, next);
      publishComposerText(next);
      syncHistoryEditOrDraft(
        next,
        getNavigableHistory(quickData.data, activeSessionIncognito ? undefined : activeSession?.name),
      );
      try {
        setComposerCaretOffset(divRef.current, nextCaret);
      } catch { /* jsdom lacks Selection API */ }
      syncInlineMachinePicker(next, allowMachineTriggerPaste);
      if (syncServerStage) {
        syncAtServerPickerAfterManualEdit(next, nextCaret);
      }
    }
    queueMicrotask(() => {
      quickPhraseInputSuppressRef.current = false;
      aliasPasteSuppressRef.current = false;
      serverPasteSuppressRef.current = false;
      machinePasteSuppressRef.current = false;
      cloudDocPasteSuppressRef.current = false;
    });
    if (inserted && divRef.current) {
      syncComposerTokenDom(divRef.current);
    }
    setHasText(!!(divRef.current ? readComposerElementText(divRef.current).trim() : ''));
    if (!inserted) syncMobileComposerMetrics();
  };
  const insertPastedTextRef = useRef(insertPastedText);
  insertPastedTextRef.current = insertPastedText;

  // Paste: upload files from clipboard, or insert plain text
  const handlePaste = (e: Event) => {
    const ce = e as ClipboardEvent;
    invalidateInlineVoiceIfPendingEdit();
    closeQuickSuggestions();
    const clipboard = ce.clipboardData;
    const files = clipboard?.files;
    const plainText = clipboard?.getData('text/plain') ?? '';
    const chatText = files?.length ? readChatClipboardText(clipboard?.getData('text/html') ?? '', plainText) : null;
    e.preventDefault();
    if (files?.length && chatText === null) {
      if (machinePickerOpenRef.current || activeInlineMachinePrefixRef.current !== null) {
        dismissInlineMachinePicker();
      }
      requestOrUploadFiles(files, 'paste');
      return;
    }
    insertPastedText(chatText ?? plainText);
  };

  const showClipboardErrorWarning = (reason: 'empty' | 'unavailable' | 'file_too_large') => {
    showSendWarningRef.current(
      tRef.current(
        reason === 'file_too_large'
          ? 'upload.file_too_large'
          : reason === 'empty'
            ? 'session.paste_empty'
            : 'session.paste_unavailable',
        reason === 'file_too_large' ? { max: 50 } : undefined,
      ),
    );
  };

  const applyClipboardPasteResult = (result: IosPasteOutcome) => {
    if (!result.ok) {
      showClipboardErrorWarning(result.reason);
      return;
    }
    if (result.kind === 'files') {
      if (machinePickerOpenRef.current || activeInlineMachinePrefixRef.current !== null) {
        dismissInlineMachinePicker();
      }
      requestOrUploadFilesRef.current(result.files, 'paste');
      return;
    }
    insertPastedTextRef.current(result.text, { requireFocusedForExecCommand: true });
  };

  const applyTerminalClipboardPasteResult = (result: IosPasteOutcome) => {
    if (!result.ok) {
      showClipboardErrorWarning(result.reason);
      return;
    }
    if (result.kind === 'files') {
      showSendWarningRef.current(tRef.current('session.paste_text_only'));
      return;
    }
    if (!result.text) return;
    const latestWs = wsRef.current;
    const latestSessionName = composerPasteSessionNameRef.current;
    if (!latestWs || !latestSessionName || inputDisabledRef.current) return;
    latestWs.sendInput(latestSessionName, result.text);
    onAfterActionRef.current?.();
  };

  const applyClipboardPasteResultRef = useRef(applyClipboardPasteResult);
  applyClipboardPasteResultRef.current = applyClipboardPasteResult;
  const applyTerminalClipboardPasteResultRef = useRef(applyTerminalClipboardPasteResult);
  applyTerminalClipboardPasteResultRef.current = applyTerminalClipboardPasteResult;

  const handleShortcut = (data: string) => {
    if (!matchedWs || !activeSession || inputDisabled) return;
    matchedWs.sendInput(activeSession.name, data);
    onAfterAction?.();
  };

  const resetConfirm = () => {
    setConfirm(null);
    setConfirmLevel(0);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
  };

  const startConfirm = (action: MenuAction, level = 1) => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    setConfirm(action);
    setConfirmLevel(level);
    confirmTimerRef.current = setTimeout(resetConfirm, 3000);
  };

  const handleMenuAction = (action: MenuAction) => {
    if (!matchedWs || !activeSession) return;
    const isSub = !!onSubStop;
    const isStop = action === 'stop';

    if (isSub) {
      if (isStop && stopBlockedByPinned) {
        onErrorToast?.(t('session.unpin_to_stop'));
        setMenuOpen(false); resetConfirm(); onAfterAction?.();
        return;
      }
      // Sub-session stop: 2-level (warn → execute), restart/new: 1-click
      if (confirm !== action) { startConfirm(action, 1); return; }
      if (action === 'stop') {
        onSubStop();
      } else if (action === 'restart') {
        onSubRestart ? onSubRestart() : matchedWs.sendSessionCommand('restart', { project: activeSession.project });
      } else {
        onSubNew ? onSubNew() : matchedWs.sendSessionCommand('restart', { project: activeSession.project, fresh: true });
      }
      setMenuOpen(false); resetConfirm(); onAfterAction?.();
      return;
    }

    // Main session
    if (isStop) {
      if (stopBlockedByPinned) {
        onErrorToast?.(t('session.unpin_to_stop'));
        setMenuOpen(false); resetConfirm(); onAfterAction?.();
        return;
      }
      // Main session stop: 3-click inline escalation (warn → danger → execute)
      if (confirm !== action) { startConfirm(action, 1); return; }
      if (confirmLevel < 2) { startConfirm(action, 2); return; }
      onStopProject
        ? onStopProject(activeSession.project)
        : matchedWs.sendSessionCommand('stop', { project: activeSession.project });
      requestActiveTimelineRefreshAfterUserAction();
    } else {
      // Main session restart/new: 2-click inline confirmation
      if (confirm !== action) { startConfirm(action, 1); return; }
      matchedWs.sendSessionCommand('restart', { project: activeSession.project, ...(action === 'new' ? { fresh: true } : {}) });
    }
    setMenuOpen(false); resetConfirm(); onAfterAction?.();
  };

  const dispatchModelSwitch = (nextModel: string): boolean => {
    if (!matchedWs || !activeSession || effectiveModelSwitchDisabled) return false;
    dispatchSessionModelSwitch({
      sendMessage: (text) => sendSessionMessage(text),
      setSubSessionModel: (sessionName, modelId, cwd) => matchedWs.subSessionSetModel(sessionName, modelId, cwd),
    }, {
      sessionName: activeSession.name,
      agentType: activeSession.agentType,
      model: nextModel,
      cwd: activeSession.projectDir,
      // Role labels do not define topology: a worker-role session may still be
      // a main process session. Only the real sub-session surface owns the
      // structured stop/restart model switch.
      subSession: !!onSubStop,
    });
    return true;
  };

  const handleModelSelect = (m: ModelChoice) => {
    if (!dispatchModelSwitch(m)) return;
    setModel(m);
    try { localStorage.setItem(MODEL_STORAGE_KEY, m); } catch { /* ignore */ }
    setModelOpen(false);
    onAfterAction?.();
  };

  const handleCodexModelSelect = (m: CodexModelChoice) => {
    if (!activeSession || !dispatchModelSwitch(m)) return;
    setCodexModel(m);
    saveCodexModelPreference(m, activeSession.name);
    setModelOpen(false);
    onAfterAction?.();
  };

  const handleQwenModelSelect = (m: QwenModelChoice) => {
    if (!dispatchModelSwitch(m)) return;
    setQwenModel(m);
    try { localStorage.setItem(QWEN_MODEL_STORAGE_KEY, m); } catch { /* ignore */ }
    setModelOpen(false);
    onAfterAction?.();
  };

  const handleGenericTransportModelSelect = (m: string) => {
    if (!dispatchModelSwitch(m)) return;
    if (activeSession?.agentType === AGY_SDK_PROVIDER_ID) {
      saveAgyModelPreference(m, activeSession.name);
    }
    setModelOpen(false);
    onAfterAction?.();
  };

  const toggleModelMenu = (options: { refreshDynamic?: boolean } = {}) => {
    setModelOpen((open) => {
      const next = !open;
      if (next && options.refreshDynamic) {
        dynamicTransportModels.refresh();
      }
      return next;
    });
  };

  const handleThinkingSelect = (level: TransportEffortLevel) => {
    if (!activeSession) return;
    setThinkingOpen(false);
    sendSessionMessage(`/thinking ${level}`);
    onAfterAction?.();
  };

  const isMobileLayout = typeof window !== 'undefined' && window.innerWidth <= 640;
  const isAndroid = isAndroidDevice();
  isAndroidRef.current = isAndroid;
  const mobileLayoutRef = useRef(isMobileLayout);
  mobileLayoutRef.current = isMobileLayout;
  const isTouchMobileDevice = isMobileDevice();
  const touchMobileDeviceRef = useRef(isTouchMobileDevice);
  touchMobileDeviceRef.current = isTouchMobileDevice;
  const [, setResponsiveLayoutTick] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncResponsiveLayout = () => {
      const currentWidth = window.innerWidth;
      const nextCompact = currentWidth <= 640;
      const nextTouchMobile = isMobileDevice();
      const root = divRef.current;
      const currentComposerWidth = root && (root.childNodes.length > 0 || (mobileComposerStyleRef.current?.verticalPadding ?? 0) === 0)
        ? root.clientWidth
        : responsiveComposerWidthRef.current;
      const widthChanged = currentWidth !== responsiveMetricsWidthRef.current
        || currentComposerWidth !== responsiveComposerWidthRef.current;
      responsiveMetricsWidthRef.current = currentWidth;
      responsiveComposerWidthRef.current = currentComposerWidth;
      if (nextCompact !== mobileLayoutRef.current || nextTouchMobile !== touchMobileDeviceRef.current) {
        mobileLayoutRef.current = nextCompact;
        touchMobileDeviceRef.current = nextTouchMobile;
        setResponsiveLayoutTick((tick) => tick + 1);
      }
      if (nextCompact && widthChanged) syncMobileComposerMetrics();
    };
    return subscribeDeviceLayoutChange(syncResponsiveLayout, { includeResize: true });
  }, [syncMobileComposerMetrics]);

  const [pcVoiceDevices, setPcVoiceDevices] = useState<PcAppVoiceInputDevice[]>([]);
  const [pcVoiceSelectedDevice, setPcVoiceSelectedDevice] = useState<string>('auto');
  const pcVoiceSelectedDeviceRef = useRef(pcVoiceSelectedDevice);
  pcVoiceSelectedDeviceRef.current = pcVoiceSelectedDevice;
  const pcVoiceMountedRef = useRef(true);
  useEffect(() => {
    pcVoiceMountedRef.current = true;
    return () => {
      pcVoiceMountedRef.current = false;
    };
  }, []);
  const showPcVoiceMicSelect = !isMobileLayout && !isTouchMobileDevice && pcAppInlineVoice && Boolean(getPcAppBridge()?.voice?.getInputDevices);
  const refreshPcVoiceInputDevices = useCallback(async () => {
    const voice = getPcAppBridge()?.voice;
    if (!voice?.getInputDevices || mobileLayoutRef.current || touchMobileDeviceRef.current || !isPcAppInlineVoiceSupported()) return;
    const readSelected = voice.getInputDevice ?? voice.getSelectedInputDevice;
    try {
      const [devices, selected] = await Promise.all([
        voice.getInputDevices(),
        readSelected ? readSelected() : Promise.resolve('auto'),
      ]);
      if (!pcVoiceMountedRef.current) return;
      if (Array.isArray(devices)) {
        setPcVoiceDevices(devices);
      }
      const normalized = typeof selected === 'string' && selected.trim() ? selected.trim() : 'auto';
      if (normalized !== pcVoiceSelectedDeviceRef.current) {
        if (Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'invalidateRemoteMicDeviceCache')) {
          (RemoteVoiceClient as { invalidateRemoteMicDeviceCache?: () => void }).invalidateRemoteMicDeviceCache?.();
        }
      }
      pcVoiceSelectedDeviceRef.current = normalized;
      setPcVoiceSelectedDevice(normalized);
    } catch {
      // Fail soft: keep desktop voice button working even if device enumeration fails.
    }
  }, []);
  const handlePcVoiceMicSelectChange = useCallback((nextRaw: string) => {
    const nextUid = nextRaw.trim() || 'auto';
    if (nextUid === pcVoiceSelectedDeviceRef.current) return;
    pcVoiceSelectedDeviceRef.current = nextUid;
    setPcVoiceSelectedDevice(nextUid);
    const voice = getPcAppBridge()?.voice;
    const writeSelected = voice?.setInputDevice ?? voice?.setSelectedInputDevice;
    const writePromise = writeSelected
      ? Promise.resolve(writeSelected(nextUid))
          .then((saved) => {
            if (pcVoiceMountedRef.current && typeof saved === 'string' && saved.trim()) {
              const normalized = saved.trim();
              pcVoiceSelectedDeviceRef.current = normalized;
              setPcVoiceSelectedDevice(normalized);
            }
          })
          .catch(() => {})
      : undefined;
    if (Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'invalidateRemoteMicDeviceCache')) {
      (RemoteVoiceClient as {
        invalidateRemoteMicDeviceCache?: (pendingWrite?: Promise<unknown>) => void;
      }).invalidateRemoteMicDeviceCache?.(writePromise);
    }
  }, []);
  useEffect(() => {
    if (!showPcVoiceMicSelect) return;
    void refreshPcVoiceInputDevices();
    if (typeof window === 'undefined') return;
    const onWindowFocus = () => {
      void refreshPcVoiceInputDevices();
    };
    window.addEventListener('focus', onWindowFocus);
    return () => window.removeEventListener('focus', onWindowFocus);
  }, [showPcVoiceMicSelect, refreshPcVoiceInputDevices]);
  const voiceAvailable = VoiceInput.isAvailable();
  const localPcRemoteDeviceId = typeof getLocalPcAppRemoteDeviceId === 'function'
    ? getLocalPcAppRemoteDeviceId()
    : null;
  const {
    remoteProviderOptions: desktopRemoteProviderOptions,
    activeRemotePrimaryId: desktopActiveRemotePrimaryId,
    activeRemotePrimaryMissing: desktopActiveRemotePrimaryMissing,
  } = resolveRemoteVoiceEngineOptions(remoteVoiceEngineState, localPcRemoteDeviceId);
  const desktopVoiceEngineValue = desktopActiveRemotePrimaryId
    ? `remote:${desktopActiveRemotePrimaryId}`
    : 'local';
  const desktopVoiceEngineValueRef = useRef(desktopVoiceEngineValue);
  desktopVoiceEngineValueRef.current = desktopVoiceEngineValue;
  const showDesktopVoiceEngineSelect = !isMobileLayout
    && voiceAvailable
    && (desktopRemoteProviderOptions.length > 0 || desktopActiveRemotePrimaryId !== null);
  const handleDesktopVoiceEngineChange = useCallback(async (nextRaw: string) => {
    const sw = inlineVoiceEngineSwitchRef.current;
    if (nextRaw === desktopVoiceEngineValueRef.current) return;
    const shouldRestart = inlineVoiceActiveRef.current || sw.active;
    const prevValue = desktopVoiceEngineValueRef.current;
    desktopVoiceEngineValueRef.current = nextRaw;
    const switchSeq = ++sw.seq;
    const targetDeviceId = nextRaw.startsWith('remote:') ? nextRaw.slice('remote:'.length) : null;
    const selectPromise = Object.prototype.hasOwnProperty.call(RemoteVoiceClient, 'selectPrimaryRemoteVoiceProvider')
      ? (() => {
          const selectFn = (RemoteVoiceClient as {
            selectPrimaryRemoteVoiceProvider?: (deviceId: string | null) => Promise<void>;
          }).selectPrimaryRemoteVoiceProvider;
          return typeof selectFn === 'function'
            ? selectFn(targetDeviceId).catch(() => {
                if (sw.seq === switchSeq) {
                  desktopVoiceEngineValueRef.current = prevValue;
                }
              })
            : Promise.resolve();
        })()
      : Promise.resolve();
    if (!shouldRestart) {
      await selectPromise;
      if (targetDeviceId === null && sw.seq === switchSeq && !inlineVoiceActiveRef.current && !sw.active) {
        const prewarmFn = readVoiceInputMethod<(opts?: { requestPermission?: boolean }) => Promise<void>>('prewarm');
        if (typeof prewarmFn === 'function') {
          void prewarmFn({ requestPermission: false }).catch(() => {});
        }
      }
      return;
    }
    sw.active = true;
    if (!sw.stopPromise) {
      sw.stopPromise = stopInlineVoice({ abort: false, restoreCaret: true, skipPolish: true });
    }
    const stopPromise = sw.stopPromise;
    await Promise.all([selectPromise, stopPromise]);
    if (sw.seq !== switchSeq) {
      return;
    }
    sw.active = false;
    sw.stopPromise = null;
    if (!mountedRef.current || inputDisabledRef.current) {
      return;
    }
    startInlineVoice();
  }, [startInlineVoice, stopInlineVoice]);
  const showEmbeddedVoiceButton = voiceAvailable && isMobileLayout;
  useEffect(() => {
    if (inputDisabled || !showEmbeddedVoiceButton) {
      clearEmbeddedVoicePress();
    }
  }, [clearEmbeddedVoicePress, inputDisabled, showEmbeddedVoiceButton]);
  const hasMountedSkills = !isShellLike && mountedSkills.length > 0;
  const hasSendContent = hasText || attachments.length > 0 || hasMountedSkills || !!pendingDelegateTarget;
  hasAttachmentOrDelegateRef.current = attachments.length > 0 || hasMountedSkills || !!pendingDelegateTarget;
  const showEmbeddedPasteButton = isMobileLayout;
  const showEmbeddedMobileSendButton = isMobileLayout && hasSendContent;
  const showMobileStackedAttachmentButton = isMobileLayout
    && isTransport
    && !!serverId
    && mobileComposerMultiline
    && !mobileComposerExpanded;
  const showEmbeddedAttachmentButton = isMobileLayout
    && !!serverId
    && !showMobileStackedAttachmentButton;
  const uploadActionLayout = 'split';
  const showEmbeddedSplitUpload = showEmbeddedAttachmentButton && uploadActionLayout === 'split' && r2RelayAvailable;
  const embeddedAttachmentColumnCount = showEmbeddedAttachmentButton
    ? (showEmbeddedSplitUpload && !(mobileComposerMultiline && !mobileComposerExpanded) ? 2 : 1)
    : 0;
  const embeddedComposerActionCount = Number(showEmbeddedVoiceButton)
    + Number(showEmbeddedPasteButton)
    + embeddedAttachmentColumnCount
    + Number(showEmbeddedMobileSendButton);
  const uploadDisabled = inputDisabled;
  const activePendingUploadChoice = (
    pendingUploadChoice
    && r2RelayAvailable
    && !inputDisabled
    && !!serverId
    && matchesUploadScope(pendingUploadChoice.scope, currentUploadChoiceScope)
  )
    ? pendingUploadChoice
    : null;
  const sendBlockedByUpload = uploadRows.some(blocksComposerUploadSend) || activePendingUploadChoice !== null;
  const hasSendTarget = Boolean(serverId || matchedWs);
  const sendDisabled = inputDisabled || sendBlockedByUpload || !hasSendTarget || (!hasText && attachments.length === 0 && !hasMountedSkills && !pendingDelegateTarget);

  const showTerminalPasteButton = !hideShortcuts && !compact && isShellLike;
  const terminalControlsHidesComposer = showTerminalPasteButton && shellKeyboardOpen;

  useLayoutEffect(() => {
    if (!terminalControlsHidesComposer) {
      setShellKeyboardMaxHeight(null);
      return;
    }
    const computeBudget = () => {
      const wrapper = controlsWrapperRef.current;
      const pane = wrapper?.parentElement;
      if (!wrapper || !pane || pane.clientHeight <= 0) {
        setShellKeyboardMaxHeight(null);
        return;
      }
      const paneHeight = pane.clientHeight;
      let otherControlsHeight = 0;
      for (const child of Array.from(wrapper.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (child.classList.contains('shell-mobile-keyboard')) continue;
        otherControlsHeight += child.offsetHeight;
      }
      const viewportHeight = window.visualViewport?.height || window.innerHeight || paneHeight;
      const nextMaxHeight = computeMobileKeyboardMaxHeight(paneHeight, otherControlsHeight, viewportHeight);
      setShellKeyboardMaxHeight((prev) => (prev === nextMaxHeight ? prev : nextMaxHeight));
    };

    computeBudget();
    const wrapper = controlsWrapperRef.current;
    const pane = wrapper?.parentElement;
    const resizeObs = typeof ResizeObserver === 'function'
      ? new ResizeObserver(computeBudget)
      : null;
    if (resizeObs) {
      if (pane) resizeObs.observe(pane);
      if (wrapper) resizeObs.observe(wrapper);
    }
    window.addEventListener('resize', computeBudget);
    window.visualViewport?.addEventListener('resize', computeBudget);
    return () => {
      resizeObs?.disconnect();
      window.removeEventListener('resize', computeBudget);
      window.visualViewport?.removeEventListener('resize', computeBudget);
    };
  }, [activeSession?.name, terminalControlsHidesComposer]);

  useEffect(() => {
    if (!isNativeIosRuntime() || (!showEmbeddedPasteButton && !showTerminalPasteButton)) {
      setNativePasteOverlaySupported(false);
      return;
    }
    let cancelled = false;
    void isIosNativePasteControlSupported().then((supported) => {
      if (!cancelled) setNativePasteOverlaySupported(supported);
    });
    return () => {
      cancelled = true;
    };
  }, [showEmbeddedPasteButton, showTerminalPasteButton]);

  const pasteOverlayBaseBlocked = keyboardActive === false
    || overlayOpen
    || activePendingUploadChoice !== null
    || fileDragActive;

  // Arbitrate the single native iOS UIPasteControl overlay between the Shell
  // terminal Paste button and the composer Paste button so they never fight
  // over `confirmedOwnerId`: when the composer is explicitly focused while
  // visible on mobile, composer owns it; otherwise Shell's terminal Paste owns it.
  const composerPasteOverlayBlocked = inputDisabled
    || pasteOverlayBaseBlocked
    || terminalControlsHidesComposer
    || (showTerminalPasteButton && !composerFocused);
  const terminalPasteOverlayBlocked = disabled
    || inputDisabled
    || pasteOverlayBaseBlocked
    || (showEmbeddedPasteButton && composerFocused && !terminalControlsHidesComposer);

  const {
    overlayActive: nativePasteOverlayActive,
    handleWebPasteClick: handleMobilePasteClick,
  } = useIosNativePasteOverlay({
    ownerIdPrefix: 'composer-paste',
    enabled: showEmbeddedPasteButton,
    supported: nativePasteOverlaySupported,
    blocked: composerPasteOverlayBlocked,
    disabled: inputDisabled,
    buttonRef: embeddedPasteButtonRef,
    focusTargetRef: divRef,
    ownerKey: composerPasteOwnerKey,
    captureOwnerSnapshot: captureComposerPasteOwner,
    isCurrentOwnerSnapshot: isCurrentComposerPasteOwner,
    onBeforePaste: () => {
      invalidateInlineVoiceIfPendingEdit();
      closeQuickSuggestions();
    },
    onPasteResult: (result) => applyClipboardPasteResultRef.current(result),
    layoutDepsKey: `${embeddedAttachmentColumnCount}:${hasSendContent}:${mobileComposerExpanded}:${mobileComposerMultiline}:${showEmbeddedVoiceButton}:${shellKeyboardOpen}`,
  });

  const {
    overlayActive: terminalNativePasteOverlayActive,
    handleWebPasteClick: handleTerminalPasteClick,
  } = useIosNativePasteOverlay({
    ownerIdPrefix: 'terminal-paste',
    enabled: showTerminalPasteButton,
    supported: nativePasteOverlaySupported,
    blocked: terminalPasteOverlayBlocked,
    disabled: disabled || inputDisabled,
    buttonRef: terminalPasteButtonRef,
    ownerKey: composerPasteOwnerKey,
    captureOwnerSnapshot: captureComposerPasteOwner,
    isCurrentOwnerSnapshot: isCurrentComposerPasteOwner,
    onBeforePaste: () => {
      closeQuickSuggestions();
    },
    onPasteResult: (result) => applyTerminalClipboardPasteResultRef.current(result),
    layoutDepsKey: `${activeSession?.state ?? ''}:${stopRequested}:${shellKeyboardOpen}`,
  });
  const clearPendingUploadChoice = useCallback(() => {
    pendingUploadChoiceRef.current = null;
    setPendingUploadChoice(null);
    setRememberUploadDefault(false);
  }, []);
  const handleCancelUploadChoice = useCallback(() => {
    if (!pendingUploadChoiceRef.current) return;
    clearPendingUploadChoice();
    focusComposerForTyping();
  }, [clearPendingUploadChoice, focusComposerForTyping]);
  const handleConfirmUploadChoice = useCallback((preferRelay: boolean) => {
    const choice = pendingUploadChoiceRef.current;
    if (!choice) return;
    const shouldRemember = rememberUploadDefault;
    const liveR2Available = isServerR2RelayEnabled();
    const liveScope: UploadScope = {
      userId: getFileRelayUser(),
      serverId: serverId ?? null,
      sessionName: activeSession?.name ?? null,
    };
    if (
      !liveR2Available
      || inputDisabled
      || !liveScope.serverId
      || !matchesUploadScope(choice.scope, liveScope)
    ) {
      clearPendingUploadChoice();
      focusComposerForTyping();
      return;
    }
    if (shouldRemember) {
      saveServerDefaultUploadTransport(
        choice.scope.userId,
        choice.scope.serverId,
        preferRelay ? FILE_RELAY_MODE.R2 : FILE_RELAY_MODE.DIRECT,
      );
    }
    void uploadAttachmentFiles(choice.files, preferRelay ? { preferRelay: true } : undefined);
    clearPendingUploadChoice();
    focusComposerForTyping();
  }, [activeSession?.name, clearPendingUploadChoice, focusComposerForTyping, inputDisabled, rememberUploadDefault, serverId, uploadAttachmentFiles]);
  const openUploadMenu = useCallback(() => {
    const liveUserId = getFileRelayUser();
    if (!isServerR2RelayEnabled() || !serverId || uploadDisabled) return;
    const nextScope: UploadMenuScope = {
      userId: liveUserId,
      serverId,
      sessionName: activeSession?.name ?? null,
      androidMediaTransport: null,
    };
    uploadMenuScopeRef.current = nextScope;
    setUploadMenuScope(nextScope);
  }, [activeSession?.name, serverId, uploadDisabled]);
  const closeUploadMenu = useCallback(() => {
    uploadMenuScopeRef.current = null;
    setUploadMenuScope(null);
  }, []);
  const toggleUploadMenu = useCallback(() => {
    const cur = uploadMenuScopeRef.current;
    const liveScope: UploadScope = {
      userId: getFileRelayUser(),
      serverId: serverId ?? null,
      sessionName: activeSession?.name ?? null,
    };
    if (cur && matchesUploadScope(cur, liveScope)) {
      closeUploadMenu();
    } else {
      openUploadMenu();
    }
  }, [activeSession?.name, closeUploadMenu, openUploadMenu, serverId]);
  const toggleAndroidMediaMenu = useCallback((transport: FileRelayMode) => {
    if (!isAndroidRef.current || !serverId || uploadDisabled) return;
    if (transport === FILE_RELAY_MODE.R2 && !isServerR2RelayEnabled()) return;
    const liveScope: UploadScope = {
      userId: getFileRelayUser(),
      serverId,
      sessionName: activeSession?.name ?? null,
    };
    const cur = uploadMenuScopeRef.current;
    if (cur && matchesUploadScope(cur, liveScope) && cur.androidMediaTransport === transport) {
      closeUploadMenu();
      return;
    }
    const nextScope: UploadMenuScope = {
      ...liveScope,
      androidMediaTransport: transport,
    };
    uploadMenuScopeRef.current = nextScope;
    setUploadMenuScope(nextScope);
  }, [activeSession?.name, closeUploadMenu, serverId, uploadDisabled]);
  const uploadMenuOpen = (
    uploadMenuScope !== null
    && (r2RelayAvailable || (isAndroid && uploadMenuScope.androidMediaTransport === FILE_RELAY_MODE.DIRECT))
    && !uploadDisabled
    && !!serverId
    && matchesUploadScope(uploadMenuScope, currentUploadChoiceScope)
  );
  const handleClearDefaultUploadTransport = useCallback((
    expectedUserId: string | null,
    expectedServerId: string | null,
  ) => {
    const liveUserId = getFileRelayUser();
    const liveServerId = serverId ?? null;
    const liveSessionName = activeSession?.name ?? null;
    const liveMenuScope = uploadMenuScopeRef.current;
    if (
      !isServerR2RelayEnabled()
      || !expectedUserId
      || !expectedServerId
      || expectedUserId !== liveUserId
      || expectedServerId !== liveServerId
      || !liveMenuScope
      || liveMenuScope.userId !== expectedUserId
      || liveMenuScope.serverId !== expectedServerId
      || liveMenuScope.sessionName !== liveSessionName
    ) {
      closeUploadMenu();
      return;
    }
    saveServerDefaultUploadTransport(expectedUserId, expectedServerId, null);
  }, [activeSession?.name, closeUploadMenu, serverId]);
  const resolveLiveDefaultUploadTransport = useCallback((): FileRelayMode | null => (
    isServerR2RelayEnabled() && serverId ? getCurrentServerDefaultUploadTransport(serverId) : null
  ), [serverId]);
  useLayoutEffect(() => {
    closeUploadMenu();
    clearPendingUploadChoice();
    pendingAndroidPickerRequestsRef.current = {};
  }, [serverId, activeSession?.name, currentRelayUserId, closeUploadMenu, clearPendingUploadChoice]);
  useEffect(() => {
    if (!uploadMenuScope) return;
    if (
      uploadDisabled
      || !serverId
      || (!r2RelayAvailable && (!isAndroid || uploadMenuScope.androidMediaTransport !== FILE_RELAY_MODE.DIRECT))
      || (!uploadMenuScope.androidMediaTransport && !effectiveDefaultUploadTransport)
    ) {
      closeUploadMenu();
    }
  }, [r2RelayAvailable, isAndroid, uploadDisabled, serverId, uploadMenuScope, effectiveDefaultUploadTransport, closeUploadMenu]);
  useEffect(() => {
    if (!r2RelayAvailable || inputDisabled || !serverId) {
      clearPendingUploadChoice();
      if (inputDisabled || !serverId) {
        pendingAndroidPickerRequestsRef.current = {};
      } else if (!r2RelayAvailable) {
        for (const [kind, req] of Object.entries(pendingAndroidPickerRequestsRef.current) as Array<
          [AndroidPickerInputKind, PendingAndroidPickerRequest | undefined]
        >) {
          if (req?.mode === FILE_RELAY_MODE.R2) {
            delete pendingAndroidPickerRequestsRef.current[kind];
          }
        }
      }
    }
  }, [r2RelayAvailable, inputDisabled, serverId, clearPendingUploadChoice]);
  useLayoutEffect(() => {
    const isOpen = !!activePendingUploadChoice;
    if (isOpen && !wasUploadChoiceOpenRef.current) {
      uploadChoiceDirectBtnRef.current?.focus();
    }
    wasUploadChoiceOpenRef.current = isOpen;
    if (!isOpen) return;
    const handleUploadChoiceEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleCancelUploadChoice();
      }
    };
    document.addEventListener('keydown', handleUploadChoiceEscape, true);
    return () => {
      document.removeEventListener('keydown', handleUploadChoiceEscape, true);
    };
  }, [activePendingUploadChoice, handleCancelUploadChoice]);
  useLayoutEffect(() => {
    if (!uploadMenuOpen) return;
    const handlePointerOutside = (e: Event) => {
      const target = e.target as Node | null;
      if (target && uploadMenuRef.current?.contains(target)) return;
      closeUploadMenu();
    };
    const handleKeyDownEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeUploadMenu();
      }
    };
    document.addEventListener('pointerdown', handlePointerOutside, true);
    document.addEventListener('mousedown', handlePointerOutside, true);
    document.addEventListener('keydown', handleKeyDownEscape, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerOutside, true);
      document.removeEventListener('mousedown', handlePointerOutside, true);
      document.removeEventListener('keydown', handleKeyDownEscape, true);
    };
  }, [uploadMenuOpen, closeUploadMenu]);
  const launchAndroidPicker = (
    inputKind: AndroidPickerInputKind,
    transport: FileRelayMode,
    inputEl: HTMLInputElement | null,
  ) => {
    closeUploadMenu();
    if (inputDisabled || !serverId || !inputEl) return;
    if (transport === FILE_RELAY_MODE.R2 && !isServerR2RelayEnabled()) return;
    const generation = ++androidPickerGenerationRef.current;
    // Only one OS picker modal belongs to the latest explicit user trigger; replace any
    // older unfulfilled request so stale callbacks across inputs can never hijack uploads.
    pendingAndroidPickerRequestsRef.current = {
      [inputKind]: {
        generation,
        inputKind,
        scope: {
          userId: getFileRelayUser(),
          serverId,
          sessionName: activeSession?.name ?? null,
        },
        mode: transport,
      },
    };
    inputEl.click();
  };
  const triggerDirectFileUpload = () => {
    closeUploadMenu();
    fileInputRef.current?.click();
  };
  const triggerAndroidFileUpload = () => {
    launchAndroidPicker('android_files', FILE_RELAY_MODE.DIRECT, androidFileInputRef.current);
  };
  const triggerRelayFileUpload = () => {
    if (isAndroidRef.current) {
      launchAndroidPicker('relay_files', FILE_RELAY_MODE.R2, relayFileInputRef.current);
      return;
    }
    closeUploadMenu();
    relayFileInputRef.current?.click();
  };
  const triggerCameraUpload = (transport?: FileRelayMode) => {
    launchAndroidPicker('camera', transport ?? FILE_RELAY_MODE.DIRECT, cameraInputRef.current);
  };
  const triggerGalleryUpload = (transport?: FileRelayMode) => {
    launchAndroidPicker('gallery', transport ?? FILE_RELAY_MODE.DIRECT, galleryInputRef.current);
  };
  const handleDirectUploadInputChange = (e: Event) => {
    const input = e.target as HTMLInputElement;
    void handleFileUpload(input.files);
    input.value = '';
  };
  const handleAndroidPickerInputChange = (inputKind: AndroidPickerInputKind, e: Event) => {
    const input = e.target as HTMLInputElement;
    const pending = pendingAndroidPickerRequestsRef.current[inputKind];
    delete pendingAndroidPickerRequestsRef.current[inputKind];
    const files = input.files;
    const liveScope: UploadScope = {
      userId: getFileRelayUser(),
      serverId: serverId ?? null,
      sessionName: activeSession?.name ?? null,
    };
    if (
      !pending
      || pending.inputKind !== inputKind
      || inputDisabled
      || !liveScope.serverId
      || !matchesUploadScope(pending.scope, liveScope)
    ) {
      input.value = '';
      return;
    }
    if (pending.mode === FILE_RELAY_MODE.R2) {
      if (isServerR2RelayEnabled()) {
        void handleFileUpload(files, { preferRelay: true });
      }
      input.value = '';
      return;
    }
    if (pending.mode === FILE_RELAY_MODE.DIRECT) {
      void handleFileUpload(files);
      input.value = '';
      return;
    }
    input.value = '';
  };
  const defaultUploadModeLabel = effectiveDefaultUploadTransport === FILE_RELAY_MODE.R2
    ? t('r2_relay.upload_btn')
    : effectiveDefaultUploadTransport === FILE_RELAY_MODE.DIRECT
      ? t('upload.choice_direct_btn')
      : null;
  const sharedUploadActionProps = {
    r2RelayAvailable,
    uploadMenuOpen,
    androidMediaTransport: uploadMenuScope?.androidMediaTransport ?? null,
    onToggleMenu: toggleUploadMenu,
    onToggleAndroidMediaMenu: isAndroid ? toggleAndroidMediaMenu : undefined,
    onOpenMenu: openUploadMenu,
    onDirectUpload: isAndroid ? triggerAndroidFileUpload : triggerDirectFileUpload,
    onRelayUpload: triggerRelayFileUpload,
    onTakePhoto: triggerCameraUpload,
    onPhotoLibrary: triggerGalleryUpload,
    showMediaActions: isAndroid,
    takePhotoLabel: t('upload.take_photo'),
    photoLibraryLabel: t('upload.photo_library'),
    chooseFilesLabel: t('upload.upload_file'),
    defaultTransport: effectiveDefaultUploadTransport,
    resolveDefaultTransport: resolveLiveDefaultUploadTransport,
    onClearDefaultTransport: () => handleClearDefaultUploadTransport(currentRelayUserId, serverId ?? null),
    defaultCheckedLabel: defaultUploadModeLabel
      ? t('upload.default_active_menu', { mode: defaultUploadModeLabel })
      : undefined,
    buttonTitle: defaultUploadModeLabel
      ? t('upload.upload_menu_with_default', { mode: defaultUploadModeLabel })
      : undefined,
    menuRef: uploadMenuRef,
    scope: currentUploadChoiceScope,
    disabled: uploadDisabled,
    directLabel: t(r2RelayAvailable ? 'upload.choice_direct_btn' : 'upload.upload_file'),
    relayLabel: t('r2_relay.upload_btn'),
    menuLabel: r2RelayAvailable ? t('upload.upload_menu') : t('upload.upload_file'),
    preferAlignRight: isMobileLayout || isAndroid,
  };
  const showDeliveryModeToggle = isTransport && !nonDeveloperMode;
  const deliveryModeLabel = directAppendMode
    ? t('session.delivery_mode_append')
    : t('session.delivery_mode_queue');
  const deliveryModeDescription = directAppendMode
    ? t('session.delivery_mode_append_description')
    : t('session.delivery_mode_queue_description');
  const handleDeliveryModeToggle = () => {
    const append = !directAppendMode;
    const nextMode = append
      ? SESSION_SEND_DELIVERY_MODES.APPEND
      : SESSION_SEND_DELIVERY_MODES.QUEUE;
    void deliveryModePref.save(nextMode).catch(() => {
      showSendWarning(t('session.delivery_mode_save_failed'));
    });
    if (isMobileLayout) showDeliveryModeNotice(append);
  };
  const showOpenSpecControl = !nonDeveloperMode && !workflowControlsHidden && !!openSpecChangesPath && !isShellLike;
  const showFallbackModelTrigger = !isClaudeCode && !isCodex && !isQwen && !supportsGenericTransportModelSelect
    && supportsQuickModelTrigger(activeSession?.agentType, quickSdkSplitAllowed);
  const showCompactMetaControls = showOpenSpecControl
    || isClaudeCode || isCodex || isQwen || supportsGenericTransportModelSelect || showFallbackModelTrigger
    || (!nonDeveloperMode && (supportsThinking || !isShellLike)) || canQuickViewSupervision
    || (!isShellLike && Boolean(serverId));
  const composerSubSession = subSessionId
    ? subSessions?.find((session) => session.sessionName === activeSession?.name)
    : undefined;
  const composerTargetName = sessionDisplayName?.trim()
    || (composerSubSession?.label ? formatLabel(composerSubSession.label) : composerSubSession?.type?.trim())
    || activeSession?.label?.trim()
    || activeSession?.project?.trim()
    || activeSession?.name?.trim()
    || '';
  const composerParentSession = composerSubSession?.parentSession
    ? sessions?.find((session) => session.name === composerSubSession.parentSession)
    : undefined;
  const composerParentName = composerParentSession
    ? formatSessionTabLabel(composerParentSession)
    : composerSubSession?.parentSession?.trim() || '';
  const composerTargetPath = composerParentName && composerParentName !== composerTargetName
    ? `${composerParentName} → ${composerTargetName}`
    : composerTargetName;
  const showComposerTargetBase = !isMobileLayout
    && !!activeSession
    && !!composerTargetName
    && !atPickerOpen
    && !aliasPickerOpen
    && !machinePickerOpen
    && !serverPickerOpen
    && !p2pOpen
    && !quickOpen;
  const voiceHoldReady = (isMobileLayout || isTouchMobileDevice) && !inlineDesktopVoice && hasSession && connected && !inputDisabled && VoiceInput.isAvailable();
  voiceHoldReadyRef.current = voiceHoldReady;
  mobileComposerExpandedRef.current = mobileComposerExpanded;
  const sessionTargetLabel = sessionDisplayName ?? activeSession?.label ?? activeSession?.project ?? 'session';
  const basePlaceholder = !hasSession
    ? t('session.no_session')
    : !connected
      ? t('session.send_queued')
      : voiceHoldReady
        ? t('session.send_placeholder_mobile_voice', { name: sessionTargetLabel })
        : t('session.send_placeholder', { name: sessionTargetLabel });
  const placeholder = !hasSession || !connected || isMobileLayout || isTouchMobileDevice
    ? basePlaceholder
    : compact
      ? basePlaceholder
      : t('session.send_placeholder_desktop_shortcuts', { placeholder: basePlaceholder });

  const dropOverlayStyle = (() => {
    if (!fileDragActive) return null;
    const target = fileDropTargetRef?.current ?? controlsWrapperRef.current;
    const rect = target?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { inset: '0px' };
    return {
      left: `${Math.max(0, rect.left)}px`,
      top: `${Math.max(0, rect.top)}px`,
      width: `${Math.min(window.innerWidth - Math.max(0, rect.left), rect.width)}px`,
      height: `${Math.min(window.innerHeight - Math.max(0, rect.top), rect.height)}px`,
    };
  })();

  useEffect(() => {
    if (!isMobileLayout) {
      setMobileComposerExpanded(false);
      setMobileComposerMultiline(false);
      return;
    }
    syncMobileComposerMetrics();
  }, [hasText, isMobileLayout, mobileComposerExpanded, isTransport, serverId, r2RelayAvailable, syncMobileComposerMetrics]);

  useEffect(() => {
    if (voiceHoldReady) {
      setComposerFocused((prev) => (prev === composerFocusedRef.current ? prev : composerFocusedRef.current));
    }
  }, [voiceHoldReady]);

  useEffect(() => {
    if (inputDisabled || voiceOpen) {
      clearVoiceHoldEarlyPrime();
    }
  }, [clearVoiceHoldEarlyPrime, inputDisabled, voiceOpen]);

  useEffect(() => {
    if (!voiceHoldReady || typeof document === 'undefined' || typeof window === 'undefined') return;
    if (document.visibilityState === 'visible') {
      prewarmVoiceInput({ requestPermission: false });
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        prewarmVoiceInput({ requestPermission: false, forceRefresh: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    // Keep foreground prime permissions fresh ahead of the 300s cache TTL so the first hold
    // after staying idle on screen still captures immediately at t=0.
    const refreshInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        prewarmVoiceInput({ requestPermission: false, forceRefresh: true });
      }
    }, 240_000);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(refreshInterval);
    };
  }, [voiceHoldReady]);

  useEffect(() => {
    if ((!isMobileLayout && !isTouchMobileDevice) || typeof window === 'undefined' || typeof document === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;
    const readViewportHeight = () => boundedVisualViewportHeight(
      vv.height,
      window.innerHeight,
      document.documentElement.clientHeight,
      getActiveCssZoom(),
    );
    let lastWidth = window.innerWidth;
    let hadKeyboardOpen = false;
    let wasKbOpen = false;
    let baselineHeight = Math.max(window.innerHeight, readViewportHeight() ?? window.innerHeight);

    const syncKeyboardDismiss = () => {
      const el = divRef.current;
      if (!el) {
        hadKeyboardOpen = false;
        wasKbOpen = false;
        lastWidth = window.innerWidth;
        baselineHeight = 0;
        return;
      }
      if (window.innerWidth !== lastWidth) {
        lastWidth = window.innerWidth;
        hadKeyboardOpen = false;
        wasKbOpen = false;
        baselineHeight = 0;
      }
      const viewportHeight = readViewportHeight();
      const active = document.activeElement;
      const composerHasFocus = active === el || (active !== null && el.contains(active));
      if (!composerHasFocus) {
        hadKeyboardOpen = false;
        wasKbOpen = false;
        if (viewportHeight !== null) {
          baselineHeight = measureMobileKeyboardShrink({
            inputFocused: false,
            layoutHeight: window.innerHeight,
            visualHeight: viewportHeight,
            baselineHeight,
          }).baselineHeight;
        }
        return;
      }
      if (viewportHeight === null) return;
      const measured = measureMobileKeyboardShrink({
        inputFocused: true,
        layoutHeight: window.innerHeight,
        visualHeight: viewportHeight,
        baselineHeight,
        hadKeyboardOpen,
      });
      baselineHeight = measured.baselineHeight;
      const state = getMobileKeyboardState(true, measured.shrink, hadKeyboardOpen);
      const dismissed = wasKbOpen && state.hadKeyboardOpen && !state.kbOpen;
      hadKeyboardOpen = state.hadKeyboardOpen;
      wasKbOpen = state.kbOpen;
      if (!dismissed) return;
      if (voiceHoldPendingRef.current || voiceHoldActiveRef.current || voiceOpenRef.current) return;

      // Mobile browsers/WebViews often collapse the soft keyboard without blurring
      // document.activeElement. Exit edit mode explicitly so Hold-to-Talk recovers.
      pendingMobileInitialEndFocusRef.current = null;
      pendingTouchClickFocusConfirmRef.current = null;
      hadKeyboardOpen = false;
      wasKbOpen = false;
      updateComposerFocused(false);
      try {
        el.blur();
      } catch { /* ignore */ }
      clearComposerVoiceTouchLock(
        el,
        inputDisabledRef.current || voiceHoldReadyRef.current,
      );
    };

    const settledViewportUpdater = createSettledViewportUpdater(syncKeyboardDismiss);
    const schedule = settledViewportUpdater.schedule;
    const onFocusIn = (e: FocusEvent) => {
      const el = divRef.current;
      const target = e.target as Node | null;
      if (!el || !target || (target !== el && !el.contains(target))) return;
      schedule();
    };
    const onFocusOut = () => {
      const el = divRef.current;
      const active = document.activeElement;
      if (!el || (active !== el && !(active !== null && el.contains(active)))) {
        hadKeyboardOpen = false;
        wasKbOpen = false;
        schedule();
      }
    };

    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('pageshow', schedule);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    schedule();
    return () => {
      settledViewportUpdater.cancel();
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pageshow', schedule);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [isMobileLayout, isTouchMobileDevice]);

  const hasAnyInlinePickerOpen = atPickerOpen
    || aliasPickerOpen
    || machinePickerOpen
    || serverPickerOpen
    || cloudDocPickerOpen
    || taskPairPickerOpen
    || quickSuggestionKind !== null;
  const mobileComposerDualRow = isMobileLayout && (
    composerFocused
    || mobileComposerMultiline
    || mobileComposerExpanded
    || hasAnyInlinePickerOpen
  );

  const closeAllInlinePickers = useCallback((except?: InlinePickerOwner) => {
    if (except !== 'at') {
      clearButtonPickerSelection('at');
      setAtPickerOpen(false);
      setAtPickerStage('choose');
      setAtQuery('');
    }
    if (except !== 'alias') {
      clearButtonPickerSelection('alias');
      setAliasPickerOpen(false);
      setAliasQuery('');
    }
    if (except !== 'machine') {
      dismissInlineMachinePicker();
    }
    if (except !== 'server') {
      clearInlineTriggerRange('server');
      clearButtonPickerSelection('server');
      setServerPickerOpen(false);
      setServerQuery('');
    }
    if (except !== 'cloud_doc') {
      closeCloudDocPicker(true);
    }
    if (except !== 'task_pair') {
      clearButtonPickerSelection('task_pair');
      setTaskPairPickerOpen(false);
      setTaskPairQuery('');
    }
    if (except !== 'quick') {
      closeQuickSuggestions();
    }
  }, [clearButtonPickerSelection, closeCloudDocPicker, closeQuickSuggestions, dismissInlineMachinePicker]);

  const handleQuickTriggerClick = useCallback((trigger: QuickTriggerButtonKind) => {
    if (!activeSession || inputDisabledRef.current) return;
    const isSameOpen = (
      (trigger === 'at' && atPickerOpen)
      || (trigger === 'cloud_doc' && cloudDocPickerOpen)
      || (trigger === 'task_pair' && taskPairPickerOpen)
      || (trigger === 'phrase' && quickSuggestionKind === 'phrase')
      || (trigger === 'command' && (quickSuggestionKind === 'command' || quickSuggestionKind === 'model'))
    );
    const closeTriggerPicker = (kind: QuickTriggerButtonKind) => {
      if (kind === 'at') {
        clearButtonPickerSelection('at');
        setAtPickerOpen(false);
        setAtPickerStage('choose');
        setAtQuery('');
      } else if (kind === 'cloud_doc') {
        closeCloudDocPicker(true);
      } else if (kind === 'task_pair') {
        clearButtonPickerSelection('task_pair');
        setTaskPairPickerOpen(false);
        setTaskPairQuery('');
      } else {
        closeQuickSuggestions();
      }
    };
    const activeTriggerQuery = (kind: QuickTriggerButtonKind): string => {
      if (kind === 'at') return atQuery;
      if (kind === 'cloud_doc') return cloudDocQuery;
      if (kind === 'task_pair') return taskPairQuery;
      return quickSuggestionQuery;
    };
    if (isSameOpen) {
      removeBareActiveButtonTrigger(trigger, activeTriggerQuery(trigger));
      closeTriggerPicker(trigger);
      return;
    }

    // Before inserting the new trigger symbol, clean up any bare symbol left by
    // another quick-trigger button so rapid switching never leaves `@&%#/` junk.
    const prevActive = activeButtonTriggerRef.current;
    if (prevActive) {
      removeBareActiveButtonTrigger(prevActive.kind, activeTriggerQuery(prevActive.kind));
    }
    const targetOwner: InlinePickerOwner = (trigger === 'phrase' || trigger === 'command') ? 'quick' : trigger;
    closeAllInlinePickers(targetOwner);

    const el = divRef.current;
    if (!composerFocusedRef.current && el) {
      focusComposerForTyping();
    }
    const currentText = el ? readComposerElementText(el, { preserveEditingLines: true }) : '';
    const liveSel = el ? getComposerSelectionOffsets(el) : null;
    const selStart = Math.min(Math.max(0, liveSel?.start ?? currentText.length), currentText.length);
    const selEnd = Math.min(Math.max(selStart, liveSel?.end ?? selStart), currentText.length);
    const before = currentText.slice(0, selStart);
    const after = currentText.slice(selEnd);
    const replacedText = currentText.slice(selStart, selEnd);
    const symbol = QUICK_TRIGGER_SYMBOLS[trigger];
    const addedLeadingSpace = before.length > 0 && !/\s$/u.test(before);
    const insertedText = `${addedLeadingSpace ? ' ' : ''}${symbol}`;
    const nextText = `${before}${insertedText}${after}`;
    const symbolStart = before.length + (addedLeadingSpace ? 1 : 0);
    const caretOffset = before.length + insertedText.length;

    if (el) {
      writeComposerManualText(el, nextText);
      focusComposerForTyping();
      setComposerCaretOffset(el, caretOffset);
    }
    const nextHasText = !!nextText.trim();
    hasTextRef.current = nextHasText;
    setHasText(nextHasText);
    publishComposerText(nextText);
    syncMobileComposerMetrics();

    activeButtonTriggerRef.current = {
      kind: trigger,
      owner: targetOwner,
      start: before.length,
      symbolStart,
      insertedText,
      addedLeadingSpace,
      replacedText,
      textSnapshot: nextText,
    };
    setInlineTriggerRange({
      owner: targetOwner,
      kind: trigger,
      start: before.length,
      symbolStart,
      end: caretOffset,
      textSnapshot: nextText,
    });

    if (trigger === 'at') {
      setAtPickerStage('choose');
      setAtQuery('');
      setAtPickerOpen(true);
      return;
    }
    if (trigger === 'cloud_doc') {
      setCloudDocQuery('');
      setCloudDocHighlightIdx(0);
      setCloudDocPickerOpen(true);
      return;
    }
    if (trigger === 'task_pair') {
      setTaskPairQuery('');
      setTaskPairHighlightIdx(0);
      setTaskPairPickerOpen(true);
      return;
    }
    if (trigger === 'phrase') {
      setQuickSuggestionKind('phrase');
      setQuickSuggestionQuery('');
      setQuickSuggestionHighlightIdx(0);
      return;
    }
    setQuickSuggestionKind('command');
    setQuickSuggestionQuery('');
    setQuickSuggestionHighlightIdx(0);
  }, [
    activeSession,
    atPickerOpen,
    atQuery,
    clearButtonPickerSelection,
    closeAllInlinePickers,
    closeCloudDocPicker,
    closeQuickSuggestions,
    cloudDocPickerOpen,
    cloudDocQuery,
    focusComposerForTyping,
    publishComposerText,
    quickSuggestionKind,
    quickSuggestionQuery,
    removeBareActiveButtonTrigger,
    syncMobileComposerMetrics,
    taskPairPickerOpen,
    taskPairQuery,
    writeComposerManualText,
  ]);

  const controlsClassName = `controls${isMobileLayout && mobileComposerMultiline ? ' controls-mobile-multiline' : ''}${mobileComposerDualRow ? ' controls-mobile-dual-row' : ''}`;

  return (
    <>
    {appendSuccessNotice && typeof document !== 'undefined' && createPortal(
      <div class="queue-append-success-toast" role="status" aria-live="polite">
        <span class="queue-append-success-toast-icon" aria-hidden="true">↗</span>
        <span>{appendSuccessNotice}</span>
      </div>,
      document.body,
    )}
    {!nonDeveloperMode && deliveryModeNotice && typeof document !== 'undefined' && createPortal(
      <div
        class={`queue-append-success-toast composer-delivery-mode-toast${deliveryModeNotice.append ? ' is-append' : ' is-queue'}`}
        role="status"
        aria-live="polite"
      >
        <span class="queue-append-success-toast-icon composer-delivery-mode-toast-icon" aria-hidden="true">
          <ComposerDeliveryModeIcon append={deliveryModeNotice.append} />
        </span>
        <span>{deliveryModeNotice.message}</span>
      </div>,
      document.body,
    )}
    {autoDictateToast && typeof document !== 'undefined' && createPortal(
      <div
        class={`queue-append-success-toast controls-auto-dictate-toast${autoDictateToast.enabled ? ' is-enabled' : ' is-disabled'}`}
        data-testid="auto-dictate-toast"
        role="status"
        aria-live="polite"
      >
        <span class="queue-append-success-toast-icon" aria-hidden="true">
          {autoDictateToast.enabled ? 'A' : 'I'}
        </span>
        <span>{autoDictateToast.message}</span>
      </div>,
      document.body,
    )}
    {supervisionModeNotice && typeof document !== 'undefined' && createPortal(
      <div
        class="queue-append-success-toast composer-supervision-mode-toast"
        data-testid="supervision-mode-toast"
        role="status"
        aria-live="polite"
      >
        <span class="queue-append-success-toast-icon" aria-hidden="true">✓</span>
        <span>{supervisionModeNotice}</span>
      </div>,
      document.body,
    )}
    {effortClampNotice && typeof document !== 'undefined' && createPortal(
      <div class="queue-append-success-toast composer-supervision-mode-toast" role="status" aria-live="polite">
        <span class="queue-append-success-toast-icon" aria-hidden="true">✓</span>
        <span>{effortClampNotice}</span>
      </div>,
      document.body,
    )}
    {mobileFileBrowserOpen && ws && activeSession && createPortal(
      <div class="mobile-fb-overlay" ref={swipeBackRef}>
        <div class="mobile-fb-header">
          <span style={{ fontSize: 13, fontWeight: 600 }}>📁 Files</span>
          <button class="fb-close" onClick={onMobileFileBrowserClose}>✕</button>
        </div>
          <FileBrowser
            key={mobileFileBrowserInitialPath ? `mobile-reveal:${mobileFileBrowserInitialPath}` : 'mobile-default'}
            ws={ws}
            serverId={serverId}
            sessionName={activeSession.name}
            scopeToSessionRoot={isShareScopedSession && sharedState?.targetKind !== 'server'}
            readOnly={isShareScopedSession && !canSharedSessionSend}
            canShare={canManageFileShares && !isShareScopedSession}
            mode="file-multi"
          layout="panel"
          initialPath={mobileFileBrowserInitialPath ?? activeSession.projectDir ?? '~'}
          changesRootPath={activeSession.projectDir ?? undefined}
          hideFooter={false}
          onConfirm={(paths) => {
            const cwd = activeSession.projectDir;
            const rel = cwd
              ? paths.map((p) => '@' + (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p) + ' ')
              : paths.map((p) => '@' + p + ' ');
            appendToInput(rel);
            onMobileFileBrowserClose?.();
          }}
          onClose={onMobileFileBrowserClose}
          onOpenNodeGroups={baseOpenNodeGroups ? handleOpenNodeGroupsFromBrowser : undefined}
        />
      </div>,
      document.body,
    )}
    {openSpecFolderPath && ws && activeSession && (
      <div class="fb-overlay openspec-folder-overlay" onClick={() => setOpenSpecFolderPath(null)}>
        <div class="fb-modal openspec-folder-modal" onClick={(event) => event.stopPropagation()}>
          <div class="fb-header openspec-folder-header">
            <span class="fb-breadcrumb-path">{toComposerReference(openSpecFolderPath)}</span>
            <button class="fb-close" onClick={() => setOpenSpecFolderPath(null)}>✕</button>
          </div>
          <FileBrowser
            key={`${serverId ?? 'local'}:${openSpecFolderPath}`}
            ws={ws}
            serverId={serverId}
            sessionName={activeSession.name}
            scopeToSessionRoot={isShareScopedSession && sharedState?.targetKind !== 'server'}
            readOnly={isShareScopedSession && !canSharedSessionSend}
            canShare={canManageFileShares && !isShareScopedSession}
            mode="file-multi"
            layout="panel"
            initialPath={openSpecFolderPath}
            defaultTab="files"
            hideFooter={false}
            onConfirm={(paths) => {
              appendToInput(paths.map((path) => toComposerReference(path)));
              setOpenSpecFolderPath(null);
            }}
            onClose={() => setOpenSpecFolderPath(null)}
            onOpenNodeGroups={baseOpenNodeGroups ? handleOpenNodeGroupsFromBrowser : undefined}
          />
        </div>
      </div>
    )}
    {activeSessionIncognito && <div class="incognito-session-badge" role="status" title={t('session.incognito_hint')}>🕶️ {t('session.incognito')}</div>}
    <div ref={controlsWrapperRef} class={`controls-wrapper${showRunningSweep ? ' controls-wrapper-running' : ''}${mobileComposerExpanded ? ' controls-wrapper-mobile-expanded' : ''}`}>
      <div class="controls-wrapper-sweep" aria-hidden="true" />
      {dropOverlayStyle && createPortal(
        <div class="session-file-drop-overlay" style={dropOverlayStyle}>
          <div class="session-file-drop-card">
            <div class="session-file-drop-icon">📎</div>
            <div class="session-file-drop-title">{t('upload.drop_overlay_title')}</div>
            <div class="session-file-drop-hint">{t('upload.drop_overlay_hint')}</div>
          </div>
        </div>,
        document.body,
      )}
      {/* Header control row — compact mode keeps meta controls and Stop + Target Machine
          adjacent, while hiding terminal shortcut keys cleanly. */}
      {!hideShortcuts && (!compact || showCompactMetaControls || isTransport || isShellLike) && (() => {
        const stopControl = (
          <button
            type="button"
            class={`shortcut-btn shortcut-btn-icon shortcut-btn-stop${stopRequested ? ' shortcut-btn-stop-pending' : ''}${activeSessionLiveStatus.sweep ? ' is-running' : ''}`}
            title={isTransport && appendableQueuedTransportEntries.length > 0
              ? `${t('session.stop_plain')} · ${t('session.transport_send_queued_count', { count: appendableQueuedTransportEntries.length })}`
              : isTransport
                ? `${t('session.stop_plain')} (/stop)`
                : `${t('session.stop_plain')} (${(activeSession?.agentType === 'codex' || isShellLike) ? 'Ctrl+C' : 'Esc'})`}
            aria-label={t('session.stop_plain')}
            disabled={disabled || (!isTransport && inputDisabled) || activeSession?.state === 'stopped'}
            onPointerDown={(e) => {
              e.preventDefault();
              stopPointerActivationRef.current = true;
              handleStopButtonPress({ haptic: true });
            }}
            onClick={(e) => {
              // Pointer-origin clicks have detail > 0. Keyboard/programmatic
              // clicks have detail 0 and still need to activate the button.
              if (stopPointerActivationRef.current && e.detail > 0) {
                stopPointerActivationRef.current = false;
                return;
              }
              stopPointerActivationRef.current = false;
              handleStopButtonPress({ haptic: true });
            }}
          >
            <svg class="shortcut-btn-stop-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <circle class="shortcut-btn-stop-ring" cx="8" cy="8" r="6.35" fill="none" stroke="currentColor" stroke-width="1.15" />
              <rect class="shortcut-btn-stop-core" x="4.75" y="4.75" width="6.5" height="6.5" rx="1.6" fill="currentColor" />
            </svg>
            {isTransport && appendableQueuedTransportEntries.length > 0 && (
              <span class="shortcut-btn-stop-queue-count" aria-hidden="true">
                {appendableQueuedTransportEntries.length > 99 ? '99+' : appendableQueuedTransportEntries.length}
              </span>
            )}
          </button>
        );
        const targetMachineControl = (
          <>
            <div class="shortcuts-target-machine" ref={targetMachineRef}>
              <button
                ref={targetMachineButtonRef}
                type="button"
                class={`shortcut-btn shortcut-btn-target-machine${liveSelectedTargetMachine ? ' is-locked' : ''}`}
                data-testid="target-machine-btn"
                aria-haspopup="menu"
                aria-expanded={targetMachineOpen}
                disabled={disabled}
                title={liveSelectedTargetMachine
                  ? `${t('target_machine.menu_title')}: ${liveSelectedTargetMachine.displayName}`
                  : t('target_machine.button_title')}
                aria-label={liveSelectedTargetMachine
                  ? `${t('target_machine.menu_title')}: ${liveSelectedTargetMachine.displayName}`
                  : t('target_machine.button_title')}
                onClick={() => {
                  setTargetMachineOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setLocalNodeInstallError(null);
                      void refetchMachines();
                      refreshLocalNodeStatus();
                    }
                    return next;
                  });
                }}
              >
                <span class="shortcut-btn-target-machine-icon" aria-hidden="true">
                  {liveSelectedTargetMachine ? '💻' : '🤖'}
                </span>
                <span class="shortcut-btn-target-machine-label">
                  {liveSelectedTargetMachine ? liveSelectedTargetMachine.displayName : t('target_machine.agent_badge')}
                </span>
                <span class="shortcut-btn-auto-caret" aria-hidden="true">▾</span>
              </button>
              {liveSelectedTargetMachine && (
                <button
                  type="button"
                  class="shortcut-btn-target-machine-clear"
                  data-testid="target-machine-reset"
                  title={t('target_machine.reset_to_agent')}
                  aria-label={t('target_machine.reset_to_agent')}
                  onClick={() => setCurrentTargetMachine(null)}
                >×</button>
              )}
            </div>
            {targetMachineOpen && typeof document !== 'undefined' && createPortal(
              <div
                ref={targetMachineDropdownRef}
                class="menu-dropdown target-machine-dropdown"
                role="menu"
                data-testid="target-machine-menu"
                aria-label={t('target_machine.menu_title')}
                style={targetMachineDropdownStyle}
              >
                <div class="target-machine-menu-header">{t('target_machine.menu_title')}</div>
                {targetMenuPinned.pinned.length > 0 && (
                  <div class="controls-machine-pinned">
                    {targetMenuPinned.pinned.map((entry) => {
                      const isMerged = entry.kind === 'this_computer_agent_node';
                      const isAgent = entry.kind === 'agent_node';
                      const isSelected = isAgent || isMerged
                        ? liveSelectedTargetMachine === null
                        : Boolean(entry.nodeId && liveSelectedTargetMachine?.nodeId === entry.nodeId);
                      const rowLabel = entry.kind === 'this_computer'
                        ? t('target_machine.this_computer')
                        : isMerged
                          ? t('target_machine.this_computer_agent_node')
                          : t('target_machine.agent_node');
                      const subLabel = entry.boundToDifferentServer
                        ? t('target_machine.different_server', { origin: entry.identityServerOrigin ?? '' })
                        : entry.unsupportedPlatform
                          ? t('target_machine.unsupported_platform')
                          : entry.machine
                            ? `${entry.machine.displayName} · ${entry.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}`
                            : entry.nodeId
                              ? entry.nodeId
                              : (isAgent || isMerged)
                                ? (entry.agentServerName ? `${entry.agentServerName} · ${t('target_machine.pure_daemon_hint')}` : t('target_machine.pure_daemon_hint'))
                                : null;
                      const canSelect = isAgent || isMerged || Boolean(entry.nodeId);
                      const rdMachine = entry.machine && canOpenRemoteDesktopMachine(entry.machine) ? entry.machine : null;
                      return (
                        <div key={entry.kind} class="target-machine-row-wrap">
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            class={`menu-item target-machine-row${isSelected ? ' menu-item-active' : ''}`}
                            data-testid={`target-machine-pinned-${entry.kind}`}
                            disabled={!canSelect && !entry.needsInstall && !entry.canRebindToCurrentServer}
                            onClick={() => {
                              if (isAgent || isMerged) {
                                setCurrentTargetMachine(null);
                                setTargetMachineOpen(false);
                              } else if (entry.nodeId) {
                                setCurrentTargetMachine({
                                  nodeId: entry.nodeId,
                                  displayName: entry.displayName || rowLabel,
                                });
                                setTargetMachineOpen(false);
                              } else if (entry.needsInstall || entry.canRebindToCurrentServer) {
                                void handleEnableThisComputer('target', entry.canRebindToCurrentServer ? (entry.identityServerOrigin ?? '') : null);
                              }
                            }}
                          >
                            <span class="target-machine-row-main">
                              <span class="target-machine-row-title">
                                <span aria-hidden="true">{entry.kind === 'this_computer' ? '💻 ' : isMerged ? '💻 · 🤖 ' : '🤖 '}</span>
                                <span>{rowLabel}</span>
                                {entry.online !== null && (
                                  <span
                                    class="target-machine-status-dot"
                                    style={{ background: entry.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)' }}
                                    title={entry.online ? t('machine.online') : t('machine.offline')}
                                  />
                                )}
                              </span>
                              {entry.machine?.remark && (
                                <span class="target-machine-row-remark server-remark-subtitle" title={entry.machine.remark}>
                                  {entry.machine.remark}
                                </span>
                              )}
                              {subLabel && <span class="target-machine-row-sub">{subLabel}</span>}
                              {!isMerged && (entry.needsInstall || entry.canRebindToCurrentServer) && (
                                <span class="target-machine-install-cta">
                                  {localNodeStatus?.installing
                                    ? t('target_machine.enabling')
                                    : pendingLocalNodeActivation
                                      ? t('target_machine.waiting_online')
                                      : entry.canRebindToCurrentServer
                                        ? t('target_machine.rebind_this_computer_cta')
                                        : t('target_machine.enable_this_computer')}
                                </span>
                              )}
                            </span>
                            <span class="target-machine-row-check" aria-hidden="true">{isSelected ? '✓' : ''}</span>
                          </button>
                          {isMerged && (entry.needsInstall || entry.canRebindToCurrentServer) && (
                            <button
                              type="button"
                              class="target-machine-inline-install-btn"
                              data-testid="target-machine-enable-this-computer"
                              disabled={Boolean(localNodeStatus?.installing || pendingLocalNodeActivation)}
                              onClick={() => {
                                void handleEnableThisComputer('target', entry.canRebindToCurrentServer ? (entry.identityServerOrigin ?? '') : null);
                              }}
                            >
                              {localNodeStatus?.installing
                                ? t('target_machine.enabling')
                                : pendingLocalNodeActivation
                                  ? t('target_machine.waiting_online')
                                  : entry.canRebindToCurrentServer
                                    ? t('target_machine.rebind_this_computer_cta')
                                    : t('target_machine.enable_this_computer')}
                            </button>
                          )}
                          {rdMachine && (
                            <button
                              type="button"
                              class="target-machine-rd-btn"
                              title={t('target_machine.open_remote_desktop')}
                              aria-label={`${t('target_machine.open_remote_desktop')}: ${rdMachine.displayName}`}
                              onClick={() => {
                                setTargetMachineOpen(false);
                                handleOpenMachineRemoteDesktop(rdMachine);
                              }}
                            >🖥</button>
                          )}
                        </div>
                      );
                    })}
                    {pendingLocalNodeActivation && (
                      <div class="target-machine-install-status" role="status" data-testid="target-machine-waiting-online">
                        {t('target_machine.waiting_online')}
                      </div>
                    )}
                    {localNodeInstallError && (
                      <div class="target-machine-install-error" role="alert">{localNodeInstallError}</div>
                    )}
                  </div>
                )}
                {machineGroups.length > 0 && (
                  <div class="controlled-nodes-group-filter controls-machine-group-filter" role="tablist" aria-label={t('controlled_nodes.group_filter_label')}>
                    <MachineGroupTabs
                      machines={machineAll}
                      group={activeMachineGroup}
                      onSelect={(nextGroup) => setMachineGroup(nextGroup)}
                      testIdPrefix="target-machine-group"
                    />
                  </div>
                )}
                {targetMenuMachines.length > 0 ? (
                  <>
                    <div class="target-machine-section-label">{t('target_machine.other_machines')}</div>
                    {targetMenuMachines.map((m) => {
                      const isSelected = Boolean(m.nodeId && liveSelectedTargetMachine?.nodeId === m.nodeId);
                      const rdMachine = canOpenRemoteDesktopMachine(m) ? m : null;
                      return (
                        <div key={m.serverId} class="target-machine-row-wrap">
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            class={`menu-item target-machine-row${isSelected ? ' menu-item-active' : ''}`}
                            data-target-machine-node-id={m.nodeId}
                            disabled={!m.nodeId}
                            onClick={() => {
                              if (!m.nodeId) return;
                              setCurrentTargetMachine({ nodeId: m.nodeId, displayName: m.displayName });
                              setTargetMachineOpen(false);
                            }}
                          >
                            <span class="target-machine-row-main">
                              <span class="target-machine-row-title">
                                <span
                                  class="target-machine-status-dot"
                                  style={{ background: m.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)' }}
                                  title={m.online ? t('machine.online') : t('machine.offline')}
                                />
                                <span>{m.displayName}</span>
                              </span>
                              {m.remark && (
                                <span class="target-machine-row-remark server-remark-subtitle" title={m.remark}>
                                  {m.remark}
                                </span>
                              )}
                              <span class="target-machine-row-sub">
                                {m.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}{!m.online ? ` · ${t('machine.offline')}` : ''}
                              </span>
                            </span>
                            <span class="target-machine-row-check" aria-hidden="true">{isSelected ? '✓' : ''}</span>
                          </button>
                          {rdMachine && (
                            <button
                              type="button"
                              class="target-machine-rd-btn"
                              title={t('target_machine.open_remote_desktop')}
                              aria-label={`${t('target_machine.open_remote_desktop')}: ${rdMachine.displayName}`}
                              onClick={() => {
                                setTargetMachineOpen(false);
                                handleOpenMachineRemoteDesktop(rdMachine);
                              }}
                            >🖥</button>
                          )}
                        </div>
                      );
                    })}
                  </>
                ) : (
                  machineAll.length === 0 && targetMenuPinned.pinned.length === 0 && (
                    <div class="target-machine-empty">{t('machine.empty')}</div>
                  )
                )}
              </div>,
              (document.fullscreenElement && targetMachineRef.current && document.fullscreenElement.contains(targetMachineRef.current))
                ? document.fullscreenElement
                : document.body,
            )}
          </>
        );
        const quickSkillsControl = (!isShellLike && Boolean(serverId)) ? (
          <button
            ref={quickSkillsBtnRef}
            type="button"
            class={`shortcut-btn shortcut-btn-icon shortcut-btn-skills${quickOpen && quickActiveTab === 'skills' ? ' is-active' : ''}${mountedSkills.length > 0 ? ' has-mounted' : ''}`}
            data-testid="quick-skills-btn"
            onClick={() => openQuickTabOrToggle('skills')}
            disabled={participantControlDisabled}
            title={mountedSkills.length > 0
              ? t('quick_input.skills_btn_tooltip_mounted', { count: mountedSkills.length })
              : t('quick_input.skills_btn_tooltip')}
            aria-label={t('quick_input.skills_btn_aria')}
            aria-haspopup="dialog"
            aria-expanded={quickOpen && quickActiveTab === 'skills'}
          >
            <SkillSparkIcon class="shortcut-btn-skills-icon" />
            <span class="shortcut-btn-skills-label">{t('quick_input.skills_btn_label')}</span>
            {mountedSkills.length > 0 && (
              <span class="shortcut-btn-skills-count" data-testid="quick-skills-count">
                {mountedSkills.length}
              </span>
            )}
          </button>
        ) : null;
        return (<div class="shortcuts-row">
        {(!compact || isTransport) && <div class={`shortcuts${isTransport ? ' shortcuts-transport' : ''}`}>
          {/* Quick input trigger — shown here (before Esc) when shell terminal hides input row */}
          {showTerminalPasteButton && (
            <>
              <button
                class="shortcut-btn shell-quick-trigger"
                title={t('quick_input.title')}
                onClick={() => openQuickTabOrToggle('quick')}
              >⚡</button>
              <button
                type="button"
                class={`shortcut-btn shortcut-btn-icon shortcut-btn-keyboard${shellKeyboardOpen ? ' is-active' : ''}`}
                data-testid="shell-virtual-keyboard-btn"
                aria-label={t('remote_desktop.mobile_keyboard')}
                aria-expanded={shellKeyboardOpen}
                aria-pressed={shellKeyboardOpen}
                title={t('remote_desktop.mobile_keyboard')}
                disabled={disabled || inputDisabled}
                onPointerDown={(e) => {
                  if (e.button !== undefined && e.button !== 0) return;
                  e.preventDefault();
                }}
                onClick={() => {
                  if (disabled || inputDisabled) return;
                  setShellKeyboardOpen((open) => !open);
                }}
              ><span aria-hidden="true">⌨</span></button>
              <button
                ref={terminalPasteButtonRef}
                type="button"
                class="shortcut-btn shortcut-btn-icon shortcut-btn-paste"
                data-testid="terminal-paste-btn"
                data-native-paste-overlay={terminalNativePasteOverlayActive ? 'active' : undefined}
                aria-label={t('session.paste')}
                title={t('session.paste')}
                disabled={disabled || inputDisabled}
                onPointerDown={(e) => {
                  if (e.button !== undefined && e.button !== 0) return;
                  e.preventDefault();
                }}
                onClick={handleTerminalPasteClick}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                  style={terminalNativePasteOverlayActive ? { opacity: 0 } : undefined}
                >
                  <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
                  <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                </svg>
              </button>
            </>
          )}
          {/* Transport sessions: Stop + Target Machine + Skills; full terminal sessions: shortcuts + Stop + Target Machine + Skills */}
          {isTransport ? (
            <>
              {stopControl}
              {targetMachineControl}
              {quickSkillsControl}
            </>
          ) : (
            <>
              {SHORTCUTS.map((s) => {
                // Mobile: collapse the separate ↑/↓ buttons into one drag D-pad
                // (rendered once at the ↑ slot; ↓ is folded in). It sends the
                // same standard arrow sequences down the same handleShortcut path,
                // so ncdu/vim/less TUI handling is inherited unchanged, and adds
                // left/right. Desktop keeps the discrete buttons.
                if (isMobileLayout && s.data === DPAD_ARROW_SEQUENCES.down) return null;
                if (isMobileLayout && s.data === DPAD_ARROW_SEQUENCES.up) {
                  return (
                    <MobileDpad
                      key="dpad"
                      disabled={disabled}
                      title={t('chat.dpad.title')}
                      ariaLabel={t('chat.dpad.title')}
                      onDirection={(seq) => handleShortcut(seq)}
                    />
                  );
                }
                return (
                  <button
                    key={s.label}
                    class={`shortcut-btn${s.wide ? ' shortcut-btn-wide' : ''}`}
                    title={s.title}
                    disabled={disabled}
                    onClick={() => handleShortcut(s.data)}
                  >
                    {s.label}
                  </button>
                );
              })}
              {stopControl}
              {targetMachineControl}
              {quickSkillsControl}
            </>
          )}
          <ComposerTargetBubble
            visibleBase={showComposerTargetBase}
            composerFocusedRef={composerFocusedRef}
            subscribeFocus={subscribeComposerFocus}
            composerTargetPath={composerTargetPath}
            composerParentName={composerParentName}
            composerTargetName={composerTargetName}
          />
        </div>}
        {/* Compact terminal sessions omit .shortcuts keys while keeping Stop + Target Machine + Skills adjacent */}
        {!isTransport && compact && (
          <div class="shortcuts-terminal-stop-group">
            {stopControl}
            {targetMachineControl}
            {quickSkillsControl}
          </div>
        )}

        {!isShellLike && (
        <div class={`shortcuts-meta-scroll${autoOpen || modelOpen || thinkingOpen ? ' has-open-menu' : ''}`}>
        {/* Quick peer delegation reuses the ordinary @agent orchestration path.
            It stays separate from automatic supervision state and remains
            visible while Auto is off. */}
        {canQuickViewSupervision && (
          <div class="shortcuts-model shortcuts-model-supervision" ref={autoRef}>
            {!nonDeveloperMode ? (
              <>
                <button
                  class={`shortcut-btn shortcut-btn-auto ${quickAutoModeClass}`}
                  onClick={() => setAutoOpen((open) => !open)}
                  disabled={participantControlDisabled}
                  title={t('session.supervision.quickTitle')}
                  aria-label={t('session.supervision.quickLabel')}
                  aria-haspopup="menu"
                  aria-expanded={autoOpen}
                >
                  <span
                    class="shortcut-btn-auto-dot"
                    aria-hidden="true"
                  />
                  <span class="shortcut-btn-auto-label">{quickSupervisionLabel}</span>
                  <span class="shortcut-btn-auto-caret" aria-hidden="true">▾</span>
                </button>
                <SupervisionHeartbeatBadge
                  mode={quickSupervisionMode}
                  heartbeat={activeSession?.supervisionHeartbeat}
                />
                {canQuickViewSupervision && autoOpen && (
                  <div class="menu-dropdown menu-dropdown-auto">
                    <button
                      class={`menu-item ${quickSupervisionMode === SUPERVISION_MODE.OFF ? 'menu-item-active' : ''}`}
                      onClick={() => { void handleQuickSupervisionModeSelect(SUPERVISION_MODE.OFF); }}
                      disabled={!canQuickControlSupervision}
                    >
                      {quickSupervisionMode === SUPERVISION_MODE.OFF ? '● ' : '○ '}{t('session.supervision.mode.off')}
                    </button>
                    <button
                      class={`menu-item ${quickSupervisionMode === SUPERVISION_MODE.SUPERVISED_AUDIT ? 'menu-item-active' : ''}`}
                      onClick={() => { void handleQuickSupervisionModeSelect(SUPERVISION_MODE.SUPERVISED_AUDIT); }}
                      disabled={!canQuickControlSupervision}
                    >
                      {quickSupervisionMode === SUPERVISION_MODE.SUPERVISED_AUDIT ? '● ' : '○ '}{t('session.supervision.mode.supervised_audit')}
                    </button>
                    {canQuickPeerAudit && (
                      <>
                        <div class="menu-divider" />
                        <button
                          type="button"
                          class="menu-item"
                          data-testid="peer-audit-menu-item"
                          onClick={() => {
                            setAutoOpen(false);
                            setQuickDelegationError(null);
                            setPeerAuditOpen(true);
                          }}
                          disabled={participantControlDisabled || peerAuditOpen}
                          title={t('peerAuditQuick.tooltip')}
                        >
                          {t('peerAuditQuick.iconLabel')}
                        </button>
                      </>
                    )}
                    {!!onSettings && canOpenSessionSettings && (
                      <>
                        <div class="menu-divider" />
                        <button
                          class="menu-item"
                          onClick={() => {
                            setAutoOpen(false);
                            onSettings?.({ surface: 'supervision' });
                          }}
                        >
                          {t('session.supervision.settingsTitle')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                class={`shortcut-btn shortcut-btn-nondev-supervision ${isNonDevSupervisionActive ? 'is-on' : 'is-off'}`}
                data-testid="nondev-supervision-toggle"
                aria-pressed={isNonDevSupervisionActive}
                disabled={participantControlDisabled || !canQuickControlSupervision || isPairEngineDisabledByDeployment}
                onClick={() => {
                  const next = isNonDevSupervisionActive
                    ? SUPERVISION_MODE.OFF
                    : SUPERVISION_MODE.SUPERVISED_AUDIT;
                  void handleQuickSupervisionModeSelect(next);
                }}
                title={t('non_dev_mode.supervision_toggle_hint')}
              >
                <span class="shortcut-btn-auto-dot" aria-hidden="true" />
                <span>
                  {isNonDevSupervisionActive
                    ? t('non_dev_mode.supervision_on')
                    : t('non_dev_mode.supervision_off')}
                </span>
              </button>
            )}
          </div>
        )}

        {canQuickPeerAudit && peerAuditOpen && auditedSessionName && typeof document !== 'undefined' && createPortal(
          <div
            class="peer-audit-overlay"
            data-testid="peer-audit-overlay"
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setQuickDelegationError(null);
                setPeerAuditOpen(false);
              }
            }}
          >
            <div
              class="peer-audit-modal"
              data-testid="peer-audit-modal"
              role="dialog"
              aria-modal="true"
            >
              <QuickAgentDelegationDialog
                currentSessionName={auditedSessionName}
                candidates={quickDelegationCandidates}
                error={quickDelegationError}
                onClose={() => {
                  setQuickDelegationError(null);
                  setPeerAuditOpen(false);
                }}
                onDispatch={handleQuickAgentDelegationDispatch}
              />
            </div>
          </div>,
          document.body,
        )}

        {/* Model selector — outside overflow-x scroll area so dropdown isn't clipped */}
        {showOpenSpecControl && (
          <div class="shortcuts-model" ref={openSpecRef}>
            <button
              class="shortcut-btn"
              ref={openSpecButtonRef}
              onClick={() => {
                setOpenSpecOpen((open) => {
                  const next = !open;
                  if (!next) {
                    clearOpenSpecRequestTimer();
                    openSpecRequestIdRef.current = null;
                    openSpecTaskStatsRequestIdRef.current = null;
                    setOpenSpecLoading(false);
                    setOpenSpecAuditMenu(null);
                    setOpenSpecProposeMenuOpen(false);
                    setOpenSpecExecuteMenu(null);
                  }
                  if (next) refreshOpenSpecChanges();
                  return next;
                });
              }}
              disabled={disabled}
              title={t('openspec.changes_title')}
              style={{ color: 'var(--light-warn, #f97316)', fontSize: 10, fontWeight: 600 }}
            >
              {t('openspec.title')}
            </button>
            {openSpecOpen && renderOpenSpecDropdown(
              <>
                <div class="openspec-dropdown-scroll">
                <div class="p2p-menu-section-label openspec-section-label">{t('openspec.changes')}</div>
                {openSpecLoading && (
                  <div class="p2p-menu-section-label openspec-section-meta">{t('common.loading')}</div>
                )}
                {!openSpecLoading && openSpecError && openSpecChanges.length === 0 && (
                  <div class="p2p-menu-section-label openspec-section-meta openspec-section-error">
                    {openSpecError}
                  </div>
                )}
                {!openSpecLoading && !openSpecError && openSpecChanges.length === 0 && (
                  <div class="p2p-menu-section-label openspec-section-meta">{t('openspec.empty')}</div>
                )}
                {openSpecChanges.length > 0 && openSpecChanges.map((change) => {
                  const changeName = change.name;
                  return (
                  <OpenSpecChangeRow
                    key={changeName}
                    changeName={changeName}
                    taskStats={change.taskStats}
                    mobile={isOpenSpecMobile}
                    expanded={openSpecExpandedChange === changeName}
                    auditMenuOpen={openSpecAuditMenu === changeName}
                    onAppendReference={() => {
                      if (!openSpecChangesPath) return;
                      appendToInput([toComposerReference(`${openSpecChangesPath}/${changeName}`)]);
                      setOpenSpecAuditMenu(null);
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecAutoLauncherChange(null);
                      setOpenSpecOpen(false);
                    }}
                    onOpenFolder={() => openOpenSpecChangeFolder(changeName)}
                    onToggleExpanded={() => {
                      setOpenSpecAuditMenu(null);
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecExecuteMenu(null);
                      setOpenSpecAutoLauncherChange(null);
                      setOpenSpecExpandedChange((current) => current === changeName ? null : changeName);
                    }}
                    onToggleAuditMenu={() => {
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecExecuteMenu(null);
                      setOpenSpecAutoLauncherChange(null);
                      setOpenSpecAuditMenu((current) => current === changeName ? null : changeName);
                    }}
                    onAuditImplementation={() => {
                      if (!openSpecChangesPath) return;
                      const reference = toComposerReference(`${openSpecChangesPath}/${changeName}`);
                      insertOpenSpecPrompt('audit_implementation', reference);
                      setOpenSpecAuditMenu(null);
                      setOpenSpecOpen(false);
                    }}
                    onAuditSpec={() => {
                      if (!openSpecChangesPath) return;
                      const reference = toComposerReference(`${openSpecChangesPath}/${changeName}`);
                      insertOpenSpecPrompt('audit_spec', reference);
                      setOpenSpecAuditMenu(null);
                      setOpenSpecOpen(false);
                    }}
                    onImplement={() => {
                      if (!openSpecChangesPath) return;
                      const reference = toComposerReference(`${openSpecChangesPath}/${changeName}`);
                      insertOpenSpecPrompt('implement', reference);
                      setOpenSpecAuditMenu(null);
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecOpen(false);
                    }}
                    onAchieve={() => {
                      if (!openSpecChangesPath) return;
                      const reference = toComposerReference(`${openSpecChangesPath}/${changeName}`);
                      sendOpenSpecPrompt(t('openspec.achieve_prompt', { reference }));
                      setOpenSpecAuditMenu(null);
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecOpen(false);
                    }}
                    onAuto={() => openOpenSpecAutoLauncher(changeName)}
                    auditButtonRef={(el) => {
                      if (el) openSpecAuditButtonRefs.current.set(changeName, el);
                      else openSpecAuditButtonRefs.current.delete(changeName);
                    }}
                    renderAuditSubmenu={(content, minWidth) => renderOpenSpecSubmenu(
                      content,
                      openSpecAuditButtonRefs.current.get(changeName) ?? null,
                      minWidth,
                    )}
                    executeMenuOpen={openSpecExecuteMenu === changeName}
                    onToggleExecuteMenu={() => {
                      setOpenSpecAuditMenu(null);
                      setOpenSpecProposeMenuOpen(false);
                      setOpenSpecAutoLauncherChange(null);
                      setOpenSpecExecuteMenu((current) => current === changeName ? null : changeName);
                    }}
                    executeButtonRef={(el) => {
                      if (el) openSpecExecuteButtonRefs.current.set(changeName, el);
                      else openSpecExecuteButtonRefs.current.delete(changeName);
                    }}
                    renderExecuteSubmenu={(content, minWidth) => renderOpenSpecSubmenu(
                      content,
                      openSpecExecuteButtonRefs.current.get(changeName) ?? null,
                      minWidth,
                    )}
                    executeMenuContent={buildOpenSpecExecuteMenuContent(changeName)}
                  />
                  );
                })}
                </div>
                <OpenSpecAutoDeliverLauncher
                  open={!!openSpecAutoLauncherChange}
                  changeName={openSpecAutoLauncherChange}
                  dispatching={openSpecAutoDispatching}
                  onClose={() => {
                    cancelOpenSpecAutoDispatch();
                    setOpenSpecAutoLauncherChange(null);
                  }}
                  onLaunch={launchOpenSpecAutoDeliver}
                />
                <div class="openspec-dropdown-footer">
                  <div class="openspec-change-action-wrap openspec-footer-action-wrap">
                    <button
                      class="btn btn-secondary openspec-change-action-btn"
                      style={{ width: '100%', justifyContent: 'center' }}
                      ref={(el) => {
                        openSpecProposeButtonRef.current = el;
                      }}
                      onClick={() => {
                        setOpenSpecAuditMenu(null);
                        setOpenSpecAutoLauncherChange(null);
                        setOpenSpecExecuteMenu(null);
                        setOpenSpecProposeMenuOpen((open) => !open);
                      }}
                    >
                      {t('openspec.propose_action')}
                    </button>
                    {openSpecProposeMenuOpen && renderOpenSpecSubmenu(
                      <>
                        <button
                          class="menu-item"
                          onClick={() => {
                            insertOpenSpecPrompt('propose_from_discussion');
                            setOpenSpecAuditMenu(null);
                            setOpenSpecProposeMenuOpen(false);
                            setOpenSpecOpen(false);
                          }}
                        >
                          {t('openspec.propose_from_discussion_action')}
                        </button>
                        <button
                          class="menu-item"
                          onClick={() => {
                            insertOpenSpecPrompt('propose_from_description');
                            setOpenSpecAuditMenu(null);
                            setOpenSpecProposeMenuOpen(false);
                            setOpenSpecOpen(false);
                          }}
                        >
                          {t('openspec.propose_from_description_action')}
                        </button>
                      </>,
                      openSpecProposeButtonRef.current,
                      220,
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        {isClaudeCode && (
          <div class="shortcuts-model" ref={modelRef}>
            <button
              class="shortcut-btn"
              data-testid="session-model-trigger"
              ref={modelButtonRef}
              onClick={() => toggleModelMenu({
                refreshDynamic: activeSession?.agentType === 'claude-code-sdk',
              })}
              disabled={effectiveModelSwitchDisabled}
              title={displayedClaudeModel ? `Model: ${displayedClaudeModel}` : 'Model: Unknown — tap to select'}
              style={{ color: displayedClaudeModel ? 'var(--light-info, #a78bfa)' : 'var(--light-text-muted, #6b7280)', fontSize: 10 }}
            >
              {quickSdkSwitching
                ? t('session.quickSwitch.switching')
                : (claudePinnedModel ? (shortModelLabel(claudePinnedModel) ?? claudePinnedModel) : (displayedClaudeModel ?? 'unknown'))}
            </button>
            {modelOpen && renderModelDropdown(
              <QuickSdkModelMenu
                ws={ws}
                activeSession={activeSession}
                serverId={serverId}
                subSessionId={subSessionId}
                modelOpen={modelOpen}
                splitAllowed={quickSdkSplitAllowed}
                disabled={effectiveModelSwitchDisabled}
                switching={quickSdkSwitching}
                onSwitchingChange={setQuickSdkSwitching}
                currentSdk={activeSession?.agentType ?? 'claude-code'}
                currentModel={displayedClaudeModel}
                sameSdkItems={claudeModelSuggestions.map((m) => ({
                  id: m,
                  label: m.charAt(0).toUpperCase() + m.slice(1),
                }))}
                onSelectSameSdkModel={(m) => handleModelSelect(m as ModelChoice)}
                {...sameSdkRefreshProps}
                onClose={() => setModelOpen(false)}
                onAfterAction={onAfterAction}
                onSessionSaved={onSessionSaved}
                getLiveSession={resolveLiveSession}
                onSessionSwitchCommit={onSessionSwitchCommit}
                onOpenCcPresetManager={onOpenCcPresetManager}
                onSwitchError={showSendWarning}
              />
            )}
          </div>
        )}
        {isCodex && (
          <div class="shortcuts-model" ref={modelRef}>
            <button
              class="shortcut-btn"
              data-testid="session-model-trigger"
              ref={modelButtonRef}
              onClick={() => toggleModelMenu({
                refreshDynamic: activeSession?.agentType === 'codex-sdk',
              })}
              disabled={effectiveModelSwitchDisabled}
              title={displayedCodexModel ? `Model: ${displayedCodexModel}` : 'Model: default — tap to select'}
              style={{ color: displayedCodexModel ? 'var(--light-success, #34d399)' : 'var(--light-text-muted, #6b7280)', fontSize: 10 }}
            >
              {quickSdkSwitching
                ? t('session.quickSwitch.switching')
                : (shortModelLabel(displayedCodexModel) ?? displayedCodexModel ?? 'default')}
            </button>
            {modelOpen && renderModelDropdown(
              <QuickSdkModelMenu
                ws={ws}
                activeSession={activeSession}
                serverId={serverId}
                subSessionId={subSessionId}
                modelOpen={modelOpen}
                splitAllowed={quickSdkSplitAllowed}
                disabled={effectiveModelSwitchDisabled}
                switching={quickSdkSwitching}
                onSwitchingChange={setQuickSdkSwitching}
                currentSdk={activeSession?.agentType ?? 'codex'}
                currentModel={displayedCodexModel}
                sameSdkItems={codexModelSuggestions.map((m) => ({ id: m }))}
                onSelectSameSdkModel={(m) => handleCodexModelSelect(m as CodexModelChoice)}
                {...sameSdkRefreshProps}
                onClose={() => setModelOpen(false)}
                onAfterAction={onAfterAction}
                onSessionSaved={onSessionSaved}
                getLiveSession={resolveLiveSession}
                onSessionSwitchCommit={onSessionSwitchCommit}
                onOpenCcPresetManager={onOpenCcPresetManager}
                onSwitchError={showSendWarning}
              />
            )}
          </div>
        )}
        {!nonDeveloperMode && isCodex && isCodexFastServiceTier(activeSession?.serviceTier) && (
          <button
            class="shortcut-btn shortcut-btn-fast-warning"
            onClick={() => {
              sendSessionMessage(CODEX_FAST_OFF_COMMAND);
              onAfterAction?.();
            }}
            title={t('session.codex_fast_mode_hint')}
          >
            <span aria-hidden="true">⚡</span>
            {t('session.codex_fast_mode')}
          </button>
        )}
        {isQwen && (
          <div class="shortcuts-model" ref={modelRef}>
            <button
              class="shortcut-btn"
              data-testid="session-model-trigger"
              ref={modelButtonRef}
              onClick={() => setModelOpen((o) => !o)}
              disabled={effectiveModelSwitchDisabled}
              title={qwenModel
                ? t('session.qwen_model_title', { tier: qwenTierLabel, model: qwenModel })
                : t('session.qwen_source_title', { tier: qwenTierLabel })}
              style={{ color: qwenModel ? 'var(--light-warn, #f59e0b)' : 'var(--light-text-muted, #6b7280)', fontSize: 10 }}
            >
              {quickSdkSwitching ? t('session.quickSwitch.switching') : qwenTierLabel}
            </button>
            {modelOpen && renderModelDropdown(
              <QuickSdkModelMenu
                ws={ws}
                activeSession={activeSession}
                serverId={serverId}
                subSessionId={subSessionId}
                modelOpen={modelOpen}
                splitAllowed={quickSdkSplitAllowed}
                disabled={effectiveModelSwitchDisabled}
                switching={quickSdkSwitching}
                onSwitchingChange={setQuickSdkSwitching}
                currentSdk={activeSession?.agentType ?? 'qwen'}
                currentModel={qwenModel}
                sameSdkItems={qwenChoices.map((m) => ({
                  id: m.id,
                  title: m.description || m.id,
                }))}
                onSelectSameSdkModel={(m) => handleQwenModelSelect(m as QwenModelChoice)}
                {...sameSdkRefreshProps}
                onClose={() => setModelOpen(false)}
                onAfterAction={onAfterAction}
                onSessionSaved={onSessionSaved}
                getLiveSession={resolveLiveSession}
                onSessionSwitchCommit={onSessionSwitchCommit}
                onOpenCcPresetManager={onOpenCcPresetManager}
                onSwitchError={showSendWarning}
              />
            )}
          </div>
        )}
        {supportsGenericTransportModelSelect && (
          <div class="shortcuts-model" ref={modelRef}>
            <button
              class="shortcut-btn"
              data-testid="session-model-trigger"
              ref={modelButtonRef}
              onClick={() => toggleModelMenu({ refreshDynamic: true })}
              disabled={effectiveModelSwitchDisabled}
              title={genericTransportModel ? `Model: ${genericTransportModel}` : 'Model: default — tap to select'}
              style={{ color: genericTransportModel ? 'var(--light-success, #34d399)' : 'var(--light-text-muted, #6b7280)', fontSize: 10 }}
            >
              {quickSdkSwitching
                ? t('session.quickSwitch.switching')
                : (shortModelLabel(genericTransportModel) ?? genericTransportModel ?? 'default')}
            </button>
            {modelOpen && renderModelDropdown(
              <QuickSdkModelMenu
                ws={ws}
                activeSession={activeSession}
                serverId={serverId}
                subSessionId={subSessionId}
                modelOpen={modelOpen}
                splitAllowed={quickSdkSplitAllowed}
                disabled={effectiveModelSwitchDisabled}
                switching={quickSdkSwitching}
                onSwitchingChange={setQuickSdkSwitching}
                currentSdk={activeSession?.agentType ?? ''}
                currentModel={genericTransportModel}
                sameSdkItems={genericTransportModelSuggestions.map((m) => {
                  const info = dynamicTransportModels.models.find((entry) => entry.id === m);
                  const desc = typeof info?.description === 'string' ? info.description.trim() : '';
                  if (!desc || !info) return { id: m };
                  const formatted = formatTransportModelLabel(info);
                  return { id: m, label: formatted, title: formatted };
                })}
                onSelectSameSdkModel={handleGenericTransportModelSelect}
                {...sameSdkRefreshProps}
                onClose={() => setModelOpen(false)}
                onAfterAction={onAfterAction}
                onSessionSaved={onSessionSaved}
                getLiveSession={resolveLiveSession}
                onSessionSwitchCommit={onSessionSwitchCommit}
                onOpenCcPresetManager={onOpenCcPresetManager}
                onSwitchError={showSendWarning}
              />
            )}
          </div>
        )}
        {showFallbackModelTrigger && activeSession && (
          <div class="shortcuts-model" ref={modelRef}>
            {(() => {
              const choice = findQuickSdkCatalogChoice(
                activeSession.agentType,
                subSessionId ? 'sub-session' : 'new-session',
              );
              const sdkLabel = choice ? getSessionAgentLabel(t, choice) : activeSession.agentType;
              return (
                <button
                  class="shortcut-btn"
                  data-testid="session-model-trigger"
                  ref={modelButtonRef}
                  onClick={() => toggleModelMenu({ refreshDynamic: false })}
                  disabled={effectiveModelSwitchDisabled}
                  title={`SDK: ${sdkLabel}`}
                  style={{ color: 'var(--light-info, #22d3ee)', fontSize: 10 }}
                >
                  {quickSdkSwitching ? t('session.quickSwitch.switching') : (shortModelLabel(genericTransportModel) ?? genericTransportModel ?? sdkLabel)}
                </button>
              );
            })()}
            {modelOpen && renderModelDropdown(
              <QuickSdkModelMenu
                ws={ws}
                activeSession={activeSession}
                serverId={serverId}
                subSessionId={subSessionId}
                modelOpen={modelOpen}
                splitAllowed={quickSdkSplitAllowed}
                disabled={effectiveModelSwitchDisabled}
                switching={quickSdkSwitching}
                onSwitchingChange={setQuickSdkSwitching}
                currentSdk={activeSession.agentType}
                currentModel={genericTransportModel}
                sameSdkItems={genericTransportModel ? [{ id: genericTransportModel }] : []}
                onSelectSameSdkModel={() => setModelOpen(false)}
                {...sameSdkRefreshProps}
                onClose={() => setModelOpen(false)}
                onAfterAction={onAfterAction}
                onSessionSaved={onSessionSaved}
                getLiveSession={resolveLiveSession}
                onSessionSwitchCommit={onSessionSwitchCommit}
                onOpenCcPresetManager={onOpenCcPresetManager}
                onSwitchError={showSendWarning}
              />
            )}
          </div>
        )}
        {!nonDeveloperMode && supportsThinking && (
          <div class="shortcuts-model" ref={thinkingRef}>
            <button
              class="shortcut-btn"
              onClick={() => setThinkingOpen((o) => !o)}
              disabled={participantControlDisabled}
              title={currentThinking ? t('session.thinking_title', { value: currentThinking }) : t('session.thinking')}
              style={{ color: currentThinking ? 'var(--light-info, #38bdf8)' : 'var(--light-text-muted, #6b7280)', fontSize: 10 }}
            >
              {currentThinking ?? t('session.thinking')}
            </button>
            {thinkingOpen && (
              <div class="menu-dropdown">
                {thinkingLevels.map((level) => (
                  <button
                    key={level}
                    class={`menu-item ${currentThinking === level ? 'menu-item-active' : ''}`}
                    onClick={() => handleThinkingSelect(level)}
                  >
                    {currentThinking === level ? '● ' : '○ '}{formatEffortLevel(level)}{level === 'ultra' ? ` — ${t('session.thinking_ultra_hint')}` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* P2P mode selector — hidden for shell/script sessions or Non-Developer Mode */}
        {!nonDeveloperMode && !isShellLike && <div class="shortcuts-model" ref={p2pRef}>
          <button
            class={`shortcut-btn p2p-mode-btn${p2pMode === 'solo' ? ' p2p-mode-btn-solo' : ''}`}
            data-onboarding="p2p-mode"
            onClick={() => {
              setP2pOpen((o) => !o);
            }}
            disabled={participantControlDisabled}
            title={p2pMode === 'solo' ? getP2pModeLabel('solo', t) : `${t('p2p.team_button', 'Team')}: ${getP2pModeLabel(p2pMode, t)}`}
            style={{ color: getP2pModeColor(p2pMode), fontSize: 10, fontWeight: p2pMode === 'solo' ? 600 : 700 }}
          >
            {p2pMode === 'solo' ? getP2pModeLabel('solo', t) : `${t('p2p.team_button', 'Team')}:${getP2pModeLabel(p2pMode, t)}`}
          </button>
          <button
            class="shortcut-btn p2p-settings-btn"
            onClick={() => { setP2pOpen(false); openP2pConfigPanel('participants'); }}
            disabled={participantControlDisabled}
            title={t('p2p.settings_title')}
            aria-label={t('p2p.settings_button')}
          >
            <span class="p2p-settings-icon" aria-hidden="true">⚙</span>
          </button>
          {p2pOpen && renderP2pDropdown(
            <>
              <div
                class="p2p-dropdown-rounds"
                data-testid="p2p-dropdown-rounds"
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span class="p2p-menu-section-label" style={{ padding: 0 }}>{t('p2p.settings_rounds')}</span>
                  <span
                    class="p2p-dropdown-rounds-hint"
                    title={t('p2p.settings_rounds_explanation')}
                    style={{ fontSize: 10, whiteSpace: 'normal', textAlign: 'right' }}
                  >
                    {t('p2p.settings_rounds_hint')}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: `repeat(${P2P_DROPDOWN_ROUND_OPTIONS.length}, minmax(0, 1fr))`, gap: 6 }}>
                  {P2P_DROPDOWN_ROUND_OPTIONS.map((roundOption) => {
                    const active = (p2pSavedConfig?.rounds ?? 1) === roundOption;
                    return (
                      <button
                        key={roundOption}
                        type="button"
                        class={`menu-item p2p-dropdown-round ${active ? 'menu-item-active' : ''}`}
                        data-testid={`p2p-dropdown-round-${roundOption}`}
                        data-active={active ? 'true' : 'false'}
                        onClick={() => handleP2pDropdownRoundsChange(roundOption)}
                      >
                        {roundOption}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div
                class="p2p-dropdown-intro"
                title={t('p2p.dropdown.team_intro_tooltip', 'Discussion → summary → implementation → review. More rounds repeat the loop on the previous result.')}
              >
                <div class="p2p-dropdown-intro-title">{t('p2p.dropdown.team_intro_title', 'Team discussion')}</div>
                <div class="p2p-dropdown-intro-body">
                  {t('p2p.dropdown.team_intro_body', 'Agents discuss, summarize, implement, then review the result. Extra rounds repeat the loop to harden the outcome.')}
                </div>
              </div>
              <div class="menu-divider" />
              <button
                class={`menu-item ${p2pMode === 'solo' ? 'menu-item-active' : ''}`}
                onClick={() => {
                  setP2pMode('solo');
                  setP2pExcludeSameType(false);
                  setP2pOpen(false);
                }}
                style={{ color: getP2pMenuItemColor('solo', p2pMode === 'solo'), fontWeight: p2pMode === 'solo' ? 700 : 600 }}
              >
                {p2pMode === 'solo' ? '● ' : '○ '}{t('p2p.dropdown.solo_hint', 'Select a flow below to start a workflow')}
              </button>
              <div class="menu-divider" />
              {!hasConfiguredP2pParticipants && (
                <div class="p2p-menu-section-label" style={{ textTransform: 'none', letterSpacing: 'normal', color: 'var(--light-warn, #fbbf24)', marginTop: 4 }}>
                  {t('p2p.combo_requires_participants_hint')}
                </div>
              )}
              {comboMenuItems.map((key) => (
                <button
                  key={key}
                  class={`menu-item p2p-dropdown-combo-item ${isRecommendedCombo(key) ? 'p2p-dropdown-combo-recommended' : ''}`}
                  onClick={() => {
                    if (!hasConfiguredP2pParticipants) return;
                    handleDirectComboSelect(key);
                  }}
                  disabled={!hasConfiguredP2pParticipants}
                  title={!hasConfiguredP2pParticipants
                    ? t('p2p.combo_requires_participants_hint')
                    : isRecommendedCombo(key)
                      ? t('p2p.combo_recommended_hint', 'Recommended for most audit tasks.')
                      : undefined}
                  style={{ color: getP2pModeColor(key), fontSize: 12, opacity: hasConfiguredP2pParticipants ? 1 : 0.45, cursor: hasConfiguredP2pParticipants ? 'pointer' : 'not-allowed' }}
                >
                  <span class="p2p-dropdown-combo-name">○ {getP2pModeLabel(key, t)}</span>
                  {isRecommendedCombo(key) && (
                    <span class="p2p-recommended-icon" aria-hidden="true">★</span>
                  )}
                </button>
              ))}
              <div class="menu-divider" />
              <button
                class="menu-item"
                onClick={() => {
                  setP2pOpen(false);
                  openP2pConfigPanel('combos');
                }}
              >
                {t('p2p.settings_button')}
              </button>
              {p2pMode !== 'solo' && (
                <>
                  <div class="menu-divider" />
                  <button
                    class="menu-item"
                    onClick={() => setP2pExcludeSameType((v) => !v)}
                    style={{ fontSize: 11 }}
                  >
                    {p2pExcludeSameType ? '☑' : '☐'} {t('p2p.exclude_same_type')}
                  </button>
                </>
              )}
            </>
          )}
        </div>}
        </div>
        )}
      </div>); })()}

      {pendingTransportApproval && effectiveRuntimeType === 'transport' && (
        <div
          class="transport-approval-banner"
          style={{
            margin: '0 8px 4px',
            padding: '6px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            borderRadius: 8,
            border: '1px solid var(--light-border, rgba(56, 189, 248, 0.35))',
            background: 'var(--light-bg-elevated, rgba(20, 24, 31, 0.88))',
            color: 'var(--light-text, #e2e8f0)',
            fontSize: 12,
            lineHeight: 1.25,
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('session.approval.pending')}</div>
            <div style={{ color: 'var(--light-text-secondary, #cbd5e1)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {pendingTransportApproval.tool
                ? t('session.approval.tool', { tool: pendingTransportApproval.tool })
                : pendingTransportApproval.description}
            </div>
            {pendingTransportApproval.tool && pendingTransportApproval.description && (
              <div style={{ color: 'var(--light-text-secondary, #cbd5e1)', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>
                {pendingTransportApproval.description}
              </div>
            )}
            {pendingTransportApproval.provider && typeof pendingTransportApproval.providerGeneration === 'number' && pendingTransportApproval.providerToolUseId && (
              <div style={{ color: 'var(--light-text-muted, #94a3b8)', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>
                {t('session.approval.scope', {
                  provider: pendingTransportApproval.provider,
                  generation: pendingTransportApproval.providerGeneration,
                  toolUseId: pendingTransportApproval.providerToolUseId,
                })}
              </div>
            )}
            {pendingTransportApproval.inputPreview && (
              <div style={{ color: 'var(--light-text-muted, #94a3b8)', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                {t('session.approval.input', { input: pendingTransportApproval.inputPreview })}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button
              class="btn btn-secondary"
              style={{ minWidth: 64, padding: '4px 8px', fontSize: 12 }}
              disabled={disabled}
              onClick={() => {
                if (!matchedWs || !activeSession || effectiveRuntimeType !== 'transport') return;
                try {
                  matchedWs.respondTransportApproval(activeSession.name, pendingTransportApproval.requestId, true);
                  setPendingTransportApproval(null);
                } catch {
                  // leave the approval visible so the user can retry
                }
              }}
            >
              {t('session.approval.allow')}
            </button>
            <button
              class="btn btn-secondary"
              style={{ minWidth: 64, padding: '4px 8px', fontSize: 12 }}
              disabled={disabled}
              onClick={() => {
                if (!matchedWs || !activeSession || effectiveRuntimeType !== 'transport') return;
                try {
                  matchedWs.respondTransportApproval(activeSession.name, pendingTransportApproval.requestId, false);
                  setPendingTransportApproval(null);
                } catch {
                  // leave the approval visible so the user can retry
                }
              }}
            >
              {t('session.approval.deny')}
            </button>
          </div>
        </div>
      )}

      {/* Upload progress bars */}
      {uploadRows.length > 0 && (
        <div class="composer-upload-list">
          {uploadRows.map((item) => {
            const transferredBytes = Math.round((item.totalBytes * item.progress) / 100);
            const elapsedSeconds = Math.max(0, (Math.max(uploadNow, item.updatedAt) - item.startedAt) / 1000);
            const remainingBytes = Math.max(0, item.totalBytes - transferredBytes);
            const etaSeconds = item.speedBps > 0 ? remainingBytes / item.speedBps : null;
            return (
              <div
                key={item.id}
                data-testid="composer-upload-row"
                data-transport={item.transport}
                class={`composer-upload-row composer-upload-row-${item.transport}`}
              >
                <div
                  title={item.name}
                  class="composer-upload-name"
                >
                  {item.name}
                </div>
                <span
                  data-testid="composer-upload-transport"
                  data-transport={item.transport}
                  class={`composer-upload-transport composer-upload-transport-${item.transport}`}
                  title={t(`upload.transport.${item.transport}`)}
                >
                  <span class="composer-upload-transport-signal" aria-hidden="true" />
                  {t(`upload.transport.${item.transport}`)}
                </span>
                {item.status === 'uploading' && (
                  <ConfirmButton
                    label={t('upload.cancel')}
                    confirmLabel={t('upload.cancel')}
                    title={t('upload.cancel')}
                    confirmTitle={t('upload.cancel_confirm', { name: item.name })}
                    ariaLabel={t('upload.cancel_named', { name: item.name })}
                    confirmAriaLabel={t('upload.cancel_confirm', { name: item.name })}
                    className="composer-upload-cancel"
                    confirmClassName="composer-upload-cancel composer-upload-cancel-armed"
                    confirmStyle={{ color: 'var(--light-danger, #f87171)', borderColor: 'var(--light-danger, rgba(248,113,113,0.45))' }}
                    resetKey={item.id}
                    onConfirm={() => handleCancelUpload(item)}
                  />
                )}
                {item.status === 'error' && (
                  <div class="composer-upload-error-actions">
                    <button
                      type="button"
                      class="composer-upload-retry"
                      onClick={() => handleRetryUpload(item)}
                      aria-label={`${t('upload.retry')}: ${item.name}`}
                    >{t('upload.retry')}</button>
                    <button
                      type="button"
                      class="composer-upload-dismiss"
                      onClick={() => handleDismissFailedUpload(item)}
                      aria-label={`${t('upload.dismiss_failure')}: ${item.name}`}
                    >{t('upload.dismiss_failure')}</button>
                  </div>
                )}
                <div
                  role="progressbar"
                  aria-label={t('upload.progress_aria', {
                    name: item.name,
                    transport: t(`upload.transport.${item.transport}`),
                    progress: item.progress,
                  })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={item.progress}
                  class="composer-upload-progress-track"
                >
                  <div
                    class={`composer-upload-progress-fill${item.status === 'error' ? ' composer-upload-progress-fill-error' : ''}`}
                    style={{ width: `${item.progress}%` }}
                  />
                </div>
                <span data-testid="composer-upload-progress" class="composer-upload-progress-value">{item.progress}%</span>
                <div data-testid="composer-upload-stats" class="composer-upload-stats">
                  {item.phase && <span data-testid="composer-upload-phase">{t(`upload.phase.${item.phase}`)}</span>}
                  {item.waitingForConnection && <span>{t('upload.phase.waiting')}</span>}
                  <span>{t('upload.transferred', {
                    transferred: formatTransferBytes(transferredBytes),
                    total: formatTransferBytes(item.totalBytes),
                  })}</span>
                  {item.speedBps > 0 && (
                    <span>{t('upload.speed', { speed: formatTransferBytes(item.speedBps) })}</span>
                  )}
                  <span>{t('upload.elapsed', { time: formatTransferDuration(elapsedSeconds) })}</span>
                  {etaSeconds !== null && item.progress < 100 && (
                    <span>{t('upload.eta', { time: formatTransferDuration(etaSeconds) })}</span>
                  )}
                  {item.progress >= 100 && <span>{t('upload.eta_done')}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Upload error banner */}
      {uploadError && (
        <div style={{ padding: '4px 12px', fontSize: 12, color: 'var(--light-danger, #ef4444)', background: 'var(--light-danger-bg, rgba(239,68,68,0.1))', borderRadius: 4, margin: '0 8px 4px' }}>
          {uploadError}
        </div>
      )}

      {sendWarning && (
        <div style={{ padding: '4px 12px', fontSize: 12, color: 'var(--light-warn, #fbbf24)', background: 'var(--light-bg-muted, rgba(251,191,36,0.12))', borderRadius: 4, margin: '0 8px 4px', border: '1px solid var(--light-warn, rgba(251,191,36,0.25))' }}>
          {sendWarning}
        </div>
      )}

      {(() => {
        const serviceChip = inlineVoiceActive && inlineVoiceServiceLabel ? (
          <div
            data-testid="inline-voice-service-chip"
            class="voice-active-service-chip"
            role={voiceHudMount ? undefined : 'status'}
            aria-live={voiceHudMount ? undefined : 'polite'}
            title={inlineVoiceServiceLabel}
          >
            <span class="voice-active-service-dot" aria-hidden="true" />
            <span class="voice-active-service-text">{inlineVoiceServiceLabel}</span>
          </div>
        ) : null;
        const showLoadingChip = voiceModelLoading && voiceHudMount?.mode !== 'loading';
        // When PC App's `#imcodes-voice-hud-root` is absent (Official / remote / browser
        // inline voice), render the unified bottom voice bar + 16-bar waveform directly
        // inside `.controls-wrapper` unless VoiceHoldHud or modal VoiceOverlay owns the UI.
        const inlineHudMode = (!voiceHudMount && !voiceHoldHudActive && !voiceOpen)
          ? (voiceModelLoading ? 'loading' : (inlineVoiceActive ? 'listening' : 'hidden'))
          : 'hidden';
        // `#imcodes-voice-hud-root` carries `aria-hidden="true"` in PC App, so keep an
        // accessible zero-height status inside `.controls-wrapper` whenever the model
        // badge is portaled into the HUD or the HUD suppresses the visual loading chip.
        const srStatusParts: string[] = [];
        if (voiceHudMount && inlineVoiceActive && inlineVoiceServiceLabel) {
          srStatusParts.push(inlineVoiceServiceLabel);
        }
        if (voiceModelLoading && !showLoadingChip) {
          srStatusParts.push(t('voice.loading_model'));
        }
        return (
          <>
            {voiceHudMount && serviceChip && createPortal(serviceChip, voiceHudMount.root)}
            {srStatusParts.length > 0 && (
              <div
                data-testid="voice-hud-sr-status"
                class="voice-sr-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {srStatusParts.join(' · ')}
              </div>
            )}
            {voiceHudMount && showLoadingChip && (
              <div class="voice-inline-chips">
                <div
                  data-testid="voice-model-loading-chip"
                  class="voice-model-loading-chip"
                  role="status"
                  aria-live="polite"
                >
                  <span class="voice-model-loading-dot" aria-hidden="true" />
                  <span>{t('voice.loading_model')}</span>
                </div>
              </div>
            )}
            {inlineHudMode !== 'hidden' && (
              <InlineVoiceHud
                mode={inlineHudMode}
                serviceChip={serviceChip}
                levelChannel={inlineVoiceHudLevelRef.current}
              />
            )}
          </>
        );
      })()}

      {voiceHoldError && (
        <div
          class="voice-hold-error-banner"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '4px 12px',
            fontSize: 12,
            color: 'var(--light-danger, #ef4444)',
            background: 'var(--light-danger-bg, rgba(239,68,68,0.1))',
            borderRadius: 4,
            margin: '0 8px 4px',
          }}
        >
          <span>
            {voiceHoldError === 'permission_denied'
              ? t('voice.mic_permission_failed')
              : t('voice.error', { error: voiceHoldError })}
          </span>
          {voiceHoldError === 'permission_denied' && readVoiceInputMethod<() => boolean>('canOpenNativeAppSettings')?.() && (
            <button
              type="button"
              data-testid="voice-hold-open-settings-btn"
              class="btn btn-secondary"
              style={{ padding: '2px 8px', fontSize: 11, flexShrink: 0 }}
              onClick={() => { void readVoiceInputMethod<() => Promise<boolean>>('openNativeAppSettings')?.(); }}
            >
              {t('voice.open_privacy_settings')}
            </button>
          )}
        </div>
      )}

      {inlineVoicePermissionTarget && (
        <div
          data-testid="inline-voice-permission-banner"
          class="voice-hold-error-banner"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '6px 12px',
            fontSize: 12,
            color: 'var(--light-danger, #fecaca)',
            background: 'rgba(239,68,68,0.14)',
            border: '1px solid rgba(239,68,68,0.3)',
            borderRadius: 6,
            margin: '0 8px 4px',
          }}
        >
          <span>
            {inlineVoicePermissionTarget === 'speech'
              ? t('voice.speech_permission_failed')
              : t('voice.mic_permission_failed')}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
            {(pcAppInlineVoice || getPcAppBridge()?.voice) && (
              <button
                type="button"
                data-testid="inline-voice-grant-btn"
                class="btn btn-secondary"
                style={{ padding: '2px 8px', fontSize: 11 }}
                onClick={() => { void handleQuickGrantVoicePermission(); }}
              >
                {t('voice.open_privacy_settings')}
              </button>
            )}
            <button
              type="button"
              aria-label={t('common.close')}
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: '0 4px' }}
              onClick={() => setInlineVoicePermissionTarget(null)}
            >
              ×
            </button>
          </span>
        </div>
      )}

      {autoDictatePromptVisible && autoDictatePref.loaded && autoDictatePref.value === null && !inputDisabled && voiceAvailable && !inlineVoiceActive && (
        <div
          data-testid="auto-dictate-prompt"
          class="auto-dictate-prompt"
          role="region"
          aria-label={t('voice.auto_dictate_prompt_title')}
        >
          <span class="auto-dictate-prompt-text">{t('voice.auto_dictate_prompt_title')}</span>
          <span class="auto-dictate-prompt-actions">
            <button
              type="button"
              data-testid="auto-dictate-enable-btn"
              class="btn btn-primary auto-dictate-prompt-btn"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                setAutoDictatePromptVisible(false);
                void autoDictatePref.save(true);
                suppressAutoDictateUntilBlurRef.current = false;
                if (startInlineVoice()) {
                  suppressAutoDictateUntilBlurRef.current = true;
                }
              }}
            >
              {t('voice.auto_dictate_enable')}
            </button>
            <button
              type="button"
              data-testid="auto-dictate-decline-btn"
              class="btn btn-secondary auto-dictate-prompt-btn"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                setAutoDictatePromptVisible(false);
                void autoDictatePref.save(false);
              }}
            >
              {t('voice.auto_dictate_decline')}
            </button>
          </span>
        </div>
      )}

      {/* Delegation target chip — separate from Team/P2P routing tokens. */}
      {pendingDelegateTarget && (
        <div class="attachment-badges">
          <span class="attachment-badge" title={t('delegation.chip_title', { target: pendingDelegateTarget.label })}>
            <span class="attachment-badge-icon">🤖</span>
            <span class="attachment-badge-name">{t('delegation.chip_label', { target: pendingDelegateTarget.label })}</span>
            <button
              class="attachment-badge-remove"
              onClick={() => setPendingDelegateTarget(null)}
              title={t('common.delete')}
            >×</button>
          </span>
        </div>
      )}

      {/* Attachment badges — above input row */}
      {attachments.length > 0 && (() => {
        const shouldCollapse = attachments.length > ATTACHMENT_BADGE_COLLAPSE_THRESHOLD;
        const isCollapsed = shouldCollapse && !attachmentsExpanded;
        const visibleAttachments = isCollapsed
          ? attachments.slice(0, ATTACHMENT_BADGE_COLLAPSED_VISIBLE_COUNT)
          : attachments;
        const hiddenCount = attachments.length - visibleAttachments.length;
        const toggleTitle = isCollapsed
          ? t('upload.attachments_expand_title', { count: hiddenCount, total: attachments.length })
          : t('upload.attachments_collapse_title', { total: attachments.length });
        return (
          <div class={`attachment-badges attachment-badges-list${shouldCollapse && attachmentsExpanded ? ' is-expanded' : ''}`}>
            {visibleAttachments.map((a) => {
              const badgeServerId = a.serverId || serverId;
              const badgePreviewKey = `${attachmentPreviewAccountResolved ? '' : '__unresolved__\0'}${getAttachmentPreviewScopeKey(a.path, {
                ...(matchedExternalRelayOrigin !== undefined ? { externalRelayOrigin: matchedExternalRelayOrigin } : {}),
                ...(attachmentPreviewAccountUserId !== undefined ? { accountUserId: attachmentPreviewAccountUserId } : {}),
                serverId: badgeServerId ?? null,
                sessionName: activeSession?.name ?? null,
              })}`;
              return (
              <ComposerAttachmentBadge
                key={badgePreviewKey}
                seq={a.seq}
                name={a.name}
                path={a.path}
                {...(a.id ? { attachmentId: a.id } : {})}
                {...(badgeServerId ? { serverId: badgeServerId } : {})}
                {...(isShareScopedSession && activeSession?.name ? { sessionName: activeSession.name } : {})}
                {...(activeSession?.name ? { previewSessionName: activeSession.name } : {})}
                {...(matchedExternalRelayOrigin !== undefined ? { externalRelayOrigin: matchedExternalRelayOrigin } : {})}
                {...(attachmentPreviewAccountUserId !== undefined ? { accountUserId: attachmentPreviewAccountUserId } : {})}
                {...(!attachmentPreviewAccountResolved ? { previewDisabled: true } : {})}
                removing={deletingAttachmentKeys.has(a.id ?? a.path)}
                onRemove={() => { void handleRemoveAttachment(a); }}
              />
              );
            })}
            {shouldCollapse && (
              <button
                type="button"
                class="attachment-badge attachment-badge-toggle"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setAttachmentsExpanded((prev) => !prev)}
                aria-expanded={attachmentsExpanded}
                aria-label={toggleTitle}
                title={toggleTitle}
              >
                {isCollapsed
                  ? t('upload.attachments_expand', { count: hiddenCount, total: attachments.length })
                  : t('upload.attachments_collapse', { total: attachments.length })}
              </button>
            )}
          </div>
        );
      })()}

      {/* Mounted skill badges — above input row */}
      {!isShellLike && mountedSkills.length > 0 && (
        <div class="attachment-badges mounted-skill-badges" data-testid="composer-mounted-skills">
          {mountedSkills.map((skill) => {
            const displayLabel = mountedSkillDisplayLabel(skill, mountedSkills);
            return (
              <span
                key={skill.marker}
                class="attachment-badge mounted-skill-badge"
                data-testid={`composer-mounted-skill-${skill.name}`}
                data-skill-marker={skill.marker}
                title={skill.sourceLabel ? `${skill.name} · ${skill.sourceLabel}\n${skill.marker}` : `${skill.name}\n${skill.marker}`}
              >
                <span class="attachment-badge-icon mounted-skill-badge-icon" aria-hidden="true">
                  <SkillSparkIcon class="mounted-skill-badge-svg" />
                </span>
                <span class="attachment-badge-name">{displayLabel}</span>
                <button
                  type="button"
                  class="attachment-badge-remove"
                  data-testid={`composer-mounted-skill-remove-${skill.name}`}
                  disabled={inputDisabled}
                  onClick={() => unmountComposerSkill(skill.marker)}
                  title={t('quick_input.skill_unmount', { name: skill.name })}
                  aria-label={t('quick_input.skill_unmount', { name: skill.name })}
                >×</button>
              </span>
            );
          })}
        </div>
      )}

      {/* Quote badges — above input row */}
      {((quotes && quotes.length > 0) || Boolean(taskQuote)) && (
        <div class="attachment-badges">
          {quotes?.map((q, i) => (
            <span
              key={i}
              class="attachment-badge quote-badge"
              title={q}
            >
              <span class="attachment-badge-icon">❝</span>
              <span class="attachment-badge-name">{q.slice(0, 30)}{q.length > 30 ? '…' : ''}</span>
              <button
                class="attachment-badge-remove"
                onClick={() => onRemoveQuote?.(i)}
                title={t('common.delete')}
              >×</button>
            </span>
          ))}
          {taskQuote && (
            <span
              key="task-quote"
              class="attachment-badge quote-badge task-quote-badge"
              data-testid="composer-task-quote-badge"
              title={taskQuote}
            >
              <span class="attachment-badge-icon">◈</span>
              <span class="attachment-badge-name">{taskQuote.slice(0, 40)}{taskQuote.length > 40 ? '…' : ''}</span>
              <button
                class="attachment-badge-remove"
                onClick={() => onRemoveTaskQuote?.()}
                title={t('common.delete')}
              >×</button>
            </span>
          )}
        </div>
      )}

      {/* Main input row */}
      <div class={controlsClassName}>
        {/* Quick input trigger — left of input */}
        <div class="qp-trigger-wrap" ref={quickWrapRef}>
          {isMobileLayout && (mobileComposerMultiline || mobileComposerExpanded) && (
            <button
              class="btn btn-input-expand btn-input-expand-floating"
              // Prevent the button from stealing focus / blurring the composer
              // (same trick as the picker items below) so expanding/collapsing
              // keeps the caret in place instead of the deferred focus() landing
              // it at a default position — a "focus jumps" source on mobile.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setMobileComposerExpanded((prev) => !prev);
                setTimeout(() => { focusComposerForTyping(); }, 0);
              }}
              title={mobileComposerExpanded ? 'collapse composer' : 'expand composer'}
              aria-label={mobileComposerExpanded ? 'collapse composer' : 'expand composer'}
            >
              {mobileComposerExpanded ? '✕' : '⤢'}
            </button>
          )}
          <button
            class="qp-trigger"
            title={t('quick_input.title')}
            onClick={() => openQuickTabOrToggle('quick')}
          >
            ⚡
          </button>
          <QuickInputPanel
            open={quickOpen}
            onClose={() => setQuickOpen(false)}
            onSelect={fillInput}
            onSend={(text: string) => {
              if (isShellLike) {
                requestSend({ text, extra: { verbatim: true } });
              } else {
                requestSend(buildModeOnlySendPayload(text));
              }
            }}
            agentType={activeSession?.agentType ?? 'claude-code'}
            sessionName={activeSession?.name ?? ''}
            data={quickData.data}
            loaded={quickData.loaded}
            onAddCommand={quickData.addCommand}
            onAddPhrase={quickData.addPhrase}
            onRemoveCommand={quickData.removeCommand}
            onRemovePhrase={quickData.removePhrase}
            onRemoveHistory={quickData.removeHistory}
            onRemoveSessionHistory={quickData.removeSessionHistory}
            onClearHistory={quickData.clearHistory}
            onClearSessionHistory={quickData.clearSessionHistory}
            ws={ws}
            serverId={serverId}
            sessionCwd={activeSession?.projectDir}
            onAppendPaths={appendToInput}
            onInsertAlias={insertAliasMarker}
            machines={machineAll}
            onInsertMachine={(nodeId, displayName, capabilities) => {
              insertMachineMarker(nodeId, displayName, undefined, undefined, capabilities);
            }}
            projectKey={activeSession?.contextNamespace?.projectId || activeSession?.project}
            onInsertVerificationMachine={(machine) => appendToInput([
              t('quick_input.verification_reference', {
                alias: machine.alias,
                id: machine.id,
                target: machine.target,
              }),
            ])}
            skills={agentSkills}
            skillsLoading={agentSkillsLoading}
            onRefreshSkills={refreshAgentSkills}
            onInsertSkill={mountComposerSkill}
            mountedSkillMarkers={mountedSkillMarkers}
            openTabRequest={quickOpenTabRequest}
            onActiveTabChange={setQuickActiveTab}
            anchorRef={quickWrapRef}
            extraAnchorRefs={quickExtraAnchorRefs}
          />
        </div>

        {!isMobileLayout && showDeliveryModeToggle && (
          <button
            type="button"
            class={`composer-delivery-mode composer-delivery-mode-desktop${directAppendMode ? ' is-append' : ' is-queue'}`}
            onClick={handleDeliveryModeToggle}
            aria-pressed={directAppendMode}
            aria-label={`${deliveryModeLabel}: ${deliveryModeDescription}`}
            title={deliveryModeDescription}
            disabled={inputDisabled}
          >
            <ComposerDeliveryModeIcon append={directAppendMode} />
            <span>{deliveryModeLabel}</span>
          </button>
        )}

        {/* @ mention picker */}
        {atPickerOpen && ws && activeSession && (
          <AtPicker
            query={atQuery}
            sessions={[
              // Main sessions
              ...(sessions ?? []).map(s => ({
                name: s.name,
                agentType: s.agentType,
                state: s.state,
                role: s.role,
                label: s.label ?? null,
                project: s.project ?? null,
                parentSession: null,
                isSelf: s.name === activeSession.name,
              })),
              // Sub-sessions
              ...(subSessions ?? []).map(s => ({
                name: s.sessionName,
                agentType: s.type,
                state: s.state,
                label: s.label ?? null,
                parentSession: s.parentSession ?? null,
                isSelf: s.sessionName === activeSession.name,
              })),
            ]}
            rootSession={rootSession}
            wsClient={ws}
            projectDir={isShareScopedSession
              ? (activeSession.projectDir ?? FS_SESSION_ROOT_PATH)
              : (activeSession.projectDir ?? '')}
            sessionName={isShareScopedSession ? activeSession.name : undefined}
            onSelectFile={(path) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              let nextText: string;
              if (range) {
                nextText = replaceComposerRange(range.start, range.end, `@${path}`, {
                  trailingSpace: true,
                  leadingSpaceIfNeeded: false,
                });
              } else if (savedButtonSelection) {
                nextText = applyButtonPickerInsertion(`@${path}`, savedButtonSelection);
              } else {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                nextText = `${before}@${path} `;
                writeComposerManualText(divRef.current!, nextText);
                setHasText(true);
                // Move cursor to end
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(divRef.current!);
                  range.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                } catch { /* jsdom lacks Selection API */ }
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            }}
            onSelectDelegateAgent={(session) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              if (quickCollabAvailable && serverId) {
                setPendingDelegateTarget(null);
                pendingAtTargetsRef.current = [];
                pendingConfigOverrideRef.current = null;
                const pinned = quickCollab.agents.find(
                  (a) => !a.missing && a.targetServerId === serverId && a.targetSessionKey === session,
                );
                let target: Pick<QuickCollabAgentDto, 'targetServerId' | 'targetSessionKey' | 'effectiveAlias'>;
                if (pinned) {
                  target = pinned;
                } else {
                  const isSub = isQuickCollabSubSessionKey(session);
                  const matchedSub = (subSessions ?? []).find((s) => s.sessionName === session);
                  const matchedSession = (sessions ?? []).find((s) => s.name === session);
                  const rawAlias = isSub
                    ? (matchedSub?.label?.trim() || buildDelegateLabel(session))
                    : resolveQuickCollabMainSessionDisplayName(session, matchedSession?.label, matchedSession?.project);
                  target = {
                    targetServerId: serverId,
                    targetSessionKey: session,
                    effectiveAlias: sanitizeQuickCollabAlias(rawAlias) ?? session,
                  };
                }
                const nextText = insertQuickCollabMarker(target, {
                  savedButtonSelection,
                  activeTrigger,
                  recordedRange,
                });
                if (nextText === null) {
                  setAtPickerOpen(false);
                  setAtPickerStage('choose');
                  return;
                }
                atSelectionSnapshotRef.current = nextText;
                atSelectionLockRef.current = true;
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                atJustClosedRef.current = true;
                setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
                return;
              }
              const range = resolveTriggerReplaceRange('at', activeTrigger, {
                includeLeadingSpace: Boolean(activeTrigger),
                recorded: recordedRange,
              });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              let before: string;
              if (range) {
                before = `${range.text.slice(0, range.start)}${range.text.slice(range.end)}`;
                if (divRef.current) {
                  writeComposerManualText(divRef.current, before);
                  focusComposerForTyping();
                  setComposerCaretOffset(divRef.current, range.start);
                }
                publishComposerText(before);
                syncMobileComposerMetrics();
              } else {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                before = savedButtonSelection ? text : text.replace(TRAILING_AT_TRIGGER_RE, '');
                if (!savedButtonSelection && divRef.current) writeComposerManualText(divRef.current, before);
              }
              setPendingDelegateTarget({ session, label: buildDelegateLabel(session) });
              pendingAtTargetsRef.current = [];
              pendingConfigOverrideRef.current = null;
              atSelectionSnapshotRef.current = before;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
              setHasText(!!before.trim());
              if (!range && savedButtonSelection) {
                focusComposerForTyping();
                if (divRef.current) setComposerCaretOffset(divRef.current, savedButtonSelection.end);
              } else if (!range) {
                try {
                  const sel = window.getSelection();
                  const r = document.createRange();
                  r.selectNodeContents(divRef.current!);
                  r.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(r);
                } catch { /* jsdom lacks Selection API */ }
              }
            }}
            onSelectAgent={(session, mode) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              setPendingDelegateTarget(null);
              // Show short @@label in input (double-@ = P2P, single-@ = file ref)
              const label = buildAgentLabel(session, mode);
              let nextText: string;
              if (range) {
                nextText = replaceComposerRange(range.start, range.end, label, {
                  trailingSpace: true,
                  leadingSpaceIfNeeded: false,
                });
              } else if (savedButtonSelection) {
                nextText = applyButtonPickerInsertion(label, savedButtonSelection);
              } else {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                nextText = `${before}${label} `;
                writeComposerManualText(divRef.current!, nextText);
                setHasText(true);
                // Move cursor to end
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(divRef.current!);
                  range.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                } catch { /* jsdom lacks Selection API */ }
              }
              pendingAtTargetsRef.current.push({ session, mode, label });
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            }}
            onSelectAllConfig={(config, rounds, modeOverride) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              setPendingDelegateTarget(null);
              // Show @@all(config) — daemon expands per config. Store custom rounds + config override.
              const labelMode = modeOverride === 'config' ? 'config' : modeOverride;
              const label = rounds > 1 ? `@@all(${labelMode} ×${rounds})` : `@@all(${labelMode})`;
              let nextText: string;
              if (range) {
                nextText = replaceComposerRange(range.start, range.end, label, {
                  trailingSpace: true,
                  leadingSpaceIfNeeded: false,
                });
              } else if (savedButtonSelection) {
                nextText = applyButtonPickerInsertion(label, savedButtonSelection);
              } else {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                nextText = `${before}${label} `;
                writeComposerManualText(divRef.current!, nextText);
                setHasText(true);
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(divRef.current!);
                  range.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                } catch { /* jsdom lacks Selection API */ }
              }
              pendingAtTargetsRef.current.push({ session: '__all__', mode: 'config', label });
              // Store custom config + rounds for handleSend
              pendingConfigOverrideRef.current = { config, rounds, modeOverride };
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            }}
            onLaunchTeam={(modeKey, rounds) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, {
                includeLeadingSpace: Boolean(activeTrigger),
                recorded: recordedRange,
              });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              // From the @ picker → TEAM stage: strip the @, close the picker,
              // and launch the discussion directly (reuses the member-gated
              // combo launcher with the chosen round count).
              if (range) {
                const before = `${range.text.slice(0, range.start)}${range.text.slice(range.end)}`;
                if (divRef.current) writeComposerManualText(divRef.current, before);
                setHasText(before.trim().length > 0);
                publishComposerText(before);
              } else if (!savedButtonSelection) {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                if (divRef.current) writeComposerManualText(divRef.current, before);
                setHasText(before.trim().length > 0);
              }
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
              handleDirectComboSelect(modeKey, rounds);
            }}
            onSelectAlias={(name) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
              if (range?.stale) return;
              if (range && (activeTrigger || range.end < range.text.length)) {
                invalidateInlineMachineIntent();
                replaceComposerRange(range.start, range.end, buildAliasMarker(name), {
                  trailingSpace: true,
                  leadingSpaceIfNeeded: false,
                });
                return;
              }
              if (!savedButtonSelection) {
                // @别名 → strip the trailing `@query` fragment, then insert the
                // `;;(name)` marker via the shared value-secret helper.
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                if (divRef.current) writeComposerManualText(divRef.current, before);
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(divRef.current!);
                  range.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                } catch { /* jsdom lacks Selection API */ }
              }
              insertAliasMarker(name, savedButtonSelection);
            }}
            onSelectMachine={(refName, displayName, capabilities) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
              if (range?.stale) return;
              if (range && (activeTrigger || range.end < range.text.length)) {
                invalidatePendingLocalNodeActivation();
                replaceComposerRange(
                  range.start,
                  range.end,
                  buildMachineComposerReference(refName, displayName, capabilities !== undefined ? { capabilities } : undefined),
                  {
                    trailingSpace: true,
                    leadingSpaceIfNeeded: false,
                  },
                );
                return;
              }
              if (!savedButtonSelection) {
                // @machine → strip the trailing `@query` fragment, then insert the
                // stable marker plus its human-readable display note.
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                if (divRef.current) writeComposerManualText(divRef.current, before);
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(divRef.current!);
                  range.collapse(false);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                } catch { /* jsdom lacks Selection API */ }
              }
              insertMachineMarker(refName, displayName, savedButtonSelection, undefined, capabilities);
            }}
            onSelectServer={(server) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const nextText = insertServerMarker(server, {
                owner: 'at',
                savedButtonSelection,
                activeTrigger,
                recordedRange,
              });
              if (nextText === null) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            }}
            onSelectSkill={(skill) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const range = resolveTriggerReplaceRange('at', activeTrigger, { recorded: recordedRange });
              if (range?.stale) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              let nextText: string;
              if (range) {
                nextText = replaceComposerRange(range.start, range.end, buildAgentSkillMarker(skill, agentSkills), {
                  trailingSpace: true,
                  leadingSpaceIfNeeded: false,
                });
              } else if (savedButtonSelection) {
                nextText = applyButtonPickerInsertion(buildAgentSkillMarker(skill, agentSkills), savedButtonSelection);
              } else {
                const text = divRef.current ? readComposerElementText(divRef.current) : '';
                const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                nextText = `${before}${before && !before.endsWith(' ') ? ' ' : ''}${buildAgentSkillMarker(skill, agentSkills)} `;
                if (divRef.current) {
                  writeComposerManualText(divRef.current, nextText);
                  focusComposerForTyping();
                  setComposerCaretOffset(divRef.current, nextText.length);
                }
                setHasText(true);
                publishComposerText(nextText);
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            }}
            showQuickCollabStrip={quickCollabAvailable}
            quickCollabAgents={nonAdvisorQuickCollabAgents}
            councilMembers={councilMentions.councilMembers}
            onSelectCouncilAll={quickCollabAvailable && councilMentions.councilMembers.length > 0 ? () => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const marker = buildQuickCollabCouncilComposerReference(t('advisoryCouncil.broadcast_label'));
              const range = resolveTriggerReplaceRange('at', activeTrigger ?? null, {
                recorded: recordedRange ?? null,
              });
              let nextText: string | null = null;
              if (!range?.stale) {
                if (range) {
                  nextText = replaceComposerRange(range.start, range.end, marker, {
                    trailingSpace: true,
                    leadingSpaceIfNeeded: false,
                  });
                } else if (savedButtonSelection) {
                  nextText = applyButtonPickerInsertion(marker, savedButtonSelection);
                } else {
                  const el = divRef.current;
                  const text = el ? readComposerElementText(el) : '';
                  const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                  nextText = `${before}${before && !/\s$/u.test(before) ? ' ' : ''}${marker} `;
                  if (el) {
                    writeComposerManualText(el, nextText);
                    focusComposerForTyping();
                    setComposerCaretOffset(el, nextText.length);
                  }
                  setHasText(true);
                  publishComposerText(nextText);
                }
              }
              if (nextText === null) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            } : undefined}
            onSelectCouncilMember={quickCollabAvailable ? (member) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const nextText = insertQuickCollabMarker({
                targetServerId: member.serverId,
                targetSessionKey: member.sessionKey,
                effectiveAlias: member.effectiveAlias,
              }, {
                savedButtonSelection,
                activeTrigger,
                recordedRange,
              });
              if (nextText === null) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            } : undefined}
            onSelectQuickCollabAgent={quickCollabAvailable ? (agent) => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const nextText = insertQuickCollabMarker(agent, {
                savedButtonSelection,
                activeTrigger,
                recordedRange,
              });
              if (nextText === null) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            } : undefined}
            onSelectQuickCollabAll={quickCollabAvailable ? () => {
              const savedButtonSelection = consumeButtonPickerSelection('at');
              const activeTrigger = consumeActiveButtonTrigger('at');
              const recordedRange = consumeInlineTriggerRange('at', ['at']);
              const marker = buildQuickCollabAllComposerReference(t('quick_collab.all_label'));
              const range = resolveTriggerReplaceRange('at', activeTrigger ?? null, {
                recorded: recordedRange ?? null,
              });
              let nextText: string | null = null;
              if (!range?.stale) {
                if (range) {
                  nextText = replaceComposerRange(range.start, range.end, marker, {
                    trailingSpace: true,
                    leadingSpaceIfNeeded: false,
                  });
                } else if (savedButtonSelection) {
                  nextText = applyButtonPickerInsertion(marker, savedButtonSelection);
                } else {
                  const el = divRef.current;
                  const text = el ? readComposerElementText(el) : '';
                  const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
                  nextText = `${before}${before && !/\s$/u.test(before) ? ' ' : ''}${marker} `;
                  if (el) {
                    writeComposerManualText(el, nextText);
                    focusComposerForTyping();
                    setComposerCaretOffset(el, nextText.length);
                  }
                  setHasText(true);
                  publishComposerText(nextText);
                }
              }
              if (nextText === null) {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                return;
              }
              atSelectionSnapshotRef.current = nextText;
              atSelectionLockRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              atJustClosedRef.current = true;
              setTimeout(() => { atJustClosedRef.current = false; atSelectionLockRef.current = false; }, 150);
            } : undefined}
            onOpenQuickCollabManager={quickCollabAvailable ? () => {
              quickCollabOpenedFromAtPickerRef.current = true;
              setAtPickerOpen(false);
              setAtPickerStage('choose');
              setQuickCollabModalOpen(true);
            } : undefined}
            serverId={serverId}
            p2pConfig={p2pSavedConfig}
            onClose={() => { clearButtonPickerSelection('at'); setAtPickerOpen(false); setAtPickerStage('choose'); }}
            onStageChange={handleAtPickerStageChange}
            visible={true}
          />
        )}

        {quickSuggestionKind !== null
          && activeSession
          && (
            quickSuggestionKind === 'skill'
            || quickSuggestionKind !== 'phrase'
            || quickSuggestions.length > 0
            || activeButtonTriggerRef.current?.kind === 'phrase'
          ) && (
          <div
            ref={quickSuggestionPickerRef}
            class="controls-slash-picker"
            role="listbox"
            aria-label={t(quickSuggestionKind === 'command'
              ? 'quick_input.commands'
              : quickSuggestionKind === 'phrase'
                ? 'quick_input.phrases'
                : quickSuggestionKind === 'skill'
                  ? 'skill.category'
                  : 'quick_input.models')}
            style={aliasPickerContainerStyle}
          >
            <div style={aliasPickerGroupLabelStyle}>
              {t(quickSuggestionKind === 'command'
                ? 'quick_input.commands'
                : quickSuggestionKind === 'phrase'
                  ? 'quick_input.phrases'
                  : quickSuggestionKind === 'skill'
                    ? 'skill.category'
                    : 'quick_input.models')}
            </div>
            {((quickSuggestionKind === 'skill' ? skillSuggestions.length : quickSuggestions.length) === 0) && (
              <div style={aliasPickerEmptyStyle}>
                {t(quickSuggestionKind === 'command'
                  ? 'quick_input.no_command_matches'
                  : quickSuggestionKind === 'phrase'
                    ? 'quick_input.no_phrase_matches'
                    : quickSuggestionKind === 'skill'
                      ? 'skill.no_results'
                      : 'quick_input.no_model_matches')}
              </div>
            )}
            {quickSuggestionKind === 'skill' ? skillSuggestions.map((skill, idx) => {
              const highlighted = idx === activeQuickSuggestionIndex;
              return (
                <div
                  key={`${skill.name}:${skill.source ?? skill.sourceUrl ?? ''}`}
                  role="option"
                  aria-selected={highlighted}
                  data-hl={highlighted ? 'true' : undefined}
                  data-skill-name={skill.name}
                  style={highlighted ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSkillSuggestion(skill)}
                  title={skill.description || undefined}
                >
                  <code>{buildAgentSkillMarker(skill, agentSkills)}</code>
                  <span style={aliasPickerDimStyle}>{agentSkillSourceLabel(skill)}</span>
                  {skill.description ? <span style={aliasPickerDimStyle}>{skill.description}</span> : null}
                </div>
              );
            }) : quickSuggestions.map((suggestion, idx) => {
              const highlighted = idx === activeQuickSuggestionIndex;
              const descKey = quickSuggestionKind === 'command' ? getQuickCommandDescriptionKey(suggestion) : null;
              const desc = descKey ? t(descKey) : '';
              return (
                <div
                  key={suggestion}
                  role="option"
                  aria-selected={highlighted}
                  data-hl={highlighted ? 'true' : undefined}
                  data-slash-command={quickSuggestionKind === 'command' ? suggestion : undefined}
                  data-quick-phrase={quickSuggestionKind === 'phrase' ? suggestion : undefined}
                  data-model-command={quickSuggestionKind === 'model' ? suggestion : undefined}
                  style={highlighted ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectQuickSuggestion(suggestion)}
                  title={desc || undefined}
                >
                  {quickSuggestionKind === 'phrase'
                    ? <span>{suggestion}</span>
                    : <code style={quickSuggestionKind === 'command' ? { flexShrink: 0 } : undefined}>{suggestion}</code>}
                  {desc ? <span class="controls-slash-command-desc" style={aliasPickerDimStyle}>{desc}</span> : null}
                </div>
              );
            })}
          </div>
        )}

        {/* Inline `;` alias autocomplete dropdown. Mirrors the @ picker's
            positioning; owns Enter/Tab/Arrow/Escape via handleKeyDown while open. */}
        {serverPickerOpen && activeSession && (
          <div ref={serverPickerRef} class="controls-server-picker" role="listbox" aria-label={t('server_ref.category')} style={aliasPickerContainerStyle}>
            <div style={aliasPickerGroupLabelStyle}>
              {t('server_ref.category')} {serverQuery ? `— "${serverQuery}"` : ''}
            </div>
            {serverFiltered.length === 0 && (
              <div style={aliasPickerEmptyStyle}>
                {serverQuery || collabServers.length > 0 ? t('server_ref.no_results') : t('server_ref.empty')}
              </div>
            )}
            {serverFiltered.map((s, idx) => {
              const hl = idx === activeServerIndex;
              const isCurrent = Boolean(serverId && s.serverId === serverId);
              return (
                <div
                  key={s.serverId}
                  role="option"
                  aria-selected={hl ? 'true' : 'false'}
                  data-server-id={s.serverId}
                  data-hl={hl ? 'true' : undefined}
                  style={hl ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    const savedButtonSelection = consumeButtonPickerSelection('server');
                    const recordedRange = consumeInlineTriggerRange('server', ['server']);
                    setServerPickerOpen(false);
                    setServerQuery('');
                    insertServerMarker(s, { owner: 'server', savedButtonSelection, recordedRange });
                  }}
                  onMouseEnter={() => setServerHighlightIdx(idx)}
                >
                  <span aria-hidden="true">🌐</span>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      flexShrink: 0,
                      background: s.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)',
                    }}
                    title={s.online ? undefined : t('server_ref.offline_hint')}
                  />
                  <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</span>
                      <span style={aliasPickerDimStyle}>{s.serverId}</span>
                      {isCurrent && (
                        <span class="controlled-node-other-group-badge">
                          {t('server_ref.current_badge')}
                        </span>
                      )}
                      {!s.online && <span style={aliasPickerDimStyle}>{t('server_ref.offline_hint')}</span>}
                    </span>
                    {s.remark && (
                      <span
                        class="server-remark-subtitle"
                        title={s.remark}
                        style={{ fontSize: 10.5, color: 'var(--light-text-muted, #94a3b8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}
                      >
                        {s.remark}
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {aliasPickerOpen && activeSession && (
          <div ref={aliasPickerRef} class="controls-alias-picker" role="listbox" aria-label={t('alias.category')} style={aliasPickerContainerStyle}>
            <div style={aliasPickerGroupLabelStyle}>
              {t('alias.category')} {aliasQuery ? `— "${aliasQuery}"` : ''}
            </div>
            {aliasFiltered.length === 0 && (
              <div style={aliasPickerEmptyStyle}>
                {aliasQuery ? t('alias.no_results') : t('alias.empty')}
              </div>
            )}
            {aliasFiltered.map((a, idx) => {
              const hl = idx === activeAliasIndex;
              return (
                <div
                  key={a.name}
                  role="option"
                  aria-selected={hl ? 'true' : 'false'}
                  data-alias-name={a.name}
                  data-hl={hl ? 'true' : undefined}
                  style={hl ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  // Use mousedown so selecting doesn't blur the composer first.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    const savedButtonSelection = consumeButtonPickerSelection('alias');
                    const recordedRange = consumeInlineTriggerRange('alias', ['alias']);
                    setAliasPickerOpen(false);
                    setAliasQuery('');
                    insertAliasMarker(a.name, savedButtonSelection, recordedRange);
                  }}
                  onMouseEnter={() => setAliasHighlightIdx(idx)}
                >
                  <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)' }}>{a.name}</span>
                  {a.description ? <span style={aliasPickerDimStyle}>{a.description}</span> : null}
                </div>
              );
            })}
          </div>
        )}

        {/* Inline `^` machine autocomplete dropdown. Mirrors the alias dropdown;
            owns Enter/Tab/Arrow/Escape via handleKeyDown while open. Connectivity
            remains visible but does not prevent inserting a stable marker. */}
        {machinePickerOpen && activeSession && (() => {
          return (
            <div ref={machinePickerRef} class="controls-machine-picker" role="listbox" aria-label={t('machine.category')} style={aliasPickerContainerStyle}>
              <div style={aliasPickerGroupLabelStyle}>
                {t('machine.category')} {machineQuery ? `— "${machineQuery}"` : ''}
              </div>
              {inlineMachinePinned.pinned.length > 0 && (
                <div class="controls-machine-pinned">
                  {inlineMachinePinned.pinned.map((entry: PinnedMachineEntry, pinnedIdx: number) => {
                    const isMerged = entry.kind === 'this_computer_agent_node';
                    const isSelectable = inlineMachineSelectableIndices.includes(pinnedIdx);
                    const hl = isSelectable && pinnedIdx === activeMachineIndex;
                    const label = entry.kind === 'this_computer'
                      ? t('target_machine.this_computer')
                      : isMerged
                        ? t('target_machine.this_computer_agent_node')
                        : t('target_machine.agent_node');
                    return (
                      <div
                        key={entry.kind}
                        class="target-machine-row-wrap"
                        role={isSelectable ? 'option' : undefined}
                        aria-selected={isSelectable ? (hl ? 'true' : 'false') : undefined}
                        data-hl={hl ? 'true' : undefined}
                        style={hl ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                        data-testid={`controls-machine-pinned-${entry.kind}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          activateInlinePinnedEntry(entry);
                        }}
                        onMouseEnter={() => {
                          if (isSelectable) setMachineHighlightIdx(pinnedIdx);
                        }}
                      >
                        <span aria-hidden="true">{entry.kind === 'this_computer' ? '💻' : isMerged ? '💻·🤖' : '🤖'}</span>
                        {entry.online !== null && (
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              flexShrink: 0,
                              background: entry.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)',
                            }}
                          />
                        )}
                        <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                            <span style={aliasPickerDimStyle}>
                              {entry.boundToDifferentServer
                                ? (
                                    (entry.canRebindToCurrentServer && !isMerged)
                                      ? (localNodeStatus?.installing
                                        ? t('target_machine.enabling')
                                        : pendingLocalNodeActivation
                                          ? t('target_machine.waiting_online')
                                          : `${t('target_machine.different_server', { origin: entry.identityServerOrigin ?? '' })} · ${t('target_machine.rebind_this_computer_cta')}`)
                                      : t('target_machine.different_server', { origin: entry.identityServerOrigin ?? '' })
                                  )
                                : entry.unsupportedPlatform
                                  ? t('target_machine.unsupported_platform')
                                  : entry.nodeId
                                    ? `${entry.displayName ? `${entry.displayName} · ` : ''}${entry.nodeId}`
                                    : entry.needsInstall && !isMerged
                                      ? (localNodeStatus?.installing
                                        ? t('target_machine.enabling')
                                        : pendingLocalNodeActivation
                                          ? t('target_machine.waiting_online')
                                          : t('target_machine.enable_this_computer'))
                                      : (entry.agentServerName ? `${entry.agentServerName}` : t('target_machine.pure_daemon_hint'))}
                            </span>
                          </span>
                          {entry.machine?.remark && (
                            <span
                              class="server-remark-subtitle"
                              title={entry.machine.remark}
                              style={{ fontSize: 10.5, color: 'var(--light-text-muted, #94a3b8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}
                            >
                              {entry.machine.remark}
                            </span>
                          )}
                        </span>
                        {isMerged && (entry.needsInstall || entry.canRebindToCurrentServer) && (
                          <button
                            type="button"
                            class="target-machine-inline-install-btn"
                            data-testid="controls-machine-enable-this-computer"
                            disabled={Boolean(localNodeStatus?.installing || pendingLocalNodeActivation)}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              void handleEnableThisComputer('inline', entry.canRebindToCurrentServer ? (entry.identityServerOrigin ?? '') : null);
                            }}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                            }}
                          >
                            {localNodeStatus?.installing
                              ? t('target_machine.enabling')
                              : pendingLocalNodeActivation
                                ? t('target_machine.waiting_online')
                                : entry.canRebindToCurrentServer
                                  ? t('target_machine.rebind_this_computer_cta')
                                  : t('target_machine.enable_this_computer')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {pendingLocalNodeActivation && (
                    <div class="target-machine-install-status" role="status" data-testid="target-machine-waiting-online">
                      {t('target_machine.waiting_online')}
                    </div>
                  )}
                  {localNodeInstallError && (
                    <div class="target-machine-install-error" role="alert">{localNodeInstallError}</div>
                  )}
                </div>
              )}
              {machineGroups.length > 0 && (
                <div class="controlled-nodes-group-filter controls-machine-group-filter" role="tablist" aria-label={t('controlled_nodes.group_filter_label')}>
                  <MachineGroupTabs
                    machines={machineAll}
                    group={activeMachineGroup}
                    onSelect={(nextGroup) => {
                      const nextGroupVisibleCount = selectInlineVisibleMachines(nextGroup).length;
                      setMachineGroup(nextGroup);
                      setMachineHighlightIdx(nextGroupVisibleCount > 0 ? inlinePinnedCount : 0);
                    }}
                    testIdPrefix="controls-machine-group"
                    preventBlur
                  />
                </div>
              )}
              {visibleMachines.length === 0 && (
                <div style={aliasPickerEmptyStyle}>
                  {machineQuery ? t('machine.no_results') : (machineAll.length > 0 ? t('controlled_nodes.team_machines_empty') : t('machine.empty'))}
                </div>
              )}
              {visibleMachines.map(({ machine: m, isOtherGroup, groupLabels }, idx) => {
                const itemIdx = inlinePinnedCount + idx;
                const hl = itemIdx === activeMachineIndex;
                const otherGroupLabel = isOtherGroup ? formatOtherGroupBadge(groupLabels, t) : null;
                return (
                  <div
                    key={m.serverId}
                    role="option"
                    aria-selected={hl ? 'true' : 'false'}
                    data-machine-node-id={m.nodeId}
                    data-machine-online={m.online ? 'true' : 'false'}
                    data-other-group={isOtherGroup ? 'true' : undefined}
                    data-hl={hl ? 'true' : undefined}
                    style={hl ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                    // Use mousedown so selecting doesn't blur the composer first.
                    onMouseDown={(e) => {
                      e.preventDefault();
                      const savedButtonSelection = consumeButtonPickerSelection('machine');
                      const recordedRange = consumeInlineTriggerRange('machine', ['machine']);
                      setMachinePickerOpen(false);
                      setMachineQuery('');
                      if (m.nodeId) {
                        insertMachineMarker(m.nodeId, m.displayName, savedButtonSelection, recordedRange, m.capabilities);
                      }
                    }}
                    onMouseEnter={() => setMachineHighlightIdx(itemIdx)}
                  >
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        flexShrink: 0,
                        background: m.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)',
                      }}
                      title={m.online ? undefined : t('machine.offline')}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.displayName}</span>
                        <span style={aliasPickerDimStyle}>{m.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}</span>
                        {!m.online && <span style={aliasPickerDimStyle}>{t('machine.offline_hint')}</span>}
                        {otherGroupLabel && (
                          <span
                            class="controlled-node-other-group-badge"
                            data-testid={`controls-machine-other-group-${m.serverId}`}
                            title={otherGroupLabel}
                          >
                            {otherGroupLabel}
                          </span>
                        )}
                      </span>
                      {m.remark && (
                        <span
                          class="server-remark-subtitle"
                          title={m.remark}
                          style={{ fontSize: 10.5, color: 'var(--light-text-muted, #94a3b8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}
                        >
                          {m.remark}
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
              {machineGroups.length > 0 && (
                <div style={{ ...aliasPickerDimStyle, padding: '4px 12px 6px' }}>
                  ↑↓ · ◂▸ {t('controlled_nodes.group_filter_label')} · ⏎
                </div>
              )}
            </div>
          );
        })()}

        {taskPairPickerOpen && filteredTaskPairReferences.length > 0 && (
          <div ref={taskPairPickerRef} class="controls-task-pair-picker" role="listbox" aria-label={t('task_pair.reference_picker')} style={aliasPickerContainerStyle}>
            <div style={aliasPickerGroupLabelStyle}>{t('task_pair.reference_picker')} {taskPairQuery ? `— "${taskPairQuery}"` : ''}</div>
            {filteredTaskPairReferences.map((task, idx) => {
              const highlighted = idx === activeTaskPairIndex;
              return (
                <div
                  key={task.taskId}
                  role="option"
                  aria-selected={highlighted ? 'true' : 'false'}
                  data-task-pair-id={task.taskId}
                  data-task-pair-title={task.title}
                  style={highlighted ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    const savedButtonSelection = consumeButtonPickerSelection('task_pair');
                    const activeTrigger = consumeActiveButtonTrigger('task_pair');
                    const recordedRange = consumeInlineTriggerRange('task_pair', ['task_pair']);
                    setTaskPairPickerOpen(false);
                    setTaskPairQuery('');
                    taskPairJustClosedRef.current = true;
                    setTimeout(() => { taskPairJustClosedRef.current = false; }, 150);
                    insertTaskPairReference(task.title, savedButtonSelection, activeTrigger, recordedRange);
                  }}
                  onMouseEnter={() => setTaskPairHighlightIdx(idx)}
                >
                  <span
                    class="controls-task-pair-status-badge"
                    data-task-pair-status={task.status}
                    aria-label={t(taskPairReferenceStatusKey(task.status))}
                    title={t(taskPairReferenceStatusKey(task.status))}
                  >
                    {t(taskPairReferenceStatusKey(task.status))}
                  </span>
                  <span class="controls-task-pair-title">{task.title}</span>
                </div>
              );
            })}
          </div>
        )}

        {cloudDocPickerOpen && activeSession && (
          <div
            ref={cloudDocPickerRef}
            class="controls-cloud-doc-picker"
            role="listbox"
            aria-label={t('cloud_docs.quote.reference_picker')}
            style={aliasPickerContainerStyle}
          >
            <div style={aliasPickerGroupLabelStyle}>
              {t('cloud_docs.quote.reference_picker')} {cloudDocQuery ? `— "${cloudDocQuery}"` : ''}
            </div>
            {filteredCloudDocs.length === 0 && (
              <div style={aliasPickerEmptyStyle}>
                {cloudDocLoading
                  ? t('cloud_docs.quote.reference_loading')
                  : cloudDocError
                    ? t('cloud_docs.quote.reference_error')
                    : cloudDocQuery
                      ? t('cloud_docs.quote.reference_no_results')
                      : t('cloud_docs.quote.reference_empty')}
              </div>
            )}
            {filteredCloudDocs.map((doc, idx) => {
              const highlighted = idx === activeCloudDocIndex;
              return (
                <div
                  key={doc.id}
                  role="option"
                  aria-selected={highlighted ? 'true' : 'false'}
                  data-cloud-doc-id={doc.id}
                  data-cloud-doc-name={doc.name}
                  data-hl={highlighted ? 'true' : undefined}
                  style={highlighted ? aliasPickerItemHighlightStyle : aliasPickerItemStyle}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    const savedButtonSelection = consumeButtonPickerSelection('cloud_doc');
                    const activeTrigger = consumeActiveButtonTrigger('cloud_doc');
                    const recordedRange = consumeInlineTriggerRange('cloud_doc', ['cloud_doc']);
                    closeCloudDocPicker(true);
                    insertCloudDocReference(doc, savedButtonSelection, activeTrigger, recordedRange);
                  }}
                  onMouseEnter={() => setCloudDocHighlightIdx(idx)}
                >
                  <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {doc.name}
                  </span>
                  {doc.folderName ? <span style={aliasPickerDimStyle}>{doc.folderName}</span> : null}
                  {doc.shared ? (
                    <span style={{ ...aliasPickerDimStyle, color: 'var(--light-info, #38bdf8)' }}>
                      {t('cloud_docs.quote.reference_shared')}
                      {doc.ownerLabel ? ` · ${doc.ownerLabel}` : ''}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {/*
          contenteditable div — iOS does NOT show the password/keychain autofill bar
          for contenteditable elements, unlike <input> or <textarea>.
        */}
        {mobileComposerExpanded && <div class="controls-composer-backdrop" onClick={() => setMobileComposerExpanded(false)} />}
        <VoiceHoldHud
          ref={voiceHoldHudRef}
          active={voiceHoldHudActive}
          phase={voiceHoldPhase}
          zone={voiceHoldZone}
          dragXRef={voiceHoldDragXRef}
          dropY={voiceHoldDropY}
          bottomClearance={voiceHoldBottomClearance}
          text={voiceHoldText}
          recognizing={voiceHoldRecognizing}
          liveAudio={voiceHoldLiveAudio}
          modelLoading={voiceModelLoading}
          serviceLabel={voiceHoldServiceLabel}
          fallbackReason={voiceHoldFallbackReason}
          transcriptRef={voiceHoldTranscriptRef}
          onClose={retireOrphanedVoiceHold}
        />
        <div ref={composerRef} class={`controls-composer${embeddedComposerActionCount > 0 ? ' controls-composer-with-trailing' : ''}${showEmbeddedMobileSendButton ? ' controls-composer-with-send-compact' : ''}${mobileComposerExpanded ? ' controls-composer-mobile-expanded' : ''}${voiceHoldReady ? ' controls-composer-voice-ready' : ''}${voiceHoldPendingRef.current ? ' controls-composer-voice-pending' : ''}${voiceHoldActive ? ' controls-composer-voice-holding' : ''}${voiceHoldHudActive && voiceHoldPhase === 'dropping' ? ' controls-composer-voice-dropping' : ''}`}>
          {!isMobileLayout && !compact && (
            <>
              <div
                class="controls-composer-resize-edge resize-hover-surface"
                role="separator"
                tabIndex={0}
                aria-orientation="horizontal"
                aria-label={t('session.composer_resize_top_edge_aria')}
                aria-valuemin={COMPOSER_HEIGHT_MIN_PX}
                aria-valuemax={COMPOSER_HEIGHT_MAX_PX}
                aria-valuenow={sharedComposerHeight ?? undefined}
                {...resizeHandleHoverEvents}
                onPointerDown={startComposerTopResize}
                onKeyDown={handleComposerResizeKeyDown}
              />
            </>
          )}
          <div
            ref={attachComposerDomRef}
            class={`controls-input${inputDisabled ? ' controls-input-disabled' : ''}${p2pMode !== 'solo' ? ' controls-input-p2p' : ''}${embeddedComposerActionCount > 0 ? ` controls-input-with-trailing controls-input-with-trailing-${embeddedComposerActionCount}` : ''}${inlineVoiceActive || inlineVoiceExpanded ? ' controls-input-inline-voice-expanded' : ''}${fileDragActive ? ' controls-input-file-drag-over' : ''}`}
            data-onboarding="chat-input"
            contenteditable={inputDisabled || voiceHoldActive || (voiceHoldReady && !(composerFocused || composerFocusedRef.current)) ? 'false' : 'true'}
            role="textbox"
            aria-multiline="true"
            aria-label={t('session.message_input_aria')}
            data-placeholder={placeholder}
            spellcheck={false}
            enterkeyhint={isMobileLayout ? 'send' : undefined}
            style={{
              ...(p2pMode !== 'solo' ? { borderColor: getP2pModeColor(p2pMode), boxShadow: `0 0 0 1px ${getP2pModeGlowColor(p2pMode)}` } : {}),
              ...(sharedComposerHeight !== null && !isMobileLayout && !compact ? (
                inlineVoiceActive || inlineVoiceExpanded
                  ? {
                      height: 'auto',
                      minHeight: `${sharedComposerHeight}px`,
                      maxHeight: `${Math.max(sharedComposerHeight, 240)}px`,
                    }
                  : {
                      height: `${sharedComposerHeight}px`,
                      minHeight: `${sharedComposerHeight}px`,
                      maxHeight: `${sharedComposerHeight}px`,
                    }
              ) : {}),
            }}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onClick={(event) => {
              const el = divRef.current;
              const tapState = composerTapStateRef.current;
              composerTapStateRef.current = null;
              const skipZoomCaretForInitialVoiceTap = skipZoomCaretOnNextClickRef.current;
              skipZoomCaretOnNextClickRef.current = false;
              if (!el || suppressComposerClickFocusRef.current) {
                pendingMobileInitialEndFocusRef.current = null;
                pendingTouchClickFocusConfirmRef.current = null;
                return;
              }
              if (inputDisabledRef.current) {
                pendingMobileInitialEndFocusRef.current = null;
                pendingTouchClickFocusConfirmRef.current = null;
                return;
              }
              if (
                (voiceHoldPendingRef.current || voiceHoldActiveRef.current)
                && (voiceHoldPointerRef.current?.captureLost || voiceHoldPointerRef.current === null)
              ) {
                retireOrphanedVoiceHold();
              }
              if (voiceHoldPendingRef.current || voiceHoldActiveRef.current) {
                pendingTouchClickFocusConfirmRef.current = null;
                return;
              }
              if (confirmPendingTouchFocusAndAutoDictate()) {
                pendingMobileInitialEndFocusRef.current = null;
                return;
              }
              const shouldMoveInitialMobileToEnd = pendingMobileInitialEndFocusRef.current !== null;
              pendingMobileInitialEndFocusRef.current = null;
              const isMobileViewport = typeof window !== 'undefined' && window.innerWidth <= 640;
              if (
                shouldMoveInitialMobileToEnd
                || !composerFocusedRef.current
                || el.getAttribute('contenteditable') !== 'true'
              ) {
                focusComposerForTyping(
                  shouldMoveInitialMobileToEnd || isMobileViewport
                    ? { moveCursorToEnd: true }
                    : undefined,
                );
              }
              const clickX = event.clientX === 0 && event.clientY === 0 && tapState ? tapState.x : event.clientX;
              const clickY = event.clientX === 0 && event.clientY === 0 && tapState ? tapState.y : event.clientY;
              if (
                !skipZoomCaretForInitialVoiceTap
                && !inlineVoiceActiveRef.current
                && !imeComposingRef.current
                && !tapState?.moved
                && !event.shiftKey
                && event.detail <= 1
                && !(clickX === 0 && clickY === 0 && event.detail === 0)
                && (el.textContent?.length ?? 0) > 0
                && el.getAttribute('contenteditable') === 'true'
              ) {
                const clickedChip = findClosestComposerTokenElement(event.target as Node | null, el);
                if (clickedChip) {
                  if (clickedChip.getAttribute(COMPOSER_TOKEN_KIND_ATTR) === 'quick_collab_ref') {
                    const targetServerId = clickedChip.getAttribute('data-quick-collab-server-id') ?? '';
                    const targetSessionKey = clickedChip.getAttribute('data-quick-collab-session-key') ?? '';
                    if (isQuickCollabCouncilMarker(targetServerId, targetSessionKey)) {
                      return;
                    }
                    if (isQuickCollabAllMarker(targetServerId, targetSessionKey)) {
                      setQuickCollabModalOpen(true);
                      return;
                    }
                    if (onCollabJump && targetServerId && targetSessionKey) {
                      onCollabJump({ serverId: targetServerId, sessionName: targetSessionKey, requireOnline: true });
                      return;
                    }
                  }
                  const chipRect = clickedChip.getBoundingClientRect();
                  const zoomMetrics = resolveCssZoomMetrics(el.ownerDocument ?? document, window, el);
                  const chipClickPt = clientPointToRectSpace(clickX, clickY, zoomMetrics);
                  const chipStart = measureComposerOffsetAtPoint(el, clickedChip, 0);
                  const chipRawLen = (clickedChip.getAttribute(COMPOSER_TOKEN_RAW_ATTR) ?? '').length;
                  const targetOffset = (chipRect.width > 0 && chipClickPt.x < chipRect.left + chipRect.width / 2)
                    ? chipStart
                    : chipStart + chipRawLen;
                  setComposerCaretOffset(el, targetOffset);
                  lastComposerSelectionRef.current = {
                    start: targetOffset,
                    end: targetOffset,
                    textSnapshot: readComposerElementText(el, { preserveEditingLines: true }),
                  };
                } else {
                  const appliedPreFocus = tapState?.preFocusCaret
                    ? applyContentEditableCaretTarget(el, tapState.preFocusCaret)
                    : false;
                  if (!appliedPreFocus) {
                    placeContentEditableCaretAtPoint(el, clickX, clickY);
                  }
                }
              }
              const postHoldClickBlocked = !!tapState?.holdActivated || Date.now() < postVoiceHoldClickGuardUntilRef.current;
              maybeTriggerAutoDictateOnComposerActivation(
                !postHoldClickBlocked && !tapState?.moved && (event.button === undefined || event.button === 0),
              );
            }}
            onPointerDown={handleComposerVoicePointerDown}
            onPointerMove={handleComposerVoicePointerMove}
            onPointerUp={(e) => handleComposerVoicePointerEnd(e, false)}
            onPointerCancel={(e) => handleComposerVoicePointerEnd(e, true)}
            onTouchEnd={() => confirmPendingTouchFocus(false)}
            onContextMenu={(e) => {
              pendingMobileInitialEndFocusRef.current = null;
              pendingTouchClickFocusConfirmRef.current = null;
              if (voiceHoldPendingRef.current || voiceHoldActiveRef.current) {
                e.preventDefault();
              }
            }}
            onInput={(event) => {
              invalidateInlineVoiceIfPendingEdit({ onlyIfTextChanged: true });
              const currentText = divRef.current ? readComposerElementText(divRef.current) : '';
              const editingText = divRef.current
                ? readComposerElementText(divRef.current, { preserveEditingLines: true })
                : '';
              syncHistoryEditOrDraft(
                editingText,
                getNavigableHistory(quickData.data, activeSessionIncognito ? undefined : activeSession?.name),
              );
              const nextHasText = !!currentText.trim();
              hasTextRef.current = nextHasText;
              setHasText(nextHasText);
              if (!nextHasText) {
                setInlineVoiceExpanded(false);
              }
              const liveSel = divRef.current && !programmaticVoiceWriteRef.current
                ? getComposerSelectionOffsets(divRef.current)
                : null;
              if (liveSel) {
                lastComposerSelectionRef.current = {
                  start: liveSel.start,
                  end: liveSel.end,
                  textSnapshot: editingText,
                };
              }
              publishComposerText(currentText);
              syncMobileComposerMetrics();
              if (sendWarning) clearSendWarning();
              if (voiceHoldError) setVoiceHoldError(null);
              if (atSelectionLockRef.current && currentText !== atSelectionSnapshotRef.current) {
                atSelectionLockRef.current = false;
                atSelectionSnapshotRef.current = currentText;
              }
              // Match inline triggers strictly before the live caret so mid-draft
              // typing (e.g. "Before &sp| After") filters live without breaking.
              // On synthetic `el.textContent = ...` edits (jsdom / autofill),
              // Selection may remain collapsed at 0 on a non-delete input event;
              // fall back to end of text so trailing triggers still match.
              const inputEvent = event as InputEvent;
              const isDeleteInput = typeof inputEvent.inputType === 'string' && inputEvent.inputType.startsWith('delete');
              const caretOffset = liveSel && !(liveSel.start === 0 && liveSel.end === 0 && editingText.length > 0 && !isDeleteInput)
                ? liveSel.end
                : editingText.length;
              const text = editingText.slice(0, caretOffset);
              if (imeComposingRef.current && shouldHealImeOnInputEvent(inputEvent)) {
                imeComposingRef.current = false;
              }
              const inputIsComposing = imeComposingRef.current
                || inputEvent.isComposing === true;
              if (divRef.current && !inputIsComposing && !programmaticVoiceWriteRef.current && !inlineVoiceActiveRef.current) {
                if (needsComposerTokenDomSync(divRef.current, editingText, composerTokenRenderOptionsRef.current)) {
                  renderTextIntoComposerElement(divRef.current, editingText, composerTokenRenderOptionsRef.current);
                  if (liveSel) {
                    setComposerSelectionOffsets(divRef.current, liveSel.start, liveSel.end);
                  }
                } else if (divRef.current.querySelector(`[${COMPOSER_TOKEN_RAW_ATTR}]`) && ensureComposerTokenCaretAnchors(divRef.current)) {
                  if (liveSel) {
                    setComposerSelectionOffsets(divRef.current, liveSel.start, liveSel.end);
                  }
                }
              }
              const suppressQuickPhrase = quickPhraseInputSuppressRef.current;
              quickPhraseInputSuppressRef.current = false;
              const pasteSuppressed = aliasPasteSuppressRef.current;
              aliasPasteSuppressRef.current = false;
              const serverPasteSuppressed = serverPasteSuppressRef.current;
              serverPasteSuppressRef.current = false;
              const machinePasteSuppressed = machinePasteSuppressRef.current;
              machinePasteSuppressRef.current = false;
              const cloudDocPasteSuppressed = cloudDocPasteSuppressRef.current;
              cloudDocPasteSuppressRef.current = false;
              // Clear legacy saved-selection fallback on input, while preserving
              // activeButtonTriggerRef so button-inserted triggers drive live search.
              if (buttonPickerSelectionRef.current) {
                buttonPickerSelectionRef.current = null;
              }

              const closeCompetingPickersForCloudDoc = () => {
                setAtPickerOpen(false);
                setAtPickerStage('choose');
                setAtQuery('');
                setAliasPickerOpen(false);
                setAliasQuery('');
                setServerPickerOpen(false);
                setServerQuery('');
                dismissInlineMachinePicker();
                setTaskPairPickerOpen(false);
                setTaskPairQuery('');
                closeQuickSuggestions();
              };

              // @@ → open the TEAM dropdown (combos / workflows). Selecting one
              // launches a team discussion immediately with the current composer
              // text as the topic. (Single-agent @@ selection was removed — it
              // had little value vs. the combo/flow team discussion.) Strip the
              // @@ trigger but keep the preceding text as the topic.
              const doubleAt = !inputIsComposing ? text.match(/[@\uFF20]{2}[\w-]*$/) : null;
              const activeBtnTrigger = !doubleAt && !inputIsComposing
                ? matchActiveButtonTrigger(text)
                : null;
              const cloudDocTrigger = !doubleAt && !inputIsComposing && !cloudDocPasteSuppressed && !activeBtnTrigger
                ? matchInlineCloudDocTrigger(text)
                : null;
              const keepCloudDocDuringComposition = !doubleAt
                && inputIsComposing
                && cloudDocPickerOpen
                && !cloudDocPasteSuppressed;

              if (doubleAt) {
                activeButtonTriggerRef.current = null;
                clearInlineTriggerRange();
                const doubleAtStart = doubleAt.index ?? Math.max(0, caretOffset - doubleAt[0].length);
                const before = `${editingText.slice(0, doubleAtStart)}${editingText.slice(caretOffset)}`;
                if (divRef.current) {
                  writeComposerManualText(divRef.current, before);
                  focusComposerForTyping();
                  setComposerCaretOffset(divRef.current, doubleAtStart);
                }
                setHasText(!!before.trim());
                publishComposerText(before);
                syncMobileComposerMetrics();
                closeCompetingPickersForCloudDoc();
                if (cloudDocPickerOpen) closeCloudDocPicker();
                setP2pOpen(true);
              } else if (activeBtnTrigger) {
                const { kind, query, trigger } = activeBtnTrigger;
                const nextModelBorrow = (kind === 'model' || kind === 'command')
                  ? reconcileModelBorrow(editingText, trigger.start, caretOffset, trigger.modelBorrow, kind === 'model')
                  : undefined;
                let nextInsertedText = trigger.insertedText;
                if (kind === 'model' && query === '') {
                  const fullSpan = editingText.slice(trigger.start, caretOffset);
                  nextInsertedText = nextModelBorrow ? fullSpan.slice(0, -1) : fullSpan;
                } else if (kind === 'command' && query === '') {
                  nextInsertedText = `${trigger.addedLeadingSpace ? ' ' : ''}${editingText.slice(trigger.symbolStart, caretOffset)}`;
                }
                activeButtonTriggerRef.current = {
                  ...trigger,
                  insertedText: nextInsertedText,
                  textSnapshot: editingText,
                  modelBorrow: nextModelBorrow,
                };
                const rangeOwner: InlinePickerOwner = (kind === 'phrase' || kind === 'command' || kind === 'model') ? 'quick' : kind;
                setInlineTriggerRange({
                  owner: rangeOwner,
                  kind,
                  start: trigger.start,
                  symbolStart: trigger.symbolStart,
                  end: caretOffset,
                  textSnapshot: editingText,
                  ...(nextModelBorrow ? { modelBorrow: nextModelBorrow } : {}),
                });
                if (kind === 'cloud_doc') {
                  closeCompetingPickersForCloudDoc();
                  setCloudDocQuery(query);
                  setCloudDocHighlightIdx(0);
                  setCloudDocPickerOpen(true);
                } else if (kind === 'task_pair') {
                  if (cloudDocPickerOpen) closeCloudDocPicker();
                  setAtPickerOpen(false);
                  setAtPickerStage('choose');
                  setAtQuery('');
                  setAliasPickerOpen(false);
                  setAliasQuery('');
                  setServerPickerOpen(false);
                  setServerQuery('');
                  dismissInlineMachinePicker();
                  setQuickSuggestionKind(null);
                  setQuickSuggestionQuery('');
                  setTaskPairQuery(query);
                  setTaskPairHighlightIdx(0);
                  setTaskPairPickerOpen(true);
                } else if (kind === 'phrase' || kind === 'command' || kind === 'model') {
                  if (cloudDocPickerOpen) closeCloudDocPicker();
                  setAtPickerOpen(false);
                  setAtPickerStage('choose');
                  setAtQuery('');
                  setAliasPickerOpen(false);
                  setAliasQuery('');
                  setServerPickerOpen(false);
                  setServerQuery('');
                  dismissInlineMachinePicker();
                  setTaskPairPickerOpen(false);
                  setTaskPairQuery('');
                  setQuickSuggestionKind(kind);
                  setQuickSuggestionQuery(query);
                  setQuickSuggestionHighlightIdx(0);
                } else {
                  if (cloudDocPickerOpen) closeCloudDocPicker();
                  setAliasPickerOpen(false);
                  setAliasQuery('');
                  setServerPickerOpen(false);
                  setServerQuery('');
                  dismissInlineMachinePicker();
                  setTaskPairPickerOpen(false);
                  setTaskPairQuery('');
                  setQuickSuggestionKind(null);
                  setQuickSuggestionQuery('');
                  setAtPickerOpen(true);
                  setAtQuery(query);
                }
              } else if (cloudDocTrigger !== null) {
                // Single-owner precedence: when `&` Cloud Docs owns the current tail
                // (including queries containing `@`, e.g. `&@`), clear all competing
                // pickers unconditionally in this render without reading stale booleans.
                closeCompetingPickersForCloudDoc();
                const symbolStart = Math.max(0, caretOffset - cloudDocTrigger.length - 1);
                setInlineTriggerRange({
                  owner: 'cloud_doc',
                  kind: 'cloud_doc',
                  start: symbolStart,
                  symbolStart,
                  end: caretOffset,
                  textSnapshot: editingText,
                });
                setCloudDocQuery(cloudDocTrigger);
                setCloudDocHighlightIdx(0);
                setCloudDocPickerOpen(true);
              } else if (keepCloudDocDuringComposition) {
                // Keep open `&` dropdown intact during IME composition while
                // preventing `@` or other triggers from opening alongside it.
                closeCompetingPickersForCloudDoc();
              } else if (inputIsComposing && activeButtonTriggerRef.current) {
                // Keep any button-opened picker intact during IME composition.
              } else {
                if (cloudDocPickerOpen) {
                  closeCloudDocPicker();
                }

                const skillTrigger = inputIsComposing ? null : matchInlineSkillTrigger(text);
                const modelTrigger = inputIsComposing ? null : matchModelCommandTrigger(text);
                const slashTrigger = inputIsComposing ? null : matchSlashCommandTrigger(text, t, activeSession?.agentType);
                const hasSkillSuggestions = skillTrigger !== null
                  && filterAgentSkills(agentSkills, skillTrigger).length > 0;
                const prevQuickRange = inlineTriggerRangeRef.current?.owner === 'quick'
                  ? inlineTriggerRangeRef.current
                  : null;
                if (skillTrigger !== null && hasSkillSuggestions) {
                  const symbolStart = Math.max(0, caretOffset - skillTrigger.length - 1);
                  setInlineTriggerRange({
                    owner: 'quick',
                    kind: 'skill',
                    start: symbolStart,
                    symbolStart,
                    end: caretOffset,
                    textSnapshot: editingText,
                  });
                  setQuickSuggestionKind('skill');
                  setQuickSuggestionQuery(skillTrigger);
                  setQuickSuggestionHighlightIdx(0);
                } else if (modelTrigger !== null) {
                  const nextModelBorrow = prevQuickRange?.symbolStart === 0
                    && (prevQuickRange.kind === 'model' || prevQuickRange.kind === 'command')
                    ? reconcileModelBorrow(editingText, 0, caretOffset, prevQuickRange.modelBorrow, true)
                    : undefined;
                  setInlineTriggerRange({
                    owner: 'quick',
                    kind: 'model',
                    start: 0,
                    symbolStart: 0,
                    end: caretOffset,
                    textSnapshot: editingText,
                    ...(nextModelBorrow ? { modelBorrow: nextModelBorrow } : {}),
                  });
                  setQuickSuggestionKind('model');
                  setQuickSuggestionQuery(modelTrigger);
                  setQuickSuggestionHighlightIdx(0);
                } else if (slashTrigger !== null) {
                  const nextModelBorrow = prevQuickRange?.symbolStart === 0
                    && (prevQuickRange.kind === 'model' || prevQuickRange.kind === 'command')
                    ? reconcileModelBorrow(editingText, 0, caretOffset, prevQuickRange.modelBorrow, false)
                    : undefined;
                  setInlineTriggerRange({
                    owner: 'quick',
                    kind: 'command',
                    start: 0,
                    symbolStart: 0,
                    end: caretOffset,
                    textSnapshot: editingText,
                    ...(nextModelBorrow ? { modelBorrow: nextModelBorrow } : {}),
                  });
                  setQuickSuggestionKind('command');
                  setQuickSuggestionQuery(slashTrigger);
                  setQuickSuggestionHighlightIdx(0);
                } else {
                  const phraseTrigger = inputIsComposing || suppressQuickPhrase
                    ? null
                    : matchQuickPhraseTrigger(text);
                  const hasPhraseSuggestions = phraseTrigger !== null
                    && getQuickPhraseSuggestions(quickData.data.phrases, phraseTrigger, t).length > 0;
                  if (phraseTrigger !== null && hasPhraseSuggestions) {
                    setInlineTriggerRange({
                      owner: 'quick',
                      kind: 'phrase',
                      start: 0,
                      symbolStart: 0,
                      end: caretOffset,
                      textSnapshot: editingText,
                    });
                    setQuickSuggestionKind('phrase');
                    setQuickSuggestionQuery(phraseTrigger);
                    setQuickSuggestionHighlightIdx(0);
                  } else {
                    clearInlineTriggerRange('quick');
                    if (quickSuggestionKind !== null) {
                      closeQuickSuggestions();
                    }
                  }
                }

                // Single @ / fullwidth ＠ → choose stage (files + agents menu).
                // Allow bare `foo@` immediately, but close & suppress once an
                // email-adjacent domain character follows `@` (e.g. `email@h`).
                // When already inside the `servers` stage, allow spaces and
                // pasted `::(<id>)-(<name>)` queries from the tracked `@` start
                // through the caret without relaxing normal `@`/email rules.
                const serverStageTrackedAt = resolveAtServerStageQuery(text, caretOffset);
                const singleAt = serverStageTrackedAt ? null : text.match(/[@\uFF20]([^\s@\uFF20]*)$/);
                let atOwnsInput = false;
                if (serverStageTrackedAt || singleAt) {
                  const query = serverStageTrackedAt ? serverStageTrackedAt.query : singleAt![1];
                  const atIndex = serverStageTrackedAt
                    ? serverStageTrackedAt.index
                    : (singleAt!.index ?? Math.max(0, caretOffset - singleAt![0].length));
                  const charBeforeAt = atIndex > 0 ? text[atIndex - 1] : '';
                  const isEmailAdjacentAt = /[A-Za-z0-9._%+-]/u.test(charBeforeAt);
                  if (query.length > 0 && isEmailAdjacentAt) {
                    clearInlineTriggerRange('at');
                    setAtPickerOpen(false);
                    setAtPickerStage('choose');
                    setAtQuery('');
                  } else if (!atPickerOpen) {
                    if (query.length === 0) {
                      atOwnsInput = true;
                      setInlineTriggerRange({
                        owner: 'at',
                        kind: 'at',
                        start: atIndex,
                        symbolStart: atIndex,
                        end: caretOffset,
                        textSnapshot: editingText,
                      });
                      setAtPickerOpen(true);
                      setAtPickerStage('choose');
                      setAtQuery('');
                    } else {
                      clearInlineTriggerRange('at');
                      setAtPickerOpen(false);
                    }
                  } else if (atPickerStage === 'choose') {
                    atOwnsInput = true;
                    setInlineTriggerRange({
                      owner: 'at',
                      kind: 'at',
                      start: atIndex,
                      symbolStart: atIndex,
                      end: caretOffset,
                      textSnapshot: editingText,
                    });
                    if (query.length === 0) {
                      setAtPickerOpen(true);
                      setAtQuery('');
                    } else {
                      // Keep the picker open and let the query flow through:
                      // AtPicker owns the stage and drops into file search on
                      // the first typed character.
                      setAtPickerOpen(true);
                      setAtQuery(query);
                    }
                  } else {
                    atOwnsInput = true;
                    setInlineTriggerRange({
                      owner: 'at',
                      kind: 'at',
                      start: atIndex,
                      symbolStart: atIndex,
                      end: caretOffset,
                      textSnapshot: editingText,
                    });
                    setAtPickerOpen(true);
                    setAtQuery(query);
                  }
                } else {
                  clearInlineTriggerRange('at');
                  setAtPickerOpen(false);
                  setAtPickerStage('choose');
                  setAtQuery('');
                }

                // Inline `;` alias autocomplete. Independent of the @ trigger.
                // Suppressed during IME composition and on the input event that
                // immediately follows a paste (both must not open the picker).
                const aliasTrigger = (inputIsComposing || pasteSuppressed)
                  ? null
                  : matchInlineAliasTrigger(text);
                if (aliasTrigger !== null) {
                  const symbolStart = Math.max(0, caretOffset - aliasTrigger.length - 1);
                  setInlineTriggerRange({
                    owner: 'alias',
                    kind: 'alias',
                    start: symbolStart,
                    symbolStart,
                    end: caretOffset,
                    textSnapshot: editingText,
                  });
                  setAliasQuery(aliasTrigger);
                  setAliasHighlightIdx(0);
                  setAliasPickerOpen(true);
                } else if (aliasPickerOpen) {
                  clearInlineTriggerRange('alias');
                  setAliasPickerOpen(false);
                  setAliasQuery('');
                }

                // Inline `:` / `：` server autocomplete. Independent of `;`/`^`,
                // but yields cleanly whenever `@` owns the current input event.
                // Suppressed during IME composition and on the input event
                // immediately following a paste.
                const serverTrigger = (inputIsComposing || serverPasteSuppressed || atOwnsInput)
                  ? null
                  : matchInlineServerTrigger(text);
                if (serverTrigger !== null) {
                  const symbolStart = Math.max(0, caretOffset - serverTrigger.length - 1);
                  setInlineTriggerRange({
                    owner: 'server',
                    kind: 'server',
                    start: symbolStart,
                    symbolStart,
                    end: caretOffset,
                    textSnapshot: editingText,
                  });
                  setServerQuery(serverTrigger);
                  setServerHighlightIdx(0);
                  setServerPickerOpen(true);
                } else if (serverPickerOpen || atOwnsInput) {
                  clearInlineTriggerRange('server');
                  setServerPickerOpen(false);
                  setServerQuery('');
                }

                // Inline `^` machine autocomplete. Independent of the `@`/`;`
                // triggers. Suppressed during IME composition and on the input
                // event immediately following a paste when the picker was closed.
                syncInlineMachinePicker(text, !(inputIsComposing || machinePasteSuppressed), editingText, caretOffset);

                const taskPairTrigger = inputIsComposing ? null : matchTaskPairReferenceTrigger(text);
                const taskPairMatches = taskPairTrigger === null
                  ? []
                  : filterTaskPairReferences(taskPairReferences, taskPairTrigger);
                if (taskPairTrigger !== null && taskPairMatches.length > 0) {
                  const symbolStart = Math.max(0, caretOffset - taskPairTrigger.length - 1);
                  setInlineTriggerRange({
                    owner: 'task_pair',
                    kind: 'task_pair',
                    start: symbolStart,
                    symbolStart,
                    end: caretOffset,
                    textSnapshot: editingText,
                  });
                  setTaskPairQuery(taskPairTrigger);
                  setTaskPairHighlightIdx(0);
                  setTaskPairPickerOpen(true);
                } else if (taskPairPickerOpen) {
                  clearInlineTriggerRange('task_pair');
                  setTaskPairPickerOpen(false);
                  setTaskPairQuery('');
                }
              }
            }}
            onBeforeInput={handleComposerBeforeInput}
            onCopy={(e) => handleComposerCopyOrCut(e, false)}
            onCut={(e) => handleComposerCopyOrCut(e, true)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onDragEnter={handleFileDragEnter}
            onDragOver={handleFileDragOver}
            onDragLeave={handleFileDragLeave}
            onDrop={handleFileDrop}
          />
          {mobileComposerDualRow && activeSession && !inputDisabled && (
            <div
              class="controls-composer-quick-triggers"
              role="toolbar"
              aria-label={t('session.quick_triggers.aria')}
            >
              <button
                type="button"
                class={`controls-composer-quick-trigger controls-composer-quick-trigger-glyph${atPickerOpen ? ' is-active' : ''}`}
                data-quick-trigger="at"
                aria-pressed={atPickerOpen}
                aria-label={t('session.quick_triggers.at')}
                title={t('session.quick_triggers.at')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleQuickTriggerClick('at')}
              >
                @
              </button>
              {quickData.data.phrases.length > 0 && (
                <button
                  type="button"
                  class={`controls-composer-quick-trigger${quickSuggestionKind === 'phrase' ? ' is-active' : ''}`}
                  data-quick-trigger="phrase"
                  aria-pressed={quickSuggestionKind === 'phrase'}
                  aria-label={t('session.quick_triggers.phrase')}
                  title={t('session.quick_triggers.phrase')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuickTriggerClick('phrase')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="4" y1="9" x2="20" y2="9" />
                    <line x1="4" y1="15" x2="20" y2="15" />
                    <line x1="10" y1="3" x2="8" y2="21" />
                    <line x1="16" y1="3" x2="14" y2="21" />
                  </svg>
                </button>
              )}
              {!isShellLike && (
                <button
                  type="button"
                  class={`controls-composer-quick-trigger${cloudDocPickerOpen ? ' is-active' : ''}`}
                  data-quick-trigger="cloud_doc"
                  aria-pressed={cloudDocPickerOpen}
                  aria-label={t('session.quick_triggers.cloud_doc')}
                  title={t('session.quick_triggers.cloud_doc')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuickTriggerClick('cloud_doc')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <polyline points="14 2 14 8 20 8" />
                    <line x1="8" y1="13" x2="16" y2="13" />
                    <line x1="8" y1="17" x2="13" y2="17" />
                  </svg>
                </button>
              )}
              {!isShellLike && taskPairReferences.length > 0 && (
                <button
                  type="button"
                  class={`controls-composer-quick-trigger${taskPairPickerOpen ? ' is-active' : ''}`}
                  data-quick-trigger="task_pair"
                  aria-pressed={taskPairPickerOpen}
                  aria-label={t('session.quick_triggers.task_pair')}
                  title={t('session.quick_triggers.task_pair')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuickTriggerClick('task_pair')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M9 11l3 3L22 4" />
                    <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                  </svg>
                </button>
              )}
              {quickCollabAvailable && quickCollabHasLeadingTargets && (
                <button
                  type="button"
                  class={`quick-collab-wake-toggle${quickCollabWakeHost ? ' is-active' : ''}`}
                  data-testid="quick-collab-wake-host-toggle-mobile"
                  aria-pressed={quickCollabWakeHost}
                  title={t('quick_collab.wake_host_toggle_title')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuickCollabWakeHost((v) => !v)}
                >
                  {t('quick_collab.wake_host_toggle')}
                </button>
              )}
              {quickCollabAvailable && (
                <button
                  type="button"
                  class={`controls-composer-quick-trigger quick-collab-badge-btn${quickCollabModalOpen ? ' is-active' : ''}`}
                  data-quick-trigger="quick_collab"
                  data-testid="quick-collab-trigger-mobile"
                  aria-pressed={quickCollabModalOpen}
                  aria-label={t('quick_collab.trigger_aria', { count: quickCollab.agents.length })}
                  title={t('quick_collab.trigger_title')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuickCollabModalOpen(true)}
                >
                  <span aria-hidden="true">👥</span>
                  {quickCollab.agents.length > 0 && (
                    <span class="quick-collab-badge-count" data-testid="quick-collab-badge-count">
                      {quickCollab.agents.length}
                    </span>
                  )}
                </button>
              )}
              {!isShellLike && (
                <button
                  type="button"
                  class={`controls-composer-quick-trigger${quickSuggestionKind === 'command' || quickSuggestionKind === 'model' ? ' is-active' : ''}`}
                  data-quick-trigger="command"
                  aria-pressed={quickSuggestionKind === 'command' || quickSuggestionKind === 'model'}
                  aria-label={t('session.quick_triggers.command')}
                  title={t('session.quick_triggers.command')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuickTriggerClick('command')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="4 17 10 11 4 5" />
                    <line x1="12" y1="19" x2="20" y2="19" />
                  </svg>
                </button>
              )}
            </div>
          )}
          <ComposerTrailingActionsSection
            isMobileLayout={isMobileLayout}
            voiceAvailable={voiceAvailable}
            inlineDesktopVoice={inlineDesktopVoice}
            hasText={hasText}
            inlineVoiceActive={inlineVoiceActive}
            autoDictate={autoDictateEnabled}
            composerFocusedRef={composerFocusedRef}
            subscribeFocus={subscribeComposerFocus}
            embeddedVoiceButtonRef={embeddedVoiceButtonRef}
            embeddedPasteButtonRef={embeddedPasteButtonRef}
            nativePasteOverlayActive={nativePasteOverlayActive}
            inputDisabled={inputDisabled}
            sendDisabled={sendDisabled}
            showEmbeddedMobileSendButton={showEmbeddedMobileSendButton}
            hasVoiceNotepadDraft={hasVoiceNotepadDraft}
            onPointerDownVoice={handleEmbeddedVoicePointerDown}
            onPointerMoveVoice={handleEmbeddedVoicePointerMove}
            onPointerUpVoice={handleEmbeddedVoicePointerUp}
            onPointerCancelVoice={handleEmbeddedVoicePointerCancel}
            onPointerLeaveVoice={handleEmbeddedVoicePointerLeave}
            onLostPointerCaptureVoice={handleEmbeddedVoiceLostPointerCapture}
            onContextMenuVoice={handleEmbeddedVoiceContextMenu}
            onClickVoice={handleEmbeddedVoiceClick}
            onPasteClick={handleMobilePasteClick}
            onSend={handleSend}
            embeddedAttachmentNode={showEmbeddedAttachmentButton ? (
              <ComposerUploadAction
                layout={uploadActionLayout}
                buttonClass="btn btn-voice btn-attachment-embedded"
                {...sharedUploadActionProps}
                preferOpenDown={isMobileLayout && mobileComposerExpanded}
                preventPointerBlur
              />
            ) : null}
          />
        </div>
        {isMobileLayout && (showMobileStackedAttachmentButton || showDeliveryModeToggle) && (
          <div class="composer-mobile-side-actions">
            {showMobileStackedAttachmentButton && (
              <ComposerUploadAction
                layout={uploadActionLayout}
                buttonClass="btn btn-voice btn-attachment-mobile-stacked"
                {...sharedUploadActionProps}
                preferOpenDown={false}
                preventPointerBlur
              />
            )}
            {showDeliveryModeToggle && (
              <button
                type="button"
                class={`composer-delivery-mode composer-delivery-mode-mobile${directAppendMode ? ' is-append' : ' is-queue'}`}
                onClick={handleDeliveryModeToggle}
                aria-pressed={directAppendMode}
                aria-label={`${deliveryModeLabel}: ${deliveryModeDescription}`}
                title={deliveryModeDescription}
                disabled={inputDisabled}
              >
                <ComposerDeliveryModeIcon append={directAppendMode} />
              </button>
            )}
          </div>
        )}
        {serverId && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={handleDirectUploadInputChange}
            />
            {r2RelayAvailable && (
              <input
                ref={relayFileInputRef}
                data-testid="composer-r2-upload-input"
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (isAndroidRef.current) {
                    handleAndroidPickerInputChange('relay_files', e);
                    return;
                  }
                  const input = e.target as HTMLInputElement;
                  void handleFileUpload(input.files, { preferRelay: true });
                  input.value = '';
                }}
              />
            )}
            {isAndroid && (
              <>
                <input
                  ref={cameraInputRef}
                  data-testid="composer-camera-upload-input"
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: 'none' }}
                  onChange={(e) => handleAndroidPickerInputChange('camera', e)}
                />
                <input
                  ref={galleryInputRef}
                  data-testid="composer-gallery-upload-input"
                  type="file"
                  accept="image/*,video/*"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => handleAndroidPickerInputChange('gallery', e)}
                />
                <input
                  ref={androidFileInputRef}
                  data-testid="composer-android-file-upload-input"
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => handleAndroidPickerInputChange('android_files', e)}
                />
              </>
            )}
            {!isMobileLayout && (
              <>
                {quickCollabAvailable && quickCollabHasLeadingTargets && (
                  <button
                    type="button"
                    class={`quick-collab-wake-toggle${quickCollabWakeHost ? ' is-active' : ''}`}
                    data-testid="quick-collab-wake-host-toggle"
                    aria-pressed={quickCollabWakeHost}
                    title={t('quick_collab.wake_host_toggle_title')}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setQuickCollabWakeHost((v) => !v)}
                  >
                    {t('quick_collab.wake_host_toggle')}
                  </button>
                )}
                {quickCollabAvailable && (
                  <button
                    type="button"
                    class={`btn btn-voice quick-collab-badge-btn${quickCollabModalOpen ? ' is-active' : ''}`}
                    data-testid="quick-collab-trigger-desktop"
                    aria-pressed={quickCollabModalOpen}
                    aria-label={t('quick_collab.trigger_aria', { count: quickCollab.agents.length })}
                    title={t('quick_collab.trigger_title')}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setQuickCollabModalOpen(true)}
                  >
                    <span aria-hidden="true">👥</span>
                    {quickCollab.agents.length > 0 && (
                      <span class="quick-collab-badge-count" data-testid="quick-collab-badge-count">
                        {quickCollab.agents.length}
                      </span>
                    )}
                  </button>
                )}
                <ComposerUploadAction
                  layout={uploadActionLayout}
                  buttonClass="btn btn-voice"
                  {...sharedUploadActionProps}
                />
              </>
            )}
          </>
        )}
        <ComposerDesktopVoiceTrigger
          isMobileLayout={isMobileLayout}
          voiceAvailable={voiceAvailable}
          inlineDesktopVoice={inlineDesktopVoice}
          hasText={hasText}
          inlineVoiceActive={inlineVoiceActive}
          autoDictate={autoDictateEnabled}
          composerFocusedRef={composerFocusedRef}
          subscribeFocus={subscribeComposerFocus}
          desktopVoiceButtonRef={desktopVoiceButtonRef}
          pendingDesktopVoiceFocusRef={pendingDesktopVoiceFocusRef}
          inputDisabled={inputDisabled}
          hasVoiceNotepadDraft={hasVoiceNotepadDraft}
          onActivate={() => handleVoiceButtonActivate()}
          onToggleAutoDictate={handleToggleAutoDictateFromMic}
        />
        {showDesktopVoiceEngineSelect && (
          <select
            class="desktop-voice-engine-select"
            data-testid="desktop-voice-engine-select"
            aria-label={t('voice.engine_label')}
            title={
              desktopActiveRemotePrimaryId
                ? (desktopRemoteProviderOptions.find((p) => p.deviceId === desktopActiveRemotePrimaryId)
                    ? formatRemoteEngineOptionLabel(
                        desktopRemoteProviderOptions.find((p) => p.deviceId === desktopActiveRemotePrimaryId)!,
                      )
                    : t('voice.shared_provider_offline_option'))
                : t('voice.engine_local')
            }
            value={desktopVoiceEngineValue}
            disabled={inputDisabled}
            onInput={(e) => { void handleDesktopVoiceEngineChange((e.currentTarget as HTMLSelectElement).value); }}
            onChange={(e) => { void handleDesktopVoiceEngineChange((e.currentTarget as HTMLSelectElement).value); }}
          >
            <option value="local" selected={desktopVoiceEngineValue === 'local'}>
              {t('voice.engine_local')}
            </option>
            {desktopRemoteProviderOptions.map((provider) => {
              const val = `remote:${provider.deviceId}`;
              return (
                <option key={provider.deviceId} value={val} selected={desktopVoiceEngineValue === val}>
                  {formatRemoteEngineOptionLabel(provider)}
                </option>
              );
            })}
            {desktopActiveRemotePrimaryMissing && desktopActiveRemotePrimaryId && (
              <option value={`remote:${desktopActiveRemotePrimaryId}`} selected>
                {t('voice.shared_provider_offline_option')}
              </option>
            )}
          </select>
        )}
        {showPcVoiceMicSelect && (() => {
          const resolvedAutoPhysical = pcVoiceDevices.find((d) => d.isDefault && d.isPhysical)
            ?? pcVoiceDevices.find((d) => d.isPhysical)
            ?? null;
          const autoMicLabel = resolvedAutoPhysical
            ? `${t('voice.mic_auto_prefix')} · ${resolvedAutoPhysical.name}`
            : t('voice.mic_auto');
          const hasExplicitMissing = pcVoiceSelectedDevice !== 'auto'
            && !pcVoiceDevices.some((d) => d.uid === pcVoiceSelectedDevice);
          const selectedLabel = pcVoiceSelectedDevice === 'auto'
            ? autoMicLabel
            : (pcVoiceDevices.find((d) => d.uid === pcVoiceSelectedDevice)?.name ?? pcVoiceSelectedDevice);
          return (
            <select
              class="pc-voice-mic-select"
              data-testid="pc-voice-mic-select"
              aria-label={t('voice.mic_select_label')}
              title={selectedLabel}
              value={pcVoiceSelectedDevice}
              disabled={inputDisabled}
              onFocus={() => { void refreshPcVoiceInputDevices(); }}
              onPointerDown={() => { void refreshPcVoiceInputDevices(); }}
              onInput={(e) => handlePcVoiceMicSelectChange((e.currentTarget as HTMLSelectElement).value)}
              onChange={(e) => handlePcVoiceMicSelectChange((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="auto">{autoMicLabel}</option>
              {hasExplicitMissing && (
                <option value={pcVoiceSelectedDevice}>{pcVoiceSelectedDevice}</option>
              )}
              {pcVoiceDevices.map((dev) => (
                <option key={dev.uid} value={dev.uid}>{dev.name}</option>
              ))}
            </select>
          );
        })()}
        {!isMobileLayout && (
          <button
            class="btn btn-primary"
            onClick={handleSend}
            disabled={sendDisabled}
          >
            {t('common.send')}
          </button>
        )}
        {/* Config mode: show gear to open settings panel inline with send row */}
        {p2pMode === P2P_CONFIG_MODE && (
          <button
            class="btn btn-secondary controls-icon-btn"
            onClick={() => openP2pConfigPanel('participants')}
            disabled={disabled}
            title={t('p2p.settings_title')}
          >
            ⚙
          </button>
        )}

        {/* Menu button — hidden in compact mode */}
        {!compact && <div class="menu-wrap" ref={menuRef}>
          <button
            class="btn btn-secondary controls-icon-btn"
            onClick={() => { setMenuOpen((o) => !o); resetConfirm(); }}
            disabled={disabled}
            title={t('session.actions')}
          >
            ⋯
          </button>
          {menuOpen && (
            <div class="menu-dropdown session-actions-menu">
              {canShowPinAction && (
                <>
                  <button
                    class="menu-item session-action-menu-item"
                    title={pinExcludesPairs
                      ? (sessionPinned
                        ? t('session.unpin_allows_pairs_hint', { defaultValue: 'Unpin and allow Task Pair participation' })
                        : t('session.pin_excludes_pairs_hint', { defaultValue: 'Pin to front and exclude from Task Pairs' }))
                      : (sessionPinned ? t('session.unpin_plain') : t('session.pin_plain'))}
                    onClick={() => {
                      if (!activeSession) return;
                      onToggleSessionPin?.(activeSession.name);
                      setMenuOpen(false);
                      resetConfirm();
                    }}
                  >
                    <SessionActionMenuIcon kind={sessionPinned ? 'unpin' : 'pin'} />
                    <span class="session-action-menu-label">{sessionPinned ? t('session.unpin_plain') : t('session.pin_plain')}</span>
                  </button>
                  <div class="menu-divider" />
                </>
              )}
              <button
                class={`menu-item session-action-menu-item ${confirm === 'restart' ? (confirmLevel >= 2 ? 'menu-item-danger' : 'menu-item-warn') : ''}`}
                onClick={() => handleMenuAction('restart')}
              >
                <SessionActionMenuIcon kind="restart" />
                <span class="session-action-menu-label">
                  {confirm === 'restart'
                    ? (confirmLevel >= 2 ? t('session.confirm_sub_restart_2', { label: activeSession?.label || activeSession?.name }) : t('session.confirm_restart'))
                    : t('session.restart_plain')}
                </span>
              </button>
              <button
                class={`menu-item session-action-menu-item ${confirm === 'new' ? (confirmLevel >= 2 ? 'menu-item-danger' : 'menu-item-warn') : ''}`}
                onClick={() => handleMenuAction('new')}
              >
                <SessionActionMenuIcon kind="new" />
                <span class="session-action-menu-label">
                  {confirm === 'new'
                    ? (confirmLevel >= 2 ? t('session.confirm_sub_new_2', { label: activeSession?.label || activeSession?.name }) : t('session.confirm_new'))
                    : t('session.start_fresh')}
                </span>
              </button>
              <button
                class="menu-item session-action-menu-item"
                onClick={() => { onRenameSession?.(); setMenuOpen(false); }}
              >
                <SessionActionMenuIcon kind="rename" />
                <span class="session-action-menu-label">{t('session.rename_plain')}</span>
              </button>
              {onSettings && canOpenSessionSettings && (
                <>
                  <button
                    class="menu-item session-action-menu-item"
                    onClick={() => { onSettings({ surface: 'session' }); setMenuOpen(false); }}
                  >
                    <SessionActionMenuIcon kind="settings" />
                    <span class="session-action-menu-label">{t('session.settings')}</span>
                  </button>
                  {supportsSupervisionSurface && !nonDeveloperMode && (
                    <button
                      class="menu-item session-action-menu-item"
                      onClick={() => { onSettings({ surface: 'supervision' }); setMenuOpen(false); }}
                    >
                      <SessionActionMenuIcon kind="settings" />
                      <span class="session-action-menu-label">{t('session.supervision.settingsTitle')}</span>
                    </button>
                  )}
                </>
              )}
              {canQuickPeerAudit && !canQuickViewSupervision && !participantControlDisabled && (
                <button
                  type="button"
                  class="menu-item session-action-menu-item"
                  data-testid="peer-audit-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setQuickDelegationError(null);
                    setPeerAuditOpen(true);
                  }}
                  disabled={peerAuditOpen}
                  title={t('peerAuditQuick.tooltip')}
                >
                  <PeerAuditMenuIcon />
                  <span class="session-action-menu-label">{t('peerAuditQuick.iconLabel')}</span>
                </button>
              )}
              {(onOpenVoiceHotwordsSettings || hasVoiceHotwordsSettingsHandler()) && (
                <button
                  class="menu-item session-action-menu-item"
                  data-testid="session-menu-voice-hotwords"
                  onClick={() => {
                    setMenuOpen(false);
                    if (onOpenVoiceHotwordsSettings) {
                      onOpenVoiceHotwordsSettings(resolvedVoiceHotwordProjectKey);
                    } else {
                      openVoiceHotwordsSettings(resolvedVoiceHotwordProjectKey);
                    }
                  }}
                >
                  <SessionActionMenuIcon kind="settings" />
                  <span class="session-action-menu-label">{t('settings.voice_hotwords_title')}</span>
                </button>
              )}
              {canShowCloneGroupAction && (
                <button
                  class="menu-item session-action-menu-item"
                  onClick={() => {
                    setCloneDialogOpen(true);
                    setMenuOpen(false);
                    resetConfirm();
                  }}
                >
                  <SessionActionMenuIcon kind="clone" />
                  <span class="session-action-menu-label">{t('session.clone.menu')}</span>
                </button>
              )}
              {Boolean(activeSession?.name?.trim()) && (!isShareScopedSession || canManageSharedServer) && (
                <button
                  class="menu-item session-action-menu-item"
                  data-testid="session-menu-copy-send-command"
                  onClick={() => {
                    const command = formatImcodesSendCommand(activeSession?.name ?? '');
                    setMenuOpen(false);
                    resetConfirm();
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
              {onShareSession && activeSession && (
                <button
                  class="menu-item session-action-menu-item"
                  onClick={() => {
                    onShareSession(activeSession, subSessionId ?? null);
                    setMenuOpen(false);
                    resetConfirm();
                  }}
                >
                  <SessionActionMenuIcon kind="share" />
                  <span class="session-action-menu-label">{t('share.menu.shareTab')}</span>
                </button>
              )}
              {(!isShareScopedSession || canManageSharedServer) && (
                <>
                  <div class="menu-divider" />
                  <button
                    class={`menu-item session-action-menu-item ${stopBlockedByPinned || confirm === 'stop' ? 'menu-item-danger' : ''}`}
                    disabled={stopBlockedByPinned}
                    title={stopBlockedByPinned ? t('session.unpin_to_stop') : undefined}
                    onClick={() => handleMenuAction('stop')}
                  >
                    <SessionActionMenuIcon kind={stopBlockedByPinned ? 'unpin' : 'stop'} />
                    <span class="session-action-menu-label">
                      {stopBlockedByPinned
                        ? t('session.unpin_to_stop')
                        : confirm === 'stop'
                          ? (confirmLevel >= 2 ? t('session.confirm_sub_stop_2', { label: activeSession?.label || activeSession?.name }) : t('session.confirm_stop'))
                          : t('session.stop_plain')}
                    </span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>}
      </div>
      {cloneDialogOpen && activeSession && (
        <CloneSessionGroupDialog
          ws={ws}
          serverId={serverId}
          sourceSession={activeSession}
          sessions={sessions}
          subSessions={subSessions}
          onClose={() => setCloneDialogOpen(false)}
        />
      )}
      {queuedTransportMessages.length > 0 && (
        queuedHintExpanded ? (
          <div class="controls-queued-hint" role="status" aria-live="polite">
            <div class="controls-queued-header">
              {appendableQueuedTransportEntries.length > 0 && (
                <ConfirmButton
                  className="controls-queued-toggle"
                  confirmClassName="controls-queued-toggle"
                  label={t('session.transport_queue_append_all')}
                  confirmLabel={t('session.transport_queue_append_all_confirm')}
                  onConfirm={() => handleQueuedMessagesAppend(appendableQueuedTransportEntries)}
                  resetKey={appendAllConfirmationScope}
                  testId="transport-queue-append-all"
                />
              )}
              <div>
                {activeQueuedTransportEntries.length > 0
                  ? t(queuedMessageDeliveryLabelKey(activeQueuedTransportEntries.find((entry) => entry.deliveryMode === SESSION_SEND_DELIVERY_MODES.APPEND && !entry.appendFallbackReason) ?? activeQueuedTransportEntries[0] ?? {}))
                  : t('chat.sendFailedLabel', 'Send failed')}
              </div>
              <button type="button" class="controls-queued-toggle" onClick={toggleQueuedHintExpanded}>
                {t('common.hide')}
              </button>
            </div>
            <div class="controls-queued-list">
              {queuedTransportEntries.map((entry) => {
                const sharedActorLabel = formatSharedActorLabel(t, entry.sharedActor);
                return (
                <div class="controls-queued-item" key={entry.clientMessageId}>
                  {canSharedSessionSend && entry.status !== 'failed' && isEditableQueuedEntry(entry) && (
                    <button type="button" class="controls-queued-action controls-queued-action-append" onClick={() => handleQueuedMessagesAppend([entry])}>
                      {t('session.transport_queue_append')}
                    </button>
                  )}
                  <span class="controls-queued-item-text">{entry.text}</span>
                  {sharedActorLabel && (
                    <span class="controls-queued-item-actor" title={sharedActorLabel}>
                      {sharedActorLabel}
                    </span>
                  )}
                  <span
                    class={`controls-queued-item-status controls-queued-item-status-${entry.status ?? 'queued'}`}
                    aria-label={
                      entry.status === 'failed'
                        ? t('chat.sendFailedLabel', 'Send failed')
                        : entry.status === 'sending'
                          ? t('chat.sendingLabel', 'Sending')
                          : t(queuedMessageDeliveryLabelKey(entry))
                    }
                    title={
                      entry.status === 'failed'
                        ? t('chat.sendFailedLabel', 'Send failed')
                        : entry.status === 'sending'
                          ? t('chat.sendingLabel', 'Sending')
                          : t(queuedMessageDeliveryLabelKey(entry))
                    }
                  />
                  {(isEditableQueuedEntry(entry) || entry.status === 'failed') && (
                    <span class="controls-queued-item-actions">
                      {entry.status === 'failed' ? (
                        <button type="button" class="controls-queued-action" onClick={() => handleQueuedMessageRetry(entry)}>
                          {t('chat.retrySend', 'Retry')}
                        </button>
                      ) : (
                        <button type="button" class="controls-queued-action" onClick={() => handleQueuedMessageEdit(entry)}>
                          {t('settings.edit')}
                        </button>
                      )}
                      <button type="button" class="controls-queued-action controls-queued-action-danger" onClick={() => handleQueuedMessageDelete(entry)}>
                        {t('common.delete')}
                      </button>
                    </span>
                  )}
                </div>
                );
              })}
            </div>
          </div>
        ) : (
          <CollapsedQueuedPill
            entries={queuedTransportEntries}
            title={queuedTransportLatestMessage}
            onExpand={toggleQueuedHintExpanded}
          />
        )
      )}
      {editingQueuedEntry && (
        <div class="controls-queued-editing">
          <span>{t(queuedMessageDeliveryLabelKey(editingQueuedEntry))} · {t('settings.edit')}</span>
          <button type="button" class="controls-queued-action" onClick={() => setEditingQueuedMessageId(null)}>
            {t('common.cancel')}
          </button>
        </div>
      )}
      {showTerminalPasteButton && shellKeyboardOpen && (
        <MobileComputerKeyboard
          key={activeSession?.name ?? 'shell'}
          className="shell-mobile-keyboard"
          style={shellKeyboardMaxHeight !== null ? { maxHeight: `${shellKeyboardMaxHeight}px` } : undefined}
          inputEnabled={!disabled && !inputDisabled}
          targetPlatform={null}
          onClose={() => setShellKeyboardOpen(false)}
          voiceAvailable={false}
          onImeText={(text) => {
            if (!matchedWs || !activeSession || disabled || inputDisabled) return;
            matchedWs.sendInput(activeSession.name, text);
          }}
          onImeEditingKey={(editingKey) => {
            if (!matchedWs || !activeSession || disabled || inputDisabled) return;
            const seq = encodeImeEditingKeyToTerminalInput(editingKey);
            if (seq) matchedWs.sendInput(activeSession.name, seq);
          }}
          onKeyPress={(spec, heldModifiers, capitals) => {
            if (!matchedWs || !activeSession || disabled || inputDisabled) return;
            const seq = encodeRemoteDesktopKeyToTerminalInput(spec, heldModifiers, capitals);
            if (seq) matchedWs.sendInput(activeSession.name, seq);
          }}
        />
      )}
    </div>
    {pendingComboSendConfirm?.contextKey === mountedSkillsContextKey && (
      <div class="dialog-overlay">
        <div class="dialog" style={{ maxWidth: 420 }}>
          <div class="dialog-header">
            <h2>{t('p2p.combo_send_confirm_title')}</h2>
            <button class="dialog-close" onClick={handleComboSendCancel} aria-label={t('common.close')}>×</button>
          </div>
          <div class="dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ color: 'var(--light-text-secondary, #cbd5e1)', fontSize: 13, lineHeight: 1.5 }}>
              {t('p2p.combo_send_confirm_body', { mode: pendingComboSendConfirm.modeLabel })}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--light-text-muted, #94a3b8)', fontSize: 13 }}>
              <input
                type="checkbox"
                checked={rememberComboSendChoice}
                onChange={(e) => setRememberComboSendChoice((e.target as HTMLInputElement).checked)}
              />
              {t('p2p.combo_send_confirm_skip')}
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button class="btn btn-secondary" onClick={handleComboSendCancel}>{t('common.cancel')}</button>
              <button class="btn btn-primary" onClick={handleComboSendConfirm}>{t('common.send')}</button>
            </div>
          </div>
        </div>
      </div>
    )}
    {activePendingUploadChoice && (() => {
      const files = activePendingUploadChoice.files;
      const totalBytes = files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0);
      const summaryText = files.length === 1
        ? t('upload.choice_single', {
            name: files[0]?.name || 'file',
            size: formatByteSize(totalBytes),
          })
        : t('upload.choice_multi', {
            count: files.length,
            size: formatByteSize(totalBytes),
          });
      const previewFiles = files.length > 1 ? files.slice(0, 3) : [];
      const extraFileCount = Math.max(0, files.length - previewFiles.length);
      return (
        <div
          class="ask-dialog-overlay"
          data-testid="upload-transport-choice-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              e.stopPropagation();
              handleCancelUploadChoice();
            }
          }}
          onPaste={(e) => {
            const files = (e as ClipboardEvent).clipboardData?.files;
            if (!files || files.length === 0) return;
            e.preventDefault();
            e.stopPropagation();
            requestOrUploadFiles(files, 'paste');
          }}
          onDragEnter={(e) => {
            const de = e as DragEvent;
            if (!dataTransferHasFiles(de.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
          }}
          onDragOver={(e) => {
            const de = e as DragEvent;
            if (!dataTransferHasFiles(de.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
          }}
          onDrop={(e) => {
            const de = e as DragEvent;
            if (!dataTransferHasFiles(de.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
            setFileDragActive(false);
            requestOrUploadFiles(de.dataTransfer?.files ?? null, 'drop');
          }}
        >
          <div
            class="ask-dialog upload-choice-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="upload-choice-dialog-title"
            data-testid="upload-transport-choice-dialog"
            tabIndex={-1}
          >
            <h2 id="upload-choice-dialog-title" class="upload-choice-title">
              {t('upload.choice_title')}
            </h2>
            <div class="upload-choice-summary" data-testid="upload-choice-summary">
              {summaryText}
            </div>
            {previewFiles.length > 0 && (
              <div class="upload-choice-file-list" data-testid="upload-choice-file-list">
                {previewFiles.map((file, idx) => (
                  <div class="upload-choice-file-item" key={`${file.name}-${file.size}-${idx}`} title={file.name}>
                    {file.name || `file-${idx + 1}`}
                  </div>
                ))}
                {extraFileCount > 0 && (
                  <div class="upload-choice-file-item">
                    {t('upload.choice_more', { count: extraFileCount })}
                  </div>
                )}
              </div>
            )}
            <div class="upload-choice-hint">{t('upload.choice_hint')}</div>
            <label class="upload-choice-remember">
              <input
                type="checkbox"
                data-testid="upload-choice-remember-checkbox"
                checked={rememberUploadDefault}
                onChange={(e) => setRememberUploadDefault((e.target as HTMLInputElement).checked)}
              />
              <span class="upload-choice-remember-text">
                <span>{t('upload.choice_remember_label')}</span>
                <span class="upload-choice-remember-hint">{t('upload.choice_remember_hint')}</span>
              </span>
            </label>
            <div class="ask-actions upload-choice-actions">
              <button
                type="button"
                class="ask-btn-cancel"
                data-testid="upload-choice-cancel-btn"
                onClick={handleCancelUploadChoice}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                class="upload-choice-relay-btn"
                data-testid="upload-choice-relay-btn"
                onClick={() => handleConfirmUploadChoice(true)}
              >
                <ComposerRelayUploadIcon />
                <span>{t('r2_relay.upload_btn')}</span>
              </button>
              <button
                ref={uploadChoiceDirectBtnRef}
                type="button"
                class="ask-btn-submit"
                data-testid="upload-choice-direct-btn"
                onClick={() => handleConfirmUploadChoice(false)}
              >
                {t('upload.choice_direct_btn')}
              </button>
            </div>
          </div>
        </div>
      );
    })()}
    {inlineVoiceActive && inlineVoiceRobotHostRef.current && createPortal(
      <VoiceStreamingRobot active={inlineVoiceActive || inlineVoiceRecognizing} level={inlineVoiceLevel} />,
      inlineVoiceRobotHostRef.current,
    )}
    <VoiceOverlay
      open={voiceOpen}
      onClose={() => {
        clearSendWarning();
        setVoiceOpen(false);
        setVoiceOverlayInitialText(null);
        setVoiceOverlayInitialBaseText(null);
        setVoiceOverlayAutoStart(true);
      }}
      onSend={handleVoiceOverlaySend}
      sendWarning={sendWarning}
      getLastSendWarning={getLastSendWarning}
      sendBlockedReason={sendBlockedByUpload ? getUploadSendWarning() : null}
      onClearSendWarning={clearSendWarning}
      onPendingClose={handleVoicePendingClose}
      onDismissWithDraft={handleVoiceDismissWithDraft}
      onSendNotepad={handleVoiceNotepadSend}
      draftScope={voiceNotepadDraftScope}
      sessionLabel={composerTargetName}
      projectKey={resolvedVoiceHotwordProjectKey}
      onOpenHotwordsSettings={(onOpenVoiceHotwordsSettings || hasVoiceHotwordsSettingsHandler())
        ? () => {
            if (onOpenVoiceHotwordsSettings) {
              onOpenVoiceHotwordsSettings(resolvedVoiceHotwordProjectKey);
            } else {
              openVoiceHotwordsSettings(resolvedVoiceHotwordProjectKey);
            }
          }
        : undefined}
      autoStartListening={voiceOverlayAutoStart}
      initialText={voiceOverlayInitialText !== null ? voiceOverlayInitialText : (divRef.current ? readComposerElementText(divRef.current) : '')}
      initialDraftBaseText={voiceOverlayInitialBaseText}
    />
    {p2pConfigOpen && (
      <P2pConfigPanel
        sessions={(sessions ?? []).map(s => ({
          name: s.name,
          agentType: s.agentType,
          state: s.state,
          project: s.project,
          role: s.role,
          label: s.label,
          ccPreset: s.ccPreset,
          qwenModel: s.qwenModel,
          requestedModel: s.requestedModel,
          activeModel: s.activeModel,
          modelDisplay: s.modelDisplay,
          effort: s.effort,
          executionTemplateEligible: s.executionTemplateEligible,
          executionTemplateIneligibleReason: s.executionTemplateIneligibleReason,
        }))}
        subSessions={subSessions ?? []}
        activeSession={activeSession?.name}
        serverId={serverId}
        initialTab={p2pConfigInitialTab}
        onClose={() => setP2pConfigOpen(false)}
        onPersistDaemonConfig={(scopeSession, cfg) => persistP2pConfigToDaemon(scopeSession, cfg)}
        onSave={(cfg) => {
          setP2pSavedConfig(sanitizeP2pSavedConfig(cfg, { scopeSession: rootSession }));
        }}
        daemonCapabilitySource={ws ? {
          getSnapshot: () => ws.getDaemonCapabilitySnapshot(),
          subscribe: (listener) => ws.onDaemonCapabilitySnapshot(listener),
          // Audit fix (7c2570e9 follow-up to e940d73f-a8e / N4) — expose
          // the WS client's staleness judgment so the panel does not
          // recompute it from `observedAt` (which only refreshes on
          // `daemon.hello`). The WS client tracks a separate
          // `daemonLastSeenAt` that is bumped on every daemon-originated
          // message; this is the only definition that stays accurate
          // during long-lived sessions.
          isStale: (now) => ws.isDaemonCapabilityStale(now),
        } : null}
      />
    )}
    {quickCollabAvailable && quickCollabModalOpen && serverId && activeSession && (
      <QuickCollabAgentsModal
        open={quickCollabModalOpen}
        hostServerId={serverId}
        hostSessionKey={activeSession.name}
        accountScope={quickCollabAccountScope}
        {...(quickCollabExplicitAccountUserId !== undefined ? { accountUserId: quickCollabExplicitAccountUserId } : {})}
        relayOrigin={quickCollabExternalRelayOrigin}
        relayCacheScope={quickCollabRelayCacheScope}
        ws={ws}
        agents={nonAdvisorQuickCollabAgents}
        excludedSessionKeys={councilMentions.councilSessionKeys}
        isMainSession={!subSessionId && !quickCollabExternalRelayOrigin}
        councilConfig={councilMentions.config}
        councilMembers={councilMentions.councilMembers}
        loading={quickCollab.loading}
        onClose={() => {
          quickCollabOpenedFromAtPickerRef.current = false;
          setQuickCollabModalOpen(false);
        }}
        onAdd={quickCollab.addAgent}
        onUpdate={quickCollab.updateAgent}
        onRemove={quickCollab.removeAgent}
        onJump={onCollabJump}
        onMentionCouncil={councilMentions.councilMembers.length > 0 ? () => {
          const openedFromAtPicker = quickCollabOpenedFromAtPickerRef.current;
          quickCollabOpenedFromAtPickerRef.current = false;
          const marker = buildQuickCollabCouncilComposerReference(t('advisoryCouncil.broadcast_label'));
          const savedButtonSelection = openedFromAtPicker ? consumeButtonPickerSelection('at') : null;
          const activeTrigger = openedFromAtPicker ? consumeActiveButtonTrigger('at') : null;
          const recordedRange = openedFromAtPicker ? consumeInlineTriggerRange('at', ['at']) : null;
          const range = openedFromAtPicker
            ? resolveTriggerReplaceRange('at', activeTrigger ?? null, { recorded: recordedRange ?? null })
            : null;
          let nextText: string | null = null;
          if (!range?.stale) {
            if (range) {
              nextText = replaceComposerRange(range.start, range.end, marker, { trailingSpace: true, leadingSpaceIfNeeded: false });
            } else if (savedButtonSelection) {
              nextText = applyButtonPickerInsertion(marker, savedButtonSelection);
            } else {
              const el = divRef.current;
              const text = el ? readComposerElementText(el) : '';
              const before = text.replace(TRAILING_AT_TRIGGER_RE, '');
              nextText = `${before}${before && !/\s$/u.test(before) ? ' ' : ''}${marker} `;
              if (el) {
                writeComposerManualText(el, nextText);
                focusComposerForTyping();
                setComposerCaretOffset(el, nextText.length);
              }
              setHasText(true);
              publishComposerText(nextText);
            }
          }
          if (nextText !== null) {
            atSelectionSnapshotRef.current = nextText;
          }
          setQuickCollabModalOpen(false);
        } : undefined}
        onMention={(target) => {
          const openedFromAtPicker = quickCollabOpenedFromAtPickerRef.current;
          quickCollabOpenedFromAtPickerRef.current = false;
          const savedButtonSelection = openedFromAtPicker ? consumeButtonPickerSelection('at') : null;
          const activeTrigger = openedFromAtPicker ? consumeActiveButtonTrigger('at') : null;
          const recordedRange = openedFromAtPicker ? consumeInlineTriggerRange('at', ['at']) : null;
          const nextText = openedFromAtPicker && (savedButtonSelection || activeTrigger || recordedRange)
            ? insertQuickCollabMarker(target, {
                savedButtonSelection,
                activeTrigger,
                recordedRange,
                preserveTrailingText: true,
              })
            : null;
          if (nextText === null) {
            insertQuickCollabMarker(target, { preserveTrailingText: true });
          }
          setQuickCollabModalOpen(false);
        }}
        onRefreshAgents={quickCollab.refetch}
      />
    )}
    </>
  );
}
