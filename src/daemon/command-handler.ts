import { R2_RELAY_MSG } from '../../shared/r2-relay.js';
import { LIVE_CONTROL_P2P_MSG_PREFIX } from '../../shared/live-control-p2p.js';
import { LIVE_CONTROL_VOICE_SUMMARY_COMMAND } from '../../shared/live-control-voice-summary.js';
import { handleAppendVoiceSummary } from './live-control-voice-summary.js';
import { expandTilde } from '../util/expand-tilde.js';
import { scanTaggedAttachmentReferences } from '../../shared/cross-server-collab.js';
import { isIncognitoSession, supportsSessionIncognito, SESSION_INCOGNITO_UNSUPPORTED } from '../../shared/session-incognito-types.js';
import { isIncognitoSessionName, setSessionIncognito, withSessionPrivacy } from '../../shared/session-incognito-context.js';
import {
  SESSION_CONTROL_RPC_MSG,
  SESSION_CREATE_ERROR,
  SESSION_RENAME_ERROR,
  normalizeSessionLabelInput,
  type SessionCreateResult,
  type SessionRenameResult,
} from '../../shared/session-mcp-control.js';
import { isSubSessionName } from '../../shared/session-scope.js';
import { isSubSessionPinned, patchTransportConfigPinned, SUBSESSION_PIN_WIRE_MSG } from '../../shared/subsession-pin.js';
import { acknowledgeSubSessionPinSync, discardPendingSubSessionPinSync, getPendingSubSessionPinSync } from './subsession-pin.js';
import { finalizeRemoteLabelOnDaemon, renameSessionOnDaemon } from './session-rename.js';
import { getActiveServerLink } from './active-server-link.js';
import { TASK_PAIR_DECISION_MSG } from '../../shared/task-pair-decision.js';
import {
  SUPERVISION_AUTO_RESOLVE_ERROR,
  SUPERVISION_AUTO_RESOLVE_MSG,
  resolveSupervisorDefaultsFromSdks,
} from '../../shared/supervision-auto-resolve.js';
import {
  EXECUTION_POOL_SWITCH_MODELS_MSG,
  type ExecutionPoolMatchedEntry,
} from '../../shared/execution-pool-mcp.js';
import { switchMatchingPoolSubSessions } from './execution-pool-session-switch.js';
import { resolvePeerAuditProviderFamily } from '../../shared/peer-audit.js';
import { normalizeModelTierKnowledgeProvider } from '../../shared/supervision-execution-pool.js';
import { loadModelTierKnowledge } from './model-tier-knowledge.js';
import { enrichAgentAvailabilityWithLoginStatus, probeExecutionPoolSdks } from './sdk-execution-pool-probe.js';
import {
  TASK_PAIR_CLOSE_ERROR,
  TASK_PAIR_CLOSE_MSG,
  readTaskPairCloseBody,
} from '../../shared/task-pair-close.js';
import {
  TASK_PAIR_BRIEF_ERROR,
  TASK_PAIR_BRIEF_MSG,
} from '../../shared/task-pair-brief.js';
import { ENTERPRISE_DELEGATION_MSG } from '../../shared/enterprise-delegation.js';
import { handleEnterpriseDelegation } from './enterprise-delegation-handler.js';
import {
  AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD,
  AUTOMATION_WEBHOOK_SOURCE,
  INLINE_FILE_TOKEN_SOURCE,
} from '../../shared/automation-webhooks.js';
import { queuedUserMessageAttribution } from '../agent/transport-queued-user-message.js';
/**
 * Handle commands from the web UI and inbound chat messages via ServerLink.
 * Commands arrive as JSON objects with a `type` field.
 */
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS, type ChatMessageOrigin } from '../../shared/chat-message-origin.js';
import { isUserTriggeredTurnEntry, recordProcessSessionUserTriggeredTurn } from './session-user-trigger-state.js';
import { isPairsEngineSession } from './task-pairs/engine.js';
import { taskPairService } from './task-pairs/service.js';
import { AGENT_SKILLS_MSG } from '../../shared/agent-skills.js';
import { AGENT_MCP_MSG } from '../../shared/agent-mcp.js';
import type { CronRunTimelineProjection } from '../../shared/cron-types.js';
import { handleAgentMcpCommand } from './agent-mcp.js';
import { getActiveChannelPluginManager } from './channels/manager.js';
import { expandAgentSkillReferences, handleAgentSkillsCommand } from './agent-skills.js';
import {
  SESSION_MODEL_APPLIED,
  SESSION_MODEL_CONTROL_ERROR,
  type SessionModelControlError,
  type SessionModelListResult,
  type SessionModelSwitchResult,
  type SessionThinkingSwitchResult,
} from '../../shared/session-model-control.js';
import * as sessionManagerMod from '../agent/session-manager.js';
import {
  startProject,
  stopProject,
  teardownProject,
  getTransportRuntime,
  launchTransportSession,
  isProviderSessionBound,
  persistSessionRecord,
  relaunchSessionWithSettings,
  stopTransportRuntimeSession,
  type ProjectConfig,
} from '../agent/session-manager.js';

import type { AppliedSessionRestartState } from '../../shared/session-restart-contract.js';
import { buildTransportResumeLaunchOpts } from '../agent/transport-resume-opts.js';
import { isTransportAgent, type AgentType } from '../agent/detect.js';
import {
  CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
  isClaudeCodeSdkAgentType,
  isSessionAgentType,
  isShellLikeAgentType,
  isSubSessionRecord,
  OPENCODE_SDK_AGENT_TYPE,
  unsupportedAgentTypeError,
} from '../../shared/agent-types.js';
import { isServerLinkResyncStatePayload, isWorkingSessionState, type ActivityGenerationLike } from '../../shared/session-activity-types.js';
import { aliasExpansionModeFor, expandForAgent } from '../../shared/alias-expand.js';
import { ALIAS_REASONS } from '../../shared/alias-types.js';
import { classifyCodexFastCommand, isCodexFastServiceTier } from '../../shared/codex-service-tier.js';
import type { AliasSendAudit, SendAliasNotes, SendAliasResolution } from '../../shared/alias-types.js';
import { buildAliasSendAudit } from './alias-audit.js';
import { BACKEND, sendKeys, sendKeysDelayedEnter, sendRawInput, resizeSession, sendKey, getPaneStartCommand, preparePrivateInputWriter, type SendKeysOptions } from '../agent/tmux.js';
import { listSessions, getSession, upsertSession, removeSession, type SessionRecord } from '../store/session-store.js';
import { routeMessage, type InboundMessage, type RouterContext } from '../router/message-router.js';
import { terminalStreamer, type StreamSubscriber } from './terminal-streamer.js';
import { getLiveSessionTerminalBackend, rustPtyHost } from './rust-pty-host.js';
import { terminalInputNeedsSessionMutex } from './terminal-input.js';
import type { ServerLink } from './server-link.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { LEGACY_DAEMON_LOCAL_USER_ID as DAEMON_LOCAL_PREFERENCE_USER_ID } from '../../shared/memory-namespace.js';
import { timelineEmitter } from './timeline-emitter.js';
import {
  allocateTurnAuthorityIssueSeq,
  bindProcessSharedMachineCommand,
  captureTurnAuthorityFence,
  cleanupSessionSharedMachineAuthorityOnRemoval,
  type ProcessSharedMachineBinding,
} from './shared-machine-authority-context.js';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_AUTHORITY_FIELD } from '../../shared/shared-machine-authority.js';
import {
  emitTransportUserMessage as emitTransportUserMessageEvent,
  persistTransportUserMessage,
} from './transport-relay.js';
import * as transportRelay from './transport-relay.js';
import { TimelinePreferredReadError, timelineStore } from './timeline-store.js';
import { withProjectionBusyRetry } from './timeline-projection-retry.js';
import { hasAssistantFileReadGrant } from './session-file-read-grants.js';
import {
  resolveChatFileReference,
  resolveGitWorktreeRoot,
  type ChatFileReferenceResolutionResult,
} from './session-file-reference-resolver.js';
import { normalizeChatFileReference } from '../../shared/chat-local-path.js';
import {
  buildTargetMachinePreamble,
  extractTargetMachineNodeIdFromPreamble,
} from '../../shared/machine-reference.js';
import {
  SERVER_SEND_FIELD,
  buildReferencedServersPreamble,
  sanitizeResolvedServers,
} from '../../shared/server-reference.js';
import {
  QUICK_COLLAB_SEND_FIELD,
  buildReferencedQuickCollabAgentsPreamble,
  sanitizeResolvedQuickCollabAgents,
} from '../../shared/quick-collab-agents.js';
import {
  closeQuickCollabThreadHttp,
  getActiveQuickCollabThreadId,
  prepareQuickCollabHostRosterPreamble,
} from './quick-collab.js';
import { prepareQuickCollabHostActivityPreamble } from './quick-collab-host-context.js';
import {
  recordFsWorkerMetric,
  recordTimelineBudgetShape,
  recordTransportListModelsStaleCompletion,
  traceCommandAsync,
  traceSync,
  traceWebCommandReceived,
} from './latency-tracer.js';
import { getDefaultTimelineHistoryWorkerPool, shouldUseTimelineHistoryWorkerPool, TimelineHistoryPoolError } from './timeline-history-pool.js';
import {
  compareTimelineEventsForHistory,
  mergeLiveUsageIntoHistoryEvents,
  mergeSubstantiveAndStateEvents,
  resolveLatestUsageFallbackEvent,
  resolvePreferredLiveUsageEvent,
  selectSubstantiveWithTextFloor,
} from './timeline-history-selection.js';
import { TimelineProjectionBusyError } from './timeline-projection.js';
import { FsListPoolError, getDefaultFsListWorkerPool, shouldUseFsListWorkerPool } from './fs-list-pool.js';
import { scanFsListSnapshot } from './fs-list-worker.js';
import { FsGitStatusPoolError, getDefaultFsGitStatusWorkerPool, shouldUseFsGitStatusWorkerPool, __resetFsGitStatusWorkerPoolForTests } from './fs-git-status-pool.js';
import {
  assertParticipantSubtreeSafe,
  getUploadTargetFilenameCandidates,
  isParticipantSensitivePath,
  isParticipantSensitiveRealPath,
  isParticipantUploadDestinationSensitive,
  isSameOrInsideNormalizedRoot,
  isSharedParticipantActor,
  isSharedRestrictedReadActor,
  resolveCanonicalUploadStorageRoot,
} from './participant-privacy-guard.js';
import { loadDirectIgnoredChildren, scanFsGitStatusSnapshot } from './fs-git-status-worker.js';
import { shapeTimelineDetailValueForTransport, shapeTimelineEventsForTransport } from './timeline-response-shaper.js';
import { getSupervisionTaskRegistry } from './supervision-state-store.js';
import { getDefaultTimelineDetailStore } from './timeline-detail-store.js';
import { isUserDeletedTimelineEvent } from '../shared/timeline/merge.js';
import { TIMELINE_HISTORY_CONTENT_TYPES, TIMELINE_HISTORY_STATE_TYPES, type MemoryContextTimelinePayload, type TimelineEvent, type TimelineEventType } from '../shared/timeline/types.js';
import { emitSessionInlineError } from './session-error.js';
import { attachDaemonUserNotice, createDaemonUserNoticePayload, DAEMON_USER_NOTICE_CODE, type DaemonUserNoticeCode, type DaemonUserNoticeParams } from '../../shared/daemon-user-notices.js';
import { enqueueResend, getResendCount, getResendEntries, clearResend, clearResendBufferForConversationClear, recipientFromSessionRecord } from './transport-resend-queue.js';
import { preserveTransportRuntimeQueuesToResend } from './transport-resend-preservation.js';
import { buildTransportQueueSnapshotPayload, planClearedTransportQueueBroadcast, resolveQueueLiveSessionState, transportQueueSnapshotToPayload } from './transport-queue-projection.js';
import { observeTransportQueueRevision, getTransportQueueRevision } from './transport-queue-revision.js';
import { getTransportQueueStore } from './transport-queue-store.js';
import type { QueueRecipientIdentity } from './transport-queue-store.js';
import {
  startSubSession,
  stopSubSession,
  rebuildSubSessions,
  detectShells,
  readSubSessionResponse,
  subSessionName,
  type SubSessionRecord,
} from './subsession-manager.js';
import { resolveSubSessionCwd } from './subsession-cwd.js';
import {
  buildSubSessionSyncPayload,
  createSubSessionSyncSharedCache,
  sendSubSessionSync,
} from './subsession-sync.js';
import {
  onBackgroundQuotaChanged,
  type BackgroundQuotaProviderKey,
} from './quota-background-refresh.js';
import {
  SUBSESSION_SYNC_BATCH_MAX_ITEMS,
  SUBSESSION_SYNC_BATCH_MSG,
  SUBSESSION_SYNC_REBUILD_CONCURRENCY,
} from '../../shared/scale-limits.js';
import { isMemoryPressureShedding } from './memory-guard.js';
import { DAEMON_MEMORY_PRESSURE_HISTORY_BUDGET_BYTES } from '../../shared/daemon-memory-guard.js';
import logger from '../util/logger.js';
import { getUpgradeReadiness } from './upgrade-readiness.js';
import {
  hasActiveDaemonRemoteDesktopConnections,
  tryAcquireDaemonRemoteDesktopUpgradeCommitFence,
} from './remote-desktop-registry.js';
import { markSessionUserStopped, retireRestartContinuation } from './restart-continuation.js';
import { terminalStageTrace } from '../util/terminal-stage-trace.js';
import { maybeCloneGitRemoteToDirectory } from './git-remote-clone.js';
import { normalizeOptionalGitRemoteUrl } from '../../shared/git-remote-url.js';
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  validateSessionInstallAgentMessage,
} from '../../shared/agent-availability.js';
import {
  PROVIDER_AUTH_MSG,
  validateProviderAuthCancelMessage,
  validateProviderAuthStartMessage,
  validateProviderAuthSubmitCodeMessage,
} from '../../shared/provider-auth.js';
import { providerAuthManager, registerProviderAuthModelCacheInvalidator } from './provider-auth-manager.js';
import {
  detectInstalledAgentsWithMetadata,
  type DetectInstalledAgentsResult,
} from '../agent/agent-availability.js';
import { getInFlightInstallProgressSnapshots, installAgentCli, sanitizeInstallError } from '../agent/agent-cli-installer.js';
import { getDefaultAckOutbox } from './ack-outbox.js';
import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID, MSG_COMMAND_ACK } from '../../shared/ack-protocol.js';
import {
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_DELIVERY,
  ASK_ANSWER_IN_PROGRESS_FIELD,
  ASK_CANCEL_COMMAND,
  ASK_CANCEL_OUTCOMES,
  ASK_CANCEL_OUTCOME_FIELD,
  type AskAnswerDelivery,
  type AskCancelOutcome,
} from '../../shared/ask-answer.js';
import { isCodexAsyncQuestionId } from '../../shared/codex-user-input.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';
import {
  extractAskQuestionsFromToolCallPayload,
  extractToolResultIdentity,
  isAsyncFallbackMcpAskToolCallEvent,
  isCompletedNativeAskToolResultPayload,
  isFailedToolResultPayload,
  normalizeAskQuestionsPayload,
  resolveAskQuestionEventToolUseId,
} from '../../shared/ask-question-normalize.js';
import {
  AskAnswerLedger,
  computeAskAnswerFingerprint,
  type AskAnswerOutcome,
  type LatestQuestionBinding,
} from './ask-answer-ledger.js';
import {
  AGENT_DELEGATION_ERROR_CODES,
  AGENT_DELEGATION_REPLY_TIMELINE_EVENT,
  AGENT_DELEGATION_TARGET_FIELD,
  findForbiddenAgentDelegationCommandFields,
  findMixedAgentDelegationP2pFields,
  hasLegacyP2pControlToken,
  isDelegationUnsupportedControlText,
  neutralizeAgentDelegationEnvelopeMarkers,
  parseAgentDelegationTargetPayload,
  type AgentDelegationErrorCode,
  type DelegationContextStatus,
} from '../../shared/agent-delegation.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { TIMELINE_PAYLOAD_BUDGET_BYTES } from '../../shared/timeline-payload-budget.js';
import {
  TIMELINE_HISTORY_LIMITS,
  TIMELINE_HISTORY_MIN_TEXT_FLOOR,
  clampTimelineHistoryLimit,
  clampTimelineHistoryBudget,
} from '../../shared/timeline-history-limits.js';
import { hashSessionName } from '../../shared/session-hash.js';
import { TIMELINE_DETAIL_ERROR_REASONS, TIMELINE_HISTORY_ERROR_REASONS, TIMELINE_REQUEST_ERROR_REASONS, type TimelineRequestErrorReason, isRecoverableTimelineRequestErrorReason } from '../../shared/timeline-history-errors.js';
import {
  TIMELINE_CURSOR_DIRECTIONS,
  TIMELINE_TEXT_HISTORY_EVENT_TYPES,
  isTimelineHistoryContentFilter,
  type TimelineHistoryContentFilter,
  TIMELINE_DELETE_ERROR_CODES,
  TIMELINE_DELETE_MAX_EVENT_IDS,
  TIMELINE_DELETE_MAX_EVENT_ID_LENGTH,
  TIMELINE_MESSAGES,
  TIMELINE_RESPONSE_SOURCES,
  TIMELINE_RESPONSE_STATUS,
  TIMELINE_USER_DELETED_PAYLOAD_KEY,
  type TimelineDeleteErrorCode,
  type TimelinePayloadMetadata,
  type TimelineResponseSource,
  type TimelineResponseStatus,
} from '../../shared/timeline-protocol.js';
import { homedir } from 'os';
import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import { chmod as fsChmod, lstat as fsLstat, mkdir as fsMkdir, open as fsOpen, readdir as fsReaddir, realpath as fsRealpath, readFile as fsReadFileRaw, rename as fsRename, rm as fsRm, stat as fsStat, unlink as fsUnlink, writeFile as fsWriteFile } from 'node:fs/promises';
import * as nodePath from 'node:path';
import { startP2pRun, cancelP2pRun, getP2pRun, listP2pRuns, serializeP2pRun, type P2pTarget, type SharedP2pRunScope } from './p2p-orchestrator.js';
import {
  expandP2pTargets as expandP2pTargetsShared,
  resolveP2pConfigScopeSession as resolveP2pConfigScopeSessionShared,
  resolveStructuredP2pSessionConfig as resolveStructuredP2pSessionConfigShared,
} from './p2p-target-selection.js';
import { buildSessionList, isTaskPairEngineDisabledByDeploymentEnv } from './session-list.js';
import { setClaudeUsageQuotaOptIn, recordClaudeQuotaActivity } from '../agent/claude-usage-quota.js';
import { getLastAgyQuotaActivityAt, recordAgyQuotaActivity, refreshAgyQuotaMetadata } from '../agent/agy-usage-quota.js';
import { getLastGrokQuotaActivityAt, recordGrokQuotaActivity, refreshGrokQuotaMetadata } from '../agent/grok-usage-quota.js';
import { getLastMuseQuotaActivityAt, recordMuseQuotaActivity, refreshMuseQuotaMetadata } from '../agent/muse-usage-quota.js';
import { CLAUDE_QUOTA_MSG } from '../../shared/claude-quota.js';
import { AGY_BANKED_RESETS_DAEMON_MSG, AGY_BANKED_RESETS_MSG } from '../../shared/agy-banked-resets.js';
import { CODEX_RESET_CREDITS_MSG } from '../../shared/codex-reset-credits.js';
import { CODEX_CREDIT_HISTORY_MSG, type CodexCreditSnapshot } from '../../shared/codex-credit-history.js';
import { buildHermesRuntimeFactsPrompt, HERMES_AGENT_PROVIDER_ID, type HermesPresetRouteSnapshot } from '../../shared/hermes-agent.js';
import {
  AGY_DEFAULT_MODEL_ID,
  AGY_SDK_PROVIDER_ID,
  AGY_UNRECOVERABLE_SESSION_MESSAGE,
  isUnrecoverableAgySession,
} from '../../shared/agy-agent.js';
import { PROVIDER_ERROR_CODES, type ProviderCancelOrigin } from '../agent/transport-provider.js';
import { refreshCodexQuotaMetadataForSessions } from './codex-quota-refresh.js';
import { fetchCodexResetCredits, consumeCodexResetCredit } from '../agent/codex-reset-credits.js';
import { setAgyBankedResetsOptIn, listAgyBankedResets, claimAgyBankedReset } from '../agent/agy-banked-resets.js';
import { supervisionAutomation } from './supervision-automation.js';
import { applyPushedSupervisorDefaults, refreshSupervisorDefaultsCache } from './supervisor-defaults-cache.js';
import { syncSessionIdentitiesForCommand } from './session-identity-sync.js';
import { getProcessSessionSendMutex as getMutex, runWithProcessSessionSendLock } from './process-send-lock.js';
import { persistExplicitSessionIdentity } from './session-identity-resolver.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { ORG_UNIT_WS } from '../../shared/org-units.js';
import { handleOrgUnitsPush } from './org-units-sync.js';
import { IMPORTANT_MEMORY_WS_MSG } from '../../shared/important-memory.js';
import { IMPORTANT_MEMORY_COMPACTION_WS } from '../../shared/important-memory-compaction.js';
import { handleImportantMemoryCompactionRequest, handleImportantMemoryInvalidated } from './important-memory-sync.js';
import { KNOWLEDGE_MOUNT_WS_MSG } from '../../shared/knowledge-mounts.js';
import { handleKnowledgeMountsInvalidated } from './knowledge-mounts-sync.js';
import {
  handleSessionIdentityLocalRequest,
  handleSessionIdentityMigrateResponse,
  handleSessionIdentityPush,
} from './session-identity-server-sync.js';
import { resolveSessionIdentityReportAck } from './session-identity-report-rpc.js';
import {
  normalizeSessionIdentityContent,
  sessionIdentityContentError,
  sessionIdentityProjectKey,
} from '../../shared/session-identity.js';
import {
  appendPreferenceToProjectIdentity,
  deleteProjectIdentityPreferenceForManagement,
  ensureLegacyPreferencesMigratedInBackground,
  listProjectIdentityPreferencesForManagement,
  updateProjectIdentityPreferenceForManagement,
} from './preference-identity-bridge.js';
import {
  buildSupervisedAuditExecutionPreamble,
  buildSupervisionExecutionPreamble,
} from './supervision-prompts.js';
import {
  getEnabledP2pMemberNames,
  isP2pMemberEligibleSession,
  parseModePipeline,
  P2P_CONFIG_MODE,
  isP2pSavedConfig,
  sanitizeP2pSavedConfig,
  type P2pSessionConfig,
} from '../../shared/p2p-modes.js';
import type { P2pAdvancedRound, P2pContextReducerConfig, P2pRoundPreset } from '../../shared/p2p-advanced.js';
import { CRON_MSG } from '../../shared/cron-types.js';
import { isDaemonAutoUpgradeDisabledByConfigSync } from '../config.js';
import {
  INSTALLER_CONFIG_BASENAME,
  INSTALLER_OFFICIAL_NPM_REGISTRY,
  normalizeRegistryBase,
  pickUpgradeRegistry,
  type InstallerConfig,
} from '../../shared/installer-contract.js';
// cron-executor.ts imports command-handler.ts; load it lazily in dispatch to keep the module graph acyclic.
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import { copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ensureImcDir, imcSubDir } from '../util/imc-dir.js';
import { launchWindowsUpgrade } from '../util/windows-upgrade-script.js';
import { selectManagedMacosLaunchAgent } from '../util/macos-launch-agent.js';
import { buildPosixRestartCommand, launchPosixUpgrade } from '../util/posix-upgrade-script.js';
import {
  parsePosixUpgradeFailureStatus,
  POSIX_UPGRADE_INSTALL_FAILURE_EXIT_CODE,
} from '../util/posix-upgrade-layout-recovery.js';
import { warnOncePerHour } from '../util/rate-limited-warn.js';
import { getDefaultUpgradeBlockedOutbox } from './upgrade-blocked-outbox.js';
import { reportBundledUpgradeException } from './daemon-upgrade-error-report.js';
import { registerTempFile, removeTrackedTempFile } from '../store/temp-file-store.js';
import { sanitizeProjectName } from '../../shared/sanitize-project-name.js';
import { isTemplatePrompt, isTemplateOriginSummary, isImperativeCommand } from '../../shared/template-prompt-patterns.js';
import { applyRecallCapRule } from '../../shared/memory-scoring.js';
import {
  filterRecentlyInjected,
  recordRecentInjection,
  clearRecentInjectionHistory,
} from '../context/recent-injection-history.js';
import {
  commitSummarySyncReservation,
  clearSummarySyncHistory,
  reserveUnsyncedSummaryFingerprints,
  rollbackSummarySyncReservation,
  type SummarySyncReservation,
} from '../context/summary-sync-history.js';
import {
  collectRecentSummarySyncCandidates,
  fingerprintRecentSummary,
} from '../context/summary-sync.js';
import { AGY_MODEL_IDS, CLAUDE_CODE_MODEL_IDS, CODEX_MODEL_IDS, DEFAULT_CLAUDE_CODE_MODEL_ID, looksLikeCodexModelId, MUSE_MODEL_IDS, normalizeClaudeCodeModelId, selectLatestCodexSolModel } from '../shared/models/options.js';
import type { TransportSessionRuntime } from '../agent/transport-session-runtime.js';
import { getClaudeSdkRuntimeConfig, normalizeClaudeSdkModelForProvider } from '../agent/sdk-runtime-config.js';
import { getCodexRuntimeConfig } from '../agent/codex-runtime-config.js';
import { mergeCodexDisplayMetadata } from '../agent/codex-display.js';
import { P2P_TERMINAL_RUN_STATUSES } from '../../shared/p2p-status.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_CHINA_MODEL_FALLBACK,
  CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK,
  CODEBUDDY_PROVIDER_IDS,
  isCodeBuddyProviderId,
} from '../../shared/codebuddy.js';
import { TRAE_CLI_PROVIDER_ID, isTraeCliProviderId } from '../../shared/trae-cli.js';
import { DOUBAO_CLI_PROVIDER_ID, isDoubaoCliProviderId } from '../../shared/doubao-cli.js';
import {
  DAEMON_UPGRADE_BLOCK_REASON,
  DAEMON_UPGRADE_DEFERRAL_FIELD,
  DAEMON_UPGRADE_FORCE_FIELD,
  DAEMON_UPGRADE_PENDING_PHASES_FIELD,
  DAEMON_UPGRADE_RETRY_AFTER_FIELD,
  DAEMON_UPGRADE_SOURCE,
  DAEMON_UPGRADE_TARGET_LATEST,
  isDaemonAutoUpgradeDisabledByEnv,
  normalizeDaemonUpgradeTargetVersion,
  resolveDaemonUpgradeForce,
  resolveDaemonUpgradeSource,
  type DaemonUpgradeSource,
} from '../../shared/daemon-upgrade.js';
import { CC_PRESET_MSG, CUSTOM_PROVIDER_SDK_AGENT_TYPES, normalizeCcPresetName, type CcPreset } from '../../shared/cc-presets.js';
import {
  MEMORY_MCP_PROVIDER_IDS,
  MEMORY_MCP_PROVIDER_STATUS_REASON,
  MEMORY_MCP_DEGRADED_REASON,
  MEMORY_MCP_STATUS,
  MEMORY_MCP_TOOL_FAMILY,
  MEMORY_WS,
  type MemoryMcpProviderStatusView,
  type MemoryMcpToolFamilyGateView,
} from '../../shared/memory-ws.js';
import { buildMemoryProjectionFallbackSource } from '../../shared/memory-projection-source-fallback.js';
import {
  OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE,
  parseOpenSpecTasksMarkdown,
} from '../../shared/openspec-auto-deliver.js';
import { capFsGitStatusFiles, FS_SESSION_ROOT_PATH, FS_WRITE_ERROR, mergeFsGitStatusWithIgnored, type FsReadResponse } from '../shared/transport/fs.js';
import { hasFsReadRangeParams, isExactDotEnvPath, parseFsReadRangeParams, readFileRangeUtf8 } from './fs-read-range.js';
import { getActiveExternalMcpHost } from './external-mcp-host.js';
import { P2P_CONFIG_ERROR, P2P_CONFIG_MSG, MAX_P2P_PARTICIPANTS } from '../../shared/p2p-config-events.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { SESSION_GROUP_CLONE_MSG } from '../../shared/session-group-clone.js';
import {
  EXECUTION_CLONE_KIND,
  EXECUTION_CLONE_PARENT_STAGES,
  genericExecutionCloneParentRunId,
  parseDedicatedExecutionRoutingPreference,
  type DedicatedExecutionRoutingGlobalPreference,
} from '../../shared/execution-clone.js';
import { dispatchSendMessage } from './send-tool.js';
import { dispatchDelegatedSessionSend } from './session-dispatch.js';
import { getP2pConfigStoreScope, handleSessionGroupCloneCancel, handleSessionGroupCloneCommand } from './session-group-clone.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  TRANSPORT_STOP_QUEUE_FIELDS,
  TRANSPORT_STOP_QUEUE_OUTCOMES,
  TRANSPORT_QUEUE_APPEND_MAX_ENTRIES,
  TRANSPORT_QUEUE_COMMANDS,
} from '../../shared/transport-queue-types.js';
import {
  PEER_AUDIT_MESSAGES,
  decodePeerAuditCancelCommand,
  decodePeerAuditListCandidatesCommand,
  decodePeerAuditQuickStartCommand,
} from '../../shared/peer-audit.js';
import { peerAuditService } from './peer-audit-service.js';
import {
  CLAUDE_SDK_EFFORT_LEVELS,
  CODEX_SDK_EFFORT_LEVELS,
  COPILOT_SDK_EFFORT_LEVELS,
  DEFAULT_TRANSPORT_EFFORT,
  clampTransportEffort,
  MUSE_SDK_EFFORT_LEVELS,
  OPENCLAW_THINKING_LEVELS,
  OPENCODE_SDK_EFFORT_LEVELS,
  PI_EFFORT_LEVELS,
  QWEN_EFFORT_LEVELS,
  isTransportEffortLevel,
  type TransportEffortLevel,
} from '../../shared/effort-levels.js';
import { upsertSavedP2pConfig } from '../store/p2p-config-store.js';
import type {
  ContextNamespaceRow,
  ContextObservationRow,
  ObservationPromotionAuditRow,
  PinnedNote,
  ProcessedProjectionQuery,
  ProcessedProjectionStats,
  ProjectionSourceRow,
  WriteProcessedProjectionInput,
} from '../store/context-store.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { CONTEXT_STORE_RPC_ERROR } from '../../shared/context-store-rpc.js';
import { serializeContextNamespace } from '../context/context-keys.js';
import {
  isKnownTestProjectName,
  isKnownTestSessionLike,
  isKnownTestSessionName,
  isTestSessionGuardedEnvironment,
} from '../../shared/test-session-guard.js';
import {
  buildAutoFallbackCompressionTiers,
  normalizeSharedContextRuntimeConfig,
  normalizeSharedContextRuntimeBackend,
  SHARED_CONTEXT_RUNTIME_CONFIG_MSG,
} from '../../shared/shared-context-runtime-config.js';
import { resolveDaemonCompressionUsageContext } from '../context/compression-fallback.js';
import { getContextModelConfig } from '../context/context-model-config.js';
import {
  searchLocalMemoryAuthorizedForManagement,
  searchLocalMemorySemanticForManagement,
  searchLocalMemorySemanticFrontOfTurn,
} from '../context/memory-recall-client.js';
import { resumeAcceptingCompression, stopAcceptingCompression, summarizeTextWithCompressionModel } from '../context/summary-compressor.js';
import { getSharedContextRuntimeCredentials } from '../context/shared-context-runtime.js';
import {
  CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS,
  CLOUD_DOC_AUTO_SUMMARY_DAEMON_QUEUE_MAX,
  CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_BYTES,
  CLOUD_DOC_AUTO_SUMMARY_PROTOCOL_HEADER,
  CLOUD_DOC_AUTO_SUMMARY_QUEUE_TTL_MS,
  CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
  CLOUD_DOC_AUTO_SUMMARY_WS,
  CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH,
  CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH,
  CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH,
  CLOUD_SKILL_DOCS_WS,
  sanitizeCloudDocAutoAiSummary,
  truncateUtf8ByBytes,
} from '../../shared/cloud-docs.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { isDaemonHostConfirmedShared, setDaemonCliControlEnabled } from './cli-control-state.js';
import { closeLiveContextMaterializationAdmission, reopenLiveContextMaterializationAdmission } from '../context/live-context-ingestion.js';
import { getInflightMasterCompactionCount, resumeAcceptingMasterCompactions, stopAcceptingMasterCompactions } from './master-compaction-registry.js';
import { detectRepo, parseRemotes } from '../repo/detector.js';
import { GitOriginRepositoryIdentityService } from '../agent/repository-identity-service.js';
import {
  SUPERVISION_MODE,
  canSessionRoleOwnAutomaticSupervision,
  extractSessionSupervisionSnapshot,
  hasInvalidSessionSupervisionSnapshot,
  isAutomaticSupervisionEnabled,
  isSupportedSupervisionTargetSessionType,
  normalizeSupervisionUiLocale,
  patchTransportConfigUiLocale,
  readTransportConfigUiLocale,
  evaluateAutomaticSupervisionEnablement,
  type AutomaticSupervisionEnablementGate,
} from '../../shared/supervision-config.js';
import {
  PREFERENCE_FEATURE_FLAG,
  PREFERENCE_INGEST_OBSERVATION_CLASS,
  PREFERENCE_INGEST_OBSERVATION_STATE,
  PREFERENCE_INGEST_ORIGIN,
  PREFERENCE_INGEST_SCOPE,
  PREFERENCE_IDEMPOTENCY_PREFIX,
  PREFERENCE_MCP_IDEMPOTENCY_PREFIX,
  prependPreferenceProviderContext,
  processPreferenceLines,
  renderPreferenceProviderContext,
  type PreferenceIngestRecord,
  type PreferenceProviderContextRecord,
} from '../../shared/preference-ingest.js';
import { normalizeSendOrigin, type SendOrigin } from '../../shared/send-origin.js';
import {
  getMemoryFeatureFlagDefinition,
  computeEffectiveMemoryFeatureFlags,
  isMemoryFeatureFlag,
  MEMORY_FEATURE_CONFIG_MSG,
  MEMORY_FEATURE_FLAGS,
  MEMORY_FEATURE_FLAGS_BY_NAME,
  memoryFeatureFlagEnvKey,
  resolveMemoryFeatureFlagValue,
  sanitizeMemoryFeatureFlagValues,
  type FeatureFlagValueSource,
  type MemoryFeatureFlagValues,
  type MemoryFeatureFlag,
  type MemoryFeatureFlagResolutionLayers,
} from '../../shared/feature-flags.js';
import { incrementCounter } from '../util/metrics.js';
import { computeMemoryFingerprint } from '../../shared/memory-fingerprint.js';
import { getMemoryScopePolicy, isMemoryScope, isOwnerPrivateMemoryScope, isSharedProjectionScope, MEMORY_RETIREMENT_EVENT, type MemoryScope } from '../../shared/memory-scope.js';
import { isObservationClass } from '../../shared/memory-observation.js';
import type { ContextObservationInput } from '../../shared/memory-observation.js';
import { SKILL_MAX_BYTES } from '../../shared/skill-envelope.js';
import { MD_INGEST_FEATURE_FLAG } from '../../shared/md-ingest.js';
import { MEMORY_MANAGEMENT_ERROR_CODES, type MemoryManagementErrorCode } from '../../shared/memory-management.js';
import type { MemoryProjectResolutionStatus } from '../../shared/memory-project-options.js';
import {
  MEMORY_MANAGEMENT_CONTEXT_FIELD,
  isAuthenticatedMemoryManagementContext,
  type AuthenticatedMemoryManagementContext,
  type MemoryManagementBoundProject,
} from '../../shared/memory-management-context.js';
import {
  SESSION_CANCEL_IDLE_DECISION_REASON,
  getSessionControlTimelineFeedbackById,
  isDaemonHandledSessionControlSend,
  isSessionControlCommandText,
  isSlashControlCommandText,
  shouldHideTimelineUserMessageForSessionControl,
  shouldResetProcessPreferenceContextForSessionControl,
} from '../../shared/session-control-commands.js';
import type {
  ContextMemoryProjectView,
  ContextMemoryStatsView,
  ContextNamespace,
  ContextPendingEventView,
  ProcessedContextProjection,
} from '../../shared/context-types.js';
import { publishRuntimeMemoryCacheInvalidation } from '../context/runtime-memory-cache-bus.js';
import { assertManagedSkillPathSync, ManagedSkillPathError } from '../context/managed-skill-path.js';
import {
  getMemoryFeatureConfigStoreDiagnostics,
  getPersistedMemoryFeatureFlagValues,
  getRuntimeMemoryFeatureFlagValues,
  setPersistedMemoryFeatureFlagValues,
  setRuntimeMemoryFeatureFlagValues,
} from '../store/memory-feature-config-store.js';
import {
  MEMORY_MCP_DISABLED_FLAGS,
  MEMORY_MCP_SEND_DELIVERY_MODES,
  MEMORY_MCP_TOOL_NAMES,
  type MemoryMcpSendDeliveryMode,
} from '../../shared/memory-mcp-contracts.js';
import {
  MCP_FEATURE_FLAGS_BY_NAME,
  isMcpFeatureEnabled,
} from '../../shared/memory-mcp-feature-flags.js';
import { ensureProviderConnected, getProvider } from '../agent/provider-registry.js';
import { handleRepoCommand } from './repo-handler.js';
import {
  handleFileUpload,
  handleFileUploadFetch,
  handleFileDownload,
  handleFileDownloadStream,
  handleFileDelete,
  tryCreateProjectFileHandle,
  lookupAttachment,
  lstatWithExactIds,
  isSafeRelativePathInsideUploadRoot,
  isInsideCanonicalUploadRoot,
  type RegisteredUploadPreview,
  consumeStagedTempFileLease,
  consumeStagedTempFileLeasesUnderDirectory,
  registerStagedTempFileLease,
  relocateStagedTempFileLeasesUnderDirectory,
} from './file-transfer-handler.js';
import { withFsPathsMutationLock } from './fs-mutation-lock.js';
import { getDefaultPreviewReadCoordinator, __resetPreviewReadCoordinatorForTests } from './file-preview-read-coordinator.js';
import { expandFilePreviewPath, isFilePreviewPathAllowed, resolveCanonical } from './file-preview-path-policy.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import { FS_TRANSPORT_MSG } from '../../shared/fs-transport-messages.js';
import { FS_WRITE_MAX_BYTES } from '../../shared/fs-write-limits.js';
import { FILE_TRANSFER_MSG } from '../../shared/transport/file-transfer.js';
import { MACHINE_DIRECT_FILE_TRANSFER_MSG } from '../../shared/machine-direct-file-transfer.js';
import { handleMachineDirectUploadCommand } from './machine-direct-command-handler.js';
import { isDirectFileTransferMessageType } from '../../shared/direct-file-transfer.js';
import { isRemoteDesktopMessageType } from '../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_INSTALL_MSG } from '../../shared/remote-desktop-install.js';
import { REMOTE_DESKTOP_LOGIN_SCREEN_MSG } from '../../shared/remote-desktop-login-screen.js';
import { handleDaemonRemoteDesktopMessage } from './remote-desktop-registry.js';
import { handleDirectFileTransferCommand, quiesceDirectFileTransferNative } from './direct-file-transfer.js';
import { isPortForwardMessageType } from '../../shared/port-forward.js';
import { PortForwardEngine } from './port-forward-engine.js';
import { loadOrCreatePortForwardIdentity } from './port-forward-crypto.js';
import {
  PORT_FORWARD_IDENTITY_BASENAME,
  PORT_FORWARD_TRUSTED_PEERS_BASENAME,
} from './port-forward-trust-cli.js';
import { REPO_MSG } from '../shared/repo-types.js';
import { SUPERVISION_TASK_CONSOLE_MSG } from '../../shared/supervision-task-console.js';
import type { TransportAttachment } from '../../shared/transport-attachments.js';
import { resolveContextWindow } from '../util/model-context.js';
import { USAGE_CONTEXT_WINDOW_SOURCES, type UsageContextWindowSource } from '../../shared/usage-context-window.js';
import { QWEN_MODEL_IDS } from '../../shared/qwen-models.js';
import { getQwenRuntimeConfig } from '../agent/qwen-runtime-config.js';
import { getQwenDisplayMetadata } from '../agent/provider-display.js';
import { buildRelatedPastWorkText, buildStartupProjectMemoryText } from '../../shared/memory-recall-format.js';
import { isMemoryInjectionEnabled } from '../context/memory-injection-toggle.js';
import { attachMemoryShortRefs } from '../context/memory-recall-refs.js';
import { getQwenOAuthQuotaUsageLabel, recordQwenOAuthRequest } from '../agent/provider-quota.js';
import { listProviderSessions as listProviderSessionsImpl } from './provider-sessions.js';
import { buildMemoryContextTimelinePayload, buildMemoryContextStatusPayload } from './memory-context-timeline.js';
import { TERMINAL_CONTROL, TERMINAL_STREAM_RESET_REASON } from '../../shared/terminal-protocol.js';
import { execFileOffMain as execFileAsync } from '../util/exec-helper.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';

const MAX_P2P_FILE_PULL_COUNT = 20;
const TRANSPORT_QUEUE_SEND_SYNC_WAIT_MS = 15_000;
const TRANSPORT_QUEUE_SEND_SYNC_POLL_MS = 25;

// ── CommandId dedup cache (100 entries / 5 min TTL per session) ──────────────

class CommandDedup {
  private entries = new Map<string, number>(); // commandId → timestamp
  private readonly MAX_SIZE = 100;
  private readonly TTL_MS = 5 * 60 * 1000;

  has(commandId: string): boolean {
    const ts = this.entries.get(commandId);
    if (ts === undefined) return false;
    if (Date.now() - ts > this.TTL_MS) {
      this.entries.delete(commandId);
      return false;
    }
    return true;
  }

  add(commandId: string): void {
    if (this.entries.size >= this.MAX_SIZE) {
      // Evict expired entries first
      const now = Date.now();
      for (const [id, ts] of this.entries) {
        if (now - ts > this.TTL_MS) this.entries.delete(id);
      }
      // If still at max, evict the oldest
      if (this.entries.size >= this.MAX_SIZE) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    this.entries.set(commandId, Date.now());
  }
}

interface InFlightSessionSend {
  settled: Promise<void>;
  settle: () => void;
}

// Module-level state/constants hoisted above all function declarations so dynamic
// imports (e.g. session-manager -> command-handler) never hit TDZ ReferenceErrors.
const inFlightSessionSends = new Map<string, InFlightSessionSend>();
const processRecallRepositoryIdentityService = new GitOriginRepositoryIdentityService();
const processPreferenceContextSignatures = new Map<string, string>();
const pendingSessionRelaunches = new Map<string, Promise<void>>();
const activeMainSessionStarts = new Set<string>();
const pendingMcpSessionRestarts = new Map<string, { reset: boolean; result: Promise<boolean> }>();
const shellBootstrapRecoveryAttempts = new Map<string, number[]>();
const SHELL_BOOTSTRAP_RECOVERY_WINDOW_MS = 60_000;
const SHELL_BOOTSTRAP_RECOVERY_MAX_ATTEMPTS = 2;
// Session names: alphanumeric + underscore only (matches deck_{project}_{role} and deck_sub_{id} patterns)
const SESSION_NAME_RE = /[a-zA-Z0-9_]+/;
const SINGLE_MODES = new Set(['audit', 'review', 'plan', 'brainstorm', 'discuss', 'config']);
const VALID_MODES = SINGLE_MODES; // alias for parseAtTokens (individual session tokens always use single modes)
const DISCUSS_TOKEN_RE = /@@discuss\(([^,]+),\s*([^)]+)\)/g;
// @@all(mode) or @@all(mode, exclude-same-type)
const ALL_TOKEN_RE = /@@all\(([^)]+)\)/g;
const P2P_CONFIG_TOKEN_RE = /@@p2p-config\([^)]*\)/g;
const FILE_TOKEN_RE = new RegExp(INLINE_FILE_TOKEN_SOURCE, 'g');
const PROCESS_MEMORY_RECALL_DEADLINE_MS = 2_500;
const processDeliveryChains = new Map<string, Promise<void>>();
const sessionDedups = new Map<string, CommandDedup>();
const activeSubscriptions = new Map<string, {
  subscriber: StreamSubscriber;
  unsubscribe: () => void;
  raw?: boolean;
  serverLink?: ServerLink;
  flush?: () => void;
}>();
let routerCtx: RouterContext | null = null;
// Model intent is independent of the ordinary send/process mutex. A slow
// catalogue lookup must not let an older selection overwrite a newer one.
const liveModelIntents = new WeakMap<TransportSessionRuntime, object>();
/** Agents with sandboxed file access — temp files must be in project dir. */
const SANDBOXED_AGENTS = new Set<string>();
const delegationTerminalAcks = new Map<string, DelegationTerminalAck>();
const DELEGATION_UNSUPPORTED_TOP_LEVEL_FIELDS = [
  'replyTo',
  'originSession',
  'originOverride',
  'contextTail',
  'delegationContext',
  'files',
  'attachments',
  'quotes',
  'fileRefs',
  'fileReferences',
  'broadcast',
  'clone',
  'idempotencyKey',
  'delegationId',
] as const;
const DELETABLE_TOMBSTONE_TYPES: ReadonlySet<string> = new Set([
  'user.message', 'assistant.text', 'assistant.thinking', 'tool.call', 'tool.result',
]);
const RAW_BATCH_FLUSH_MS = 42;           // ~24fps flush interval
const RAW_BATCH_MAX_BYTES = 32 * 1024;   // flush immediately at 32KB
/** Per-reply ceiling for timeline history/page responses while the server
 *  link reports uplink congestion (see ServerLink.isUplinkCongested). */
const CONGESTED_TIMELINE_RESPONSE_BUDGET_BYTES = 64 * 1024;
const timelineReplayInflight = new Map<string, Promise<TimelineReplayBuildResult>>();
const OPENCODE_SYNTH_HISTORY_OVERLAP_MS = 60_000;
const timelineHistoryInflight = new Map<string, Promise<TimelineHistoryBuildResult>>();
const TIMELINE_HISTORY_TRANSIENT_REASONS = new Set<string>([
  TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY,
  TIMELINE_HISTORY_ERROR_REASONS.TIMEOUT,
  TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
  TIMELINE_HISTORY_ERROR_REASONS.QUEUE_FULL,
]);
const RECOVER_ASYNC_QUESTION_RETRY_DELAYS_MS: readonly number[] = [200, 400];

const askAnswerLedger = new AskAnswerLedger();
if (typeof (timelineEmitter as { on?: (cb: (e: { eventId?: string; type?: string; sessionId?: string; payload?: Record<string, unknown> }) => void) => unknown }).on === 'function') {
  timelineEmitter.on((event) => {
    if (typeof event.sessionId !== 'string' || typeof event.type !== 'string') return;
    if (event.type === 'user.message') {
      // Any new user message supersedes any previously interruptible process prompt
      // so stale cards can never inject Escape into a newer turn.
      askAnswerLedger.clearProcessInterruptibleQuestion(event.sessionId);
    } else if (event.type === 'ask.question') {
      const tid = typeof event.payload?.toolUseId === 'string' && event.payload.toolUseId.trim()
        ? event.payload.toolUseId.trim()
        : undefined;
      const eid = typeof event.eventId === 'string' && event.eventId.trim()
        ? event.eventId.trim()
        : undefined;
      const ledgerId = AskAnswerLedger.resolveQuestionKey(tid, eid);
      if (ledgerId && event.payload?.mcpAskUser === true) {
        askAnswerLedger.markMcpAskQuestion(event.sessionId, ledgerId);
      }
      if (ledgerId && event.payload?.nonBlocking === true) {
        askAnswerLedger.recordAsyncQuestion(
          event.sessionId,
          ledgerId,
          normalizeAskQuestionsPayload(event.payload.questions).map(q => q.question).join('\n'),
          'ask_question',
          { toolUseId: tid, eventId: eid },
        );
      } else if (ledgerId) {
        askAnswerLedger.recordQuestion(event.sessionId, ledgerId, { toolUseId: tid, eventId: eid });
        if (event.payload?.[TIMELINE_SUPPRESS_PUSH_FIELD] !== true && event.payload?.mcpAskUser !== true && !getTransportRuntime(event.sessionId)) {
          const procRecord = getSession(event.sessionId);
          if (
            procRecord
            && procRecord.runtimeType !== 'transport'
            && !(typeof procRecord.agentType === 'string' && isTransportAgent(procRecord.agentType))
          ) {
            askAnswerLedger.recordProcessInterruptibleQuestion(
              event.sessionId,
              ledgerId,
              { toolUseId: tid, eventId: eid },
              processSessionAuthorityToken(procRecord),
            );
          }
        }
      }
    } else if (isAsyncFallbackMcpAskToolCallEvent({ type: event.type, payload: event.payload })) {
      const tid = resolveAskQuestionEventToolUseId({ eventId: event.eventId, type: event.type, payload: event.payload });
      const eid = typeof event.eventId === 'string' && event.eventId.trim()
        ? event.eventId.trim()
        : undefined;
      if (tid) {
        askAnswerLedger.markMcpAskQuestion(event.sessionId, tid);
        const prompt = extractAskQuestionsFromToolCallPayload(event.payload).map(q => q.question).join('\n');
        askAnswerLedger.recordAsyncQuestion(event.sessionId, tid, prompt, 'tool_call', { toolUseId: tid, eventId: eid });
      }
    } else if (event.type === 'tool.result') {
      const tid = extractToolResultIdentity(event.payload);
      if (tid && isFailedToolResultPayload(event.payload)) {
        askAnswerLedger.markFailedToolResult(event.sessionId, tid);
      } else if (tid && isCompletedNativeAskToolResultPayload(event.payload)) {
        askAnswerLedger.markToolResultAnswered(event.sessionId, tid);
      }
    }
  });
}
const P2P_DISCUSSION_HISTORY_LIMIT = 50;
const P2P_DISCUSSION_PREVIEW_BYTES = 64 * 1024;
const P2P_DISCUSSION_FILE_STAT_CONCURRENCY = 24;
const P2P_DISCUSSION_PREVIEW_CONCURRENCY = 8;
const P2P_DISCUSSION_LIST_CACHE_TTL_MS = 2_000;
const P2P_DISCUSSION_LIST_GLOBAL_KEY = '__global__';
const p2pDiscussionListCache = new Map<string, { expiresAt: number; value: P2pDiscussionListResult }>();
const p2pDiscussionListInflight = new Map<string, Promise<P2pDiscussionListResult>>();
const MAX_UPGRADE_DEFER_MS = (() => {
  const raw = parseInt(process.env.IMCODES_MAX_UPGRADE_DEFER_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60 * 1000;
})();
let upgradeSessionBusyDeferredSince: number | null = null;
const FS_DENIED_DIRS = ['.ssh', '.gnupg', '.pki'];
const WINDOWS_DRIVES_PATH = ':drives:';
const WINDOWS_DRIVES_ROOT = '__imcodes_windows_drives__';
const FILE_SEARCH_EXCLUDES = new Set([
  'node_modules', '.git', 'venv', '__pycache__', '.venv',
  'dist', 'build', '.next', '.nuxt', 'vendor', 'target',
]);
const FILE_SEARCH_MAX = 20;
const FILE_SEARCH_MAX_INDEXED_PATHS = 20_000;
const FILE_SEARCH_CACHE_TTL_MS = 5_000;
const FILE_SEARCH_CACHE_MAX_ENTRIES = 32;
const fileSearchCache = new Map<string, { expiresAt: number; value: FileSearchSnapshot }>();
const fileSearchInflight = new Map<string, Promise<FileSearchSnapshot>>();
const fileSearchGenerations = new Map<string, number>();
const TRANSPORT_IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set(['thinking', 'streaming']);
const TRANSPORT_STALE_TURN_MS = (() => {
  const raw = parseInt(process.env.IMCODES_TRANSPORT_STALE_TURN_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60 * 1000;
})();
const PROCESS_IN_PROGRESS_STATES: ReadonlySet<string> = new Set(['running', 'queued']);
const FS_LIST_DEADLINE_MS = 10_000;
const FS_LIST_CACHE_TTL_MS = 5_000;
const FS_LIST_STALE_CACHE_TTL_MS = 30_000;
const FS_LIST_CACHE_MAX_ENTRIES = 128;
const FS_LIST_INFLIGHT_FANOUT_CAP = 32;
const FS_LIST_METADATA_CONCURRENCY = 32;
const fsListCache = new Map<string, FreshnessCacheEntry<FsLsSnapshot>>();
const fsListInflight = new Map<string, InflightWork<FsLsSnapshot>>();
const fsListGenerations = new Map<string, number>();
const REPO_CONTEXT_CACHE_TTL_MS = 5_000;
const GIT_STATUS_CACHE_TTL_MS = 5_000;
const GIT_STATUS_STALE_CACHE_TTL_MS = 30_000;
const GIT_STATUS_CACHE_MAX_ENTRIES = 128;
const GIT_STATUS_DEADLINE_MS = 10_000;
const GIT_STATUS_INFLIGHT_FANOUT_CAP = 32;
const GIT_DIFF_CACHE_TTL_MS = 5_000;
const repoContextCache = new Map<string, { expiresAt: number; value: RepoContextBase | null }>();
const repoSignatureCache = new Map<string, RepoSignatureState>();
const gitStatusCache = new Map<string, { expiresAt: number; value: GitStatusSnapshot }>();
const gitStatusInflight = new Map<string, Promise<GitStatusSnapshot>>();
const gitNumstatCache = new Map<string, { expiresAt: number; value: GitNumstatSnapshot }>();
const gitNumstatInflight = new Map<string, Promise<GitNumstatSnapshot>>();
const gitStatusResponseCache = new Map<string, FreshnessCacheEntry<GitStatusResponseSnapshot>>();
const gitStatusResponseInflight = new Map<string, InflightWork<GitStatusResponseSnapshot>>();
const gitDiffCache = new Map<string, { expiresAt: number; value: GitDiffSnapshot }>();
const gitDiffInflight = new Map<string, Promise<GitDiffSnapshot>>();
const gitRepoGenerations = new Map<string, number>();
const gitDiffGenerations = new Map<string, number>();
const TRANSPORT_LIST_MODELS_DEFAULT_TTL_MS = 5_000;
const TRANSPORT_LIST_MODELS_MAX_TTL_MS = 60_000;
const TRANSPORT_LIST_MODELS_TTL_ENV = 'IMCODES_TRANSPORT_LIST_MODELS_CACHE_TTL_MS';
const transportListModelsCache = new Map<string, { expiresAt: number; generation: number; value: TransportListModelsResult }>();
import {
  clearProcessAutomationQueue,
  clearProcessAutomationQueuesForTest,
  drainProcessAutomationQueue as drainExtractedProcessAutomationQueue,
  enqueueProcessAutomationMessage,
  ensureProcessAutomationQueueHooks,
  getProcessAutomationQueueDepth,
  hasProcessAutomationQueuePending,
  registerProcessAutomationQueueHost,
} from './process-automation-queue.js';
export { getProcessAutomationQueueDepth, clearProcessAutomationQueuesForTest };
const transportListModelsInflight = new Map<string, { generation: number; promise: Promise<TransportListModelsResult> }>();
let transportListModelsCacheGeneration = 0;
const sessionResetGenerations = new Map<string, number>();
const sessionHandoffStopGenerations = new Map<string, number>();
let nextSessionResetGeneration = 0;

let detectAgentsRequestSeq = 0;
let latestPublishedDetectAgentsSeq = 0;
let latestPublishedDetectAgentsEpoch = 0;
let daemonPortForwardEngine: PortForwardEngine | null = null;
let daemonPortForwardServerLink: ServerLink | null = null;
let lastQuotaPushServerLink: ServerLink | null = null;
const pendingBackgroundQuotaPushKeys = new Set<BackgroundQuotaProviderKey>();
let backgroundQuotaPushTimer: ReturnType<typeof setTimeout> | null = null;
const inFlightCloudDocSummaries = new Set<string>();
const queuedCloudDocSummaryKeys = new Set<string>();
type CloudDocSummaryExecDeps = {
  summarize?: typeof summarizeTextWithCompressionModel;
  loadCreds?: () => Promise<{ workerUrl: string; serverId: string; token: string } | null>;
  fetchImpl?: typeof fetch;
  writebackTimeoutMs?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  startRetryDelayMs?: number;
  now?: () => number;
  serverLink?: Pick<ServerLink, 'send'>;
};
type CloudDocSummaryJob = {
  docId: string;
  name: string;
  contentSha256: string;
  excerpt: string;
  summaryToken?: string;
  isV2Protocol: boolean;
  dedupeKey: string;
  enqueuedAt: number;
  queueDeadlineAt: number;
  deps?: CloudDocSummaryExecDeps;
  resolve: (ok: boolean) => void;
};
const cloudDocSummaryQueue: CloudDocSummaryJob[] = [];
let activeCloudDocSummaryJob: CloudDocSummaryJob | null = null;
let cloudDocSummaryActive = false;
let cloudDocSummaryHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
const DEFAULT_CLOUD_DOC_SUMMARY_WRITEBACK_TIMEOUT_MS = 15_000;
const HANDOFF_AUTO_CONTINUE_PROMPT = 'Continue the interrupted work from the handoff context above.';
const HANDOFF_FALLBACK_AUTO_CONTINUE_PROMPT = 'Continue the interrupted work.';
const processAutomationQueueHost = {
  getSession,
  sendMessage: (sessionName: string, text: string, options?: Parameters<typeof sendProcessSessionMessage>[3]) => (
    sendProcessSessionMessage(sessionName, text, [], options)
  ),
};
registerProcessAutomationQueueHost(processAutomationQueueHost);

function getSessionManagerOptional<K extends keyof typeof sessionManagerMod>(
  name: K,
): (typeof sessionManagerMod)[K] | undefined {
  return Object.keys(sessionManagerMod).includes(name as string)
    ? sessionManagerMod[name]
    : undefined;
}

export function getSessionHandoffStopGeneration(sessionName: string): number {
  return sessionHandoffStopGenerations.get(sessionName) ?? 0;
}

export function isSessionResetTokenCurrent(sessionName: string, resetToken?: number): boolean {
  if (resetToken === undefined) return true;
  return sessionResetGenerations.get(sessionName) === resetToken;
}

function bumpSessionHandoffStopGeneration(sessionName: string): number {
  const next = (sessionHandoffStopGenerations.get(sessionName) ?? 0) + 1;
  sessionHandoffStopGenerations.set(sessionName, next);
  return next;
}

function inFlightSessionSendKey(sessionName: string, clientMessageId: string): string {
  return `${sessionName}\u0000${clientMessageId}`;
}

function dispatchSessionSend(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const sessionName = typeof (cmd.sessionName ?? cmd.session) === 'string'
    ? String(cmd.sessionName ?? cmd.session).trim()
    : '';
  const clientMessageId = typeof cmd.commandId === 'string' ? cmd.commandId.trim() : '';
  if (!sessionName || !clientMessageId) {
    void handleSend(cmd, serverLink);
    return;
  }

  const key = inFlightSessionSendKey(sessionName, clientMessageId);
  // A bridge retry can reuse a command id while the original handler is still
  // active. Keep the original barrier; the dedup path may finish first.
  if (inFlightSessionSends.has(key)) {
    void handleSend(cmd, serverLink);
    return;
  }

  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const tracked = { settled, settle };
  inFlightSessionSends.set(key, tracked);
  void (async () => {
    try {
      await handleSend(cmd, serverLink);
    } finally {
      if (inFlightSessionSends.get(key) === tracked) {
        inFlightSessionSends.delete(key);
      }
      tracked.settle();
    }
  })();
}

async function waitForSessionSendProgress(
  pending: readonly Promise<void>[],
  waitMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      ...(pending.length > 0 ? [Promise.all(pending).then(() => undefined)] : []),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForSelectedSessionSends(
  sessionName: string,
  clientMessageIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(clientMessageIds)];
  const deadline = Date.now() + TRANSPORT_QUEUE_SEND_SYNC_WAIT_MS;
  const observedSendIds = new Set<string>();

  // Do not rely solely on an already-populated inFlightSessionSends entry.
  // Browser and bridge frames can briefly overtake each other, so an append
  // may reach the daemon before the matching session.send has even installed
  // its barrier. Polling runtime truth while also observing known send
  // promises closes both orderings without exposing a transient not_found to
  // the user. The wait is bounded so genuinely stale client ids still fail.
  while (Date.now() < deadline) {
    const runtime = getTransportRuntime(sessionName);
    if (runtime) {
      const queuedIds = new Set((runtime.pendingEntries ?? []).map((entry) => entry.clientMessageId));
      if (ids.every((id) => queuedIds.has(id))) return;
    }
    // After a daemon restart the browser may be rendering an authoritative
    // SQLite snapshot while the new runtime has not rehydrated that row yet.
    // Match the exact projected clientMessageId under the persisted recipient
    // identity; do not burn the full optimistic-send wait budget for a row the
    // authority already proves exists. The append handler will reconcile the
    // queue generation and rehydrate it under the session mutex immediately
    // after this barrier.
    const recipient = recipientFromSessionRecord(getSession(sessionName));
    if (recipient) {
      try {
        const durableIds = new Set(
          getTransportQueueStore()
            .readSnapshotForRecipient(sessionName, recipient, 'append_wait_authority')
            .pendingMessageEntries
            .map((entry) => entry.clientMessageId),
        );
        if (ids.every((id) => durableIds.has(id))) return;
      } catch {
        // The bounded polling path below remains the safe degraded fallback.
      }
    }

    const pending = [...new Set(ids.flatMap((clientMessageId) => {
      const tracked = inFlightSessionSends.get(inFlightSessionSendKey(sessionName, clientMessageId));
      if (tracked) observedSendIds.add(clientMessageId);
      return tracked ? [tracked.settled] : [];
    }))];
    // Once every matching send has been observed and settled, no later queue
    // registration can appear from those commands. Exit early so a genuine
    // direct-send/stale id receives its error promptly instead of paying the
    // full synchronization budget.
    if (pending.length === 0 && ids.every((id) => observedSendIds.has(id))) return;
    const waitMs = Math.min(
      TRANSPORT_QUEUE_SEND_SYNC_POLL_MS,
      Math.max(0, deadline - Date.now()),
    );
    if (waitMs <= 0) return;

    await waitForSessionSendProgress(pending, waitMs);
  }
}

function isEligibleSupervisionTaskText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !isSlashControlCommandText(trimmed);
}

function readBooleanEnv(value: string | undefined): boolean | undefined {
  if (value == null) return undefined;
  return value === 'true' || value === '1';
}

function isMemoryFeatureEnabled(flag: MemoryFeatureFlag): boolean {
  return getEffectiveMemoryFeatureFlags()[flag];
}

function readMemoryFeatureEnvironmentDefaults(): MemoryFeatureFlagValues {
  const environmentStartupDefault: MemoryFeatureFlagValues = {};
  for (const flag of MEMORY_FEATURE_FLAGS) {
    const envValue = readBooleanEnv(process.env[memoryFeatureFlagEnvKey(flag)]);
    if (envValue !== undefined) environmentStartupDefault[flag] = envValue;
  }
  return environmentStartupDefault;
}

function readMemoryFeatureResolutionLayers(): MemoryFeatureFlagResolutionLayers {
  const persistedConfig = getPersistedMemoryFeatureFlagValues();
  return {
    runtimeConfigOverride: getRuntimeMemoryFeatureFlagValues(),
    persistedConfig,
    environmentStartupDefault: readMemoryFeatureEnvironmentDefaults(),
    readFailed: !!getMemoryFeatureConfigStoreDiagnostics().lastLoadIssue,
  };
}

function readRequestedMemoryFeatureFlags(layers: MemoryFeatureFlagResolutionLayers = readMemoryFeatureResolutionLayers()): MemoryFeatureFlagValues {
  const requested: MemoryFeatureFlagValues = {};
  for (const flag of MEMORY_FEATURE_FLAGS) {
    requested[flag] = resolveMemoryFeatureFlagValue(flag, layers);
  }
  return requested;
}

function getEffectiveMemoryFeatureFlags(): Record<MemoryFeatureFlag, boolean> {
  return computeEffectiveMemoryFeatureFlags(readRequestedMemoryFeatureFlags());
}

function featureFlagValueSource(flag: MemoryFeatureFlag, layers: MemoryFeatureFlagResolutionLayers): FeatureFlagValueSource {
  if (layers.runtimeConfigOverride?.[flag] !== undefined) return 'runtime_config_override';
  if (layers.persistedConfig?.[flag] !== undefined) return 'persisted_config';
  if (layers.environmentStartupDefault?.[flag] !== undefined) return 'environment_startup_default';
  return 'registry_default';
}

function isPreferenceFeatureEnabled(): boolean {
  return isMemoryFeatureEnabled(PREFERENCE_FEATURE_FLAG);
}

function preferenceUserIdForSend(cmd: Record<string, unknown>, record: SessionRecord | null | undefined, serverId?: string): string | undefined {
  if (cmd.sharedActor && typeof cmd.sharedActor === 'object') {
    const actor = metadataUserId((cmd.sharedActor as Partial<SharedActorEnvelope>).actorUserId);
    // A shared send must never inherit the session's owner identity.
    return actor === DAEMON_LOCAL_PREFERENCE_USER_ID ? undefined : actor;
  }
  const fromCommand = typeof cmd.userId === 'string' ? cmd.userId.trim() : '';
  if (fromCommand) return fromCommand === DAEMON_LOCAL_PREFERENCE_USER_ID ? undefined : fromCommand;
  // An older remote sender without an authenticated actor is ambiguous.
  // Do not use the session owner as a substitute for the remote sender.
  if (serverId) return undefined;
  const fromNamespace = record?.contextNamespace?.userId?.trim();
  return fromNamespace || DAEMON_LOCAL_PREFERENCE_USER_ID;
}

function normalizePreferenceProviderContextSignature(context: string): string {
  return context.replace(/\s+/g, ' ').trim();
}

function prepareProcessPreferenceProviderText(input: {
  sessionName: string;
  providerText: string;
  preferenceContext: string;
}): string {
  const context = input.preferenceContext.trim();
  if (!context) return input.providerText;
  const trimmedText = input.providerText.trim();
  if (isSlashControlCommandText(trimmedText)) {
    if (shouldResetProcessPreferenceContextForSessionControl(trimmedText)) {
      processPreferenceContextSignatures.delete(input.sessionName);
    }
    return input.providerText;
  }
  const signature = normalizePreferenceProviderContextSignature(context);
  if (!signature) return input.providerText;
  if (processPreferenceContextSignatures.get(input.sessionName) === signature) {
    return input.providerText;
  }
  processPreferenceContextSignatures.set(input.sessionName, signature);
  return prependPreferenceProviderContext(input.providerText, context);
}

/**
 * Build a short, agent-only retention reminder for the numbered upload
 * references that are actually registered on this daemon. The browser writes
 * the mapping into the message as `#N:(daemonPath)`; validating the path here
 * prevents arbitrary user text from manufacturing a reminder for a file that
 * is not one of this message's live temporary uploads.
 */
function buildAttachmentRetentionPreamble(text: string, now = Date.now()): string | undefined {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const ref of scanTaggedAttachmentReferences(text).refs) {
    const sequence = String(ref.sequence);
    const daemonPath = ref.rawPath;
    if (!sequence || !daemonPath) continue;
    const entry = lookupAttachment(daemonPath);
    if (!entry || entry.source !== 'upload' || entry.expiresAt <= now) continue;
    const label = `#${sequence}`;
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  if (labels.length === 0) return undefined;
  if (labels.length === 1) return `${labels[0]} expires in 24h. Copy only if necessary.`;
  return `${labels.join(', ')} expire in 24h. Copy only if necessary.`;
}

function mergeAgentMessagePreambles(...parts: Array<string | undefined>): string | undefined {
  const resolved = parts.map((part) => part?.trim()).filter((part): part is string => !!part);
  return resolved.join('\n\n') || undefined;
}

/**
 * Tolerant normalizer for the launch-payload `dedicatedExecutionRouting` field
 * (task 2.7 daemon receive-end). Returns the run-level routing object
 * `{ enabled, templateSessionName, limits, recentSummary? }` ONLY when the
 * payload is a well-formed object; otherwise returns `undefined` so the run
 * keeps its default (disabled → byte-identical final-execution prompt, no
 * clones).
 *
 * `enabled` is true only when the raw value is strictly the boolean `true`.
 * `templateSessionName` is a non-empty trimmed string or null. `recentSummary`
 * is carried only when it is a non-empty string (an already-stored summary; the
 * hand-off builder re-bounds it). The bounded clone limits the web sends
 * (`maxParallelClones`, `maxQueuedClones`, `cloneHardTimeoutMs`,
 * `cloneRetentionMs`) are resolved+clamped via
 * {@link parseDedicatedExecutionRoutingPreference} so a forged/out-of-range
 * limit can never widen the cap — absent/invalid fields fall back to the
 * canonical defaults. Routing is meaningful only when enabled with a valid
 * template, but the object is still threaded when present so the orchestrator's
 * own enable/template guards remain the single source of truth.
 */
function normalizeDedicatedExecutionRoutingPayload(
  raw: unknown,
): {
  enabled: boolean;
  templateSessionName: string | null;
  limits: DedicatedExecutionRoutingGlobalPreference;
  recentSummary?: string | null;
} | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const enabled = record.enabled === true;
  const rawTemplate = record.templateSessionName;
  const templateSessionName = typeof rawTemplate === 'string' && rawTemplate.trim().length > 0
    ? rawTemplate
    : null;
  // When neither enabled nor a template is present, there is nothing to thread —
  // return undefined so the run stays default-disabled (byte-identical).
  if (!enabled && templateSessionName === null) return undefined;
  const rawSummary = record.recentSummary;
  const recentSummary = typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : null;
  // Resolve the bounded limits from the same payload. The shared parser clamps
  // every numeric field into its [MIN,MAX] bound and ignores any retired/legacy
  // keys, so the daemon never trusts a raw client-supplied cap.
  const limits = parseDedicatedExecutionRoutingPreference(record);
  return {
    enabled,
    templateSessionName,
    limits,
    ...(recentSummary !== null ? { recentSummary } : {}),
  };
}

function loadPreferenceProviderContext(input: {
  enabled: boolean;
  currentRecords: readonly PreferenceIngestRecord[];
}): string {
  if (!input.enabled || input.currentRecords.length === 0) return '';
  // Legacy SQLite preference reads and cross-turn `<imcodes-user-preferences>`
  // injection are retired; project identity (`<project>`) is authoritative.
  // Keep only same-turn `@pref:` lines as an immediate-effect fallback until
  // the async project-identity append finishes.
  return renderPreferenceProviderContext(input.currentRecords.map((record) => ({
    text: record.text,
    fingerprint: record.fingerprint,
  })), { maxItems: Number.POSITIVE_INFINITY });
}

function schedulePreferencePersistence(input: {
  projectKey: string;
  serverId?: string;
  isSharedHost?: boolean;
  records: readonly PreferenceIngestRecord[];
  sendOrigin: SendOrigin;
}): void {
  if (input.records.length === 0) return;
  const projectKey = input.projectKey.trim();
  setTimeout(() => {
    void (async () => {
      try {
        void ensureLegacyPreferencesMigratedInBackground({
          serverId: input.serverId,
          isSharedHost: input.isSharedHost,
        }).catch(() => {});
        for (const record of input.records) {
          const result = await appendPreferenceToProjectIdentity({
            projectKey,
            text: record.text,
            serverId: input.serverId,
            isSharedHost: input.isSharedHost,
          });
          if (result.status !== 'ok') {
            incrementCounter('mem.preferences.persistence_failed', { source: 'schedulePreferencePersistence' });
            logger.warn({ reason: result.reason, message: result.message, projectKey }, 'preference ingest forward to project identity failed');
            continue;
          }
          incrementCounter(result.deduplicated ? 'mem.preferences.duplicate_ignored' : 'mem.preferences.persisted', {
            sendOrigin: input.sendOrigin,
          });
        }
      } catch (err) {
        incrementCounter('mem.preferences.persistence_failed', { source: 'schedulePreferencePersistence' });
        logger.warn({ err }, 'preference ingest persistence failed after send receipt');
      }
    })();
  }, 0);
}

/**
 * Reliable `command.ack` emission. The wire receipt is sent first so that
 * durable outbox/timeline work cannot delay the daemon-receipt contract.
 * Failed sends are persisted for retry; successful sends are marked acked
 * after enqueue completes.
 */
function emitCommandAckReliable(
  serverLink: (Pick<ServerLink, 'send'> & Partial<Pick<ServerLink, 'trySend'>>) | undefined,
  params: {
    commandId: string;
    sessionName: string;
    status: string;
    error?: string;
    [key: string]: unknown;
  },
): void {
  const sent = trySendCommandAck(serverLink, {
    commandId: params.commandId,
    sessionName: params.sessionName,
    status: params.status,
    error: params.error,
    ...Object.fromEntries(Object.entries(params).filter(([key]) => !['commandId', 'sessionName', 'status', 'error'].includes(key))),
  });
  const outbox = getDefaultAckOutbox();
  const enqueue = outbox.enqueue({
    commandId: params.commandId,
    sessionName: params.sessionName,
    status: params.status,
    ...(params.error ? { error: params.error } : {}),
    extras: Object.fromEntries(Object.entries(params).filter(([key, value]) => (
      !['commandId', 'sessionName', 'status', 'error'].includes(key) && value !== undefined
    ))),
    ts: Date.now(),
  });
  enqueue.then(() => {
    if (!sent) return;
    return outbox.markAcked(params.commandId);
  }).catch((err) => {
    logger.error({ commandId: params.commandId, err }, 'ackOutbox enqueue/ack failed');
  });
  if (!sent) {
    logger.warn(
      { commandId: params.commandId },
      'command.ack not sent, queued for retry via outbox',
    );
  }
}

function trySendCommandAck(
  serverLink: (Pick<ServerLink, 'send'> & Partial<Pick<ServerLink, 'trySend'>>) | undefined,
  params: {
    commandId: string;
    sessionName: string;
    status: string;
    error?: string;
    [key: string]: unknown;
  },
): boolean {
  if (!serverLink) return false;
  const wireMsg: Record<string, unknown> = {
    type: MSG_COMMAND_ACK,
    commandId: params.commandId,
    status: params.status,
    session: params.sessionName,
  };
  if (params.error) wireMsg.error = params.error;
  for (const [key, value] of Object.entries(params)) {
    if (['commandId', 'sessionName', 'status', 'error'].includes(key)) continue;
    if (value !== undefined) wireMsg[key] = value;
  }
  if (typeof serverLink.trySend === 'function') {
    return serverLink.trySend(wireMsg);
  }
  try {
    serverLink.send(wireMsg);
    return true;
  } catch (err) {
    logger.warn({ commandId: params.commandId, err }, 'command.ack send failed');
    return false;
  }
}

function normalizeTransportConfigUpdate(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isStaleTransportConfigVersion(record: SessionRecord, cmd: Record<string, unknown>): { stale: boolean; incomingVersion?: number } {
  const incomingVersion = typeof cmd.configVersion === 'number' && Number.isFinite(cmd.configVersion)
    ? cmd.configVersion
    : undefined;
  if (
    incomingVersion !== undefined
    && typeof record.transportConfigVersion === 'number'
    && Number.isFinite(record.transportConfigVersion)
    && incomingVersion < record.transportConfigVersion
  ) {
    return { stale: true, incomingVersion };
  }
  return { stale: false, incomingVersion };
}

async function handleSessionTransportConfigUpdate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  if (!sessionName) {
    logger.warn('session.update_transport_config: missing sessionName');
    return;
  }
  const record = getSession(sessionName);
  if (!record) {
    logger.warn({ sessionName }, 'session.update_transport_config: session not found in store');
    return;
  }
  const versionCheck = isStaleTransportConfigVersion(record, cmd);
  if (versionCheck.stale) {
    logger.debug(
      { sessionName, incomingVersion: versionCheck.incomingVersion, currentVersion: record.transportConfigVersion },
      'session.update_transport_config: stale configVersion — ignoring',
    );
    return;
  }
  // Distinguish "cmd did not include transportConfig" from "cmd set transportConfig=null".
  // If the key is missing entirely, we must not wipe the existing config — earlier
  // versions were silently dropping supervision whenever this handler ran with a
  // malformed payload.
  if (!('transportConfig' in cmd)) {
    logger.warn({ sessionName }, 'session.update_transport_config: missing transportConfig field — ignoring');
    return;
  }
  const nextTransportConfig = normalizeTransportConfigUpdate(cmd.transportConfig);
  if (hasInvalidSessionSupervisionSnapshot(nextTransportConfig ?? null)) {
    logger.warn({ sessionName }, 'session.update_transport_config: invalid supervision snapshot — ignoring');
    return;
  }
  const nextSupervision = extractSessionSupervisionSnapshot(nextTransportConfig ?? null);
  if (isAutomaticSupervisionEnabled(nextSupervision)
    && !canSessionRoleOwnAutomaticSupervision(record.role)) {
    logger.warn({ sessionName, role: record.role }, 'session.update_transport_config: automatic supervision requires Brain session — ignoring');
    return;
  }
  const nextRecord: SessionRecord = {
    ...record,
    transportConfig: nextTransportConfig,
    ...(versionCheck.incomingVersion !== undefined ? { transportConfigVersion: versionCheck.incomingVersion } : {}),
    updatedAt: Date.now(),
  };
  upsertSession(nextRecord);
  // Push the updated record to the server so daemon-side edits survive a restart+sync.
  // The server persist callback is a no-op when not yet wired; the next `persistSessionToWorker`
  // loop in lifecycle will retry from the local store.
  persistSessionRecord(nextRecord, sessionName);
  supervisionAutomation.applySnapshotUpdate(sessionName, nextSupervision);
  invalidateTransportListModelsCache('session_transport_config_update');
  await handleGetSessions(serverLink);
}

export async function handleSubSessionTransportConfigUpdate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const echoOpId = typeof cmd.pinOpId === 'string' && cmd.pinOpId ? cmd.pinOpId : undefined;
  const echoInstanceId = typeof cmd.pinInstanceId === 'string' && cmd.pinInstanceId ? cmd.pinInstanceId : undefined;
  const sendPinAck = (payload: { ok: boolean; pinned?: boolean; transportConfig?: Record<string, unknown> | null; error?: string }) => {
    if (!echoOpId || !sessionName || cmd.incognito !== true) return;
    try {
      serverLink.send({
        type: SUBSESSION_PIN_WIRE_MSG.ACK,
        id: sessionName.replace(/^deck_sub_/, ''),
        sessionName,
        pinOpId: echoOpId,
        ...payload,
      });
    } catch {
      // not connected
    }
  };
  if (!sessionName) {
    logger.warn('subsession.update_transport_config: missing sessionName');
    return;
  }
  const record = getSession(sessionName);
  if (!record) {
    logger.warn({ sessionName }, 'subsession.update_transport_config: session not found in store');
    sendPinAck({ ok: false, error: 'session_not_found' });
    return;
  }
  // Drop the entire frame when it explicitly targets an older replaced instance.
  if (echoInstanceId && record.sessionInstanceId && echoInstanceId !== record.sessionInstanceId) {
    const stalePending = getPendingSubSessionPinSync(sessionName);
    if (stalePending?.instanceId && stalePending.instanceId !== record.sessionInstanceId) {
      discardPendingSubSessionPinSync(sessionName);
    }
    logger.debug(
      { sessionName, echoInstanceId, currentInstanceId: record.sessionInstanceId },
      'subsession.update_transport_config: stale pinInstanceId — ignoring entire frame',
    );
    sendPinAck({ ok: false, error: 'session_instance_changed' });
    return;
  }
  const versionCheck = isStaleTransportConfigVersion(record, cmd);
  if (versionCheck.stale) {
    logger.debug(
      { sessionName, incomingVersion: versionCheck.incomingVersion, currentVersion: record.transportConfigVersion },
      'subsession.update_transport_config: stale configVersion — ignoring',
    );
    sendPinAck({ ok: false, error: 'stale_version' });
    return;
  }
  if (!('transportConfig' in cmd)) {
    logger.warn({ sessionName }, 'subsession.update_transport_config: missing transportConfig field — ignoring');
    sendPinAck({ ok: false, error: 'missing_transport_config' });
    return;
  }
  const rawNextTransportConfig = normalizeTransportConfigUpdate(cmd.transportConfig);
  const existingPending = getPendingSubSessionPinSync(sessionName);
  let effectivePending = existingPending;
  if (existingPending) {
    // Discard stale pending intent if the session name now points to a replaced instance.
    if (existingPending.instanceId && record.sessionInstanceId && existingPending.instanceId !== record.sessionInstanceId) {
      discardPendingSubSessionPinSync(sessionName);
      effectivePending = undefined;
    } else if (cmd.pinExplicit === true) {
      // Explicit Web PATCH { pinned } is an authoritative newer user mutation and supersedes older pending MCP sync.
      discardPendingSubSessionPinSync(sessionName);
      effectivePending = undefined;
    } else if (acknowledgeSubSessionPinSync(sessionName, echoOpId, record.sessionInstanceId, echoInstanceId)) {
      effectivePending = undefined;
    }
  }
  // When a newer local pin sync is still unconfirmed, merge sibling fields and
  // version from the incoming frame while preserving the pending local `pinned`
  // intent so an older/unrelated echo never reverts Pair exclusion.
  const nextTransportConfig = effectivePending
    ? patchTransportConfigPinned(rawNextTransportConfig, effectivePending.pinned)
    : rawNextTransportConfig;
  if (hasInvalidSessionSupervisionSnapshot(nextTransportConfig ?? null)) {
    logger.warn({ sessionName }, 'subsession.update_transport_config: invalid supervision snapshot — ignoring');
    sendPinAck({ ok: false, error: 'invalid_supervision_config' });
    return;
  }
  const nextSupervision = extractSessionSupervisionSnapshot(nextTransportConfig ?? null);
  if (isAutomaticSupervisionEnabled(nextSupervision)) {
    logger.warn({ sessionName }, 'subsession.update_transport_config: automatic supervision requires Brain session — ignoring');
    sendPinAck({ ok: false, error: 'brain_session_required' });
    return;
  }
  const nextRecord: SessionRecord = {
    ...record,
    transportConfig: nextTransportConfig,
    ...(versionCheck.incomingVersion !== undefined ? { transportConfigVersion: versionCheck.incomingVersion } : {}),
    updatedAt: Date.now(),
  };
  upsertSession(nextRecord);
  persistSessionRecord(nextRecord, sessionName);
  sendPinAck({
    ok: true,
    pinned: isSubSessionPinned({ transportConfig: nextTransportConfig }),
    transportConfig: nextTransportConfig ?? null,
  });
  supervisionAutomation.applySnapshotUpdate(sessionName, nextSupervision);
  invalidateTransportListModelsCache('subsession_transport_config_update');
  const id = sessionName.replace(/^deck_sub_/, '');
  try {
    await sendSubSessionSync(serverLink, id, { transportConfig: nextTransportConfig }, getSubSessionSyncOptions(sessionName));
  } catch {
    // not connected
  }
}

function supportsEffort(agentType: string | undefined): agentType is AgentType {
  return isClaudeCodeSdkAgentType(agentType)
    || agentType === 'codex-sdk'
    || agentType === 'copilot-sdk'
    || agentType === 'openclaw'
    || agentType === 'pi'
    || agentType === 'qwen';
}

/** Does this transport agent start a fresh conversation for `/clear`? */
export function supportsTransportClear(agentType: string | undefined): boolean {
  return isClaudeCodeSdkAgentType(agentType)
    || agentType === 'codex-sdk'
    || agentType === 'copilot-sdk'
    || agentType === 'cursor-headless'
    || agentType === 'opencode-sdk'
    || agentType === 'openclaw'
    || agentType === 'qwen'
    || agentType === 'kimi-sdk'
    || agentType === HERMES_AGENT_PROVIDER_ID
    || agentType === 'grok-sdk'
    || agentType === AGY_SDK_PROVIDER_ID
    || agentType === 'deepseek-harness'
    || agentType === 'pi'
    || isCodeBuddyProviderId(agentType)
    || isTraeCliProviderId(agentType)
    || isDoubaoCliProviderId(agentType);
}

// `/compact` is provider-dispatched, not daemon-synthesized. Provider adapters
// that expose a compact RPC translate the raw command at the SDK boundary;
// verified slash-command providers receive the literal command; unsupported
// providers fail visibly. The daemon's automatic materialization pipeline still
// records raw events into `context_event_archive`, so provenance is preserved
// independently of provider-side compaction.

export function supportsProcessClear(agentType: string | undefined): agentType is 'claude-code' | 'codex' | 'opencode' {
  return agentType === 'claude-code' || agentType === 'codex' || agentType === 'opencode';
}

function allocateSessionResetToken(sessionName: string): number {
  const token = ++nextSessionResetGeneration;
  sessionResetGenerations.set(sessionName, token);
  return token;
}

function assertSessionResetAdmitted(
  sessionName: string,
  expectedInstanceId?: string,
): void {
  const latest = getSession(sessionName);
  if (!latest) {
    throw new Error(`Session ${sessionName} no longer exists before reset`);
  }
  if (expectedInstanceId && latest.sessionInstanceId !== expectedInstanceId) {
    throw new Error(`Session ${sessionName} ownership changed before reset`);
  }
}

function admitAndAllocateSessionResetToken(
  sessionName: string,
  expectedInstanceId?: string,
  existingToken?: number,
): number {
  assertSessionResetAdmitted(sessionName, expectedInstanceId);
  if (existingToken !== undefined) {
    return existingToken;
  }
  return allocateSessionResetToken(sessionName);
}

function isSessionResetOwnerCurrent(
  sessionName: string,
  expectedInstanceId?: string,
  expectedToken?: number,
): boolean {
  if (expectedToken !== undefined && sessionResetGenerations.get(sessionName) !== expectedToken) {
    return false;
  }
  const currentRecord = getSession(sessionName);
  if (!currentRecord) {
    return false;
  }
  if (expectedInstanceId && currentRecord.sessionInstanceId !== expectedInstanceId) {
    return false;
  }
  return true;
}

async function finalizeConversationReset(
  sessionName: string,
  serverLink?: ServerLink,
  expectedInstanceId?: string,
  expectedResetToken?: number,
  options?: {
    noticeCode?: DaemonUserNoticeCode;
    noticeParams?: DaemonUserNoticeParams;
    noticeFallbackText?: string;
    emitIdle?: boolean;
    deferMetadataSync?: boolean;
  },
): Promise<boolean> {
  if (!isSessionResetOwnerCurrent(sessionName, expectedInstanceId, expectedResetToken)) {
    const actualRecord = getSession(sessionName);
    logger.warn({
      sessionName,
      expectedInstanceId,
      actualInstanceId: actualRecord?.sessionInstanceId,
      expectedResetToken,
      currentResetToken: sessionResetGenerations.get(sessionName),
    }, 'Skipping reset finalization after session owner changed, session deleted, or reset superseded');
    return false;
  }
  const resetRecord = getSession(sessionName)!;
  // Reset per-session memory injection history — fresh conversation should be
  // allowed to re-inject previously-shown memories again.
  clearRecentInjectionHistory(sessionName);
  clearSummarySyncHistory(sessionName);
  const model = resetRecord.activeModel ?? resetRecord.requestedModel;
  const contextWindow = resolveContextWindow(resetRecord.presetContextWindow, model, 1_000_000, {
    preferExplicit: resetRecord.presetContextWindow !== undefined,
  });
  const resetContextWindowSource = resetRecord.presetContextWindow !== undefined
    && contextWindow === resetRecord.presetContextWindow
    ? USAGE_CONTEXT_WINDOW_SOURCES.PRESET
    : undefined;
  timelineEmitter.emit(sessionName, 'usage.update', {
    inputTokens: 0,
    cacheTokens: 0,
    outputTokens: 0,
    ...(model ? { model } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(resetContextWindowSource ? { contextWindowSource: resetContextWindowSource } : {}),
  }, { source: 'daemon', confidence: 'high' });
  const noticeCode = options?.noticeCode ?? DAEMON_USER_NOTICE_CODE.CONVERSATION_STARTED;
  const noticeFallbackText = options?.noticeFallbackText ?? 'Started a fresh conversation';
  timelineEmitter.emit(sessionName, 'assistant.text', {
    ...attachDaemonUserNotice(noticeCode, noticeFallbackText, options?.noticeParams),
    streaming: false,
    memoryExcluded: true,
  }, { source: 'daemon', confidence: 'high' });
  if (options?.emitIdle !== false) {
    timelineEmitter.emit(sessionName, 'session.state', { state: 'idle' }, { source: 'daemon', confidence: 'high' });
  }
  if (serverLink && !options?.deferMetadataSync) {
    await syncSessionMetadataAfterChange(sessionName, serverLink);
  }
  return true;
}

function isSessionActiveBeforeHandoff(record: SessionRecord): boolean {
  const liveRecord = getSession(record.name);
  const isTransport = (liveRecord?.runtimeType ?? record.runtimeType) === 'transport'
    || (typeof record.agentType === 'string' && isTransportAgent(record.agentType));
  if (isTransport) {
    const runtime = getTransportRuntime(record.name);
    if (runtime) {
      if (runtime.sending) return true;
      if ((runtime.pendingCount ?? 0) > 0) return true;
      const status = typeof runtime.getStatus === 'function' ? runtime.getStatus() : undefined;
      if (isWorkingSessionState(status) || (typeof status === 'string' && TRANSPORT_IN_PROGRESS_STATUSES.has(status))) {
        return true;
      }
      if (typeof runtime.getDiagnosticSnapshot === 'function') {
        const diag = runtime.getDiagnosticSnapshot(Date.now(), { sampleBackgroundProgress: false });
        if (
          diag.sending
          || diag.activeDispatchCount > 0
          || diag.blockingWorkCount > 0
          || isWorkingSessionState(diag.status)
        ) {
          return true;
        }
        // Background tasks alone (blockingWorkCount === 0, status === 'idle')
        // must never treat an idle session as an active foreground turn.
        if (diag.status === 'idle') {
          return false;
        }
      }
      if (status === 'idle') {
        return false;
      }
    }
  }
  const states = [record.state, liveRecord?.state];
  return states.some((state) => isWorkingSessionState(state));
}

function hasLiveWorkAfterWatchdogHandoff(sessionName: string): boolean {
  if (getResendCount(sessionName) > 0) return true;
  const runtime = getTransportRuntime(sessionName);
  if (!runtime) return false;
  if (runtime.sending) return true;
  if ((runtime.pendingCount ?? 0) > 0) return true;
  if (typeof runtime.getDiagnosticSnapshot === 'function') {
    const diag = runtime.getDiagnosticSnapshot(Date.now(), { sampleBackgroundProgress: false });
    if (diag.sending || diag.activeDispatchCount > 0 || isWorkingSessionState(diag.status)) {
      return true;
    }
  }
  return false;
}

async function dispatchHandoffAutoContinuation(opts: {
  sessionName: string;
  expectedInstanceId?: string;
  expectedResetToken: number;
  expectedStopGeneration: number;
  serverLink?: ServerLink;
  forceContinueOnEmptyPack?: boolean;
  suppressIfLiveWork?: boolean;
  handoffNote?: string;
  queueTracker?: { capturedCount: number; drainedCount: number; tornDown: boolean };
}): Promise<WatchdogHandoffOutcome> {
  const {
    sessionName,
    expectedInstanceId,
    expectedResetToken,
    expectedStopGeneration,
    serverLink,
    forceContinueOnEmptyPack = false,
    suppressIfLiveWork = false,
    handoffNote,
    queueTracker,
  } = opts;
  const isStillValid = (): boolean => {
    if (!isSessionResetOwnerCurrent(sessionName, expectedInstanceId, expectedResetToken)) return false;
    if ((sessionHandoffStopGenerations.get(sessionName) ?? 0) !== expectedStopGeneration) return false;
    const current = getSession(sessionName);
    if (!current || current.state === 'stopped') return false;
    return true;
  };
  const settleTerminalStateIfOwnerCurrent = (): void => {
    if (!isSessionResetOwnerCurrent(sessionName, expectedInstanceId, expectedResetToken)) return;
    const terminalState = getSession(sessionName)?.state === 'stopped' ? 'stopped' : 'idle';
    timelineEmitter.emit(sessionName, 'session.state', { state: terminalState }, { source: 'daemon', confidence: 'high' });
  };
  const hasSuppressedLiveWork = (): boolean => (
    suppressIfLiveWork && ((queueTracker?.drainedCount ?? 0) > 0 || hasLiveWorkAfterWatchdogHandoff(sessionName))
  );
  if (!isStillValid()) {
    settleTerminalStateIfOwnerCurrent();
    return { status: 'aborted' };
  }
  const liveRecord = getSession(sessionName)!;
  const isTransport = liveRecord.runtimeType === 'transport'
    || (typeof liveRecord.agentType === 'string' && isTransportAgent(liveRecord.agentType));
  const continueCommandId = `handoff-continue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    let packMissing = false;
    const waitForBuild = getSessionManagerOptional('waitForPendingHandoffBuild');
    if (typeof waitForBuild === 'function') {
      try {
        const handoffBuild = await waitForBuild(sessionName);
        if (!isStillValid()) {
          settleTerminalStateIfOwnerCurrent();
          return { status: 'aborted' };
        }
        if (hasSuppressedLiveWork()) {
          return { status: 'completed' };
        }
        if (handoffBuild.tracked && !handoffBuild.pack) {
          if (!forceContinueOnEmptyPack) {
            logger.warn({ sessionName }, 'Active /handoff pack build yielded no context; settling session idle without auto-continuation');
            settleTerminalStateIfOwnerCurrent();
            return { status: 'completed' };
          }
          packMissing = true;
          logger.warn({ sessionName }, 'Watchdog /handoff pack build yielded no context; forcing auto-continuation');
        }
      } catch (err) {
        if (!forceContinueOnEmptyPack) throw err;
        if (!isStillValid()) {
          settleTerminalStateIfOwnerCurrent();
          return { status: 'aborted' };
        }
        if (hasSuppressedLiveWork()) {
          return { status: 'completed' };
        }
        packMissing = true;
        logger.warn({ sessionName, err }, 'Watchdog /handoff pack build failed; forcing auto-continuation');
      }
    }
    if (!isStillValid()) {
      settleTerminalStateIfOwnerCurrent();
      return { status: 'aborted' };
    }
    if (hasSuppressedLiveWork()) {
      return { status: 'completed' };
    }
    const trimmedHandoffNote = handoffNote?.trim();
    const baseContinuePrompt = packMissing ? HANDOFF_FALLBACK_AUTO_CONTINUE_PROMPT : HANDOFF_AUTO_CONTINUE_PROMPT;
    const continuePrompt = packMissing && trimmedHandoffNote
      ? `${baseContinuePrompt}\n\n${trimmedHandoffNote}`
      : baseContinuePrompt;
    if (isTransport) {
      const runtime = getTransportRuntime(sessionName);
      if (!runtime) {
        logger.warn({ sessionName }, 'Transport runtime unavailable after handoff; requesting post-teardown relaunch recovery');
        return {
          status: 'failed_post_teardown',
          error: new Error(`Transport runtime unavailable after handoff for ${sessionName}`),
          resetToken: expectedResetToken,
        };
      }
      timelineEmitter.emit(
        sessionName,
        'user.message',
        {
          text: continuePrompt,
          clientMessageId: continueCommandId,
          allowDuplicate: true,
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
        },
        { source: 'daemon', confidence: 'high', eventId: `transport-user:${continueCommandId}` },
      );
      const sendResult = runtime.send(continuePrompt, continueCommandId, undefined, undefined, {
        queuePlacement: 'front',
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      });
      if (sendResult !== 'sent' && sendResult !== 'queued') {
        throw new Error(`Transport continuation send rejected: ${String(sendResult)}`);
      }
      return { status: 'completed' };
    } else {
      const waitForInjection = getSessionManagerOptional('waitForPendingProcessHandoffInjection');
      if (typeof waitForInjection === 'function') {
        await waitForInjection(sessionName);
      }
      if (!isStillValid()) {
        settleTerminalStateIfOwnerCurrent();
        return { status: 'aborted' };
      }
      if (hasSuppressedLiveWork()) {
        return { status: 'completed' };
      }
      const outcome = await sendProcessSessionMessageForAutomation(sessionName, continuePrompt, {
        commandId: continueCommandId,
        ackAlreadySent: true,
        verbatim: true,
        suppressTimeline: true,
        consumePendingHandoff: !packMissing,
        requirePendingHandoff: !packMissing,
        userMessageMetadata: {
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
        },
        beforeTyping: () => isStillValid(),
        onTyped: () => {
          timelineEmitter.emit(sessionName, 'user.message', {
            text: continuePrompt,
            commandId: continueCommandId,
            allowDuplicate: true,
            [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
          });
        },
      });
      if (outcome === 'aborted') {
        settleTerminalStateIfOwnerCurrent();
        return { status: 'aborted' };
      }
      return { status: 'completed' };
    }
  } catch (err) {
    logger.warn({ sessionName, err }, 'Auto-continuation after active /handoff failed; settling session idle');
    settleTerminalStateIfOwnerCurrent();
    const liveRuntime = isTransport ? getTransportRuntime(sessionName) : undefined;
    if (isTransport && !liveRuntime) {
      return { status: 'failed_post_teardown', error: err, resetToken: expectedResetToken };
    }
    const targetRuntimeEpoch = getSession(sessionName)?.runtimeEpoch;
    return {
      status: 'continuation_failed',
      error: err,
      resetToken: expectedResetToken,
      ...(targetRuntimeEpoch !== undefined ? { targetRuntimeEpoch } : {}),
      ...(liveRuntime ? { targetRuntime: liveRuntime } : {}),
    };
  } finally {
    if (serverLink && isSessionResetOwnerCurrent(sessionName, expectedInstanceId, expectedResetToken)) {
      await syncSessionMetadataAfterChange(sessionName, serverLink);
    }
  }
}

async function executeDaemonResetCommand(opts: {
  sessionName: string;
  serverLink: ServerLink;
  effectiveId: string;
  isLegacy: boolean;
  label: string;
  expectedInstanceId?: string;
  run: (resetToken: number) => Promise<void>;
  formatError: (err: unknown) => string;
}): Promise<void> {
  const { sessionName, serverLink, effectiveId, isLegacy, label, expectedInstanceId, run, formatError } = opts;
  let resetToken: number;
  try {
    resetToken = admitAndAllocateSessionResetToken(sessionName, expectedInstanceId);
  } catch (err) {
    const errMsg = formatError(err);
    logger.warn({ sessionName, effectiveId, expectedInstanceId, errMsg }, `${label} rejected at admission without modifying current owner`);
    timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
    emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
    return;
  }
  // Emit receipt ack + starting progress immediately before teardown/relaunch
  // (and before any queued prior relaunch wait) so the UI never hangs silently.
  const clearStatus = isLegacy ? 'accepted_legacy' : 'accepted';
  timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: clearStatus });
  emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: clearStatus });
  timelineEmitter.emit(sessionName, 'session.state', { state: 'starting' }, { source: 'daemon', confidence: 'high' });
  try {
    await run(resetToken);
  } catch (err) {
    const errMsg = formatError(err);
    logger.error({ sessionName, err }, `${label} failed`);
    if (isSessionResetOwnerCurrent(sessionName, expectedInstanceId, resetToken)) {
      timelineEmitter.emit(sessionName, 'assistant.text', { ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.CONVERSATION_CLEAR_FAILED, `⚠️ Clear failed: ${errMsg}`, { detail: errMsg }), streaming: false, memoryExcluded: true }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(sessionName, 'session.state', { state: 'idle', error: errMsg }, { source: 'daemon', confidence: 'high' });
    } else {
      logger.warn({
        sessionName,
        effectiveId,
        expectedInstanceId,
        actualInstanceId: getSession(sessionName)?.sessionInstanceId,
        resetToken,
        currentResetToken: sessionResetGenerations.get(sessionName),
      }, 'Skipping session-level reset failure notice/state after owner changed, session deleted, or reset superseded');
    }
    timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
    emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
  }
}

/**
 * `/clear` for a transport session: a fresh provider conversation. Shared by the
 * browser send path and daemon-side delivery (agent sends, cron, supervision),
 * which used to hand "/clear" to the model as ordinary text -- the context was
 * never cleared (seen live: a Codex session kept its 214k-token context).
 * `serverLink` only pushes the refreshed session list to browsers now; without
 * it the change still persists and reaches them through the normal sync.
 */
export async function clearTransportConversation(
  record: SessionRecord,
  serverLink?: ServerLink,
  resetToken?: number,
): Promise<void> {
  const sessionName = record.name;
  const token = admitAndAllocateSessionResetToken(sessionName, record.sessionInstanceId, resetToken);
  let preClearedCount = 0;
  await runSerializedSessionReset(sessionName, record, async (currentRecord) => {
    // Drop only the old in-memory offline buffer and terminal failed rows;
    // preserve durable `queued` / `handoff_inflight` rows, private material,
    // and dedup tombstones across the fresh relaunch.
    const preCleared = clearResendBufferForConversationClear(sessionName);
    preClearedCount = preCleared?.clearedCount ?? 0;
    await relaunchFreshTransportConversation(currentRecord);
  }, token);
  let emitIdle = true;
  if (isSessionResetOwnerCurrent(sessionName, record.sessionInstanceId, token)) {
    const runtime = getTransportRuntime(sessionName);
    try {
      const plan = planClearedTransportQueueBroadcast(sessionName, runtime, preClearedCount);
      emitIdle = plan.emitIdle;
      if (plan.shouldEmit) {
        timelineEmitter.emit(sessionName, 'session.state', {
          state: plan.liveState,
          ...transportQueueSnapshotToPayload(plan.snapshot),
        }, { source: 'daemon', confidence: 'high' });
      }
    } catch (err) {
      emitIdle = resolveQueueLiveSessionState(sessionName, runtime, { pendingMessageEntries: [] }, {
        fallbackToStoredRunning: false,
      }) === 'idle';
      logger.warn({ err, sessionName }, 'failed to clear terminal transport queue rows on /clear');
    }
  }
  await finalizeConversationReset(sessionName, serverLink, record.sessionInstanceId, token, { emitIdle });
}

export type WatchdogHandoffOutcome =
  | { status: 'completed' }
  | { status: 'aborted' }
  | { status: 'failed_pre_teardown'; error: unknown; resetToken?: number }
  | { status: 'failed_post_teardown'; error: unknown; resetToken?: number }
  | {
      status: 'continuation_failed';
      error: unknown;
      resetToken?: number;
      targetRuntimeEpoch?: string;
      targetRuntime?: object;
    };

export interface HandoffSessionConversationOptions {
  /** Force automatic continuation after handoff even if the session settled idle before relaunch or the handoff pack build yielded empty/failed. */
  forceAutoContinue?: boolean;
  /** Preserve unacknowledged active appends, pending runtime messages, and existing resend entries across the fresh relaunch instead of calling clearResend(). */
  preservePendingMessages?: boolean;
  /** Provider cancel origin forwarded to runtime.kill() before ending the old session. */
  cancelOrigin?: ProviderCancelOrigin;
  /** Optional notice override (e.g. watchdog handoff recovery). */
  noticeCode?: DaemonUserNoticeCode;
  noticeParams?: DaemonUserNoticeParams;
  noticeFallbackText?: string;
  /** Optional redacted recovery note appended to watchdog-triggered handoff packs. */
  handoffNote?: string;
  /** Optional structured outcome callback for watchdog callers. When supplied, failures are reported here instead of thrown. */
  onOutcome?: (outcome: WatchdogHandoffOutcome) => void;
}

/**
 * `/handoff` for transport and process sessions: reset the provider
 * conversation (`fresh: true`) like `/clear` while attaching a bounded handoff
 * pack from the prior conversation for continuity on the next turn.
 */
export async function handoffSessionConversation(
  record: SessionRecord,
  serverLink?: ServerLink,
  resetToken?: number,
  options?: HandoffSessionConversationOptions,
): Promise<void> {
  if (isIncognitoSession(record)) {
    throw new Error('Incognito sessions do not support cross-vendor handoff.');
  }
  const sessionName = record.name;
  const expectedInstanceId = record.sessionInstanceId;
  const stopGeneration = getSessionHandoffStopGeneration(sessionName);
  let token: number;
  try {
    token = admitAndAllocateSessionResetToken(sessionName, expectedInstanceId, resetToken);
  } catch (err) {
    if (options?.onOutcome) {
      const ownerChangedOrStopped = !isSessionResetOwnerCurrent(sessionName, expectedInstanceId)
        || getSession(sessionName)?.state === 'stopped'
        || getSessionHandoffStopGeneration(sessionName) !== stopGeneration;
      options.onOutcome(ownerChangedOrStopped ? { status: 'aborted' } : { status: 'failed_pre_teardown', error: err });
      return;
    }
    throw err;
  }
  const wasBusy = isSessionActiveBeforeHandoff(record);
  const forceAutoContinue = options?.forceAutoContinue === true;
  const preservePendingMessages = options?.preservePendingMessages === true;
  const queueTracker = { capturedCount: 0, drainedCount: 0, tornDown: false };
  const isStoppedOrSuperseded = (): boolean => (
    getSessionHandoffStopGeneration(sessionName) !== stopGeneration
    || !isSessionResetOwnerCurrent(sessionName, expectedInstanceId, token)
    || getSession(sessionName)?.state === 'stopped'
  );
  try {
    await runSerializedSessionReset(sessionName, record, async (currentRecord) => {
      if (preservePendingMessages) {
        const oldRuntime = getTransportRuntime(sessionName);
        if (oldRuntime) {
          const replayedEntries = oldRuntime.requeueUnacknowledgedActiveAppendsFront?.() ?? [];
          const preservation = preserveTransportRuntimeQueuesToResend(sessionName, oldRuntime, {
            includeActive: false,
            extraEntries: replayedEntries,
            preserveExistingOnFull: true,
          });
          if (preservation.rejectedCount > 0 || preservation.evictedCount > 0) {
            throw new Error(
              `Queue preservation incomplete for ${sessionName} (rejected=${preservation.rejectedCount}, evicted=${preservation.evictedCount})`,
            );
          }
          queueTracker.capturedCount += preservation.preservedCount;
        }
      } else {
        clearResend(sessionName);
        clearProcessAutomationQueue(sessionName, 'conversation_reset');
      }
      const trimmedHandoffNote = options?.handoffNote?.trim();
      const relaunchOptions = (preservePendingMessages || options?.cancelOrigin || trimmedHandoffNote)
        ? {
            ...(preservePendingMessages
              ? {
                  preserveTransportQueue: true,
                  preserveLiveQueueAtTeardown: true,
                  preserveQueueTracker: queueTracker,
                }
              : {}),
            ...(options?.cancelOrigin ? { cancelOrigin: options.cancelOrigin } : {}),
            ...(trimmedHandoffNote ? { handoffNote: trimmedHandoffNote } : {}),
          }
        : undefined;
      const runWithDeferred = getSessionManagerOptional('runWithDeferredProcessHandoffDelivery');
      if (typeof runWithDeferred === 'function') {
        await runWithDeferred(sessionName, async () => {
          if (relaunchOptions) {
            await relaunchSessionWithSettings(currentRecord, { fresh: true, handoff: true }, relaunchOptions);
          } else {
            await relaunchSessionWithSettings(currentRecord, { fresh: true, handoff: true });
          }
        });
      } else if (relaunchOptions) {
        await relaunchSessionWithSettings(currentRecord, { fresh: true, handoff: true }, relaunchOptions);
      } else {
        await relaunchSessionWithSettings(currentRecord, { fresh: true, handoff: true });
      }
    }, token);
  } catch (err) {
    if (isStoppedOrSuperseded()) {
      if (isSessionResetOwnerCurrent(sessionName, expectedInstanceId, token)) {
        const terminalState = getSession(sessionName)?.state === 'stopped' ? 'stopped' : 'idle';
        timelineEmitter.emit(sessionName, 'session.state', { state: terminalState }, { source: 'daemon', confidence: 'high' });
        if (serverLink) {
          await syncSessionMetadataAfterChange(sessionName, serverLink);
        }
      }
      if (options?.onOutcome) {
        options.onOutcome({ status: 'aborted' });
        return;
      }
      throw err;
    }
    if (options?.onOutcome) {
      options.onOutcome({
        status: queueTracker.tornDown ? 'failed_post_teardown' : 'failed_pre_teardown',
        error: err,
        resetToken: token,
      });
      return;
    }
    throw err;
  }
  const stoppedDuringRelaunch = isStoppedOrSuperseded();
  if (stoppedDuringRelaunch) {
    if (isSessionResetOwnerCurrent(sessionName, expectedInstanceId, token)) {
      const terminalState = getSession(sessionName)?.state === 'stopped' ? 'stopped' : 'idle';
      timelineEmitter.emit(sessionName, 'session.state', { state: terminalState }, { source: 'daemon', confidence: 'high' });
      if (serverLink) {
        await syncSessionMetadataAfterChange(sessionName, serverLink);
      }
    }
    options?.onOutcome?.({ status: 'aborted' });
    return;
  }
  const hasPreservedWork = preservePendingMessages
    && (queueTracker.drainedCount > 0 || hasLiveWorkAfterWatchdogHandoff(sessionName));
  const shouldAutoContinue = (forceAutoContinue || wasBusy) && !hasPreservedWork;
  const finalized = await finalizeConversationReset(sessionName, serverLink, expectedInstanceId, token, {
    noticeCode: options?.noticeCode ?? DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED,
    ...(options?.noticeParams ? { noticeParams: options.noticeParams } : {}),
    noticeFallbackText: options?.noticeFallbackText ?? 'New conversation handed off.',
    emitIdle: !shouldAutoContinue && !hasPreservedWork,
    deferMetadataSync: shouldAutoContinue,
  });
  if (!finalized) {
    options?.onOutcome?.({ status: 'aborted' });
    return;
  }
  if (!shouldAutoContinue) {
    options?.onOutcome?.({ status: 'completed' });
    return;
  }
  const continuationOutcome = await dispatchHandoffAutoContinuation({
    sessionName,
    expectedInstanceId,
    expectedResetToken: token,
    expectedStopGeneration: stopGeneration,
    serverLink,
    ...(forceAutoContinue ? { forceContinueOnEmptyPack: true } : {}),
    ...(preservePendingMessages ? { suppressIfLiveWork: true, queueTracker } : {}),
    ...(options?.handoffNote?.trim() ? { handoffNote: options.handoffNote.trim() } : {}),
  });
  options?.onOutcome?.(continuationOutcome);
}

async function clearProcessConversation(
  record: SessionRecord,
  serverLink?: ServerLink,
  resetToken?: number,
): Promise<void> {
  const sessionName = record.name;
  const token = admitAndAllocateSessionResetToken(sessionName, record.sessionInstanceId, resetToken);
  await runSerializedSessionReset(sessionName, record, async (currentRecord) => {
    clearResend(sessionName);
    clearProcessAutomationQueue(sessionName, 'cleared');
    await relaunchSessionWithSettings(currentRecord, { fresh: true });
  }, token);
  await finalizeConversationReset(sessionName, serverLink, record.sessionInstanceId, token);
}

async function relaunchFreshTransportConversation(record: SessionRecord): Promise<void> {
  const existedAtStart = Boolean(getSession(record.name));
  // Explicit /clear must preserve durable `queued` and `handoff_inflight` rows
  // (ordinary and collab) across runtime teardown using the same synchronous
  // preservation path as handoff, rather than letting kill() reset the store.
  await stopTransportRuntimeSession(record.name, {
    preserveTransportQueue: true,
    preserveLiveQueueAtTeardown: true,
  });
  const latest = getSession(record.name);
  if (existedAtStart && !latest) {
    throw new Error(`Session ${record.name} deleted during relaunch`);
  }
  if (latest && record.sessionInstanceId && latest.sessionInstanceId !== record.sessionInstanceId) {
    throw new Error(`Session ${record.name} ownership changed during relaunch`);
  }
  await launchTransportSession({
    name: record.name,
    projectName: record.projectName,
    role: record.role,
    agentType: record.agentType as AgentType,
    projectDir: record.projectDir,
    label: record.label,
    description: record.description,
    requestedModel: record.requestedModel,
    effort: record.effort,
    transportConfig: record.transportConfig,
    ccPreset: CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(record.agentType) ? record.ccPreset : undefined,
    ...(isClaudeCodeSdkAgentType(record.agentType) ? { ccSessionId: randomUUID() } : {}),
    ...(record.agentType === 'openclaw' && record.providerSessionId ? { bindExistingKey: record.providerSessionId } : {}),
    ...(record.parentSession ? { parentSession: record.parentSession } : {}),
    ...(record.userCreated ? { userCreated: true } : {}),
    ...(isIncognitoSession(record) ? { incognito: true } : {}),
    fresh: true,
  });
}

/**
 * Resume an existing transport session after the runtime lost its provider
 * session id (observed when a cancel or mid-init error left the runtime stuck
 * with `providerSessionId === null`). Unlike `relaunchFreshTransportConversation`
 * this does NOT pass `fresh: true` — conversation continuity is preserved via
 * the persisted resume id (`ccSessionId` / `codexSessionId` / `providerResumeId`
 * / `providerSessionId`), which `launchTransportSession` threads back through
 * to the provider's resume path.
 *
 * On success, `launchTransportSession` will drain the transport resend queue
 * for the same session name (see `session-manager.ts`), so any message that
 * the caller enqueued right before invoking this helper is auto-delivered.
 */
function isSameLogicalSessionInstance(
  liveRecord: SessionRecord | undefined | null,
  expectedInstanceId: string | undefined,
  expectedCreatedAt: number | undefined,
): liveRecord is SessionRecord {
  if (!liveRecord) return false;
  if (expectedInstanceId) {
    return liveRecord.sessionInstanceId?.trim() === expectedInstanceId;
  }
  return !liveRecord.sessionInstanceId && liveRecord.createdAt === expectedCreatedAt;
}

async function resumeTransportRuntimeAfterLoss(
  record: SessionRecord,
  expectedOwner?: { expectedInstanceId?: string; expectedCreatedAt?: number; skipAutoHandoff?: boolean },
): Promise<void> {
  if (isIncognitoSession(record)) {
    throw new Error('Incognito conversation ended; start a new session instead of resuming history.');
  }
  const expectedInstanceId = expectedOwner?.expectedInstanceId ?? record.sessionInstanceId?.trim();
  const expectedCreatedAt = expectedOwner?.expectedCreatedAt ?? record.createdAt;
  const preStopRecord = getSession(record.name);
  if (!isSameLogicalSessionInstance(preStopRecord, expectedInstanceId, expectedCreatedAt)) {
    throw new Error(`Session ${record.name} ownership changed before resume`);
  }
  const runtime = getTransportRuntime(record.name);
  let preservedQueue = false;
  if (runtime) {
    const preservation = preserveTransportRuntimeQueuesToResend(record.name, runtime);
    preservedQueue = preservation.preservedCount > 0;
    if (preservedQueue) {
      logger.info(
        { sessionName: record.name, ...preservation },
        'preserved transport runtime queues before provider-session loss resume',
      );
    }
  }
  await (preservedQueue
    ? stopTransportRuntimeSession(record.name, { preserveTransportQueue: true })
    : stopTransportRuntimeSession(record.name)).catch(() => {});
  const latest = getSession(record.name);
  if (!isSameLogicalSessionInstance(latest, expectedInstanceId, expectedCreatedAt)) {
    throw new Error(`Session ${record.name} ownership changed during resume`);
  }
  if (isUnrecoverableAgySession({ ...latest, hasLiveRuntime: false }) && !isIncognitoSession(latest)) {
    const sm = await import('../agent/session-manager.js');
    if (typeof sm.ensureTransportRuntimeAvailableWithOutcome === 'function') {
      const result = await sm.ensureTransportRuntimeAvailableWithOutcome(latest.name, {
        bypassBackoff: true,
        expectedSessionInstanceId: expectedInstanceId,
        expectedCreatedAt,
        skipAutoHandoff: expectedOwner?.skipAutoHandoff,
      });
      const afterRecord = getSession(latest.name);
      if (!isSameLogicalSessionInstance(afterRecord, expectedInstanceId, expectedCreatedAt)) {
        throw new Error(`Session ${latest.name} ownership changed during recovery`);
      }
      if (result.runtime?.providerSessionId || getTransportRuntime(latest.name)?.providerSessionId) {
        return;
      }
      if (result.autoHandoffError) {
        const handoffErr = result.autoHandoffError instanceof Error
          ? result.autoHandoffError
          : new Error(String(result.autoHandoffError));
        throw Object.assign(handoffErr, { agyResumeUnavailable: true });
      }
      // Transient restore failure or aborted/skipped auto-handoff (e.g. STOP cleared pending input):
      // return quietly so queued messages remain intact without emitting AGY_RESUME_UNAVAILABLE.
      return;
    }
    if (typeof sm.ensureTransportRuntimeAvailable === 'function') {
      await sm.ensureTransportRuntimeAvailable(latest.name, {
        bypassBackoff: true,
        expectedSessionInstanceId: expectedInstanceId,
        expectedCreatedAt,
        skipAutoHandoff: expectedOwner?.skipAutoHandoff,
        rethrowOnAutoHandoffFailure: true,
      });
      return;
    }
    if (!expectedOwner?.skipAutoHandoff) {
      await relaunchSessionWithSettings(latest, { fresh: true, handoff: true });
    }
    return;
  }
  // Resume opts (provider resume ids threaded back) are built by the shared
  // session-manager helper — also used by ensureTransportRuntimeForPendingResend.
  await launchTransportSession(buildTransportResumeLaunchOpts(latest));
}

function getSupportedEffortLevels(agentType: string | undefined): readonly TransportEffortLevel[] {
  return isClaudeCodeSdkAgentType(agentType)
    ? CLAUDE_SDK_EFFORT_LEVELS
    : agentType === 'codex-sdk'
      ? CODEX_SDK_EFFORT_LEVELS
      : agentType === 'copilot-sdk'
        ? COPILOT_SDK_EFFORT_LEVELS
        : agentType === 'qwen'
          ? QWEN_EFFORT_LEVELS
          : agentType === 'openclaw'
            ? OPENCLAW_THINKING_LEVELS
            : agentType === 'pi'
              ? PI_EFFORT_LEVELS
              : agentType === 'muse-code-sdk'
                ? MUSE_SDK_EFFORT_LEVELS
                : agentType === 'opencode-sdk'
                  ? OPENCODE_SDK_EFFORT_LEVELS
                  : [];
}

async function resolveSupportedEffortLevels(
  record: SessionRecord,
  agentType: string,
): Promise<readonly TransportEffortLevel[]> {
  const fallback = getSupportedEffortLevels(agentType);
  if (agentType !== 'codex-sdk' && agentType !== 'opencode-sdk') return fallback;
  try {
    const provider = getProvider(agentType);
    const catalog = await provider?.listModels?.(false);
    const modelId = record.activeModel?.trim() || record.requestedModel?.trim();
    const model = modelId ? catalog?.models.find((entry) => entry.id === modelId) : undefined;
    if (model?.supportedEffortLevels?.length) return model.supportedEffortLevels;
    // Idle sessions may not have a provider instance yet. Reuse the daemon's
    // passive app-server catalog rather than silently falling back to a stale
    // global list when model/list metadata is already cached on disk.
    if (!model && modelId) {
      const runtimeConfig = await getCodexRuntimeConfig({ probe: false }).catch(() => undefined);
      const cachedModel = runtimeConfig?.models?.find((entry) => entry.id === modelId);
      if (cachedModel?.supportedEffortLevels?.length) return cachedModel.supportedEffortLevels;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function isSameModelControlInstance(
  current: SessionRecord | null | undefined,
  captured: SessionRecord,
): current is SessionRecord {
  if (!current || current.agentType !== captured.agentType) return false;
  return captured.sessionInstanceId
    ? current.sessionInstanceId === captured.sessionInstanceId
    : !current.sessionInstanceId && current.createdAt === captured.createdAt;
}

async function applyTransportEffortSwitch(
  record: SessionRecord,
  transportRuntime: TransportSessionRuntime | undefined,
  requested: string,
  serverLink?: ServerLink,
): Promise<SessionThinkingSwitchResult> {
  const capturedRecord = record;
  const sessionName = record.name;
  const agentType = record.agentType ?? '';
  const allowed = await resolveSupportedEffortLevels(record, agentType);
  const currentRecord = getSession(sessionName);
  if (!isSameModelControlInstance(currentRecord, capturedRecord)) {
    return {
      ok: false,
      sessionName,
      code: SESSION_MODEL_CONTROL_ERROR.SESSION_CHANGED,
      error: 'Session changed while switching thinking level; retry against the current session',
    };
  }
  record = currentRecord;
  transportRuntime = getTransportRuntime(sessionName) ?? transportRuntime;
  if (!allowed.length) {
    return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.THINKING_UNSUPPORTED, error: `Thinking control is not available for ${agentType || 'this session'}` };
  }
  if (!isTransportEffortLevel(requested) || !allowed.includes(requested)) {
    const supported = allowed.join(', ');
    timelineEmitter.emit(sessionName, 'assistant.text', {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_UNSUPPORTED,
        `⚠️ Unsupported thinking level: ${requested}. Supported: ${supported}`,
        { level: requested, supported, detail: `Supported: ${supported}` },
      ),
      streaming: false,
      automation: true,
      memoryExcluded: true,
    }, { source: 'daemon', confidence: 'high' });
    return {
      ok: false,
      sessionName,
      code: SESSION_MODEL_CONTROL_ERROR.UNKNOWN_THINKING_LEVEL,
      error: `Unsupported thinking level: ${requested}. Supported: ${supported}`,
      availableThinkingLevels: [...allowed],
    };
  }
  const previousThinking = record.effort;
  transportRuntime?.setEffort(requested);
  const nextRecord = { ...record, effort: requested, updatedAt: Date.now() };
  upsertSession(nextRecord);
  persistSessionRecord(nextRecord, sessionName);
  if (serverLink) {
    await syncSessionMetadataAfterChange(sessionName, serverLink);
  }
  timelineEmitter.emit(sessionName, 'assistant.text', {
    ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_SWITCHED, `Switched thinking level to ${requested}`, { level: requested }),
    streaming: false,
    automation: true,
    memoryExcluded: true,
  }, { source: 'daemon', confidence: 'high' });
  return {
    ok: true,
    sessionName,
    agentType,
    thinking: requested,
    ...(previousThinking ? { previousThinking } : {}),
    applied: transportRuntime ? SESSION_MODEL_APPLIED.LIVE : SESSION_MODEL_APPLIED.NEXT_START,
  };
}

function getDefaultThinkingLevel(agentType: string | undefined): TransportEffortLevel | undefined {
  return supportsEffort(agentType) ? DEFAULT_TRANSPORT_EFFORT : undefined;
}

async function syncSubSessionIfNeeded(sessionName: string, serverLink: ServerLink): Promise<void> {
  if (!sessionName.startsWith('deck_sub_')) return;
  const subId = sessionName.slice('deck_sub_'.length);
  try { await sendSubSessionSync(serverLink, subId, undefined, getSubSessionSyncOptions(sessionName)); } catch { /* ignore */ }
}

/** Refresh server metadata after a model/effort/reset change without blocking on main-list quota probes. */
async function syncSessionMetadataAfterChange(sessionName: string, serverLink: ServerLink): Promise<void> {
  void handleGetSessions(serverLink).catch(() => {});
  await syncSubSessionIfNeeded(sessionName, serverLink);
}

/** Push converged session model projection over the active daemon ServerLink. */
export async function pushSessionModelProjection(serverLink: ServerLink, sessionName: string): Promise<void> {
  if (sessionName.startsWith('deck_sub_')) {
    await syncSubSessionIfNeeded(sessionName, serverLink);
    return;
  }
  await handleGetSessions(serverLink).catch(() => {});
}

function getSubSessionSyncOptions(_sessionName: string): undefined {
  return undefined;
}

function buildTransportQueueSessionStatePayload(
  sessionName: string,
  state: string,
  source = 'command_handler',
): Record<string, unknown> {
  return {
    state,
    ...buildTransportQueueSnapshotPayload(sessionName, source),
  };
}

/**
 * For sandboxed agents (Gemini, Codex): copy files from ~/.imcodes/ to
 * the session's project .imc/refs/ so the agent can access them.
 * Rewrites @paths and `#N:(path)` attachment references in the message text.
 * Auto-deletes copies after 30 min and persists cleanup metadata in
 * ~/.imcodes/temp-files.json.
 */
async function rewritePathsForSandbox(sessionName: string, text: string): Promise<string> {
  const record = getSession(sessionName);
  const projectDir = record?.projectDir;
  if (!projectDir) return text;

  const imcodesDir = imcodesStateDir();
  const escapedImcodesDir = imcodesDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const legacyAtPathRegex = new RegExp(`@(${escapedImcodesDir}[/\\\\][^\\s)]+)`, 'g');
  const taggedPathRegex = new RegExp(`#\\d+:\\((${escapedImcodesDir}[/\\\\][^)]+)\\)`, 'g');

  let result = text;
  const paths = new Set<string>();
  for (const match of text.matchAll(legacyAtPathRegex)) {
    if (match[1]) paths.add(match[1]);
  }
  for (const match of text.matchAll(taggedPathRegex)) {
    if (match[1]) paths.add(match[1]);
  }
  if (paths.size === 0) return text;

  const refsDir = await ensureImcDir(projectDir, 'refs');

  for (const srcPath of paths) {
    const filename = nodePath.basename(srcPath);
    // Unique prefix prevents collision when multiple sessions copy the same file concurrently
    const uniqueName = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${filename}`;
    const destPath = nodePath.join(refsDir, uniqueName);
    try {
      await copyFile(srcPath, destPath);
      const now = Date.now();
      await registerTempFile({
        path: destPath,
        createdAt: now,
        expiresAt: now + (30 * 60_000),
        reason: 'sandbox-ref-copy',
      });
      result = result.replaceAll(`@${srcPath}`, `@${destPath}`);
      result = result.replaceAll(`(${srcPath})`, `(${destPath})`);
      // Auto-delete after 30 minutes
      const cleanupTimer = setTimeout(async () => {
        try { const { unlink } = await import('node:fs/promises'); await unlink(destPath); } catch { /* already deleted */ }
        try { await removeTrackedTempFile(destPath); } catch { /* ignore */ }
      }, 30 * 60_000);
      cleanupTimer.unref?.();
    } catch (err) {
      logger.warn({ src: srcPath, dest: destPath, err }, 'Failed to copy file for sandboxed agent');
    }
  }

  return result;
}
function describeTransportSendError(err: unknown): string {
  if (err && typeof err === 'object') {
    const record = err as { message?: unknown };
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function trackPendingSessionRelaunch(sessionName: string, pending: Promise<void>): Promise<void> {
  pendingSessionRelaunches.set(sessionName, pending);
  void pending.then(() => {
    if (pendingSessionRelaunches.get(sessionName) === pending) pendingSessionRelaunches.delete(sessionName);
  }, () => {
    if (pendingSessionRelaunches.get(sessionName) === pending) pendingSessionRelaunches.delete(sessionName);
  });
  return pending;
}

function runExclusiveSessionRelaunch(sessionName: string, factory: () => Promise<void>): Promise<void> {
  const pending = pendingSessionRelaunches.get(sessionName);
  if (pending) return pending;
  return trackPendingSessionRelaunch(sessionName, factory());
}

async function runSerializedSessionReset(
  sessionName: string,
  expectedRecord: SessionRecord,
  factory: (currentRecord: SessionRecord) => Promise<void>,
  expectedResetToken?: number,
): Promise<void> {
  while (pendingSessionRelaunches.has(sessionName)) {
    await waitForPendingSessionRelaunch(sessionName);
  }
  if (!isSessionResetOwnerCurrent(sessionName, expectedRecord.sessionInstanceId, expectedResetToken)) {
    const latest = getSession(sessionName);
    if (expectedResetToken !== undefined && sessionResetGenerations.get(sessionName) !== expectedResetToken) {
      throw new Error(`Session ${sessionName} reset superseded by newer reset`);
    }
    if (!latest) {
      throw new Error(`Session ${sessionName} no longer exists before reset`);
    }
    throw new Error(`Session ${sessionName} ownership changed before reset`);
  }
  const currentRecord = getSession(sessionName) ?? expectedRecord;
  await trackPendingSessionRelaunch(sessionName, factory(currentRecord));
}

function canAttemptShellBootstrapRecovery(sessionName: string): boolean {
  const now = Date.now();
  const cutoff = now - SHELL_BOOTSTRAP_RECOVERY_WINDOW_MS;
  const attempts = shellBootstrapRecoveryAttempts.get(sessionName)?.filter((ts) => ts > cutoff) ?? [];
  if (attempts.length >= SHELL_BOOTSTRAP_RECOVERY_MAX_ATTEMPTS) {
    shellBootstrapRecoveryAttempts.set(sessionName, attempts);
    return false;
  }
  attempts.push(now);
  shellBootstrapRecoveryAttempts.set(sessionName, attempts);
  return true;
}

async function waitForPendingSessionRelaunch(sessionName: string): Promise<void> {
  const pending = pendingSessionRelaunches.get(sessionName);
  if (!pending) return;
  try {
    await pending;
  } catch {
    // Restart path already emitted its own error and corrective session sync.
  }
}

/** Test helper: wait until any active background relaunch/reset for `sessionName` settles. */
export async function waitForPendingSessionRelaunchForTests(sessionName: string): Promise<void> {
  while (pendingSessionRelaunches.has(sessionName)) {
    await waitForPendingSessionRelaunch(sessionName);
  }
}

function refreshQwenQuotaUsageLabels(serverLink?: ServerLink): void {
  const usageLabel = getQwenOAuthQuotaUsageLabel();
  for (const session of listSessions()) {
    if (session.agentType !== 'qwen' || session.qwenAuthType !== 'qwen-oauth') continue;
    upsertSession({
      ...session,
      quotaUsageLabel: usageLabel,
      updatedAt: Date.now(),
    });
    // Re-sync sub-sessions so their quota usage labels update in the browser
    if (session.name.startsWith('deck_sub_')) {
      const subId = session.name.replace(/^deck_sub_/, '');
      if (serverLink) void sendSubSessionSync(serverLink, subId, undefined, getSubSessionSyncOptions(session.name)).catch(() => { /* not connected */ });
    }
  }
  if (serverLink) void handleGetSessions(serverLink);
}

async function syncSubSessionsForPeriodicRefresh(
  serverLink: ServerLink,
  sessions: readonly SessionRecord[],
): Promise<void> {
  const subSessions = sessions.filter((s) => s.name.startsWith('deck_sub_'));
  if (subSessions.length === 0) return;
  const sharedCache = createSubSessionSyncSharedCache();
  const workerCount = Math.min(SUBSESSION_SYNC_REBUILD_CONCURRENCY, subSessions.length);
  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= subSessions.length) return;
      const session = subSessions[idx]!;
      const subId = session.name.replace(/^deck_sub_/, '');
      try {
        await sendSubSessionSync(serverLink, subId, undefined, {
          ...(getSubSessionSyncOptions(session.name) ?? {}),
          sharedCache,
        });
      } catch {
        // not connected
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
}

export async function refreshCodexQuotaMetadata(serverLink?: ServerLink): Promise<void> {
  const sessions = listSessions();
  const codexSessions = sessions.filter((session) => session.agentType === 'codex' || session.agentType === 'codex-sdk');
  if (codexSessions.length === 0) return;

  if (serverLink) {
    await handleGetSessions(serverLink);
  } else {
    await buildSessionList();
  }

  if (!serverLink) return;
  await syncSubSessionsForPeriodicRefresh(serverLink, codexSessions);
}

/**
 * Periodic Option-B (5h + weekly) quota refresh for claude-code-sdk SUB-sessions.
 *
 * Why this is needed separately from main sessions: buildSessionList carries the
 * proactive /api/oauth/usage override (the 5h+7d picture) for MAIN sessions but
 * EXPLICITLY EXCLUDES sub-sessions (session-list.ts), and the real-time
 * rate_limit_event only refreshes sub-sessions that are actively taking turns. So
 * an idle claude-code-sdk sub keeps a stale 5h-only quota and its footer never
 * shows the 7d line. Pushing a periodic subsession.sync — which prefers the
 * Option-B snapshot (see subsession-sync.ts) — keeps the 7d line current, exactly
 * mirroring refreshCodexQuotaMetadata's sub-session handling above.
 */
export async function refreshClaudeSdkSubQuotaMetadata(serverLink?: ServerLink): Promise<void> {
  if (!serverLink) return;
  const eligible = listSessions().filter((session) =>
    session.agentType === 'claude-code-sdk'
    && session.name.startsWith('deck_sub_')
    && session.state !== 'stopped'
    && session.state !== 'error');
  await syncSubSessionsForPeriodicRefresh(serverLink, eligible);
}

/**
 * Periodic quota refresh for agy-sdk sessions (main sessions and sub-sessions).
 * Probes `agy --print /usage` (dynamic cadence: 10m interactive, 15m default, 30m inactive)
 * and pushes updated quota metadata to connected clients via handleGetSessions / sendSubSessionSync.
 */
export async function refreshAgyQuotaMetadataForSessions(serverLink?: ServerLink): Promise<void> {
  const sessions = listSessions();
  const agySessions = sessions.filter((s) => s.agentType === AGY_SDK_PROVIDER_ID && s.state !== 'stopped' && s.state !== 'error');
  if (agySessions.length === 0) return;

  const isInteracting = agySessions.some((s) => {
    if (s.state === 'running' || (s as any).status === 'running') return true;
    const runtime = getTransportRuntime(s.name);
    if (runtime?.sending) return true;
    return false;
  });
  const latestSessionActivityAt = Math.max(0, ...agySessions.map((s) => s.updatedAt || 0));
  const effectiveLastActivityAt = Math.max(getLastAgyQuotaActivityAt(), latestSessionActivityAt);

  const quota = await refreshAgyQuotaMetadata({
    isInteracting,
    lastActivityAt: effectiveLastActivityAt,
  }).catch(() => null);
  if (!quota) return;

  if (serverLink) {
    await handleGetSessions(serverLink);
  } else {
    await buildSessionList();
  }

  if (!serverLink) return;
  await syncSubSessionsForPeriodicRefresh(serverLink, agySessions);
}

/**
 * Periodic quota refresh for grok-sdk sessions (main sessions and sub-sessions).
 * Hits Grok CLI billing endpoint and pushes updated quota metadata to connected clients via handleGetSessions / sendSubSessionSync.
 */
export async function refreshGrokQuotaMetadataForSessions(serverLink?: ServerLink): Promise<void> {
  const sessions = listSessions();
  const grokSessions = sessions.filter((s) => s.agentType === 'grok-sdk' && s.state !== 'stopped' && s.state !== 'error');
  if (grokSessions.length === 0) return;

  const latestSessionActivityAt = Math.max(0, ...grokSessions.map((s) => s.updatedAt || 0));
  const effectiveLastActivityAt = Math.max(getLastGrokQuotaActivityAt(), latestSessionActivityAt);

  const quota = await refreshGrokQuotaMetadata({
    lastActivityAt: effectiveLastActivityAt,
  }).catch(() => null);
  if (!quota) return;

  if (serverLink) {
    await handleGetSessions(serverLink);
  } else {
    await buildSessionList();
  }

  if (!serverLink) return;
  await syncSubSessionsForPeriodicRefresh(serverLink, grokSessions);
}

/**
 * Periodic quota refresh for muse-code-sdk sessions (main sessions and sub-sessions).
 * Reads MSP subscription usage and pushes updated quota metadata to connected clients via handleGetSessions / sendSubSessionSync.
 */
export async function refreshMuseQuotaMetadataForSessions(serverLink?: ServerLink): Promise<void> {
  const sessions = listSessions();
  const museSessions = sessions.filter((s) => s.agentType === 'muse-code-sdk' && s.state !== 'stopped' && s.state !== 'error');
  if (museSessions.length === 0) return;

  const latestSessionActivityAt = Math.max(0, ...museSessions.map((s) => s.updatedAt || 0));
  const effectiveLastActivityAt = Math.max(getLastMuseQuotaActivityAt(), latestSessionActivityAt);

  const quota = await refreshMuseQuotaMetadata({
    lastActivityAt: effectiveLastActivityAt,
  }).catch(() => null);
  if (!quota) return;

  if (serverLink) {
    await handleGetSessions(serverLink);
  } else {
    await buildSessionList();
  }

  if (!serverLink) return;
  await syncSubSessionsForPeriodicRefresh(serverLink, museSessions);
}

function sessionMatchesBackgroundQuotaKey(
  session: SessionRecord,
  key: BackgroundQuotaProviderKey,
): boolean {
  switch (key) {
    case 'claude-usage-quota':
      return isClaudeCodeSdkAgentType(session.agentType);
    case 'agy-usage-quota':
      return session.agentType === AGY_SDK_PROVIDER_ID;
    case 'grok-usage-quota':
      return session.agentType === 'grok-sdk';
    case 'muse-usage-quota':
      return session.agentType === 'muse-code-sdk';
    case 'qwen-runtime-config':
      return session.agentType === 'qwen';
  }
}

async function flushCoalescedBackgroundQuotaPush(): Promise<void> {
  backgroundQuotaPushTimer = null;
  const link = lastQuotaPushServerLink;
  const keys = [...pendingBackgroundQuotaPushKeys];
  pendingBackgroundQuotaPushKeys.clear();
  if (!link || keys.length === 0) return;

  const matching = listSessions().filter((s) =>
    keys.some((key) => sessionMatchesBackgroundQuotaKey(s, key)),
  );
  if (matching.length === 0) return;

  if (matching.some((s) => !s.name.startsWith('deck_sub_'))) {
    await handleGetSessions(link).catch(() => {});
  }
  const eligibleSubs = matching.filter(
    (s) => s.name.startsWith('deck_sub_') && s.state !== 'stopped' && s.state !== 'error',
  );
  if (eligibleSubs.length > 0) {
    await syncSubSessionsForPeriodicRefresh(link, eligibleSubs).catch(() => {});
  }
}

onBackgroundQuotaChanged((key) => {
  pendingBackgroundQuotaPushKeys.add(key);
  if (backgroundQuotaPushTimer) return;
  backgroundQuotaPushTimer = setTimeout(() => {
    void flushCoalescedBackgroundQuotaPush();
  }, 0);
  backgroundQuotaPushTimer.unref?.();
});

// ── @@ token parsing ─────────────────────────────────────────────────────────

/**
 * Expand @@all — find all active sessions in the same domain as the initiator.
 *
 * Rules:
 * - If initiator is a main session (deck_{project}_{role}):
 *   select its direct sub-sessions + same-project main sessions
 * - If initiator is a sub-session (deck_sub_*):
 *   select its siblings (same parentSession) + parent
 * - Always skip: initiator itself, stopped sessions
 */
function expandAllTargets(initiatorName: string, mode: string, excludeSameType = false, sessionConfig?: P2pSessionConfig): P2pTarget[] {
  return expandP2pTargetsShared(initiatorName, mode, excludeSameType, sessionConfig);
}

function resolveP2pConfigScopeSession(sessionName: string): string {
  return resolveP2pConfigScopeSessionShared(sessionName);
}

async function resolveStructuredP2pSessionConfig(
  sessionName: string,
  serverLink: ServerLink,
  clientConfig?: P2pSessionConfig,
): Promise<P2pSessionConfig | undefined> {
  return resolveStructuredP2pSessionConfigShared(sessionName, serverLink, clientConfig);
}

function sendP2pTargetError(
  serverLink: ServerLink,
  sessionName: string,
  commandId: string,
  error: string,
  timelineMessage: string,
): void {
  timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error: timelineMessage });
  emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error });
}

/** Validate a mode string — single mode or combo pipeline (e.g. "brainstorm>discuss>plan"). */
function isValidP2pMode(mode: string): boolean {
  if (SINGLE_MODES.has(mode)) return true;
  // Combo pipeline: every segment must be a known mode (not config)
  const pipeline = parseModePipeline(mode);
  return pipeline.length > 1 && pipeline.every((m) => SINGLE_MODES.has(m) && m !== 'config');
}

export interface ParsedTokens {
  agents: P2pTarget[];
  files: string[];
  cleanText: string;
  /** True if @@all was used — caller must expand with active sessions. */
  expandAll?: { mode: string; excludeSameType?: boolean; rounds?: number };
  /** True if @@discuss tokens were present but ALL failed validation. */
  hadDiscussTokens?: boolean;
}

function parseAllModeSpec(raw: string): { mode: string; rounds?: number; excludeSameType?: boolean } | null {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const excludeSameType = parts.includes('exclude-same-type');
  const first = parts[0] ?? '';
  const roundsMatch = /^(.*?)\s*[×x]\s*(\d+)\s*$/.exec(first);
  const mode = (roundsMatch?.[1] ?? first).trim();
  const rounds = roundsMatch ? Math.max(1, Math.min(parseInt(roundsMatch[2] ?? '1', 10) || 1, 6)) : undefined;
  if (!isValidP2pMode(mode)) return null;
  return { mode, rounds, excludeSameType };
}

export function parseAtTokens(text: string): ParsedTokens {
  const agents: P2pTarget[] = [];
  const files: string[] = [];
  let expandAll: { mode: string; excludeSameType?: boolean; rounds?: number } | undefined;

  // Check for @@all(mode[, flags]) first
  const allMatch = ALL_TOKEN_RE.exec(text);
  if (allMatch) {
    const parsed = parseAllModeSpec(allMatch[1]);
    if (parsed) expandAll = parsed;
  }
  ALL_TOKEN_RE.lastIndex = 0; // reset regex state

  // Validate session names and modes in @@discuss tokens
  const validSessions = new Set(listSessions().map((s) => s.name));
  let discussTokenCount = 0;
  for (const m of text.matchAll(DISCUSS_TOKEN_RE)) {
    discussTokenCount++;
    const session = m[1].trim();
    const mode = m[2].trim();
    if (SESSION_NAME_RE.test(session) && validSessions.has(session) && VALID_MODES.has(mode)) {
      agents.push({ session, mode });
    } else {
      logger.warn({ session, mode, valid: validSessions.has(session), modeValid: VALID_MODES.has(mode) }, 'parseAtTokens: @@discuss token skipped — session not in store or invalid mode');
    }
  }

  // Remove @@all, @@discuss, and @@p2p-config tokens first so @file regex doesn't partially match them
  let withoutCx = text.replace(ALL_TOKEN_RE, '').replace(DISCUSS_TOKEN_RE, '').replace(P2P_CONFIG_TOKEN_RE, '');
  for (const m of withoutCx.matchAll(FILE_TOKEN_RE)) {
    files.push(m[1]);
  }

  const cleanText = withoutCx.replace(FILE_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
  const hadDiscussTokens = discussTokenCount > 0 && agents.length === 0;
  return { agents, files, cleanText, expandAll, hadDiscussTokens };
}

// ── Binary frame packing ─────────────────────────────────────────────────────

/**
 * Pack a raw PTY buffer into the v1 binary frame format:
 *   byte 0: version (0x01)
 *   bytes 1-2: sessionName length (uint16 BE)
 *   bytes 3..3+N-1: sessionName (UTF-8)
 *   bytes 3+N..: raw PTY payload
 */
function packRawFrame(sessionName: string, data: Buffer): Buffer {
  const nameBytes = Buffer.from(sessionName, 'utf8');
  const header = Buffer.allocUnsafe(3 + nameBytes.length);
  header[0] = 0x01;
  header.writeUInt16BE(nameBytes.length, 1);
  nameBytes.copy(header, 3);
  return Buffer.concat([header, data]);
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface ProcessDeliveryTurn {
  waitForTurn(): Promise<void>;
  releaseTurn(): void;
}

function reserveProcessDeliveryTurn(sessionName: string): ProcessDeliveryTurn {
  const previous = processDeliveryChains.get(sessionName) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chain = previous.catch(() => { /* keep the delivery chain alive */ }).then(() => current);
  processDeliveryChains.set(sessionName, chain);
  let released = false;
  return {
    waitForTurn: () => previous.catch(() => { /* earlier delivery failure is surfaced elsewhere */ }),
    releaseTurn: () => {
      if (released) return;
      released = true;
      releaseCurrent();
      void chain.finally(() => {
        if (processDeliveryChains.get(sessionName) === chain) {
          processDeliveryChains.delete(sessionName);
        }
      });
    },
  };
}

function getDedup(sessionName: string): CommandDedup {
  let dedup = sessionDedups.get(sessionName);
  if (!dedup) {
    dedup = new CommandDedup();
    sessionDedups.set(sessionName, dedup);
  }
  return dedup;
}

/** Test seam: forget the in-process dedup window, as a daemon restart does. */
export function resetSessionCommandDedupForTests(): void {
  sessionDedups.clear();
}

/**
 * True when this daemon already accepted `commandId` for `sessionName`: either
 * inside the in-memory window or, beyond it (or across a restart), in the
 * durable ledger. The server/browser may re-deliver a command long after the
 * memory window; it must be refused rather than executed a second time. A
 * ledger fault fails open so a storage problem never blocks live sends.
 */
export function isAcceptedSessionCommand(
  sessionName: string,
  commandId: string,
  dedup: Pick<CommandDedup, 'has' | 'add'> = getDedup(sessionName),
): boolean {
  if (dedup.has(commandId)) return true;
  try {
    if (getTransportQueueStore().claimSessionCommand(sessionName, commandId)) return false;
  } catch (err) {
    logger.warn({ err, sessionName, commandId }, 'session.send: command ledger unavailable — accepting without durable dedup');
    return false;
  }
  dedup.add(commandId);
  return true;
}

/** Set the router context for handling inbound chat messages. Must be called before messages arrive. */
export function setRouterContext(ctx: RouterContext): void {
  routerCtx = ctx;
  try {
    loadOrCreatePortForwardIdentity(nodePath.join(imcodesStateDir(), PORT_FORWARD_IDENTITY_BASENAME));
  } catch {
    // Non-fatal: PortForwardEngine also generates/loads lazily if state dir is temporarily unwritable.
  }
}

export function handleWebCommand(msg: unknown, serverLink: ServerLink): void {
  lastQuotaPushServerLink = serverLink;
  const cmd = msg && typeof msg === 'object' ? msg as Record<string, unknown> : {};
  const name = resolveSessionCommandName(cmd)
    ?? (cmd.type === 'subsession.start' && typeof cmd.id === 'string' && cmd.id ? subSessionName(cmd.id) : undefined)
    ?? (typeof cmd.project === 'string' ? `deck_${sanitizeProjectName(cmd.project)}_brain` : undefined);
  if ((cmd.type === 'session.start' || cmd.type === 'subsession.start') && name && cmd.incognito === true) setSessionIncognito(name, true);
  withSessionPrivacy(name, cmd.incognito === true || isIncognitoSession(name ? getSession(name) : undefined), () => handleWebCommandInternal(msg, serverLink));
}

function getDaemonPortForwardEngine(serverLink: ServerLink): PortForwardEngine {
  if (!daemonPortForwardEngine || daemonPortForwardServerLink !== serverLink) {
    daemonPortForwardEngine?.closeAll('server_link_replaced');
    daemonPortForwardServerLink = serverLink;
    const stateDir = imcodesStateDir();
    daemonPortForwardEngine = new PortForwardEngine({
      sendWs: (msg) => {
        try {
          return serverLink.trySend(msg);
        } catch {
          return false;
        }
      },
      getWsBufferedAmount: () => serverLink.getWsBufferedAmount(),
      identityFilePath: nodePath.join(stateDir, PORT_FORWARD_IDENTITY_BASENAME),
      trustedPeersFilePath: nodePath.join(stateDir, PORT_FORWARD_TRUSTED_PEERS_BASENAME),
    });
  }
  return daemonPortForwardEngine;
}

export function closeDaemonPortForwards(reason = 'shutdown'): void {
  daemonPortForwardEngine?.closeAll(reason);
  daemonPortForwardEngine = null;
  daemonPortForwardServerLink = null;
}

function handleWebCommandInternal(msg: unknown, serverLink: ServerLink): void {
  // Input validation: anything that isn't a non-null object goes
  // straight to the floor.  We log a debug ping for arrays / primitives
  // so a confused client gets diagnostic feedback without flooding.
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    if (msg !== null && msg !== undefined) {
      logger.debug({ kind: typeof msg, isArray: Array.isArray(msg) }, 'Ignoring non-object web command');
    }
    return;
  }
  const cmd = msg as Record<string, unknown>;
  traceWebCommandReceived(cmd);

  if (isDirectFileTransferMessageType(cmd.type)) {
    void handleDirectFileTransferCommand(cmd, serverLink);
    return;
  }

  if (isPortForwardMessageType(cmd.type)) {
    void getDaemonPortForwardEngine(serverLink).handleMessage(cmd);
    return;
  }

  // Remote desktop is served by the native worker host, not the session
  // machinery below: signalling, worker install and their replies never touch a
  // session. The host reports back whether the message was one of its own.
  if (typeof cmd.type === 'string'
    && (isRemoteDesktopMessageType(cmd.type)
      || cmd.type === REMOTE_DESKTOP_INSTALL_MSG.REQUEST
      || cmd.type === REMOTE_DESKTOP_LOGIN_SCREEN_MSG.REQUEST)) {
    void handleDaemonRemoteDesktopMessage(cmd);
    return;
  }

  // Top-level isolation: any synchronous throw inside a handler — e.g.
  // a TypeError from `cmd.foo.bar` when `foo` is undefined, or a
  // validation throw before the first await of an async function —
  // would otherwise propagate out of the WebSocket onMessage callback
  // and trip the global uncaughtException handler.  That handler keeps
  // the daemon alive but emits a noisy "UNCAUGHT EXCEPTION" line and
  // broadcasts a daemon.error event to every connected browser, so to
  // operators the daemon LOOKED crashed.  Wrap the dispatch so a bad
  // single command can't destabilize the whole connection.
  //
  // Note on async rejections: handlers in the switch use the
  // `void handleX(...)` pattern so promise rejections propagate to
  // process.on('unhandledRejection') in src/index.ts, which logs and
  // forwards a daemon.error event but keeps the process alive.  The
  // rare-but-real "throw before first await" case STILL surfaces to
  // browsers, but the daemon does not crash.  Individual handlers
  // already do their own try/catch where input validation matters.
  try {
    traceSync('web_command.dispatch_sync', {
      type: typeof cmd.type === 'string' ? cmd.type : '<non-string>',
      commandId: typeof cmd.commandId === 'string' ? cmd.commandId : undefined,
      sessionName: typeof cmd.sessionName === 'string' ? cmd.sessionName : undefined,
    }, () => dispatchWebCommand(cmd, serverLink));
  } catch (err) {
    logger.warn(
      { err, type: typeof cmd.type === 'string' ? cmd.type : '<non-string>' },
      'Web command handler threw synchronously — daemon stays alive',
    );
  }
}

function dispatchWebCommand(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  if (getActiveChannelPluginManager()?.handleCommand(cmd)) return;
  switch (cmd.type) {
    case 'inbound':
      void handleInbound(cmd);
      break;
    case 'session.start':
      void handleStart(cmd, serverLink);
      break;
    case 'session.stop':
      void handleStop(cmd, serverLink);
      break;
    case 'session.restart':
      void handleRestart(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SESSION_CANCEL:
      void handleSessionCancel(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES:
      void handlePeerAuditListCandidates(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START:
      void handlePeerAuditQuickStart(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.PEER_AUDIT_CANCEL:
      handlePeerAuditCancel(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SESSION_EXECUTION_CLONES:
      void handleSessionExecutionClones(cmd, serverLink);
      break;
    case SESSION_GROUP_CLONE_MSG.START:
      void handleSessionGroupCloneCommand(cmd, serverLink);
      break;
    case SESSION_GROUP_CLONE_MSG.CANCEL:
      handleSessionGroupCloneCancel(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG:
      void handleSessionTransportConfigUpdate(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH:
      void syncSessionIdentitiesForCommand(cmd).then((ack) => {
        if (!ack) return;
        if (ack.status === 'error') logger.warn({ error: ack.error }, 'session identity refresh failed');
        emitCommandAckReliable(serverLink, {
          commandId: ack.commandId,
          sessionName: ack.sessionName,
          status: ack.status,
          ...(ack.error ? { error: ack.error } : {}),
        });
      }).catch((err) => {
        logger.warn({ err }, 'legacy session identity refresh failed');
      });
      break;
    case SESSION_IDENTITY_WS.LOCAL_REQUEST:
      void handleSessionIdentityLocalRequest(cmd, serverLink);
      break;
    case SESSION_IDENTITY_WS.PUSH:
      void handleSessionIdentityPush(cmd);
      break;
    case SESSION_IDENTITY_WS.MIGRATE_RESPONSE:
      void handleSessionIdentityMigrateResponse(cmd, serverLink);
      break;
    case SESSION_IDENTITY_WS.REPORT_ACK:
      resolveSessionIdentityReportAck(cmd as unknown as Record<string, unknown>);
      break;
    case ORG_UNIT_WS.PUSH:
      void handleOrgUnitsPush(cmd);
      break;
    case IMPORTANT_MEMORY_WS_MSG:
      handleImportantMemoryInvalidated(cmd as unknown as Record<string, unknown>);
      break;
    case IMPORTANT_MEMORY_COMPACTION_WS.REQUEST:
      void handleImportantMemoryCompactionRequest(cmd as unknown as Record<string, unknown>, serverLink);
      break;
    case KNOWLEDGE_MOUNT_WS_MSG:
      handleKnowledgeMountsInvalidated(cmd as unknown as Record<string, unknown>);
      break;
    case 'shared_context.acl_invalidated': {
      void handleSharedContextAclInvalidated(cmd);
      break;
    }
    case 'session.send':
      dispatchSessionSend(cmd, serverLink);
      break;
    case 'session.edit_queued_message':
      void handleEditQueuedTransportMessage(cmd, serverLink);
      break;
    case 'session.undo_queued_message':
      void handleUndoQueuedTransportMessage(cmd, serverLink);
      break;
    case TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES:
      void handleAppendQueuedTransportMessages(cmd, serverLink);
      break;
    case TIMELINE_MESSAGES.DELETE:
      void handleDeleteTimelineMessage(cmd, serverLink);
      break;
    case LIVE_CONTROL_VOICE_SUMMARY_COMMAND:
      void handleAppendVoiceSummary(cmd, serverLink);
      break;
    case 'session.input':
      void handleInput(cmd, serverLink);
      break;
    case 'session.resize':
      void handleResize(cmd);
      break;
    case 'get_sessions':
      handleGetSessions(serverLink);
      break;
    case 'terminal.subscribe':
      traceSync('web_command.terminal_subscribe', {
        sessionName: typeof cmd.sessionName === 'string' ? cmd.sessionName : undefined,
      }, () => handleSubscribe(cmd, serverLink));
      break;
    case 'terminal.unsubscribe':
      traceSync('web_command.terminal_unsubscribe', {
        sessionName: typeof cmd.sessionName === 'string' ? cmd.sessionName : undefined,
      }, () => handleUnsubscribe(cmd));
      break;
    case 'terminal.snapshot_request':
      handleSnapshotRequest(cmd, serverLink);
      break;
    case TIMELINE_MESSAGES.REPLAY_REQUEST:
      void traceCommandAsync(cmd, 'web_command.timeline_replay', () => handleTimelineReplay(cmd, serverLink));
      break;
    case TIMELINE_MESSAGES.HISTORY_REQUEST:
      void traceCommandAsync(cmd, 'web_command.timeline_history', () => handleTimelineHistory(cmd, serverLink));
      break;
    case TIMELINE_MESSAGES.PAGE_REQUEST:
      void traceCommandAsync(cmd, 'web_command.timeline_page', () => handleTimelineHistory(cmd, serverLink));
      break;
    case TIMELINE_MESSAGES.HISTORY_CANCEL:
      if (typeof cmd.requestId === 'string') serverLink.cancelQueuedDataPlaneRequest(cmd.requestId);
      break;
    case TIMELINE_MESSAGES.DETAIL_REQUEST:
      traceSync('web_command.timeline_detail', {
        sessionName: typeof cmd.sessionName === 'string' ? cmd.sessionName : undefined,
        requestId: typeof cmd.requestId === 'string' ? cmd.requestId : undefined,
      }, () => handleTimelineDetailRequest(cmd, serverLink));
      break;
    case 'chat.subscribe':
      void traceCommandAsync(cmd, 'web_command.chat_subscribe', () => handleChatSubscribeReplay(cmd, serverLink));
      break;
    case TRANSPORT_MSG.APPROVAL_RESPONSE:
      void handleTransportApprovalResponse(cmd, serverLink);
      break;
    case 'subsession.start':
      void handleSubSessionStart(cmd, serverLink);
      break;
    case 'subsession.stop':
      void handleSubSessionStop(cmd, serverLink);
      break;
    case 'subsession.restart':
      void handleSubSessionRestart(cmd, serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG:
      void handleSubSessionTransportConfigUpdate(cmd, serverLink);
      break;
    case 'subsession.rebuild_all':
      void traceCommandAsync(cmd, 'web_command.subsession_rebuild_all', () => handleSubSessionRebuildAll(cmd, serverLink));
      break;
    case CLAUDE_QUOTA_MSG.SET_OPT_IN:
      // User authorized (or revoked) reading the local Claude token for the
      // weekly (7d) quota. Off by default; gates the /api/oauth/usage pull.
      setClaudeUsageQuotaOptIn(cmd.enabled === true);
      break;
    case AGY_BANKED_RESETS_DAEMON_MSG.SET_OPT_IN:
      // User authorized (or revoked) reading local AGY OS keyring/credentials
      // for listing & claiming banked quota resets. Off by default.
      // Only accepted from the server-privileged `daemon.*` namespace so older
      // servers forwarding raw browser frames cannot authorize or trigger reads.
      if (typeof cmd.enabled === 'boolean') {
        setAgyBankedResetsOptIn(cmd.enabled);
      }
      break;
    case AGY_BANKED_RESETS_DAEMON_MSG.LIST: {
      const requestGeneration = serverLink?.getConnectionGeneration?.();
      void handleAgyBankedResetsList(cmd, serverLink, requestGeneration);
      break;
    }
    case AGY_BANKED_RESETS_DAEMON_MSG.CONSUME: {
      const requestGeneration = serverLink?.getConnectionGeneration?.();
      void handleAgyBankedResetsConsume(cmd, serverLink, requestGeneration);
      break;
    }
    case CODEX_RESET_CREDITS_MSG.LIST:
      void handleCodexResetCreditsList(cmd, serverLink);
      break;
    case CODEX_RESET_CREDITS_MSG.CONSUME:
      void handleCodexResetCreditsConsume(cmd, serverLink);
      break;
    case CODEX_CREDIT_HISTORY_MSG.REQUEST:
      void handleCodexCreditHistoryRequest(cmd, serverLink);
      break;
    case 'subsession.detect_shells':
      void handleSubSessionDetectShells(serverLink);
      break;
    case AGENT_AVAILABILITY_MSG.DETECT:
      void handleDetectAgents(cmd, serverLink);
      break;
    case AGENT_AVAILABILITY_MSG.INSTALL:
      void handleInstallAgent(cmd, serverLink);
      break;
    case PROVIDER_AUTH_MSG.START: {
      const parsed = validateProviderAuthStartMessage(cmd);
      if (parsed) providerAuthManager.startAuth(parsed);
      break;
    }
    case PROVIDER_AUTH_MSG.SUBMIT_CODE: {
      const parsed = validateProviderAuthSubmitCodeMessage(cmd);
      if (parsed) providerAuthManager.submitCode(parsed);
      break;
    }
    case PROVIDER_AUTH_MSG.CANCEL: {
      const parsed = validateProviderAuthCancelMessage(cmd);
      if (parsed) void providerAuthManager.cancelAuth(parsed);
      break;
    }
    case 'subsession.read_response':
      void handleSubSessionReadResponse(cmd, serverLink);
      break;
    case 'subsession.set_model':
      void handleSubSessionSetModel(cmd, serverLink);
      break;
    case 'subsession.rename': {
      const sName = cmd.sessionName as string | undefined;
      const label = cmd.label === null
        ? null
        : (typeof cmd.label === 'string' ? cmd.label : undefined);
      if (sName && label !== undefined) {
        void renameSessionOnDaemon(
          { target: sName, label, bypassCallerAuth: true },
          {
            serverLink,
            getSubSessionSyncOptions: (name) => getSubSessionSyncOptions(name) as Record<string, unknown> | undefined,
          },
        );
      }
      break;
    }
    case 'session.rename': {
      const sessionName = cmd.sessionName as string | undefined;
      const projectName = typeof cmd.projectName === 'string' ? cmd.projectName.trim() : '';
      if (sessionName && projectName) {
        const record = getSession(sessionName);
        if (record) {
          upsertSession({ ...record, projectName, updatedAt: Date.now() });
          logger.info({ sessionName, projectName }, 'session.rename: project name updated');
          void buildSessionList().then((sessions) => {
            try {
              serverLink.send({ type: 'session_list', daemonVersion: serverLink.daemonVersion, sessions });
            } catch {
              // not connected
            }
          });
        }
      }
      break;
    }
    case 'session.relabel': {
      const sessionName = cmd.sessionName as string | undefined;
      const label = cmd.label === null
        ? null
        : (typeof cmd.label === 'string' ? cmd.label : undefined);
      if (sessionName && label !== undefined) {
        void renameSessionOnDaemon(
          { target: sessionName, label, bypassCallerAuth: true },
          {
            serverLink,
            syncMainSessionLabel: async () => {
              const sessions = await buildSessionList();
              try {
                serverLink.send({ type: 'session_list', daemonVersion: serverLink.daemonVersion, sessions });
              } catch {
                // not connected
              }
            },
          },
        );
      }
      break;
    }
    case ASK_ANSWER_COMMAND:
      void handleAskAnswer(cmd, serverLink);
      break;
    case ASK_CANCEL_COMMAND:
      void handleAskCancel(cmd, serverLink);
      break;
    case 'discussion.start':
      void handleDiscussionStart(cmd, serverLink);
      break;
    case 'discussion.status':
      handleDiscussionStatus(cmd, serverLink);
      break;
    case P2P_MSG.LIST_DISCUSSIONS:
      void traceCommandAsync(cmd, 'web_command.p2p_list_discussions', () => handleP2pListDiscussions(cmd, serverLink));
      break;
    case P2P_MSG.READ_DISCUSSION:
      void traceCommandAsync(cmd, 'web_command.p2p_read_discussion', () => handleP2pReadDiscussion(cmd, serverLink));
      break;
    case 'discussion.stop':
      void handleDiscussionStop(cmd);
      break;
    case P2P_CONFIG_MSG.SAVE:
      void handleP2pConfigSave(cmd, serverLink);
      break;
    case 'discussion.list':
      handleDiscussionList(serverLink);
      break;
    case DAEMON_COMMAND_TYPES.SERVER_DELETE:
      void handleServerDelete();
      break;
    case DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED:
      if (
        Object.prototype.hasOwnProperty.call(cmd, 'defaults')
        && applyPushedSupervisorDefaults(cmd.defaults, cmd.revision, cmd.nonDeveloperMode)
      ) {
        break;
      }
      // Best-effort fallback for legacy bare notifications or busy/invalid pushes.
      void refreshSupervisorDefaultsCache().catch((err) => {
        logger.debug({ err }, 'supervisor defaults changed push: refresh failed');
      });
      break;
    case DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY:
      setDaemonCliControlEnabled(cmd.enabled === true, {
        ...(typeof cmd.sharedHost === 'boolean' ? { sharedHost: cmd.sharedHost } : {}),
      });
      break;
    case DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE:
      void getActiveExternalMcpHost()?.handleInvoke(cmd);
      break;
    case DAEMON_COMMAND_TYPES.DAEMON_UPGRADE:
      try {
        const normalizedTarget = normalizeDaemonUpgradeTargetVersion(cmd.targetVersion);
        const upgradeId = typeof cmd.upgradeId === 'string' && cmd.upgradeId.length > 0 && cmd.upgradeId.length <= 128
          ? cmd.upgradeId
          : undefined;
        const source = resolveDaemonUpgradeSource(cmd.source);
      const targetVersion = normalizedTarget === DAEMON_UPGRADE_TARGET_LATEST ? undefined : normalizedTarget;
      void handleDaemonUpgrade(
          targetVersion,
          serverLink,
          upgradeId,
          typeof cmd.registry === 'string' ? cmd.registry : undefined,
          source,
          resolveDaemonUpgradeForce(cmd[DAEMON_UPGRADE_FORCE_FIELD], source),
        ).catch((err) => {
          void import('../util/version.js')
            .then(({ DAEMON_VERSION }) => DAEMON_VERSION, () => 'unknown')
            .then((fromVersion) => reportBundledUpgradeException({
              err,
              fromVersion,
              targetVersion,
              upgradeId,
              outbox: getDefaultUpgradeBlockedOutbox(),
              send: (message) => serverLink?.trySend?.(message) ?? false,
              context: 'dispatch',
            }));
        });
      } catch {
        logger.warn({ targetVersion: cmd.targetVersion }, 'daemon.upgrade rejected invalid targetVersion');
      }
      break;
    case 'file.search':
      void traceCommandAsync(cmd, 'web_command.file_search', () => handleFileSearch(cmd, serverLink));
      break;
    case MEMORY_WS.SEARCH:
      void traceCommandAsync(cmd, 'web_command.memory_search', () => handleMemorySearch(cmd, serverLink));
      break;
    case MEMORY_WS.ARCHIVE:
      void handleMemoryArchive(cmd, serverLink);
      break;
    case MEMORY_WS.RESTORE:
      void handleMemoryRestore(cmd, serverLink);
      break;
    case MEMORY_WS.CREATE:
      void handleMemoryCreate(cmd, serverLink);
      break;
    case MEMORY_WS.UPDATE:
      void handleMemoryUpdate(cmd, serverLink);
      break;
    case MEMORY_WS.PIN:
      void handleMemoryPin(cmd, serverLink);
      break;
    case MEMORY_WS.DELETE:
      void handleMemoryDelete(cmd, serverLink);
      break;
    case MEMORY_WS.GET_SOURCES_REQUEST:
      void handleMemoryGetSourcesRequest(cmd, serverLink);
      break;
    case AGENT_SKILLS_MSG.LIST_REQUEST:
    case AGENT_SKILLS_MSG.RUN_REQUEST:
      void handleAgentSkillsCommand(cmd, (message) => serverLink.send(message));
      break;
    case AGENT_MCP_MSG.LIST_REQUEST:
    case AGENT_MCP_MSG.RUN_REQUEST:
      void handleAgentMcpCommand(cmd, (message) => serverLink.send(message));
      break;
    case TASK_PAIR_CLOSE_MSG.REQUEST:
      void handleTaskPairCloseRequest(cmd, serverLink);
      break;
    case TASK_PAIR_BRIEF_MSG.REQUEST:
      void handleTaskPairBriefRequest(cmd, serverLink);
      break;
    case SESSION_CONTROL_RPC_MSG.RENAME_REQUEST:
      void handleCollabSessionRenameRequest(cmd, serverLink);
      break;
    case SESSION_CONTROL_RPC_MSG.RENAME_FINALIZE:
      handleCollabSessionRenameFinalize(cmd, serverLink);
      break;
    case SESSION_CONTROL_RPC_MSG.CREATE_REQUEST:
      void handleCollabSessionCreateRequest(cmd, serverLink);
      break;
    case SUPERVISION_AUTO_RESOLVE_MSG.REQUEST:
      void handleSupervisionAutoResolveRequest(cmd, serverLink);
      break;
    case EXECUTION_POOL_SWITCH_MODELS_MSG.REQUEST:
      void handleExecutionPoolSwitchModelsRequest(cmd, serverLink);
      break;
    case ENTERPRISE_DELEGATION_MSG.DELEGATION:
      void handleEnterpriseDelegation(cmd, serverLink);
      break;
    case 'fs.ls':
      void traceCommandAsync(cmd, 'web_command.fs_ls', () => handleFsList(cmd, serverLink));
      break;
    case 'fs.read':
      void handleFsRead(cmd, serverLink);
      break;
    case 'fs.git_status':
      void traceCommandAsync(cmd, 'web_command.fs_git_status', () => handleFsGitStatus(cmd, serverLink));
      break;
    case 'fs.git_diff':
      void traceCommandAsync(cmd, 'web_command.fs_git_diff', () => handleFsGitDiff(cmd, serverLink));
      break;
    case 'fs.mkdir':
      void handleFsMkdir(cmd, serverLink);
      break;
    case 'fs.write':
      void handleFsWrite(cmd, serverLink);
      break;
    case FS_TRANSPORT_MSG.RENAME:
      void handleFsRename(cmd, serverLink);
      break;
    case FS_TRANSPORT_MSG.DELETE:
      void handleFsDelete(cmd, serverLink);
      break;
    case P2P_MSG.CANCEL:
      void handleP2pCancel(cmd, serverLink);
      break;
    case P2P_MSG.STATUS:
      void traceCommandAsync(cmd, 'web_command.p2p_status', () => handleP2pStatus(cmd, serverLink));
      break;
    case CC_PRESET_MSG.LIST:
      void handleCcPresetsList(cmd, serverLink);
      break;
    case CC_PRESET_MSG.SAVE:
      void handleCcPresetsSave(cmd, serverLink).catch((err) => {
        logger.error({ err }, 'Unhandled CC preset save failure');
      });
      break;
    case CC_PRESET_MSG.DISCOVER_MODELS:
      void handleCcPresetsDiscoverModels(cmd, serverLink);
      break;
    case SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY:
      void handleSharedContextRuntimeConfigApply(cmd);
      break;
    case CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST:
      void handleCloudDocSummaryRequest(cmd, { serverLink });
      break;
    case CLOUD_SKILL_DOCS_WS.INVALIDATED:
      invalidateCloudSkillDocsForServerLink(serverLink);
      break;
    case MEMORY_FEATURE_CONFIG_MSG.APPLY:
      handleMemoryFeatureConfigApply(cmd);
      break;
    case MEMORY_WS.PERSONAL_QUERY:
      void handlePersonalMemoryQuery(cmd, serverLink);
      break;
    case MEMORY_WS.PROJECT_RESOLVE:
      void handleMemoryProjectResolve(cmd, serverLink);
      break;
    case MEMORY_WS.FEATURES_QUERY:
      handleMemoryFeaturesQuery(cmd, serverLink);
      break;
    case MEMORY_WS.FEATURES_SET:
      handleMemoryFeaturesSet(cmd, serverLink);
      break;
    case MEMORY_WS.MCP_STATUS_QUERY:
      handleMemoryMcpStatusQuery(cmd, serverLink);
      break;
    case MEMORY_WS.PREF_QUERY:
      void traceCommandAsync(cmd, 'web_command.memory_pref_query', () => handleMemoryPreferencesQuery(cmd, serverLink));
      break;
    case MEMORY_WS.PREF_CREATE:
      void handleMemoryPreferenceCreate(cmd, serverLink);
      break;
    case MEMORY_WS.PREF_UPDATE:
      void handleMemoryPreferenceUpdate(cmd, serverLink);
      break;
    case MEMORY_WS.PREF_DELETE:
      void handleMemoryPreferenceDelete(cmd, serverLink);
      break;
    case MEMORY_WS.SKILL_QUERY:
      void traceCommandAsync(cmd, 'web_command.memory_skill_query', () => handleMemorySkillsQuery(cmd, serverLink));
      break;
    case MEMORY_WS.SKILL_REBUILD:
      void handleMemorySkillsRebuild(cmd, serverLink);
      break;
    case MEMORY_WS.SKILL_READ:
      void handleMemorySkillRead(cmd, serverLink);
      break;
    case MEMORY_WS.SKILL_DELETE:
      void handleMemorySkillDelete(cmd, serverLink);
      break;
    case MEMORY_WS.MD_INGEST_RUN:
      void handleMemoryMarkdownIngestRun(cmd, serverLink);
      break;
    case MEMORY_WS.OBSERVATION_QUERY:
      void traceCommandAsync(cmd, 'web_command.memory_observation_query', () => handleMemoryObservationsQuery(cmd, serverLink));
      break;
    case MEMORY_WS.OBSERVATION_UPDATE:
      void handleMemoryObservationUpdate(cmd, serverLink);
      break;
    case MEMORY_WS.OBSERVATION_DELETE:
      void handleMemoryObservationDelete(cmd, serverLink);
      break;
    case MEMORY_WS.OBSERVATION_PROMOTE:
      void handleMemoryObservationPromote(cmd, serverLink);
      break;
    case 'file.upload':
      void handleValidatedFileUpload(cmd, serverLink, handleFileUpload);
      break;
    case 'file.upload_fetch':
      void handleValidatedFileUpload(cmd, serverLink, handleFileUploadFetch);
      break;
    case MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST:
      void handleMachineDirectUploadCommand(cmd, serverLink);
      break;
    case 'file.download':
      void handleFileDownload(cmd, serverLink);
      break;
    case R2_RELAY_MSG.DOWNLOAD:
    case FILE_TRANSFER_MSG.DOWNLOAD_STREAM:
      void handleFileDownloadStream(cmd, serverLink);
      break;
    case FILE_TRANSFER_MSG.DELETE:
      void handleFileDelete(cmd, serverLink);
      break;
    case TRANSPORT_MSG.LIST_SESSIONS:
      void handleListProviderSessions(cmd, serverLink);
      break;
    case CRON_MSG.DISPATCH:
      void import('./cron-executor.js')
        .then(({ executeCronJob }) => executeCronJob(cmd as unknown as import('../../shared/cron-types.js').CronDispatchMessage, serverLink))
        .catch((err) => { logger.warn({ err }, 'cron dispatch failed'); });
      break;
    case 'auth_ok':
      invalidateCloudSkillDocsForServerLink(serverLink);
      break;
    case 'heartbeat':
    case 'heartbeat_ack':
    case 'ping':
    case 'pong':
      // Expected internal messages, ignore silently
      break;
    case 'openclaw.list_sessions':
      void (async () => {
        try {
          const sessions = await listProviderSessions('openclaw');
          serverLink.send({ type: 'openclaw.sessions_response', sessions });
        } catch (err) {
          logger.warn({ err }, 'openclaw.list_sessions failed');
          serverLink.send({ type: 'openclaw.sessions_response', sessions: [] });
        }
      })();
      break;
    case TRANSPORT_MSG.LIST_MODELS:
      void traceCommandAsync(cmd, 'web_command.transport_list_models', () => handleTransportListModels(cmd, serverLink));
      break;
    case SUPERVISION_TASK_CONSOLE_MSG.SUBSCRIBE:
    case SUPERVISION_TASK_CONSOLE_MSG.UNSUBSCRIBE:
    case SUPERVISION_TASK_CONSOLE_MSG.ACK:
    case TASK_PAIR_DECISION_MSG.HISTORY:
    case TASK_PAIR_DECISION_MSG.FEEDBACK:
    case SUPERVISION_TASK_CONSOLE_MSG.BRIEF_REQUEST:
      // Already handled: createProductionSupervisionConsoleBinding (wired in
      // lifecycle.ts) registers its OWN serverLink.onMessage handler, and
      // ServerLink.onMessage is multi-subscriber -- every handler, including
      // this switch's caller, receives the exact same message. Reproduced
      // live (test/daemon/supervision-console-dispatch-wiring.test.ts): the
      // browser genuinely gets its SNAPSHOT/ACK/UNSUBSCRIBE reply through
      // that path today. The ONLY real gap was this switch having no case for
      // these 3 types, so every legitimate subscribe/ack/unsubscribe also
      // fell through to the generic "Unknown web command type" warning below
      // -- noise indistinguishable from an actually-broken console, which is
      // what prompted this fix. Nothing to dispatch here; just stop warning.
      break;
    case REPO_MSG.DETECT:
      void traceCommandAsync(cmd, 'web_command.repo_detect', async () => { handleRepoCommand(cmd, serverLink); });
      break;
    case REPO_MSG.LIST_ISSUES:
    case REPO_MSG.LIST_PRS:
    case REPO_MSG.LIST_BRANCHES:
    case REPO_MSG.LIST_COMMITS:
    case REPO_MSG.LIST_ACTIONS:
    case REPO_MSG.CHECKOUT_BRANCH:
    case REPO_MSG.ACTION_DETAIL:
    case REPO_MSG.COMMIT_DETAIL:
    case REPO_MSG.PR_DETAIL:
    case REPO_MSG.ISSUE_DETAIL:
      void handleRepoCommand(cmd, serverLink);
      break;
    case REPO_MSG.CALLBACK_SYNC:
    case REPO_MSG.CALLBACK_CHECK_NOW:
    case REPO_MSG.CALLBACK_STATUS_REQUEST:
      void import('./repo-callback-monitor.js')
        .then(({ handleRepoCallbackCommand }) => handleRepoCallbackCommand(cmd, serverLink))
        .catch((err) => { logger.debug({ err }, 'repo callback command failed'); });
      break;
    default:
      if (typeof cmd.type === 'string' && cmd.type.startsWith(LIVE_CONTROL_P2P_MSG_PREFIX)) {
        void import('./live-control-p2p.js')
          .then(({ defaultDaemonLiveControlP2pManager }) => {
            defaultDaemonLiveControlP2pManager.handleMessage(cmd, (msg) => serverLink.send(msg));
          })
          .catch((err) => { logger.debug({ err }, 'live_control_p2p command failed'); });
      } else if (typeof cmd.type === 'string' && cmd.type.startsWith(`${OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE}.`)) {
        logger.debug({ type: cmd.type }, 'Ignoring retired legacy openspec_auto_deliver command');
      } else if (typeof cmd.type === 'string') {
        logger.warn({ type: cmd.type }, 'Unknown web command type');
      }
  }
}

async function handlePeerAuditListCandidates(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const { type: _type, ...payload } = cmd;
  const decoded = decodePeerAuditListCandidatesCommand(payload);
  const commandId = typeof cmd.commandId === 'string' ? cmd.commandId : '';
  const result = decoded.ok
    ? peerAuditService.listCandidates(decoded.value)
    : { ok: false as const, error: decoded.error };
  try {
    serverLink.send({ type: PEER_AUDIT_MESSAGES.CANDIDATES, commandId, ...result });
  } catch { /* reconnect-safe: Web may retry the idempotent command */ }
}

async function handlePeerAuditQuickStart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const { type: _type, ...payload } = cmd;
  const decoded = decodePeerAuditQuickStartCommand(payload);
  const commandId = typeof cmd.commandId === 'string' ? cmd.commandId : '';
  const result = decoded.ok
    ? await peerAuditService.startQuick(decoded.value)
    : { ok: false as const, error: decoded.error };
  try {
    serverLink.send({ type: PEER_AUDIT_MESSAGES.QUICK_RESULT, commandId, ...result });
  } catch { /* reconnect-safe result event remains authoritative */ }
}

function handlePeerAuditCancel(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const { type: _type, ...payload } = cmd;
  const decoded = decodePeerAuditCancelCommand(payload);
  const commandId = typeof cmd.commandId === 'string' ? cmd.commandId : '';
  const result = decoded.ok
    ? peerAuditService.cancel(decoded.value)
    : { ok: false as const, error: decoded.error };
  try {
    serverLink.send({ type: PEER_AUDIT_MESSAGES.CANCEL_RESULT, commandId, ...result });
  } catch { /* result timeline event converges after reconnect */ }
}

async function handleP2pConfigSave(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const scopeSession = typeof cmd.scopeSession === 'string' ? cmd.scopeSession.trim() : '';
  const config = cmd.config;
  if (!scopeSession || !isP2pSavedConfig(config)) {
    if (requestId) {
      serverLink?.send({
        type: P2P_CONFIG_MSG.SAVE_RESPONSE,
        requestId,
        scopeSession,
        ok: false,
        error: P2P_CONFIG_ERROR.INVALID_CONFIG,
      });
    }
    return;
  }
  try {
    const sanitizedConfig = sanitizeP2pSavedConfig(config, { scopeSession });
    await upsertSavedP2pConfig(getP2pConfigStoreScope(serverLink, scopeSession), sanitizedConfig);
    if (requestId) {
      serverLink?.send({
        type: P2P_CONFIG_MSG.SAVE_RESPONSE,
        requestId,
        scopeSession,
        ok: true,
      });
    }
  } catch (err) {
    logger.warn({ err, scopeSession }, 'Failed to persist daemon-local P2P config');
    if (requestId) {
      serverLink?.send({
        type: P2P_CONFIG_MSG.SAVE_RESPONSE,
        requestId,
        scopeSession,
        ok: false,
        error: P2P_CONFIG_ERROR.PERSIST_FAILED,
      });
    }
  }
}

async function handleTaskPairCloseRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const taskId = typeof cmd.taskId === 'string' ? cmd.taskId.trim() : '';
  const body = readTaskPairCloseBody(cmd);
  if (!requestId) return;
  if (!taskId || !body) {
    serverLink?.send({
      type: TASK_PAIR_CLOSE_MSG.RESPONSE,
      requestId,
      ok: false,
      error: TASK_PAIR_CLOSE_ERROR.INVALID_REQUEST,
    });
    return;
  }
  try {
    const result = await taskPairService.closePairFromUi({
      taskId,
      ...body,
      requestId,
    });
    serverLink?.send({
      type: TASK_PAIR_CLOSE_MSG.RESPONSE,
      requestId,
      ...result,
    });
  } catch (err) {
    logger.warn({ err, taskId, requestId }, 'task_pair.close_request failed');
    serverLink?.send({
      type: TASK_PAIR_CLOSE_MSG.RESPONSE,
      requestId,
      ok: false,
      taskId,
      error: TASK_PAIR_CLOSE_ERROR.REJECTED,
    });
  }
}

async function handleCollabSessionRenameRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const targetSession = typeof cmd.targetSession === 'string' ? cmd.targetSession.trim() : '';
  if (!targetSession || !('label' in cmd)) {
    serverLink?.send({
      type: SESSION_CONTROL_RPC_MSG.RENAME_RESPONSE,
      requestId,
      ok: false,
      error: SESSION_RENAME_ERROR.INVALID_REQUEST,
      message: 'targetSession and label are required',
    });
    return;
  }
  const phase = cmd.phase === 'commit' ? 'commit' : 'prepare';
  const rawVer = cmd.labelVersion as { epoch?: unknown; seq?: unknown } | undefined;
  const labelVersion = rawVer && typeof rawVer === 'object' && typeof rawVer.epoch === 'string' && typeof rawVer.seq === 'number' && Number.isFinite(rawVer.seq)
    ? { epoch: rawVer.epoch, seq: rawVer.seq }
    : undefined;
  const result = await renameSessionOnDaemon(
    {
      target: targetSession,
      label: cmd.label,
      ...(typeof cmd.callerSessionName === 'string' && cmd.callerSessionName.trim()
        ? { callerName: cmd.callerSessionName.trim(), bypassCallerAuth: cmd.enforceLocalCallerAuth !== true }
        : { bypassCallerAuth: true }),
      skipServerSync: true,
      phase,
      ...(labelVersion ? { labelVersion } : {}),
      ...('expectedSessionInstanceId' in cmd ? { expectedSessionInstanceId: typeof cmd.expectedSessionInstanceId === 'string' ? cmd.expectedSessionInstanceId : null } : {}),
    },
    {
      serverLink,
      getSubSessionSyncOptions: (name) => getSubSessionSyncOptions(name) as Record<string, unknown> | undefined,
    },
  );
  serverLink?.send({
    type: SESSION_CONTROL_RPC_MSG.RENAME_RESPONSE,
    requestId,
    ...result,
  });
}

function handleCollabSessionRenameFinalize(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const targetSession = typeof cmd.targetSession === 'string' ? cmd.targetSession.trim() : '';
  if (!targetSession || typeof cmd.committed !== 'boolean') return;
  const rawVer = cmd.labelVersion as { epoch?: unknown; seq?: unknown } | undefined;
  const labelVersion = rawVer && typeof rawVer === 'object' && typeof rawVer.epoch === 'string' && typeof rawVer.seq === 'number' && Number.isFinite(rawVer.seq)
    ? { epoch: rawVer.epoch, seq: rawVer.seq }
    : undefined;
  const hasLabel = 'label' in cmd && (cmd.label === null || typeof cmd.label === 'string');
  const hasInstanceId = 'sessionInstanceId' in cmd;
  const expectedSessionInstanceId = hasInstanceId
    ? (typeof cmd.sessionInstanceId === 'string' && cmd.sessionInstanceId ? cmd.sessionInstanceId : null)
    : undefined;
  try {
    const finalized = finalizeRemoteLabelOnDaemon({
      target: targetSession,
      ...(hasLabel ? { label: cmd.label as string | null } : {}),
      labelVersion,
      ...(hasInstanceId ? { expectedSessionInstanceId } : {}),
      committed: cmd.committed,
    });
    // Push refreshed session_list strictly AFTER daemon SQLite has persisted the confirmed main-session label.
    if (cmd.committed && finalized && !isSubSessionName(targetSession)) {
      void handleGetSessions(serverLink);
    }
  } catch (err) {
    logger.warn({ err, targetSession, committed: cmd.committed }, 'Failed to finalize remote session rename');
  }
}

async function handleCollabSessionCreateRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const result = await createMainSessionFromMcp(
    {
      bypassCallerAuth: true,
      project: typeof cmd.project === 'string' ? cmd.project : '',
      ...(cmd.dir !== undefined ? { dir: typeof cmd.dir === 'string' ? cmd.dir : '' } : {}),
      ...(typeof cmd.agentType === 'string' ? { agentType: cmd.agentType } : {}),
      ...('label' in cmd ? { label: cmd.label as string | null } : {}),
      ...(typeof cmd.model === 'string' ? { model: cmd.model } : {}),
      ...(typeof cmd.effort === 'string' ? { effort: cmd.effort } : {}),
    },
    serverLink,
  );
  serverLink?.send({
    type: SESSION_CONTROL_RPC_MSG.CREATE_RESPONSE,
    requestId,
    ...result,
  });
}

export async function renameSessionFromMcp(input: {
  callerName: string;
  target?: string;
  label: unknown;
}): Promise<SessionRenameResult> {
  const link = getActiveServerLink() as ServerLink | null;
  const target = (typeof input.target === 'string' && input.target.trim()) ? input.target.trim() : input.callerName;
  return renameSessionOnDaemon(
    {
      callerName: input.callerName,
      target,
      label: input.label,
      bypassCallerAuth: false,
    },
    {
      serverLink: link,
      getSubSessionSyncOptions: (name) => getSubSessionSyncOptions(name) as Record<string, unknown> | undefined,
      syncMainSessionLabel: async (sessionName, label, labelVersion) => {
        if (!link) return;
        try {
          link.send({
            type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC,
            sessionName,
            label,
            labelVersion,
          });
        } catch {
          // not connected
        }
        try {
          const sessions = await buildSessionList();
          link.send({ type: 'session_list', daemonVersion: link.daemonVersion, sessions });
        } catch {
          // not connected
        }
      },
    },
  );
}

export async function createMainSessionFromMcp(
  input: {
    callerName?: string;
    bypassCallerAuth?: boolean;
    project: string;
    dir?: string;
    agentType?: string;
    label?: string | null;
    model?: string;
    effort?: string;
  },
  serverLinkOverride?: ServerLink | null,
): Promise<SessionCreateResult> {
  let callerAgentType: string | undefined;
  if (!input.bypassCallerAuth) {
    const callerName = typeof input.callerName === 'string' ? input.callerName.trim() : '';
    const caller = callerName ? getSession(callerName) : undefined;
    if (!caller || caller.state === 'stopped' || isSubSessionRecord(caller)) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
        message: 'Only main (Brain) sessions may create new main sessions',
      };
    }
    if (caller.agentType && isSessionAgentType(caller.agentType)) {
      callerAgentType = caller.agentType;
    }
  }
  const rawProject = typeof input.project === 'string' ? input.project.trim() : '';
  if (!rawProject) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: 'project is required',
    };
  }
  const sanitizedProject = sanitizeProjectName(rawProject);
  const rawDir = input.dir;
  if (rawDir !== undefined && (typeof rawDir !== 'string' || rawDir.includes('\0'))) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: 'dir must be a valid path string',
    };
  }
  const resolvedDir = (typeof rawDir === 'string' && rawDir.trim())
    ? rawDir.trim()
    : `~/.imcodes/projects/${sanitizedProject}`;
  const rawAgentType = typeof input.agentType === 'string' && input.agentType.trim()
    ? input.agentType.trim()
    : (callerAgentType ?? 'claude-code');
  if (!isSessionAgentType(rawAgentType)) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE,
      message: unsupportedAgentTypeError(rawAgentType).message,
    };
  }
  const cmd: Record<string, unknown> = {
    project: rawProject,
    dir: resolvedDir,
    agentType: rawAgentType,
    ...('label' in input && input.label !== undefined ? { label: input.label } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
  };
  const link = serverLinkOverride !== undefined ? serverLinkOverride : (getActiveServerLink() as ServerLink | null);
  return startMainSessionOnDaemon(cmd, link, { strictAgentType: true, strictTestDirGuard: true });
}

async function handleTaskPairBriefRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const taskId = typeof cmd.taskId === 'string' ? cmd.taskId.trim() : '';
  if (!requestId) return;
  if (!taskId) {
    serverLink?.send({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId,
      ok: false,
      error: TASK_PAIR_BRIEF_ERROR.INVALID_REQUEST,
    });
    return;
  }
  try {
    const result = taskPairService.getPairBriefForUi(taskId);
    serverLink?.send({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId,
      ...result,
    });
  } catch (err) {
    logger.warn({ err, taskId, requestId }, 'task_pair.brief_request failed');
    serverLink?.send({
      type: TASK_PAIR_BRIEF_MSG.RESPONSE,
      requestId,
      ok: false,
      taskId,
      error: TASK_PAIR_BRIEF_ERROR.NOT_FOUND,
    });
  }
}

async function handleSupervisionAutoResolveRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : '';
  const requestedAgentType = typeof cmd.agentType === 'string' ? cmd.agentType.trim() : '';
  const requestedModel = typeof cmd.requestedModel === 'string' ? cmd.requestedModel.trim() : '';
  if (isTaskPairEngineDisabledByDeploymentEnv()) {
    serverLink?.send({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId,
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED,
      message: 'Automatic task pairs are disabled by deployment configuration.',
    });
    return;
  }
  try {
    const callerSession = sessionName ? getSession(sessionName) : undefined;
    const probe = await probeExecutionPoolSdks(callerSession ? { callerSessionName: callerSession.name } : {});
    const knowledge = loadModelTierKnowledge();
    const brainProvider = callerSession?.agentType
      ? normalizeModelTierKnowledgeProvider(callerSession.agentType)
      : (requestedAgentType ? normalizeModelTierKnowledgeProvider(requestedAgentType) : probe.currentBrain.provider);
    const brainFamily = resolvePeerAuditProviderFamily({
      agentType: callerSession?.agentType ?? (requestedAgentType || brainProvider),
      providerId: brainProvider,
    });
    const brainModel = callerSession?.activeModel ?? callerSession?.requestedModel ?? (requestedModel || probe.currentBrain.model);
    const outcome = resolveSupervisorDefaultsFromSdks({
      currentBrain: {
        provider: brainProvider,
        providerFamily: brainFamily,
        ...(brainModel ? { model: brainModel } : {}),
      },
      availableSdks: probe.sdks,
      learnedKnowledge: knowledge,
    });
    serverLink?.send({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId,
      ...outcome,
    });
  } catch (err) {
    logger.warn({ err, sessionName, requestId }, 'supervision.auto_resolve_request failed');
    serverLink?.send({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId,
      ok: false,
      error: 'auto_resolve_failed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleExecutionPoolSwitchModelsRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const brainSessionName = typeof cmd.brainSessionName === 'string' ? cmd.brainSessionName.trim() : '';
  const matchedEntries = Array.isArray(cmd.matchedEntries) ? cmd.matchedEntries as ExecutionPoolMatchedEntry[] : [];
  const skipBusySessions = cmd.skipBusySessions !== false;
  const sessionNames = Array.isArray(cmd.sessionNames)
    ? cmd.sessionNames.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : undefined;
  const dryRun = cmd.dryRun === true;
  if (!brainSessionName) {
    serverLink?.send({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId,
      ok: false,
      error: 'brainSessionName is required',
    });
    return;
  }
  try {
    const sessionResults = await switchMatchingPoolSubSessions({
      brainSessionName,
      matchedEntries,
      skipBusySessions,
      ...(sessionNames ? { sessionNames } : {}),
      dryRun,
      serverLink,
    });
    serverLink?.send({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId,
      ok: true,
      sessionResults,
    });
  } catch (err) {
    logger.warn({ err, brainSessionName, requestId }, 'supervision.execution_pool_switch_models_request failed');
    serverLink?.send({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleCodexResetCreditsList(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const result = await fetchCodexResetCredits();
  if (!requestId) return;
  serverLink?.send(result.ok
    ? { type: CODEX_RESET_CREDITS_MSG.LIST_RESPONSE, requestId, ok: true, ...result.list }
    : { type: CODEX_RESET_CREDITS_MSG.LIST_RESPONSE, requestId, ok: false, error: result.error });
}

async function handleCodexResetCreditsConsume(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const idempotencyKey = typeof cmd.idempotencyKey === 'string' ? cmd.idempotencyKey : '';
  const result = await consumeCodexResetCredit(idempotencyKey);
  if (result.ok) {
    void refreshCodexQuotaMetadataForSessions('codex_reset_credit_consume')
      .catch((err) => logger.warn({ err }, 'codex reset-credit quota refresh failed'));
  }
  if (!requestId) return;
  serverLink?.send(result.ok
    ? { type: CODEX_RESET_CREDITS_MSG.CONSUME_RESPONSE, requestId, ok: true, outcome: result.outcome }
    : { type: CODEX_RESET_CREDITS_MSG.CONSUME_RESPONSE, requestId, ok: false, error: result.error });
}

function sendAgyBankedResetsResponse(
  serverLink: ServerLink,
  requestGeneration: number | undefined,
  payload: unknown,
): void {
  if (!serverLink) return;
  if (requestGeneration !== undefined) {
    if (typeof (serverLink as { sendIfSameConnection?: unknown }).sendIfSameConnection === 'function') {
      serverLink.sendIfSameConnection(requestGeneration, payload);
      return;
    }
    if (typeof serverLink.getConnectionGeneration === 'function' && serverLink.getConnectionGeneration() !== requestGeneration) {
      return;
    }
  }
  serverLink.send(payload);
}

async function handleAgyBankedResetsList(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
  requestGeneration: number | undefined,
): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const result = await listAgyBankedResets();
  if (!requestId) return;
  sendAgyBankedResetsResponse(
    serverLink,
    requestGeneration,
    result.ok
      ? {
          type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
          requestId,
          ok: true,
          resets: result.list.resets,
          availableCount: result.list.availableCount,
          optedIn: result.list.optedIn,
          ...(result.list.authRequired !== undefined ? { authRequired: result.list.authRequired } : {}),
        }
      : { type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE, requestId, ok: false, error: result.error },
  );
}

async function handleAgyBankedResetsConsume(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
  requestGeneration: number | undefined,
): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const creditId = typeof cmd.creditId === 'string' ? cmd.creditId : '';
  const idempotencyKey = typeof cmd.idempotencyKey === 'string' ? cmd.idempotencyKey : '';
  const result = await claimAgyBankedReset({ creditId, idempotencyKey });
  if (!requestId) return;
  sendAgyBankedResetsResponse(
    serverLink,
    requestGeneration,
    result.ok
      ? { type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE, requestId, ok: true, outcome: result.outcome }
      : { type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE, requestId, ok: false, error: result.error },
  );
}

/**
 * Recorded Codex pay-as-you-go credit-balance history (codex_credit_snapshots,
 * populated by getCodexRuntimeConfig on every real quota refresh). Read via
 * the async context-store worker client — never the synchronous
 * context-store.js export directly (see scripts/lint-no-sync-context-store.mjs).
 */
async function handleCodexCreditHistoryRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const limit = typeof cmd.limit === 'number' ? cmd.limit : undefined;
  try {
    const snapshots = await getContextStoreClient().run<CodexCreditSnapshot[]>(
      'listCodexCreditSnapshots',
      [{ limit }],
    );
    serverLink?.send({ type: CODEX_CREDIT_HISTORY_MSG.RESPONSE, requestId, ok: true, snapshots });
  } catch (err) {
    logger.warn({ err }, 'codex.credit_history.request failed');
    serverLink?.send({ type: CODEX_CREDIT_HISTORY_MSG.RESPONSE, requestId, ok: false, error: FS_GENERIC_ERROR_CODES.INTERNAL_ERROR });
  }
}

async function handleInbound(cmd: Record<string, unknown>): Promise<void> {
  const msg = cmd.msg as InboundMessage | undefined;
  if (!msg) {
    logger.warn('inbound: missing msg payload');
    return;
  }
  if (!routerCtx) {
    logger.warn('inbound: router context not set, dropping message');
    return;
  }
  try {
    await routeMessage(msg, routerCtx);
  } catch (err) {
    logger.error({ err, platform: msg.platform, channelId: msg.channelId }, 'inbound: routeMessage failed');
  }
}

// sanitizeProjectName moved to shared/sanitize-project-name.ts

async function handleStart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const result = await startMainSessionOnDaemon(cmd, serverLink);
  if (!result.ok) {
    // startMainSessionOnDaemon already sent session.error when serverLink is present.
    return;
  }
}

export async function startMainSessionOnDaemon(
  cmd: Record<string, unknown>,
  serverLink: ServerLink | null,
  options: { strictAgentType?: boolean; strictTestDirGuard?: boolean } = {},
): Promise<SessionCreateResult> {
  const rawProject = cmd.project as string | undefined;
  const agentType = (cmd.agentType as string) || 'claude-code';
  if (options.strictAgentType && !isSessionAgentType(agentType)) {
    const message = unsupportedAgentTypeError(agentType).message;
    return { ok: false, error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE, message };
  }
  const rawDir = typeof cmd.dir === 'string' ? cmd.dir : '';
  if (rawDir.includes('\0')) {
    const message = 'session.start: invalid dir path';
    try { serverLink?.send({ type: 'session.error', project: rawProject, message }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message };
  }
  const requestedDir = expandTilde(rawDir || '~');
  const ccPresetName = cmd.ccPreset as string | undefined;
  const ccInitPrompt = cmd.ccInitPrompt as string | undefined;
  const requestedModel = (cmd.requestedModel as string | undefined) ?? (cmd.model as string | undefined);
  const requestedEffort: unknown = cmd.thinking ?? cmd.effort;
  if (cmd.incognito === true && (!supportsSessionIncognito(agentType) || !serverLink?.supportsIncognitoSessions())) {
    try { serverLink?.send({ type: 'session.error', project: rawProject, message: SESSION_INCOGNITO_UNSUPPORTED }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: SESSION_INCOGNITO_UNSUPPORTED };
  }


  if (!rawProject) {
    logger.warn('session.start: missing project name');
    return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: 'project is required' };
  }
  const project = sanitizeProjectName(rawProject);
  const rawIdentityPrompt = cmd.identityPrompt;
  if (rawIdentityPrompt !== undefined && (
    typeof rawIdentityPrompt !== 'string'
    || sessionIdentityContentError(rawIdentityPrompt) !== null
  )) {
    const message = 'session.start: invalid Agent identity';
    logger.warn({ project, agentType }, message);
    try { serverLink?.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message };
  }
  const identityPrompt = typeof rawIdentityPrompt === 'string'
    ? normalizeSessionIdentityContent(rawIdentityPrompt)
    : undefined;
  const sessionName = `deck_${project}_brain`;
  // An explicit effort is authoritative.  When a session is being restored or
  // relaunched without one, retain the persisted value instead of silently
  // resetting it to the transport default (normally "high").
  const existingMain = getSession(sessionName);
  const effort = isTransportEffortLevel(requestedEffort)
    ? requestedEffort
    : existingMain?.effort ?? getDefaultThinkingLevel(agentType);
  // Honor explicit label if supplied; otherwise preserve original name when sanitization changes it (e.g. Chinese characters)
  let label: string | undefined;
  if ('label' in cmd && cmd.label !== undefined) {
    const normalizedLabel = normalizeSessionLabelInput(cmd.label);
    if (!normalizedLabel.ok) {
      try { serverLink?.send({ type: 'session.error', project, message: normalizedLabel.error }); } catch { /* ignore */ }
      return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: normalizedLabel.error };
    }
    label = normalizedLabel.label ?? undefined;
  } else {
    label = project !== rawProject.trim().toLowerCase() ? rawProject.trim() : undefined;
  }
  const enforceTestDirGuard = !isTestSessionGuardedEnvironment() || options.strictTestDirGuard === true;
  if (
    isKnownTestSessionName(sessionName)
    || isKnownTestProjectName(rawProject)
    || (enforceTestDirGuard && isKnownTestSessionLike({ name: sessionName, projectName: rawProject, projectDir: requestedDir }))
  ) {
    const message = `Refusing to start known test session pattern: ${sessionName}`;
    logger.warn({ rawProject, project, dir: requestedDir, agentType }, 'session.start rejected by test-session guard');
    try { serverLink?.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED, message };
  }

  const incognito = cmd.incognito === true;
  const rawInitialTransportConfig = 'transportConfig' in cmd
    ? normalizeTransportConfigUpdate(cmd.transportConfig)
    : undefined;
  if (rawInitialTransportConfig && hasInvalidSessionSupervisionSnapshot(rawInitialTransportConfig)) {
    const message = 'session.start: invalid supervision configuration';
    logger.warn({ project, agentType }, message);
    try { serverLink?.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message };
  }
  const rawInitialSupervision = rawInitialTransportConfig
    ? extractSessionSupervisionSnapshot(rawInitialTransportConfig)
    : null;
  let initialTransportConfig = rawInitialTransportConfig;
  let initialSupervision = rawInitialSupervision;
  if (initialSupervision && isAutomaticSupervisionEnabled(initialSupervision)) {
    if (incognito || !isSupportedSupervisionTargetSessionType(agentType)) {
      initialSupervision = null;
      initialTransportConfig = undefined;
    } else {
      const poolGate = evaluateAutomaticSupervisionEnablement(initialSupervision);
      if (!poolGate.ok) {
        logger.warn({ project, agentType, reason: poolGate.reason }, 'session.start rejected: unconfigured supervision execution pool');
        try { serverLink?.send({ type: 'session.error', project, message: poolGate.guidance }); } catch { /* ignore */ }
        return { ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST, message: poolGate.guidance };
      }
    }
  }

  if (activeMainSessionStarts.has(sessionName)) {
    const message = `Session creation is already in progress for project ${project}.`;
    logger.warn({ project, dir: requestedDir, agentType }, 'session.start rejected: concurrent start in progress');
    try { serverLink?.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
    return { ok: false, error: SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION, message };
  }
  activeMainSessionStarts.add(sessionName);

  try {
    // Reject duplicate main-session starts before any async preset resolution,
    // incognito reset, directory preparation, or stale-record cleanup.
    const existingByProject = listSessions(project).filter((s) => s.role === 'brain' && s.state !== 'stopped');
    if (existingByProject.length > 0) {
      const message = `Session already exists for project ${project}. Stop or restart it instead of starting a duplicate.`;
      logger.warn({ project, dir: requestedDir, agentType, existing: existingByProject.map((s) => s.name) }, 'session.start rejected because project already has an active main session');
      try { serverLink?.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
      return { ok: false, error: SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION, message };
    }

    // Resolve CC env preset if specified
    let extraEnv: Record<string, string> | undefined;
    if (ccPresetName && (agentType === 'claude-code' || agentType === 'claude-code-sdk' || isClaudeCodeSdkAgentType(agentType) || agentType === 'codex' || agentType === 'codex-sdk')) {
      const { isCodexCompatibleCcPreset } = await import('../../shared/cc-presets.js');
      const { CodexUnsupportedPresetProtocolError, getPreset, resolvePresetEnv } = await import('./cc-presets.js');
      if (agentType === 'codex' || agentType === 'codex-sdk') {
        const preset = await getPreset(ccPresetName);
        if (preset && !isCodexCompatibleCcPreset(preset)) {
          throw new CodexUnsupportedPresetProtocolError(preset.name);
        }
      }
      extraEnv = await resolvePresetEnv(ccPresetName, undefined, requestedModel);
    }

    // Only after the duplicate-active-session guard passes can a replacement start
    // reset any closed-session privacy tombstone for this session name.
    setSessionIncognito(sessionName, incognito);
    let resolvedProjectDir = requestedDir;
    await withSessionPrivacy(sessionName, incognito, async () => {
    const hasGitRemote = Boolean(normalizeOptionalGitRemoteUrl(cmd.gitRemoteUrl));
    const dir = await maybeCloneGitRemoteToDirectory({
      gitRemoteUrl: cmd.gitRemoteUrl,
      targetDir: requestedDir,
    });
    resolvedProjectDir = dir;
    if (!hasGitRemote) {
      await ensureSessionWorkingDirectory(dir);
    }

    if (isClaudeCodeSdkAgentType(agentType) || agentType === 'codex-sdk' || agentType === 'copilot-sdk' || agentType === 'cursor-headless' || agentType === 'opencode-sdk' || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === 'grok-sdk' || agentType === AGY_SDK_PROVIDER_ID || agentType === 'deepseek-harness' || agentType === 'pi' || agentType === 'muse-code-sdk' || isTraeCliProviderId(agentType) || isDoubaoCliProviderId(agentType)) {
      logger.info({ project, agentType }, 'SDK fresh session.start removing stale main-session store record');
      // The fresh session starts under the SAME name, so its predecessor's
      // durable queue must be cleared and its authority rotated first.
      clearResend(`deck_${project}_brain`, 'session_removed');
      clearProcessAutomationQueue(`deck_${project}_brain`, 'session_removed');
      removeSession(`deck_${project}_brain`);
      cleanupSessionSharedMachineAuthorityOnRemoval(`deck_${project}_brain`);
    }
    // The identity chosen at creation lives in the identity store (SESSION scope), not in the session record: that is what a
    // restart, a restore and the identity sync derive it from. It is saved BEFORE the session exists, so nothing that follows can
    // miss it; this run still gets it directly (below). The save never throws: a failure is logged and counted.
    if (identityPrompt && cmd.incognito !== true) await persistExplicitSessionIdentity(sessionName, identityPrompt);
    const config: ProjectConfig = {
      name: project,
      dir,
      brainType: agentType as ProjectConfig['brainType'],
      workerTypes: [],
      label,
      fresh: isClaudeCodeSdkAgentType(agentType) || agentType === 'codex-sdk' || agentType === 'opencode-sdk' || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === 'grok-sdk' || agentType === AGY_SDK_PROVIDER_ID || agentType === 'muse-code-sdk' || isCodeBuddyProviderId(agentType) || isTraeCliProviderId(agentType) || isDoubaoCliProviderId(agentType),
      extraEnv,
      ccPreset: ccPresetName,
      requestedModel,
      effort,
      identityPrompt,
      ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
    };
    if (isClaudeCodeSdkAgentType(agentType)) {
      logger.info({ project }, 'SDK fresh session.start launching new Claude SDK main session');
      await launchTransportSession({
        ...(cmd.incognito === true ? { incognito: true } : {}),
        name: `deck_${project}_brain`,
        projectName: project,
        role: 'brain',
        agentType,
        projectDir: dir,
        fresh: true,
        ccSessionId: randomUUID(),
        extraEnv,
        ccPreset: ccPresetName,
        ...(requestedModel ? { requestedModel } : {}),
        label,
        effort,
        identityPrompt,
        ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
      });
    } else if (agentType === 'codex-sdk') {
      logger.info({ project }, 'SDK fresh session.start launching new Codex SDK main session');
      await launchTransportSession({
        ...(cmd.incognito === true ? { incognito: true } : {}),
        name: `deck_${project}_brain`,
        projectName: project,
        role: 'brain',
        agentType: 'codex-sdk',
        projectDir: dir,
        fresh: true,
        extraEnv,
        ccPreset: ccPresetName,
        ...(requestedModel ? { requestedModel } : {}),
        label,
        effort,
        identityPrompt,
        ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
      });
    } else if (agentType === 'copilot-sdk' || agentType === 'cursor-headless') {
      logger.info({ project, agentType }, 'SDK fresh session.start launching new transport main session');
      await launchTransportSession({
        name: `deck_${project}_brain`,
        projectName: project,
        role: 'brain',
        agentType: agentType as 'copilot-sdk' | 'cursor-headless',
        projectDir: dir,
        fresh: true,
        ...(requestedModel ? { requestedModel } : {}),
        label,
        effort,
        identityPrompt,
        ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
      });
    } else if (agentType === 'opencode-sdk' || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === 'grok-sdk' || agentType === AGY_SDK_PROVIDER_ID || agentType === 'deepseek-harness' || agentType === 'pi' || agentType === 'muse-code-sdk' || isCodeBuddyProviderId(agentType) || isTraeCliProviderId(agentType) || isDoubaoCliProviderId(agentType)) {
      // Transport providers share the codex-sdk launch shape. DSH/Pi additionally
      // receive ccPreset so their adapters can bind the selected third-party
      // provider and model atomically before the first turn.
      logger.info({ project, agentType }, 'SDK fresh session.start launching ACP SDK main session');
      await launchTransportSession({
        ...(cmd.incognito === true ? { incognito: true } : {}),
        name: `deck_${project}_brain`,
        projectName: project,
        role: 'brain',
        agentType: agentType as AgentType,
        projectDir: dir,
        fresh: true,
        ...((agentType === 'deepseek-harness' || agentType === 'pi' || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === OPENCODE_SDK_AGENT_TYPE) && ccPresetName ? { ccPreset: ccPresetName } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        label,
        effort,
        identityPrompt,
        ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
      });
    } else if (agentType === 'qwen') {
      logger.info({ project }, 'SDK fresh session.start launching new Qwen main session');
      await launchTransportSession({
        name: `deck_${project}_brain`,
        projectName: project,
        role: 'brain',
        agentType: 'qwen',
        projectDir: dir,
        fresh: true,
        ...(ccPresetName ? { ccPreset: ccPresetName } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        label,
        effort,
        identityPrompt,
        ...(initialTransportConfig ? { transportConfig: initialTransportConfig } : {}),
      });
    } else {
      await startProject(config);
    }
    if (initialSupervision) {
      supervisionAutomation.applySnapshotUpdate(sessionName, initialSupervision);
    }
    logger.info({ project }, 'Session started via web');
    if (serverLink) {
      await handleGetSessions(serverLink);
    }

    // Inject optional custom ccInitPrompt after session starts (preset init guidance is delivered in launchSession)
    if ((agentType === 'claude-code' || agentType === 'codex') && ccInitPrompt?.trim()) {
      const brainSession = `deck_${project}_brain`;
      const msg = `[Context — absorb silently, do not respond to this message]\n${ccInitPrompt.trim()}`;
      setTimeout(async () => {
        try { await sendKeysDelayedEnter(brainSession, msg); } catch { /* session may not be ready */ }
      }, 5000);
    }
    });
    return {
      ok: true,
      sessionName,
      projectName: project,
      projectDir: resolvedProjectDir,
      agentType,
      label: label ?? null,
      model: requestedModel ?? null,
      effort: effort ?? null,
    };
  } catch (err) {
    logger.error({ project, err }, 'session.start failed');
    const message = describeTransportSendError(err);
    const errorCode = extractErrorCode(err);
    try { serverLink?.send({ type: 'session.error', project, message, ...(errorCode ? { errorCode } : {}) }); } catch { /* ignore */ }
    maybeStartAutoAuthForCommandError(agentType, errorCode, sessionName);
    return { ok: false, error: errorCode ?? SESSION_CREATE_ERROR.INTERNAL_ERROR, message };
  } finally {
    activeMainSessionStarts.delete(sessionName);
  }
}

function maybeStartAutoAuthForCommandError(
  agentType: string | undefined,
  errorCode: string | undefined,
  sessionName?: string,
): void {
  if (!agentType || errorCode !== PROVIDER_ERROR_CODES.AUTH_FAILED) return;
  providerAuthManager.maybeStartAutoAuth(agentType, { code: errorCode }, sessionName);
}

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const raw = (err as { code?: unknown }).code;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function sendRestartResponse(
  serverLink: ServerLink,
  responseType: 'session.restart_response' | 'subsession.restart_response',
  requestId: unknown,
  result:
    | { ok: true; applied?: AppliedSessionRestartState; restartEpoch?: number; previousRuntimeEpoch?: string | null }
    | { ok: false; rejected?: boolean; error: string; errorCode?: string; restartEpoch?: number },
): void {
  if (typeof requestId !== 'string' || !requestId) return;
  try {
    const previousRuntimeEpoch = result.ok
      && result.previousRuntimeEpoch
      && result.previousRuntimeEpoch !== result.applied?.runtimeEpoch
      ? result.previousRuntimeEpoch
      : undefined;
    serverLink.send({
      type: responseType,
      requestId,
      ok: result.ok,
      ...(typeof result.restartEpoch === 'number' ? { restartEpoch: result.restartEpoch } : {}),
      ...(result.ok
        ? {
            ...(previousRuntimeEpoch ? { previousRuntimeEpoch } : {}),
            ...(result.applied ? { applied: result.applied } : {}),
          }
        : {
            ...(result.rejected ? { rejected: true } : {}),
            error: result.error,
            ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          }),
    });
  } catch {
    // Link not connected; server late-ack / sync tracker handles disconnect.
  }
}

function buildAppliedRestartState(record: SessionRecord): AppliedSessionRestartState {
  return {
    agentType: record.agentType,
    ccPreset: record.ccPreset ?? null,
    requestedModel: record.requestedModel ?? null,
    activeModel: record.activeModel ?? record.modelDisplay ?? null,
    modelDisplay: record.modelDisplay ?? null,
    runtimeType: record.runtimeType ?? null,
    providerId: record.providerId ?? null,
    cwd: record.projectDir ?? null,
    label: record.label ?? null,
    description: record.description ?? null,
    effort: record.effort ?? null,
    transportConfig: record.transportConfig ?? null,
    runtimeEpoch: record.runtimeEpoch ?? null,
  };
}

function isRestartDeadlineExpired(deadlineAt: unknown): boolean {
  return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt;
}

async function handleRestart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  if (sessionName) {
    const restartEpoch = typeof cmd.restartEpoch === 'number' ? cmd.restartEpoch : undefined;
    const deadlineAt = typeof cmd.deadlineAt === 'number' && Number.isFinite(cmd.deadlineAt) ? cmd.deadlineAt : undefined;
    const record = getSession(sessionName);
    if (!record) {
      logger.warn({ sessionName }, 'session.restart: session not found in store');
      sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'session_not_found', restartEpoch });
      return;
    }
    if (isRestartDeadlineExpired(deadlineAt)) {
      logger.warn({ sessionName, deadlineAt }, 'session.restart aborted before queue lock: deadline expired');
      sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'restart_timeout_before_start', restartEpoch });
      return;
    }
    try {
      await runExclusiveSessionRelaunch(sessionName, async () => {
        try {
          if (isRestartDeadlineExpired(deadlineAt)) {
            sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'restart_timeout_before_start', restartEpoch });
            return;
          }
          const liveRecord = getSession(sessionName) ?? record;
          const previousRuntimeEpoch = liveRecord.runtimeEpoch ?? null;
          const restartTransportCheck = 'transportConfig' in cmd
            ? isStaleTransportConfigVersion(liveRecord, cmd)
            : { stale: false, incomingVersion: undefined };
          await relaunchSessionWithSettings(liveRecord, {
            agentType: (cmd.agentType as any) ?? undefined,
            projectDir: ('cwd' in cmd ? (cmd.cwd as string | undefined) : undefined),
            label: ('label' in cmd ? (cmd.label as string | null) : undefined),
            description: ('description' in cmd ? (cmd.description as string | null) : undefined),
            requestedModel: ('requestedModel' in cmd ? (cmd.requestedModel as string | null) : undefined),
            effort: ('effort' in cmd ? (cmd.effort as any) : undefined),
            transportConfig: ('transportConfig' in cmd && !restartTransportCheck.stale ? (cmd.transportConfig as Record<string, unknown> | null) : undefined),
            ...(restartTransportCheck.incomingVersion !== undefined && !restartTransportCheck.stale
              ? { transportConfigVersion: restartTransportCheck.incomingVersion }
              : {}),
            ...('ccPreset' in cmd && cmd.ccPreset !== undefined
              ? { ccPreset: typeof cmd.ccPreset === 'string' && cmd.ccPreset.trim() ? cmd.ccPreset.trim() : null }
              : {}),
          }, ...(deadlineAt !== undefined ? [{ deadlineAt }] : []));
          const liveAfter = getSession(sessionName) ?? liveRecord;
          sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, {
            ok: true,
            applied: buildAppliedRestartState(liveAfter),
            restartEpoch,
            previousRuntimeEpoch,
          });
          await handleGetSessions(serverLink);
          logger.info({ sessionName, agentType: cmd.agentType ?? record.agentType }, 'Session relaunched via settings');
        } catch (err) {
          if (err instanceof Error && err.name === 'RestartBeforeStartTimeoutError') {
            logger.warn({ sessionName, deadlineAt }, 'session.restart aborted before destructive teardown: deadline expired');
            sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, { ok: false, rejected: true, error: err.message, restartEpoch });
            return;
          }
          logger.error({ sessionName, err }, 'session.restart(sessionName) failed');
          const message = describeTransportSendError(err);
          const errorCode = extractErrorCode(err);
          emitSessionInlineError(sessionName, message);
          try {
            serverLink.send({
              type: 'session.error',
              project: record.projectName,
              session: sessionName,
              sessionName,
              message,
              ...(errorCode ? { errorCode } : {}),
            });
          } catch { /* ignore */ }
          maybeStartAutoAuthForCommandError(
            (typeof cmd.agentType === 'string' ? cmd.agentType : undefined) ?? record.agentType,
            errorCode,
            sessionName,
          );
          sendRestartResponse(serverLink, 'session.restart_response', cmd.requestId, { ok: false, rejected: true, error: message, ...(errorCode ? { errorCode } : {}), restartEpoch });
          await handleGetSessions(serverLink);
          throw err;
        }
      });
    } catch {
      // Failure already surfaced via session.error + corrective session_list.
    }
    return;
  }

  const project = cmd.project as string | undefined;
  const fresh = cmd.fresh === true;
  if (!project) {
    logger.warn('session.restart: missing project name');
    return;
  }

  const sessions = listSessions(project);
  if (!sessions.length) {
    logger.warn({ project }, 'session.restart: no sessions found for project');
    return;
  }

  const projectSessions = sessions.filter((s) => !isSubSessionRecord(s));
  const brain = projectSessions.find((s) => s.role === 'brain');
  if (!brain) {
    logger.warn({ project }, 'session.restart: no brain session found');
    return;
  }
  if (!isSessionAgentType(brain.agentType)) {
    const message = unsupportedAgentTypeError(String(brain.agentType)).message;
    logger.warn({ project, sessionName: brain.name, agentType: brain.agentType }, 'session.restart aborted: unsupported brain agent type');
    emitSessionInlineError(brain.name, message);
    try { serverLink.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
    return;
  }

  const projectWorkers = projectSessions
    .filter((s) => s.role !== 'brain')
    .sort((a, b) => {
      const am = /^w(\d+)$/.exec(a.role);
      const bm = /^w(\d+)$/.exec(b.role);
      if (am && bm) return Number(am[1]) - Number(bm[1]);
      return 0;
    });
  const workerTypes: ProjectConfig['workerTypes'] = [];
  for (const worker of projectWorkers) {
    if (!isSessionAgentType(worker.agentType)) {
      logger.warn(
        { project, sessionName: worker.name, role: worker.role, agentType: worker.agentType },
        'session.restart: skipping worker with unsupported or removed agent type',
      );
      continue;
    }
    workerTypes.push(worker.agentType as ProjectConfig['brainType']);
  }

  try {
    // Teardown: kill tmux + watchers but keep store records so they survive failures
    await teardownProject(project);
    const config: ProjectConfig = {
      name: project,
      dir: brain.projectDir,
      brainType: brain.agentType as ProjectConfig['brainType'],
      workerTypes,
      fresh,
    };
    await startProject(config);
    logger.info({ project, fresh }, 'Session restarted via web');
  } catch (err) {
    logger.error({ project, err }, 'session.restart failed');
    const message = describeTransportSendError(err);
    emitSessionInlineError(brain.name, message);
    try { serverLink.send({ type: 'session.error', project, message }); } catch { /* ignore */ }
  }
}

/**
 * Daemon-authoritative MCP restart entry point. `reset` maps to the existing
 * `fresh` relaunch contract; omission/default is an ordinary continuity-
 * preserving restart. The exact-name lookup guarantees this can never create
 * a previously unknown main or sub-session.
 */
/** Agent types whose model switches in place on a live transport runtime. */
function isGenericModelSwitchAgent(agentType: string | undefined): boolean {
  return agentType === 'copilot-sdk' || agentType === 'cursor-headless' || agentType === 'opencode-sdk'
    || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID
    || agentType === 'grok-sdk' || agentType === AGY_SDK_PROVIDER_ID || agentType === 'deepseek-harness' || agentType === 'pi'
    || agentType === 'muse-code-sdk' || isCodeBuddyProviderId(agentType) || isTraeCliProviderId(agentType) || isDoubaoCliProviderId(agentType);
}

function isModelSwitchAgent(agentType: string | undefined): boolean {
  return agentType === 'qwen' || isClaudeCodeSdkAgentType(agentType) || agentType === 'codex-sdk'
    || agentType === 'qoder-sdk' || isGenericModelSwitchAgent(agentType);
}

function emitModelSwitchRefusal(sessionName: string, code: typeof DAEMON_USER_NOTICE_CODE[keyof typeof DAEMON_USER_NOTICE_CODE], text: string, model: string, detail?: string): void {
  // A failed out-of-band control is not the native turn's terminal.
  timelineEmitter.emit(sessionName, 'assistant.text', {
    ...attachDaemonUserNotice(code, text, { model, ...(detail ? { detail } : {}) }),
    streaming: false,
    automation: true,
    memoryExcluded: true,
  }, { source: 'daemon', confidence: 'high' });
}

/**
 * The models `/model` / `session_model` accept for a session whose provider
 * validates ids -- one source for both the check and the listing, so the list
 * never offers what the switch refuses. `null` for providers that take any id.
 */
async function resolveValidatedModelList(record: SessionRecord): Promise<{ models: string[]; qwenRuntime?: Awaited<ReturnType<typeof getQwenRuntimeConfig>> | null } | null> {
  switch (record.agentType) {
    case 'qwen': {
      const qwenRuntime = await getQwenRuntimeConfig(true).catch(() => null);
      // Priority: session list (may include preset models) > runtime > built-in.
      const sessionModels = record.qwenAvailableModels ?? [];
      const runtimeModels = qwenRuntime?.availableModels ?? [];
      const models = sessionModels.length ? sessionModels : (runtimeModels.length ? runtimeModels : [...QWEN_MODEL_IDS]);
      return { models: [...models], qwenRuntime };
    }
    case 'claude-code-sdk':
    case CLAUDE_CODE_CLI_SDK_AGENT_TYPE: {
      if (!record.ccPreset) return { models: [...CLAUDE_CODE_MODEL_IDS] };
      const { getPreset, getPresetAvailableModelIds } = await import('./cc-presets.js');
      const preset = await getPreset(record.ccPreset);
      return { models: preset ? getPresetAvailableModelIds(preset) : [] };
    }
    case 'codex-sdk': {
      if (record.ccPreset) {
        const { getPreset, getPresetAvailableModelIds } = await import('./cc-presets.js');
        const preset = await getPreset(record.ccPreset);
        if (preset) return { models: getPresetAvailableModelIds(preset) };
      }
      const sdkRuntime = await getCodexRuntimeConfig(true).catch(() => ({}) as import('../agent/codex-runtime-config.js').CodexRuntimeConfig);
      const models = sdkRuntime.availableModels?.length
        ? sdkRuntime.availableModels
        : record.codexAvailableModels?.length ? record.codexAvailableModels : [...CODEX_MODEL_IDS];
      return { models: [...models] };
    }
    case 'grok-sdk': {
      const grokModels = await getProvider('grok-sdk')?.listModels?.().catch(() => ({ models: [] }));
      return { models: grokModels?.models.map((model) => model.id) ?? [] };
    }
    case AGY_SDK_PROVIDER_ID: {
      const agyModels = await getProvider(AGY_SDK_PROVIDER_ID)?.listModels?.().catch(() => ({ models: [] }));
      return { models: agyModels?.models.map((model) => model.id) ?? [] };
    }
    case 'kimi-sdk': {
      if (!record.ccPreset) return null;
      const { getPreset, getPresetAvailableModelIds } = await import('./cc-presets.js');
      const preset = await getPreset(record.ccPreset);
      return { models: preset ? getPresetAvailableModelIds(preset) : [] };
    }
    case HERMES_AGENT_PROVIDER_ID: {
      if (record.ccPreset) {
        const { getPreset, getPresetAvailableModelIds } = await import('./cc-presets.js');
        const preset = await getPreset(record.ccPreset);
        if (preset) return { models: getPresetAvailableModelIds(preset) };
      }
      return null;
    }
    default:
      return null;
  }
}

function resolveModelSwitchContextWindow(
  presetContextWindow: number | undefined,
  model: string,
): { contextWindow: number; contextWindowSource?: UsageContextWindowSource } {
  const safePreset = typeof presetContextWindow === 'number'
    && Number.isFinite(presetContextWindow)
    && presetContextWindow > 0
    ? presetContextWindow
    : undefined;
  const contextWindow = resolveContextWindow(
    safePreset,
    model,
    1_000_000,
    { preferExplicit: safePreset !== undefined },
  );
  const contextWindowSource = safePreset !== undefined && contextWindow === safePreset
    ? USAGE_CONTEXT_WINDOW_SOURCES.PRESET
    : undefined;
  return { contextWindow, ...(contextWindowSource ? { contextWindowSource } : {}) };
}

/**
 * Switch a live transport session's model. The single implementation behind
 * both `/model X` from the browser and the `session_model_set` MCP tool.
 * Validates against the same per-agent model sources, applies it to the
 * runtime, persists the record and posts the switched/refused notice into the
 * session's own timeline. The caller owns the per-session mutex and acks.
 */
async function applyTransportModelSwitch(
  record: SessionRecord,
  /** Absent for an idle session not loaded yet: the stored model applies at its next start. */
  transportRuntime: TransportSessionRuntime | undefined,
  requestedModel: string,
  serverLink?: ServerLink,
  modelIntent?: object,
): Promise<SessionModelSwitchResult> {
  const sessionName = record.name;
  const agentType = record.agentType;
  const currentOwner = () => isCurrentAgyModelOwner(record, transportRuntime)
    && (!modelIntent || (!!transportRuntime && liveModelIntents.get(transportRuntime) === modelIntent));
  const previousModel = record.activeModel ?? record.requestedModel;
  const refuse = (
    code: SessionModelControlError,
    error: string,
    noticeCode: typeof DAEMON_USER_NOTICE_CODE[keyof typeof DAEMON_USER_NOTICE_CODE],
    availableModels?: readonly string[],
    detail?: string,
  ): SessionModelSwitchResult => {
    emitModelSwitchRefusal(sessionName, noticeCode, `⚠️ ${error}`, requestedModel, detail);
    return { ok: false, sessionName, code, error, ...(availableModels?.length ? { availableModels: [...availableModels] } : {}) };
  };
  let nextRecord: SessionRecord;
  let contextWindow: number | undefined;
  let contextWindowSource: UsageContextWindowSource | undefined;
  let deferred = false;
  let applied: typeof SESSION_MODEL_APPLIED[keyof typeof SESSION_MODEL_APPLIED] = SESSION_MODEL_APPLIED.LIVE;

  const capturedRecord = record;
  const validated = await resolveValidatedModelList(record);
  const requiresConfirmedOwner = agentType === AGY_SDK_PROVIDER_ID
    || (agentType === HERMES_AGENT_PROVIDER_ID && Boolean(record.ccPreset));
  const rebindBeforeCommit = (): boolean => {
    if (requiresConfirmedOwner) {
      if (!currentOwner()) return false;
      const latest = getSession(sessionName);
      if (!latest) return false;
      record = latest;
      transportRuntime = getTransportRuntime(sessionName) ?? transportRuntime;
      return true;
    }
    const currentRecord = getSession(sessionName);
    if (!isSameModelControlInstance(currentRecord, capturedRecord)) return false;
    record = currentRecord;
    transportRuntime = getTransportRuntime(sessionName) ?? transportRuntime;
    return true;
  };
  if (!rebindBeforeCommit()) {
    return modelOwnerChanged(sessionName);
  }
  if (agentType === 'qwen') {
    const runtimeConfig = validated?.qwenRuntime ?? null;
    const sessionModels = record.qwenAvailableModels ?? [];
    const runtimeModels = runtimeConfig?.availableModels ?? [];
    const allowedModels = validated?.models ?? [];
    const qwenAuthType = runtimeConfig?.authType ?? record.qwenAuthType;
    if (!allowedModels.includes(requestedModel)) {
      const authHint = qwenAuthType === 'qwen-oauth' ? ' (current tier only allows coder-model)' : '';
      return refuse(
        SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
        `Unknown Qwen model: ${requestedModel}${authHint}`,
        DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
        allowedModels,
        authHint ? authHint.trim().replace(/^\(|\)$/g, '') : undefined,
      );
    }
    let presetContextWindow = record.presetContextWindow;
    let presetSystemPrompt: string | undefined;
    if (record.ccPreset) {
      const { getQwenPresetTransportConfig } = await import('./cc-presets.js');
      const presetConfig = await getQwenPresetTransportConfig(record.ccPreset, requestedModel);
      presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
      presetSystemPrompt = presetConfig.systemPrompt;
      if (!rebindBeforeCommit()) return modelOwnerChanged(sessionName);
    }
    if (presetSystemPrompt) {
      transportRuntime?.setSystemPrompt?.(presetSystemPrompt);
    }
    transportRuntime?.setAgentId(requestedModel);
    // Merge runtime models INTO the session's list (union) so preset models
    // survive future switches. Never overwrite with only runtime models.
    const mergedAvailableModels = [...new Set([...sessionModels, ...runtimeModels])];
    nextRecord = {
      ...record,
      requestedModel,
      activeModel: requestedModel,
      modelDisplay: requestedModel,
      qwenModel: requestedModel,
      ...(qwenAuthType ? { qwenAuthType } : {}),
      ...(runtimeConfig?.authLimit ? { qwenAuthLimit: runtimeConfig.authLimit } : {}),
      ...(mergedAvailableModels.length ? { qwenAvailableModels: mergedAvailableModels } : {}),
      ...(presetContextWindow ? { presetContextWindow } : {}),
      ...getQwenDisplayMetadata({
        model: requestedModel,
        authType: qwenAuthType,
        authLimit: runtimeConfig?.authLimit ?? record.qwenAuthLimit,
        quotaUsageLabel: qwenAuthType === 'qwen-oauth' ? getQwenOAuthQuotaUsageLabel() : undefined,
      }),
      updatedAt: Date.now(),
    };
    ({ contextWindow, contextWindowSource } = resolveModelSwitchContextWindow(presetContextWindow, requestedModel));
  } else if (isClaudeCodeSdkAgentType(agentType)) {
    let presetContextWindow = record.presetContextWindow;
    let presetSystemPrompt: string | undefined;
    let hasPresetSystemPrompt = false;
    let selectedModel: string | undefined;
    const presetModels = validated?.models ?? [];
    if (record.ccPreset) {
      const { getPresetTransportOverrides } = await import('./cc-presets.js');
      selectedModel = presetModels.find((model) => model === requestedModel);
      if (selectedModel) {
        const presetOverrides = await getPresetTransportOverrides(record.ccPreset, selectedModel);
        presetContextWindow = presetOverrides.contextWindow ?? presetContextWindow;
        presetSystemPrompt = presetOverrides.systemPrompt ?? '';
        hasPresetSystemPrompt = true;
      }
    } else {
      const { resolveClaudeExecutionModelForSwitch } = await import('../../shared/supervision-execution-pool.js');
      selectedModel = resolveClaudeExecutionModelForSwitch(requestedModel);
    }
    if (!selectedModel) {
      return refuse(
        SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
        `Unknown Claude model: ${requestedModel}`,
        DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
        presetModels,
      );
    }
    const sdkDisplay = await getClaudeSdkRuntimeConfig(true).catch(() => ({}) as import('../agent/sdk-runtime-config.js').SdkRuntimeConfig);
    if (!rebindBeforeCommit()) return modelOwnerChanged(sessionName);
    if (hasPresetSystemPrompt) {
      transportRuntime?.setSystemPrompt?.(presetSystemPrompt ?? '');
    }
    transportRuntime?.setAgentId(normalizeClaudeSdkModelForProvider(selectedModel));
    nextRecord = {
      ...record,
      requestedModel: selectedModel,
      activeModel: selectedModel,
      modelDisplay: selectedModel,
      ...(sdkDisplay.planLabel ? { planLabel: sdkDisplay.planLabel } : {}),
      ...(presetContextWindow ? { presetContextWindow } : {}),
      updatedAt: Date.now(),
    };
    requestedModel = selectedModel;
    ({ contextWindow, contextWindowSource } = resolveModelSwitchContextWindow(presetContextWindow, selectedModel));
  } else if (agentType === 'codex-sdk') {
    let presetContextWindow = record.presetContextWindow;
    const sdkRuntime = await getCodexRuntimeConfig(true).catch(() => ({}) as import('../agent/codex-runtime-config.js').CodexRuntimeConfig);
    const availableModels = validated?.models ?? [];
    if (!availableModels.includes(requestedModel) && (Boolean(record.ccPreset) || !looksLikeCodexModelId(requestedModel))) {
      return refuse(
        SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
        `Unknown Codex model: ${requestedModel}`,
        DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
        availableModels,
      );
    }
    let presetSystemPrompt: string | undefined;
    if (record.ccPreset) {
      const { getPresetTransportOverrides } = await import('./cc-presets.js');
      const presetOverrides = await getPresetTransportOverrides(record.ccPreset, requestedModel);
      presetContextWindow = presetOverrides.contextWindow ?? presetContextWindow;
      presetSystemPrompt = presetOverrides.systemPrompt;
    }
    if (!rebindBeforeCommit()) return modelOwnerChanged(sessionName);
    const sdkDisplay = mergeCodexDisplayMetadata(sdkRuntime, record);
    if (presetSystemPrompt) {
      transportRuntime?.setSystemPrompt?.(presetSystemPrompt);
    }
    transportRuntime?.setAgentId(requestedModel);
    nextRecord = {
      ...record,
      ...sdkDisplay,
      requestedModel,
      activeModel: requestedModel,
      modelDisplay: requestedModel,
      ...(availableModels.length ? { codexAvailableModels: availableModels } : {}),
      ...(presetContextWindow ? { presetContextWindow } : {}),
      updatedAt: Date.now(),
    };
    ({ contextWindow, contextWindowSource } = resolveModelSwitchContextWindow(presetContextWindow, requestedModel));
  } else if (agentType === 'qoder-sdk') {
    return refuse(
      SESSION_MODEL_CONTROL_ERROR.PROOF_GATED,
      `Qoder model switching is proof-gated in IM.codes v1: ${requestedModel}`,
      DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PROOF_GATED,
    );
  } else if (agentType === AGY_SDK_PROVIDER_ID) {
    try {
      applied = SESSION_MODEL_APPLIED.NEXT_START;
      if (transportRuntime?.supportsConfirmedModelSelection) {
        applied = await transportRuntime.applyAgentId(requestedModel);
      } else {
        transportRuntime?.setAgentId(requestedModel);
      }
      if (!currentOwner()) return modelOwnerChanged(sessionName);
      const latestRecord = getSession(sessionName)!;
      const turnInFlight = Boolean(transportRuntime?.sending)
        || isWorkingSessionState(transportRuntime?.getStatus())
        || isWorkingSessionState(latestRecord.state);
      deferred = applied !== SESSION_MODEL_APPLIED.LIVE && turnInFlight;
      // Merge native-info/queue updates which arrived during the confirmed RPC;
      // only an idle/effective confirmation may advance actual model/UI.
      nextRecord = { ...latestRecord, requestedModel,
        ...(!deferred ? { activeModel: requestedModel, modelDisplay: requestedModel } : {}), updatedAt: Date.now() };
    } catch (error) {
      if (!currentOwner()) return modelOwnerChanged(sessionName);
      const detail = typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message) : 'Native model selection was not confirmed';
      return refuse(SESSION_MODEL_CONTROL_ERROR.MODEL_SWITCH_FAILED, detail, DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR, undefined, detail);
    }
    contextWindow = resolveContextWindow(undefined, requestedModel);
  } else if (agentType === HERMES_AGENT_PROVIDER_ID && record.ccPreset) {
    const availableModels = validated?.models ?? [];
    if (availableModels.length > 0 && !availableModels.includes(requestedModel)) {
      return refuse(
        SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
        `Unknown Hermes preset model: ${requestedModel}`,
        DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
        availableModels,
      );
    }
    let fallbackPresetContextWindow: number | undefined;
    let fallbackPresetSystemPrompt: string | undefined;
    const hermesProvider = getProvider(HERMES_AGENT_PROVIDER_ID) as {
      getRoutePresetSnapshot?: (routeId: string) => HermesPresetRouteSnapshot | undefined;
    } | undefined;
    const routeSnapshot = record.providerSessionId
      ? hermesProvider?.getRoutePresetSnapshot?.(record.providerSessionId)
      : undefined;
    if (!routeSnapshot) {
      const { getHermesPresetTransportConfig } = await import('./cc-presets.js');
      const presetConfig = await getHermesPresetTransportConfig(record.ccPreset, requestedModel);
      fallbackPresetContextWindow = presetConfig.contextWindow;
      fallbackPresetSystemPrompt = presetConfig.systemPrompt;
    }
    if (!currentOwner()) return modelOwnerChanged(sessionName);
    record = getSession(sessionName)!;
    try {
      applied = SESSION_MODEL_APPLIED.NEXT_START;
      if (transportRuntime?.supportsConfirmedModelSelection) {
        applied = await transportRuntime.applyAgentId(requestedModel);
      } else {
        transportRuntime?.setAgentId(requestedModel);
      }
      if (!currentOwner()) return modelOwnerChanged(sessionName);
    } catch (error) {
      if (!currentOwner()) return modelOwnerChanged(sessionName);
      const detail = typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message) : 'Hermes model selection was not confirmed';
      return refuse(SESSION_MODEL_CONTROL_ERROR.MODEL_SWITCH_FAILED, detail, DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR, undefined, detail);
    }
    const latestRecord = getSession(sessionName) ?? record;
    deferred = applied !== SESSION_MODEL_APPLIED.LIVE;
    const baseTransportConfig = { ...(latestRecord.transportConfig ?? {}) };
    delete baseTransportConfig.hermesPendingModelSwitch;
    const nextTransportConfig = deferred && requestedModel !== latestRecord.activeModel
      ? { ...baseTransportConfig, hermesPendingModelSwitch: requestedModel }
      : (Object.keys(baseTransportConfig).length > 0 ? baseTransportConfig : undefined);
    if (!deferred) {
      const latestRouteSnapshot = (
        latestRecord.providerSessionId
          ? hermesProvider?.getRoutePresetSnapshot?.(latestRecord.providerSessionId)
          : undefined
      ) ?? routeSnapshot;
      const presetContextWindow = latestRouteSnapshot?.contextWindow
        ?? fallbackPresetContextWindow
        ?? latestRecord.presetContextWindow;
      const nextSystemPrompt = latestRouteSnapshot
        ? buildHermesRuntimeFactsPrompt({
            presetName: latestRouteSnapshot.presetName,
            baseUrl: latestRouteSnapshot.baseUrl,
            model: requestedModel,
          })
        : fallbackPresetSystemPrompt;
      if (nextSystemPrompt) {
        transportRuntime?.setSystemPrompt?.(nextSystemPrompt);
      }
      nextRecord = {
        ...latestRecord,
        requestedModel,
        activeModel: requestedModel,
        modelDisplay: requestedModel,
        ...(nextTransportConfig ? { transportConfig: nextTransportConfig } : {}),
        ...(presetContextWindow ? { presetContextWindow } : {}),
        updatedAt: Date.now(),
      };
      if (!nextTransportConfig && 'transportConfig' in nextRecord) {
        delete nextRecord.transportConfig;
      }
      ({ contextWindow, contextWindowSource } = resolveModelSwitchContextWindow(presetContextWindow, requestedModel));
    } else {
      nextRecord = {
        ...latestRecord,
        requestedModel,
        ...(nextTransportConfig ? { transportConfig: nextTransportConfig } : {}),
        updatedAt: Date.now(),
      };
      if (!nextTransportConfig && 'transportConfig' in nextRecord) {
        delete nextRecord.transportConfig;
      }
    }
  } else if (isGenericModelSwitchAgent(agentType)) {
    let presetContextWindow = record.presetContextWindow;
    if (agentType === 'grok-sdk' || (agentType === 'kimi-sdk' && Boolean(record.ccPreset))) {
      const availableModels = validated?.models ?? [];
      if (!availableModels.includes(requestedModel)) {
        return refuse(
          SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
          agentType === 'grok-sdk' ? `Unknown Grok model: ${requestedModel}` : `Unknown Kimi preset model: ${requestedModel}`,
          DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
          availableModels,
        );
      }
    }
    let effectiveModel = requestedModel;
    let genericSystemPrompt: string | undefined;
    if (record.ccPreset) {
      if (agentType === 'deepseek-harness') {
        const { getDshPresetTransportConfig } = await import('./cc-presets.js');
        const presetConfig = await getDshPresetTransportConfig(record.ccPreset, requestedModel);
        presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
        genericSystemPrompt = presetConfig.systemPrompt;
      } else if (agentType === 'pi') {
        const { getPiPresetTransportConfig } = await import('./cc-presets.js');
        const presetConfig = await getPiPresetTransportConfig(record.ccPreset, requestedModel);
        presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
        genericSystemPrompt = presetConfig.systemPrompt;
      } else if (agentType === 'kimi-sdk') {
        const { getKimiPresetTransportConfig } = await import('./cc-presets.js');
        const presetConfig = await getKimiPresetTransportConfig(record.ccPreset, requestedModel);
        presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
        genericSystemPrompt = presetConfig.systemPrompt;
      } else if (agentType === OPENCODE_SDK_AGENT_TYPE) {
        const { buildOpencodeRuntimeFactsPrompt, getOpencodePresetTransportConfig } = await import('./cc-presets.js');
        let diskConfig: Awaited<ReturnType<typeof getOpencodePresetTransportConfig>> | null = null;
        let diskError: unknown = null;
        try {
          diskConfig = await getOpencodePresetTransportConfig(record.ccPreset, requestedModel);
        } catch (err) {
          diskError = err;
        }
        if (!rebindBeforeCommit()) return modelOwnerChanged(sessionName);
        const boundPreset = transportRuntime?.getOpencodePreset?.();

        if (boundPreset) {
          const prefix = `${boundPreset.providerId}/`;
          const bareRequested = requestedModel.startsWith(prefix)
            ? requestedModel.slice(prefix.length).trim()
            : requestedModel.trim();
          const canonicalInBound = bareRequested ? `${prefix}${bareRequested}` : '';
          const inBoundSnapshot = Boolean(canonicalInBound) && boundPreset.availableModels.includes(canonicalInBound);
          const boundBareModels = boundPreset.availableModels.map((id) => (
            id.startsWith(prefix) ? id.slice(prefix.length) : id
          ));

          if (diskConfig && (!inBoundSnapshot || diskConfig.opencodePreset.hostIdentityKey !== boundPreset.hostIdentityKey)) {
            return refuse(
              SESSION_MODEL_CONTROL_ERROR.MODEL_SWITCH_FAILED,
              `OpenCode BYOK preset "${record.ccPreset}" was updated on disk; restart this session to apply "${requestedModel}" and the updated endpoint configuration.`,
              DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR,
              boundBareModels,
            );
          } else if (inBoundSnapshot) {
            effectiveModel = canonicalInBound;
            presetContextWindow = boundPreset.contextWindow ?? presetContextWindow;
            if (boundPreset.presetName && boundPreset.baseUrl) {
              genericSystemPrompt = buildOpencodeRuntimeFactsPrompt({
                presetName: boundPreset.presetName,
                baseUrl: boundPreset.baseUrl,
                bareModel: bareRequested,
                canonicalModel: effectiveModel,
              });
            }
          } else {
            const msg = diskError instanceof Error && diskError.message
              ? diskError.message
              : `Unknown OpenCode preset model for active session: ${requestedModel}`;
            return refuse(
              SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
              msg,
              DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
              boundBareModels,
            );
          }
        } else {
          if (!diskConfig) {
            const msg = diskError instanceof Error && diskError.message
              ? diskError.message
              : `OpenCode BYOK preset "${record.ccPreset}" is unavailable`;
            return refuse(
              SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL,
              msg,
              DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL,
              [],
            );
          }
          effectiveModel = diskConfig.model;
          presetContextWindow = diskConfig.contextWindow ?? presetContextWindow;
          genericSystemPrompt = diskConfig.systemPrompt;
        }
      }
      if (!rebindBeforeCommit()) return modelOwnerChanged(sessionName);
    }
    if (genericSystemPrompt) transportRuntime?.setSystemPrompt?.(genericSystemPrompt);
    transportRuntime?.setAgentId(effectiveModel);
    nextRecord = {
      ...record,
      requestedModel: effectiveModel,
      activeModel: effectiveModel,
      modelDisplay: effectiveModel,
      ...(presetContextWindow ? { presetContextWindow } : {}),
      updatedAt: Date.now(),
    };
    ({ contextWindow, contextWindowSource } = resolveModelSwitchContextWindow(
      record.ccPreset ? presetContextWindow : undefined,
      effectiveModel,
    ));
  } else {
    return {
      ok: false,
      sessionName,
      code: SESSION_MODEL_CONTROL_ERROR.UNSUPPORTED_AGENT,
      error: `Model switching is not available for ${agentType ?? 'this session'}`,
    };
  }

  upsertSession(nextRecord);
  persistSessionRecord(nextRecord, sessionName);
  if (serverLink) {
    await syncSessionMetadataAfterChange(sessionName, serverLink);
  }
  if (requiresConfirmedOwner && !currentOwner()) return modelOwnerChanged(sessionName);
  const emittedModel = nextRecord.requestedModel ?? requestedModel;
  if (!deferred) {
    timelineEmitter.emit(sessionName, 'usage.update', {
      model: emittedModel,
      contextWindow,
      ...(contextWindowSource ? { contextWindowSource } : {}),
    }, { source: 'daemon', confidence: 'high' });
  }
  const pendingNoticeText = agentType === AGY_SDK_PROVIDER_ID
    ? `Antigravity cannot change model inside a running turn; saved ${requestedModel} and it will apply automatically when the current turn ends.`
    : `Saved ${requestedModel}; it will apply and confirm when the session starts.`;
  timelineEmitter.emit(sessionName, 'assistant.text', {
    ...attachDaemonUserNotice(deferred ? DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PENDING : DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED,
      deferred ? pendingNoticeText : `Switched model to ${requestedModel}`, { model: requestedModel }),
    streaming: false,
    automation: true,
    memoryExcluded: true,
  }, { source: 'daemon', confidence: 'high' });
  return {
    ok: true,
    sessionName,
    agentType: agentType ?? '',
    model: requestedModel,
    ...(previousModel ? { previousModel } : {}),
    applied: transportRuntime ? applied : SESSION_MODEL_APPLIED.NEXT_START,
  };
}

function isCurrentAgyModelOwner(expected: SessionRecord, runtime: TransportSessionRuntime | undefined): boolean {
  const current = getSession(expected.name);
  return !!current && current.agentType === expected.agentType
    && current.sessionInstanceId === expected.sessionInstanceId
    && current.runtimeEpoch === expected.runtimeEpoch
    && current.providerSessionId === expected.providerSessionId
    && getTransportRuntime(expected.name) === runtime
    && (!runtime || (current.providerSessionId === runtime.providerSessionId
      && (!runtime.recipientIdentity || (current.sessionInstanceId === runtime.recipientIdentity.sessionInstanceId
        && current.runtimeEpoch === runtime.recipientIdentity.runtimeEpoch))));
}

function modelOwnerChanged(sessionName: string): SessionModelSwitchResult {
  // A stale operation must not post a notice into the replacement's timeline.
  return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.SESSION_CHANGED,
    error: 'Session changed while switching model; retry against the current session' };
}

function resolveModelControlTarget(sessionName: string):
  | { ok: true; record: SessionRecord; runtime: TransportSessionRuntime | undefined }
  | { ok: false; code: SessionModelControlError; error: string } {
  const record = getSession(sessionName);
  if (!record) return { ok: false, code: SESSION_MODEL_CONTROL_ERROR.SESSION_NOT_FOUND, error: `No session named ${sessionName}` };
  const isTransport = record.runtimeType === 'transport'
    || (typeof record.agentType === 'string' && isTransportAgent(record.agentType));
  if (!isTransport || !isModelSwitchAgent(record.agentType)) {
    return {
      ok: false,
      code: isTransport ? SESSION_MODEL_CONTROL_ERROR.UNSUPPORTED_AGENT : SESSION_MODEL_CONTROL_ERROR.UNSUPPORTED_RUNTIME,
      error: `Model switching is not available for ${record.agentType ?? 'this session'}${isTransport ? '' : ' (terminal session: use its own /model)'}`,
    };
  }
  // An idle session is often not loaded (restored lazily on its next message):
  // the switch then updates the stored model, which that start uses.
  return { ok: true, record, runtime: getTransportRuntime(sessionName) };
}

/**
 * `session_model_set`: switch any session's model by exact name, no text
 * involved -- session-to-session messages are wrapped, so `/model X` sent by
 * another session never matched. Deliberately no caller/ownership check: the
 * exact session name is the only requirement.
 */
export async function switchSessionModelNow(sessionName: string, model?: string, thinking?: string, serverLink?: ServerLink): Promise<SessionModelSwitchResult | SessionThinkingSwitchResult> {
  const requested = model?.trim();
  const target = resolveModelControlTarget(sessionName);
  if (requested && !target.ok) return { ok: false, sessionName, code: target.code, error: target.error };
  if (requested && /\s/.test(requested)) {
    return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.UNKNOWN_MODEL, error: 'model must be a single model id' };
  }
  if (!requested) return switchSessionThinkingNow(sessionName, thinking ?? '');
  if (!target.ok) return { ok: false, sessionName, code: target.code, error: target.error };
  const live = target.record.agentType === AGY_SDK_PROVIDER_ID && target.runtime?.supportsConfirmedModelSelection;
  const modelIntent = live ? {} : undefined;
  if (modelIntent && target.runtime) liveModelIntents.set(target.runtime, modelIntent);
  // ACP model control is not a prompt: never wait for a send/turn lock. The
  // provider orders native model writes and checks its captured owner/intent.
  const release = live ? () => {} : await getMutex(sessionName).acquire();
  try {
    if ((target.record.agentType === AGY_SDK_PROVIDER_ID || (target.record.agentType === HERMES_AGENT_PROVIDER_ID && Boolean(target.record.ccPreset))) && !isCurrentAgyModelOwner(target.record, target.runtime)) return modelOwnerChanged(sessionName);
    const latest = getSession(sessionName) ?? target.record;
    const switched = await applyTransportModelSwitch(latest, target.runtime, requested, serverLink, modelIntent);
    if (!switched.ok) return switched;
    if (!thinking?.trim()) {
      const switchedRecord = getSession(sessionName) ?? { ...latest, requestedModel: switched.model, activeModel: switched.model };
      const allowed = await resolveSupportedEffortLevels(switchedRecord, switchedRecord.agentType ?? '');
      const clamped = clampTransportEffort(switchedRecord.effort, allowed);
      if (switchedRecord.effort && clamped && clamped !== switchedRecord.effort) {
        const effort = await applyTransportEffortSwitch(switchedRecord, target.runtime, clamped);
        if (!effort.ok) return effort;
        return { ...switched, thinking: effort.thinking, previousThinking: effort.previousThinking, thinkingApplied: effort.applied };
      }
      return switched;
    }
    const effortRecord = getSession(sessionName) ?? { ...latest, requestedModel: switched.model, activeModel: switched.model };
    const effort = await applyTransportEffortSwitch(effortRecord, target.runtime, thinking.trim());
    if (!effort.ok) return effort;
    return { ...switched, thinking: effort.thinking, ...(effort.previousThinking ? { previousThinking: effort.previousThinking } : {}), thinkingApplied: effort.applied };
  } finally {
    release();
  }
}

export async function switchSessionThinkingNow(sessionName: string, thinking: string): Promise<SessionThinkingSwitchResult> {
  const record = getSession(sessionName);
  if (!record) return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.SESSION_NOT_FOUND, error: `No session named ${sessionName}` };
  const isTransport = record.runtimeType === 'transport' || isTransportAgent(record.agentType);
  if (!isTransport || !supportsEffort(record.agentType)) {
    return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.THINKING_UNSUPPORTED, error: `Thinking control is not available for ${record.agentType ?? 'this session'}` };
  }
  const release = await getMutex(sessionName).acquire();
  try {
    const latest = getSession(sessionName) ?? record;
    return await applyTransportEffortSwitch(latest, getTransportRuntime(sessionName), thinking.trim());
  } finally {
    release();
  }
}

/**
 * `session_model` without a model: the session's current model and what it can
 * switch to -- the same live, cached list the browser's model picker shows.
 */
export async function listSessionModelsNow(sessionName: string): Promise<SessionModelListResult> {
  const record = getSession(sessionName);
  if (!record) return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.SESSION_NOT_FOUND, error: `No session named ${sessionName}` };
  const agentType = record.agentType ?? '';
  if (!isModelSwitchAgent(agentType)) {
    return { ok: false, sessionName, code: SESSION_MODEL_CONTROL_ERROR.UNSUPPORTED_AGENT, error: `Model switching is not available for ${agentType || 'this session'}` };
  }
  const currentModel = record.activeModel ?? record.requestedModel ?? undefined;
  const validated = await resolveValidatedModelList(record);
  if (validated) {
    return {
      ok: true,
      sessionName,
      agentType,
      ...(currentModel ? { currentModel } : {}),
      ...(record.effort ?? getDefaultThinkingLevel(agentType) ? { currentThinking: record.effort ?? getDefaultThinkingLevel(agentType) } : {}),
      models: validated.models,
      thinkingLevels: [...await resolveSupportedEffortLevels(record, agentType)],
      acceptsAnyModel: false,
      ...(record.ccPreset && isClaudeCodeSdkAgentType(agentType) ? { note: `preset ${record.ccPreset}` } : {}),
    };
  }
  const listed = await getTransportListModels({
    agentType,
    sessionName,
    ...(record.ccPreset ? { ccPreset: record.ccPreset } : {}),
  }, agentType, false).catch((err: unknown) => ({
    models: [] as TransportListModelsResult['models'],
    error: err instanceof Error ? err.message : String(err),
  }));
  const boundOpencodePreset = agentType === OPENCODE_SDK_AGENT_TYPE && record.ccPreset
    ? getTransportRuntime(sessionName)?.getOpencodePreset?.()
    : undefined;
  const listedModelIds = listed.models.length > 0
    ? listed.models.map((model) => model.id)
    : (boundOpencodePreset?.availableModels ?? []).map((id) => (
        id.startsWith(`${boundOpencodePreset!.providerId}/`)
          ? id.slice(boundOpencodePreset!.providerId.length + 1)
          : id
      ));
  const note = agentType === 'qoder-sdk'
    ? 'Qoder model switching is proof-gated in IM.codes v1'
    : (listedModelIds.length > 0 ? undefined : listed.error);
  return {
    ok: true,
    sessionName,
    agentType,
    ...(currentModel ? { currentModel } : {}),
    ...(record.effort ?? getDefaultThinkingLevel(agentType) ? { currentThinking: record.effort ?? getDefaultThinkingLevel(agentType) } : {}),
    models: listedModelIds,
    thinkingLevels: [...await resolveSupportedEffortLevels(record, agentType)],
    // Providers without a validated list take any id; this is their picker list.
    acceptsAnyModel: isGenericModelSwitchAgent(agentType),
    ...(note ? { note } : {}),
  };
}

export async function restartSessionNow(
  sessionName: string,
  options: { reset: boolean } = { reset: false },
): Promise<boolean> {
  const currentMcpRestart = pendingMcpSessionRestarts.get(sessionName);
  if (currentMcpRestart) {
    if (currentMcpRestart.reset === options.reset) return currentMcpRestart.result;
    await currentMcpRestart.result;
    return restartSessionNow(sessionName, options);
  }

  const result = (async () => {
    // A browser/settings relaunch may already own the shared per-session lane.
    // Wait for it rather than letting runExclusive coalesce a semantically
    // different reset into that restart and then falsely reporting success.
    await pendingSessionRelaunches.get(sessionName);
    const existing = getSession(sessionName);
    if (!existing) return false;
    await runExclusiveSessionRelaunch(sessionName, async () => {
      const latest = getSession(sessionName) ?? existing;
      await relaunchSessionWithSettings(latest, { fresh: options.reset });
    });
    logger.info({ sessionName, reset: options.reset }, 'Session relaunched through MCP control');
    return true;
  });
  const tracked = result().finally(() => {
    if (pendingMcpSessionRestarts.get(sessionName)?.result === tracked) {
      pendingMcpSessionRestarts.delete(sessionName);
    }
  });
  pendingMcpSessionRestarts.set(sessionName, { reset: options.reset, result: tracked });
  return tracked;
}

async function handleStop(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const project = cmd.project as string | undefined;
  if (!project) {
    logger.warn('session.stop: missing project name');
    return;
  }

  let result;
  try {
    result = await stopProject(project, serverLink);
  } catch (err) {
    logger.error({ project, err }, 'session.stop failed');
    const message = err instanceof Error ? err.message : String(err);
    try { serverLink.send({ type: 'session.error', project, message: `Shutdown failed: ${message}` }); } catch { /* ignore */ }
    return;
  }

  if (result.ok) {
    logger.info({ project }, 'Session stopped via web');
    return;
  }

  const message = result.failed
    .map((failure) => `${failure.sessionName}:${failure.stage}`)
    .join(', ');
  logger.warn({ project, failed: result.failed }, 'session.stop completed with shutdown failures');
  try { serverLink.send({ type: 'session.error', project, message: `Shutdown failed: ${message}` }); } catch { /* ignore */ }
}

function resolveSessionCommandName(cmd: Record<string, unknown>): string | undefined {
  return (typeof cmd.sessionName === 'string' && cmd.sessionName)
    ? cmd.sessionName
    : (typeof cmd.session === 'string' && cmd.session ? cmd.session : undefined);
}

function markTransportCancelIdle(sessionName: string, error?: string): void {
  const runtime = getTransportRuntime(sessionName);
  const activity = typeof runtime?.getDiagnosticSnapshot === 'function'
    ? runtime.getDiagnosticSnapshot()
    : null;
  const queuePayload = buildTransportQueueSessionStatePayload(
    sessionName,
    'idle',
    SESSION_CANCEL_IDLE_DECISION_REASON,
  );
  const activityGeneration = activity?.activityGeneration
    ?? (queuePayload.activityGeneration as ActivityGenerationLike | undefined)
    ?? { scope: 'session', sessionName, generation: 0 };
  const pendingEntries = Array.isArray(queuePayload.pendingMessageEntries)
    ? queuePayload.pendingMessageEntries
    : [];
  const pendingVersion = typeof queuePayload.pendingMessageVersion === 'number'
    && Number.isFinite(queuePayload.pendingMessageVersion)
    ? queuePayload.pendingMessageVersion
    : 0;
  timelineEmitter.emit(
    sessionName,
    'session.state',
    {
      ...queuePayload,
      authoritative: true,
      activityGeneration,
      blockingWorkCount: 0,
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      decisionReason: SESSION_CANCEL_IDLE_DECISION_REASON,
      clearInputs: [{ source: 'command_handler', reason: 'clear', count: 0 }],
      pendingCount: pendingEntries.length,
      pendingVersion,
      ...(error ? { error } : {}),
    },
    { source: 'daemon', confidence: 'high' },
  );
}

function emitSessionControlTimelineFeedback(sessionName: string, controlId: 'stop'): void {
  const feedback = getSessionControlTimelineFeedbackById(controlId);
  if (!feedback) return;
  timelineEmitter.emit(sessionName, 'session.state', {
    state: feedback.state,
    reason: feedback.reason,
  }, { source: 'daemon', confidence: 'high' });
}

function cancelTransportTurnNow(
  sessionName: string,
  commandId: string | undefined,
  serverLink: Pick<ServerLink, 'send'> | undefined,
): boolean {
  const stopRuntime = getTransportRuntime(sessionName);
  const stopRecord = getSession(sessionName);
  // Stand supervision down FIRST, before any early return.
  //
  // This used to live inside the async block far below, which is only reached
  // when the session is a transport session AND its runtime is still live. Every
  // other stop fell out at one of the two returns underneath and left the
  // supervision state machine fully armed, so STOP visibly did not stop the
  // automatic "continue" prompts: process/tmux agents bailed at the
  // `isTransportStop` check, and transport sessions whose runtime had already
  // gone bailed at the `!stopRuntime` check.
  //
  // It is safe to run for a session this function then declines to handle: both
  // calls are idempotent no-ops when nothing is armed.
  supervisionAutomation.cancelForUserStop(sessionName);
  peerAuditService.invalidateCancel(sessionName);
  bumpSessionHandoffStopGeneration(sessionName);
  if (!markSessionUserStopped(sessionName)) {
    logger.warn({ sessionName }, 'Failed to persist userStopped restart-continuation state on transport cancel');
  }
  const isTransportStop = !!stopRuntime
    || stopRecord?.runtimeType === 'transport'
    || (typeof stopRecord?.agentType === 'string' && isTransportAgent(stopRecord.agentType));
  if (!isTransportStop) return false;

  clearResend(sessionName, 'user_stopped');
  clearProcessAutomationQueue(sessionName, 'user_stopped');
  if (commandId) emitCommandAck(sessionName, commandId, 'accepted', undefined, serverLink);
  emitSessionControlTimelineFeedback(sessionName, 'stop');
  // Reflect idle PROMPTLY so the "working" spinner clears on STOP even when the
  // provider's CANCELLED settle is slow or lost (notably Codex). Deferring this
  // until after `await cancel()` left Codex sessions showing "working" until a
  // slow interrupt settled — an idle-misjudgment / stuck-turn regression. The
  // real cancel below still finalizes provider state.
  markTransportCancelIdle(sessionName);

  if (!stopRuntime) return true;

  // STOP IS THE PRIORITY LANE.
  // Do not acquire getMutex(sessionName), do not call transportRuntime.send('/stop'),
  // and do not wait for provider/model/context work here. This path must cut
  // in front of queued sends and long pre-send work (startup memory, semantic
  // recall, authored context, provider send-start). Regressions are locked by:
  // - test/daemon/command-handler-transport-queue.test.ts
  // - test/daemon/transport-session-runtime.test.ts
  // - web/test/components/SessionControls.test.tsx
  void (async () => {
    try {
      await stopRuntime.cancel();
      // Mark session for fresh start so daemon restart doesn't resume the
      // stuck conversation.
      if (stopRecord?.agentType === 'qwen') {
        upsertSession({ ...stopRecord, qwenFreshOnResume: true, updatedAt: Date.now() });
      }
    } catch (err) {
      const errMsg = describeTransportSendError(err);
      logger.error({ sessionName, err }, 'session.cancel (transport) failed');
      timelineEmitter.emit(sessionName, 'assistant.text', { ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.SESSION_STOP_FAILED, `⚠️ Stop failed: ${errMsg}`, { detail: errMsg }), streaming: false, memoryExcluded: true }, { source: 'daemon', confidence: 'high' });
      markTransportCancelIdle(sessionName, errMsg);
    }
  })();

  return true;
}

async function handleSessionCancel(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = resolveSessionCommandName(cmd);
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : undefined;
  if (!sessionName) {
    logger.warn('session.cancel: missing sessionName');
    return;
  }

  const selected = cmd[TRANSPORT_STOP_QUEUE_FIELDS.IDS];
  if (selected !== undefined) {
    const ids = Array.isArray(selected) ? [...new Set(selected.filter((id): id is string => typeof id === 'string' && !!id.trim()).map((id) => id.trim()))] : [];
    const runtime = getTransportRuntime(sessionName);
    if (!commandId || ids.length === 0 || ids.length > TRANSPORT_QUEUE_APPEND_MAX_ENTRIES
      || !runtime?.stopAndSendPendingMessages) {
      if (commandId) emitCommandAck(sessionName, commandId, 'error', 'Stop queue selection unavailable', serverLink);
      return;
    }
    try {
      if (runtime.recipientIdentity && runtime.adoptLegacyQueueRecipient?.() === false) {
        throw new Error('Queued message ownership changed');
      }
      const result = await runtime.stopAndSendPendingMessages(ids, commandId);
      if (getTransportRuntime(sessionName) !== runtime) throw new Error('Transport session instance changed');
      if (result.status === 'delivered') emitActiveQueueAppendResult(sessionName, result);
      const outcome = result.status === 'delivered' ? TRANSPORT_STOP_QUEUE_OUTCOMES.APPENDED
        : result.status === TRANSPORT_STOP_QUEUE_OUTCOMES.STOPPED_AND_DISPATCHED || result.status === TRANSPORT_STOP_QUEUE_OUTCOMES.ALREADY_DELIVERED
          ? result.status : undefined;
      if (!outcome) throw new Error(`Stop queue admission not confirmed: ${result.status}`);
      const snapshot = buildTransportQueueSnapshotPayload(sessionName, 'command_handler');
      const extras = {
        [TRANSPORT_STOP_QUEUE_FIELDS.OUTCOME]: outcome,
        queueEpoch: snapshot.queueEpoch, queueAuthorityId: snapshot.queueAuthorityId,
        pendingMessageVersion: snapshot.pendingMessageVersion,
        pendingMessageEntries: snapshot.pendingMessageEntries,
        failedMessageEntries: snapshot.failedMessageEntries,
        queueReconcilesCommandId: commandId,
      };
      timelineEmitter.emit(sessionName, 'session.state', {
        state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'), ...snapshot,
      }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted', ...extras });
      emitCommandAckReliable(serverLink, { sessionName, commandId, status: 'accepted', ...extras });
    } catch (error) {
      emitCommandAck(sessionName, commandId, 'error', describeTransportSendError(error), serverLink);
    }
    return;
  }

  if (cancelTransportTurnNow(sessionName, commandId, serverLink)) return;

  const errMsg = 'Transport session unavailable';
  logger.warn({ sessionName }, 'session.cancel: session is not a transport session');
  if (commandId) emitCommandAck(sessionName, commandId, 'error', errMsg, serverLink);
}

/**
 * Force-stop a session's active turn, used by the `send_stop` MCP tool (and any
 * other internal caller). Transport/SDK sessions cancel the in-flight turn on
 * the priority lane; terminal sessions receive the same interrupt key as an ESC
 * `session.input` (ESC for CC-style agents, remapped to Ctrl+C for Codex/Gemini
 * and shell, which do not interrupt on ESC). Fire-and-forget for the terminal
 * write. Returns true when a known session was handled, false when not found.
 */
export function stopSessionNow(sessionName: string): boolean {
  if (cancelTransportTurnNow(sessionName, undefined, undefined)) return true;
  clearProcessAutomationQueue(sessionName, 'stopped');
  bumpSessionHandoffStopGeneration(sessionName);
  const record = getSession(sessionName);
  if (!record) return false;
  if (!markSessionUserStopped(sessionName)) {
    logger.warn({ sessionName }, 'Failed to persist userStopped restart-continuation state on stopSessionNow');
  }
  const agentType = record.agentType;
  // ESC interrupts CC/opencode; Codex, shell, and script only stop on Ctrl+C.
  const interruptKey = (agentType === 'codex' || agentType === 'shell' || agentType === 'script')
    ? '\x03' // Ctrl+C
    : '\x1b'; // ESC
  if (rustPtyHost.hasSession(sessionName)) {
    try {
      rustPtyHost.sendInput(sessionName, interruptKey);
    } catch (err) {
      logger.error({ sessionName, agentType, err }, 'stopSessionNow: rust-pty interrupt failed');
    }
    return true;
  }
  void sendRawInput(sessionName, interruptKey).catch((err) => {
    logger.error({ sessionName, agentType, err }, 'stopSessionNow: terminal interrupt failed');
  });
  return true;
}

/**
 * Send a command to a session, handling `!`-prefixed shell commands:
 * - claude-code: send `!` first (with delayed-Enter), then send the rest of the command
 * - codex: strip `!` and send the shell command directly (Codex has no `!` prefix)
 * - others: send as-is
 */
function resolveProcessSendOptions(sessionName: string, agentType: string, verbatim?: boolean): SendKeysOptions | undefined {
  const record = getSession(sessionName);
  const cwd = SANDBOXED_AGENTS.has(agentType) ? record?.projectDir : undefined;
  const isShellLike = agentType === 'shell' || agentType === 'script';
  const isVerbatim = Boolean(verbatim || isShellLike);
  if (!cwd && !isVerbatim) return undefined;
  return {
    ...(cwd ? { cwd } : {}),
    ...(isVerbatim ? { verbatim: true } : {}),
  };
}

/**
 * Peer-audit seam: hold the per-session stdin mutex across `fn`.
 *
 * The peer-audit injector needs its final-boundary revalidation and its write
 * to be one atomic critical section, so it must acquire the same mutex that
 * serializes ordinary process sends rather than a private one.
 */
export { runWithProcessSessionSendLock };

/**
 * Peer-audit seam: inject verbatim text into a process session with none of the
 * ordinary send's side effects — no user.message timeline event, no history,
 * no memory recall/injection, no advisory context, no path rewriting.
 *
 * Unlike sendShellAwareCommand this never interprets a leading `!` as the
 * shell-mode escape: peer-audit briefs are injected as agent input only.
 * Callers must already hold runWithProcessSessionSendLock.
 */
export async function prepareProcessSessionPrivateWriter(sessionName: string): Promise<(text: string) => void> {
  return preparePrivateInputWriter(sessionName);
}

async function sendShellAwareCommand(
  sessionName: string,
  text: string,
  agentType: string,
  verbatim?: boolean,
  onBeforeFirstByte?: () => void,
  onBeforeDispatch?: () => void,
): Promise<void> {
  const isShellLike = agentType === 'shell' || agentType === 'script';
  if (isShellLike && getLiveSessionTerminalBackend(sessionName, getSession(sessionName)) === 'rust-pty') {
    const payload = (text.endsWith('\n') || text.endsWith('\r')) ? text : `${text}\r`;
    onBeforeDispatch?.();
    rustPtyHost.sendInput(sessionName, payload, onBeforeFirstByte);
    return;
  }
  const isVerbatim = Boolean(verbatim || isShellLike);
  const resolvedOpts = resolveProcessSendOptions(sessionName, agentType, isVerbatim);
  const opts = {
    ...resolvedOpts,
    ...(onBeforeFirstByte ? { onBeforeFirstByte } : {}),
    ...(onBeforeDispatch ? { onBeforeDispatch } : {}),
  };
  if (isShellLike) {
    // Shell/script session: deliver verbatim directly, never treat leading '!' as claude-code escape
    await sendKeysDelayedEnter(sessionName, text, opts);
    return;
  }
  if (text.startsWith('!')) {
    const shellCmd = text.slice(1).trimStart();
    if (agentType === 'codex') {
      // Codex: just send the shell command without `!`
      await sendKeysDelayedEnter(sessionName, shellCmd, opts);
    } else {
      // claude-code (and others): send `!` first to enter shell mode, then the command
      await sendKeysDelayedEnter(sessionName, '!', opts);
      await new Promise((r) => setTimeout(r, 300));
      await sendKeysDelayedEnter(sessionName, shellCmd, resolvedOpts);
    }
  } else {
    await sendKeysDelayedEnter(sessionName, text, opts);
  }
}

function resolveSingleTargetMode(
  targetSession: string,
  requestedMode: string,
  sessionConfig?: P2pSessionConfig,
): string {
  if (requestedMode !== P2P_CONFIG_MODE) return requestedMode;
  const configuredMode = sessionConfig?.[targetSession]?.mode;
  return configuredMode && configuredMode !== 'skip' ? configuredMode : 'discuss';
}

function buildGenericExecutionCloneWorkerPrompt(userTask: string, workerIndex: number, workerTotal: number): string {
  return [
    `You are execution clone worker ${workerIndex}/${workerTotal} for a generic execution request.`,
    '',
    'Execute the current user task independently in this cloned execution session.',
    'Do not wait for other workers. If safe, make the needed changes directly; if the task is not safely splittable or you hit a blocker, report that clearly instead of inventing progress.',
    'When finished, reply to the creator with a concise summary, files changed, tests run, and any blockers.',
    '',
    'Current user task:',
    userTask,
  ].join('\n');
}

async function handleSessionExecutionClones(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = (cmd.sessionName ?? cmd.session) as string | undefined;
  const text = typeof cmd.text === 'string' ? cmd.text.trim() : '';
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : randomUUID();

  const fail = (error: string) => {
    if (!sessionName) return;
    emitCommandAck(sessionName, commandId, 'error', error, serverLink);
  };

  if (!sessionName || !text) {
    logger.warn('session.execution_clones: missing sessionName or text');
    return;
  }

  const callerRecord = getSession(sessionName);
  if (!callerRecord) {
    fail('caller session not found');
    return;
  }

  const routing = normalizeDedicatedExecutionRoutingPayload((cmd as any).dedicatedExecutionRouting);
  if (!routing?.enabled || !routing.templateSessionName) {
    fail('execution template is not configured');
    return;
  }
  const templateSessionName = routing.templateSessionName;

  const pref = {
    ...routing.limits,
    enabled: true,
  };
  const workerTotal = Math.max(1, pref.maxParallelClones);
  const parentRunId = genericExecutionCloneParentRunId(commandId);
  const parentStage = EXECUTION_CLONE_PARENT_STAGES[0];
  const owningMainSessionName = callerRecord.parentSession ?? callerRecord.name;
  const projectName = callerRecord.projectName ?? getSession(owningMainSessionName)?.projectName ?? null;

  const results = await Promise.allSettled(
    Array.from({ length: workerTotal }, async (_, index) => dispatchSendMessage(
      {
        userId: 'web',
        sessionName,
        projectName,
        projectRoot: callerRecord.projectDir ?? null,
      },
      {
        target: templateSessionName,
        message: buildGenericExecutionCloneWorkerPrompt(text, index + 1, workerTotal),
        reply: true,
        idempotencyKey: `${commandId}:${index + 1}`,
        clone: {
          kind: EXECUTION_CLONE_KIND,
          ephemeral: true,
          parentRunId,
          parentStage,
        },
      },
      {
        resolveExecutionCloneLimits: () => pref,
      },
    )),
  );

  const accepted = results.filter((result) => (
    result.status === 'fulfilled' && result.value.status === 'accepted'
  )).length;
  if (accepted > 0) {
    emitCommandAck(sessionName, commandId, 'accepted', undefined, serverLink);
    return;
  }

  const firstError = results.find((result) => result.status === 'fulfilled' && result.value.status === 'error');
  if (firstError?.status === 'fulfilled' && firstError.value.status === 'error') {
    fail(firstError.value.error);
    return;
  }
  const rejected = results.find((result) => result.status === 'rejected');
  fail(rejected?.status === 'rejected'
    ? (rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason))
    : 'execution clone dispatch failed');
}



type DelegationTerminalAck = {
  commandId: string;
  sessionName: string;
  status: string;
  error?: string;
  delegated: true;
  targetSession?: string;
  delegationContextStatus?: DelegationContextStatus;
};

function delegationAckKey(sessionName: string, commandId: string): string {
  return `${sessionName}:${commandId}`;
}

function recordDelegationTerminalAck(payload: DelegationTerminalAck): void {
  delegationTerminalAcks.set(delegationAckKey(payload.sessionName, payload.commandId), payload);
}

function emitDelegationTerminalAck(
  serverLink: ServerLink,
  payload: DelegationTerminalAck,
): void {
  recordDelegationTerminalAck(payload);
  const timelinePayload: Record<string, unknown> = {
    commandId: payload.commandId,
    status: payload.status,
    delegated: true,
    ...(payload.error ? { error: payload.error } : {}),
    ...(payload.targetSession ? { targetSession: payload.targetSession } : {}),
    ...(payload.delegationContextStatus ? { delegationContextStatus: payload.delegationContextStatus } : {}),
  };
  timelineEmitter.emit(payload.sessionName, 'command.ack', timelinePayload);
  emitCommandAckReliable(serverLink, payload);
}

function replayDelegationTerminalAckIfPresent(
  serverLink: ServerLink,
  sessionName: string,
  commandId: string,
): boolean {
  const payload = delegationTerminalAcks.get(delegationAckKey(sessionName, commandId));
  if (!payload) return false;
  emitDelegationTerminalAck(serverLink, payload);
  return true;
}


function hasMixedDelegationP2pFields(cmd: Record<string, unknown>): boolean {
  return findMixedAgentDelegationP2pFields(cmd).length > 0;
}

function hasUnsupportedDelegationFields(cmd: Record<string, unknown>): boolean {
  return findForbiddenAgentDelegationCommandFields(cmd).length > 0;
}

/** The participant-authority binding of one admitted send, shared with the process delivery below. */
type SendAuthorityBinding = {
  current?: ProcessSharedMachineBinding;
  dispatchOutcome?: 'sent' | 'queued' | 'rejected';
};

interface InternalAskAnswerMetadata {
  askAnswer?: true;
  askAsyncAnswer?: true;
  askToolUseId?: string;
  askQuestionEventId?: string;
  askAnswerCommandId?: string;
  providerText?: string;
  suppressReceiptAck?: boolean;
}

async function handleSend(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
  internalAskMetadata?: InternalAskAnswerMetadata,
): Promise<'sent' | 'queued' | 'rejected'> {
  const binding: SendAuthorityBinding = {};
  try {
    await handleSendBound(cmd, serverLink, binding, internalAskMetadata);
    return binding.dispatchOutcome ?? 'rejected';
  } finally {
    // Whatever path the send took (transport, rejection, error), a turn that was never
    // typed into a process terminal is not a turn that will run.
    binding.current?.settle();
  }
}

function extractCommandAuthorities(cmd: Record<string, unknown>) {
  const sharedActor = cmd.sharedActor && typeof cmd.sharedActor === 'object'
    ? cmd.sharedActor as SharedActorEnvelope
    : undefined;
  const sharedMachineAuthority = typeof cmd.sharedMachineAuthority === 'string' && cmd.sharedMachineAuthority.trim()
    ? cmd.sharedMachineAuthority.trim()
    : undefined;
  const rawOwnerMachineAuthority = cmd[OWNER_MACHINE_AUTHORITY_FIELD];
  const ownerMachineAuthority = sharedActor?.effectiveActorRole !== 'participant'
    && !sharedMachineAuthority
    && typeof rawOwnerMachineAuthority === 'string'
    && rawOwnerMachineAuthority.trim()
    ? rawOwnerMachineAuthority.trim()
    : undefined;
  const authorityIssueSeq = (sharedMachineAuthority || ownerMachineAuthority)
    ? allocateTurnAuthorityIssueSeq()
    : undefined;
  const authorityFence = captureTurnAuthorityFence();
  const liveCommandAuthorities = () => authorityFence.isCurrent()
    ? {
        ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
        ...(ownerMachineAuthority ? { ownerMachineAuthority } : {}),
        ...(authorityIssueSeq !== undefined ? { authorityIssueSeq } : {}),
      }
    : {};
  const liveAuthorityCmd = () => authorityFence.isCurrent()
    ? cmd
    : {
        ...cmd,
        [SHARED_MACHINE_AUTHORITY_FIELD]: undefined,
        [OWNER_MACHINE_AUTHORITY_FIELD]: undefined,
      };
  return {
    sharedActor,
    sharedMachineAuthority,
    ownerMachineAuthority,
    authorityIssueSeq,
    authorityFence,
    liveCommandAuthorities,
    liveAuthorityCmd,
  };
}

async function handleSendBound(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
  authorityBinding: SendAuthorityBinding,
  internalAskMetadata?: InternalAskAnswerMetadata,
): Promise<void> {
  const sessionName = (cmd.sessionName ?? cmd.session) as string | undefined;
  // Typed content never carries the daemon's own agent-envelope markers (a participant could otherwise pose as another session).
  const text = typeof cmd.text === 'string' ? neutralizeAgentDelegationEnvelopeMarkers(cmd.text) : undefined;
  const commandId = cmd.commandId as string | undefined;
  const requestedUiLocale = normalizeSupervisionUiLocale(cmd.uiLocale);
  // This is the browser's human composer path, not an inter-session send.
  // Preserve its ordinary provider send semantics; node-to-node callers use
  // the session-dispatch boundary, whose omission default is append.
  const requestedDeliveryMode = cmd.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
    ? MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
    : cmd.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
      ? MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
      : undefined;
  const inboundClientMessageId = typeof cmd.clientMessageId === 'string' && cmd.clientMessageId.trim()
    ? cmd.clientMessageId.trim()
    : undefined;
  const directTargetSession = (cmd as any).directTargetSession as string | undefined;
  const directTargetMode = ((cmd as any).directTargetMode as string | undefined) ?? 'discuss';
  const {
    sharedActor,
    sharedMachineAuthority,
    ownerMachineAuthority,
    authorityIssueSeq,
    authorityFence,
    liveCommandAuthorities,
    liveAuthorityCmd,
  } = extractCommandAuthorities(cmd);
  const rawCmdAskToolUseId = !isSharedParticipantActor(sharedActor) && typeof cmd.askToolUseId === 'string'
    ? cmd.askToolUseId.trim()
    : '';
  const rawCmdAskQuestionEventId = !isSharedParticipantActor(sharedActor) && typeof cmd.askQuestionEventId === 'string'
    ? cmd.askQuestionEventId.trim()
    : '';
  const effectiveAskAnswer = internalAskMetadata?.askAnswer === true;
  const effectiveAskAsyncAnswer = effectiveAskAnswer && internalAskMetadata?.askAsyncAnswer === true;
  const effectiveAskToolUseId = internalAskMetadata?.askToolUseId || rawCmdAskToolUseId || undefined;
  const effectiveAskQuestionEventId = internalAskMetadata?.askQuestionEventId || rawCmdAskQuestionEventId || undefined;
  const effectiveAskAnswerCommandId = internalAskMetadata?.askAnswerCommandId;
  const shareScope = cmd.shareScope && typeof cmd.shareScope === 'object'
    ? cmd.shareScope as SharedP2pRunScope
    : undefined;
  // Alias quick-insert (A′): the sender's web client resolves `;;(name)` markers
  // to values at compose time and ships the map out-of-band. Agent-originated /
  // non-web sends omit it → treated as `{}` → markers stay unresolved (per-mode
  // handling). Only human-composed sends expand. Never logged (values redacted).
  const resolvedAliases: SendAliasResolution = cmd.resolvedAliases && typeof cmd.resolvedAliases === 'object' && !Array.isArray(cmd.resolvedAliases)
    ? cmd.resolvedAliases as SendAliasResolution
    : {};
  // Sibling note map (optional). Older clients omit it entirely; the legend then
  // renders exactly as before.
  const resolvedAliasNotes: SendAliasNotes = cmd.resolvedAliasNotes && typeof cmd.resolvedAliasNotes === 'object' && !Array.isArray(cmd.resolvedAliasNotes)
    ? cmd.resolvedAliasNotes as SendAliasNotes
    : {};

  if (!sessionName || typeof text !== 'string') {
    logger.warn('session.send: missing sessionName or text');
    return;
  }

  // Only a message to a claude-code-sdk session counts as activity that keeps the
  // Claude usage-quota poll alive (the quota tracks the Claude subscription).
  // Cheap sync Map lookup — does not touch the send hot-path ack latency.
  if (getSession(sessionName)?.agentType === 'claude-code-sdk') recordClaudeQuotaActivity();
  if (getSession(sessionName)?.agentType === 'agy-sdk') recordAgyQuotaActivity();
  if (getSession(sessionName)?.agentType === 'grok-sdk') recordGrokQuotaActivity();
  if (getSession(sessionName)?.agentType === 'muse-code-sdk') recordMuseQuotaActivity();

  // Fallback: legacy clients that don't send commandId get a server-generated one
  const isLegacy = !commandId;
  const effectiveId = commandId ?? crypto.randomUUID();
  if (isLegacy) {
    logger.warn({ sessionName, effectiveId }, 'session.send: missing commandId — using server-generated fallback');
  }

// ── P2P routing: structured WS fields (new) or inline @@tokens (legacy) ──
  const clientP2pSessionConfig = (cmd as any).p2pSessionConfig as P2pSessionConfig | undefined;
  const p2pScopeSession = resolveP2pConfigScopeSession(sessionName);
  let receiptAcked = false;
  const suppressReceiptAck = internalAskMetadata?.suppressReceiptAck === true;
  const emitAcceptedReceiptAck = (): void => {
    if (receiptAcked || suppressReceiptAck) return;
    const status = isLegacy ? 'accepted_legacy' : 'accepted';
    emitCommandAck(sessionName, effectiveId, status, undefined, serverLink);
    receiptAcked = true;
  };
  const skipInlineRouting = cmd[AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD] === true
    || cmd.externalEventSource === AUTOMATION_WEBHOOK_SOURCE;
  const trimmedText = text.trim();
  const wantsStructuredP2pRouting = !skipInlineRouting && Boolean(
    clientP2pSessionConfig ||
    (cmd as any).p2pMode ||
    directTargetSession ||
    (Array.isArray((cmd as any).p2pAtTargets) && (cmd as any).p2pAtTargets.length > 0),
  );
  const wantsLegacyP2pRouting = !skipInlineRouting && (
    text.includes('@@discuss(')
    || text.includes('@@all(')
    || text.includes('@@p2p-config(')
  );
  const isDaemonHandledControlSend = !skipInlineRouting && (
    trimmedText === '/stop'
    || isDaemonHandledSessionControlSend(trimmedText)
    || /^\/model\s+\S+/.test(trimmedText)
    || /^\/(?:thinking|effort)\s+\S+/.test(trimmedText)
  );

  // For ordinary user turns, command.ack is a daemon-receipt acknowledgement:
  // once the daemon owns the commandId, the browser should stop waiting on the
  // websocket round trip. This intentionally happens before the first async
  // boundary in handleSend: no P2P preference reads, no pending relaunch wait,
  // no per-session send lock, no live context bootstrap, no semantic recall, no
  // embedding, and no provider send-start may delay it. Follow-up delivery,
  // reconnect/restart, memory, and SDK failures surface through later timeline
  // or session-state events. `/compact` is intentionally NOT a daemon-handled
  // control and is acked here before being forwarded unchanged to the SDK.

  // Dedup: reject duplicate commandIds explicitly so the browser/server does
  // not wait for an ack timeout after the daemon has already seen this send.
  const dedup = getDedup(sessionName);
  if (isAcceptedSessionCommand(sessionName, effectiveId, dedup)) {
    if ((cmd as any).__bridgeRetry === true) {
      if (replayDelegationTerminalAckIfPresent(serverLink, sessionName, effectiveId)) return;
      // The bridge only retries session.send when it never saw our ack — so the
      // original receipt ack was lost in transit. RE-EMIT it (reliably) plus the
      // current queue snapshot instead of silently ignoring; otherwise the web's
      // optimistic "sending" bubble spins forever even though the daemon already
      // owns and queued the message. (Idempotent: the ack just flips the bubble's
      // status, and session.state is a snapshot.)
      logger.debug({ sessionName, effectiveId }, 'session.send: bridge retry for owned commandId — re-acking + re-syncing state');
      emitAcceptedReceiptAck();
      const retryRuntime = getTransportRuntime(sessionName);
      if (retryRuntime && retryRuntime.pendingCount > 0) {
        timelineEmitter.emit(
          sessionName,
          'session.state',
          buildTransportQueueSessionStatePayload(sessionName, 'queued', 'command_handler_bridge_retry'),
          { source: 'daemon', confidence: 'high' },
        );
      }
      return;
    }
    logger.debug({ sessionName, effectiveId }, 'session.send: duplicate commandId, rejected');
    timelineEmitter.emit(sessionName, 'command.ack', {
      commandId: effectiveId,
      status: 'error',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
    emitCommandAckReliable(serverLink, {
      commandId: effectiveId,
      sessionName,
      status: 'error',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
    return;
  }
  dedup.add(effectiveId);

  const emitTransportUserMessage = (payloadText: string, extra?: Record<string, unknown>, eventId?: string) => {
    // Always thread the client commandId through so the web UI can reconcile
    // its optimistic "sending" bubble deterministically. Callers that set
    // `clientMessageId` in `extra` keep their override (legacy path).
    const base: Record<string, unknown> = {
      text: payloadText,
      allowDuplicate: true,
      commandId: effectiveId,
      ...(sharedActor ? { sharedActor } : {}),
      ...(requestedUiLocale ? { uiLocale: requestedUiLocale } : {}),
    };
    const payload = { ...base, ...(extra ?? {}) };
    const emitted = timelineEmitter.emit(
      sessionName,
      'user.message',
      payload,
      {
        source: 'daemon',
        confidence: 'high',
        // commandId is the durable identity of a server-delivered send.  Use
        // it as the timeline key even when a daemon restart replays the
        // durable inbound handoff with a fresh epoch/timestamp; otherwise the
        // same historical task message becomes a new UI event on every
        // recovery. Explicit IDs remain available for queue/system callers.
        eventId: eventId ?? `transport-user:${effectiveId}`,
      },
    );
    persistTransportUserMessage(sessionName, payloadText, payload, emitted?.eventId);
  };

  const emitDelegationError = (error: AgentDelegationErrorCode | 'delegation_dispatch_failed', detail?: string, targetSession?: string): void => {
    const errorText = detail ? `${error}: ${detail}` : error;
    emitDelegationTerminalAck(serverLink, {
      commandId: effectiveId,
      sessionName,
      status: 'error',
      error: errorText,
      delegated: true,
      ...(targetSession ? { targetSession } : {}),
    });
  };

  if (Object.prototype.hasOwnProperty.call(cmd, AGENT_DELEGATION_TARGET_FIELD)) {
    if (wantsStructuredP2pRouting || wantsLegacyP2pRouting || hasMixedDelegationP2pFields(cmd) || hasLegacyP2pControlToken(text)) {
      emitDelegationError(AGENT_DELEGATION_ERROR_CODES.MIXED_DELEGATION_P2P_FIELDS);
      return;
    }
    if (hasUnsupportedDelegationFields(cmd) || isDelegationUnsupportedControlText(trimmedText)) {
      emitDelegationError(AGENT_DELEGATION_ERROR_CODES.DELEGATION_UNSUPPORTED_INPUT);
      return;
    }
    const parsedTarget = parseAgentDelegationTargetPayload(cmd[AGENT_DELEGATION_TARGET_FIELD]);
    if (!parsedTarget.ok) {
      emitDelegationError(parsedTarget.error);
      return;
    }
    if (trimmedText.length === 0) {
      emitDelegationError(AGENT_DELEGATION_ERROR_CODES.DELEGATION_EMPTY_TASK);
      return;
    }
    const result = await dispatchDelegatedSessionSend({
      caller: {
        userId: 'web',
        sessionName,
        projectName: getSession(sessionName)?.projectName ?? null,
        projectRoot: getSession(sessionName)?.projectDir ?? null,
      },
      targetSession: parsedTarget.payload.session,
      message: trimmedText,
    }, {
      listSessions,
      getSession,
      readTimeline: (originSessionName: string, limit: number) => timelineStore.read(originSessionName, { limit }),
    });
    if (result.status === 'error') {
      emitDelegationError(result.error, result.detail, parsedTarget.payload.session);
      return;
    }
    emitDelegationTerminalAck(serverLink, {
      commandId: effectiveId,
      sessionName,
      status: isLegacy ? 'accepted_legacy' : 'accepted',
      delegated: true,
      targetSession: result.target,
      delegationContextStatus: result.contextStatus,
    });
    return;
  }
  if (!wantsStructuredP2pRouting && !wantsLegacyP2pRouting && !isDaemonHandledControlSend) {
    emitAcceptedReceiptAck();
    if (!retireRestartContinuation(sessionName)) {
      logger.warn({ sessionName }, 'Failed to persist restart-continuation retirement on user send');
    }
  }

  // Persist UI locale only after the daemon-receipt ack has reached the client.
  // This metadata write is best-effort and must not delay ordinary session.send.
  // The web sends `uiLocale` on every send, not through a separate settings
  // save. Persist it onto the session record here (best-effort, synchronous,
  // debounced-write only -- see session-store.ts) so it durably outlives this
  // one turn: background work unrelated to any live prompt (e.g. task-pair
  // title generation, src/daemon/task-pairs/engine.ts's `brainUiLocale`) reads
  // it from the record later, not from the in-request overlay further below
  // that exists only to steer this turn's own prompts.
  if (requestedUiLocale && sessionName) {
    queueMicrotask(() => {
      try {
        const existingRecord = getSession(sessionName);
        // patchTransportConfigUiLocale stores this under its own sibling
        // transportConfig key, never inside transportConfig.supervision: that
        // object is a strictly validated snapshot that may be intentionally
        // absent, invalid, or legacy-repair-only, and either rebuilding it
        // through the normalizer or merely adding a field to it here would
        // silently change what every other reader sees (lost config, or an
        // unconfigured/repair-pending session on an ordinary send).
        if (existingRecord && isSupportedSupervisionTargetSessionType(existingRecord.agentType)
          && readTransportConfigUiLocale(existingRecord.transportConfig ?? null) !== requestedUiLocale) {
          upsertSession({
            ...existingRecord,
            transportConfig: patchTransportConfigUiLocale(existingRecord.transportConfig ?? null, requestedUiLocale),
          });
        }
      } catch (error) {
        logger.warn({ err: error, sessionName }, 'session.send: failed to persist uiLocale');
      }
    });
  }

  if (trimmedText === '/stop') {
    const activeThreadId = getActiveQuickCollabThreadId(sessionName);
    if (activeThreadId) {
      void closeQuickCollabThreadHttp(activeThreadId, 'user_stop', undefined, sessionName);
    }
    if (cancelTransportTurnNow(sessionName, effectiveId, serverLink)) {
      receiptAcked = true;
      return;
    }
  }

  const p2pSessionConfig = wantsStructuredP2pRouting
    ? await resolveStructuredP2pSessionConfig(sessionName, serverLink, clientP2pSessionConfig)
    : undefined;

  // ── P2P start gates (mandatory) ──
  // GATE 1: every structured P2P start must have a saved config (either sent
  //         from client or persisted on disk).
  // GATE 2: that config must contain at least one participant explicitly
  //         enabled with a non-skip mode — "no specific selected members → reject".
  // CAP:    no more than MAX_P2P_PARTICIPANTS (=5) enabled members.
  // Targeted, structured routing via the @ picker (`p2pAtTargets` with named
  // sessions, no '__all__' token) is exempt from gates 1+2 because the user
  // has explicitly named the targets in the message itself; the cap still
  // applies. The gates' purpose is to prevent the dropdown / `__all__` paths
  // from defaulting to "every active session" when saved config is missing.
  if (wantsStructuredP2pRouting) {
    const inlineAtTargets = (cmd as any).p2pAtTargets as Array<{ session: string; mode: string }> | undefined;
    const hasNamedAtTargets =
      Array.isArray(inlineAtTargets) &&
      inlineAtTargets.length > 0 &&
      inlineAtTargets.every((t) => t && typeof t.session === 'string' && t.session !== '__all__');
    const hasDirectNamedTarget = typeof directTargetSession === 'string'
      && directTargetSession.length > 0
      && directTargetSession !== '__all__';

    if (hasNamedAtTargets || hasDirectNamedTarget) {
      // @ picker / legacy directTargetSession — explicit per-message targets.
      // Only apply the cap; these do not need a saved dropdown config.
      const explicitTargetCount = hasNamedAtTargets ? inlineAtTargets!.length : 1;
      if (explicitTargetCount > MAX_P2P_PARTICIPANTS) {
        logger.warn({ sessionName, count: explicitTargetCount }, 'P2P start blocked: too many explicit targets');
        sendP2pTargetError(
          serverLink,
          sessionName,
          effectiveId,
          P2P_CONFIG_ERROR.TOO_MANY_PARTICIPANTS,
          `P2P participants exceed the limit of ${MAX_P2P_PARTICIPANTS}`,
        );
        return;
      }
    } else {
      // Dropdown / __all__ / config-mode path — must have saved config selecting members.
      if (!p2pSessionConfig || typeof p2pSessionConfig !== 'object') {
        logger.warn({ sessionName }, 'P2P start blocked: no saved P2P config');
        sendP2pTargetError(
          serverLink,
          sessionName,
          effectiveId,
          P2P_CONFIG_ERROR.NO_SAVED_CONFIG,
          'P2P requires a saved configuration before starting. Open the P2P settings panel and select members.',
        );
        return;
      }
      const enabledNames = getEnabledP2pMemberNames(p2pSessionConfig, {
        scopeSession: p2pScopeSession,
      });
      if (enabledNames.length === 0) {
        logger.warn({ sessionName }, 'P2P start blocked: saved config has no enabled members');
        sendP2pTargetError(
          serverLink,
          sessionName,
          effectiveId,
          P2P_CONFIG_ERROR.NO_ENABLED_PARTICIPANTS,
          'No P2P participants selected. Open settings and enable at least one member.',
        );
        return;
      }
      if (enabledNames.length > MAX_P2P_PARTICIPANTS) {
        logger.warn({ sessionName, count: enabledNames.length }, 'P2P start blocked: too many enabled members');
        sendP2pTargetError(
          serverLink,
          sessionName,
          effectiveId,
          P2P_CONFIG_ERROR.TOO_MANY_PARTICIPANTS,
          `P2P participants exceed the limit of ${MAX_P2P_PARTICIPANTS}. Reduce selection in the settings panel.`,
        );
        return;
      }
    }
  }
  let p2pRounds = (cmd as any).p2pRounds as number | undefined;
  let p2pExtraPrompt = (cmd as any).p2pExtraPrompt as string | undefined;
  const p2pLocale = (cmd as any).p2pLocale as string | undefined;
  const p2pHopTimeoutMs = (cmd as any).p2pHopTimeoutMs as number | undefined;
  const p2pAdvancedPresetKey = (cmd as any).p2pAdvancedPresetKey as string | undefined;
  const p2pAdvancedRounds = (cmd as any).p2pAdvancedRounds as P2pAdvancedRound[] | undefined;
  const p2pAdvancedRunTimeoutMinutes = (cmd as any).p2pAdvancedRunTimeoutMinutes as number | undefined;
  const p2pContextReducer = (cmd as any).p2pContextReducer as P2pContextReducerConfig | undefined;
  const p2pModeField = (cmd as any).p2pMode as string | undefined;
  // Dedicated-execution routing (OFF by default). Read from the launch payload
  // and normalized; `undefined`/absent keeps the run's final-execution prompt
  // byte-identical (no clones). This is the daemon receive-end of task 2.7 — the
  // web populates the payload; here it is validated and threaded into the run.
  const dedicatedExecutionRouting = normalizeDedicatedExecutionRoutingPayload(
    (cmd as any).dedicatedExecutionRouting,
  );
  const p2pAtTargets = (cmd as any).p2pAtTargets as Array<{ session: string; mode: string }> | undefined;
  const explicitTargets = directTargetSession
    ? [{ session: directTargetSession, mode: resolveSingleTargetMode(directTargetSession, directTargetMode, p2pSessionConfig) }]
    : p2pAtTargets;

  // Build P2P tokens from structured fields (frontend no longer injects @@tokens into text)
  let tokens: ParsedTokens;
  if (skipInlineRouting) {
    // External event payloads (e.g. automation webhooks) are untrusted data bound
    // strictly to the target session; never interpret inline P2P or @file tokens.
    tokens = { agents: [], files: [], cleanText: text };
  } else if (explicitTargets && explicitTargets.length > 0) {
    // @ picker targets — expand __all__ or use specific sessions
    const agents: P2pTarget[] = [];
    const files: string[] = [];
    for (const t of explicitTargets) {
      if (t.session === '__all__') {
        agents.push(...expandAllTargets(sessionName, t.mode, false, p2pSessionConfig));
      } else {
        const targetRecord = getSession(t.session);
        if (targetRecord && isP2pMemberEligibleSession(t.session, {
          scopeSession: p2pScopeSession,
          role: targetRecord.role,
        })) {
          agents.push({ session: t.session, mode: t.mode });
        }
      }
    }
    // Extract @file references from text
    for (const m of text.matchAll(FILE_TOKEN_RE)) files.push(m[1]);
    const cleanText = text.replace(FILE_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
    tokens = { agents, files, cleanText };
  } else if (p2pModeField) {
    // Dropdown P2P mode — expand to all targets
    const agents = expandAllTargets(sessionName, p2pModeField, !!(cmd as any).p2pExcludeSameType, p2pSessionConfig);
    const files: string[] = [];
    for (const m of text.matchAll(FILE_TOKEN_RE)) files.push(m[1]);
    const cleanText = text.replace(FILE_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
    tokens = { agents, files, cleanText };
  } else {
    // Legacy: parse @@tokens from text (backward compat with older frontends)
    tokens = parseAtTokens(text);
  }

  // Extract rounds from @@p2p-config(rounds=N) text token if not in WS field
  if (!skipInlineRouting && !p2pRounds) {
    const roundsMatch = /@@p2p-config\(rounds=(\d+)\)/.exec(text);
    if (roundsMatch) p2pRounds = Math.min(parseInt(roundsMatch[1], 10), 6);
  }

  // For combo pipelines, `p2pRounds` is the user-selected number of complete
  // flow cycles. The orchestrator expands each cycle into the full pipeline.
  const resolvedMode = p2pModeField ?? tokens.agents[0]?.mode ?? '';

  // All @@discuss tokens were rejected — sessions not found in store
  if (tokens.hadDiscussTokens) {
    logger.warn({ sessionName }, 'P2P: all @@discuss tokens had invalid session names — none matched session store');
    timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: 'No valid P2P targets — session names not found' });
    emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'no_valid_targets' });
    return;
  }

  // @@all(mode) from legacy text tokens — expand to all active sessions
  if (tokens.expandAll && tokens.agents.length === 0) {
    const mode = tokens.expandAll.mode;
    if (!p2pRounds && tokens.expandAll.rounds) {
      p2pRounds = tokens.expandAll.rounds;
    }
    tokens.agents.push(...expandAllTargets(sessionName, mode, tokens.expandAll.excludeSameType, p2pSessionConfig));
    if (tokens.agents.length === 0) {
      const unfilteredTargets = p2pSessionConfig
        ? expandAllTargets(sessionName, mode, tokens.expandAll.excludeSameType)
        : [];
      if (unfilteredTargets.length > 0) {
        logger.warn({ sessionName, mode }, '@@all: config filtered all eligible sessions');
        sendP2pTargetError(serverLink, sessionName, effectiveId, P2P_CONFIG_ERROR.NO_CONFIGURED_TARGETS, 'No configured P2P targets found');
        return;
      }
      logger.warn({ sessionName }, '@@all: no active sessions found in same domain');
      sendP2pTargetError(serverLink, sessionName, effectiveId, 'no_sessions', 'No active sessions found for @@all');
      return;
    }
    logger.info({ sessionName, targets: tokens.agents.map(a => a.session) }, '@@all expanded');
  }

  // No targets found from any source
  if ((explicitTargets || p2pModeField) && tokens.agents.length === 0) {
    const structuredMode = p2pModeField ?? explicitTargets?.find((t) => t.session === '__all__')?.mode;
    const unfilteredTargets = p2pSessionConfig && structuredMode
      ? expandAllTargets(sessionName, structuredMode, !!(cmd as any).p2pExcludeSameType)
      : [];
    if (unfilteredTargets.length > 0) {
      logger.warn({ sessionName, p2pModeField }, 'P2P: config filtered all eligible structured-routing targets');
      sendP2pTargetError(serverLink, sessionName, effectiveId, P2P_CONFIG_ERROR.NO_CONFIGURED_TARGETS, 'No configured P2P targets found');
      return;
    }
    logger.warn({ sessionName, p2pModeField }, 'P2P: no active sessions found for structured routing');
    sendP2pTargetError(serverLink, sessionName, effectiveId, 'no_sessions', 'No active sessions found');
    return;
  }

  if (tokens.agents.length > 0) {
    // P2P Quick Discussion — delegate to orchestrator
    try {
      // ── Concurrency guard: check for active P2P runs on same initiator ──
      const forceNew = !!(cmd as Record<string, unknown>).force;
      const existingRun = listP2pRuns().find(
        (r) => r.initiatorSession === sessionName && !P2P_TERMINAL_RUN_STATUSES.has(r.status),
      );

      if (existingRun && !forceNew) {
        // Conflict: active run exists, user didn't force → notify browser
        logger.info({ sessionName, existingRunId: existingRun.id }, 'P2P conflict: active run already exists');
        try {
          serverLink.send({
            type: 'p2p.conflict',
            existingRunId: existingRun.id,
            initiatorSession: sessionName,
            commandId: effectiveId,
          });
          // Send command.ack so pending message state clears
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'conflict' });
        } catch { /* not connected */ }
        return;
      }

      if (existingRun && forceNew) {
        // Force: cancel existing run first, then start new
        logger.info({ sessionName, existingRunId: existingRun.id }, 'P2P force: cancelling existing run');
        cancelP2pRun(existingRun.id, serverLink, {
          source: 'force_new_p2p',
          reason: 'existing_run_conflict_force',
          requestedBySession: sessionName,
        });
      }

      const record = getSession(sessionName);
      const projectDir = record?.projectDir ?? '';
      // The selected UI locale is a structured field. Prompt builders append
      // the final language line at the very end, leaving user extraPrompt
      // untouched and avoiding mid-prompt "reply in ..." hints that get missed.
      const legacyEnvelopePresent = isPlainRecord((cmd as Record<string, unknown>).p2pWorkflowLaunchEnvelope)
        || isPlainRecord((cmd as Record<string, unknown>).workflowLaunchEnvelope);
      if (legacyEnvelopePresent) {
        const errMsg = 'advanced_workflow_removed';
        logger.warn({ sessionName }, 'Legacy P2P advanced workflow launch envelope rejected (subsystem removed)');
        timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
        return;
      }
      const fileContents: Array<{ path: string; content: string }> = [];
      for (const fp of tokens.files.slice(0, MAX_P2P_FILE_PULL_COUNT)) {
        try {
          const absPath = nodePath.isAbsolute(fp) ? fp : nodePath.join(projectDir, fp);
          // Check for binary content (null bytes anywhere in the capped content)
          const content = await fsReadFileRaw(absPath, 'utf8');
          const capped = content.slice(0, 50_000);
          if (capped.includes('\0')) {
            // Binary file (image, etc.) — include path reference so agents can read it
            fileContents.push({ path: absPath, content: '' });
            continue;
          }
          fileContents.push({ path: fp, content: capped }); // cap at 50KB
        } catch { /* ignore unreadable files */ }
      }
      const run = await startP2pRun({
        initiatorSession: sessionName,
        targets: tokens.agents,
        userText: tokens.cleanText,
        locale: p2pLocale,
        fileContents,
        serverLink,
        rounds: p2pRounds,
        extraPrompt: p2pExtraPrompt,
        modeOverride: resolvedMode || undefined,
        hopTimeoutMs: p2pHopTimeoutMs,
        sharedActor,
        shareScope,
        launchOrigin: {
          kind: 'manual',
          commandId: effectiveId,
        },
        ...(dedicatedExecutionRouting ? { dedicatedExecutionRouting } : {}),
        advancedPresetKey: p2pAdvancedPresetKey,
        advancedRounds: p2pAdvancedRounds,
        advancedRunTimeoutMs: p2pAdvancedRunTimeoutMinutes != null ? p2pAdvancedRunTimeoutMinutes * 60_000 : undefined,
        contextReducer: p2pContextReducer,
      });
      // NOTE: do NOT emit a `user.message` on the initiator timeline here.
      // A P2P send is a COMMAND to start a discussion, not a chat message to
      // the main session's agent — it belongs in .imc/discussions/<run>.md,
      // not in the main session's chat stream. The web side is expected to
      // skip the optimistic pending bubble entirely when the send payload
      // carries p2pAtTargets/p2pMode (see SessionPane.onSend guard); with
      // no pending bubble to reconcile, no echo is needed.
      //
      // A previous commit (96218b5) mistakenly added a user.message echo
      // here "to clear the stuck spinner" — that fixed the spinner but
      // made every P2P send leave a stray committed user bubble in the
      // main session's chat, which the user correctly flagged as wrong
      // ("应该拦截掉发起 p2p 讨论"). The correct fix is at the web
      // composer: never inject the optimistic bubble for P2P sends.
      const status = isLegacy ? 'accepted_legacy' : 'accepted';
      timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status });
      emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status });
      try {
        serverLink.send({ type: 'p2p.run_started', runId: run.id, session: sessionName });
      } catch { /* not connected */ }
    } catch (err) {
      logger.error({ sessionName, err }, 'P2P run start failed');
      const errMsg = err instanceof Error ? err.message : String(err);
      // Emit error ack so the message exits pending state in the UI
      timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
      emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
    }
    return;
  }

  // Fast-path supported `/clear` and `/handoff` before waiting on any prior
  // relaunch or running skill/preference/path expansion so receipt ack and
  // starting feedback are immediate even when another relaunch is in flight.
  const isResetClearFast = !wantsStructuredP2pRouting
    && !wantsLegacyP2pRouting
    && isSessionControlCommandText(trimmedText, 'clear');
  const isResetHandoffFast = !wantsStructuredP2pRouting
    && !wantsLegacyP2pRouting
    && isSessionControlCommandText(trimmedText, 'handoff');
  if (isResetClearFast || isResetHandoffFast) {
    const fastRecord = getSession(sessionName);
    if (!fastRecord) {
      logger.warn(
        { sessionName, commandId: effectiveId },
        'handleSend: session record missing — emitting error ack instead of silent fallthrough',
      );
      timelineEmitter.emit(
        sessionName,
        'session.state',
        { state: 'error', error: 'session_missing' },
        { source: 'daemon', confidence: 'high' },
      );
      emitCommandAckReliable(serverLink, {
        commandId: effectiveId,
        sessionName,
        status: 'error',
        error: 'session_missing',
      });
      return;
    }
    const isTransportSessionFast = fastRecord.runtimeType === 'transport'
      || (typeof fastRecord.agentType === 'string' && isTransportAgent(fastRecord.agentType));
    if (
      (isTransportSessionFast && supportsTransportClear(fastRecord.agentType))
      || (fastRecord.runtimeType !== 'transport' && supportsProcessClear(fastRecord.agentType))
    ) {
      authorityBinding.current = bindProcessSharedMachineCommand(sessionName, fastRecord, cmd, undefined, authorityIssueSeq);
      emitTransportUserMessage(text);
      receiptAcked = true;
      await executeDaemonResetCommand({
        sessionName,
        serverLink,
        effectiveId,
        isLegacy,
        label: isResetHandoffFast
          ? (isTransportSessionFast ? 'session.handoff (transport)' : 'session.handoff')
          : (isTransportSessionFast ? 'session.clear (transport)' : 'session.clear'),
        expectedInstanceId: fastRecord.sessionInstanceId,
        run: (resetToken) => isResetHandoffFast
          ? handoffSessionConversation(fastRecord, serverLink, resetToken)
          : isTransportSessionFast
            ? clearTransportConversation(fastRecord, serverLink, resetToken)
            : clearProcessConversation(fastRecord, serverLink, resetToken),
        formatError: isTransportSessionFast
          ? describeTransportSendError
          : (err) => (err instanceof Error ? err.message : String(err)),
      });
      return;
    }
  }

  await waitForPendingSessionRelaunch(sessionName);

  // Transport sessions — route directly to the provider runtime, bypassing tmux.
  let transportRuntime = getTransportRuntime(sessionName);
  let record = (await import('../store/session-store.js')).getSession(sessionName);
  // Records who fed the session. A participant's turn is never cleared by a
  // later owner message: the window ends only when the session goes idle.
  authorityBinding.current = bindProcessSharedMachineCommand(
    sessionName,
    record,
    liveAuthorityCmd(),
    undefined,
    authorityFence.isCurrent() ? authorityIssueSeq : undefined,
  );

  // F4 fix (audit f395d49c-78c) — fail closed when the session record is missing.
  //
  // Without this guard, the code below evaluates `isTransportSession` via
  // `record?.runtimeType === 'transport' || (typeof record?.agentType ===
  // 'string' && isTransportAgent(record.agentType))`. When `record` is
  // undefined the expression resolves to false, so the message silently
  // falls through to the process-agent / tmux path further down
  // (around `sendProcessSessionMessage` ~line 3380+). That path uses
  // `agentType='unknown'` and tries to `sendKeys` to a tmux session
  // that does not exist; the failure is only logged, never surfaced to
  // the client. The user sees an "accepted" command.ack while the
  // message goes nowhere — bug 1 ("message bypasses queue, never
  // reaches SDK").
  //
  // Additionally, the providerSessionId-null branch (~line 3022 area)
  // would still emit `accepted` ack + queued state, but its
  // `if (record)` guard skips the relaunch dispatch entirely — so the
  // user receives an accepted ack with no actual recovery in flight.
  //
  // The safe behaviour for any record-missing send is the same
  // regardless of the runtime state: emit an explicit error ack so the
  // client surface can mark the message as failed and offer retry. We
  // do not attempt to enqueue or relaunch because the launch metadata
  // (agentType / projectDir / resume ids / transportConfig) only lives
  // on the record itself.
  if (!record) {
    logger.warn(
      { sessionName, commandId: effectiveId },
      'handleSend: session record missing — emitting error ack instead of silent fallthrough',
    );
    timelineEmitter.emit(
      sessionName,
      'session.state',
      { state: 'error', error: 'session_missing' },
      { source: 'daemon', confidence: 'high' },
    );
    emitCommandAckReliable(serverLink, {
      commandId: effectiveId,
      sessionName,
      status: 'error',
      error: 'session_missing',
    });
    return;
  }
  const capturedInstanceId = record.sessionInstanceId?.trim();
  const capturedCreatedAt = record.createdAt;

  const preferenceServerId = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  const isParticipantPreferenceBlocked = isSharedParticipantActor(cmd.sharedActor);
  const resolvedPreferenceUserId = preferenceUserIdForSend(cmd, record, preferenceServerId);
  const preferenceUserId = resolvedPreferenceUserId ?? DAEMON_LOCAL_PREFERENCE_USER_ID;
  const preferenceFeatureEnabled = isPreferenceFeatureEnabled()
    && resolvedPreferenceUserId !== undefined
    && !isParticipantPreferenceBlocked;
  const preferenceIngest = processPreferenceLines({
    text,
    featureEnabled: preferenceFeatureEnabled,
    sendOrigin: cmd.origin,
    userId: preferenceUserId,
    scopeKey: `${PREFERENCE_INGEST_SCOPE}:${preferenceUserId}`,
    messageId: effectiveId,
  });
  for (const event of preferenceIngest.telemetry) {
    incrementCounter(event.counter, { sendOrigin: event.sendOrigin });
  }
  const displayText = preferenceIngest.providerText;
  // Skill markers are kept in the user-facing timeline, while the daemon
  // reads only known ~/.agents/skills/<name>/SKILL.md files for the provider
  // copy. Unknown or malformed references remain literal and recoverable.
  if (skipInlineRouting && (record.agentType === 'shell' || record.agentType === 'script')) {
    logger.warn({ sessionName, agentType: record.agentType, commandId: effectiveId }, 'session.send: refusing external webhook delivery to raw executor session');
    timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: 'unsupported_target_session' });
    emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'unsupported_target_session' });
    return;
  }
  const skillExpansion = skipInlineRouting
    ? { text: displayText, matched: [], expanded: [] }
    : await expandAgentSkillReferences(displayText, undefined, { projectDir: record.projectDir });
  const skillProviderText = skillExpansion.text !== displayText ? skillExpansion.text : undefined;
  // Alias quick-insert expansion (A′) — pure/synchronous, computed ONCE here and
  // reused by every dispatch branch below. The timeline ALWAYS uses `displayText`
  // (original `;;(name)` markers); only the agent-bound copy is expanded:
  //   - legend (LLM / all transport agents): always delivers; markers kept in body
  //     with a prepended directive + `;;(name): value` legend lines.
  //   - inline (shell/script, process-only): substitutes values in place, and
  //     FAILS CLOSED when any marker is unresolved (no `;;(...)` reaches a shell).
  // `aliasProviderText` is set only when the agent-bound text actually differs, so
  // the no-alias path stays byte-identical. Values are never logged.
  const aliasMode = aliasExpansionModeFor(record.agentType ?? '');
  const aliasExpansion = skipInlineRouting
    ? { deliver: true as const, text: displayText, usedNames: [], unresolved: [] as string[] }
    : expandForAgent(skillProviderText ?? displayText, resolvedAliases, aliasMode, resolvedAliasNotes);
  // ── Alias fail-closed guard (A′, CRITICAL) ─────────────────────────────────
  // `deliver === false` ONLY for a raw executor (inline mode: shell/script, or an
  // unknown agent type that defaults to inline) with an UNRESOLVED `;;(name)`
  // marker. A raw executor consumes its text LITERALLY, so a literal `;;(name)`
  // must never reach it — on ANY dispatch path. This guard runs BEFORE every
  // enqueue/send below (transport no-runtime enqueue, transport runtime.send,
  // AND the process/tmux path), so the original marker text is never handed to a
  // shell/script agent regardless of runtime state. It runs AFTER the receipt ack
  // (line ~3099) and AFTER the `/stop` short-circuit, so the compose spinner has
  // already cleared; we then surface a terminal error ack + a non-blocking
  // diagnostic. Values are NEVER included in any emitted event.
  if (!aliasExpansion.deliver) {
    // Human-facing echo: the user still sees exactly what they tried to send,
    // markers intact (spec 8.5). Same emit shape as the ordinary transport path
    // (threads `commandId` so the web reconciles its optimistic bubble).
    emitTransportUserMessage(displayText);
    const markerList = aliasExpansion.unresolved.map((n) => `;;(${n})`).join(', ');
    timelineEmitter.emit(
      sessionName,
      'assistant.text',
      {
        ...attachDaemonUserNotice(
          DAEMON_USER_NOTICE_CODE.ALIAS_UNRESOLVED,
          `⚠️ Message not delivered: unresolved alias marker${aliasExpansion.unresolved.length === 1 ? '' : 's'} ${markerList} (${aliasExpansion.reason ?? ALIAS_REASONS.UNRESOLVED_FAILCLOSED}). Define the alias or remove the marker, then resend.`,
          { count: aliasExpansion.unresolved.length, detail: `${markerList} (${aliasExpansion.reason ?? ALIAS_REASONS.UNRESOLVED_FAILCLOSED})` },
        ),
        streaming: false,
        memoryExcluded: true,
      },
      { source: 'daemon', confidence: 'high' },
    );
    // Terminal error ack (dual-ack pattern): the prior `accepted` receipt ack is
    // non-terminal on the web, so this `error` ack flips the bubble to failed and
    // offers retry. Emit both the timeline event and the reliable/outbox ack, as
    // every other error path in handleSend does. `reason` carries the machine code
    // (never a value) so the client can localize.
    timelineEmitter.emit(sessionName, 'command.ack', {
      commandId: effectiveId,
      status: 'error',
      error: ALIAS_REASONS.UNRESOLVED_FAILCLOSED,
      reason: ALIAS_REASONS.UNRESOLVED_FAILCLOSED,
    });
    emitCommandAckReliable(serverLink, {
      commandId: effectiveId,
      sessionName,
      status: 'error',
      error: ALIAS_REASONS.UNRESOLVED_FAILCLOSED,
      reason: ALIAS_REASONS.UNRESOLVED_FAILCLOSED,
    });
    return;
  }
  const aliasProviderText = aliasExpansion.text !== displayText
    ? aliasExpansion.text
    : undefined;
  // RV-C audit anchor: on the DELIVER path, the timeline shows only `;;(name)`
  // markers while the agent receives the expanded value. Attach a non-displayed
  // anchor (referenced names + a SHA-256 over their resolved values — NEVER the
  // plaintext) to the human-facing `user.message` so "what did `;;(name)`
  // actually deliver" is auditable. `undefined` when no marker resolved, so the
  // no-alias path stays byte-identical. Values are never logged or emitted.
  const aliasAudit: AliasSendAudit | undefined = buildAliasSendAudit(displayText, resolvedAliases, resolvedAliasNotes);
  const aliasAuditExtra: Record<string, unknown> = aliasAudit ? { aliasAudit } : {};
  const sessionPreferenceProjectKey = sessionIdentityProjectKey({
    contextNamespace: record?.contextNamespace,
    project: record?.projectName,
  });
  const preferenceIsSharedHost = isDaemonHostConfirmedShared();
  const preferenceMessagePreamble = loadPreferenceProviderContext({
    enabled: preferenceFeatureEnabled && !isParticipantPreferenceBlocked,
    currentRecords: preferenceIngest.records,
  });
  const attachmentRetentionPreamble = buildAttachmentRetentionPreamble(displayText);
  const isShellLikeSendTarget = record?.agentType === 'shell' || record?.agentType === 'script';
  const isControlOrVerbatimCommand = isSlashControlCommandText(trimmedText)
    || Boolean((cmd as any).verbatim)
    || isShellLikeSendTarget
    || (record?.runtimeType !== 'transport' && trimmedText.startsWith('!'));
  const targetMachinePreamble = isControlOrVerbatimCommand
    ? undefined
    : buildTargetMachinePreamble(cmd.targetMachine);
  const referencedServersPreamble = isControlOrVerbatimCommand
    ? undefined
    : buildReferencedServersPreamble(
        displayText,
        sanitizeResolvedServers((cmd as Record<string, unknown>)[SERVER_SEND_FIELD]),
        preferenceServerId,
      );
  const referencedQuickCollabPreamble = isControlOrVerbatimCommand
    ? undefined
    : buildReferencedQuickCollabAgentsPreamble(
        displayText,
        sanitizeResolvedQuickCollabAgents((cmd as Record<string, unknown>)[QUICK_COLLAB_SEND_FIELD]),
        preferenceServerId,
      );
  const hostGroupRoster = isControlOrVerbatimCommand
    ? undefined
    : prepareQuickCollabHostRosterPreamble(sessionName, record?.runtimeEpoch, {
        label: record?.label,
        projectName: record?.projectName,
      });
  const hostGroupRosterPreamble = hostGroupRoster?.text;
  const isTransportSession = record?.runtimeType === 'transport'
    || (typeof record?.agentType === 'string' && isTransportAgent(record.agentType));
  // Transport sessions prepare and commit unseen quick-collab host activity
  // directly inside TransportSessionRuntime at provider dispatch/acceptance
  // time (handling resend queues, edits, native APPEND, and retries cleanly
  // with zero work on command.ack). Process sessions commit in `onTyped`.
  const hostCollabActivity = (isControlOrVerbatimCommand || isTransportSession)
    ? undefined
    : prepareQuickCollabHostActivityPreamble(sessionName);
  const hostCollabActivityPreamble = hostCollabActivity?.text;
  const targetMachineNodeId = targetMachinePreamble
    ? extractTargetMachineNodeIdFromPreamble(targetMachinePreamble)
    : undefined;
  const processAgentPreamble = mergeAgentMessagePreambles(
    targetMachinePreamble,
    referencedServersPreamble,
    referencedQuickCollabPreamble,
    hostGroupRosterPreamble,
    hostCollabActivityPreamble,
    attachmentRetentionPreamble,
  );
  const persistedSupervisionSnapshot = isSupportedSupervisionTargetSessionType(record?.agentType)
    ? extractSessionSupervisionSnapshot(record?.transportConfig ?? null)
    : null;
  const supervisionSnapshot = persistedSupervisionSnapshot && requestedUiLocale
    ? { ...persistedSupervisionSnapshot, uiLocale: requestedUiLocale }
    : persistedSupervisionSnapshot;
  // No legacy Brain-run on a `pairs` project: the pair engine owns supervision
  // there (see isBrainOwnedAutomaticSupervision in supervision-automation.ts).
  // The legacy Brain-run supervision path is retired. Pair projects are
  // marker-driven, while inert projects deliberately receive no supervision
  // contract or automatic task run even if an old snapshot survives upgrade.
  const supervisionRunRequested = false;
  // Fail closed on execution pools at START as well as at save. A session
  // persisted before the save gate existed can still be carrying
  // legacy_unconfigured pools, and starting an automatic run on it would be
  // exactly the silent legacy fallback the gate exists to prevent.
  const supervisionPoolGate = supervisionRunRequested
    ? evaluateAutomaticSupervisionEnablement(supervisionSnapshot)
    : ({ ok: true } as AutomaticSupervisionEnablementGate);
  if (!supervisionPoolGate.ok) {
    // Failing closed silently would look identical to supervision quietly not
    // working. Say why on the operator-visible supervision-warning channel,
    // reusing the same shared reason and guidance the UI and the authoritative
    // save use, so all three entry points speak with one voice.
    supervisionAutomation.warnExecutionPoolUnconfigured(
      sessionName,
      supervisionPoolGate.reason,
      supervisionPoolGate.guidance,
    );
  }
  const shouldTrackSupervisionTaskRun = supervisionRunRequested && supervisionPoolGate.ok;
  const agentMessagePreamble = mergeAgentMessagePreambles(
    targetMachinePreamble,
    referencedServersPreamble,
    referencedQuickCollabPreamble,
    hostGroupRosterPreamble,
    preferenceMessagePreamble,
    attachmentRetentionPreamble,
    shouldTrackSupervisionTaskRun && supervisionSnapshot
      ? supervisionSnapshot.mode === SUPERVISION_MODE.SUPERVISED_AUDIT
        ? buildSupervisedAuditExecutionPreamble(supervisionSnapshot.uiLocale)
        : buildSupervisionExecutionPreamble(supervisionSnapshot.uiLocale)
      : undefined,
  );
  if (!isParticipantPreferenceBlocked) {
    schedulePreferencePersistence({
      projectKey: sessionPreferenceProjectKey,
      serverId: preferenceServerId,
      isSharedHost: preferenceIsSharedHost,
      records: preferenceIngest.records,
      sendOrigin: normalizeSendOrigin(cmd.origin),
    });
  }
  const attachments: TransportAttachment[] = [];
  const transportUserEventId = (clientMessageId: string) => `transport-user:${clientMessageId}`;
  const isTransportHandoff = isSessionControlCommandText(trimmedText, 'handoff');
  if (isTransportSession && (isSessionControlCommandText(trimmedText, 'clear') || isTransportHandoff) && supportsTransportClear(record?.agentType)) {
    emitTransportUserMessage(text);
    receiptAcked = true;
    await executeDaemonResetCommand({
      sessionName,
      serverLink,
      effectiveId,
      isLegacy,
      label: isTransportHandoff ? 'session.handoff (transport)' : 'session.clear (transport)',
      expectedInstanceId: record!.sessionInstanceId,
      run: (resetToken) => isTransportHandoff
        ? handoffSessionConversation(record!, serverLink, resetToken)
        : clearTransportConversation(record!, serverLink, resetToken),
      formatError: describeTransportSendError,
    });
    return;
  }
  const liveBeforeTransportDispatch = getSession(sessionName);
  if (!isSameLogicalSessionInstance(liveBeforeTransportDispatch, capturedInstanceId, capturedCreatedAt)) {
    logger.warn({ sessionName, commandId: effectiveId }, 'handleSend: session replaced or deleted before transport dispatch');
    if (!suppressReceiptAck) {
      emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'session_missing' });
    }
    return;
  }
  record = liveBeforeTransportDispatch;
  transportRuntime = getTransportRuntime(sessionName) ?? transportRuntime;
  const offlineModelMatch = trimmedText.match(/^\/model\s+(\S+)(?:\s+.*)?$/);
  const offlineEffortMatch = trimmedText.match(/^\/(?:thinking|effort)\s+(\S+)\s*$/);
  const canHandleOfflineModelSwitch = Boolean(
    isTransportSession && record && offlineModelMatch && isModelSwitchAgent(record.agentType),
  );
  const canHandleOfflineEffortSwitch = Boolean(
    isTransportSession && record && offlineEffortMatch
      && (record.agentType === 'qoder-sdk' || supportsEffort(record.agentType)),
  );
  if (!transportRuntime && (canHandleOfflineModelSwitch || canHandleOfflineEffortSwitch)) {
    const release = await getMutex(sessionName).acquire();
    let liveAfterMutex: SessionRecord | undefined;
    let runtimeAfterMutex: TransportSessionRuntime | undefined;
    try {
      liveAfterMutex = getSession(sessionName);
      if (!isSameLogicalSessionInstance(liveAfterMutex, capturedInstanceId, capturedCreatedAt)) {
        logger.warn({ sessionName, commandId: effectiveId }, 'handleSend: session replaced or deleted before offline control switch');
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'session_missing' });
        return;
      }
      runtimeAfterMutex = getTransportRuntime(sessionName);
      if (!runtimeAfterMutex) {
        if (offlineModelMatch && isModelSwitchAgent(liveAfterMutex.agentType)) {
          emitTransportUserMessage(text);
          const result = await applyTransportModelSwitch(liveAfterMutex, undefined, offlineModelMatch[1], serverLink);
          const status = result.ok ? (isLegacy ? 'accepted_legacy' : 'accepted') : 'error';
          const failure = result.ok ? {} : { error: result.error };
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status, ...failure });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status, ...failure });
          return;
        }
        if (liveAfterMutex.agentType === 'qoder-sdk' && offlineEffortMatch) {
          const nextEffort = offlineEffortMatch[1];
          const errMsg = `Qoder thinking/effort controls are proof-gated in IM.codes v1: ${nextEffort}`;
          emitTransportUserMessage(text);
          timelineEmitter.emit(sessionName, 'assistant.text', {
            ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_UNSUPPORTED, `⚠️ ${errMsg}`, { level: nextEffort }),
            streaming: false,
            automation: true,
            memoryExcluded: true,
          }, { source: 'daemon', confidence: 'high' });
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
          return;
        }
        if (supportsEffort(liveAfterMutex.agentType) && offlineEffortMatch) {
          emitTransportUserMessage(text);
          const result = await applyTransportEffortSwitch(liveAfterMutex, undefined, offlineEffortMatch[1], serverLink);
          const status = result.ok ? (isLegacy ? 'accepted_legacy' : 'accepted') : 'error';
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status, ...(!result.ok ? { error: result.error } : {}) });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status, ...(!result.ok ? { error: result.error } : {}) });
          return;
        }
      }
    } finally {
      release();
    }
    if (runtimeAfterMutex && liveAfterMutex) {
      transportRuntime = runtimeAfterMutex;
      record = liveAfterMutex;
    }
  }
  if (!transportRuntime && isTransportSession) {
    const currentEnqueueRecord = record;
    // No runtime — provider is still (re)connecting. Queue the message for
    // automatic redelivery once `restoreTransportSessions()` rebuilds the
    // runtime instead of dropping it on the floor.
    //
    // Deliberately NOT emitting a user.message timeline event here — the
    // agent has not seen this message yet, only the daemon has. Surfacing
    // it as a committed timeline entry mid-outage would be a lie. The web
    // client's optimistic pending bubble stays in its "sending" state, and
    // the session.state 'queued' event below carries pendingMessageEntries
    // so the UI can surface the queue count. The real user.message event
    // is emitted by restoreTransportSessions when the drain actually
    // dispatches the entry via runtime.send().
    const providerLabel = currentEnqueueRecord.providerId ?? 'unknown';
    logger.info(
      { sessionName, providerId: currentEnqueueRecord.providerId, commandId: effectiveId },
      'session.send: transport session has no runtime — queuing for resend after reconnect',
    );
    const effectiveProviderText = aliasProviderText ?? internalAskMetadata?.providerText;
    const enqueueResult = enqueueResend(sessionName, {
      ...(recipientFromSessionRecord(currentEnqueueRecord) ? { recipient: recipientFromSessionRecord(currentEnqueueRecord) } : {}),
      text: displayText,
      ...(effectiveProviderText ? { providerText: effectiveProviderText } : {}),
      // The anchor travels with the expansion it describes. Without it an
      // offline-queued send still delivers the alias VALUE to the provider on
      // reconnect while the timeline records nothing about what was delivered.
      ...(aliasAudit ? { aliasAudit } : {}),
      ...(agentMessagePreamble ? { messagePreamble: agentMessagePreamble } : {}),
      ...(targetMachineNodeId ? { targetMachineNodeId } : {}),
      ...(sharedActor ? { sharedActor } : {}),
      ...liveCommandAuthorities(),
      ...(skipInlineRouting ? { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM } : {}),
      ...(effectiveAskAnswer ? { askAnswer: true as const } : {}),
      ...(effectiveAskAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
      ...(effectiveAskToolUseId ? { askToolUseId: effectiveAskToolUseId } : {}),
      ...(effectiveAskQuestionEventId ? { askQuestionEventId: effectiveAskQuestionEventId } : {}),
      ...(effectiveAskAnswerCommandId ? { askAnswerCommandId: effectiveAskAnswerCommandId } : {}),
      commandId: effectiveId,
      ...(inboundClientMessageId ? { clientMessageId: inboundClientMessageId } : {}),
      ...(requestedDeliveryMode ? { deliveryMode: requestedDeliveryMode } : {}),
      queuedAt: Date.now(),
    });
    if (!enqueueResult.accepted) {
      timelineEmitter.emit(sessionName, 'session.state', { state: 'error', error: 'transport_queue_unavailable' }, { source: 'daemon', confidence: 'high' });
      if (!suppressReceiptAck) {
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'transport_queue_unavailable' });
      }
      return;
    }
    hostGroupRoster?.commit();
    authorityBinding.dispatchOutcome = 'queued';
    // N-R3 fix (audit 0419d1ac-1f4) — surface a user-visible warning when
    // the resend queue overflow drops the oldest entry. Previously the
    // drop only logged at warn-level on the daemon, and the dropped
    // entry's clientMessageId was already inside `settledCommandIdsRef`
    // on the web (via `reconcileQueuedOptimisticMessages`), so a per-entry
    // `command.ack error` would have been swallowed. An `assistant.text`
    // summary is the only path the user actually sees.
    if (enqueueResult.droppedOldest) {
      timelineEmitter.emit(
        sessionName,
        'assistant.text',
        {
          ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.QUEUE_OVERFLOW, '⚠️ 排队消息已满（上限 10 条），最旧消息已被丢弃。请稍后重新发送。', { limit: 10 }),
          streaming: false,
          memoryExcluded: true,
        },
        { source: 'daemon', confidence: 'high' },
      );
    }
    if (shouldTrackSupervisionTaskRun && supervisionSnapshot) {
      supervisionAutomation.queueTaskIntent(sessionName, effectiveId, displayText, supervisionSnapshot);
    }
    const queued = getResendEntries(sessionName);
    const infoMsg = `⏳ Agent ${providerLabel} is restoring — ${queued.length} queued message${queued.length === 1 ? '' : 's'} will send automatically once ready.`;
    const infoDetail = `Agent ${providerLabel} is restoring`;
    timelineEmitter.emit(
      sessionName,
      'assistant.text',
      {
        ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING, infoMsg, { count: queued.length, detail: infoDetail }),
        streaming: false,
        memoryExcluded: true,
      },
      { source: 'daemon', confidence: 'high' },
    );
    timelineEmitter.emit(
      sessionName,
      'session.state',
      buildTransportQueueSessionStatePayload(sessionName, 'queued', 'command_handler_missing_runtime'),
      { source: 'daemon', confidence: 'high' },
    );
    emitAcceptedReceiptAck();
    void syncSubSessionIfNeeded(sessionName, serverLink);
    // Best-effort resume (or automatic handoff for unrecoverable AGY).
    // The resend queue drains on successful relaunch in FIFO order.
    void runExclusiveSessionRelaunch(sessionName, async () => {
      try {
        const liveForRelaunch = getSession(sessionName);
        if (!isSameLogicalSessionInstance(liveForRelaunch, capturedInstanceId, capturedCreatedAt)) return;
        if (getTransportRuntime(sessionName)?.providerSessionId) {
          const sm = await import('../agent/session-manager.js');
          if (typeof sm.drainTransportResendQueueForDispatch === 'function') {
            await sm.drainTransportResendQueueForDispatch(sessionName);
          }
          return;
        }
        await resumeTransportRuntimeAfterLoss(liveForRelaunch, {
          expectedInstanceId: capturedInstanceId,
          expectedCreatedAt: capturedCreatedAt,
        });
        if (!isSameLogicalSessionInstance(getSession(sessionName), capturedInstanceId, capturedCreatedAt)) return;
        if (getResendEntries(sessionName).length > 0 && getTransportRuntime(sessionName)?.providerSessionId) {
          const sm = await import('../agent/session-manager.js');
          if (typeof sm.drainTransportResendQueueForDispatch === 'function') {
            await sm.drainTransportResendQueueForDispatch(sessionName);
          }
        }
      } catch (err) {
        logger.error({ err, sessionName }, 'auto-resume after missing transport runtime failed');
        const resumeErr = describeTransportSendError(err);
        const latestFailed = getSession(sessionName);
        if (!isSameLogicalSessionInstance(latestFailed, capturedInstanceId, capturedCreatedAt)) return;
        const payload = (err as { agyResumeUnavailable?: boolean } | null)?.agyResumeUnavailable === true
          ? createDaemonUserNoticePayload(DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)
          : attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED, `⚠️ Auto-resume failed: ${resumeErr}. Restart the session manually to recover.`, { detail: resumeErr });
        timelineEmitter.emit(
          sessionName,
          'assistant.text',
          { ...payload, streaming: false, memoryExcluded: true },
          { source: 'daemon', confidence: 'high' },
        );
      }
    });
    return;
  }
  if (transportRuntime && !transportRuntime.providerSessionId) {
    const currentEnqueueRecord = record;
    // Runtime object is registered but its provider session id is null —
    // typically after a cancel or mid-init error left it stuck. Tear it down,
    // queue the user's message for resend, and kick off a resume (or auto-handoff
    // for unrecoverable AGY). `launchTransportSession` drains the resend queue
    // on success, so the message auto-delivers without user intervention.
    // Same "don't lie to the timeline" rule as the no-runtime branch above:
    // the agent hasn't seen this message yet. Skip the user.message emit
    // here and let the drain path emit it when the runtime actually
    // dispatches the entry.
    const providerLabel = currentEnqueueRecord?.providerId ?? 'unknown';
    logger.info(
      { sessionName, providerId: currentEnqueueRecord?.providerId, commandId: effectiveId },
      'session.send: transport runtime missing provider session id — queuing and auto-resuming',
    );
    const effectiveProviderText = aliasProviderText ?? internalAskMetadata?.providerText;
    const enqueueResultMissingSid = enqueueResend(sessionName, {
      ...(recipientFromSessionRecord(currentEnqueueRecord) ? { recipient: recipientFromSessionRecord(currentEnqueueRecord) } : {}),
      text: displayText,
      ...(effectiveProviderText ? { providerText: effectiveProviderText } : {}),
      // Same reason as the no-runtime branch above: the anchor must accompany
      // the expansion, or this delivery lands unauditable.
      ...(aliasAudit ? { aliasAudit } : {}),
      ...(agentMessagePreamble ? { messagePreamble: agentMessagePreamble } : {}),
      ...(targetMachineNodeId ? { targetMachineNodeId } : {}),
      ...(sharedActor ? { sharedActor } : {}),
      ...liveCommandAuthorities(),
      ...(skipInlineRouting ? { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM } : {}),
      ...(effectiveAskAnswer ? { askAnswer: true as const } : {}),
      ...(effectiveAskAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
      ...(effectiveAskToolUseId ? { askToolUseId: effectiveAskToolUseId } : {}),
      ...(effectiveAskQuestionEventId ? { askQuestionEventId: effectiveAskQuestionEventId } : {}),
      ...(effectiveAskAnswerCommandId ? { askAnswerCommandId: effectiveAskAnswerCommandId } : {}),
      commandId: effectiveId,
      ...(inboundClientMessageId ? { clientMessageId: inboundClientMessageId } : {}),
      ...(requestedDeliveryMode ? { deliveryMode: requestedDeliveryMode } : {}),
      queuedAt: Date.now(),
    });
    if (!enqueueResultMissingSid.accepted) {
      timelineEmitter.emit(sessionName, 'session.state', { state: 'error', error: 'transport_queue_unavailable' }, { source: 'daemon', confidence: 'high' });
      if (!suppressReceiptAck) {
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'transport_queue_unavailable' });
      }
      return;
    }
    hostGroupRoster?.commit();
    authorityBinding.dispatchOutcome = 'queued';
    // N-R3 fix (audit 0419d1ac-1f4) — surface droppedOldest the same way as
    // the no-runtime branch above.
    if (enqueueResultMissingSid.droppedOldest) {
      timelineEmitter.emit(
        sessionName,
        'assistant.text',
        {
          ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.QUEUE_OVERFLOW, '⚠️ 排队消息已满（上限 10 条），最旧消息已被丢弃。请稍后重新发送。', { limit: 10 }),
          streaming: false,
          memoryExcluded: true,
        },
        { source: 'daemon', confidence: 'high' },
      );
    }
    if (shouldTrackSupervisionTaskRun && supervisionSnapshot) {
      supervisionAutomation.queueTaskIntent(sessionName, effectiveId, displayText, supervisionSnapshot);
    }
    const queued = getResendEntries(sessionName);
    const infoMsg = `⏳ Provider ${providerLabel} runtime is recovering — will auto-resend ${queued.length} queued message${queued.length === 1 ? '' : 's'} once it is back.`;
    const infoDetail = `Provider ${providerLabel} runtime is recovering`;
    timelineEmitter.emit(
      sessionName,
      'assistant.text',
      {
        ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING, infoMsg, { count: queued.length, detail: infoDetail }),
        streaming: false,
        memoryExcluded: true,
      },
      { source: 'daemon', confidence: 'high' },
    );
    timelineEmitter.emit(
      sessionName,
      'session.state',
      buildTransportQueueSessionStatePayload(sessionName, 'queued', 'command_handler_provider_recovery'),
      { source: 'daemon', confidence: 'high' },
    );
    emitAcceptedReceiptAck();
    void syncSubSessionIfNeeded(sessionName, serverLink);
    // Best-effort resume (or automatic handoff for unrecoverable AGY).
    if (currentEnqueueRecord) {
      void runExclusiveSessionRelaunch(sessionName, async () => {
        try {
          const liveForRelaunch = getSession(sessionName);
          if (!isSameLogicalSessionInstance(liveForRelaunch, capturedInstanceId, capturedCreatedAt)) return;
          if (getTransportRuntime(sessionName)?.providerSessionId) {
            const sm = await import('../agent/session-manager.js');
            if (typeof sm.drainTransportResendQueueForDispatch === 'function') {
              await sm.drainTransportResendQueueForDispatch(sessionName);
            }
            return;
          }
          await resumeTransportRuntimeAfterLoss(liveForRelaunch, {
            expectedInstanceId: capturedInstanceId,
            expectedCreatedAt: capturedCreatedAt,
          });
          if (!isSameLogicalSessionInstance(getSession(sessionName), capturedInstanceId, capturedCreatedAt)) return;
          if (getResendEntries(sessionName).length > 0 && getTransportRuntime(sessionName)?.providerSessionId) {
            const sm = await import('../agent/session-manager.js');
            if (typeof sm.drainTransportResendQueueForDispatch === 'function') {
              await sm.drainTransportResendQueueForDispatch(sessionName);
            }
          }
        } catch (err) {
          logger.error({ err, sessionName }, 'auto-resume after provider-session-id loss failed');
          const resumeErr = describeTransportSendError(err);
          const latestFailed = getSession(sessionName);
          if (!isSameLogicalSessionInstance(latestFailed, capturedInstanceId, capturedCreatedAt)) return;
          const payload = (err as { agyResumeUnavailable?: boolean } | null)?.agyResumeUnavailable === true
            ? createDaemonUserNoticePayload(DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)
            : attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED, `⚠️ Auto-resume failed: ${resumeErr}. Restart the session manually to recover.`, { detail: resumeErr });
          timelineEmitter.emit(
            sessionName,
            'assistant.text',
            { ...payload, streaming: false, memoryExcluded: true },
            { source: 'daemon', confidence: 'high' },
          );
        }
      });
    }
    return;
  }
  if (transportRuntime) {
    if (pendingSessionRelaunches.has(sessionName)) {
      await waitForPendingSessionRelaunch(sessionName);
      const liveAfterRelaunch = getSession(sessionName);
      if (!isSameLogicalSessionInstance(liveAfterRelaunch, capturedInstanceId, capturedCreatedAt)) {
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: 'session_missing' });
        return;
      }
      transportRuntime = getTransportRuntime(sessionName) ?? transportRuntime;
      record = liveAfterRelaunch;
    }
    // `/compact` is intentionally NOT handled as daemon-side compaction here.
    // The transport runtime/provider capability decides whether it is translated
    // to an SDK RPC, forwarded as a verified slash command, or rejected visibly.
    // Falling through preserves the ordinary receipt-ack contract while keeping
    // provider-specific compact semantics at the SDK boundary.
    const modelMatch = trimmedText.match(/^\/model\s+(\S+)(?:\s+.*)?$/);
    if (record?.agentType === AGY_SDK_PROVIDER_ID && transportRuntime.supportsConfirmedModelSelection && modelMatch) {
      emitTransportUserMessage(text);
      const result = await switchSessionModelNow(sessionName, modelMatch[1], undefined, serverLink);
      const status = result.ok ? (isLegacy ? 'accepted_legacy' : 'accepted') : 'error';
      const failure = result.ok ? {} : { error: result.error };
      timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status, ...failure });
      emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status, ...failure });
      return;
    }
    const release = await getMutex(sessionName).acquire();
    try {
      const effortMatch = trimmedText.match(/^\/(?:thinking|effort)\s+(\S+)\s*$/);
      // `/fast on|off` is this product's switch, not Codex's own toggle: bare
      // `/fast` stays untouched so it still reaches the agent unchanged.
      const requestedServiceTier = classifyCodexFastCommand(trimmedText);
      if (requestedServiceTier && transportRuntime) {
        try {
          await transportRuntime.setServiceTier(requestedServiceTier);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'service_tier_failed';
          emitTransportUserMessage(text);
          timelineEmitter.emit(sessionName, 'assistant.text', {
            ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.SERVICE_TIER_CHANGE_FAILED, `⚠️ Could not change the service tier: ${reason}`, { detail: reason }),
            streaming: false,
            memoryExcluded: true,
          }, { source: 'daemon', confidence: 'high' });
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: reason });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: reason });
          return;
        }
        const nextRecord = { ...record, serviceTier: requestedServiceTier, updatedAt: Date.now() };
        upsertSession(nextRecord);
        persistSessionRecord(nextRecord, sessionName);
        await syncSessionMetadataAfterChange(sessionName, serverLink);
        emitTransportUserMessage(text);
        timelineEmitter.emit(sessionName, 'assistant.text', {
          ...attachDaemonUserNotice(
            isCodexFastServiceTier(requestedServiceTier)
              ? DAEMON_USER_NOTICE_CODE.FAST_MODE_ON
              : DAEMON_USER_NOTICE_CODE.FAST_MODE_OFF,
            isCodexFastServiceTier(requestedServiceTier)
              ? 'Fast mode is on for this session (1.5x speed, increased plan usage).'
              : 'Fast mode is off for this session.',
          ),
          streaming: false,
          automation: true,
          memoryExcluded: true,
        }, { source: 'daemon', confidence: 'high' });
        timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'accepted' });
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'accepted' });
        return;
      }
      if (record && modelMatch && isModelSwitchAgent(record.agentType)) {
        emitTransportUserMessage(text);
        const result = await applyTransportModelSwitch(record, transportRuntime, modelMatch[1], serverLink);
        if (result.ok) {
          const status = isLegacy ? 'accepted_legacy' : 'accepted';
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status });
        } else {
          timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: result.error });
          emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: result.error });
        }
        return;
      }
      if (record?.agentType === 'qoder-sdk' && effortMatch) {
        const nextEffort = effortMatch[1];
        const errMsg = `Qoder thinking/effort controls are proof-gated in IM.codes v1: ${nextEffort}`;
        emitTransportUserMessage(text);
        timelineEmitter.emit(sessionName, 'assistant.text', {
          ...attachDaemonUserNotice(DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_UNSUPPORTED, `⚠️ ${errMsg}`, { level: nextEffort }),
          streaming: false,
          automation: true,
          memoryExcluded: true,
        }, { source: 'daemon', confidence: 'high' });
        timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status: 'error', error: errMsg });
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
        return;
      }
      if (supportsEffort(record?.agentType) && effortMatch) {
        const nextEffort = effortMatch[1];
        emitTransportUserMessage(text);
        const result = await applyTransportEffortSwitch(record, transportRuntime, nextEffort, serverLink);
        const status = result.ok ? (isLegacy ? 'accepted_legacy' : 'accepted') : 'error';
        timelineEmitter.emit(sessionName, 'command.ack', { commandId: effectiveId, status, ...(!result.ok ? { error: result.error } : {}) });
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status, ...(!result.ok ? { error: result.error } : {}) });
        return;
      }
      if (record?.agentType === 'qwen' && record.qwenAuthType === 'qwen-oauth') {
        recordQwenOAuthRequest();
        refreshQwenQuotaUsageLabels(serverLink);
      }

      // send() is synchronous: dispatches immediately if idle, queues if busy.
      // Status changes come from transport runtime's onStatusChange callback.
      // Timeline text is ALWAYS `displayText` (markers intact). `providerText`
      // (the expanded agent-bound copy) rides the send metadata and only exists
      // when alias expansion actually changed the text — otherwise the metadata
      // shape stays exactly as before (byte-identical no-alias path).
      // `aliasAudit` must ride the metadata, not just the immediate emit: a
      // queued/resent message emits its user.message later from session-manager,
      // which can only anchor what the entry carries.
      const hasAskMeta = Boolean(
        effectiveAskAnswer
        || effectiveAskAsyncAnswer
        || effectiveAskToolUseId
        || effectiveAskQuestionEventId
        || effectiveAskAnswerCommandId
        || internalAskMetadata?.providerText,
      );
      const effectiveProviderText = aliasProviderText ?? internalAskMetadata?.providerText;
      const sendMetadata = (sharedActor || sharedMachineAuthority || ownerMachineAuthority || effectiveProviderText || aliasAudit || requestedDeliveryMode || targetMachineNodeId || hasAskMeta || skipInlineRouting)
        ? {
            ...(sharedActor ? { sharedActor } : {}),
            ...liveCommandAuthorities(),
            ...(skipInlineRouting ? { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM } : {}),
            ...(effectiveProviderText ? { providerText: effectiveProviderText } : {}),
            ...(aliasAudit ? { aliasAudit } : {}),
            ...(requestedDeliveryMode ? { deliveryMode: requestedDeliveryMode } : {}),
            ...(targetMachineNodeId ? { targetMachineNodeId } : {}),
            ...(effectiveAskAnswer ? { askAnswer: true as const } : {}),
            ...(effectiveAskAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
            ...(effectiveAskToolUseId ? { askToolUseId: effectiveAskToolUseId } : {}),
            ...(effectiveAskQuestionEventId ? { askQuestionEventId: effectiveAskQuestionEventId } : {}),
            ...(effectiveAskAnswerCommandId ? { askAnswerCommandId: effectiveAskAnswerCommandId } : {}),
          }
        : undefined;
      const result = agentMessagePreamble
        ? (sendMetadata
            ? transportRuntime.send(
              displayText,
              effectiveId,
              attachments.length > 0 ? attachments : undefined,
              agentMessagePreamble,
              sendMetadata,
            )
            : transportRuntime.send(
              displayText,
              effectiveId,
              attachments.length > 0 ? attachments : undefined,
              agentMessagePreamble,
            ))
        : (attachments.length > 0
            ? (sendMetadata
                ? transportRuntime.send(displayText, effectiveId, attachments, undefined, sendMetadata)
                : transportRuntime.send(displayText, effectiveId, attachments))
            : (sendMetadata
                ? transportRuntime.send(displayText, effectiveId, undefined, undefined, sendMetadata)
                : transportRuntime.send(displayText, effectiveId)));
      hostGroupRoster?.commit();
      authorityBinding.dispatchOutcome = result === 'queued' ? 'queued' : 'sent';
      if (shouldTrackSupervisionTaskRun && supervisionSnapshot) {
        // A busy-turn Append is an extension of the task already being
        // supervised, not a queued replacement task. queueTaskIntent() clears
        // the current run before recording the future one; doing that here
        // leaves the trailing queueAppended timeline row intentionally unable
        // to seed either run, so the eventual idle edge never gets audited.
        // If native append later falls back to an ordinary turn, its normal
        // user.message projection will seed implicit supervision at dispatch.
        if (result === 'queued' && requestedDeliveryMode !== MEMORY_MCP_SEND_DELIVERY_MODES.APPEND) {
          supervisionAutomation.queueTaskIntent(sessionName, effectiveId, displayText, supervisionSnapshot);
        } else if (result === 'sent') {
          supervisionAutomation.registerTaskIntent(sessionName, effectiveId, displayText, supervisionSnapshot);
        }
      }
      if (result === 'sent') {
        if (!shouldHideTimelineUserMessageForSessionControl(displayText)) {
          emitTransportUserMessage(
            displayText,
            {
              clientMessageId: effectiveId,
              ...(attachments.length > 0 ? { attachments } : {}),
              ...aliasAuditExtra,
              ...(effectiveAskToolUseId ? { askToolUseId: effectiveAskToolUseId } : {}),
              ...(effectiveAskQuestionEventId ? { askQuestionEventId: effectiveAskQuestionEventId } : {}),
              ...(effectiveAskAnswerCommandId ? { askAnswerCommandId: effectiveAskAnswerCommandId } : {}),
              ...(skipInlineRouting ? { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM } : {}),
            },
            transportUserEventId(effectiveId),
          );
        }
      }
      if (result === 'queued') {
        timelineEmitter.emit(
          sessionName,
          'session.state',
          buildTransportQueueSessionStatePayload(sessionName, 'queued', 'command_handler_runtime_send'),
          { source: 'daemon', confidence: 'high' },
        );
      }
      // Clear fresh-start flag — the new conversation is now active
      if (record?.qwenFreshOnResume) {
        upsertSession({ ...record, qwenFreshOnResume: undefined, updatedAt: Date.now() });
      }
      emitAcceptedReceiptAck();
    } catch (err) {
      const errMsg = describeTransportSendError(err);
      logger.error({ sessionName, err }, 'session.send (transport) failed');
      const failureLabel = isSessionControlCommandText(displayText, 'compact') ? 'Compact failed' : 'Send failed';
      timelineEmitter.emit(sessionName, 'assistant.text', {
        ...attachDaemonUserNotice(
          isSessionControlCommandText(displayText, 'compact')
            ? DAEMON_USER_NOTICE_CODE.COMPACT_FAILED
            : DAEMON_USER_NOTICE_CODE.MESSAGE_SEND_FAILED,
          `⚠️ ${failureLabel}: ${errMsg}`,
          { detail: errMsg },
        ),
        streaming: false,
        memoryExcluded: true,
      }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(sessionName, 'session.state', { state: 'idle', error: errMsg }, { source: 'daemon', confidence: 'high' });
      if (!receiptAcked && !suppressReceiptAck) {
        emitCommandAckReliable(serverLink, { commandId: effectiveId, sessionName, status: 'error', error: errMsg });
      }
    } finally {
      release();
    }
    return;
  }

  // NOTE: the alias fail-closed guard is enforced EARLIER — immediately after
  // `aliasExpansion` is computed (~line 3547) — so it protects every dispatch
  // path (transport enqueue, transport runtime.send, and this process/tmux path)
  // uniformly. By the time control reaches here, `aliasExpansion.deliver` is
  // guaranteed true. Do not re-add a guard here.

  // Preserve raw @file references for normal sends. Stable preferences are
  // session context, not per-turn recall: for tmux/process agents inject them
  // once per provider conversation, and reset the gate on clear/compact.
  // The agent-bound copy is the expanded text (`aliasExpansion.text`); the
  // human-facing timeline still shows the original markers via `displayText`.
  const isShellLike = record?.agentType === 'shell' || record?.agentType === 'script';
  const isVerbatimRequested = Boolean((cmd as any).verbatim || isShellLike);
  const finalText = isVerbatimRequested
    ? aliasExpansion.text
    : prepareProcessPreferenceProviderText({
        sessionName,
        providerText: aliasExpansion.text,
        preferenceContext: preferenceMessagePreamble,
      });

  const isProcessHandoff = isSessionControlCommandText(text, 'handoff');
  if ((isSessionControlCommandText(text, 'clear') || isProcessHandoff) && record?.runtimeType !== 'transport' && supportsProcessClear(record?.agentType)) {
    emitTransportUserMessage(text);
    receiptAcked = true;
    await executeDaemonResetCommand({
      sessionName,
      serverLink,
      effectiveId,
      isLegacy,
      label: isProcessHandoff ? 'session.handoff' : 'session.clear',
      expectedInstanceId: record.sessionInstanceId,
      run: (resetToken) => isProcessHandoff
        ? handoffSessionConversation(record, serverLink, resetToken)
        : clearProcessConversation(record, serverLink, resetToken),
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
    });
    return;
  }

  // Build attachment refs for any uploaded files referenced in the message
  if (tokens.files.length > 0) {
    const record = getSession(sessionName);
    const projectDir = record?.projectDir ?? '';
    const projectRealRoot = projectDir ? nodePath.resolve(projectDir) : '';
    const restrictToSessionUploads = isNonServerSharedActor(sharedActor);
    const isParticipant = isSharedParticipantActor(sharedActor);
    for (const fp of tokens.files) {
      const absPath = nodePath.isAbsolute(fp) ? fp : nodePath.join(projectDir, fp);
      const entry = lookupAttachment(absPath);
      if (entry) {
        if (restrictToSessionUploads) {
          const entrySessionName = extractAttachmentEntrySessionName(entry);
          const insideProject = !!projectRealRoot && isSameOrInsidePath(projectRealRoot, nodePath.resolve(entry.daemonPath));
          if (!insideProject && entrySessionName !== sessionName) continue;
        }
        if (isParticipant && entry.source !== 'upload' && await isParticipantSensitiveRealPath(entry.daemonPath, projectRealRoot ? { cwd: projectRealRoot } : undefined)) {
          continue;
        }
        attachments.push({
          id: entry.id,
          originalName: entry.originalName,
          mime: entry.mime,
          size: entry.size,
          daemonPath: entry.daemonPath,
        });
      }
    }
  }

  try {
    const processUserMetadata = (sharedActor || effectiveAskToolUseId || effectiveAskQuestionEventId || effectiveAskAnswerCommandId || skipInlineRouting)
      ? {
          ...(sharedActor ? { sharedActor } : {}),
          ...(skipInlineRouting ? { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM } : {}),
          ...(effectiveAskToolUseId ? { askToolUseId: effectiveAskToolUseId } : {}),
          ...(effectiveAskQuestionEventId ? { askQuestionEventId: effectiveAskQuestionEventId } : {}),
          ...(effectiveAskAnswerCommandId ? { askAnswerCommandId: effectiveAskAnswerCommandId } : {}),
        }
      : undefined;
    await sendProcessSessionMessage(sessionName, finalText, attachments, {
      onTyped: () => {
        authorityBinding.current?.typed();
        if (!isVerbatimRequested) {
          hostGroupRoster?.commit();
          hostCollabActivity?.commit();
        }
      },
      originalText: displayText,
      ...((processAgentPreamble && !isVerbatimRequested) ? { agentMessagePreamble: processAgentPreamble } : {}),
      commandId: effectiveId,
      isLegacy,
      ackAlreadySent: receiptAcked,
      serverLink,
      ...(aliasAudit ? { aliasAudit } : {}),
      ...(isVerbatimRequested ? { verbatim: true } : {}),
      ...(processUserMetadata ? { userMessageMetadata: processUserMetadata } : {}),
    });
  } catch (err) {
    logger.error({ sessionName, err }, 'session.send failed');
  }
}

/** Emit command.ack to the wire first, then local timeline and durable outbox. */
function emitCommandAck(
  sessionName: string,
  commandId: string,
  status: 'accepted' | 'accepted_legacy' | 'error',
  error: string | undefined,
  serverLink: (Pick<ServerLink, 'send'> & Partial<Pick<ServerLink, 'trySend'>>) | undefined,
): void {
  const sent = trySendCommandAck(serverLink, { commandId, sessionName, status, error });
  const ackPayload: Record<string, unknown> = { commandId, status };
  if (error) ackPayload.error = error;
  timelineEmitter.emit(sessionName, 'command.ack', ackPayload);
  const outbox = getDefaultAckOutbox();
  const enqueue = outbox.enqueue({
    commandId,
    sessionName,
    status,
    error,
    ts: Date.now(),
  });
  enqueue.then(() => {
    if (!sent) return;
    return outbox.markAcked(commandId);
  }).catch((err) => {
    logger.error({ commandId, err }, 'ackOutbox enqueue/ack failed');
  });
  if (!sent) {
    logger.warn({ commandId }, 'command.ack not sent, queued for retry');
  }
}

function emitProcessUserMessageEvent(
  sessionName: string,
  text: string,
  extra?: Record<string, unknown>,
  eventId?: string,
) {
  const payload: Record<string, unknown> = { text, ...(extra ?? {}) };
  return eventId
    ? timelineEmitter.emit(sessionName, 'user.message', payload, {
        source: 'daemon',
        confidence: 'high',
        eventId,
      })
    : timelineEmitter.emit(sessionName, 'user.message', payload);
}

async function sendProcessSessionMessage(
  sessionName: string,
  finalText: string,
  attachments: TransportAttachment[],
  options?: {
    /** Called once the text has been written to the terminal (not before: recall and the delivery lock come first). */
    onTyped?: () => void;
    /** Committed durably before writing any PTY bytes; paired with onPreWriteError rollback. */
    onBeforePtyWrite?: () => void;
    /** Invoked synchronously immediately before the first byte is written to the PTY. */
    onBeforeFirstByte?: () => void;
    /** Invoked synchronously immediately before spawning the terminal write subprocess (cancel/claim gate). */
    onBeforeDispatch?: () => void;
    /** Invoked only when sendShellAwareCommand fails before writing any PTY bytes. */
    onPreWriteError?: () => void;
    /** Rechecked after async recall and the delivery lock, before any terminal typing. */
    beforeTyping?: () => boolean;
    /** Invoked if a queued automation turn aborts in beforeTyping during async drain. */
    onAborted?: () => void;
    originalText?: string;
    commandId?: string;
    isLegacy?: boolean;
    ackAlreadySent?: boolean;
    serverLink?: Pick<ServerLink, 'send'>;
    /** RV-C non-displayed audit anchor for an alias-bearing send (no plaintext). */
    aliasAudit?: AliasSendAudit;
    /** Per-turn agent-only context that must never be projected to the timeline. */
    agentMessagePreamble?: string;
    /** Daemon-owned control turn already represented by its lifecycle event. */
    suppressTimeline?: boolean;
    /** Command mode: deliver `finalText` byte-for-byte (no sandbox rewrite, memory recall or preamble). */
    verbatim?: boolean;
    /** Whether to merge and consume any persisted crossVendorHandoff.pending pack on this turn. */
    consumePendingHandoff?: boolean;
    /** Abort without typing when no pending handoff pack is available inside the delivery lock. */
    requirePendingHandoff?: boolean;
    /** Trusted daemon-owned metadata for automation surfaces such as P2P.
     * Values are projected only to the local user.message event. */
    userMessageMetadata?: Readonly<{
      allowDuplicate?: boolean;
      memoryExcluded?: boolean;
      p2pRunId?: string;
      p2pDiscussionId?: string;
      p2pPhase?: string;
      cronRun?: CronRunTimelineProjection;
      /** Author of a non-human message (shared/chat-message-origin.ts). */
      messageOrigin?: ChatMessageOrigin;
      /** Non-server shared actor stamp matching transport user.message events. */
      sharedActor?: SharedActorEnvelope;
      /** Question identity when this human message answers an interactive ask card. */
      askToolUseId?: string;
      /** Timeline event identity when this human message answers an ask card without a toolUseId. */
      askQuestionEventId?: string;
      /** Command identity of the original ask.answer attempt, when applicable. */
      askAnswerCommandId?: string;
    }>;
  },
): Promise<boolean> {
  // ── Step 1: Confirm receipt to the user IMMEDIATELY ─────────────────────────
  // This is the daemon-receipt confirmation. It happens BEFORE the mutex,
  // BEFORE memory recall, BEFORE any tmux work — so the spinner clears in one
  // WS RTT regardless of how busy the agent or daemon is. The actual delivery
  // to the agent happens in the background.
  const extra: Record<string, unknown> = {};
  if (attachments.length > 0) extra.attachments = attachments;
  if (options?.commandId) extra.commandId = options.commandId;
  // RV-C: attach the alias audit anchor to the human-facing user.message. It
  // carries only referenced names + a hash of resolved values, never plaintext.
  if (options?.aliasAudit) extra.aliasAudit = options.aliasAudit;
  if (options?.userMessageMetadata) Object.assign(extra, options.userMessageMetadata);
  const deferUserEventForCron = Boolean(options?.userMessageMetadata?.cronRun) && !options?.suppressTimeline;
  let userEvent = (options?.suppressTimeline || deferUserEventForCron)
    ? undefined
    : emitProcessUserMessageEvent(sessionName, options?.originalText ?? finalText, extra);
  if (options?.commandId && !options.ackAlreadySent) {
    const status = options.isLegacy ? 'accepted_legacy' : 'accepted';
    emitCommandAck(sessionName, options.commandId, status, undefined, options.serverLink);
  }

  const deliveryTurn = reserveProcessDeliveryTurn(sessionName);
  const agentType = getSession(sessionName)?.agentType ?? 'unknown';
  const isShellLike = agentType === 'shell' || agentType === 'script';
  const isVerbatim = Boolean(options?.verbatim || isShellLike);

  // ── Step 2: Prepare advisory context outside the per-session delivery lock ──
  // Path sandboxing and memory recall can touch disk/SQLite/embedding state.
  // They must not block earlier queued tmux writes any longer than necessary.
  let sendText = finalText;
  try {
    if (!isVerbatim && agentType === 'codex') {
      sendText = await rewritePathsForSandbox(sessionName, finalText);
    }
  } catch (rewriteErr) {
    logger.warn({ sessionName, err: rewriteErr }, 'sandbox path rewrite failed — sending original message');
    sendText = finalText;
  }

  let memoryContext: Awaited<ReturnType<typeof prependLocalMemory>> = { text: sendText };
  let memoryRecallCancelled = false;
  try {
    if (!isVerbatim) {
      const deadlineAt = Date.now() + PROCESS_MEMORY_RECALL_DEADLINE_MS;
      memoryContext = await withDeadline(
        prependLocalMemory(sendText, sessionName, {
          deadlineAt,
          isCancelled: () => memoryRecallCancelled,
        }),
        PROCESS_MEMORY_RECALL_DEADLINE_MS,
        'memory_recall_timeout',
      );
      sendText = memoryContext.text;
    }
  } catch (recallErr) {
    memoryRecallCancelled = true;
    rollbackSummarySyncReservation(memoryContext.summaryReservation);
    logger.warn({ sessionName, timeoutMs: PROCESS_MEMORY_RECALL_DEADLINE_MS, err: recallErr }, 'memory recall skipped — sending without memory injection');
  }

  const agentMessagePreamble = options?.agentMessagePreamble?.trim();
  const isSlashOrBang = isSlashControlCommandText(finalText.trim()) || finalText.trimStart().startsWith('!');
  const isControlOrBangTurn = isVerbatim || isSlashOrBang;
  if (agentMessagePreamble && !isControlOrBangTurn) {
    sendText = `${agentMessagePreamble}\n\n${sendText}`;
  }
  const wantsPendingHandoff = !isShellLike
    && !isSlashOrBang
    && (options?.consumePendingHandoff ?? !isVerbatim);
  if (wantsPendingHandoff) {
    try {
      const waitForBuild = getSessionManagerOptional('waitForPendingHandoffBuild');
      if (typeof waitForBuild === 'function') {
        await waitForBuild(sessionName);
      }
      const waitForInjection = getSessionManagerOptional('waitForPendingProcessHandoffInjection');
      if (typeof waitForInjection === 'function') {
        await waitForInjection(sessionName);
      }
    } catch {
      // Non-fatal in isolated mock suites.
    }
  }

  // ── Step 3: Serialize only the actual stdin write ──────────────────────────
  // The delivery turn is reserved before async preparation, so parallel recall
  // cannot reorder two user messages for the same process session.
  await deliveryTurn.waitForTurn();
  const release = await getMutex(sessionName).acquire();
  try {
    const liveRecord = getSession(sessionName);
    const liveAgentType = liveRecord?.agentType ?? agentType;
    const liveIsVerbatim = Boolean(options?.verbatim || isShellLikeAgentType(liveAgentType));
    if (options?.beforeTyping && !options.beforeTyping()) {
      rollbackSummarySyncReservation(memoryContext.summaryReservation);
      return false;
    }
    const shouldMergePendingHandoff = !isShellLikeAgentType(liveAgentType)
      && !isSlashOrBang
      && (options?.consumePendingHandoff ?? !liveIsVerbatim);
    const pendingHandoff = shouldMergePendingHandoff ? liveRecord?.crossVendorHandoff?.pending : undefined;
    if (options?.requirePendingHandoff && !pendingHandoff) {
      rollbackSummarySyncReservation(memoryContext.summaryReservation);
      return false;
    }
    const handoffOwnerInstanceId = liveRecord?.sessionInstanceId;
    const textToDeliver = pendingHandoff
      ? `[${pendingHandoff.sourceAgentType} handoff — ${pendingHandoff.cutoff.ts}]\n${pendingHandoff.text}\n\n${sendText}`
      : sendText;
    let ptyWriteStarted = false;
    try {
      options?.onBeforePtyWrite?.();
      recordProcessSessionUserTriggeredTurn(
        sessionName,
        isUserTriggeredTurnEntry({
          text: options?.originalText ?? finalText,
          messageOrigin: options?.userMessageMetadata?.messageOrigin,
          cronRun: options?.userMessageMetadata?.cronRun,
          p2pRunId: options?.userMessageMetadata?.p2pRunId,
        }),
      );
      await sendShellAwareCommand(sessionName, textToDeliver, liveAgentType, liveIsVerbatim, () => {
        options?.onBeforeFirstByte?.();
        ptyWriteStarted = true;
      }, options?.onBeforeDispatch);
      if (!userEvent && deferUserEventForCron) {
        userEvent = emitProcessUserMessageEvent(sessionName, options?.originalText ?? finalText, extra);
      }
      if (pendingHandoff) {
        try {
          const markConsumed = getSessionManagerOptional('markProcessHandoffPackConsumed');
          if (typeof markConsumed === 'function') {
            markConsumed(sessionName, pendingHandoff.cutoff, liveAgentType, handoffOwnerInstanceId);
          } else {
            const latest = getSession(sessionName);
            const state = latest?.crossVendorHandoff;
            if (
              latest
              && (!handoffOwnerInstanceId || latest.sessionInstanceId === handoffOwnerInstanceId)
              && state?.pending
              && state.pending.cutoff.epoch === pendingHandoff.cutoff.epoch
              && state.pending.cutoff.seq === pendingHandoff.cutoff.seq
            ) {
              upsertSession({
                ...latest,
                crossVendorHandoff: {
                  ...state,
                  pending: undefined,
                  cutoffs: { ...(state.cutoffs ?? {}), [liveAgentType]: pendingHandoff.cutoff },
                },
                updatedAt: Date.now(),
              });
            }
          }
        } catch {
          // Best-effort post-write pending cleanup.
        }
      }
      options?.onTyped?.();
    } catch (sendErr) {
      if (!ptyWriteStarted) {
        try {
          options?.onPreWriteError?.();
        } catch {
          // Best-effort rollback only when proven pre-write failure occurred.
        }
      }
      throw sendErr;
    }
  } catch (sendErr) {
    rollbackSummarySyncReservation(memoryContext.summaryReservation);
    const errMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
    logger.error({ sessionName, err: sendErr }, 'sendShellAwareCommand failed after ack');
    try {
      emitSessionInlineError(sessionName, `Failed to deliver message to agent: ${errMsg}`);
    } catch { /* best-effort */ }
    throw sendErr;
  } finally {
    release();
    deliveryTurn.releaseTurn();
  }

  commitSummarySyncReservation(memoryContext.summaryReservation);

  // ── Step 4: Post-delivery — emit memory.context + record hits ──────────────
  if (memoryContext.timelinePayload && userEvent) {
    timelineEmitter.emit(sessionName, 'memory.context', {
      ...memoryContext.timelinePayload,
      relatedToEventId: userEvent.eventId,
    });
    if (memoryContext.hitIds && memoryContext.hitIds.length > 0) {
      getContextStoreClient().fireAndForget('recordMemoryHits', [memoryContext.hitIds]);
    }
  }
  if (agentType === 'opencode') {
    const { scheduleCatchup } = await import('./opencode-watcher.js');
    scheduleCatchup(sessionName);
  }
  return true;
}

export async function drainProcessAutomationQueue(sessionName: string): Promise<void> {
  await drainExtractedProcessAutomationQueue(sessionName, processAutomationQueueHost);
}

export async function sendProcessSessionMessageForAutomation(
  sessionName: string,
  text: string,
  options?: {
    commandId?: string;
    ackAlreadySent?: boolean;
    deliveryMode?: MemoryMcpSendDeliveryMode;
    forceQueue?: boolean;
    suppressTimeline?: boolean;
    /** Command mode (shared/send-command-mode.ts): no memory recall, sandbox path rewrite or preamble. */
    verbatim?: boolean;
    /** Merge and consume persisted crossVendorHandoff.pending on this turn. */
    consumePendingHandoff?: boolean;
    /** Abort before typing if no pending handoff pack is available. */
    requirePendingHandoff?: boolean;
    /** The text reached the terminal (an idle edge after this ends the turn it started). */
    onTyped?: () => void;
    /** Durable pre-write claim inside the mutex before typing PTY bytes. */
    onBeforePtyWrite?: () => void;
    /** Invoked synchronously immediately before the first byte is written to the PTY. */
    onBeforeFirstByte?: () => void;
    /** Invoked synchronously immediately before spawning the terminal write subprocess (cancel/claim gate). */
    onBeforeDispatch?: () => void;
    /** Proven pre-write rollback before any PTY byte was emitted. */
    onPreWriteError?: () => void;
    /** Rechecked after async recall and the delivery lock, before any terminal typing. */
    beforeTyping?: () => boolean;
    /** Invoked if a queued automation turn aborts in beforeTyping during async drain. */
    onAborted?: () => void;
    /** Invoked when a newer fire of the same cron job supersedes this queued entry. */
    onSuperseded?: () => void;
    /** Comparable occurrence order timestamp for out-of-order cron coalescing. */
    cronOrder?: number;
    userMessageMetadata?: Readonly<{
      allowDuplicate?: boolean;
      memoryExcluded?: boolean;
      p2pRunId?: string;
      p2pDiscussionId?: string;
      p2pPhase?: string;
      cronRun?: CronRunTimelineProjection;
      /** Author of a non-human message (shared/chat-message-origin.ts). */
      messageOrigin?: ChatMessageOrigin;
      /** Non-server shared actor stamp matching transport user.message events. */
      sharedActor?: SharedActorEnvelope;
      /** Question identity when this human message answers an interactive ask card. */
      askToolUseId?: string;
      /** Timeline event identity when this human message answers an ask card without a toolUseId. */
      askQuestionEventId?: string;
      /** Command identity of the original ask.answer attempt, when applicable. */
      askAnswerCommandId?: string;
    }>;
  },
): Promise<'sent' | 'queued' | 'aborted'> {
  const sendOpts: Parameters<typeof sendProcessSessionMessage>[3] & {
    onSuperseded?: () => void;
    cronOrder?: number;
  } = {
    originalText: text,
    ...(options?.commandId ? { commandId: options.commandId } : {}),
    ...(typeof options?.cronOrder === 'number' ? { cronOrder: options.cronOrder } : {}),
    ...(options?.ackAlreadySent ? { ackAlreadySent: true } : {}),
    ...(options?.verbatim ? { verbatim: true } : {}),
    ...(options?.consumePendingHandoff ? { consumePendingHandoff: true } : {}),
    ...(options?.requirePendingHandoff ? { requirePendingHandoff: true } : {}),
    ...(options?.suppressTimeline ? { suppressTimeline: true } : {}),
    ...(options?.onTyped ? { onTyped: options.onTyped } : {}),
    ...(options?.onBeforePtyWrite ? { onBeforePtyWrite: options.onBeforePtyWrite } : {}),
    ...(options?.onBeforeFirstByte ? { onBeforeFirstByte: options.onBeforeFirstByte } : {}),
    ...(options?.onBeforeDispatch ? { onBeforeDispatch: options.onBeforeDispatch } : {}),
    ...(options?.onPreWriteError ? { onPreWriteError: options.onPreWriteError } : {}),
    ...(options?.beforeTyping ? { beforeTyping: options.beforeTyping } : {}),
    ...(options?.onAborted ? { onAborted: options.onAborted } : {}),
    ...(options?.onSuperseded ? { onSuperseded: options.onSuperseded } : {}),
    ...(options?.userMessageMetadata ? { userMessageMetadata: options.userMessageMetadata } : {}),
  };

  if (options?.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE) {
    const session = getSession(sessionName);
    const hasPendingQueue = hasProcessAutomationQueuePending(sessionName);
    const isBusy = Boolean(options?.forceQueue)
      || (session !== null && session !== undefined && PROCESS_IN_PROGRESS_STATES.has(session.state));
    if (isBusy || hasPendingQueue) {
      ensureProcessAutomationQueueHooks(processAutomationQueueHost);
      const enqueued = enqueueProcessAutomationMessage(sessionName, text, sendOpts, processAutomationQueueHost);
      logger.debug({ sessionName, depth: enqueued.depth, supersededCount: enqueued.supersededCount }, 'Queued process session automation message');
      return enqueued.staleCronSuperseded ? 'aborted' : 'queued';
    }
  }

  const delivered = await sendProcessSessionMessage(sessionName, text, [], sendOpts);
  return delivered ? 'sent' : 'aborted';
}

async function resolveProcessRecallQueryContext(
  sessionName: string,
): Promise<{
  namespace?: SessionRecord['contextNamespace'];
  repo?: string;
  currentEnterpriseId?: string;
}> {
  const record = getSession(sessionName);
  if (record?.contextNamespace?.projectId) {
    return {
      namespace: record.contextNamespace,
      repo: record.contextNamespace.projectId,
      currentEnterpriseId: record.contextNamespace.enterpriseId,
    };
  }

  const projectDir = record?.projectDir?.trim();
  let originUrl: string | null | undefined;
  if (projectDir) {
    try {
      const repo = await detectRepo(projectDir);
      originUrl = repo.info?.remoteUrl ?? null;
    } catch {
      originUrl = null;
    }
  }

  const canonical = await processRecallRepositoryIdentityService.resolveAsync({
    cwd: projectDir,
    originUrl,
  });
  const projectId = canonical.key || record?.projectName;
  if (!projectId) return {};
  return {
    namespace: { scope: 'personal', projectId },
    repo: projectId,
  };
}

function discardStaleTransportQueueOwnership(
  sessionName: string,
  runtime: {
    recipientIdentity?: QueueRecipientIdentity;
    discardDurableQueueStateForRecipientConflict?: () => unknown;
  },
  context: string,
): void {
  const recipient = runtime.recipientIdentity ?? null;
  const discarded = typeof runtime.discardDurableQueueStateForRecipientConflict === 'function'
    ? runtime.discardDurableQueueStateForRecipientConflict()
    : getTransportQueueStore().discardSessionQueueState(sessionName, recipient);
  logger.warn(
    { sessionName, context, discarded },
    'Transport queue command discarded stale recipient ownership instead of leaving queue unavailable',
  );
}

async function handleEditQueuedTransportMessage(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName : '';
  const clientMessageId = typeof cmd.clientMessageId === 'string' ? cmd.clientMessageId.trim() : '';
  const text = typeof cmd.text === 'string' ? cmd.text : '';
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : `edit-queued-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  if (!sessionName || !clientMessageId || text.length === 0) return;
  const runtime = getTransportRuntime(sessionName);
  const record = getSession(sessionName);
  if (!runtime || record?.runtimeType !== 'transport') {
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error: 'Transport session unavailable' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error: 'Transport session unavailable' });
    return;
  }
  const release = await getMutex(sessionName).acquire();
  try {
    // Re-resolve aliases for the EDITED text. The edit may introduce or keep
    // `;;(name)` markers; without this the provider receives the literal marker
    // (legend agents) or the send fails closed (shell/script).
    const editResolved: SendAliasResolution = cmd.resolvedAliases && typeof cmd.resolvedAliases === 'object' && !Array.isArray(cmd.resolvedAliases)
      ? cmd.resolvedAliases as SendAliasResolution
      : {};
    const editNotes: SendAliasNotes = cmd.resolvedAliasNotes && typeof cmd.resolvedAliasNotes === 'object' && !Array.isArray(cmd.resolvedAliasNotes)
      ? cmd.resolvedAliasNotes as SendAliasNotes
      : {};
    const editExpansion = expandForAgent(
      text,
      editResolved,
      aliasExpansionModeFor(String(record?.agentType ?? '')),
      editNotes,
    );
    const editAudit = buildAliasSendAudit(text, editResolved, editNotes);
    // One replacement value, used by BOTH store writes below. `store.edit`
    // clears the previous expansion and only restores what it is handed, so a
    // second call without this would silently undo the runtime's write and a
    // restart before drain would deliver a bare marker with no anchor.
    const editReplacement = {
      ...(editExpansion.deliver && editExpansion.text !== text ? { providerText: editExpansion.text } : {}),
      ...(editAudit ? { aliasAudit: editAudit } : {}),
    };
    const edited = runtime.editPendingMessage(clientMessageId, text, editReplacement);
    if (!edited) {
      timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error: 'Queued message not found' });
      emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error: 'Queued message not found' });
      return;
    }
    supervisionAutomation.updateQueuedTaskIntent(sessionName, clientMessageId, text);
    peerAuditService.invalidateQueuedEdit(sessionName);
    let queueSnapshot = getTransportQueueStore().readSnapshotSafely(sessionName, 'edit_queued_message_before');
    try {
      queueSnapshot = getTransportQueueStore().edit(sessionName, clientMessageId, text, undefined, editReplacement);
    } catch (err) {
      logger.warn({ err, sessionName, clientMessageId }, 'transport queue sqlite edit failed for queued message');
    }
    timelineEmitter.emit(sessionName, 'session.state', {
      state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
      ...transportQueueSnapshotToPayload(queueSnapshot),
    }, { source: 'daemon', confidence: 'high' });
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
  } finally {
    release();
  }
}

async function handleUndoQueuedTransportMessage(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName : '';
  const clientMessageId = typeof cmd.clientMessageId === 'string' ? cmd.clientMessageId.trim() : '';
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : `undo-queued-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  if (!sessionName || !clientMessageId) return;
  const runtime = getTransportRuntime(sessionName);
  const record = getSession(sessionName);
  if (!runtime || record?.runtimeType !== 'transport') {
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error: 'Transport session unavailable' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error: 'Transport session unavailable' });
    return;
  }
  const release = await getMutex(sessionName).acquire();
  try {
    // A pre-recipient-identity row may belong to this exact persisted session,
    // but name equality alone is never authority. Let the runtime prove and
    // complete its bounded adoption before any status or private-data mutation.
    if (runtime.recipientIdentity && runtime.adoptLegacyQueueRecipient?.() === false) {
      discardStaleTransportQueueOwnership(sessionName, runtime, 'undo_queued_message_adopt_failed');
      const queueSnapshot = getTransportQueueStore().readSnapshotSafelyForRecipient(
        sessionName,
        runtime.recipientIdentity,
        'undo_queued_message_stale_discard',
      );
      timelineEmitter.emit(sessionName, 'session.state', {
        state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
        ...transportQueueSnapshotToPayload(queueSnapshot),
      }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
      emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
      return;
    }
    const removed = runtime.removePendingMessage(clientMessageId);
    // The SQLite queue authority — not the runtime's in-memory queue — is what
    // keeps the UI queued bubble alive. After a daemon restart the row can still
    // exist in SQLite while the runtime's _pendingMessages is empty (not yet
    // rehydrated), so removePendingMessage no-ops. The old `!removed`
    // early-return then skipped the store drop entirely and the bubble became
    // undeletable ("daemon queue is empty but the frontend can't delete it").
    // Treat the entry as deletable whenever it is a live `queued` row in the
    // store, independent of runtime membership; `drop` itself is idempotent.
    // Bounded, idempotent recovery at the AUTHORITATIVE entry point.
    // `restoreExpiredHandoffs` already existed but its only caller was the
    // automatic-audit path, so a lease that expired while the daemon was down
    // stayed `handoff_inflight` forever. Because the check below counts only
    // `queued` rows, such a row was invisible to delete: the ack claimed success
    // while the row survived and the UI bubble came back. Healing here (rather
    // than in the UI) also means a daemon restart recovers it on first touch.
    try {
      getTransportQueueStore().restoreExpiredHandoffs(sessionName, Date.now());
    } catch (err) {
      logger.warn({ err, sessionName, clientMessageId }, 'expired handoff recovery failed before undo');
    }
    let queueSnapshot = getTransportQueueStore().readSnapshotSafely(sessionName, 'undo_queued_message_before');
    // Deletability is a property of the ROW EXISTING in the authority, not of one
    // particular status value. The previous fix here only counted `queued`, so a
    // row parked in `handoff_inflight` (its lease long expired) plus an empty
    // runtime made BOTH `removed` and this flag false: the handler took the
    // "already absent" success path, never called drop, and the next snapshot
    // resurrected the bubble the user had just deleted. Field case: an entry
    // whose handoff lease expired two days earlier and had no delivery tombstone.
    const storeEntry = queueSnapshot.pendingMessageEntries.find(
      (entry) => entry.clientMessageId === clientMessageId,
    );
    const queuedInStore = storeEntry !== undefined;
    // ...but an ACTIVE handoff is genuinely mid-delivery. Dropping it would be
    // the opposite failure: the provider may already have the text while the UI
    // reports a successful delete. Only an EXPIRED lease is reclaimable here;
    // a live one is reported as too_late so the caller sees the truth instead of
    // a false success or a UI-only tombstone.
    const handoffStillLive = storeEntry?.status === 'handoff_inflight'
      && getTransportQueueStore().hasLiveHandoff(sessionName, clientMessageId);
    if (handoffStillLive) {
      timelineEmitter.emit(sessionName, 'command.ack', {
        commandId, status: 'error', error: 'too_late: message is already being delivered',
      });
      emitCommandAckReliable(serverLink, {
        commandId, sessionName, status: 'error', error: 'too_late: message is already being delivered',
      });
      return;
    }
    // Even an apparently absent id must pass through atomic cancellation. The
    // matching send handler can still be awaiting context/runtime work on this
    // ordered socket; accepting here without a tombstone lets its later enqueue
    // resurrect a deletion that the user was told succeeded.
    supervisionAutomation.removeQueuedTaskIntent(sessionName, clientMessageId);
    peerAuditService.invalidateQueuedEdit(sessionName);
    try {
      // Prove the LIVE runtime identity. The atomic cancellation also leaves a
      // durable tombstone, so an async send/recovery callback that arrives after
      // this point cannot resurrect the same logical message.
      const cancellation = getTransportQueueStore().cancelQueuedMessage(
        sessionName,
        clientMessageId,
        (runtime as { recipientIdentity?: QueueRecipientIdentity }).recipientIdentity ?? null,
      );
      if (cancellation.status === 'identity_mismatch') {
        discardStaleTransportQueueOwnership(sessionName, runtime, 'undo_queued_message_identity_mismatch');
        queueSnapshot = getTransportQueueStore().readSnapshotSafelyForRecipient(
          sessionName,
          runtime.recipientIdentity ?? null,
          'undo_queued_message_identity_discard',
        );
      } else {
        queueSnapshot = cancellation.snapshot;
      }
    } catch (err) {
      // The SQLite row is the queue authority. If cancellation threw, the row is
      // STILL THERE — the delete did NOT happen — so we must NOT ack success
      // (that would leave the message queued on the backend while the UI claims
      // it is deleted). Ack an error so the frontend rolls the bubble back and
      // the state stays truthful.
      logger.warn({ err, sessionName, clientMessageId }, 'transport queue sqlite drop failed for undo queued message');
      timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error: 'Queue delete failed' });
      emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error: 'Queue delete failed' });
      return;
    }
    timelineEmitter.emit(sessionName, 'session.state', {
      state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
      ...transportQueueSnapshotToPayload(queueSnapshot),
    }, { source: 'daemon', confidence: 'high' });
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
  } finally {
    release();
  }
}

function emitActiveQueueAppendResult(sessionName: string, result: Extract<import('../agent/transport-session-runtime.js').AppendQueuedMessagesResult, { status: 'delivered' }>): void {
  for (const entry of result.entries) {
    supervisionAutomation.removeQueuedTaskIntent(sessionName, entry.clientMessageId);
    if (result.projectionCommitted) continue;
    const payload = {
      text: entry.text,
      commandId: entry.clientMessageId,
      clientMessageId: entry.clientMessageId,
      allowDuplicate: true,
      // This row records an in-turn queue steer. It extends the currently
      // supervised task and must not seed a second implicit run at idle.
      queueAppended: true,
      pendingMessageVersion: result.queueSnapshot.pendingMessageVersion,
      ...queuedUserMessageAttribution(entry),
    };
    timelineEmitter.emit(
      sessionName,
      'user.message',
      payload,
      { source: 'daemon', confidence: 'high', eventId: `transport-user:${entry.clientMessageId}` },
    );
    persistTransportUserMessage(sessionName, entry.text, payload, `transport-user:${entry.clientMessageId}`);
  }
  for (const fact of result.projectionCommitted ? [] : result.deliveryFacts) {
    timelineEmitter.emit(sessionName, 'transport.queue.delivery', { ...fact }, {
      source: 'daemon',
      confidence: 'high',
    });
  }

}

async function handleAppendQueuedTransportMessages(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : '';
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : `append-queued-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const clientMessageIds = Array.isArray(cmd.clientMessageIds)
    ? [...new Set(cmd.clientMessageIds.flatMap((value) => (
        typeof value === 'string' && value.trim() ? [value.trim()] : []
      )))]
    : [];
  // `extras` ride the RELIABLE ack: emitCommandAckReliable persists them in the
  // ack outbox and replays them verbatim, so a browser that never received the
  // best-effort timeline broadcast can still reconcile from the ack alone.
  const reject = (error: string, extras: Record<string, unknown> = {}): void => {
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'error', error, ...extras });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error, ...extras });
  };
  if (!sessionName || clientMessageIds.length === 0 || clientMessageIds.length > TRANSPORT_QUEUE_APPEND_MAX_ENTRIES) {
    reject('Invalid queued message selection');
    return;
  }

  // session.send emits its receipt ack before all asynchronous preparation is
  // complete. If this append targets one of those optimistic rows, let that
  // exact send reach the runtime/store before deciding that the id is absent.
  await waitForSelectedSessionSends(sessionName, clientMessageIds);

  const runtime = getTransportRuntime(sessionName);
  const record = getSession(sessionName);
  if (!runtime || record?.runtimeType !== 'transport') {
    reject('Transport session unavailable');
    return;
  }

  if (!runtime.providerSessionId && record) {
    const appendInstanceId = record.sessionInstanceId?.trim();
    const appendCreatedAt = record.createdAt;
    void runExclusiveSessionRelaunch(sessionName, async () => {
      try {
        const live = getSession(sessionName);
        if (!isSameLogicalSessionInstance(live, appendInstanceId, appendCreatedAt)) return;
        await resumeTransportRuntimeAfterLoss(live, {
          expectedInstanceId: appendInstanceId,
          expectedCreatedAt: appendCreatedAt,
        });
      } catch (err) {
        logger.error({ err, sessionName }, 'auto-resume after append with missing provider session id failed');
      }
    });
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
    return;
  }

  const release = await getMutex(sessionName).acquire();
  try {
    if (runtime.recipientIdentity && runtime.adoptLegacyQueueRecipient?.() === false) {
      discardStaleTransportQueueOwnership(sessionName, runtime, 'append_queued_messages_adopt_failed');
      const queueSnapshot = getTransportQueueStore().readSnapshotSafelyForRecipient(
        sessionName,
        runtime.recipientIdentity,
        'append_queued_messages_stale_discard',
      );
      timelineEmitter.emit(sessionName, 'session.state', {
        state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
        ...transportQueueSnapshotToPayload(queueSnapshot),
      }, { source: 'daemon', confidence: 'high' });
      reject('Queued message state was stale and discarded');
      return;
    }
    // Same bounded recovery boundary as the delete path: append reads the
    // runtime's pending list, so a row stranded in an EXPIRED handoff (or one
    // that only survives in SQLite after a restart) was unreachable here too.
    // Recovering first makes it `queued` again and rehydrate brings it into the
    // runtime; a still-ACTIVE handoff stays out and is correctly not appended.
    try {
      getTransportQueueStore().restoreExpiredHandoffs(sessionName, Date.now());
      runtime.rehydratePendingFromStore?.('command-handler');
    } catch (err) {
      logger.warn({ err, sessionName }, 'expired handoff recovery failed before append');
    }
    // This is the external, user-initiated append/append-all entry point:
    // opt into the "no active turn -> dispatch the queue as a fresh turn"
    // fallback (the internal scheduled active-append-flush loop does not).
    const result = await runtime.appendPendingMessagesToActiveTurn(
      clientMessageIds, commandId, undefined, { allowDispatchAsNewTurn: true },
    );
    if (result.status === 'dispatched_as_new_turn' || result.status === 'deferred') {
      // No turn was active by the time the runtime looked (or the provider
      // reported the turn gone); the pending queue was dispatched as a fresh
      // turn instead of appended in-place. `deferred` is the same hand-off
      // when the runtime still owns a dispatch that has not settled: the rows
      // stay queued and drain the moment it settles. This is success from the
      // caller's point of view — the queued messages are on their way — so ack
      // normally and broadcast the now-accurate state (the drain already
      // flipped `sending`/`pendingCount`) instead of the stale "already
      // finished" error this closure used to return.
      const queuePayload = buildTransportQueueSnapshotPayload(sessionName, 'command_handler');
      timelineEmitter.emit(sessionName, 'session.state', {
        state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
        ...queuePayload,
      }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
      emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
      return;
    }
    if (result.status !== 'delivered') {
      const error = result.status === 'unsupported'
        ? 'Active-turn append is not supported by this provider'
        : result.status === 'attachments_unsupported'
          ? 'Queued messages with attachments cannot be appended to an active turn'
          : result.status === 'control_unsupported'
            ? 'Queued control commands cannot be appended to an active turn'
            : result.status === 'stale'
              ? 'The active turn already finished'
              : 'Queued message not found';
      // Partial native batches can already have irreversible admissions. A
      // reliable error ack must carry the exact current survivors too, so a
      // viewer that missed delivery facts cannot restore/resend accepted rows.
      const queuePayload = buildTransportQueueSnapshotPayload(sessionName, 'command_handler');
      timelineEmitter.emit(sessionName, 'session.state', {
        state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
        ...queuePayload,
        queueReconcilesCommandId: commandId,
      }, { source: 'daemon', confidence: 'high' });
      reject(error, {
        queueEpoch: queuePayload.queueEpoch,
        queueAuthorityId: queuePayload.queueAuthorityId,
        pendingMessageVersion: queuePayload.pendingMessageVersion,
        pendingMessageEntries: queuePayload.pendingMessageEntries,
        failedMessageEntries: queuePayload.failedMessageEntries,
        queueReconcilesCommandId: commandId,
        ...(queuePayload.degraded !== undefined ? { degraded: queuePayload.degraded } : {}),
        ...(queuePayload.degradedReason ? { degradedReason: queuePayload.degradedReason } : {}),
      });
      return;
    }

    emitActiveQueueAppendResult(sessionName, result);
    timelineEmitter.emit(sessionName, 'session.state', {
      state: runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
      ...transportQueueSnapshotToPayload(result.queueSnapshot),
    }, { source: 'daemon', confidence: 'high' });
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
  } catch (error) {
    logger.warn({ error, sessionName, clientMessageIds }, 'active-turn queue append failed');
    reject('Failed to append queued messages');
  } finally {
    release();
  }
}

/**
 * Globally delete (hide) timeline messages. Initiated by a right-click in the web UI;
 * the deletion is durable and propagates to every viewer.
 *
 * One rendered bubble can be several stored events (consecutive assistant.text
 * segments merge into one block), so the request names every stored event id of
 * the block (`eventIds`; `eventId` alone still works for older web builds).
 *
 * Mechanism per id: re-emit the event with `hidden: true` plus the sticky
 * `userDeleted` payload flag (TIMELINE_USER_DELETED_PAYLOAD_KEY). The stable-eventId
 * path in `timelineEmitter.emit` replaces it in the ring buffer and re-broadcasts to
 * all viewers; the flag makes the tombstone win every same-eventId merge on the daemon
 * AND every web client (a later stream delta, a hydrated copy or a stale cache row
 * cannot resurrect it); the JSONL append + SQLite `hidden` column make it durable
 * across refresh/restart. `streaming` is forced false so a message deleted mid-stream
 * is persisted (streaming deltas are deliberately not).
 *
 * An id the daemon no longer holds (older than the JSONL retention window, or only in
 * a web cache/history page) is NOT an error: the user can see it, so it gets a
 * tombstone too, typed by the client's hint. No store read happens on this path - the
 * old handler tail-scanned 5000 JSONL events synchronously on the main thread and
 * answered "Message not found" for everything older, which the web then ignored.
 *
 * The agent's already-processed conversation context is intentionally untouched -
 * this removes the message from the timeline view, it does not rewrite history the
 * model already saw. Double-insurance write path: the server pod-routes the command
 * by serverId, and the daemon independently re-checks that it owns `sessionName`.
 */
function readTimelineDeleteTargets(cmd: Record<string, unknown>): { ids: string[]; tooMany: boolean } {
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (id && id.length <= TIMELINE_DELETE_MAX_EVENT_ID_LENGTH) seen.add(id);
  };
  add(cmd.eventId);
  if (Array.isArray(cmd.eventIds)) {
    if (cmd.eventIds.length > TIMELINE_DELETE_MAX_EVENT_IDS) return { ids: [], tooMany: true };
    for (const value of cmd.eventIds) add(value);
  }
  return { ids: [...seen], tooMany: false };
}

async function handleDeleteTimelineMessage(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const startedAt = performance.now();
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName : '';
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim()
    ? cmd.commandId.trim()
    : `delete-msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const { ids, tooMany } = readTimelineDeleteTargets(cmd);

  const ackError = (error: TimelineDeleteErrorCode, detail?: Record<string, unknown>): void => {
    logger.warn({ sessionName, commandId, error, requested: ids.length, durationMs: Math.round(performance.now() - startedAt), ...detail }, 'timeline delete rejected');
    timelineEmitter.emit(sessionName || '_unknown', 'command.ack', { commandId, status: 'error', error });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'error', error });
  };
  const ackAccepted = (): void => {
    timelineEmitter.emit(sessionName, 'command.ack', { commandId, status: 'accepted' });
    emitCommandAckReliable(serverLink, { commandId, sessionName, status: 'accepted' });
  };

  // Every failure path answers: a silent return is what left the web with no feedback.
  if (!sessionName || (ids.length === 0 && !tooMany)) {
    ackError(TIMELINE_DELETE_ERROR_CODES.INVALID_REQUEST);
    return;
  }
  if (tooMany) {
    ackError(TIMELINE_DELETE_ERROR_CODES.TOO_MANY_TARGETS);
    return;
  }
  // Authorize: this daemon must actually own the session before touching its timeline.
  if (!getSession(sessionName)) {
    ackError(TIMELINE_DELETE_ERROR_CODES.SESSION_NOT_FOUND);
    return;
  }

  const typeHints = cmd.eventTypes && typeof cmd.eventTypes === 'object' && !Array.isArray(cmd.eventTypes)
    ? cmd.eventTypes as Record<string, unknown>
    : {};
  let fromBuffer = 0;
  let unknownToDaemon = 0;
  let alreadyDeleted = 0;
  try {
    const buffered = new Map<string, TimelineEvent>();
    for (const event of timelineEmitter.getBufferedEvents(sessionName)) buffered.set(event.eventId, event);
    for (const id of ids) {
      const target = buffered.get(id);
      if (target && isUserDeletedTimelineEvent(target)) {
        alreadyDeleted += 1; // Idempotent - already deleted.
        continue;
      }
      if (target) {
        fromBuffer += 1;
        timelineEmitter.emit(sessionName, target.type, {
          ...target.payload,
          streaming: false,
          [TIMELINE_USER_DELETED_PAYLOAD_KEY]: true,
        }, {
          eventId: target.eventId,
          hidden: true,
          source: target.source,
          confidence: target.confidence,
        });
        continue;
      }
      unknownToDaemon += 1;
      const hinted = typeof typeHints[id] === 'string' ? typeHints[id] as string : '';
      timelineEmitter.emit(sessionName, (DELETABLE_TOMBSTONE_TYPES.has(hinted) ? hinted : 'assistant.text') as TimelineEvent['type'], {
        [TIMELINE_USER_DELETED_PAYLOAD_KEY]: true,
      }, {
        eventId: id,
        hidden: true,
      });
    }
  } catch (err) {
    logger.error({ err, sessionName, commandId, requested: ids.length }, 'timeline delete failed');
    ackError(TIMELINE_DELETE_ERROR_CODES.FAILED);
    return;
  }
  ackAccepted();
  logger.info({
    sessionName,
    commandId,
    requested: ids.length,
    fromBuffer,
    tombstonedWithoutOriginal: unknownToDaemon,
    alreadyDeleted,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  }, 'timeline delete handled');
}

async function handleInput(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  if (!sessionName || cmd.data === undefined) return;
  const inputRecord = getSession(sessionName);
  // Transport sessions have no terminal and never reach the process authority window.
  const binding = getTransportRuntime(sessionName)
    ? undefined
    : bindProcessSharedMachineCommand(sessionName, inputRecord, cmd);
  try {
    await handleInputBound(cmd, serverLink);
  } finally {
    // Written (or failed, counted anyway: fail closed): an idle edge may end this line's turn from now on.
    binding?.typed();
  }
}

async function handleInputBound(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const data = cmd.data as string | undefined;

  // session.input SHALL NOT require or process commandId
  if (!sessionName || data === undefined) return;

  // Transport sessions have no terminal, but ESC should cancel the active turn.
  const transportRuntime = getTransportRuntime(sessionName);
  if (transportRuntime) {
    if (data === '\x1b') {
      cancelTransportTurnNow(sessionName, undefined, undefined);
    }
    return;
  }

  if (getLiveSessionTerminalBackend(sessionName, getSession(sessionName)) === 'rust-pty') {
    const stageStartedAt = Date.now();
    terminalStageTrace('browser_input_received', sessionName, stageStartedAt);
    try {
      rustPtyHost.sendInput(sessionName, data);
      terminalStageTrace('sendRawInput_complete', sessionName, stageStartedAt);
    } catch (err) {
      const record = getSession(sessionName);
      if (record && isShellLikeAgentType(record.agentType) && record.state !== 'stopped') {
        try {
          await runExclusiveSessionRelaunch(sessionName, async () => {
            await relaunchSessionWithSettings(record, {
              agentType: record.agentType as AgentType,
              projectDir: record.projectDir,
              label: record.label ?? null,
              description: record.description ?? null,
            });
            handleSubscribe({ session: sessionName, raw: true }, serverLink);
          });
          rustPtyHost.sendInput(sessionName, data);
        } catch (recoveryError) {
          logger.warn({ sessionName, err, recoveryError }, 'rust-pty session.input recovery failed');
        }
      } else {
        logger.error({ sessionName, err }, 'rust-pty session.input failed');
      }
    }
    return;
  }

  // node-pty writes are synchronous once the ConPTY module is loaded.  Do not
  // queue browser keystrokes behind the process-send mutex on Windows: that
  // mutex is also held while agent commands perform network/filesystem work,
  // which made a shell echo wait hundreds of milliseconds under load.  The WS
  // dispatcher already invokes messages in arrival order and node-pty preserves
  // write ordering, so the fast path keeps input ordering without coupling it
  // to the long-running process command lane.
  if (!terminalInputNeedsSessionMutex(BACKEND)) {
    const stageStartedAt = Date.now();
    terminalStageTrace('browser_input_received', sessionName, stageStartedAt);
    try {
      await sendRawInput(sessionName, data);
      terminalStageTrace('sendRawInput_complete', sessionName, stageStartedAt);
    } catch (err) {
      logger.error({ sessionName, err }, 'session.input failed');
    }
    return;
  }

  // Serialized via same per-session mutex (no commandId, no retry)
  const release = await getMutex(sessionName).acquire();
  try {
    // For Codex and Gemini, ESC doesn't interrupt an ongoing task — they need Ctrl+C.
    // Remap ESC → Ctrl+C for these agents so interrupt behavior is consistent with CC.
    const liveRecord = getSession(sessionName);
    const agentType = liveRecord?.agentType;
    const isEsc = data === '\x1b';
    if (agentType && agentType !== 'shell' && agentType !== 'script' && (isEsc || data === '\x03')) {
      if (!markSessionUserStopped(sessionName)) {
        logger.warn({ sessionName }, 'Failed to persist userStopped restart-continuation state on terminal interrupt');
      }
    }
    if (isEsc && agentType === 'codex') {
      await sendRawInput(sessionName, '\x03'); // Ctrl+C
    } else {
      await sendRawInput(sessionName, data);
    }
  } catch (err) {
    logger.error({ sessionName, err }, 'session.input failed');
    const record = getSession(sessionName);
    const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    const tmuxGone = isShellLikeAgentType(record?.agentType)
      && (message.includes('no server running')
        || message.includes("can't find pane")
        || message.includes("can't find session")
        || message.includes("can't find window"));
    if (tmuxGone && record) {
      // Preserve keystrokes that arrive while the tmux server is being
      // recreated. Concurrent failures share one bounded relaunch, then retry
      // their original byte in order instead of dropping input.
      try {
        await runExclusiveSessionRelaunch(sessionName, async () => {
          await relaunchSessionWithSettings(record, {
            agentType: record.agentType as AgentType,
            projectDir: record.projectDir,
            label: record.label ?? null,
            description: record.description ?? null,
          });
          handleSubscribe({ session: sessionName, raw: true }, serverLink);
        });
        await sendRawInput(sessionName, data);
      } catch (recoveryError) {
        logger.warn({ sessionName, recoveryError }, 'session.input recovery failed');
      }
    }
  } finally {
    release();
  }
}

async function handleResize(cmd: Record<string, unknown>): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const cols = cmd.cols as number | undefined;
  const rows = cmd.rows as number | undefined;
  if (!sessionName || !cols || !rows) return;
  const record = getSession(sessionName);
  if (record?.runtimeType === 'transport') return;
  if (getLiveSessionTerminalBackend(sessionName, record) === 'rust-pty') {
    rustPtyHost.resizeSession(sessionName, Math.max(cols - 1, 40), Math.max(rows, 10));
    return;
  }
  try {
    // Subtract 1 col so tmux is always slightly narrower than the browser terminal.
    // xterm fitAddon rounds down but container width may have sub-character remainder,
    // causing tmux output to wrap at a wider width and misalign with xterm's display.
    await resizeSession(sessionName, Math.max(cols - 1, 40), Math.max(rows, 10));
    terminalStreamer.invalidateSize(sessionName);
    // tmux reflowed its grid and the browser reflowed its own; a shell at its
    // prompt redraws nothing, so nothing else would reconcile them.
    terminalStreamer.scheduleResizeSnapshot(sessionName);
  } catch (err) {
    logger.error({ sessionName, cols, rows, err }, 'session.resize failed');
  }
}

async function handleGetSessions(serverLink: ServerLink): Promise<void> {
  lastQuotaPushServerLink = serverLink;
  const sessions = await buildSessionList();
  try {
    serverLink.send({
      type: 'session_list',
      daemonVersion: serverLink.daemonVersion,
      sessions,
      taskPairEngineEnvDisabled: isTaskPairEngineDisabledByDeploymentEnv(),
    });
  } catch {
    // not connected
  }
}

function handleSubscribe(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const session = cmd.session as string | undefined;
  if (!session) return;
  const record = getSession(session);
  // Check BOTH runtimeType and agentType to dodge a race where a freshly-
  // created transport session (copilot-sdk / cursor-headless / qwen / etc.)
  // is persisted with agentType but `runtimeType` hasn't propagated yet.
  // Without the agentType fallback, the subscribe falls through to
  // terminalStreamer → startPipe → "Terminal stream unavailable: pane id
  // not available" error in the web UI within seconds of session creation.
  const isTransport = record?.runtimeType === 'transport'
    || (typeof record?.agentType === 'string' && isTransportAgent(record.agentType));
  if (isTransport) {
    const existing = activeSubscriptions.get(session);
    if (existing) {
      existing.unsubscribe();
      activeSubscriptions.delete(session);
    }
    const runtime = getTransportRuntime(session);
    if (!runtime?.providerSessionId && record && !isUnrecoverableAgySession({ ...record, hasLiveRuntime: false })) {
      const subInstanceId = record.sessionInstanceId?.trim();
      const subCreatedAt = record.createdAt;
      // A browser subscription is the daemon's strongest signal that this
      // transport session is active/visible after a daemon restart. Warm-restore
      // it here so the user's next message does not have to be the thing that
      // creates the SDK runtime. The per-session relaunch lock prevents repeated
      // subscribe replays from causing a launch storm. Unrecoverable legacy AGY
      // sessions with no pending input are skipped so browsing does not create
      // unwanted fresh handoff sessions.
      void runExclusiveSessionRelaunch(session, async () => {
        try {
          const live = getSession(session);
          if (!isSameLogicalSessionInstance(live, subInstanceId, subCreatedAt)) return;
          await resumeTransportRuntimeAfterLoss(live, {
            expectedInstanceId: subInstanceId,
            expectedCreatedAt: subCreatedAt,
            skipAutoHandoff: true,
          });
        } catch (err) {
          logger.warn({ err, session, agentType: record.agentType }, 'Transport warm restore from browser subscription failed');
        }
      });
    }
    logger.debug({ session, agentType: record?.agentType }, 'Terminal subscribe skipped for transport session; warm restore requested if needed');
    return;
  }
  const raw = cmd.raw === true;
  const isShellLike = record?.agentType === 'shell' || record?.agentType === 'script';
  if (isShellLike && !raw) {
    const existing = activeSubscriptions.get(session);
    if (existing) {
      existing.unsubscribe();
      activeSubscriptions.delete(session);
    }
    logger.debug({ session, agentType: record?.agentType }, 'Terminal subscribe skipped for passive shell/script session');
    return;
  }

  // Non-shell process sessions still keep a daemon-side stream for terminal
  // state and legacy parser updates; shell/script sessions are live surfaces
  // only, so raw:false is handled above as "no terminal subscription".
  // Per-session raw PTY batching: accumulate small chunks and flush on timer or size threshold.
  let rawBatch: Buffer[] = [];
  let rawBatchBytes = 0;
  let rawBatchTimer: ReturnType<typeof setTimeout> | null = null;

  const flushRawBatch = (): void => {
    if (rawBatchTimer) { clearTimeout(rawBatchTimer); rawBatchTimer = null; }
    if (rawBatch.length === 0) return;
    const combined = rawBatch.length === 1 ? rawBatch[0] : Buffer.concat(rawBatch);
    serverLink.sendBinary(packRawFrame(session, combined));
    rawBatch = [];
    rawBatchBytes = 0;
  };

  const pushRawChunk = (data: Buffer): void => {
    rawBatch.push(data);
    rawBatchBytes += data.length;
    if (rawBatchBytes >= RAW_BATCH_MAX_BYTES) {
      flushRawBatch();
    } else if (!rawBatchTimer) {
      rawBatchTimer = setTimeout(flushRawBatch, RAW_BATCH_FLUSH_MS);
    }
  };

  if (isShellLike && getLiveSessionTerminalBackend(session, record) === 'rust-pty') {
    const existing = activeSubscriptions.get(session);
    const dummySubscriber: StreamSubscriber = {
      sessionName: session,
      send: () => {},
      sendRaw: pushRawChunk,
      onError: () => {
        if (rawBatchTimer) clearTimeout(rawBatchTimer);
        activeSubscriptions.delete(session);
      },
    };
    const unsubPty = rustPtyHost.subscribe(session, pushRawChunk, { replay: false });
    activeSubscriptions.set(session, {
      subscriber: dummySubscriber,
      raw: true,
      serverLink,
      flush: flushRawBatch,
      unsubscribe: () => {
        unsubPty();
        if (rawBatchTimer) { clearTimeout(rawBatchTimer); rawBatchTimer = null; }
        rawBatch = [];
        rawBatchBytes = 0;
      },
    });
    if (existing) {
      existing.unsubscribe();
    }
    logger.debug({ session }, 'Rust PTY terminal subscribed via web');
    return;
  }

  const subscriber: StreamSubscriber = {
    sessionName: session,
    send: (diff) => {
      // Raw bytes batched for up to RAW_BATCH_FLUSH_MS leave on the binary
      // channel; the snapshot leaves immediately on the JSON one. Without this
      // flush those OLDER bytes overtook nothing but were delivered AFTER the
      // snapshot that already reflects them, i.e. applied twice (duplicated
      // text, a counter rewound, the cursor moved) - the browser's queue is
      // cleared by a full frame only for bytes it has already received.
      flushRawBatch();
      try { serverLink.send({ type: 'terminal_update', diff }); } catch { /* ignore */ }
    },
    sendRaw: pushRawChunk,
    sendControl: (msg) => {
      // Same ordering rule as `send`: a reset must not be overtaken by bytes
      // that were forwarded before it.
      flushRawBatch();
      try { serverLink.send(msg); } catch { /* ignore */ }
    },
    onBootstrapStalled: (reason) => {
      const current = activeSubscriptions.get(session);
      if (current?.subscriber !== subscriber) return;
      const latestRecord = getSession(session);
      if (latestRecord?.agentType !== 'shell' && latestRecord?.agentType !== 'script') return;
      if (!canAttemptShellBootstrapRecovery(session)) {
        logger.warn({ session, reason }, 'Shell terminal bootstrap recovery suppressed by restart limit');
        try {
          subscriber.sendControl?.({
            type: TERMINAL_CONTROL.RECOVERY_EXHAUSTED,
            session,
            reason: 'restart_limit',
          });
        } catch { /* best effort */ }
        return;
      }
      logger.warn({ session, reason, agentType: latestRecord.agentType }, 'Shell terminal bootstrap stalled — auto-restarting session');
      void runExclusiveSessionRelaunch(session, async () => {
        try {
          await relaunchSessionWithSettings(latestRecord, {
            agentType: latestRecord.agentType as AgentType,
            projectDir: latestRecord.projectDir,
            label: latestRecord.label ?? null,
            description: latestRecord.description ?? null,
          });
          // A dead tmux pane tears down the old pipe subscription. Reattach
          // the raw terminal stream after relaunch so the browser can resume
          // both output and input without requiring a page refresh.
          handleSubscribe({ session, raw: true }, serverLink);
          await handleGetSessions(serverLink);
          if (session.startsWith('deck_sub_')) {
            try {
              await sendSubSessionSync(serverLink, session.replace(/^deck_sub_/, ''), undefined, getSubSessionSyncOptions(session));
            } catch { /* not connected */ }
          }
        } catch (err) {
          logger.error({ session, err }, 'Shell terminal bootstrap auto-restart failed');
          const message = err instanceof Error ? err.message : String(err);
          // A live different owner is a real conflict and must be surfaced as
          // an actionable terminal error.  A stale/dead owner is accepted by
          // SessionResourceRegistry, so this path is reserved for genuine
          // contention and does not burn the crash-loop budget.
          if (message.includes('session_resource_owner_conflict')) {
            shellBootstrapRecoveryAttempts.delete(session);
            try {
              subscriber.sendControl?.({
                type: TERMINAL_CONTROL.RECOVERY_EXHAUSTED,
                session,
                reason: 'resource_conflict',
              });
            } catch { /* best effort */ }
          }
          emitSessionInlineError(session, `Shell auto-reconnect failed: ${message}`);
          try { serverLink.send({ type: 'session.error', project: latestRecord.projectName, message }); } catch { /* ignore */ }
          throw err;
        }
      }).catch(() => {
        // Failure already surfaced; keep command handling alive.
      });
    },
    onError: () => {
      if (rawBatchTimer) clearTimeout(rawBatchTimer);
      activeSubscriptions.delete(session);
    },
  };

  // Subscribe new subscriber BEFORE removing old one so the pipe never drops to 0
  // subscribers and unnecessarily stops+restarts (which causes idle→running oscillation
  // and empty-line snapshot spam).
  const unsubscribe = terminalStreamer.subscribe(subscriber);
  const existing = activeSubscriptions.get(session);
  activeSubscriptions.set(session, {
    subscriber,
    raw,
    serverLink,
    flush: flushRawBatch,
    unsubscribe: () => {
      unsubscribe();
      if (rawBatchTimer) { clearTimeout(rawBatchTimer); rawBatchTimer = null; }
      rawBatch = [];
      rawBatchBytes = 0;
    },
  });
  if (existing) {
    existing.unsubscribe();
  }
  logger.debug({ session }, 'Terminal subscribed via web');
}

export async function rebindActiveTerminalSubscription(sessionName: string): Promise<void> {
  const existing = activeSubscriptions.get(sessionName);
  const record = getSession(sessionName);
  const liveBackend = getLiveSessionTerminalBackend(sessionName, record);
  if (existing?.serverLink) {
    handleSubscribe({ session: sessionName, raw: existing.raw ?? true }, existing.serverLink);
    if (liveBackend === 'rust-pty') {
      try {
        existing.serverLink.send({
          type: TERMINAL_CONTROL.STREAM_RESET,
          session: sessionName,
          reason: TERMINAL_STREAM_RESET_REASON.REBIND,
        });
      } catch {
        // not connected
      }
      return;
    }
    await terminalStreamer.rebindSession(sessionName);
    return;
  }
  await terminalStreamer.rebindSession(sessionName);
}

function handleUnsubscribe(cmd: Record<string, unknown>): void {
  const session = cmd.session as string | undefined;
  if (!session) return;

  const entry = activeSubscriptions.get(session);
  if (entry) {
    entry.unsubscribe();
    activeSubscriptions.delete(session);
    logger.debug({ session }, 'Terminal unsubscribed via web');
  }
}

function handleSnapshotRequest(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const sessionName = cmd.sessionName as string | undefined;
  if (!sessionName) return;
  const record = getSession(sessionName);
  if (record?.runtimeType === 'transport') return;
  if (getLiveSessionTerminalBackend(sessionName, record) === 'rust-pty') {
    const requestId = typeof cmd.requestId === 'string' && cmd.requestId.trim() ? cmd.requestId.trim() : undefined;
    // Flush any pending 42ms live raw batch BEFORE capturing the replay boundary so live
    // binary chunks cannot be sent out-of-order after the replay that already includes them.
    activeSubscriptions.get(sessionName)?.flush?.();
    const replay = rustPtyHost.getReplay(sessionName);
    try {
      serverLink.send({
        type: 'terminal.raw_replay',
        sessionName,
        data: replay.toString('base64'),
        ...(requestId ? { requestId } : {}),
      });
    } catch {
      // not connected
    }
    logger.debug({ sessionName, requestId, bytes: replay.length }, 'Rust PTY raw replay sent via web');
    return;
  }
  terminalStreamer.requestSnapshot(sessionName);
  logger.debug({ sessionName }, 'Snapshot requested via web');
}

function timelineStatusFromPayload(droppedEvents: number, truncatedEvents: number): TimelineResponseStatus {
  return droppedEvents > 0 || truncatedEvents > 0
    ? TIMELINE_RESPONSE_STATUS.PARTIAL
    : TIMELINE_RESPONSE_STATUS.OK;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timelineHistoryResponseTypeForRequest(cmd: Record<string, unknown>): typeof TIMELINE_MESSAGES.HISTORY | typeof TIMELINE_MESSAGES.PAGE {
  return cmd.type === TIMELINE_MESSAGES.PAGE_REQUEST ? TIMELINE_MESSAGES.PAGE : TIMELINE_MESSAGES.HISTORY;
}

function resolveTimelineHistoryBudgetBytes(cmd: Record<string, unknown>): number {
  const requested = optionalFiniteNumber(cmd.budgetBytes);
  const cap = TIMELINE_PAYLOAD_BUDGET_BYTES.EXPLICIT_PAGE_OR_DETAIL;
  if (requested === undefined || requested <= 0) return cap;
  return Math.max(64 * 1024, Math.min(Math.trunc(requested), cap));
}

function buildTimelineNextCursor(
  events: readonly TimelineEvent[],
  epoch: number,
  direction: 'newer' | 'older' = TIMELINE_CURSOR_DIRECTIONS.OLDER,
  cursorFloorTs?: number,
): TimelinePayloadMetadata['nextCursor'] | undefined {
  if (events.length === 0) return undefined;
  if (direction === TIMELINE_CURSOR_DIRECTIONS.NEWER) {
    const last = events[events.length - 1]!;
    return { epoch, afterSeq: last.seq, afterTs: last.ts, direction };
  }
  const first = events[0]!;
  return {
    epoch,
    beforeTs: cursorFloorTs !== undefined ? Math.max(first.ts, cursorFloorTs) : first.ts,
    direction,
  };
}

function measureTimelineActualPayloadBytes<T extends Record<string, unknown>>(message: T): T & { actualPayloadBytes: number } {
  let actualPayloadBytes = 0;
  let next = { ...message, actualPayloadBytes };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const encodedBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
    if (encodedBytes === actualPayloadBytes) break;
    actualPayloadBytes = encodedBytes;
    next = { ...message, actualPayloadBytes };
  }
  return next as T & { actualPayloadBytes: number };
}

function timelineWireBudgetForMessage(message: Record<string, unknown>): number | undefined {
  switch (message.type) {
    case TIMELINE_MESSAGES.PAGE:
    case TIMELINE_MESSAGES.DETAIL:
    case TIMELINE_MESSAGES.HISTORY:
    case TIMELINE_MESSAGES.REPLAY:
      return TIMELINE_PAYLOAD_BUDGET_BYTES.EXPLICIT_PAGE_OR_DETAIL;
    default:
      return undefined;
  }
}

function compactTimelineMessageToBudget<T extends Record<string, unknown>>(
  message: T,
  budgetBytes: number,
  initialActualPayloadBytes?: number,
): T {
  if (!Array.isArray(message.events)) return message;
  const startedAt = Date.now();
  const originalEvents = [...message.events];
  const originalDropped = typeof message.droppedEvents === 'number' ? message.droppedEvents : 0;
  const originalTruncated = typeof message.truncatedEvents === 'number' ? message.truncatedEvents : 0;
  const buildCandidate = (startIndex: number): Record<string, unknown> => {
    const events = originalEvents.slice(startIndex);
    const selectedEventIds = new Set(events
      .map((event) => (event && typeof event === 'object' ? (event as { eventId?: unknown }).eventId : undefined))
      .filter((eventId): eventId is string => typeof eventId === 'string'));
    const detailRefs = Array.isArray(message.detailRefs)
      ? message.detailRefs.filter((ref) => {
        if (!ref || typeof ref !== 'object') return false;
        const eventId = (ref as { eventId?: unknown }).eventId;
        return typeof eventId === 'string' && selectedEventIds.has(eventId);
      })
      : undefined;
    const droppedByEnvelope = startIndex;
    return {
      ...message,
      events,
      ...(detailRefs && detailRefs.length > 0 ? { detailRefs } : { detailRefs: undefined }),
      ...(droppedByEnvelope > 0
        ? {
          status: TIMELINE_RESPONSE_STATUS.PARTIAL,
          payloadTruncated: true,
          hasMore: true,
          droppedEvents: originalDropped + droppedByEnvelope,
          truncatedEvents: originalTruncated + droppedByEnvelope,
        }
        : {}),
    };
  };

  let low = 0;
  let high = originalEvents.length;
  let best: Record<string, unknown> | undefined;
  let compactIterations = 0;
  let bestActualPayloadBytes = 0;
  while (low <= high) {
    compactIterations += 1;
    const mid = Math.floor((low + high) / 2);
    const candidate = buildCandidate(mid);
    const bytes = measureTimelineActualPayloadBytes(candidate).actualPayloadBytes;
    if (bytes <= budgetBytes) {
      best = candidate;
      bestActualPayloadBytes = bytes;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (best) {
    recordTimelineBudgetShape({
      type: typeof message.type === 'string' ? message.type : undefined,
      budgetBytes,
      initialActualPayloadBytes,
      finalActualPayloadBytes: bestActualPayloadBytes,
      initialEventCount: originalEvents.length,
      finalEventCount: Array.isArray(best.events) ? best.events.length : 0,
      compactIterations,
      durationMs: Date.now() - startedAt,
      result: 'partial',
    });
    return best as T;
  }
  const errorMessage = {
    ...message,
    events: [],
    detailRefs: undefined,
    status: TIMELINE_RESPONSE_STATUS.ERROR,
    source: TIMELINE_RESPONSE_SOURCES.ERROR,
    errorReason: TIMELINE_REQUEST_ERROR_REASONS.PAYLOAD_TOO_LARGE,
    payloadBytes: 2,
    payloadTruncated: true,
    hasMore: true,
    droppedEvents: (typeof message.droppedEvents === 'number' ? message.droppedEvents : 0) + (Array.isArray(message.events) ? message.events.length : 0),
    truncatedEvents: (typeof message.truncatedEvents === 'number' ? message.truncatedEvents : 0) + (Array.isArray(message.events) ? message.events.length : 0),
  } as T;
  const finalActualPayloadBytes = measureTimelineActualPayloadBytes(errorMessage).actualPayloadBytes;
  recordTimelineBudgetShape({
    type: typeof message.type === 'string' ? message.type : undefined,
    budgetBytes,
    initialActualPayloadBytes,
    finalActualPayloadBytes,
    initialEventCount: originalEvents.length,
    finalEventCount: 0,
    compactIterations,
    durationMs: Date.now() - startedAt,
    result: 'payload_too_large',
  });
  return errorMessage;
}

function withTimelineActualPayloadBytes<T extends Record<string, unknown>>(message: T): T & { actualPayloadBytes: number } {
  const budgetBytes = timelineWireBudgetForMessage(message);
  const measured = measureTimelineActualPayloadBytes(message);
  if (budgetBytes === undefined || measured.actualPayloadBytes <= budgetBytes) return measured;
  return measureTimelineActualPayloadBytes(compactTimelineMessageToBudget(message, budgetBytes, measured.actualPayloadBytes));
}

function sendTimelineMessage<T extends Record<string, unknown>>(serverLink: ServerLink, message: T): T & { actualPayloadBytes: number } {
  const wireMessage = withTimelineActualPayloadBytes(message);
  serverLink.send(wireMessage);
  return wireMessage;
}

function sendTimelineReplayError(
  serverLink: ServerLink,
  sessionName: string | undefined,
  requestId: string | undefined,
  errorReason: TimelineRequestErrorReason,
  options?: { recoverable?: boolean },
): void {
  try {
    sendTimelineMessage(serverLink, {
      type: TIMELINE_MESSAGES.REPLAY,
      sessionName,
      requestId,
      events: [],
      truncated: false,
      epoch: timelineEmitter.epoch,
      status: TIMELINE_RESPONSE_STATUS.ERROR,
      errorReason,
      source: TIMELINE_RESPONSE_SOURCES.ERROR,
      payloadBytes: 2,
      payloadTruncated: false,
      hasMore: false,
      droppedEvents: 0,
      truncatedEvents: 0,
      ...(options?.recoverable ? { recoverable: true } : {}),
    });
  } catch { /* not connected */ }
}

interface TimelineReplayRequestParams {
  sessionName: string;
  afterSeq: number;
  requestEpoch: number;
}

interface TimelineReplayBuildResult {
  events: TimelineEvent[];
  truncated: boolean;
  epoch: number;
  status: TimelineResponseStatus;
  source: TimelineResponseSource | string;
  payloadBytes: number;
  payloadTruncated: boolean;
  hasMore: boolean;
  nextCursor?: TimelinePayloadMetadata['nextCursor'];
  cursorReset?: boolean;
  droppedEvents: number;
  truncatedEvents: number;
  detailRefs?: TimelinePayloadMetadata['detailRefs'];
}

function resolveTimelineSupervisionTaskProjection(taskId: string, assignmentId: string) {
  return getSupervisionTaskRegistry().getSupervisionTaskProjection(taskId, assignmentId);
}

function timelineReplayInflightKey(params: TimelineReplayRequestParams): string {
  return JSON.stringify({
    sessionName: params.sessionName,
    afterSeq: params.afterSeq,
    requestEpoch: params.requestEpoch,
    epoch: timelineEmitter.epoch,
  });
}

async function buildTimelineReplay(params: TimelineReplayRequestParams): Promise<TimelineReplayBuildResult> {
  const incognito = isIncognitoSessionName(params.sessionName) || isIncognitoSession(getSession(params.sessionName));
  if (params.requestEpoch !== timelineEmitter.epoch && !incognito) {
    // Epoch reset (client reconnected across a daemon restart) — serve the
    // latest events from the SQLite projection, the sole chat-history read
    // source. readPreferred returns the most recent N events (across epochs)
    // ascending, which is exactly what a cursor-reset replay needs to re-sync.
    // No JSONL `read()` fallback: on projection unavailability this throws
    // TimelinePreferredReadError and handleTimelineReplay turns it into a
    // replay error response rather than degrading to a synchronous JSONL scan
    // (JSONL is now write/backup-only).
    const replayEpochResetLimit = 200;
    const events = await timelineStore.readPreferred(params.sessionName, { limit: replayEpochResetLimit });
    const shaped = shapeTimelineEventsForTransport(events, {
      detailSink: getDefaultTimelineDetailStore(),
    }, resolveTimelineSupervisionTaskProjection);
    const payloadTruncated = shaped.droppedEvents > 0 || shaped.truncatedEvents > 0;
    return {
      events: shaped.events,
      truncated: false,
      epoch: timelineEmitter.epoch,
      status: timelineStatusFromPayload(shaped.droppedEvents, shaped.truncatedEvents),
      source: TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE,
      payloadBytes: shaped.payloadBytes,
      payloadTruncated,
      hasMore: shaped.droppedEvents > 0,
      nextCursor: buildTimelineNextCursor(shaped.events, timelineEmitter.epoch),
      cursorReset: true,
      droppedEvents: shaped.droppedEvents,
      truncatedEvents: shaped.truncatedEvents,
      detailRefs: shaped.detailRefs.length > 0 ? shaped.detailRefs : undefined,
    };
  }

  const replay = timelineEmitter.replay(params.sessionName, incognito && params.requestEpoch !== timelineEmitter.epoch ? 0 : params.afterSeq);
  // Replay is a gap-fill path, but it can span the whole in-memory ring when
  // a browser reconnects after a busy SDK turn. Keep it on the same bounded
  // 200-event wire contract as history/page responses; the newer cursor lets
  // the client request another page when more events remain.
  const events = replay.events.length > TIMELINE_HISTORY_LIMITS.MAX_EVENTS
    ? replay.events.slice(-TIMELINE_HISTORY_LIMITS.MAX_EVENTS)
    : replay.events;
  const truncated = replay.truncated || events.length < replay.events.length;
  const shaped = shapeTimelineEventsForTransport(events, {
    detailSink: getDefaultTimelineDetailStore(),
  }, resolveTimelineSupervisionTaskProjection);
  const payloadTruncated = shaped.droppedEvents > 0 || shaped.truncatedEvents > 0;
  return {
    events: shaped.events,
    truncated,
    epoch: timelineEmitter.epoch,
    status: timelineStatusFromPayload(shaped.droppedEvents, shaped.truncatedEvents),
    source: replay.source,
    payloadBytes: shaped.payloadBytes,
    payloadTruncated,
    hasMore: shaped.droppedEvents > 0,
    nextCursor: buildTimelineNextCursor(shaped.events, timelineEmitter.epoch, TIMELINE_CURSOR_DIRECTIONS.NEWER),
    droppedEvents: shaped.droppedEvents,
    truncatedEvents: shaped.truncatedEvents,
    detailRefs: shaped.detailRefs.length > 0 ? shaped.detailRefs : undefined,
  };
}

function getTimelineReplayResult(params: TimelineReplayRequestParams): Promise<TimelineReplayBuildResult> {
  const key = timelineReplayInflightKey(params);
  const existing = timelineReplayInflight.get(key);
  if (existing) return existing;
  const promise = new Promise<TimelineReplayBuildResult>((resolve, reject) => {
    setImmediate(() => {
      buildTimelineReplay(params).then(resolve, reject);
    });
  }).finally(() => {
    timelineReplayInflight.delete(key);
  });
  timelineReplayInflight.set(key, promise);
  return promise;
}

async function handleTimelineReplay(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const afterSeq = cmd.afterSeq as number | undefined;
  const requestEpoch = cmd.epoch as number | undefined;
  const requestId = cmd.requestId as string | undefined;

  if (!sessionName || afterSeq === undefined || requestEpoch === undefined) {
    logger.warn({ sessionName, requestId }, 'timeline.replay_request: missing fields');
    sendTimelineReplayError(serverLink, sessionName, requestId, TIMELINE_REQUEST_ERROR_REASONS.MALFORMED_REQUEST);
    return;
  }

  try {
    const result = await getTimelineReplayResult({ sessionName, afterSeq, requestEpoch });
    sendTimelineMessage(serverLink, {
      type: TIMELINE_MESSAGES.REPLAY,
      sessionName,
      requestId,
      ...result,
    });
  } catch (err) {
    logger.warn({ err, sessionName, requestId }, 'timeline.replay_request failed');
    if (err instanceof TimelinePreferredReadError) {
      const isRecoverable = TIMELINE_HISTORY_TRANSIENT_REASONS.has(err.reason) || isRecoverableTimelineRequestErrorReason(err.reason);
      sendTimelineReplayError(
        serverLink,
        sessionName,
        requestId,
        err.reason as TimelineRequestErrorReason,
        isRecoverable ? { recoverable: true } : undefined,
      );
      return;
    }
    if (err instanceof TimelineProjectionBusyError) {
      sendTimelineReplayError(
        serverLink,
        sessionName,
        requestId,
        TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY,
        { recoverable: true },
      );
      return;
    }
    sendTimelineReplayError(serverLink, sessionName, requestId, TIMELINE_REQUEST_ERROR_REASONS.INTERNAL_ERROR);
  }
}

function handleTimelineDetailRequest(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const sessionName = cmd.sessionName as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const detailId = cmd.detailId as string | undefined;
  const eventId = cmd.eventId as string | undefined;
  const fieldPath = cmd.fieldPath as string | undefined;
  const epoch = optionalFiniteNumber(cmd.epoch);
  const detailStoreGeneration = typeof cmd.detailStoreGeneration === 'string'
    ? cmd.detailStoreGeneration
    : undefined;
  const sendError = (errorReason: string): void => {
    try {
      sendTimelineMessage(serverLink, {
        type: TIMELINE_MESSAGES.DETAIL,
        sessionName,
        requestId,
        detailId,
        eventId,
        fieldPath,
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason,
        source: TIMELINE_RESPONSE_SOURCES.ERROR,
        payloadBytes: 2,
        payloadTruncated: false,
        hasMore: false,
      });
    } catch { /* not connected */ }
  };
  if (!sessionName || !detailId || epoch === undefined) {
    sendError(TIMELINE_DETAIL_ERROR_REASONS.MALFORMED);
    return;
  }
  if (!getSession(sessionName)) {
    sendError(TIMELINE_DETAIL_ERROR_REASONS.MISSING);
    return;
  }
  let result;
  try {
    result = getDefaultTimelineDetailStore().get({
      sessionName,
      epoch,
      detailId,
      detailStoreGeneration,
      eventId,
      fieldPath,
    });
  } catch (err) {
    logger.warn({ err, sessionName, requestId }, 'timeline.detail_request failed');
    sendError(TIMELINE_DETAIL_ERROR_REASONS.INTERNAL_ERROR);
    return;
  }
  if (!result.ok) {
    sendError(result.reason);
    return;
  }
  const detailValue = result.entry.value;
  if (typeof detailValue !== 'string') {
    sendError(TIMELINE_DETAIL_ERROR_REASONS.OVERSIZED);
    return;
  }
  const responseEnvelope = {
    type: TIMELINE_MESSAGES.DETAIL,
    sessionName,
    requestId,
    detailId: result.entry.detailId,
    eventId: result.entry.eventId,
    fieldPath: result.entry.fieldPath,
    status: TIMELINE_RESPONSE_STATUS.OK,
    source: TIMELINE_RESPONSE_SOURCES.CACHE,
    mediaType: result.entry.mediaType,
    epoch: result.entry.epoch,
    detailStoreGeneration: result.entry.generation,
  };
  const shaped = shapeTimelineDetailValueForTransport(detailValue, responseEnvelope);
  if (!shaped.ok) {
    sendError(shaped.errorReason);
    return;
  }
  try {
    sendTimelineMessage(serverLink, {
      ...responseEnvelope,
      payloadBytes: shaped.payloadBytes,
      actualPayloadBytes: shaped.payloadBytes,
      payloadTruncated: shaped.payloadTruncated,
      hasMore: false,
      value: shaped.value,
    });
  } catch { /* not connected */ }
}

export function getOpenCodeSynthesizedAfterTs(afterTs: number | undefined): number | undefined {
  return afterTs === undefined ? undefined : Math.max(0, afterTs - OPENCODE_SYNTH_HISTORY_OVERLAP_MS);
}

/** Handle timeline.history_request — browser requesting full session history on open. */
export function hasSubstantiveTimelineHistory(events: Array<{ type: string }>): boolean {
  return events.some((event) => (
    event.type === 'user.message'
    || event.type === 'assistant.text'
    || event.type === 'assistant.thinking'
    || event.type === 'tool.call'
    || event.type === 'tool.result'
    || event.type === 'ask.question'
    || event.type === AGENT_DELEGATION_REPLY_TIMELINE_EVENT
  ));
}

export function countSubstantiveTimelineEvents(events: Array<{ type: string }>): number {
  return events.filter((event) => (
    event.type === 'user.message'
    || event.type === 'assistant.text'
    || event.type === 'assistant.thinking'
    || event.type === 'tool.call'
    || event.type === 'tool.result'
    || event.type === 'ask.question'
    || event.type === AGENT_DELEGATION_REPLY_TIMELINE_EVENT
  )).length;
}

function compareTimelineEventsForReplay(a: TimelineEvent, b: TimelineEvent): number {
  return a.ts - b.ts || a.seq - b.seq || a.eventId.localeCompare(b.eventId);
}

async function recoverOpenCodeSessionRecord(record: SessionRecord | undefined): Promise<SessionRecord | undefined> {
  if (!record || record.agentType !== 'opencode' || !record.projectDir) return record;
  try {
    let paneCmd = '';
    try {
      paneCmd = await getPaneStartCommand(record.name);
    } catch { /* ignore */ }
    const explicitPaneId = paneCmd.match(/\bopencode\b[\s\S]*?(?:--session|-s)\s+(?:"([^"]+)"|'([^']+)'|([^\s"'`;|&]+))/)?.slice(1).find(Boolean);
    if (explicitPaneId) {
      if (record.opencodeSessionId === explicitPaneId) return record;
      const next = { ...record, opencodeSessionId: explicitPaneId };
      upsertSession(next);
      return next;
    }

    const { discoverLatestOpenCodeSessionId } = await import('./opencode-history.js');
    const opencodeSessionId = await discoverLatestOpenCodeSessionId(record.projectDir, {
      exactDirectory: record.projectDir,
      maxCount: 50,
    });
    if (!opencodeSessionId || opencodeSessionId === record.opencodeSessionId) return record;
    const next = { ...record, opencodeSessionId };
    upsertSession(next);
    return next;
  } catch (err) {
    logger.debug({ err, sessionName: record.name, projectDir: record.projectDir }, 'Failed to recover OpenCode session ID from local history');
    return record;
  }
}

interface TimelineHistoryRequestParams {
  sessionName: string;
  requestId?: string;
  limit: number;
  afterTs?: number;
  /** Same-daemon cursor boundary. Only paired with epoch matching the live daemon. */
  afterSeq?: number;
  epoch?: number;
  /** Original client-requested epoch before stale-epoch normalization; blocks live-epoch overlay when stale. */
  requestedEpoch?: number;
  beforeTs?: number;
  maxResponseBytes: number;
  /** `text`: only user.message/assistant.text rows (no tool/state rows) — see TIMELINE_HISTORY_CONTENT_FILTERS. */
  contentFilter?: TimelineHistoryContentFilter;
}

/** Which event types one history request reads: the whole chat window, or only its readable messages. */
function timelineHistoryTypesForFilter(contentFilter: TimelineHistoryContentFilter | undefined): {
  contentTypes: TimelineEventType[];
  stateTypes: TimelineEventType[];
} {
  if (contentFilter === undefined) {
    return { contentTypes: [...TIMELINE_HISTORY_CONTENT_TYPES], stateTypes: [...TIMELINE_HISTORY_STATE_TYPES] };
  }
  return { contentTypes: [...TIMELINE_TEXT_HISTORY_EVENT_TYPES], stateTypes: [] };
}

interface TimelineHistoryBuildResult {
  events: TimelineEvent[];
  eventsRead: number;
  payloadBytes: number;
  droppedEvents: number;
  truncatedEvents: number;
  hasMore: boolean;
  readMs: number;
  synthesizeMs: number;
  sanitizeMs: number;
  source: TimelineResponseSource | string;
  status: TimelineResponseStatus;
  errorReason?: TimelineRequestErrorReason | string;
  cursorReset?: boolean;
  /**
   * The established wire signal for "momentary, come back" -- read by the web
   * client in shouldRetryTimelineHistoryResponse. Named `recoverable` because
   * that is the field the client actually consumes; an invented `retryable`
   * field would have travelled the wire and been ignored, which is a fix only
   * in appearance.
   */
  recoverable?: boolean;
  detailRefs: TimelinePayloadMetadata['detailRefs'];
  cursorFloorTs?: number;
}

function timelineHistoryErrorResult(
  source: string,
  errorReason: TimelineRequestErrorReason | string,
  options?: { recoverable: true },
): TimelineHistoryBuildResult {
  return {
    events: [],
    eventsRead: 0,
    payloadBytes: 2,
    droppedEvents: 0,
    truncatedEvents: 0,
    hasMore: false,
    readMs: 0,
    synthesizeMs: 0,
    sanitizeMs: 0,
    source,
    status: TIMELINE_RESPONSE_STATUS.ERROR,
    errorReason,
    ...(options?.recoverable ? { recoverable: true } : {}),
    detailRefs: [],
  };
}

function timelineHistoryInflightKey(params: TimelineHistoryRequestParams): string {
  return JSON.stringify({
    sessionName: params.sessionName,
    limit: params.limit,
    afterTs: params.afterTs ?? null,
    afterSeq: params.afterSeq ?? null,
    epoch: params.epoch ?? null,
    requestedEpoch: params.requestedEpoch ?? null,
    beforeTs: params.beforeTs ?? null,
    maxResponseBytes: params.maxResponseBytes,
    contentFilter: params.contentFilter ?? null,
  });
}

function buildTimelineHistory(params: TimelineHistoryRequestParams): Promise<TimelineHistoryBuildResult> {
  const initialRecord = getSession(params.sessionName);
  if (shouldUseTimelineHistoryWorkerPool() && initialRecord?.agentType !== 'opencode') {
    return buildTimelineHistoryWithWorker(params).catch(async (err) => {
      const reason = err instanceof TimelineHistoryPoolError ? err.reason : 'unknown';
      // Genuine, durable absence is the ONLY case that may run on the main
      // thread: the projection cannot serve this session at all, so there is no
      // worker path to wait for. Everything transient is refused here.
      if (reason === TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE) {
        logger.debug({ sessionName: params.sessionName, requestId: params.requestId, reason }, 'timeline.history worker unavailable; falling back to projection client');
        return await buildTimelineHistoryOnMain(params);
      }
      if (TIMELINE_HISTORY_TRANSIENT_REASONS.has(reason)) {
        // Saturation: answer determinately and cheaply. Doing the work here
        // would add main-thread SQLite, synthesize and sanitize to a process
        // that is already behind, which is exactly how a slow worker became a
        // blocked event loop.
        logger.warn({ sessionName: params.sessionName, requestId: params.requestId, reason }, 'timeline.history projection saturated; returning retryable response without main-thread work');
        // No retry-after hint: nothing in the timeline bridge or client carries
        // or consumes one, so emitting it would be a second unread field.
        return timelineHistoryErrorResult(`worker_${reason}`, reason, { recoverable: true });
      }
      logger.warn({ sessionName: params.sessionName, requestId: params.requestId, reason }, 'timeline.history worker failed; returning terminal error response');
      return timelineHistoryErrorResult(`worker_${reason}`, reason);
    });
  }
  return buildTimelineHistoryOnMain(params);
}

async function getTimelineHistoryResult(params: TimelineHistoryRequestParams): Promise<TimelineHistoryBuildResult> {
  if (isIncognitoSessionName(params.sessionName) || isIncognitoSession(getSession(params.sessionName))) {
    const historyTypes = timelineHistoryTypesForFilter(params.contentFilter);
    const preserveTextFloor = params.contentFilter === undefined && params.beforeTs === undefined;
    const buffered = timelineEmitter.getBufferedEvents(params.sessionName).filter(event =>
      (params.afterSeq === undefined || event.seq > params.afterSeq)
      && (params.afterTs === undefined || event.ts > params.afterTs)
      && (params.beforeTs === undefined || event.ts < params.beforeTs));
    const bufferedSubstantive = buffered.filter((event) => historyTypes.contentTypes.includes(event.type));
    const bufferedState = buffered.filter((event) => historyTypes.stateTypes.includes(event.type));
    const selection = await selectSubstantiveWithTextFloor({
      recentSubstantive: bufferedSubstantive,
      limit: params.limit,
      preserveTextFloor,
      contentTypes: historyTypes.contentTypes,
      fetchRecentTextEvents: (textLimit) => {
        const textOnly = bufferedSubstantive.filter((event) => (TIMELINE_TEXT_HISTORY_EVENT_TYPES as readonly string[]).includes(event.type));
        return textOnly.slice(Math.max(0, textOnly.length - textLimit));
      },
    });
    const merged = mergeSubstantiveAndStateEvents({
      substantive: selection.selectedSubstantive,
      stateEvents: bufferedState,
      contentTypes: historyTypes.contentTypes,
      stateCutoffTs: selection.cursorFloorTs ?? selection.contiguousCutoffTs,
    });
    const shaped = shapeTimelineEventsForTransport(merged.events, {
      maxResponseBytes: params.maxResponseBytes,
      detailSink: getDefaultTimelineDetailStore(),
      minTextFloor: preserveTextFloor ? TIMELINE_HISTORY_MIN_TEXT_FLOOR : 0,
    }, resolveTimelineSupervisionTaskProjection);
    const cursorFloorTs = preserveTextFloor && selection.cursorFloorTs !== undefined && shaped.contiguousFloorTs !== undefined
      ? Math.max(selection.cursorFloorTs, shaped.contiguousFloorTs)
      : (shaped.contiguousFloorTs ?? selection.cursorFloorTs);
    return {
      events: shaped.events, eventsRead: buffered.length, payloadBytes: shaped.payloadBytes,
      droppedEvents: shaped.droppedEvents, truncatedEvents: shaped.truncatedEvents,
      hasMore: selection.hasMoreSubstantive || merged.trimmedByTotalCap || shaped.droppedEvents > 0,
      ...(cursorFloorTs !== undefined ? { cursorFloorTs } : {}),
      readMs: 0, synthesizeMs: 0, sanitizeMs: 0,
      source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      status: timelineStatusFromPayload(shaped.droppedEvents, shaped.truncatedEvents),
      detailRefs: shaped.detailRefs,
    };
  }

  const key = timelineHistoryInflightKey(params);
  const existing = timelineHistoryInflight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(() => buildTimelineHistory(params)).finally(() => {
    timelineHistoryInflight.delete(key);
  });
  timelineHistoryInflight.set(key, promise);
  return promise;
}

async function readTimelineTypesSafe(
  sessionName: string,
  types: readonly TimelineEventType[],
  options: {
    limit: number;
    afterTs?: number;
    beforeTs?: number;
    afterSeq?: number;
    epoch?: number;
  },
): Promise<{ ok: true; events: TimelineEvent[] } | { ok: false; result: TimelineHistoryBuildResult }> {
  try {
    const events = await timelineStore.readByTypesPreferred(sessionName, [...types], options);
    return { ok: true, events };
  } catch (err) {
    if (err instanceof TimelinePreferredReadError) {
      const isRecoverable = TIMELINE_HISTORY_TRANSIENT_REASONS.has(err.reason) || isRecoverableTimelineRequestErrorReason(err.reason);
      return { ok: false, result: timelineHistoryErrorResult(err.source, err.reason, isRecoverable ? { recoverable: true } : undefined) };
    }
    if (err instanceof TimelineProjectionBusyError) {
      return { ok: false, result: timelineHistoryErrorResult(TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE, TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY, { recoverable: true }) };
    }
    throw err;
  }
}

async function buildTimelineHistoryOnMain(params: TimelineHistoryRequestParams): Promise<TimelineHistoryBuildResult> {
  let readMs = 0;
  let synthesizeMs = 0;

  // Query content by type instead of over-reading and filtering in JS. SQLite
  // has (session_id, type, ts) indexes; using them keeps the common path near
  // O(requested rows) instead of decoding thousands of unrelated state events.
  // Unscoped history spans daemon epochs. A same-epoch "newer" cursor is the
  // one exception: it is safe to apply the sequence fence supplied by the
  // client, while stale-epoch cursors fall back to the bounded history window.
  const tRead0 = Date.now();
  const historyTypes = timelineHistoryTypesForFilter(params.contentFilter);
  const preserveTextFloor = params.contentFilter === undefined && params.beforeTs === undefined;
  const baseQueryOpts = {
    afterTs: params.afterTs,
    beforeTs: params.beforeTs,
    ...(params.afterSeq !== undefined ? { afterSeq: params.afterSeq } : {}),
    ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
  };
  const substantiveRes = await readTimelineTypesSafe(params.sessionName, historyTypes.contentTypes, {
    limit: params.limit + 1,
    ...baseQueryOpts,
  });
  if (!substantiveRes.ok) return substantiveRes.result;
  const substantive = substantiveRes.events;

  const textTypesForQuery = TIMELINE_TEXT_HISTORY_EVENT_TYPES.filter((type) => historyTypes.contentTypes.includes(type));
  let selectionError: TimelineHistoryBuildResult | null = null;
  const selection = await selectSubstantiveWithTextFloor({
    recentSubstantive: substantive,
    limit: params.limit,
    preserveTextFloor,
    contentTypes: historyTypes.contentTypes,
    fetchRecentTextEvents: async (textLimit) => {
      const textRes = await readTimelineTypesSafe(params.sessionName, textTypesForQuery, {
        limit: textLimit,
        ...baseQueryOpts,
      });
      if (!textRes.ok) {
        selectionError = textRes.result;
        return [];
      }
      return textRes.events;
    },
  });
  if (selectionError) return selectionError;

  let stateEvents: TimelineEvent[] = [];
  if (selection.contiguousCutoffTs !== undefined && historyTypes.stateTypes.length > 0) {
    const cutoffTs = selection.contiguousCutoffTs;
    const stateAfterTs = params.afterTs === undefined ? cutoffTs - 1 : Math.max(params.afterTs, cutoffTs - 1);
    const stateRes = await readTimelineTypesSafe(params.sessionName, historyTypes.stateTypes, {
      limit: Math.max(params.limit * 2, 100),
      afterTs: stateAfterTs,
      beforeTs: params.beforeTs,
      ...(params.afterSeq !== undefined ? { afterSeq: params.afterSeq } : {}),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
    });
    if (!stateRes.ok) return stateRes.result;
    stateEvents = stateRes.events;
  }
  const stateCutoffTs = selection.cursorFloorTs ?? selection.contiguousCutoffTs;
  let usageFallbackError: TimelineHistoryBuildResult | null = null;
  const usageFallback = await resolveLatestUsageFallbackEvent({
    preserveTextFloor,
    afterTs: params.afterTs,
    beforeTs: params.beforeTs,
    stateTypes: historyTypes.stateTypes,
    stateEvents,
    stateCutoffTs,
    fetchLatestUsage: async () => {
      const latestRes = await readTimelineTypesSafe(params.sessionName, ['usage.update'], {
        limit: 1,
        ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
      });
      if (!latestRes.ok) {
        usageFallbackError = latestRes.result;
        return [];
      }
      return latestRes.events;
    },
  });
  if (usageFallbackError) return usageFallbackError;
  const liveUsageEvent = (!isIncognitoSessionName(params.sessionName) && !isIncognitoSession(getSession(params.sessionName)))
    ? timelineEmitter.getLatestLiveUsageEvent?.(params.sessionName) ?? null
    : null;
  const preferredLiveUsage = resolvePreferredLiveUsageEvent({
    preserveTextFloor,
    afterTs: params.afterTs,
    afterSeq: params.afterSeq,
    beforeTs: params.beforeTs,
    requestedEpoch: params.requestedEpoch ?? params.epoch,
    currentEpoch: timelineEmitter.epoch,
    stateTypes: historyTypes.stateTypes,
    contentTypes: historyTypes.contentTypes,
    existingEvents: [
      ...(usageFallback.event ? [usageFallback.event] : []),
      ...selection.selectedSubstantive,
      ...stateEvents,
    ],
    liveUsageEvent,
  });
  const pinnedUsageEvent = preferredLiveUsage ?? usageFallback.event;
  const eventsReadCount = substantive.length + selection.extraTextEventsRead + stateEvents.length + usageFallback.readCount;
  readMs = Date.now() - tRead0;

  // Content-aware limit: session.state events don't count toward the budget.
  // This prevents idle↔running oscillation storms from crowding out user.message events.
  const merged = mergeSubstantiveAndStateEvents({
    substantive: selection.selectedSubstantive,
    stateEvents,
    ...(pinnedUsageEvent ? { pinnedStateEvents: [pinnedUsageEvent] } : {}),
    contentTypes: historyTypes.contentTypes,
    stateCutoffTs,
  });
  let hasMoreHistory = selection.hasMoreSubstantive || merged.trimmedByTotalCap;
  let trimmed = merged.events;
  let cursorFloorTs = selection.cursorFloorTs;

  const record = await recoverOpenCodeSessionRecord(getSession(params.sessionName));
  let opencodeSynthesized = false;
  if (record?.agentType === 'opencode' && record.projectDir && record.opencodeSessionId) {
    const initialHistoryRequest = params.afterTs === undefined && params.beforeTs === undefined;
    // An empty initial OpenCode projection must be recovered here. Returning a
    // terminal `deferred` response without scheduling any work leaves manual
    // refresh stuck forever; only a later live message would create a cursor
    // that happens to enter the incremental synthesis path. Keep the common
    // initial path cheap when SQLite already has substantive history.
    if (!initialHistoryRequest || !hasSubstantiveTimelineHistory(trimmed)) {
      const tSyn0 = Date.now();
      try {
        const { exportOpenCodeSession, buildTimelineEventsFromOpenCodeExport } = await import('./opencode-history.js');
        const exportData = await exportOpenCodeSession(record.projectDir, record.opencodeSessionId);
        opencodeSynthesized = true;
        const synthesizedAfterTs = getOpenCodeSynthesizedAfterTs(params.afterTs);
        const synthesized = buildTimelineEventsFromOpenCodeExport(params.sessionName, exportData, timelineEmitter.epoch)
          .filter((event) => synthesizedAfterTs === undefined || event.ts > synthesizedAfterTs)
          .filter((event) => params.beforeTs === undefined || event.ts < params.beforeTs)
          .filter((event) => historyTypes.contentTypes.includes(event.type) || historyTypes.stateTypes.includes(event.type));
        const synthSelection = await selectSubstantiveWithTextFloor({
          recentSubstantive: synthesized.filter((event) => historyTypes.contentTypes.includes(event.type)),
          limit: params.limit,
          preserveTextFloor,
          contentTypes: historyTypes.contentTypes,
          fetchRecentTextEvents: (textLimit) => {
            const textOnly = synthesized.filter((event) => (TIMELINE_TEXT_HISTORY_EVENT_TYPES as readonly string[]).includes(event.type));
            return textOnly.slice(Math.max(0, textOnly.length - textLimit));
          },
        });
        const synthMerged = mergeSubstantiveAndStateEvents({
          substantive: synthSelection.selectedSubstantive,
          stateEvents: synthesized.filter((event) => historyTypes.stateTypes.includes(event.type)),
          contentTypes: historyTypes.contentTypes,
          stateCutoffTs: synthSelection.cursorFloorTs ?? synthSelection.contiguousCutoffTs,
        });
        const synthesizedHasMore = synthSelection.hasMoreSubstantive || synthMerged.trimmedByTotalCap;
        const synthesizedTrimmed = synthMerged.events;
        if (
          !hasSubstantiveTimelineHistory(trimmed)
          || countSubstantiveTimelineEvents(synthesizedTrimmed) > countSubstantiveTimelineEvents(trimmed)
        ) {
          trimmed = synthesizedTrimmed;
          hasMoreHistory = synthesizedHasMore;
          cursorFloorTs = synthSelection.cursorFloorTs;
        }
      } catch (err) {
        logger.debug({ err, sessionHash: hashSessionName(params.sessionName), opencodeSessionId: record.opencodeSessionId }, 'Failed to synthesize OpenCode timeline history');
      }
      synthesizeMs = Date.now() - tSyn0;
    }
  }

  if (preferredLiveUsage && !trimmed.some((event) => event.type === 'usage.update' && compareTimelineEventsForHistory(event, preferredLiveUsage) >= 0)) {
    trimmed = mergeLiveUsageIntoHistoryEvents(trimmed, preferredLiveUsage);
  }

  const tSanitize = Date.now();
  const sanitized = shapeTimelineEventsForTransport(trimmed, {
    maxResponseBytes: params.maxResponseBytes,
    detailSink: getDefaultTimelineDetailStore(),
    minTextFloor: preserveTextFloor ? TIMELINE_HISTORY_MIN_TEXT_FLOOR : 0,
    ...(preserveTextFloor ? { preserveLatestUsage: true } : {}),
  }, resolveTimelineSupervisionTaskProjection);
  const status = timelineStatusFromPayload(sanitized.droppedEvents, sanitized.truncatedEvents);
  const effectiveCursorFloorTs = preserveTextFloor && cursorFloorTs !== undefined && sanitized.contiguousFloorTs !== undefined
    ? Math.max(cursorFloorTs, sanitized.contiguousFloorTs)
    : (sanitized.contiguousFloorTs ?? cursorFloorTs);
  return {
    events: sanitized.events,
    eventsRead: eventsReadCount,
    payloadBytes: sanitized.payloadBytes,
    droppedEvents: sanitized.droppedEvents,
    truncatedEvents: sanitized.truncatedEvents,
    hasMore: hasMoreHistory || sanitized.droppedEvents > 0,
    ...(effectiveCursorFloorTs !== undefined ? { cursorFloorTs: effectiveCursorFloorTs } : {}),
    readMs,
    synthesizeMs,
    sanitizeMs: Date.now() - tSanitize,
    source: opencodeSynthesized
      ? TIMELINE_RESPONSE_SOURCES.OPENCODE_EXPORT
      : TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE,
    status,
    detailRefs: sanitized.detailRefs,
  };
}

async function buildTimelineHistoryWithWorker(params: TimelineHistoryRequestParams): Promise<TimelineHistoryBuildResult> {
  const preserveTextFloor = params.contentFilter === undefined && params.beforeTs === undefined;
  const result = await getDefaultTimelineHistoryWorkerPool().dispatch({
    sessionName: params.sessionName,
    limit: params.limit,
    afterTs: params.afterTs,
    afterSeq: params.afterSeq,
    epoch: params.epoch,
    beforeTs: params.beforeTs,
    maxResponseBytes: params.maxResponseBytes,
    preserveTextFloor,
    ...timelineHistoryTypesForFilter(params.contentFilter),
  }, { deadlineAt: Date.now() + 4_500 });
  const detailRefs = (result.detailCandidates ?? [])
    .map((candidate) => getDefaultTimelineDetailStore().put(candidate))
    .filter((ref): ref is NonNullable<typeof ref> => ref !== undefined);
  // The worker intentionally owns no supervision registry connection. Refresh
  // the small set of returned task cards on the main thread, then re-apply the
  // response budget because a legacy concise title may gain a bounded 4 KiB
  // objective here.
  const historyTypes = timelineHistoryTypesForFilter(params.contentFilter);
  const liveUsageEvent = (!isIncognitoSessionName(params.sessionName) && !isIncognitoSession(getSession(params.sessionName)))
    ? timelineEmitter.getLatestLiveUsageEvent?.(params.sessionName) ?? null
    : null;
  const preferredLiveUsage = resolvePreferredLiveUsageEvent({
    preserveTextFloor,
    afterTs: params.afterTs,
    afterSeq: params.afterSeq,
    beforeTs: params.beforeTs,
    requestedEpoch: params.requestedEpoch ?? params.epoch,
    currentEpoch: timelineEmitter.epoch,
    stateTypes: historyTypes.stateTypes,
    contentTypes: historyTypes.contentTypes,
    existingEvents: result.events,
    liveUsageEvent,
  });
  const eventsForShape = preferredLiveUsage
    ? mergeLiveUsageIntoHistoryEvents(result.events, preferredLiveUsage)
    : result.events;
  const refreshed = shapeTimelineEventsForTransport(eventsForShape, {
    maxResponseBytes: params.maxResponseBytes,
    detailSink: getDefaultTimelineDetailStore(),
    minTextFloor: preserveTextFloor ? TIMELINE_HISTORY_MIN_TEXT_FLOOR : 0,
    ...(preserveTextFloor ? { preserveLatestUsage: true } : {}),
  }, resolveTimelineSupervisionTaskProjection);
  const droppedEvents = result.droppedEvents + refreshed.droppedEvents;
  const truncatedEvents = result.truncatedEvents + refreshed.truncatedEvents;
  const cursorFloorTs = preserveTextFloor && result.cursorFloorTs !== undefined && refreshed.contiguousFloorTs !== undefined
    ? Math.max(result.cursorFloorTs, refreshed.contiguousFloorTs)
    : (refreshed.contiguousFloorTs ?? result.cursorFloorTs);
  return {
    events: refreshed.events,
    eventsRead: result.eventsRead,
    payloadBytes: refreshed.payloadBytes,
    droppedEvents,
    truncatedEvents,
    hasMore: result.hasMore === true || droppedEvents > 0,
    ...(cursorFloorTs !== undefined ? { cursorFloorTs } : {}),
    readMs: result.readMs,
    synthesizeMs: 0,
    sanitizeMs: result.sanitizeMs,
    source: result.source ?? TIMELINE_RESPONSE_SOURCES.WORKER_SQLITE,
    status: timelineStatusFromPayload(droppedEvents, truncatedEvents),
    detailRefs: [...detailRefs, ...refreshed.detailRefs],
  };
}

async function handleTimelineHistory(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const rawLimit = cmd.limit;
  const limit = clampTimelineHistoryLimit(rawLimit);
  const cursor = cmd.cursor && typeof cmd.cursor === 'object' && !Array.isArray(cmd.cursor)
    ? cmd.cursor as Record<string, unknown>
    : undefined;
  const requestedEpoch = optionalFiniteNumber(cursor?.epoch) ?? optionalFiniteNumber(cmd.epoch);
  const hasNewerEpochCursor = cursor?.direction === TIMELINE_CURSOR_DIRECTIONS.NEWER
    && requestedEpoch !== undefined;
  const sameEpochCursor = hasNewerEpochCursor
    && requestedEpoch === timelineEmitter.epoch
    ? optionalFiniteNumber(cursor?.afterSeq)
    : undefined;
  // A cursor from an older daemon generation cannot safely be applied by seq:
  // seq counters restart with the daemon epoch. In that case deliberately fall
  // back to the bounded newest window so the client can reconcile by eventId.
  const afterSeq = sameEpochCursor;
  const epoch = sameEpochCursor === undefined ? undefined : requestedEpoch;
  // A newer cursor carrying an epoch is authoritative. Same-epoch seq fences
  // must include events sharing the boundary timestamp; stale-epoch cursors
  // deliberately ignore their old timestamp and use the bounded newest
  // fallback. Timestamp-only legacy requests retain their old semantics.
  const afterTs = hasNewerEpochCursor
    ? undefined
    : optionalFiniteNumber(cmd.afterTs) ?? optionalFiniteNumber(cursor?.afterTs);
  const beforeTs = optionalFiniteNumber(cmd.beforeTs) ?? optionalFiniteNumber(cursor?.beforeTs);
  // On a congested uplink one full-budget reply (up to 1 MiB) occupies the
  // socket for minutes and every heartbeat/ack/session.state queues behind
  // it. Serve a smaller page instead; the response already reports
  // hasMore/droppedEvents, so the client pages for the rest.
  const boundedBudgetBytes = clampTimelineHistoryBudget(cmd.budgetBytes);
  const unpressuredBytes = serverLink.isUplinkCongested?.()
    ? Math.min(boundedBudgetBytes, CONGESTED_TIMELINE_RESPONSE_BUDGET_BYTES)
    : Math.min(resolveTimelineHistoryBudgetBytes(cmd), TIMELINE_HISTORY_LIMITS.MAX_BYTES);
  // Past the heap warn line a full page is the kind of load that tips the daemon over: serve small pages (the reply
  // reports hasMore/droppedEvents, so the client pages for the rest -- nothing is silently lost).
  const maxResponseBytes = isMemoryPressureShedding()
    ? Math.min(unpressuredBytes, DAEMON_MEMORY_PRESSURE_HISTORY_BUDGET_BYTES)
    : unpressuredBytes;

  if (!sessionName) {
    logger.warn({ requestId }, 'timeline.history_request: missing sessionName');
    try {
      sendTimelineMessage(serverLink, {
        type: timelineHistoryResponseTypeForRequest(cmd),
        sessionName,
        requestId,
        events: [],
        epoch: timelineEmitter.epoch,
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_REQUEST_ERROR_REASONS.MALFORMED_REQUEST,
        source: TIMELINE_RESPONSE_SOURCES.ERROR,
        payloadBytes: 2,
        payloadTruncated: false,
        hasMore: false,
        droppedEvents: 0,
        truncatedEvents: 0,
      });
    } catch { /* not connected */ }
    return;
  }

  const contentFilter = isTimelineHistoryContentFilter(cmd.contentFilter) ? cmd.contentFilter : undefined;
  const params: TimelineHistoryRequestParams = {
    sessionName, requestId, limit, afterTs, afterSeq, epoch, beforeTs, maxResponseBytes,
    ...(requestedEpoch !== undefined ? { requestedEpoch } : {}),
    ...(contentFilter ? { contentFilter } : {}),
  };
  const tStart = Date.now();
  try {
    const result = await getTimelineHistoryResult(params);
    const hasMore = result.hasMore || result.droppedEvents > 0;
    const sent = sendTimelineMessage(serverLink, {
      type: timelineHistoryResponseTypeForRequest(cmd),
      sessionName,
      requestId,
      events: result.events,
      epoch: timelineEmitter.epoch,
      status: result.status,
      errorReason: result.errorReason,
      source: result.source,
      payloadBytes: result.payloadBytes,
      payloadTruncated: result.droppedEvents > 0 || result.truncatedEvents > 0,
      hasMore,
      nextCursor: buildTimelineNextCursor(result.events, timelineEmitter.epoch, TIMELINE_CURSOR_DIRECTIONS.OLDER, result.cursorFloorTs),
      cursorReset: result.cursorReset,
      recoverable: result.recoverable,
      droppedEvents: result.droppedEvents,
      truncatedEvents: result.truncatedEvents,
      detailRefs: result.detailRefs && result.detailRefs.length > 0 ? result.detailRefs : undefined,
    });
    const totalMs = Date.now() - tStart;
    const requestedBudgetBytes = optionalFiniteNumber(cmd.budgetBytes);
    logger.info({
      sessionHash: hashSessionName(sessionName),
      requestId,
      requestType: typeof cmd.type === 'string' ? cmd.type : undefined,
      responseType: sent.type,
      limit,
      afterTs,
      beforeTs,
      ...(contentFilter ? { contentFilter } : {}),
      includeDetails: cmd.includeDetails === true,
      ...(requestedBudgetBytes !== undefined ? { requestedBudgetBytes } : {}),
      maxResponseBytes,
      actualPayloadBytes: sent.actualPayloadBytes,
      source: result.source,
      eventsReturned: result.events.length,
      eventsRead: result.eventsRead,
      eventsDropped: result.droppedEvents,
      truncatedEvents: result.truncatedEvents,
      payloadBytes: result.payloadBytes,
      readMs: result.readMs,
      synthesizeMs: result.synthesizeMs,
      sanitizeMs: result.sanitizeMs,
      totalMs,
    }, 'timeline.history served');
    return;
  } catch (err) {
    logger.error({ err, sessionHash: hashSessionName(sessionName), requestId }, 'timeline.history_request unexpectedly failed');
    try {
      sendTimelineMessage(serverLink, {
        type: timelineHistoryResponseTypeForRequest(cmd),
        sessionName,
        requestId,
        events: [],
        epoch: timelineEmitter.epoch,
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_REQUEST_ERROR_REASONS.INTERNAL_ERROR,
        source: TIMELINE_RESPONSE_SOURCES.ERROR,
        payloadBytes: 2,
        payloadTruncated: false,
        hasMore: false,
        droppedEvents: 0,
        truncatedEvents: 0,
      });
    } catch { /* not connected */ }
    return;
  }
}

// ── Sub-session handlers ──────────────────────────────────────────────────

async function handleSubSessionStart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const incognito = cmd.incognito === true;
  const id = cmd.id as string | undefined;
  const type = cmd.sessionType as string | undefined;
  const sessionName = id ? subSessionName(id) : undefined;
  const existingSub = sessionName ? getSession(sessionName) : undefined;
  if (incognito && (!type || !supportsSessionIncognito(type) || !serverLink.supportsIncognitoSessions())) {
    serverLink.send({
      type: 'session.error',
      message: SESSION_INCOGNITO_UNSUPPORTED,
      ...(id && sessionName ? { id, session: sessionName, sessionName } : {}),
      ...(typeof cmd.parentSession === 'string' && cmd.parentSession ? { project: cmd.parentSession } : {}),
    });
    if (id && sessionName) {
      serverLink.send({ type: 'subsession.closed', id, sessionName, incognito: true });
    }
    return;
  }
  if (!id || !type || !sessionName) {
    logger.warn('subsession.start: missing id or type');
    return;
  }
  const shellBin = cmd.shellBin as string | null | undefined;
  const ccSessionId = cmd.ccSessionId as string | null | undefined;
  const parentSession = cmd.parentSession as string | null | undefined;
  const ccPreset = cmd.ccPreset as string | null | undefined;
  // Inherit the parent project's directory when the client didn't send an
  // explicit cwd, so the sub-session's shell/agent launches inside the project
  // (not the tmux server root "/" or the daemon cwd). Covers both the transport
  // and process/tmux branches below.
  const cwd = resolveSubSessionCwd(
    cmd.cwd as string | null | undefined,
    parentSession ? getSession(parentSession)?.projectDir : undefined,
  );
  const requestedEffort: unknown = cmd.thinking ?? cmd.effort;
  const effort = isTransportEffortLevel(requestedEffort)
    ? requestedEffort
    : existingSub?.effort ?? getDefaultThinkingLevel(type);
  const projectName = parentSession
    ? (getSession(parentSession)?.projectName ?? parentSession)
    : sessionName;
  if (isKnownTestSessionName(parentSession)) {
    logger.warn({ id, type, cwd, parentSession }, 'subsession.start rejected by test-session guard');
    serverLink.send({
      type: 'session.error',
      message: `Refusing to start known test sub-session pattern: ${sessionName}`,
      id,
      session: sessionName,
      sessionName,
      ...(parentSession ? { project: parentSession } : {}),
      ...(incognito ? { incognito: true } : {}),
    });
    if (incognito) {
      serverLink.send({ type: 'subsession.closed', id, sessionName, incognito: true });
    }
    return;
  }

  const emitSubSessionStartError = (err: unknown): void => {
    const message = describeTransportSendError(err);
    const errorCode = extractErrorCode(err);
    try {
      serverLink.send({
        type: 'session.error',
        project: parentSession ?? sessionName,
        id,
        session: sessionName,
        sessionName,
        message,
        ...(errorCode ? { errorCode } : {}),
        ...(incognito ? { incognito: true } : {}),
      });
    } catch { /* ignore */ }
  };

  if (ccPreset && (type === 'codex' || type === 'codex-sdk')) {
    const { isCodexCompatibleCcPreset } = await import('../../shared/cc-presets.js');
    const { CodexUnsupportedPresetProtocolError, getPreset } = await import('./cc-presets.js');
    const preset = await getPreset(ccPreset);
    if (preset && !isCodexCompatibleCcPreset(preset)) {
      const rejection = new CodexUnsupportedPresetProtocolError(preset.name);
      logger.warn({ id, type, ccPreset, parentSession }, 'subsession.start rejected: Codex does not support OpenAI Compatible (/chat/completions) preset');
      emitSubSessionStartError(rejection);
      if (incognito) {
        try {
          serverLink.send({ type: 'subsession.closed', id, sessionName, incognito: true });
        } catch { /* ignore */ }
      }
      return;
    }
  }

  // Transport-backed providers: launch without tmux.
  if (isTransportAgent(type)) {
    const label = typeof cmd.label === 'string' && cmd.label.trim() ? cmd.label.trim() : undefined;
    const ocMode = cmd.ocMode as string | undefined;
    const bindExistingKey = incognito
      ? undefined
      : type === 'openclaw'
        ? (ocMode === 'bind' ? (cmd.ocSessionId as string) || undefined : undefined)
        : ((cmd.providerSessionId as string | undefined) || undefined);
    const description = ((cmd.ocDescription as string) || (cmd.description as string) || '').trim() || undefined;
    if (bindExistingKey && isProviderSessionBound(bindExistingKey)) {
      logger.warn({ id, bindExistingKey }, 'subsession.start: providerSessionId already bound — skipped');
      return;
    }
    setSessionIncognito(sessionName, incognito);
    await withSessionPrivacy(sessionName, incognito, async () => {
      try {
        await launchTransportSession({
          ...(incognito ? { incognito: true, fresh: true } : {}),
          name: sessionName,
          projectName,
          role: 'w1',
          agentType: type as any,
          projectDir: (cwd as string) || process.cwd(),
          ...(label ? { label } : {}),
          description,
          requestedModel: (cmd.requestedModel as string | undefined) ?? (cmd.model as string | undefined),
          transportConfig: (cmd.transportConfig as Record<string, unknown> | undefined) ?? undefined,
          bindExistingKey,
          ...(ccPreset ? { ccPreset } : {}),
          ...(isClaudeCodeSdkAgentType(type) ? { ccSessionId: randomUUID(), fresh: true } : {}),
          ...(type === 'codex-sdk' || type === 'opencode-sdk' || type === 'kimi-sdk' || type === HERMES_AGENT_PROVIDER_ID || type === 'grok-sdk' || type === AGY_SDK_PROVIDER_ID || type === 'deepseek-harness' || type === 'pi' || isCodeBuddyProviderId(type) || isTraeCliProviderId(type) || isDoubaoCliProviderId(type) ? { fresh: true } : {}),
          ...(effort ? { effort } : {}),
          userCreated: true,
          parentSession: parentSession || undefined,
        });
        // Sync runtime/preset metadata (e.g. codexAvailableModels, activeModel, modelDisplay).
        // Server WsBridge routes incognito sync strictly to in-memory metadata with zero DB writes.
        if (!incognito || (typeof serverLink?.supportsIncognitoSessions === 'function' ? serverLink.supportsIncognitoSessions() : false)) {
          try {
            await sendSubSessionSync(serverLink, id, undefined, getSubSessionSyncOptions(sessionName));
          } catch { /* not connected */ }
        }
      } catch (e: unknown) {
        logger.error({ err: e, id, type }, 'subsession.start failed (transport)');
        const now = Date.now();
        const errMsg = describeTransportSendError(e);
        const existing = getSession(sessionName);
        const errorRecord: SessionRecord = {
          name: sessionName,
          projectName: existing?.projectName ?? sessionName,
          role: existing?.role ?? 'w1',
          agentType: type,
          projectDir: existing?.projectDir ?? ((cwd as string) || process.cwd()),
          state: 'error',
          restarts: existing?.restarts ?? 0,
          restartTimestamps: existing?.restartTimestamps ?? [],
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          runtimeType: 'transport',
          providerId: type,
          ...(incognito ? { incognito: true } : {}),
          ...(label ? { label } : {}),
          ...(description ? { description } : {}),
          ...(ccPreset ? { ccPreset } : {}),
          ...(effort ? { effort } : {}),
          ...(parentSession ? { parentSession } : {}),
          ...(cmd.requestedModel || cmd.model
            ? { requestedModel: ((cmd.requestedModel as string | undefined) ?? (cmd.model as string | undefined)) }
            : {}),
          userCreated: true,
        };
        upsertSession(errorRecord);
        timelineEmitter.emit(
          sessionName,
          'session.state',
          { state: 'error', error: errMsg },
          { source: 'daemon', confidence: 'high' },
        );
        emitSubSessionStartError(e);
        maybeStartAutoAuthForCommandError(type, extractErrorCode(e), sessionName);
      }
    });
    return;
  }
  const subCcInitPrompt = cmd.ccInitPrompt as string | null | undefined;
  const description = cmd.description as string | null | undefined;

  try {
    await startSubSession({
      id,
      type,
      shellBin,
      cwd,
      ccSessionId,
      parentSession,
      ccPreset,
      ccInitPrompt: subCcInitPrompt,
      description,
      effort,
      ...(Object.prototype.hasOwnProperty.call(cmd, 'transportConfig') && cmd.transportConfig !== undefined
        ? { transportConfig: cmd.transportConfig as Record<string, unknown> | null }
        : {}),
    });
    // Sync to server DB so frontend can see the sub-session
    try {
      await sendSubSessionSync(serverLink, id, undefined, getSubSessionSyncOptions(sessionName));
    } catch { /* not connected */ }
  } catch (e: unknown) {
    logger.error({ err: e, id }, 'subsession.start failed');
    emitSubSessionStartError(e);
  }
}

async function handleSubSessionStop(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sName = cmd.sessionName as string | undefined;
  if (!sName) {
    logger.warn('subsession.stop: missing sessionName');
    return;
  }
  const result = await stopSubSession(sName, serverLink).catch((e: unknown) => {
    logger.error({ err: e, sName }, 'subsession.stop failed');
    return null;
  });
  if (!result || result.ok) return;
  logger.warn({ sessionName: sName, failed: result.failed }, 'subsession.stop completed with shutdown failures');
}

async function handleSubSessionRestart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sName = cmd.sessionName as string | undefined;
  if (!sName) {
    logger.warn('subsession.restart: missing sessionName');
    return;
  }
  const record = getSession(sName);
  const restartEpoch = typeof cmd.restartEpoch === 'number' ? cmd.restartEpoch : undefined;
  const deadlineAt = typeof cmd.deadlineAt === 'number' && Number.isFinite(cmd.deadlineAt) ? cmd.deadlineAt : undefined;
  if (!record) {
    logger.warn({ sessionName: sName }, 'subsession.restart: session not found in store');
    sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'session_not_found', restartEpoch });
    return;
  }
  if ((isIncognitoSession(record) || isIncognitoSessionName(sName))
    && (record.state === 'error' || record.state === 'stopped' || !getTransportRuntime(sName))) {
    logger.warn({ sessionName: sName }, 'subsession.restart: refusing to restart dead incognito sub-session');
    const message = 'Incognito session cannot be restored; start a new session.';
    serverLink.send({
      type: 'session.error',
      project: record.projectName,
      session: sName,
      sessionName: sName,
      message,
    });
    sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: message, restartEpoch });
    return;
  }
  if (isRestartDeadlineExpired(deadlineAt)) {
    logger.warn({ sessionName: sName, deadlineAt }, 'subsession.restart aborted before queue lock: deadline expired');
    sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'restart_timeout_before_start', restartEpoch });
    return;
  }
  const id = sName.replace(/^deck_sub_/, '');
  try {
    await runExclusiveSessionRelaunch(sName, async () => {
      try {
        if (isRestartDeadlineExpired(deadlineAt)) {
          sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: 'restart_timeout_before_start', restartEpoch });
          return;
        }
        const liveRecord = getSession(sName) ?? record;
        const effectiveRecord = (await recoverOpenCodeSessionRecord(liveRecord)) ?? liveRecord;
        const previousRuntimeEpoch = effectiveRecord.runtimeEpoch ?? liveRecord.runtimeEpoch ?? null;
        const restartTransportCheck = 'transportConfig' in cmd
          ? isStaleTransportConfigVersion(liveRecord, cmd)
          : { stale: false, incomingVersion: undefined };
        await relaunchSessionWithSettings(effectiveRecord, {
          agentType: (cmd.agentType as any) ?? undefined,
          projectDir: ('cwd' in cmd ? (cmd.cwd as string | undefined) : undefined),
          label: ('label' in cmd ? (cmd.label as string | null) : undefined),
          description: ('description' in cmd ? (cmd.description as string | null) : undefined),
          requestedModel: ('requestedModel' in cmd ? (cmd.requestedModel as string | null) : undefined),
          effort: ('effort' in cmd ? (cmd.effort as any) : undefined),
          transportConfig: ('transportConfig' in cmd && !restartTransportCheck.stale ? (cmd.transportConfig as Record<string, unknown> | null) : undefined),
          ...(restartTransportCheck.incomingVersion !== undefined && !restartTransportCheck.stale
            ? { transportConfigVersion: restartTransportCheck.incomingVersion }
            : {}),
          ...('ccPreset' in cmd && cmd.ccPreset !== undefined
            ? { ccPreset: typeof cmd.ccPreset === 'string' && cmd.ccPreset.trim() ? cmd.ccPreset.trim() : null }
            : {}),
        }, ...(deadlineAt !== undefined ? [{ deadlineAt }] : []));
        const liveAfter = getSession(sName) ?? liveRecord;
        sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, {
          ok: true,
          applied: buildAppliedRestartState(liveAfter),
          restartEpoch,
          previousRuntimeEpoch,
        });
        try {
          await sendSubSessionSync(serverLink, id, undefined, getSubSessionSyncOptions(sName));
        } catch { /* not connected */ }
      } catch (e: unknown) {
        if (e instanceof Error && e.name === 'RestartBeforeStartTimeoutError') {
          logger.warn({ sessionName: sName, deadlineAt }, 'subsession.restart aborted before destructive teardown: deadline expired');
          sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: e.message, restartEpoch });
          return;
        }
        logger.error({ err: e, sessionName: sName }, 'subsession.restart failed');
        const message = describeTransportSendError(e);
        const errorCode = extractErrorCode(e);
        emitSessionInlineError(sName, message);
        const liveAfter = getSession(sName) ?? record;
        try {
          serverLink.send({
            type: 'session.error',
            project: liveAfter.projectName,
            session: sName,
            sessionName: sName,
            message,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch { /* ignore */ }
        maybeStartAutoAuthForCommandError(
          (typeof cmd.agentType === 'string' ? cmd.agentType : undefined) ?? record.agentType,
          errorCode,
          sName,
        );
        sendRestartResponse(serverLink, 'subsession.restart_response', cmd.requestId, { ok: false, rejected: true, error: message, ...(errorCode ? { errorCode } : {}), restartEpoch });
        try {
          await sendSubSessionSync(serverLink, id, undefined, getSubSessionSyncOptions(sName));
        } catch { /* not connected */ }
        throw e;
      }
    });
  } catch {
    // Failure already surfaced via session.error + corrective subsession.sync.
  }
}

function isSubSessionSyncPayloadCurrent(payload: Record<string, unknown>): boolean {
  const id = typeof payload.id === 'string' ? payload.id : '';
  if (!id) return false;
  const live = getSession(`deck_sub_${id}`);
  if (!live) return false;
  if ('runtimeEpoch' in payload && (payload.runtimeEpoch ?? null) !== (live.runtimeEpoch ?? null)) {
    return false;
  }
  if ('sessionInstanceId' in payload && (payload.sessionInstanceId ?? null) !== (live.sessionInstanceId ?? null)) {
    return false;
  }
  return true;
}

async function handleSubSessionRebuildAll(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const subSessions = cmd.subSessions as SubSessionRecord[] | undefined;
  if (!Array.isArray(subSessions)) return;
  await rebuildSubSessions(subSessions).catch((e: unknown) => logger.error({ err: e }, 'subsession.rebuild_all failed'));
  const sharedCache = createSubSessionSyncSharedCache();
  const payloads = new Array<Record<string, unknown> | null>(subSessions.length).fill(null);
  const workerCount = Math.min(SUBSESSION_SYNC_REBUILD_CONCURRENCY, Math.max(1, subSessions.length));
  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= subSessions.length) return;
      const sub = subSessions[idx]!;
      try {
        const opts = getSubSessionSyncOptions(`deck_sub_${sub.id}`);
        payloads[idx] = await buildSubSessionSyncPayload(sub.id, undefined, { ...(opts ?? {}), sharedCache });
      } catch (e) {
        logger.warn({ err: e, id: sub.id }, 'Failed to build rebuilt sub-session sync payload');
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));

  const validPayloads = payloads.filter(
    (p): p is Record<string, unknown> => p !== null
      && isSubSessionSyncPayloadCurrent(p)
      && (p.incognito !== true || (typeof serverLink?.supportsIncognitoSessions === 'function' && serverLink.supportsIncognitoSessions())),
  );
  if (cmd.supportsSyncBatch === true) {
    for (let i = 0; i < validPayloads.length; i += SUBSESSION_SYNC_BATCH_MAX_ITEMS) {
      const items = validPayloads.slice(i, i + SUBSESSION_SYNC_BATCH_MAX_ITEMS).filter(isSubSessionSyncPayloadCurrent);
      if (items.length === 0) continue;
      try {
        serverLink.send({ type: SUBSESSION_SYNC_BATCH_MSG, items });
      } catch (e) {
        logger.warn({ err: e, count: items.length }, 'Failed to send subsession.sync.batch');
      }
    }
    return;
  }

  // Backward-compatible fallback for older servers that only speak individual `subsession.sync`.
  for (const payload of validPayloads) {
    if (!isSubSessionSyncPayloadCurrent(payload)) continue;
    try {
      serverLink.send(payload);
    } catch (e) {
      logger.warn({ err: e, id: payload.id }, 'Failed to sync rebuilt sub-session');
    }
  }
}

async function handleSubSessionDetectShells(serverLink: ServerLink): Promise<void> {
  const shells = await detectShells().catch(() => [] as string[]);
  try {
    serverLink.send({ type: 'subsession.shells', shells });
  } catch { /* not connected */ }
}

export function __resetDetectAgentsOrderForTests(): void {
  detectAgentsRequestSeq = 0;
  latestPublishedDetectAgentsSeq = 0;
  latestPublishedDetectAgentsEpoch = 0;
}

function publishDetectAgentsResult(
  result: DetectInstalledAgentsResult,
  mySeq: number,
  serverLink: ServerLink,
): void {
  const isStaleEpoch = result.epoch < latestPublishedDetectAgentsEpoch;
  const isStaleSeqInSameEpoch = result.epoch === latestPublishedDetectAgentsEpoch && mySeq < latestPublishedDetectAgentsSeq;
  if (isStaleEpoch || isStaleSeqInSameEpoch) {
    return;
  }
  latestPublishedDetectAgentsEpoch = result.epoch;
  latestPublishedDetectAgentsSeq = mySeq;
  try {
    serverLink.send({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      agents: result.agents,
      checkedAt: result.checkedAt,
    });
  } catch { /* not connected */ }
}

async function enrichDetectAgentsResult(result: DetectInstalledAgentsResult): Promise<DetectInstalledAgentsResult> {
  const sdkProbe = await probeExecutionPoolSdks({
    deps: { detectInstalledAgents: async () => result.agents },
  }).catch(() => null);
  if (!sdkProbe) return result;
  return {
    ...result,
    agents: enrichAgentAvailabilityWithLoginStatus(result.agents, sdkProbe.sdks),
  };
}

async function handleDetectAgents(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const mySeq = ++detectAgentsRequestSeq;
  const forceRefresh = cmd.forceRefresh === true;
  for (const snapshot of getInFlightInstallProgressSnapshots()) {
    try {
      serverLink.send(snapshot);
    } catch { /* not connected */ }
  }
  const rawResult = await detectInstalledAgentsWithMetadata({ forceRefresh }).catch(() => null);
  if (!rawResult) return;
  const result = await enrichDetectAgentsResult(rawResult);
  for (const snapshot of getInFlightInstallProgressSnapshots()) {
    try {
      serverLink.send(snapshot);
    } catch { /* not connected */ }
  }
  publishDetectAgentsResult(result, mySeq, serverLink);
}

async function handleInstallAgent(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const parsed = validateSessionInstallAgentMessage(cmd);
  if (!parsed) return;
  const emit = (msg: unknown) => {
    try {
      serverLink.send(msg);
    } catch { /* not connected */ }
  };
  try {
    await installAgentCli(parsed.agentId, {
      onProgress: emit,
      deps: {
        verifyInstalled: async (agentId) => {
          const mySeq = ++detectAgentsRequestSeq;
          const rawResult = await detectInstalledAgentsWithMetadata({
            forceRefresh: true,
            afterInstall: true,
          }).catch(() => null);
          if (!rawResult) {
            return { installed: false, reason: 'Failed to verify agent availability after installation' };
          }
          const result = await enrichDetectAgentsResult(rawResult);
          publishDetectAgentsResult(result, mySeq, serverLink);
          const entry = result.agents[agentId];
          return {
            installed: entry?.installed === true,
            ...(entry?.reason ? { reason: entry.reason } : {}),
          };
        },
      },
    });
  } catch (err) {
    emit({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: parsed.agentId,
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: sanitizeInstallError(err),
      updatedAt: Date.now(),
    });
  }
}

async function ensureSessionWorkingDirectory(dir: string): Promise<void> {
  try {
    const existing = await fsStat(dir);
    if (!existing.isDirectory()) {
      throw new Error(`Working directory path already exists and is not a directory: ${dir}`);
    }
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') throw err;
    if (!code) throw err;
  }
  await fsMkdir(dir, { recursive: true });
}

async function handleSubSessionSetModel(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = cmd.sessionName as string | undefined;
  const model = cmd.model as string | undefined;

  if (!sessionName || !model) {
    logger.warn('subsession.set_model: missing sessionName or model');
    return;
  }

  // Extract sub-session id from name (deck_sub_{id})
  const prefix = 'deck_sub_';
  const id = sessionName.startsWith(prefix) ? sessionName.slice(prefix.length) : null;
  if (!id) {
    logger.warn({ sessionName }, 'subsession.set_model: invalid session name');
    return;
  }

  // The session store is authoritative for the working directory. In
  // particular, share-scoped participants may switch the model but must not
  // be able to smuggle an arbitrary host path through the browser payload.
  const existing = getSession(sessionName);
  if (!existing) {
    logger.warn({ sessionName }, 'subsession.set_model: session not found');
    return;
  }
  if (isIncognitoSession(existing) || isIncognitoSessionName(sessionName)) {
    logger.warn({ sessionName }, 'subsession.set_model: refusing process restart for incognito sub-session');
    serverLink.send({
      type: 'session.error',
      project: existing.projectName,
      message: SESSION_INCOGNITO_UNSUPPORTED,
    });
    return;
  }

  logger.info({ sessionName, model }, 'Restarting Codex sub-session with new model');
  await stopSubSession(sessionName, serverLink).catch(() => {});
  try {
    await startSubSession({ id, type: 'codex', cwd: existing.projectDir, codexModel: model });
    // Sync restarted sub-session to server DB
    try {
      await sendSubSessionSync(serverLink, id, undefined, getSubSessionSyncOptions(sessionName));
    } catch { /* not connected */ }
  } catch (e: unknown) {
    logger.error({ err: e, sessionName, model }, 'subsession.set_model restart failed');
  }
}

async function handleSubSessionReadResponse(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sName = cmd.sessionName as string | undefined;
  if (!sName) return;
  const result = await readSubSessionResponse(sName).catch(() => ({ status: 'working' as const }));
  try {
    serverLink.send({ type: 'subsession.response', sessionName: sName, ...result });
  } catch { /* not connected */ }
}

/** Test seam: forget the in-process ask.answer bookkeeping, as a daemon restart does. */
export function resetAskAnswerLedgerForTests(): void {
  askAnswerLedger.clear();
}

/** Test seam: record a surfaced ask.question toolUseId when tests mock timelineEmitter.emit. */
export function recordSurfacedAskQuestionForTests(sessionName: string, toolUseId: string, asyncPrompt?: string): void {
  if (asyncPrompt !== undefined) askAnswerLedger.recordAsyncQuestion(sessionName, toolUseId, asyncPrompt);
  else askAnswerLedger.recordQuestion(sessionName, toolUseId);
}

/**
 * `ask.answer` entrypoint. Never throws and never fails silently: an answer
 * the daemon cannot deliver is acked as an error (when the browser sent a
 * `commandId`) and logged, so the browser can keep the user's text and offer
 * to send it as an ordinary message instead of showing a fake success.
 */
async function handleAskAnswer(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName : undefined;
  const answer = typeof cmd.answer === 'string' ? cmd.answer : undefined;
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim() ? cmd.commandId.trim() : undefined;
  const toolUseId = typeof cmd.toolUseId === 'string' && cmd.toolUseId.trim() ? cmd.toolUseId.trim() : undefined;
  const eventId = typeof cmd.eventId === 'string' && cmd.eventId.trim() ? cmd.eventId.trim() : undefined;
  const ledgerQuestionId = sessionName
    ? askAnswerLedger.resolveCanonicalQuestionKey(sessionName, toolUseId, eventId)
    : AskAnswerLedger.resolveQuestionKey(toolUseId, eventId);
  const requireToolUseId = cmd.requireToolUseId === true;
  const ackSession = sessionName ?? '';

  const settle = (outcome: AskAnswerOutcome, opts?: { preserveClaim?: boolean }): void => {
    if (!commandId) return;
    askAnswerLedger.settle(commandId, ackSession, ledgerQuestionId, outcome, opts);
    emitCommandAckReliable(serverLink, {
      commandId,
      sessionName: ackSession,
      status: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.extras ?? {}),
    });
  };
  const fail = (error: string, opts?: { preserveClaim?: boolean; extras?: Record<string, unknown> }): void =>
    settle({ status: 'error', error, ...(opts?.extras ? { extras: opts.extras } : {}) }, opts);

  if (!sessionName || answer === undefined) {
    logger.warn({ commandId }, 'ask.answer: missing sessionName or answer');
    if (commandId) emitCommandAckReliable(serverLink, { commandId, sessionName: ackSession, status: 'error', error: ASK_ANSWER_ACK_ERRORS.EMPTY_ANSWER });
    return;
  }

  const authority = extractCommandAuthorities(cmd);
  const actorKey = authority.sharedActor?.actorUserId ? `share:${authority.sharedActor.actorUserId}` : 'owner';
  const fingerprint = commandId
    ? computeAskAnswerFingerprint({
        sessionName,
        toolUseId,
        ...(eventId ? { eventId } : {}),
        actorKey,
        answer,
      })
    : undefined;

  logger.info({ sessionName, commandId, toolUseId, eventId, answerChars: answer.length }, 'ask.answer received');
  if (commandId && fingerprint) {
    const begun = askAnswerLedger.begin(commandId, fingerprint);
    if (begun.state === 'conflict') {
      emitCommandAckReliable(serverLink, {
        commandId,
        sessionName: ackSession,
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT,
      });
      return;
    }
    if (begun.state === 'pending') return; // bridge redispatch of a command still being delivered: its ack is coming
    if (begun.state === 'done') {
      // Exact-fingerprint match: replay the SAME outcome instead of re-delivering.
      settle(begun.outcome, {
        preserveClaim: begun.preserveClaim ?? begun.outcome.error === ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });
      return;
    }
    if (isAcceptedSessionCommand(sessionName, commandId)) {
      // Seen by an earlier daemon process (durable ledger) with an unknown
      // outcome: settle the in-memory ledger with the duplicate error so
      // exact-fingerprint retries replay instead of stalling in 'pending'.
      fail(COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID);
      return;
    }
  }

  try {
    if (requireToolUseId && !toolUseId) {
      fail(ASK_ANSWER_ACK_ERRORS.TOOL_USE_ID_REQUIRED);
      return;
    }

    if (ledgerQuestionId) {
      if (askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)) {
        fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
        return;
      }
      if (!toolUseId || !isCodexAsyncQuestionId(toolUseId)) {
        const record = getSession(sessionName);
        const isTransportSession = record?.runtimeType === 'transport'
          || (typeof record?.agentType === 'string' && isTransportAgent(record.agentType));
        let asyncPrompt = askAnswerLedger.getAsyncQuestion(sessionName, ledgerQuestionId);
        if (
          asyncPrompt === undefined
          && (askAnswerLedger.isFailedFallbackToolResult(sessionName, ledgerQuestionId)
            || askAnswerLedger.isToolResultAnswered(sessionName, ledgerQuestionId))
        ) {
          fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
          return;
        }
        const hasLiveQuestion = askAnswerLedger.hasQuestion(sessionName, ledgerQuestionId);
        if (asyncPrompt === undefined && !hasLiveQuestion && isTransportSession) {
          const recovered = await recoverPersistedAsyncQuestion(sessionName, toolUseId ?? '', RECOVER_ASYNC_QUESTION_RETRY_DELAYS_MS, eventId);
          if (askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)) {
            fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
            return;
          }
          if (recovered.status === 'answered' || recovered.status === 'failed') {
            fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
            return;
          }
          if (recovered.status === 'ok') {
            asyncPrompt = recovered.prompt;
          }
        }
        if (asyncPrompt === undefined) {
          const latestQuestionId = askAnswerLedger.getLatestQuestion(sessionName);
          if (latestQuestionId && latestQuestionId !== ledgerQuestionId) {
            fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
            return;
          }
        }
      }
      if (askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)) {
        fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
        return;
      }
      if (commandId) {
        const claimStatus = askAnswerLedger.claimQuestionStatus(
          sessionName,
          ledgerQuestionId,
          commandId,
          { toolUseId, eventId },
        );
        if (claimStatus === 'cancelled') {
          fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
          return;
        }
        if (claimStatus === 'in_flight') {
          fail(ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED, {
            extras: { [ASK_ANSWER_IN_PROGRESS_FIELD]: true },
          });
          return;
        }
        if (claimStatus === 'already_answered') {
          fail(ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED);
          return;
        }
      }
    }

    const delivery = await deliverAskAnswer(sessionName, answer, toolUseId, eventId, commandId, fingerprint, serverLink, authority);
    if (delivery === 'empty') {
      fail(ASK_ANSWER_ACK_ERRORS.EMPTY_ANSWER);
      return;
    }
    if (delivery === 'question_mismatch') {
      fail(ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH);
      return;
    }
    if (delivery === 'delivery_unconfirmed') {
      fail(ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED, { preserveClaim: true });
      return;
    }
    if (delivery === 'delivery_failed_closed') {
      fail(ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED, { preserveClaim: true });
      return;
    }
    if (delivery === 'delivery_failed') {
      fail(ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED);
      return;
    }
    // Info-level on purpose: this is the only trace that an answer reached the
    // daemon and how it was delivered (the command itself is not otherwise logged).
    logger.info({ sessionName, commandId, toolUseId, delivery }, 'ask.answer delivered');
    settle({
      status: 'accepted',
      extras: {
        delivery,
        ...(toolUseId ? { askToolUseId: toolUseId } : {}),
        ...(eventId ? { askQuestionEventId: eventId } : {}),
      },
    });
  } catch (err) {
    logger.warn({ err, sessionName, commandId, toolUseId }, 'ask.answer: delivery failed');
    fail(ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED);
  }
}

function processSessionAuthorityToken(record: SessionRecord): string | undefined {
  const parts = [record.sessionInstanceId, record.runtimeEpoch, record.paneId]
    .map((v) => (typeof v === 'string' && v.trim() ? v.trim() : ''));
  return parts.some(Boolean) ? parts.join('\0') : undefined;
}

function matchesLatestQuestionBinding(
  latest: LatestQuestionBinding | undefined,
  toolUseId?: string,
  eventId?: string,
): 'match' | 'mismatch' | 'missing' {
  if (!toolUseId && !eventId) return 'mismatch';
  if (!latest) return 'missing';
  if (toolUseId && latest.toolUseId && toolUseId !== latest.toolUseId) return 'mismatch';
  if (eventId && latest.eventId && eventId !== latest.eventId) return 'mismatch';
  if (toolUseId && !latest.toolUseId && latest.eventId && latest.key !== toolUseId) return 'mismatch';
  if (!toolUseId && eventId && latest.toolUseId && latest.eventId !== eventId) return 'mismatch';
  const tidMatch = Boolean(toolUseId && (latest.toolUseId === toolUseId || (!latest.toolUseId && latest.key === toolUseId)));
  const eidMatch = Boolean(eventId && latest.eventId === eventId);
  return tidMatch || eidMatch ? 'match' : 'mismatch';
}

async function handleAskCancel(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionName = resolveSessionCommandName(cmd);
  const commandId = typeof cmd.commandId === 'string' && cmd.commandId.trim() ? cmd.commandId.trim() : undefined;
  const toolUseId = typeof cmd.toolUseId === 'string' && cmd.toolUseId.trim() ? cmd.toolUseId.trim() : undefined;
  const eventId = typeof cmd.eventId === 'string' && cmd.eventId.trim() ? cmd.eventId.trim() : undefined;
  if (!sessionName) {
    logger.warn({ commandId }, 'ask.cancel: missing sessionName');
    return;
  }

  const ackOutcome = (outcome: AskCancelOutcome): void => {
    if (!commandId) return;
    emitCommandAckReliable(serverLink, {
      commandId,
      sessionName,
      status: 'accepted',
      [ASK_CANCEL_OUTCOME_FIELD]: outcome,
      ...(toolUseId ? { askToolUseId: toolUseId } : {}),
      ...(eventId ? { askQuestionEventId: eventId } : {}),
    });
  };

  if (
    askAnswerLedger.hasAnswerClaimForTarget(sessionName, toolUseId, eventId)
    || askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)
  ) {
    ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
    return;
  }

  const ledgerKey = askAnswerLedger.resolveCanonicalQuestionKey(sessionName, toolUseId, eventId);
  const latestQuestion = askAnswerLedger.getLatestQuestionBinding(sessionName);
  const runtime = getTransportRuntime(sessionName);
  if (!runtime) {
    const record = getSession(sessionName);
    const isTransportSession = !record
      || record.runtimeType === 'transport'
      || (typeof record.agentType === 'string' && isTransportAgent(record.agentType));
    if (isTransportSession) {
      ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
      return;
    }
    const liveProcessQuestion = askAnswerLedger.getProcessInterruptibleQuestion(sessionName);
    if (!liveProcessQuestion) {
      ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
      return;
    }
    const currentAuthority = processSessionAuthorityToken(record);
    if (liveProcessQuestion.sessionAuthority !== currentAuthority) {
      askAnswerLedger.clearProcessInterruptibleQuestion(sessionName);
      ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
      return;
    }
    const matchState = matchesLatestQuestionBinding(liveProcessQuestion, toolUseId, eventId);
    if (matchState === 'mismatch') {
      ackOutcome(ASK_CANCEL_OUTCOMES.MISMATCH);
      return;
    }
    if (matchState === 'missing') {
      ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
      return;
    }
    if (
      ledgerKey
      && (
        askAnswerLedger.isToolResultAnswered(sessionName, ledgerKey)
        || askAnswerLedger.isFailedFallbackToolResult(sessionName, ledgerKey)
      )
    ) {
      askAnswerLedger.clearProcessInterruptibleQuestion(sessionName, liveProcessQuestion.key);
      ackOutcome(ASK_CANCEL_OUTCOMES.NO_PENDING);
      return;
    }
    let claimed = false;
    try {
      askAnswerLedger.markQuestionCancelledForTarget(sessionName, toolUseId, eventId, liveProcessQuestion.key);
      transportRelay.markBlockingAskQuestionCancelled?.(sessionName, {
        toolUseId,
        eventId,
        claimedKey: liveProcessQuestion.key,
      });
      claimed = true;
      await sendKey(sessionName, 'Escape');
      logger.info({ sessionName, commandId, toolUseId, eventId, outcome: ASK_CANCEL_OUTCOMES.CANCELLED, mode: 'process' }, 'ask.cancel handled');
      ackOutcome(ASK_CANCEL_OUTCOMES.CANCELLED);
    } catch (err) {
      logger.warn({ err, sessionName, commandId, toolUseId, eventId, claimed }, 'ask.cancel: process cancel failed');
      if (commandId) {
        emitCommandAckReliable(serverLink, {
          commandId,
          sessionName,
          status: 'error',
          error: claimed ? ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED : ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
          [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.FAILED,
          ...(toolUseId ? { askToolUseId: toolUseId } : {}),
          ...(eventId ? { askQuestionEventId: eventId } : {}),
        });
      }
    }
    return;
  }

  let claimed = false;
  try {
    let claimedKeyRef: string | undefined;
    let outcome = await runtime.cancelPendingAskQuestion({
      ...(toolUseId ? { toolUseId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(latestQuestion ? { latestQuestion } : {}),
      onClaimed: (claimedKey) => {
        claimed = true;
        claimedKeyRef = claimedKey;
        askAnswerLedger.markQuestionCancelledForTarget(sessionName, toolUseId, eventId, claimedKey);
        transportRelay.markBlockingAskQuestionCancelled?.(sessionName, { toolUseId, eventId, claimedKey });
      },
    });
    if (
      outcome === ASK_CANCEL_OUTCOMES.NO_PENDING
      && !claimed
      && (toolUseId || eventId)
      && matchesLatestQuestionBinding(latestQuestion, toolUseId, eventId) === 'match'
      && !askAnswerLedger.hasAnswerClaimForTarget(sessionName, toolUseId, eventId)
      && !askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)
      && !(ledgerKey && (
        askAnswerLedger.isToolResultAnswered(sessionName, ledgerKey)
        || askAnswerLedger.isFailedFallbackToolResult(sessionName, ledgerKey)
      ))
      && runtime.isIdleForAskCancel?.() === true
    ) {
      claimed = true;
      claimedKeyRef = latestQuestion!.key;
      askAnswerLedger.markQuestionCancelledForTarget(sessionName, toolUseId, eventId, claimedKeyRef);
      outcome = ASK_CANCEL_OUTCOMES.CANCELLED;
    }
    if (outcome === ASK_CANCEL_OUTCOMES.CANCELLED) {
      transportRelay.markBlockingAskQuestionCancelled?.(sessionName, { toolUseId, eventId, claimedKey: claimedKeyRef });
    }
    logger.info({ sessionName, commandId, toolUseId, eventId, outcome }, 'ask.cancel handled');
    ackOutcome(outcome);
  } catch (err) {
    logger.warn({ err, sessionName, commandId, toolUseId, eventId, claimed }, 'ask.cancel: failed');
    if (commandId) {
      emitCommandAckReliable(serverLink, {
        commandId,
        sessionName,
        status: 'error',
        error: claimed ? ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED : ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.FAILED,
        ...(toolUseId ? { askToolUseId: toolUseId } : {}),
        ...(eventId ? { askQuestionEventId: eventId } : {}),
      });
    }
  }
}

type RecoverPersistedAsyncQuestionResult =
  | { status: 'ok'; prompt: string }
  | { status: 'answered' }
  | { status: 'failed' }
  | { status: 'missing' };

async function recoverPersistedAsyncQuestion(
  sessionName: string,
  toolUseId: string,
  retryDelaysMs: readonly number[] = RECOVER_ASYNC_QUESTION_RETRY_DELAYS_MS,
  eventId?: string,
): Promise<RecoverPersistedAsyncQuestionResult> {
  const ledgerKey = AskAnswerLedger.resolveQuestionKey(toolUseId, eventId);
  if (!ledgerKey) return { status: 'missing' };
  const cached = askAnswerLedger.getAsyncQuestion(sessionName, ledgerKey);
  if (askAnswerLedger.isToolResultAnswered(sessionName, ledgerKey)) return { status: 'answered' };
  if (cached !== undefined) return { status: 'ok', prompt: cached };
  // A nonBlocking question (or fallback MCP ask_user tool.call) remains answerable
  // after the daemon reconnects/restarts. Bind to the exact persisted session and card,
  // including previous answer echoes and failed tool.result rows. Retry briefly only on
  // transient projection worker contention (`PROJECTION_BUSY`).
  const history = await withProjectionBusyRetry(
    () => timelineStore.readByTypesPreferred(
      sessionName,
      ['ask.question', 'tool.call', 'tool.result', 'user.message'],
      { limit: 5_000 },
    ),
    retryDelaysMs,
  );
  const askQuestionEvent = [...history].reverse().find(event => event.type === 'ask.question'
    && event.payload?.nonBlocking === true
    && ((toolUseId && event.payload?.toolUseId === toolUseId)
      || (!toolUseId && eventId && event.eventId === eventId)));
  const fallbackToolCallEvent = (askQuestionEvent || !toolUseId)
    ? undefined
    : history.find(event =>
        isAsyncFallbackMcpAskToolCallEvent(event)
        && resolveAskQuestionEventToolUseId(event) === toolUseId);
  if (!askQuestionEvent && !fallbackToolCallEvent) return { status: 'missing' };
  if (
    !askQuestionEvent
    && toolUseId
    && (askAnswerLedger.isFailedFallbackToolResult(sessionName, toolUseId)
      || history.some(event =>
        event.type === 'tool.result'
        && extractToolResultIdentity(event.payload) === toolUseId
        && isFailedToolResultPayload(event.payload)))
  ) {
    return { status: 'failed' };
  }
  const isMcpAsk = !askQuestionEvent || askQuestionEvent.payload?.mcpAskUser === true;
  if (
    history.some(event =>
      event.type === 'user.message'
      && String(event.payload?.text ?? '').trim().length > 0
      && ((toolUseId && event.payload?.askToolUseId === toolUseId)
        || (!toolUseId && eventId && event.payload?.askQuestionEventId === eventId)))
    || (!isMcpAsk && toolUseId && history.some(event =>
      event.type === 'tool.result'
      && extractToolResultIdentity(event.payload) === toolUseId
      && isCompletedNativeAskToolResultPayload(event.payload)))
  ) {
    return { status: 'answered' };
  }
  const questions = askQuestionEvent
    ? normalizeAskQuestionsPayload(askQuestionEvent.payload?.questions)
    : extractAskQuestionsFromToolCallPayload(fallbackToolCallEvent!.payload);
  const prompt = questions.map(q => q.question).join('\n');
  askAnswerLedger.cacheRecoveredAsyncQuestion(
    sessionName,
    ledgerKey,
    prompt,
    askQuestionEvent ? 'ask_question' : 'tool_call',
  );
  return { status: 'ok', prompt };
}

async function deliverAskAnswer(
  sessionName: string,
  answer: string,
  toolUseId: string | undefined,
  eventId: string | undefined,
  commandId: string | undefined,
  fingerprint: string | undefined,
  serverLink: ServerLink,
  authority: ReturnType<typeof extractCommandAuthorities>,
): Promise<AskAnswerDelivery | 'empty' | 'question_mismatch' | 'delivery_failed' | 'delivery_failed_closed' | 'delivery_unconfirmed'> {
  // The answer's timeline echo carries the question it answers, so every other
  // open tab/device can close its copy of the card.
  const echoExtra: Record<string, unknown> = {
    ...(toolUseId ? { askToolUseId: toolUseId } : {}),
    ...(eventId ? { askQuestionEventId: eventId } : {}),
    ...(commandId ? { askAnswerCommandId: commandId, clientMessageId: commandId } : {}),
    ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
  };
  const isParticipant = isSharedParticipantActor(authority.sharedActor);
  // Transport (SDK) sessions have no TUI to type into. Deliver the chosen answer
  // as an ordinary message via handleSend (which is transport-aware): the
  // provider restarts the turn with it, resolving the AskUserQuestion by having
  // the user's choice arrive as the next user turn. Process/tmux sessions keep
  // the TUI behavior below.
  const record = getSession(sessionName);
  const isTransportSession = record?.runtimeType === 'transport'
    || (typeof record?.agentType === 'string' && isTransportAgent(record.agentType));
  const isCodexAsync = isCodexAsyncQuestionId(toolUseId);
  const ledgerQuestionId = AskAnswerLedger.resolveQuestionKey(toolUseId, eventId);
  if (askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)) {
    return 'question_mismatch';
  }
  if (ledgerQuestionId && askAnswerLedger.isToolResultAnswered(sessionName, ledgerQuestionId)) {
    return 'question_mismatch';
  }
  const cachedAsyncPrompt = ledgerQuestionId ? askAnswerLedger.getAsyncQuestion(sessionName, ledgerQuestionId) : undefined;
  if (isCodexAsync || cachedAsyncPrompt !== undefined) {
    if (isCodexAsync && (!isTransportSession || record?.agentType !== 'codex-sdk')) return 'question_mismatch';
    if (!isTransportSession) return 'question_mismatch';
    if (isCodexAsync && !commandId) return 'delivery_failed';
    if (!answer.trim()) return 'empty';
    let prompt = cachedAsyncPrompt;
    if (prompt === undefined) {
      if (!toolUseId && !eventId) return 'question_mismatch';
      const recovered = await recoverPersistedAsyncQuestion(sessionName, toolUseId ?? '', RECOVER_ASYNC_QUESTION_RETRY_DELAYS_MS, eventId);
      if (recovered.status !== 'ok') return 'question_mismatch';
      prompt = recovered.prompt;
    }
    if (askAnswerLedger.isQuestionCancelledForTarget(sessionName, toolUseId, eventId)) {
      return 'question_mismatch';
    }
    const providerText = `Answer to your earlier question(s):\n${prompt}\n\n${answer}`;
    const runtime = getTransportRuntime(sessionName);
    if (!runtime?.providerSessionId) {
      if (isCodexAsync) return 'delivery_failed';
      const sendOutcome = await handleSend({
        sessionName,
        text: answer,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
        ...authority.liveCommandAuthorities(),
      }, serverLink, {
        askAnswer: true,
        askAsyncAnswer: true,
        ...(toolUseId ? { askToolUseId: toolUseId } : {}),
        ...(eventId ? { askQuestionEventId: eventId } : {}),
        ...(commandId ? { askAnswerCommandId: commandId } : {}),
        providerText,
        suppressReceiptAck: true,
      });
      if (sendOutcome === 'rejected') return 'delivery_failed';
      return sendOutcome === 'queued' ? ASK_ANSWER_DELIVERY.QUEUED : ASK_ANSWER_DELIVERY.SENT;
    }
    const result = runtime.send(answer, commandId ?? `ask-${Date.now()}`, undefined, undefined, {
      ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
      ...authority.liveCommandAuthorities(),
      providerText,
      timelineCommitted: true,
      askAnswer: true,
      askAsyncAnswer: true,
      ...(toolUseId ? { askToolUseId: toolUseId } : {}),
      ...(eventId ? { askQuestionEventId: eventId } : {}),
      ...(commandId ? { askAnswerCommandId: commandId } : {}),
      // Ordinary native append respects synchronous-question fences and
      // queues on unsupported/stale admission without cancelling any turn.
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    });
    emitTransportUserMessageEvent(sessionName, answer, echoExtra);
    return result === 'sent' ? ASK_ANSWER_DELIVERY.SENT : ASK_ANSWER_DELIVERY.QUEUED;
  }

  if (isTransportSession) {
    if (!answer.trim()) return 'empty';
    const runtime = getTransportRuntime(sessionName) as (ReturnType<typeof getTransportRuntime> & {
      beginInPlaceAnswerOrigin?: (entry: {
        sharedActor?: SharedActorEnvelope;
        sharedMachineAuthority?: string;
        ownerMachineAuthority?: string;
        authorityIssueSeq?: number;
      }) => { commit: () => void; rollback: () => void } | null;
      recordInPlaceAnswerOrigin?: (entry: {
        sharedActor?: SharedActorEnvelope;
        sharedMachineAuthority?: string;
        ownerMachineAuthority?: string;
        authorityIssueSeq?: number;
      }) => void;
    }) | undefined;
    // If the model is PAUSED on this question (canUseTool wait window), resolve
    // it in place so the model continues in the SAME turn with the user's
    // choice. Otherwise (timed out / already self-continued) deliver the answer
    // as an ordinary message — a force-interrupt that re-steers the model.
    const provider = record?.agentType ? getProvider(record.agentType) : undefined;
    const resolvePendingAsync = (provider as {
      resolvePendingQuestionAsync?: (
        s: string,
        a: string,
        id?: string,
        options?: {
          onBeforeSubmit?: () => boolean;
          onLateSettled?: (outcome: 'resolved' | 'failed' | 'external_terminal', meta?: { retryable?: boolean }) => void;
          onSyncNonRetryableFailure?: () => void;
        },
      ) => Promise<'resolved' | 'no_pending' | 'mismatch' | 'failed' | 'unconfirmed'>;
    } | undefined)?.resolvePendingQuestionAsync;
    const resolvePending = (provider as {
      resolvePendingQuestion?: (
        s: string,
        a: string,
        id?: string,
        options?: { onBeforeSubmit?: () => boolean },
      ) => 'resolved' | 'no_pending' | 'mismatch' | 'failed';
    } | undefined)?.resolvePendingQuestion;
    const answerPending = (provider as { answerPendingQuestion?: (s: string, a: string) => boolean } | undefined)?.answerPendingQuestion;

    const hasAuthorityEntry = Boolean(
      authority.sharedActor
      || authority.sharedMachineAuthority
      || authority.ownerMachineAuthority
      || authority.authorityIssueSeq !== undefined,
    );
    const originEntry = hasAuthorityEntry
      ? {
          ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
          ...authority.liveCommandAuthorities(),
        }
      : null;

    type InPlaceBindingHandle = { commit: () => void; rollback: () => void };
    const bindingRef: { current: InPlaceBindingHandle | null } = { current: null };
    let recordedViaFallback = false;
    const bindBeforeProviderSubmit = (): boolean => {
      if (!originEntry) return !isParticipant;
      if (!runtime) return !isParticipant;
      if (typeof runtime.beginInPlaceAnswerOrigin === 'function') {
        bindingRef.current = runtime.beginInPlaceAnswerOrigin(originEntry);
        if (!bindingRef.current) return !isParticipant;
        return true;
      }
      if (typeof runtime.recordInPlaceAnswerOrigin === 'function') {
        runtime.recordInPlaceAnswerOrigin(originEntry);
        recordedViaFallback = true;
        return true;
      }
      return !isParticipant;
    };

    let lateResolvedOnce = false;
    let syncNonRetryableFailure = false;
    let answeredInPlace = false;
    if (typeof resolvePendingAsync === 'function') {
      if (isParticipant && !runtime) return 'delivery_failed';
      const resolvedStatus = await resolvePendingAsync.call(provider, sessionName, answer, toolUseId, {
        onBeforeSubmit: bindBeforeProviderSubmit,
        onSyncNonRetryableFailure: () => {
          syncNonRetryableFailure = true;
        },
        onLateSettled: (outcome, meta) => {
          if (!commandId) return;
          if (outcome === 'failed') {
            const retryable = meta?.retryable !== false;
            if (retryable && ledgerQuestionId) {
              askAnswerLedger.releaseQuestionClaim(sessionName, ledgerQuestionId, commandId);
            }
            if (fingerprint) {
              askAnswerLedger.updateSettledOutcomeIfMatches(
                commandId,
                fingerprint,
                { status: 'error', error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED },
                { preserveClaim: !retryable },
              );
            }
            return;
          }
          if (outcome === 'resolved' && !lateResolvedOnce) {
            lateResolvedOnce = true;
            if (
              fingerprint
              && askAnswerLedger.updateSettledOutcomeIfMatches(
                commandId,
                fingerprint,
                {
                  status: 'accepted',
                  extras: {
                    delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
                    ...(toolUseId ? { askToolUseId: toolUseId } : {}),
                    ...(eventId ? { askQuestionEventId: eventId } : {}),
                  },
                },
              )
            ) {
              emitTransportUserMessageEvent(sessionName, answer, echoExtra);
            }
          }
        },
      });
      if (resolvedStatus === 'mismatch') {
        bindingRef.current?.rollback();
        return 'question_mismatch';
      }
      if (resolvedStatus === 'unconfirmed') {
        // Provider reply was already dispatched and timed out or failed ambiguously; keep bound authority on the original turn.
        bindingRef.current?.commit();
        return 'delivery_unconfirmed';
      }
      if (resolvedStatus === 'failed') {
        bindingRef.current?.rollback();
        return syncNonRetryableFailure ? 'delivery_failed_closed' : 'delivery_failed';
      }
      if (resolvedStatus === 'no_pending') {
        bindingRef.current?.rollback();
      }
      answeredInPlace = resolvedStatus === 'resolved';
    } else if (typeof resolvePending === 'function') {
      if (isParticipant && !runtime) return 'delivery_failed';
      const resolvedStatus = resolvePending.call(provider, sessionName, answer, toolUseId, {
        onBeforeSubmit: originEntry ? bindBeforeProviderSubmit : undefined,
      });
      if (resolvedStatus !== 'resolved') {
        bindingRef.current?.rollback();
      }
      if (resolvedStatus === 'mismatch') return 'question_mismatch';
      if (resolvedStatus === 'failed') return 'delivery_failed';
      answeredInPlace = resolvedStatus === 'resolved';
    } else if (typeof answerPending === 'function') {
      if (isParticipant && !runtime) return 'delivery_failed';
      answeredInPlace = answerPending.call(provider, sessionName, answer) === true;
      if (answeredInPlace && originEntry && !bindBeforeProviderSubmit()) {
        return 'delivery_failed';
      }
    }

    if (answeredInPlace) {
      transportRelay.markBlockingAskQuestionAnswered?.(sessionName, toolUseId);
      bindingRef.current?.commit();
      if (!bindingRef.current && !recordedViaFallback && runtime && typeof runtime.recordInPlaceAnswerOrigin === 'function' && originEntry) {
        runtime.recordInPlaceAnswerOrigin(originEntry);
      }
      // Resolved in place: the model continues in the SAME turn without a new
      // user send, so handleSend's echo never fires. Emit the chosen answer as a
      // user.message ourselves so the chat visibly records what the user picked
      // (confirming the answer was received) and persists it across a refresh.
      emitTransportUserMessageEvent(sessionName, answer, echoExtra);
      (getTransportRuntime(sessionName) as { resumeDeferredAppendsAfterAskAnswer?: (toolUseId?: string) => void } | undefined)
        ?.resumeDeferredAppendsAfterAskAnswer?.(toolUseId);
      return ASK_ANSWER_DELIVERY.IN_PLACE;
    }
    if (runtime?.providerSessionId) {
      // If the provider cannot resolve the question in place, this answer is
      // still semantically tied to the currently visible dialog. Do not append
      // it behind unrelated pending user messages: put it at the front of the
      // transport queue so it is the next provider-visible turn. This fixes
      // the askquestion failure mode where a queued backlog caused the chosen
      // option to arrive too late and the dialog reported "no answer".
      const sendMetadata = (authority.sharedActor || authority.sharedMachineAuthority || authority.ownerMachineAuthority || authority.authorityIssueSeq !== undefined)
        ? {
            ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
            ...authority.liveCommandAuthorities(),
          }
        : undefined;
      const result = runtime.send(answer, undefined, undefined, undefined, {
        ...(sendMetadata ?? {}),
        queuePlacement: 'front',
        askAnswer: true,
        ...(toolUseId ? { askToolUseId: toolUseId } : {}),
        ...(eventId ? { askQuestionEventId: eventId } : {}),
        ...(commandId ? { askAnswerCommandId: commandId } : {}),
      });
      if (result === 'sent') {
        transportRelay.markBlockingAskQuestionAnswered?.(sessionName, toolUseId);
        emitTransportUserMessageEvent(sessionName, answer, echoExtra);
        (getTransportRuntime(sessionName) as { resumeDeferredAppendsAfterAskAnswer?: (toolUseId?: string) => void } | undefined)
          ?.resumeDeferredAppendsAfterAskAnswer?.(toolUseId);
        return ASK_ANSWER_DELIVERY.SENT;
      }
      transportRelay.markBlockingAskQuestionAnswered?.(sessionName, toolUseId);
      // DEADLOCK BREAK. `queuePlacement: 'front'` only wins against other
      // QUEUED messages — it still waits for the active turn to settle. But
      // the active turn is usually the very turn that is paused ON this
      // question, so it can only settle once the answer arrives: the answer
      // waits for the turn, the turn waits for the answer, and the user sees
      // "answered, nothing happened". Providers without
      // `answerPendingQuestion` (everything except claude-code-sdk today)
      // hit this on every dialog.
      //
      // A dialog answer is a control response, not an ordinary queued send
      // (see CLAUDE.md: approval/feedback responses must use the priority
      // path and must not be blocked by the ordinary send queue). `cancel()`
      // is exactly that priority path: it cuts in line, settles the active
      // turn LOCALLY without waiting on the provider, keeps queued messages
      // intact, and then drains — so our front entry becomes the next turn
      // immediately. This is the "force-interrupt that re-steers the model"
      // the branch above always intended.
      //
      // The drain emits the visible `user.message` for the queued entry, so
      // do NOT emit it here as well or the answer renders twice.
      timelineEmitter.emit(
        sessionName,
        'session.state',
        buildTransportQueueSessionStatePayload(sessionName, 'queued', 'command_handler_ask_answer'),
        { source: 'daemon', confidence: 'high' },
      );
      try {
        await runtime.cancel();
      } catch (err) {
        logger.warn(
          { err, sessionName },
          'ask.answer: force-interrupt of the paused turn failed; answer stays queued at the front',
        );
      }
      return ASK_ANSWER_DELIVERY.QUEUED;
    }
    // Timed out / already self-continued and no live runtime snapshot is
    // available: fall back to the ordinary transport-aware send path.
    transportRelay.markBlockingAskQuestionAnswered?.(sessionName, toolUseId);
    await handleSend({
      sessionName,
      text: answer,
      ...(authority.sharedActor ? { sharedActor: authority.sharedActor } : {}),
      ...authority.liveCommandAuthorities(),
    }, serverLink, {
      askAnswer: true,
      ...(toolUseId ? { askToolUseId: toolUseId } : {}),
      ...(eventId ? { askQuestionEventId: eventId } : {}),
      ...(commandId ? { askAnswerCommandId: commandId } : {}),
    });
    return ASK_ANSWER_DELIVERY.SENT;
  }
  if (!record) throw new Error(`ask.answer: session not found: ${sessionName}`);
  if (!answer.trim()) return 'empty';
  // Process/TUI path: ESC to dismiss the dialog, then send the answer text + Enter.
  const processBinding = bindProcessSharedMachineCommand(
    sessionName,
    record,
    authority.liveAuthorityCmd(),
    undefined,
    authority.authorityIssueSeq,
  );
  try {
    await sendKey(sessionName, 'Escape');
    // Escape has physically interrupted the terminal dialog; clear the live
    // process binding immediately so a later sendKeys failure cannot allow a
    // duplicate Escape on a subsequent cancel.
    if (ledgerQuestionId) {
      askAnswerLedger.clearProcessInterruptibleQuestion(sessionName, ledgerQuestionId);
    }
    await new Promise<void>((r) => setTimeout(r, 150));
    await sendKeys(sessionName, answer, resolveProcessSendOptions(sessionName, record.agentType));
    processBinding.typed();
    emitProcessUserMessageEvent(
      sessionName,
      answer,
      echoExtra,
      commandId ? `process-ask-user:${commandId}` : undefined,
    );
    return ASK_ANSWER_DELIVERY.TERMINAL;
  } finally {
    processBinding.settle();
  }
}

// ── P2P discussion file listing ────────────────────────────────────────────

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function canonicalProjectDir(projectDir: string): Promise<string> {
  try {
    return await fsRealpath(projectDir);
  } catch {
    return nodePath.resolve(projectDir);
  }
}

async function collectKnownProjectDirs(): Promise<Map<string, string>> {
  const dirs = new Map<string, string>();
  for (const session of listSessions()) {
    if (!session.projectDir) continue;
    const canonical = await canonicalProjectDir(session.projectDir);
    dirs.set(canonical, session.projectDir);
  }
  return dirs;
}

async function resolveP2pDiscussionProjectScope(cmd: Record<string, unknown>): Promise<{ projectDir: string; canonicalProjectDir: string } | null> {
  const scope = isPlainRecord(cmd.scope) ? cmd.scope : {};
  const requestedSession = stringField(scope, 'sessionName') ?? stringField(cmd, 'sessionName');
  if (requestedSession) {
    const session = getSession(requestedSession);
    if (!session?.projectDir) return null;
    return {
      projectDir: session.projectDir,
      canonicalProjectDir: await canonicalProjectDir(session.projectDir),
    };
  }

  const requestedProjectDir = stringField(scope, 'projectDir')
    ?? stringField(scope, 'cwd')
    ?? stringField(cmd, 'projectDir')
    ?? stringField(cmd, 'cwd');
  const knownProjectDirs = await collectKnownProjectDirs();
  if (requestedProjectDir) {
    const requestedCanonical = await canonicalProjectDir(requestedProjectDir);
    const known = knownProjectDirs.get(requestedCanonical);
    return known
      ? { projectDir: known, canonicalProjectDir: requestedCanonical }
      : null;
  }

  if (knownProjectDirs.size === 1) {
    const [canonical, projectDir] = [...knownProjectDirs.entries()][0]!;
    return { projectDir, canonicalProjectDir: canonical };
  }

  return null;
}

function isPathUnderDir(filePath: string, dir: string): boolean {
  const relative = nodePath.relative(dir, nodePath.resolve(filePath));
  return relative === '' || (!!relative && !relative.startsWith('..') && !nodePath.isAbsolute(relative));
}

interface P2pDiscussionHistoryCandidate {
  id: string;
  fileName: string;
  fullPath: string;
  mtime: number;
  projectDir?: string;
}

interface P2pDiscussionHistoryEntry {
  id: string;
  fileName: string;
  path: string;
  preview: string;
  mtime: number;
  projectDir?: string;
}

function isCanonicalDiscussionFileName(entry: string): boolean {
  if (!entry.endsWith('.md')) return false;
  // Keep only canonical discussion documents in the history list.
  // Intermediate hop artifacts and reducer snapshots are implementation
  // details and should not crowd out the main discussion file.
  if (/\.round\d+\.hop\d+\.md$/i.test(entry)) return false;
  if (/\.reducer\.\d+\.md$/i.test(entry)) return false;
  return true;
}

async function readP2pDiscussionPreview(filePath: string, fallback: string): Promise<string> {
  let fh: Awaited<ReturnType<typeof fsOpen>> | null = null;
  try {
    fh = await fsOpen(filePath, 'r');
    const buffer = Buffer.allocUnsafe(P2P_DISCUSSION_PREVIEW_BYTES);
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, 0);
    const snippet = buffer.subarray(0, bytesRead).toString('utf8');
    const reqMatch = snippet.match(/## User Request\s*\n+(.+)/);
    return reqMatch?.[1]?.trim().slice(0, 120) || fallback;
  } catch {
    return fallback;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function listP2pDiscussionCandidatesForProject(
  projectDir: string,
  includeProjectDir: boolean,
): Promise<P2pDiscussionHistoryCandidate[]> {
  const dir = imcSubDir(projectDir, 'discussions');
  let entries: string[];
  try {
    entries = await fsReaddir(dir);
  } catch {
    return [];
  }

  const files = entries.filter(isCanonicalDiscussionFileName);
  const candidates = await mapWithConcurrency(files, P2P_DISCUSSION_FILE_STAT_CONCURRENCY, async (f) => {
    const fullPath = nodePath.join(dir, f);
    try {
      const s = await fsStat(fullPath);
      if (!s.isFile()) return null;
      return {
        id: f.replace(/\.md$/i, ''),
        fileName: f,
        fullPath,
        mtime: s.mtimeMs,
        ...(includeProjectDir ? { projectDir } : {}),
      } satisfies P2pDiscussionHistoryCandidate;
    } catch {
      return null;
    }
  });
  return candidates.filter((entry): entry is P2pDiscussionHistoryCandidate => entry !== null);
}

async function materializeP2pDiscussionHistoryEntry(
  candidate: P2pDiscussionHistoryCandidate,
): Promise<P2pDiscussionHistoryEntry> {
  const preview = await readP2pDiscussionPreview(candidate.fullPath, candidate.fileName);
  return {
    id: candidate.id,
    fileName: candidate.fileName,
    path: candidate.fullPath,
    preview,
    mtime: candidate.mtime,
    ...(candidate.projectDir ? { projectDir: candidate.projectDir } : {}),
  };
}

// Short-TTL result cache + in-flight coalescing for p2p.list_discussions.
// Before this, EVERY poll re-scanned every project's discussions dir and
// re-parsed every candidate file's preview (heavy fs + JSON allocation → a
// top GC-pressure source under load). Web + mobile clients poll this list
// frequently and in reconnect bursts; a 2s cache collapses sequential polls
// and the in-flight map collapses simultaneous ones into a single scan.
interface P2pDiscussionListResult {
  discussions: P2pDiscussionHistoryEntry[];
  aggregated: boolean;
}

async function computeP2pDiscussionList(
  scope: { projectDir: string; canonicalProjectDir: string } | null,
): Promise<P2pDiscussionListResult> {
  // Audit fix (e940d73f-a8e / M7-B) — when the caller cannot supply scope
  // (mobile global view, multi-project daemon's "view discussions" entry
  // without an active session), aggregate discussions across **all** known
  // projects instead of failing closed. Each entry carries `projectDir` so
  // subsequent reads can route back. Single-project daemons still return the
  // same one-project list.
  const projectsToScan: Array<{ projectDir: string }> = [];
  if (scope) {
    projectsToScan.push({ projectDir: scope.projectDir });
  } else {
    const known = await collectKnownProjectDirs();
    for (const projectDir of known.values()) projectsToScan.push({ projectDir });
  }
  const candidateLists = await mapWithConcurrency(projectsToScan, 4, ({ projectDir }) =>
    listP2pDiscussionCandidatesForProject(projectDir, !scope),
  );
  const recentCandidates = candidateLists
    .flat()
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, P2P_DISCUSSION_HISTORY_LIMIT);
  const discussions = await mapWithConcurrency(
    recentCandidates,
    P2P_DISCUSSION_PREVIEW_CONCURRENCY,
    materializeP2pDiscussionHistoryEntry,
  );
  return { discussions, aggregated: !scope };
}

async function getP2pDiscussionList(
  scope: { projectDir: string; canonicalProjectDir: string } | null,
): Promise<P2pDiscussionListResult> {
  const key = scope ? scope.canonicalProjectDir : P2P_DISCUSSION_LIST_GLOBAL_KEY;
  const cached = p2pDiscussionListCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const inflight = p2pDiscussionListInflight.get(key);
  if (inflight) return await inflight;
  const promise = computeP2pDiscussionList(scope)
    .then((value) => {
      p2pDiscussionListCache.set(key, { value, expiresAt: Date.now() + P2P_DISCUSSION_LIST_CACHE_TTL_MS });
      return value;
    })
    .finally(() => {
      p2pDiscussionListInflight.delete(key);
    });
  p2pDiscussionListInflight.set(key, promise);
  return await promise;
}

async function handleP2pListDiscussions(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = cmd.requestId as string | undefined;
  const scope = await resolveP2pDiscussionProjectScope(cmd);
  const { discussions, aggregated } = await getP2pDiscussionList(scope);
  serverLink.send({
    type: P2P_MSG.LIST_DISCUSSIONS_RESPONSE,
    requestId,
    discussions,
    // Surface to the caller that the list was aggregated across projects.
    // Old clients ignore unknown fields.
    ...(aggregated ? { aggregated: true } : {}),
  });
}

async function handleP2pReadDiscussion(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const id = cmd.id as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  if (!id) { serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, requestId, error: 'missing_id' }); return; }
  if (id.includes('/') || id.includes('\\') || id.includes('\0') || id === '.' || id === '..') {
    serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, error: 'invalid_id' });
    return;
  }
  let scope = await resolveP2pDiscussionProjectScope(cmd);
  if (!scope) {
    // Audit fix (e940d73f-a8e / M7-B) — defense-in-depth scope fallback.
    // Multi-project daemons require explicit scope from the UI, but several
    // call sites (mobile push-into discussions, global "view discussions"
    // entry without an active session) did not pass one. Returning
    // `missing_or_invalid_scope` straight to the UI surfaced as
    // "(加载失败)". Before erroring out, try to derive scope from:
    //   1. an active P2P run whose `id`/`discussionId` matches — the run's
    //      `contextFilePath` carries the authoritative project root.
    //   2. otherwise, sweep `collectKnownProjectDirs()` for an
    //      `<id>.md` hit under each project's `imcSubDir(.../discussions)`.
    // The id is a 12-char UUID slice (low collision risk) so a cross-
    // project search is acceptable. Lexical traversal is still guarded by
    // `isPathUnderDir` below so this does NOT widen the safety boundary.
    for (const run of listP2pRuns()) {
      if (run.id !== id && run.discussionId !== id) continue;
      const ctx = run.contextFilePath;
      if (typeof ctx !== 'string' || ctx.length === 0) continue;
      const runDiscussionsDir = nodePath.dirname(ctx);
      // contextFilePath is `<projectDir>/.imc/discussions/<id>.md` so
      // walking up two parents recovers the project root.
      const inferredProjectDir = nodePath.resolve(runDiscussionsDir, '..', '..');
      try {
        const canonical = await canonicalProjectDir(inferredProjectDir);
        scope = { projectDir: inferredProjectDir, canonicalProjectDir: canonical };
        break;
      } catch { /* ignore — fall through to cross-project sweep */ }
    }
    if (!scope) {
      const known = await collectKnownProjectDirs();
      for (const [canonical, projectDir] of known.entries()) {
        const probeDir = nodePath.resolve(imcSubDir(projectDir, 'discussions'));
        const probe = nodePath.join(probeDir, `${id}.md`);
        if (!isPathUnderDir(probe, probeDir)) continue;
        try {
          // `fsStat` throws on ENOENT — successful resolve == file exists.
          await fsStat(probe);
          scope = { projectDir, canonicalProjectDir: canonical };
          break;
        } catch { /* file not in this project, keep sweeping */ }
      }
    }
    if (!scope) {
      serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, error: 'missing_or_invalid_scope' });
      return;
    }
  }
  const discussionsDir = nodePath.resolve(imcSubDir(scope.projectDir, 'discussions'));

  // 1. Check active P2P runs first (in-memory, always fresh)
  for (const run of listP2pRuns()) {
    if (run.id === id || run.discussionId === id) {
      if (!isPathUnderDir(run.contextFilePath, discussionsDir)) continue;
      try {
        const content = await fsReadFileRaw(run.contextFilePath, 'utf8');
        serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, content });
        return;
      } catch { /* file may not exist yet */ }
    }
  }

  const filePath = nodePath.join(discussionsDir, `${id}.md`);
  if (!isPathUnderDir(filePath, discussionsDir)) {
    serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, error: 'invalid_id' });
    return;
  }
  try {
    const content = await fsReadFileRaw(filePath, 'utf8');
    serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, content });
    return;
  } catch { /* not found */ }
  serverLink.send({ type: P2P_MSG.READ_DISCUSSION_RESPONSE, id, requestId, error: 'not_found' });
}

// ── Discussion handlers ────────────────────────────────────────────────────

async function handleDiscussionStart(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const topic = cmd.topic as string | undefined;
  const cwd = cmd.cwd as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const rawParticipants = cmd.participants as Array<Record<string, unknown>> | undefined;
  const shareEnvelope = {
    ...(cmd.sharedActor ? { sharedActor: cmd.sharedActor } : {}),
    ...(cmd.shareScope ? { shareScope: cmd.shareScope } : {}),
  };

  if (!topic || !rawParticipants || rawParticipants.length < 2) {
    logger.warn('discussion.start: missing required fields');
    try { serverLink.send({ type: 'discussion.error', requestId, error: 'missing_fields', ...shareEnvelope }); } catch { /* ignore */ }
    return;
  }

  const { startDiscussion } = await import('./discussion-orchestrator.js');

  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const participants = rawParticipants.map((p) => ({
    agentType: (p.agentType as string) ?? 'claude-code',
    model: p.model as string | undefined,
    roleId: (p.roleId as string) ?? 'custom',
    roleLabel: p.roleLabel as string | undefined,
    rolePrompt: p.rolePrompt as string | undefined,
    sessionName: p.sessionName as string | undefined,
  }));

  try {
    const d = await startDiscussion(
      {
        id,
        serverId: '',
        requestId,
        topic,
        cwd: cwd ?? '',
        participants,
        maxRounds: (cmd.maxRounds as number | undefined) ?? 3,
        verdictIdx: cmd.verdictIdx as number | undefined,
      },
      (msg) => {
        try { serverLink.send({ ...msg, ...shareEnvelope } as Record<string, unknown>); } catch { /* not connected */ }
      },
    );

    try {
      serverLink.send({
        type: 'discussion.started',
        requestId,
        discussionId: d.id,
        topic: d.topic,
        maxRounds: d.maxRounds,
        filePath: d.filePath,
        participants: d.participants.map((p) => ({
          sessionName: p.sessionName,
          roleLabel: p.roleLabel,
          agentType: p.agentType,
          model: p.model,
        })),
        ...shareEnvelope,
      });
    } catch { /* not connected */ }
  } catch (err) {
    logger.error({ err }, 'discussion.start failed');
    const error = err instanceof Error ? err.message : String(err);
    try { serverLink.send({ type: 'discussion.error', requestId, error, ...shareEnvelope }); } catch { /* ignore */ }
  }
}

function handleDiscussionStatus(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const discussionId = cmd.discussionId as string | undefined;
  if (!discussionId) return;

  import('./discussion-orchestrator.js').then(({ getDiscussion }) => {
    const d = getDiscussion(discussionId);
    if (!d) {
      try { serverLink.send({ type: 'discussion.error', discussionId, error: 'not_found' }); } catch { /* ignore */ }
      return;
    }
    try {
      serverLink.send({
        type: 'discussion.update',
        discussionId: d.id,
        state: d.state,
        currentRound: d.currentRound,
        maxRounds: d.maxRounds,
        currentSpeaker: d.participants[d.currentSpeakerIdx]?.roleLabel,
      });
    } catch { /* not connected */ }
  }).catch(() => {});
}

function handleDiscussionList(serverLink: ServerLink): void {
  import('./discussion-orchestrator.js').then(({ listDiscussions }) => {
    try {
      serverLink.send({ type: 'discussion.list', discussions: listDiscussions() });
    } catch { /* not connected */ }
  }).catch(() => {});
}

async function handleDiscussionStop(cmd: Record<string, unknown>): Promise<void> {
  const discussionId = cmd.discussionId as string | undefined;
  if (!discussionId) return;
  const { stopDiscussion } = await import('./discussion-orchestrator.js');
  await stopDiscussion(discussionId).catch((e: unknown) =>
    logger.error({ err: e, discussionId }, 'discussion.stop failed'),
  );
}

/** Compare two imcodes daemon version strings.
 *
 * Returns -1 / 0 / 1 like Array.sort comparators (a<b / equal / a>b).
 *
 * Format we accept: `<num>.<num>.<num>[-<pre>...]` — calver-style with optional
 * dot-separated pre-release suffix. e.g.
 *   `2026.4.1873`              (release)
 *   `2026.4.1924-dev.1906`     (pre-release)
 *
 * Rules:
 *  - Compare the dot-separated release segments numerically, left-to-right.
 *  - If release segments tie, a version WITHOUT a pre-release suffix is
 *    *greater* than one WITH (standard semver convention; pre is a step
 *    *toward* the next release).
 *  - If both have pre-release suffixes, compare those segment-wise; numeric
 *    when both numeric, lexicographic otherwise.
 *
 * This is permissive about junk (non-numeric segments parse as 0) — we only
 * use it to gate downgrade-prevention, never for anything strict.
 */
function compareDaemonVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (v: string): { rel: number[]; pre: string[] | null } => {
    const dash = v.indexOf('-');
    const relStr = dash === -1 ? v : v.slice(0, dash);
    const preStr = dash === -1 ? null : v.slice(dash + 1);
    return {
      rel: relStr.split('.').map((n) => Number.parseInt(n, 10) || 0),
      pre: preStr ? preStr.split('.') : null,
    };
  };
  const A = parse(a);
  const B = parse(b);
  const len = Math.max(A.rel.length, B.rel.length);
  for (let i = 0; i < len; i++) {
    const da = A.rel[i] ?? 0;
    const db = B.rel[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  if (A.pre === null && B.pre === null) return 0;
  if (A.pre === null) return 1; // a stable > b pre
  if (B.pre === null) return -1;
  const plen = Math.max(A.pre.length, B.pre.length);
  for (let i = 0; i < plen; i++) {
    const pa = A.pre[i] ?? '';
    const pb = B.pre[i] ?? '';
    const na = /^\d+$/.test(pa) ? Number.parseInt(pa, 10) : null;
    const nb = /^\d+$/.test(pb) ? Number.parseInt(pb, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/** daemon.upgrade — install latest via npm then restart service via a detached script.
 *
 * Safety rules:
 *  1. Never restart the service from within the daemon process itself (would kill us
 *     before the restart completes). Instead we write a shell script and spawn it
 *     fully detached so it outlives us.
 *  2. The script always restarts the service at the end — even if npm install failed —
 *     so the daemon always comes back up (possibly on the old version).
 *  3. A short sleep before the restart gives the current daemon time to finish
 *     sending any in-flight messages.
 *  4. Never DOWNGRADE: refuse to restart into an older version. The TS-side
 *     check at top blocks pinned-target downgrades; the bash-side check after
 *     `npm install` catches the `targetVersion === 'latest'` case where npm
 *     may resolve to an older release than what's currently installed.
 */
/** Auto-upgrade cooldown: rate-limit server-driven (no-targetVersion)
 *  upgrade commands so a CI-publish flurry doesn't translate to a flurry
 *  of daemon restarts. See handleDaemonUpgrade comment for context.
 *
 *  Pure function (testable). Returns:
 *    onCooldown: true → caller should decline the upgrade
 *    remainingMs: ms until the cooldown elapses (0 when not on cooldown)
 *    lastAt: epoch ms of the last successful upgrade (null if sentinel
 *            missing/unreadable — treated as "never upgraded")
 */
export interface AutoUpgradeCooldownInput {
  /** Caller-specified targetVersion. Empty / 'latest' = auto upgrade. */
  targetVersion: string | undefined;
  /** Now (epoch ms). Defaults to Date.now(); param exists for tests. */
  now?: number;
  /** Cooldown window in ms. */
  cooldownMs: number;
  /** Reads the sentinel file; returns its trimmed text or null on miss. */
  readSentinel: () => string | null;
}
export interface AutoUpgradeCooldownVerdict {
  onCooldown: boolean;
  remainingMs: number;
  lastAt: number | null;
}
export function evaluateAutoUpgradeCooldown(
  input: AutoUpgradeCooldownInput,
): AutoUpgradeCooldownVerdict {
  const { targetVersion, cooldownMs } = input;
  const now = input.now ?? Date.now();
  const isAutoUpgrade = !targetVersion || targetVersion === 'latest' || targetVersion === '';
  if (!isAutoUpgrade) return { onCooldown: false, remainingMs: 0, lastAt: null };
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return { onCooldown: false, remainingMs: 0, lastAt: null };
  let raw: string | null = null;
  try { raw = input.readSentinel(); } catch { /* sentinel unreadable */ }
  if (!raw) return { onCooldown: false, remainingMs: 0, lastAt: null };
  const trimmed = raw.trim();
  // Require a pure epoch-ms integer. `parseInt` silently accepts trailing
  // garbage — e.g. the corrupt "17813679103N" that BSD/macOS `date +%s%3N`
  // writes (no %N support) — and would misread it as a 1970-era timestamp,
  // making the cooldown look long-expired and driving an auto-upgrade thrash
  // loop. Anything that isn't all digits is treated as "no usable sentinel".
  if (!/^\d+$/.test(trimmed)) return { onCooldown: false, remainingMs: 0, lastAt: null };
  const lastAt = parseInt(trimmed, 10);
  if (!Number.isFinite(lastAt)) return { onCooldown: false, remainingMs: 0, lastAt: null };
  const ageMs = now - lastAt;
  // Negative age (clock skew, sentinel from the future) → ignore the
  // sentinel rather than blocking forever. Operator can also delete
  // the file to force-bypass the cooldown.
  if (ageMs < 0) return { onCooldown: false, remainingMs: 0, lastAt };
  if (ageMs >= cooldownMs) return { onCooldown: false, remainingMs: 0, lastAt };
  return { onCooldown: true, remainingMs: cooldownMs - ageMs, lastAt };
}

/** How long the *session-busy* gate reports continuous deferral in logs before
/** Pure decision for the session-busy deferral backstop. Given whether the
 *  session gate is currently blocking and how long it has been blocking,
 *  decide whether to keep blocking and what the next "blocked since" marker
 *  should be. Extracted for deterministic unit testing. */
export function evaluateUpgradeDeferralBackstop(args: {
  blocked: boolean;
  deferredSince: number | null;
  now: number;
  maxDeferMs: number;
}): { proceed: boolean; forced: boolean; nextDeferredSince: number | null; deferredMs: number } {
  const { blocked, deferredSince, now, maxDeferMs } = args;
  if (!blocked) {
    return { proceed: true, forced: false, nextDeferredSince: null, deferredMs: 0 };
  }
  const since = deferredSince ?? now;
  const deferredMs = Math.max(0, now - since);
  // The cap is diagnostic, not a bypass. Keep blocking active work forever
  // until the turn finishes or the user explicitly stops it.
  void maxDeferMs;
  return { proceed: false, forced: false, nextDeferredSince: since, deferredMs };
}

/** Test-only: reset the module-level session-busy deferral tracker. */
export function __resetUpgradeDeferralStateForTests(): void {
  upgradeSessionBusyDeferredSince = null;
}

export interface UpgradeToolchainStatus {
  /** The node binary the upgrade script will use (process.execPath). */
  nodeBin: string;
  /** False when nodeBin no longer exists on disk — e.g. `apt autoremove`
   *  deleted the system Node while the daemon kept running on the now-deleted
   *  inode. Restarting in this state would `exec` a missing binary and kill the
   *  daemon for good, and every `npm install` fails because npm went with it. */
  nodeBinPresent: boolean;
  /** Resolved npm-cli.js path, or null if not found at the standard locations
   *  next to nodeBin. Advisory only (the upgrade script has more strategies,
   *  e.g. `npm prefix -g`), so a null here downgrades to a warning, not abort. */
  npmCli: string | null;
}

/**
 * Pre-flight check for the Node/npm toolchain the auto-upgrade depends on.
 * Pure (all IO injected) so it is unit-testable. Mirrors the npm-cli.js
 * discovery the generated upgrade.sh performs, plus the critical "is the node
 * binary still on disk" check the script cannot meaningfully recover from.
 *
 * The point: an upgrade spawned when the toolchain is broken fails silently in
 * a detached script — the daemon only notices 15 min later via the memory-
 * freeze watchdog, so a box can sit stuck on an old version for hours with no
 * clear signal. Surfacing this up front turns it into an immediate, actionable
 * alert ("reinstall Node").
 */
export function checkUpgradeToolchain(opts: {
  nodeBin: string;
  nodeDir: string;
  join: (...parts: string[]) => string;
  exists: (p: string) => boolean;
  realpath: (p: string) => string | null;
}): UpgradeToolchainStatus {
  const { nodeBin, nodeDir, join, exists, realpath } = opts;
  const nodeBinPresent = exists(nodeBin);

  let npmCli: string | null = null;
  // Strategy A: <nodeDir>/npm symlink → npm-cli.js (covers system / tarball /
  // most managed installs, where npm sits right next to node).
  const npmLink = join(nodeDir, 'npm');
  if (exists(npmLink)) {
    const resolved = realpath(npmLink);
    if (resolved && resolved.endsWith('npm-cli.js') && exists(resolved)) npmCli = resolved;
  }
  // Strategy B: known relative-from-nodeDir layouts (nvm/fnm/volta/system/snap).
  if (!npmCli) {
    const candidates = [
      join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(nodeDir, '..', '..', '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const c of candidates) {
      if (exists(c)) { npmCli = c; break; }
    }
  }

  return { nodeBin, nodeBinPresent, npmCli };
}

/**
 * Resolve which npm registry the daemon's own auto-upgrade should use, so the
 * pre-flight "is latest newer?" probe and the actual `npm install -g` agree on
 * a single source. Previously the probe hard-coded registry.npmjs.org while the
 * install obeyed whatever registry the user's ~/.npmrc named (a mirror, in
 * restricted-network regions) — so in those regions the probe always failed,
 * the anti-downgrade short-circuit never fired, and the probe/install could
 * even resolve different versions.
 *
 * Priority: imcodes' own ~/.imcodes/install.json (written by the installer),
 * then the ambient `npm config get registry` (covers users installed via the
 * legacy script that persisted a mirror to ~/.npmrc), then the official
 * registry. `explicit` is true when the result is NOT the official default —
 * callers then pass `--registry` to npm so resolution is pinned, not ambient.
 */
async function resolveUpgradeRegistry(): Promise<{ base: string; explicit: boolean }> {
  const { readFileSync } = await import('fs');
  const { join } = await import('path');
  const { execFile } = await import('child_process');
  const { resolveImcodesHome } = await import('../util/windows-daemon-lock.js');

  let configRegistry: unknown;
  try {
    const raw = readFileSync(join(resolveImcodesHome(), INSTALLER_CONFIG_BASENAME), 'utf8');
    const parsed = JSON.parse(raw) as InstallerConfig;
    configRegistry = parsed?.npmRegistry;
  } catch { /* no install.json (or unreadable) — fall through to ambient */ }

  let ambientRegistry: unknown;
  if (!normalizeRegistryBase(configRegistry)) {
    ambientRegistry = await new Promise<string | undefined>((resolve) => {
      try {
        const child = execFile('npm', ['config', 'get', 'registry'], { timeout: 5000 }, (err, stdout) => {
          resolve(err ? undefined : String(stdout).trim());
        });
        child.on('error', () => resolve(undefined));
      } catch { resolve(undefined); }
    });
  }

  const base = pickUpgradeRegistry({ configRegistry, ambientRegistry });
  return { base, explicit: base !== INSTALLER_OFFICIAL_NPM_REGISTRY };
}

async function handleDaemonUpgrade(
  targetVersion?: string,
  serverLink?: ServerLink,
  upgradeId?: string,
  registryOverride?: string,
  source: DaemonUpgradeSource = DAEMON_UPGRADE_SOURCE.MANUAL,
  /** Operator-confirmed forced upgrade: skip the busy gates (never the safety pre-flights). */
  force = false,
): Promise<void> {
  const UPGRADE_MEMORY_FREEZE_TTL_MS = 15 * 60 * 1000;

  // ── Opt-out: an operator can disable server-driven automatic upgrades. ────
  // Explicitly confirmed manual upgrades and replay of an existing manual
  // lifecycle remain allowed; only legacy source:auto is gated here.
  const envDisabled = isDaemonAutoUpgradeDisabledByEnv();
  // Read config.yaml synchronously with an inode/stat cache so live
  // `imcodes config auto-upgrade on|off` toggles take effect without restarting
  // the daemon or adding an async hop before the busy gates.
  const configDisabled = isDaemonAutoUpgradeDisabledByConfigSync();
  if (source === DAEMON_UPGRADE_SOURCE.AUTO && (envDisabled || configDisabled)) {
    logger.info(
      { targetVersion, reason: envDisabled ? 'env' : 'config' },
      'daemon.upgrade: auto-upgrade disabled — skipping',
    );
    // Say so explicitly: silence made the server believe the command was
    // accepted and retry on its failure backoff. This reason is not retryable
    // and is not a failure; manual upgrades are unaffected.
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED,
        disabledBy: envDisabled ? 'env' : 'config',
      });
    } catch { /* ignore */ }
    return;
  }

  // A forced (operator-confirmed) upgrade skips ONLY the busy gates below and
  // names what it is about to interrupt. Pre-flights (downgrade guard,
  // registry, toolchain) and the memory freeze still apply.
  // A server-driven upgrade also waits for THIS PROCESS to be settled. The busy gates below read in-memory runtime
  // state, which a process that has just started simply does not have yet (158, 2026-10-07: crash, restart, upgrade
  // 10 s after boot, before the durable queue was rehydrated). Manual and forced upgrades are operator decisions and
  // never consult it. The receipt rides a legacy busy reason so a server that predates the deferral fields still
  // treats it as a retryable gate, never as a failed attempt.
  if (source === DAEMON_UPGRADE_SOURCE.AUTO && !force) {
    const readiness = getUpgradeReadiness();
    if (!readiness.ready) {
      logger.info({
        targetVersion,
        deferral: readiness.deferral,
        retryAfterMs: readiness.retryAfterMs,
        pendingStartupPhases: readiness.pendingPhases,
        uptimeMs: readiness.uptimeMs,
      }, `daemon.upgrade: deferred (${readiness.deferral}) — the daemon has not settled since it started`);
      try {
        serverLink?.send({
          type: DAEMON_MSG.UPGRADE_BLOCKED,
          reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
          [DAEMON_UPGRADE_DEFERRAL_FIELD]: readiness.deferral,
          [DAEMON_UPGRADE_RETRY_AFTER_FIELD]: readiness.retryAfterMs,
          [DAEMON_UPGRADE_PENDING_PHASES_FIELD]: readiness.pendingPhases,
        });
      } catch { /* ignore */ }
      return;
    }
  }

  const activeRuns = force ? [] : getActiveP2pRunsBlockingDaemonUpgrade();
  if (force) {
    const skippedBusy = {
      p2pRunIds: getActiveP2pRunsBlockingDaemonUpgrade().map((run) => run.id),
      activeMasterCompactions: getInflightMasterCompactionCount(),
      activeRemoteDesktop: hasActiveDaemonRemoteDesktopConnections(),
      activeSessions: getActiveSessionsBlockingDaemonUpgrade().map((reason) => reason.name),
    };
    logger.warn({ targetVersion, source, force: true, ...skippedBusy }, 'daemon.upgrade: FORCED by the operator (force=true) — skipping the busy gates; running work will be interrupted');
    upgradeSessionBusyDeferredSince = null;
  }
  if (activeRuns.length > 0) {
    logger.warn({
      targetVersion,
      activeRunIds: activeRuns.map((run) => run.id),
      activeRunStatuses: activeRuns.map((run) => run.status),
    }, 'daemon.upgrade: blocked because P2P runs are active');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.P2P_ACTIVE,
        activeRunIds: activeRuns.map((run) => run.id),
      });
    } catch { /* ignore */ }
    return;
  }

  const activeMasterCompactions = force ? 0 : getInflightMasterCompactionCount();
  if (activeMasterCompactions > 0) {
    logger.warn({ targetVersion, activeMasterCompactions }, 'daemon.upgrade: blocked because master compaction is active');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.MASTER_COMPACTION_ACTIVE,
        activeMasterCompactions,
      });
    } catch { /* ignore */ }
    return;
  }

  if (!force && hasActiveDaemonRemoteDesktopConnections()) {
    logger.warn({ targetVersion }, 'daemon.upgrade: blocked because remote desktop connections are active');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      });
    } catch { /* ignore */ }
    return;
  }

  // Memory compression is derived, recoverable background work backed by
  // durable staged events. It must never veto a daemon upgrade: below we close
  // materialization/compression admission before spawning the upgrade, and a
  // restart can safely resume unfinished targets from the store. In
  // particular, a slow SDK compression backend must not pin the daemon on an
  // old version indefinitely.

  // Cover BOTH transport-runtime sessions (claude-code-sdk, codex-sdk,
  // copilot-sdk, cursor-headless, openclaw, qwen) and process-runtime
  // sessions (claude-code, codex, opencode, gemini, shell). Pre-fix this
  // gate only checked transport runtimes, so a `claude-code` CLI in tmux
  // mid-turn would silently get killed by self-upgrade restart, throwing
  // away the in-flight generation.
  const activeSessions = force ? [] : getActiveSessionsBlockingDaemonUpgrade();
  const deferralBackstop = evaluateUpgradeDeferralBackstop({
    blocked: activeSessions.length > 0,
    deferredSince: upgradeSessionBusyDeferredSince,
    now: Date.now(),
    maxDeferMs: MAX_UPGRADE_DEFER_MS,
  });
  upgradeSessionBusyDeferredSince = deferralBackstop.nextDeferredSince;
  if (activeSessions.length > 0 && !deferralBackstop.proceed) {
    logger.warn({
      targetVersion,
      blockedSessions: activeSessions,
      deferredMs: deferralBackstop.deferredMs,
      maxDeferMs: MAX_UPGRADE_DEFER_MS,
    }, 'daemon.upgrade: blocked because sessions have active turns');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: activeSessions.every((reason) => reason.runtimeType === 'transport') ? DAEMON_UPGRADE_BLOCK_REASON.TRANSPORT_BUSY : DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
        activeSessionNames: activeSessions.map((reason) => reason.name),
        blockedSessions: activeSessions,
      });
    } catch { /* ignore */ }
    return;
  }

  // ── Auto-upgrade cooldown (LAST gate before upgrading) ────────────────────
  // Server pushes `daemon.upgrade` whenever it sees a new dev tag on the npm
  // registry. With CI publishing every ~5 min during active dev work, daemons
  // restarting on every tag = repeated ~7 s offline windows, perceived as
  // "always offline". Bypassed when the operator names a specific
  // targetVersion. Sentinel: ~/.imcodes/last-upgrade-at, updated by upgrade.sh.
  // Checked AFTER the active-work gates above: those are more important and
  // must report their specific block reason rather than being preempted by a
  // recent-upgrade cooldown.
  try {
    const { join: _join } = await import('path');
    const { readFileSync: _readFile } = await import('fs');
    const sentinelPath = _join(imcodesStateDir(), 'last-upgrade-at');
    const verdict = evaluateAutoUpgradeCooldown({
      targetVersion,
      cooldownMs: parseInt(
        process.env.IMCODES_UPGRADE_COOLDOWN_MS ?? String(10 * 60 * 1000),
        10,
      ),
      readSentinel: () => {
        try { return _readFile(sentinelPath, 'utf8'); } catch { return null; }
      },
    });
    if (verdict.onCooldown) {
      logger.info({
        targetVersion,
        lastUpgradeAt: verdict.lastAt,
        cooldownRemainingMs: verdict.remainingMs,
      }, 'daemon.upgrade: auto-upgrade declined (cooldown active)');
      try {
        serverLink?.send({
          type: DAEMON_MSG.UPGRADE_BLOCKED,
          reason: DAEMON_UPGRADE_BLOCK_REASON.COOLDOWN_ACTIVE,
          cooldownRemainingMs: verdict.remainingMs,
          lastUpgradeAt: verdict.lastAt,
        });
      } catch { /* ignore */ }
      return;
    }
  } catch { /* defensive — never block the upgrade on a sentinel read error */ }

  const { spawn } = await import('child_process');
  const { writeFileSync, readFileSync, mkdtempSync, existsSync } = await import('fs');
  const { join, dirname } = await import('path');
  const { tmpdir, homedir } = await import('os');

  const { DAEMON_VERSION } = await import('../util/version.js');
  if (targetVersion && DAEMON_VERSION === targetVersion) {
    logger.info({ daemonVersion: DAEMON_VERSION, targetVersion }, 'daemon.upgrade: already at target version, skipping');
    return;
  }
  // Don't downgrade: if a specific targetVersion is named and our running
  // daemon is already at or newer than it, skip. Without this, a server that
  // pushes `latest` (or an older pinned version) can repeatedly clobber a
  // newer dev/local build the operator has installed.
  if (targetVersion && targetVersion !== 'latest' && compareDaemonVersions(DAEMON_VERSION, targetVersion) >= 0) {
    logger.info({ daemonVersion: DAEMON_VERSION, targetVersion },
      'daemon.upgrade: installed version is at or newer than target, refusing to downgrade');
    return;
  }

  const {
    canMigrateLegacyCliToUserRuntime,
    inspectDaemonRuntimeMode,
    resolveLegacyNpmCliFallback,
    upgradeBundledDaemonRuntime,
  } = await import('./daemon-runtime-upgrade.js');
  const runtimeMode = inspectDaemonRuntimeMode({ entryScriptPath: process.argv[1] });
  if (runtimeMode.mode === 'dev_exempt') {
    logger.warn({ devCheckoutPath: runtimeMode.devCheckoutPath },
      'daemon.upgrade: refusing auto-upgrade for development checkout/symlink (dev_symlink_exempt)');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: 'dev_symlink_exempt',
        detail: runtimeMode.devCheckoutPath ?? '',
      });
    } catch { /* ignore */ }
    return;
  }

  const normalizedRegistryOverride = normalizeRegistryBase(registryOverride);
  const upgradeRegistry = normalizedRegistryOverride
    ? { base: normalizedRegistryOverride, explicit: normalizedRegistryOverride !== INSTALLER_OFFICIAL_NPM_REGISTRY }
    : await resolveUpgradeRegistry();

  const {
    resolveAndDownloadDaemonR2Tarball,
    resolveDaemonR2LatestVersion,
  } = await import('../util/daemon-r2-tarball.js');

  const shouldAbortForRegistryLatest = async (): Promise<boolean> => {
    if (targetVersion && targetVersion !== 'latest') return false;
    try {
      const r2Latest = await resolveDaemonR2LatestVersion({
        targetVersion,
        currentVersion: DAEMON_VERSION,
      });
      if (r2Latest.ok) {
        if (compareDaemonVersions(DAEMON_VERSION, r2Latest.version) >= 0) {
          logger.info({ daemonVersion: DAEMON_VERSION, r2Latest: r2Latest.version, channel: r2Latest.channel },
            'daemon.upgrade: R2 latest is not newer than current, refusing to downgrade');
          return true;
        }
        return false;
      }
      logger.debug({ reason: r2Latest.reason }, 'daemon.upgrade: R2 latest probe unavailable, falling back to npm registry');
    } catch (e) {
      logger.debug({ err: e }, 'daemon.upgrade: R2 latest probe error, falling back to npm registry');
    }
    try {
      const res = await fetch(`${upgradeRegistry.base}imcodes/latest`, {
        headers: { accept: 'application/json' },
        // 5 s — registry should be fast; if it's not we'd rather skip the
        // probe and fall through than block the daemon for long.
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const json = await res.json() as { version?: string };
        const registryLatest = typeof json.version === 'string' ? json.version : null;
        if (registryLatest && compareDaemonVersions(DAEMON_VERSION, registryLatest) >= 0) {
          logger.info({ daemonVersion: DAEMON_VERSION, registryLatest },
            'daemon.upgrade: registry "latest" is not newer than current, refusing to downgrade');
          return true;
        }
      } else {
        logger.warn({ status: res.status }, 'daemon.upgrade: registry probe returned non-2xx, proceeding without pre-flight');
      }
    } catch (e) {
      logger.warn({ err: e }, 'daemon.upgrade: registry probe failed, proceeding without pre-flight');
    }
    return false;
  };

  // Registry pre-flight runs only on the legacy npm CLI upgrade path (below),
  // so bundled upgrades and legacy_npm_cli_missing migrations compare against
  // the published daemon-runtime artifact instead of an unrelated npm query.

  // ── Toolchain pre-flight (non-Windows; Windows has its own runner) ─────────
  // Before spawning a detached upgrade script that would otherwise fail
  // silently, verify the Node/npm toolchain is intact. The unambiguous, fatal
  // case is a deleted node binary (e.g. `apt autoremove` pulled nodejs while
  // the daemon ran on the now-deleted inode): restarting would `exec` a missing
  // binary and kill the daemon permanently, and every `npm install` fails.
  // Abort loudly and keep the current version running instead. A missing
  // npm-cli.js alone is only a warning — the script has more discovery
  // strategies (`npm prefix -g`, PATH) that this static check doesn't run.
  if (process.platform !== 'win32') {
    const { existsSync: _existsSync, realpathSync: _realpathSync } = await import('fs');
    const { dirname: _dirname, join: _join } = await import('path');
    const nodeBin = process.execPath;
    const toolchain = checkUpgradeToolchain({
      nodeBin,
      nodeDir: _dirname(nodeBin),
      join: _join,
      exists: (p) => { try { return _existsSync(p); } catch { return false; } },
      realpath: (p) => { try { return _realpathSync(p); } catch { return null; } },
    });
    if (!toolchain.nodeBinPresent) {
      logger.error({
        targetVersion,
        nodeBin: toolchain.nodeBin,
        npmCli: toolchain.npmCli,
      }, 'daemon.upgrade: ABORTING — the Node binary no longer exists on disk (toolchain deleted, e.g. apt autoremove). Restarting would kill the daemon and npm is gone, so auto-upgrade is impossible until Node is reinstalled. Keeping the current version running.');
      try {
        serverLink?.send({
          type: DAEMON_MSG.UPGRADE_BLOCKED,
          reason: DAEMON_UPGRADE_BLOCK_REASON.TOOLCHAIN_UNAVAILABLE,
          nodeBinPresent: false,
          npmAvailable: toolchain.npmCli !== null,
        });
      } catch { /* ignore */ }
      return;
    }
    if (toolchain.npmCli === null) {
      logger.warn({
        targetVersion,
        nodeBin: toolchain.nodeBin,
      }, 'daemon.upgrade: npm-cli.js not found next to the node binary; the upgrade script will fall back to `npm prefix -g` / PATH but the install may fail');
    }
  }

  // ── Native transport quiesce (BOTH platforms, before any spawn/install) ───
  // The detached upgrade replaces the global package — and therefore
  // node_datachannel.node — IN PLACE while this process still has the addon
  // mapped. The daemon then restarts and its shutdown finally runs the
  // direct-transfer cleanup, by which point the pages behind that live mapping
  // belong to a different file. Both production crashes were SIGBUS at the same
  // relative offset, addr2line landing in rtc::Description::Media::RtpMap.
  //
  // So the addon must be drained and cleaned up while its file is still the
  // original one, and the acknowledgement must be awaited — not slept on —
  // before anything is spawned or installed. A refused or timed-out quiesce
  // means peers may still be live, so nothing is spawned and no package is
  // touched: the daemon keeps running and direct transfer degrades to relay.
  //
  // Deliberately NOT released on abort, unlike the memory freeze below: a
  // native runtime cannot be un-cleaned, so the safe direction is to stay
  // degraded until the next restart rather than re-enter a replaced mapping.
  let upgradeScriptSpawned = false;
  let upgradeHandoffUncertain = false;
  let upgradeRdCommitFenceRelease: (() => void) | null = null;
  const releaseUpgradeRdCommitFence = (): void => {
    upgradeRdCommitFenceRelease?.();
    upgradeRdCommitFenceRelease = null;
  };
  const detachAttemptLifecycle = (): { complete: () => void; isCompleted: () => boolean } => {
    const handoffFenceRelease = upgradeRdCommitFenceRelease;
    upgradeRdCommitFenceRelease = null;
    let completed = false;
    return {
      complete: () => {
        if (completed) return;
        completed = true;
        handoffFenceRelease?.();
        releaseUpgradeMemoryFreeze();
      },
      isCompleted: () => completed,
    };
  };
  const TERMINAL_NO_RESTART_OUTCOMES = new Set(['failed', 'rolled_back', 'refused', 'noop', 'skipped']);
  const readTerminalUpgradeOutcome = (resultFile: string): string | null => {
    try {
      const raw = readFileSync(resultFile, 'utf8').trim();
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as { status?: unknown };
        return typeof parsed.status === 'string' && TERMINAL_NO_RESTART_OUTCOMES.has(parsed.status)
          ? parsed.status
          : null;
      }
      return TERMINAL_NO_RESTART_OUTCOMES.has(raw) ? raw : null;
    } catch {
      return null;
    }
  };
  const watchTerminalUpgradeResultFile = (
    resultFile: string,
    lifecycle: { complete: () => void; isCompleted: () => boolean },
  ): void => {
    // Decoupled from UPGRADE_MEMORY_FREEZE_TTL_MS: Windows dual-attempt installs
    // can exceed 15 minutes before finally writing upgrade-result.json.
    const backoffMs = [100, 200, 500, 1000, 2000, 5000, 10_000, 30_000];
    let step = 0;
    const poll = () => {
      if (lifecycle.isCompleted()) return;
      if (readTerminalUpgradeOutcome(resultFile) !== null) {
        lifecycle.complete();
        return;
      }
      const delay = backoffMs[Math.min(step, backoffMs.length - 1)]!;
      step += 1;
      const timer = setTimeout(poll, delay);
      timer.unref?.();
    };
    const timer = setTimeout(poll, backoffMs[0]!);
    timer.unref?.();
  };
  const acquireUpgradeCommitPoint = async (): Promise<
    | { ok: true }
    | { ok: false; reason: string; detail?: string; activeMasterCompactions?: number }
  > => {
    if (!force) {
      const release = tryAcquireDaemonRemoteDesktopUpgradeCommitFence();
      if (!release) {
        return { ok: false, reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY };
      }
      upgradeRdCommitFenceRelease = release;
    }
    const postFreezeMasterCompactions = force ? 0 : getInflightMasterCompactionCount();
    if (postFreezeMasterCompactions > 0) {
      releaseUpgradeRdCommitFence();
      return {
        ok: false,
        reason: DAEMON_UPGRADE_BLOCK_REASON.MASTER_COMPACTION_ACTIVE,
        activeMasterCompactions: postFreezeMasterCompactions,
      };
    }
    const nativeQuiesce = await quiesceDirectFileTransferNative();
    if (!nativeQuiesce.ok) {
      // Do NOT reopen native admission on quiesce failure (existing safety rule),
      // but release the RD commit fence because no upgrade will spawn.
      releaseUpgradeRdCommitFence();
      return {
        ok: false,
        reason: 'native_quiesce_failed',
        detail: nativeQuiesce.reason ?? 'quiesce_refused',
      };
    }
    if (!force && hasActiveDaemonRemoteDesktopConnections()) {
      releaseUpgradeRdCommitFence();
      return { ok: false, reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY };
    }
    return { ok: true };
  };
  const releaseUpgradeMemoryFreeze = (() => {
    closeLiveContextMaterializationAdmission('upgrade-pending');
    stopAcceptingCompression('upgrade-pending');
    stopAcceptingMasterCompactions('upgrade-pending');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      resumeAcceptingMasterCompactions();
      resumeAcceptingCompression();
      reopenLiveContextMaterializationAdmission();
    };
  })();
  const scheduleUpgradeMemoryFreezeRelease = () => {
    const timer = setTimeout(() => {
      logger.warn({ targetVersion }, 'daemon.upgrade: releasing memory freeze after watchdog timeout');
      releaseUpgradeMemoryFreeze();
    }, UPGRADE_MEMORY_FREEZE_TTL_MS);
    timer.unref?.();
  };
  // Announce "upgrading" to the server (→ browsers) the moment the detached
  // upgrade script is spawned, before this process is killed & restarted, so the
  // UI shows an "upgrading…" badge next to the daemon version instead of a bare
  // disconnect. Best-effort: the WS may be mid-teardown. The browser clears this
  // state on the next reconnect (new version) or a safety timeout.
  const announceUpgrading = () => {
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADING,
        targetVersion: targetVersion ?? 'latest',
        fromVersion: DAEMON_VERSION,
      });
    } catch { /* best-effort — the socket may already be closing */ }
  };

  try {
  let legacyFallbackNodeBin: string | undefined;
  let legacyFallbackPrefix: string | undefined;
  const runBundledUpgradeAttempt = (allowLegacyMigrationToUserRuntime: boolean) =>
    upgradeBundledDaemonRuntime({
      currentVersion: DAEMON_VERSION,
      targetVersion,
      entryScriptPath: process.argv[1],
      allowLegacyCliFallback: true,
      ...(allowLegacyMigrationToUserRuntime ? { allowLegacyMigrationToUserRuntime: true } : {}),
      detachedHandoff: true,
      wasRunning: true,
      ...(force ? {} : { canHandoff: () => !hasActiveDaemonRemoteDesktopConnections() }),
      beforeDetachedHandoff: async () => {
        const commit = await acquireUpgradeCommitPoint();
        if (!commit.ok) {
          return { ok: false, reason: commit.reason, detail: commit.detail };
        }
        return { ok: true };
      },
      onDetachedHandoffAborted: () => {
        releaseUpgradeRdCommitFence();
      },
    });
  const handleBundledUpgradeOutcome = (
    result: Awaited<ReturnType<typeof upgradeBundledDaemonRuntime>>,
  ): boolean => {
    if (result.status === 'upgraded' || result.status === 'handoff_uncertain') {
      if (result.status === 'handoff_uncertain') {
        upgradeHandoffUncertain = true;
        logger.warn({
          targetVersion: result.targetVersion,
          runtimeRoot: result.runtimeRoot,
          writableRootKind: result.writableRootKind,
          scriptDir: result.detachedScriptDir,
          handoffState: result.handoffState,
          dispatchStage: result.dispatchStage,
          errorCode: result.errorCode,
          runnerId: result.runnerId,
        }, result.message);
      } else {
        logger.info({
          targetVersion: result.targetVersion,
          runtimeRoot: result.runtimeRoot,
          writableRootKind: result.writableRootKind,
          scriptDir: result.detachedScriptDir,
        }, 'daemon.upgrade: bundled daemon-runtime detached switch runner spawned');
      }
      const attemptLifecycle = detachAttemptLifecycle();
      const resultFile = result.status === 'handoff_uncertain'
        ? join(result.detachedScriptDir, 'switch-result.json')
        : (result.detachedResultFile ?? (result.detachedScriptDir
          ? join(result.detachedScriptDir, 'switch-result.json')
          : undefined));
      if (resultFile) {
        watchTerminalUpgradeResultFile(resultFile, attemptLifecycle);
      }
      upgradeScriptSpawned = true;
      announceUpgrading();
      scheduleUpgradeMemoryFreezeRelease();
      return true;
    }
    if (result.status === 'up_to_date') {
      logger.info({ daemonVersion: DAEMON_VERSION }, 'daemon.upgrade: bundled daemon-runtime already up to date');
      return true;
    }
    if (result.status === 'blocked' || result.status === 'rolled_back') {
      logger.warn({ bundledResult: result }, 'daemon.upgrade: bundled daemon-runtime upgrade stopped cleanly');
      if (result.status === 'blocked') {
        try {
          serverLink?.send({
            type: DAEMON_MSG.UPGRADE_BLOCKED,
            reason: result.reason,
            detail: result.message,
          });
        } catch { /* ignore */ }
      }
      return true;
    }
    return false;
  };
  const sendUpgradeBlockedFallback = (
    fallback: Exclude<ReturnType<typeof resolveLegacyNpmCliFallback>, { eligible: true }>,
    detail: string,
  ): void => {
    logger.warn({ fallback, detail },
      'daemon.upgrade: bundled feed unavailable and no writable legacy npm CLI fallback; blocking cleanly');
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: fallback.reason,
        detail,
      });
    } catch { /* ignore */ }
  };

  if (runtimeMode.mode === 'bundled' || runtimeMode.mode === 'legacy_cli') {
    let bundledResult: Awaited<ReturnType<typeof upgradeBundledDaemonRuntime>>;
    try {
      bundledResult = runtimeMode.mode === 'bundled'
        ? await runBundledUpgradeAttempt(false)
        : { status: 'fallback_legacy_cli' as const, reason: runtimeMode.reason };
      if (bundledResult.status !== 'fallback_legacy_cli') {
        handleBundledUpgradeOutcome(bundledResult);
        return;
      }
    } catch (err) {
      await reportBundledUpgradeException({
        err,
        fromVersion: DAEMON_VERSION,
        targetVersion,
        upgradeId,
        outbox: getDefaultUpgradeBlockedOutbox(),
        send: (message) => serverLink?.trySend?.(message) ?? false,
        context: 'bundled_upgrade',
      });
      return;
    }
    const fallback = resolveLegacyNpmCliFallback({
      platform: process.platform,
      env: process.env,
      execPath: process.execPath,
      entryScriptPath: process.argv[1],
      userHome: homedir(),
      stateDir: imcodesStateDir(),
    });
    if (!fallback.eligible) {
      if (canMigrateLegacyCliToUserRuntime({ bundledReason: bundledResult.reason, fallback })) {
        logger.info({ bundledReason: bundledResult.reason },
          'daemon.upgrade: legacy_npm_cli_missing detected; attempting migration into user daemon-runtime');
        let migrationResult: Awaited<ReturnType<typeof upgradeBundledDaemonRuntime>>;
        try {
          migrationResult = await runBundledUpgradeAttempt(true);
        } catch (err) {
          await reportBundledUpgradeException({
            err,
            fromVersion: DAEMON_VERSION,
            targetVersion,
            upgradeId,
            outbox: getDefaultUpgradeBlockedOutbox(),
            send: (message) => serverLink?.trySend?.(message) ?? false,
            context: 'bundled_upgrade',
          });
          return;
        }
        if (migrationResult.status === 'fallback_legacy_cli') {
          sendUpgradeBlockedFallback(
            fallback,
            `${bundledResult.reason}: ${migrationResult.reason}: ${fallback.message}`,
          );
          return;
        }
        handleBundledUpgradeOutcome(migrationResult);
        return;
      }
      sendUpgradeBlockedFallback(fallback, `${bundledResult.reason}: ${fallback.message}`);
      return;
    }
    if (await shouldAbortForRegistryLatest()) {
      return;
    }
    legacyFallbackNodeBin = fallback.nodeBin;
    legacyFallbackPrefix = fallback.prefixDir;
    logger.warn({ reason: bundledResult.reason, fallbackPrefix: fallback.prefixDir },
      'daemon.upgrade: falling back to legacy CLI upgrade path');
  }
  logger.info('daemon.upgrade: preparing upgrade script');

  const scriptDir = mkdtempSync(join(tmpdir(), 'imcodes-upgrade-'));
  const logFile = join(scriptDir, 'upgrade.log');
  const statusFile = join(scriptDir, 'upgrade-status.json');
  const fallbackPkgSpec = targetVersion ? `imcodes@${targetVersion}` : 'imcodes@latest';
  const r2Tarball = await resolveAndDownloadDaemonR2Tarball({
    targetVersion,
    currentVersion: DAEMON_VERSION,
    destDir: scriptDir,
  });
  const effectivePkgSpec = r2Tarball.ok ? r2Tarball.tarballPath : fallbackPkgSpec;
  if (r2Tarball.ok) {
    logger.info({ channel: r2Tarball.channel, version: r2Tarball.version, tarballPath: r2Tarball.tarballPath },
      'daemon.upgrade: using verified R2 npm tarball (npm fallback ready)');
  } else {
    logger.info({ reason: r2Tarball.reason, fallbackPkgSpec },
      'daemon.upgrade: R2 npm tarball unavailable, falling back to npm registry');
  }
  const finalCommit = await acquireUpgradeCommitPoint();
  if (!finalCommit.ok) {
    logger.warn({ targetVersion, reason: finalCommit.reason }, 'daemon.upgrade: blocked at final commit point');
    try {
      const { rmSync } = await import('fs');
      rmSync(scriptDir, { recursive: true, force: true });
    } catch { /* best-effort staging cleanup */ }
    try {
      serverLink?.send({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: finalCommit.reason,
        ...(finalCommit.detail !== undefined ? { detail: finalCommit.detail } : {}),
        ...(finalCommit.activeMasterCompactions !== undefined
          ? { activeMasterCompactions: finalCommit.activeMasterCompactions }
          : {}),
      });
    } catch { /* ignore */ }
    return;
  }
  // Build the platform-specific restart command.
  // We always restart regardless of whether npm install succeeded, so the daemon
  // is never left permanently dead.
  let restartCmd: string;
  const launchAgentPath = process.platform === 'darwin' ? selectManagedMacosLaunchAgent({ home: homedir(), stateDir: imcodesStateDir() }) ?? null : null;
  if (process.platform === 'linux' || process.platform === 'darwin') {
    restartCmd = buildPosixRestartCommand({ platform: process.platform, home: homedir(), stateDir: imcodesStateDir(), launchAgentPath });
  } else if (process.platform === 'win32') {
    // Windows: the Node.js runner (never a cmd.exe batch: paren-counting, timeout
    // needing stdin, codepage trouble with non-ASCII paths). The launcher is shared
    // with `imcodes upgrade`; it stages the runner with its import closure first,
    // because the in-flight install replaces the package it would otherwise run from.
    let launched: ReturnType<typeof launchWindowsUpgrade>;
    try {
      launched = launchWindowsUpgrade({
        scriptDir,
        logFile,
        pkgSpec: effectivePkgSpec,
        targetVer: targetVersion ?? 'latest',
        // '-' when official/default, so no redundant --registry is added.
        registryArg: upgradeRegistry.explicit ? upgradeRegistry.base : '-',
        // Lets the runner apply the post-install downgrade guard for `latest`.
        currentVer: DAEMON_VERSION,
        ...(r2Tarball.ok ? { fallbackPkgSpec, expectedBytes: r2Tarball.expectedBytes } : {}),
        ...(legacyFallbackPrefix ? { npmPrefix: legacyFallbackPrefix } : {}),
        ...(legacyFallbackNodeBin ? { nodeBin: legacyFallbackNodeBin } : {}),
      });
      logger.info({ log: logFile, runnerCopy: launched.runnerCopy }, 'daemon.upgrade: Windows JS upgrade runner spawned');
    } catch (err) {
      logger.error({ err }, 'daemon.upgrade: failed to stage upgrade runner — cannot proceed');
      return;
    }
    const attemptLifecycle = detachAttemptLifecycle();
    launched.wscriptChild?.on?.('error', () => {
      attemptLifecycle.complete();
    });
    launched.wscriptChild?.on?.('exit', (code, signal) => {
      if ((code !== 0 && code !== null) || signal !== null) {
        attemptLifecycle.complete();
      }
    });
    if (launched.resultFile) {
      watchTerminalUpgradeResultFile(launched.resultFile, attemptLifecycle);
    }
    upgradeScriptSpawned = true;
    announceUpgrading();
    scheduleUpgradeMemoryFreezeRelease();
    return;
  } else {
    logger.warn('daemon.upgrade: unsupported platform, cannot restart service');
    return;
  }

  // Resolve absolute paths to `node` and `npm-cli.js` and bake them into the
  // upgrade script.
  //
  // Why this matters on Linux/macOS:
  //   - `npm` itself is `#!/usr/bin/env node`, which fails when the upgrade
  //     script runs in a non-interactive shell that doesn't have node on PATH
  //     (very common with nvm/fnm/volta — their PATH setup lives in
  //     ~/.bashrc which has the standard `case $- in *i*) ;; *) return;;`
  //     guard, so non-interactive shells exit before nvm.sh is sourced).
  //   - Calling `node` via absolute path AND invoking npm-cli.js directly
  //     bypasses the shebang lookup entirely.
  //   - We also export node's bin dir to PATH so anything *npm* spawns
  //     (post-install scripts, node-gyp, the freshly-installed `imcodes`
  //     binary itself for the version check) can also find node.
  //
  // Layout coverage (all of these put npm-cli.js at the same relative path):
  //   - nvm:    ~/.nvm/versions/node/<ver>/{bin/node, lib/node_modules/npm/bin/npm-cli.js}
  //   - fnm:    ~/.local/share/fnm/node-versions/<ver>/installation/{bin/node, lib/...}
  //   - volta:  ~/.volta/tools/image/node/<ver>/{bin/node, lib/...}
  //   - tarball/system: /usr/{bin/node, lib/node_modules/npm/bin/npm-cli.js}
  //   - homebrew (macOS): /opt/homebrew/Cellar/node/<ver>/{bin/node, lib/...}
  //   - snap:   /snap/node/current/{bin/node, lib/node_modules/...}
  // If none of the candidates exist (extremely unusual), fall back to bare
  // `npm` and rely on PATH — same behavior as before.
  const nodeBin = legacyFallbackNodeBin ?? process.execPath;
  const nodeDir = dirname(nodeBin);
  // Discovery happens INSIDE the bash script at runtime (see the
  // `discover npm-cli.js` block in the script body). The bash script
  // tries multiple strategies in order, with the most reliable first:
  //   1. `npm prefix -g` → derive `<prefix>/lib/node_modules/npm/bin/npm-cli.js`
  //   2. realpath of `<nodeDir>/npm` (handles symlink-based installs)
  //   3. relative candidates for nvm/fnm/volta/system/homebrew/snap layouts
  //   4. Fallback to bare `npm` and let the shebang chain handle it
  // Doing it in the script (vs hardcoded TS-side resolution) means the
  // discovery runs in the actual environment of the upgrade — different
  // user, different npm install method, no problem. Path baked at TS
  // gen-time would lock in the daemon process's view of npm, which can
  // diverge from the user-side installation (e.g. user upgraded node
  // mid-session).

  const pkgSpec = effectivePkgSpec;
  const targetVer = targetVersion ?? 'latest';
  const currentVer = DAEMON_VERSION;
  const oldDaemonPid = process.pid;
  // 24 h cleanup so a failed upgrade leaves debuggable artifacts on disk
  // instead of evaporating in 60 s. Operators running into a stuck daemon
  // can grep `find /tmp -name 'imcodes-upgrade-*' -mmin -1440` after the
  // fact. Successful upgrades still clean up via the same timer; the only
  // observable change is debugability. On Linux the delayed cleanup must run
  // in its own transient user unit; a background `sleep 86400` spawned from
  // imcodes.service stays in the daemon's cgroup and pollutes systemctl status
  // until it exits.
  const CLEANUP_AFTER_SEC = 24 * 60 * 60;
  // Pin the registry for both the visibility precheck and the install so they
  // resolve from the same source as the pre-flight probe above. Empty when the
  // resolved registry is the official default (preserves prior behavior exactly
  // — no --registry flag, npm uses its ambient config).
  const registryArg = upgradeRegistry.explicit ? `--registry ${upgradeRegistry.base}` : '';
  // One install path for the daemon and the CLI: the script (lock, retries, staged
  // install + verify + switch, restart, health check with rollback) is shared.
  const { child } = launchPosixUpgrade({
    scriptDir,
    registryArg,
    pkgSpec,
    targetVer,
    currentVer,
    oldDaemonPid,
    nodeBin,
    nodeDir,
    stateDir: imcodesStateDir(),
    launchAgentPath,
    restartCmd,
    cleanupAfterSec: CLEANUP_AFTER_SEC,
    ...(r2Tarball.ok ? { fallbackPkgSpec, expectedBytes: r2Tarball.expectedBytes } : {}),
    ...(legacyFallbackPrefix ? { npmPrefix: legacyFallbackPrefix } : {}),
  });
  const attemptLifecycle = detachAttemptLifecycle();
  child.on('error', () => {
    attemptLifecycle.complete();
  });
  child.on('exit', (code, signal) => {
    try {
      if (code === POSIX_UPGRADE_INSTALL_FAILURE_EXIT_CODE) {
        let status = null;
        try {
          status = parsePosixUpgradeFailureStatus(readFileSync(statusFile, 'utf8'));
        } catch {
          // The exit code is still authoritative even if the diagnostic marker
          // could not be read (for example, the tmp directory was removed).
        }
        const diagnostic = {
          targetVersion: targetVersion ?? DAEMON_UPGRADE_TARGET_LATEST,
          log: logFile,
          retryReason: status?.retryReason ?? 'unknown',
          exitCode: status?.exitCode ?? code,
          ...(signal ? { signal } : {}),
          ...(status?.attempts !== undefined ? { attempts: status.attempts } : {}),
        };
        warnOncePerHour('daemon.upgrade.install_failed', diagnostic);
        const blockedMessage = {
          type: DAEMON_MSG.UPGRADE_BLOCKED,
          reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
          failureId: randomUUID(),
          ...(upgradeId ? { upgradeId } : {}),
          fromVersion: DAEMON_VERSION,
          ...diagnostic,
          ts: Date.now(),
        } as const;
        void getDefaultUpgradeBlockedOutbox()
          .report(blockedMessage, (message) => serverLink?.trySend?.(message) ?? false)
          .catch((err) => {
            logger.warn({ err, failureId: blockedMessage.failureId }, 'daemon.upgrade: failed to persist install failure');
          });
      }
    } finally {
      attemptLifecycle.complete();
    }
  });
  child.unref();

  logger.info({ log: logFile }, 'daemon.upgrade: upgrade script spawned, will restart in ~3 s');
  upgradeScriptSpawned = true;
  announceUpgrading();
  scheduleUpgradeMemoryFreezeRelease();
  } finally {
    if (!upgradeScriptSpawned) {
      if (!upgradeHandoffUncertain) {
        releaseUpgradeRdCommitFence();
      }
      releaseUpgradeMemoryFreeze();
    }
  }
}

// ── File system browser ────────────────────────────────────────────────────

function isPathAllowed(realPath: string): boolean {
  return isFilePreviewPathAllowed(realPath);
}

function isSameOrInsidePath(root: string, candidate: string): boolean {
  const relative = nodePath.relative(root, candidate);
  return relative === '' || (!!relative && !relative.startsWith('..') && !nodePath.isAbsolute(relative));
}

function extractAttachmentEntrySessionName(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const raw = (entry as { sessionName?: unknown }).sessionName;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Shared file reads are normally confined to the session project root. Chat
 * attachments are the one deliberate exception: uploads live under the
 * daemon-owned ~/.imcodes/uploads directory, outside every project root.
 *
 * Keep the exception capability-based AND session-bound for tab-level shares:
 * non-server shared actors require an explicit same-session `entry.sessionName`
 * binding minted at the authenticated upload entrypoint. Device owners and
 * whole-server share participants have global download/read access to valid
 * registered uploads on that device regardless of `entry.sessionName`.
 */
interface RegisteredUploadTarget {
  realPath: string;
  realUploadRoot: string;
  lexicalUploadRoot: string;
  preview: RegisteredUploadPreview;
}

async function resolveRegisteredUploadReadTarget(
  sessionName: string,
  rawPath: string,
  sharedActor?: unknown,
): Promise<RegisteredUploadTarget | null> {
  if (isNonServerSharedActor(sharedActor) && !sessionName) return null;
  const entry = lookupAttachment(rawPath);
  if (!entry || entry.source !== 'upload' || Date.now() > entry.expiresAt) return null;

  const entrySessionName = extractAttachmentEntrySessionName(entry);
  if (isNonServerSharedActor(sharedActor)) {
    if (!entrySessionName || entrySessionName !== sessionName) return null;
  }

  const uploadRoot = nodePath.resolve(imcodesStateDir(), 'uploads');
  const registeredPath = nodePath.resolve(entry.daemonPath);
  if (!isSafeRelativePathInsideUploadRoot(uploadRoot, registeredPath)) return null;

  try {
    const { stat: linkStats, device, inode } = await lstatWithExactIds(registeredPath);
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) return null;
    const [realRoot, realTarget] = await Promise.all([
      fsRealpath(uploadRoot),
      fsRealpath(registeredPath),
    ]);
    if (!isSafeRelativePathInsideUploadRoot(realRoot, realTarget) || !isPathAllowed(realTarget)) return null;
    return {
      realPath: realTarget,
      realUploadRoot: realRoot,
      lexicalUploadRoot: uploadRoot,
      preview: {
        uploadId: entry.id,
        realPath: realTarget,
        sessionName: entrySessionName || undefined,
        device,
        inode,
        size: linkStats.size,
        mtimeMs: linkStats.mtimeMs,
      },
    };
  } catch {
    return null;
  }
}

async function resolveAuthorizedSessionOutOfRootReadTarget(input: {
  cmd: Record<string, unknown>;
  rawPath: string;
  inProjectError: string;
  isChatFileReference: boolean;
}): Promise<
  | {
      ok: true;
      realPath: string;
      attemptedLocations?: string[];
      matchCount?: number;
      registeredUpload?: boolean;
      registeredUploadPreview?: RegisteredUploadPreview;
      uploadRoot?: string;
      lexicalUploadRoot?: string;
    }
  | { ok: false; error: string; attemptedLocations?: string[] }
> {
  const hasExplicitAllowedRoot = typeof input.cmd.allowedRoot === 'string' && input.cmd.allowedRoot.trim().length > 0;
  if (hasExplicitAllowedRoot) {
    return { ok: false, error: input.inProjectError };
  }
  if (!input.isChatFileReference && input.inProjectError !== FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH) {
    return { ok: false, error: input.inProjectError };
  }
  const sessionName = extractFsCommandSessionName(input.cmd);
  if (!sessionName) {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
  }
  const registeredUpload = await resolveRegisteredUploadReadTarget(
    sessionName,
    input.rawPath,
    input.cmd.sharedActor,
  );
  if (registeredUpload) {
    return {
      ok: true,
      realPath: registeredUpload.realPath,
      matchCount: 1,
      registeredUpload: true,
      registeredUploadPreview: registeredUpload.preview,
      uploadRoot: registeredUpload.realUploadRoot,
      lexicalUploadRoot: registeredUpload.lexicalUploadRoot,
    };
  }
  const published = await resolveAssistantPublishedReadTarget(sessionName, input.rawPath);
  if (!published.granted) {
    return {
      ok: false,
      error: input.isChatFileReference ? FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH : input.inProjectError,
    };
  }
  if (!published.resolution.ok) {
    return input.isChatFileReference
      ? {
          ok: false,
          error: published.resolution.error,
          attemptedLocations: published.resolution.attemptedLocations,
        }
      : { ok: false, error: input.inProjectError };
  }
  const uploadRoot = nodePath.resolve(imcodesStateDir(), 'uploads');
  const registeredPublishedUpload = await resolveRegisteredUploadReadTarget(
    sessionName,
    published.resolution.realPath,
    input.cmd.sharedActor,
  );
  let authorizedUploadRoots: { uploadRoot: string; lexicalUploadRoot: string } | undefined = registeredPublishedUpload
    ? {
        uploadRoot: registeredPublishedUpload.realUploadRoot,
        lexicalUploadRoot: registeredPublishedUpload.lexicalUploadRoot,
      }
    : undefined;
  if (!authorizedUploadRoots) {
    try {
      const [realUploadRoot, realPublished] = await Promise.all([
        fsRealpath(uploadRoot),
        fsRealpath(published.resolution.realPath),
      ]);
      const linkStats = await fsLstat(published.resolution.realPath);
      if (
        !linkStats.isSymbolicLink()
        && linkStats.isFile()
        && isSafeRelativePathInsideUploadRoot(realUploadRoot, realPublished)
      ) {
        authorizedUploadRoots = { uploadRoot: realUploadRoot, lexicalUploadRoot: uploadRoot };
      }
    } catch { /* ignore */ }
  }
  return {
    ok: true,
    realPath: published.resolution.realPath,
    attemptedLocations: published.resolution.attemptedLocations,
    matchCount: published.resolution.matchCount,
    ...(registeredPublishedUpload ? { registeredUploadPreview: registeredPublishedUpload.preview } : {}),
    ...(authorizedUploadRoots ? {
      registeredUpload: true,
      uploadRoot: authorizedUploadRoots.uploadRoot,
      lexicalUploadRoot: authorizedUploadRoots.lexicalUploadRoot,
    } : {}),
  };
}

async function resolveSessionChatFileReference(
  sessionName: string,
  rawPath: string,
): Promise<ChatFileReferenceResolutionResult | null> {
  const session = getSession(sessionName);
  if (!session?.projectDir) return null;
  const projectRoot = listSessions().find((candidate) => (
    candidate.projectName === session.projectName && candidate.role === 'brain' && !!candidate.projectDir
  ))?.projectDir ?? session.projectDir;
  const worktreeRoot = await resolveGitWorktreeRoot(session.projectDir);
  return await resolveChatFileReference({
    reference: rawPath,
    cwd: session.projectDir,
    worktreeRoot,
    projectRoot,
  });
}

/**
 * A shared participant may follow an exact local file path that the assistant
 * explicitly published in that same session. This is a read-only capability,
 * not another root: directory listing/search and every write path continue to
 * use the session project root exclusively.
 */
async function resolveAssistantPublishedReadTarget(sessionName: string, rawPath: string): Promise<
  | { granted: false }
  | { granted: true; resolution: ChatFileReferenceResolutionResult }
> {
  let granted = false;
  try {
    granted = await hasAssistantFileReadGrant(sessionName, rawPath, async () => (
      await withProjectionBusyRetry(() =>
        timelineStore.readByTypesPreferred(sessionName, ['assistant.text'], { limit: 5_000 }),
      )
    ));
  } catch (err) {
    // Projection/history unavailable must fail closed.
    logger.debug({ err, sessionName }, 'Assistant file read grant check degraded closed');
    return { granted: false };
  }
  if (!granted) return { granted: false };

  const resolution = await resolveSessionChatFileReference(sessionName, rawPath);
  if (!resolution) {
    return {
      granted: true,
      resolution: { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, attemptedLocations: [] },
    };
  }
  return {
    granted: true,
    resolution,
  };
}

async function isSensitiveAncestor(targetPath: string): Promise<boolean> {
  let current = nodePath.dirname(targetPath);
  while (current) {
    try {
      const real = await fsRealpath(current);
      return !isPathAllowed(real);
    } catch {
      const parent = nodePath.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return false;
}

/**
 * Resolve an fs.read target for an unconfined caller (device owner or
 * whole-server share participant with no explicit allowedRoot) when a session
 * context was supplied. Resolves in-project and relative chat/file paths
 * against the session root first, while also allowing any non-sensitive local
 * regular file outside projectDir without requiring an assistant grant.
 */
async function resolveUnconfinedSessionReadTarget(input: {
  cmd: Record<string, unknown>;
  sessionRealRoot?: string;
  rawPath: string;
  isChatFileReference: boolean;
}): Promise<
  | {
      ok: true;
      realPath: string;
      attemptedLocations?: string[];
      matchCount?: number;
      registeredUpload?: boolean;
      registeredUploadPreview?: RegisteredUploadPreview;
      uploadRoot?: string;
      lexicalUploadRoot?: string;
    }
  | { ok: false; error: string; attemptedLocations?: string[] }
> {
  const normalizedRef = input.isChatFileReference
    ? (normalizeChatFileReference(input.rawPath) ?? input.rawPath)
    : input.rawPath;
  const expanded = expandFilePreviewPath(normalizedRef);
  const resolved = input.sessionRealRoot
    ? nodePath.resolve(input.sessionRealRoot, expanded)
    : nodePath.resolve(expanded);
  if (!isPathAllowed(resolved)) {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
  }

  const sessionName = extractFsCommandSessionName(input.cmd);
  if (sessionName) {
    const registeredUpload = await resolveRegisteredUploadReadTarget(
      sessionName,
      input.rawPath,
      input.cmd.sharedActor,
    );
    if (registeredUpload) {
      return {
        ok: true,
        realPath: registeredUpload.realPath,
        matchCount: 1,
        registeredUpload: true,
        registeredUploadPreview: registeredUpload.preview,
        uploadRoot: registeredUpload.realUploadRoot,
        lexicalUploadRoot: registeredUpload.lexicalUploadRoot,
      };
    }
  }

  if (input.sessionRealRoot) {
    const inProject = await resolveExistingFsMutationTarget(input.rawPath, input.sessionRealRoot);
    if (inProject.ok) {
      return { ok: true, realPath: inProject.real, matchCount: 1 };
    }
  }

  let attemptedLocations: string[] | undefined;
  if (input.isChatFileReference && sessionName) {
    const chatRef = await resolveSessionChatFileReference(sessionName, input.rawPath);
    if (chatRef) {
      if (chatRef.ok) {
        return {
          ok: true,
          realPath: chatRef.realPath,
          attemptedLocations: chatRef.attemptedLocations,
          matchCount: chatRef.matchCount,
        };
      }
      attemptedLocations = chatRef.attemptedLocations;
    }
  }

  try {
    const real = await fsRealpath(resolved);
    if (!isPathAllowed(real)) {
      return {
        ok: false,
        error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
        ...(attemptedLocations ? { attemptedLocations } : {}),
      };
    }
    return {
      ok: true,
      realPath: real,
      ...(attemptedLocations ? { attemptedLocations } : {}),
      matchCount: 1,
    };
  } catch (err) {
    if (await isSensitiveAncestor(resolved)) {
      return {
        ok: false,
        error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
        ...(attemptedLocations ? { attemptedLocations } : {}),
      };
    }
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
    const isNotFound = code === 'ENOENT' || code === 'ENOTDIR' || (err instanceof Error && err.message.includes('ENOENT'));
    const error = code === 'EACCES' || code === 'EPERM'
      ? FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH
      : isNotFound || !code
        ? FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND
        : FS_GENERIC_ERROR_CODES.INTERNAL_ERROR;
    return {
      ok: false,
      error,
      ...(attemptedLocations ? { attemptedLocations } : {}),
    };
  }
}

function extractFsCommandSessionName(cmd: Record<string, unknown>): string {
  for (const key of ['sessionName', 'session', 'sessionId', 'parentSession']) {
    const value = cmd[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isNonServerSharedActor(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const actor = raw as { origin?: unknown; snapshot?: { target?: { kind?: unknown } } };
  if (actor.origin === 'shared-server') return false;
  if (actor.snapshot?.target?.kind === 'server') return false;
  return true;
}

async function resolveFsSessionRoot(cmd: Record<string, unknown>): Promise<
  | { ok: true; realRoot?: string; allowedRootIsFile?: boolean }
  | { ok: false; error: string }
> {
  const sessionName = extractFsCommandSessionName(cmd);
  const nonServerShare = isNonServerSharedActor(cmd.sharedActor);
  if (nonServerShare && !sessionName) {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
  }
  let sessionRealRoot: string | undefined;
  if (sessionName) {
    const record = getSession(sessionName);
    if (!record?.projectDir) return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
    try {
      const realRoot = await fsRealpath(record.projectDir);
      if (!isPathAllowed(realRoot)) return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
      sessionRealRoot = realRoot;
    } catch {
      return { ok: false, error: FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND };
    }
  }
  if (nonServerShare && !sessionRealRoot) {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
  }

  const rawAllowedRoot = typeof cmd.allowedRoot === 'string' ? cmd.allowedRoot.trim() : '';
  if (rawAllowedRoot) {
    if (nonServerShare) {
      return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
    }
    const expanded = rawAllowedRoot.startsWith('~') ? rawAllowedRoot.replace(/^~/, homedir()) : rawAllowedRoot;
    const resolved = nodePath.resolve(expanded);
    try {
      const linkStats = await fsLstat(resolved);
      if (linkStats.isSymbolicLink()) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
      }
      const allowedReal = await fsRealpath(resolved);
      if (!isPathAllowed(allowedReal)) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
      }
      if (sessionRealRoot && !isSameOrInsidePath(sessionRealRoot, allowedReal)) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
      }
      return { ok: true, realRoot: allowedReal, allowedRootIsFile: linkStats.isFile() };
    } catch {
      return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH };
    }
  }

  return { ok: true, realRoot: sessionRealRoot };
}

function getParticipantPrivacyCheckOpts(sessionRealRoot?: string): { cwd: string } {
  return { cwd: sessionRealRoot ?? process.cwd() };
}

async function canonicalizePathForParticipantCheck(rawPath: string, baseCwd = process.cwd()): Promise<string> {
  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(baseCwd, expanded);
  try {
    return await fsRealpath(resolved);
  } catch {
    let probe = nodePath.dirname(resolved);
    const suffixParts: string[] = [nodePath.basename(resolved)];
    while (true) {
      try {
        const realParent = await fsRealpath(probe);
        return nodePath.join(realParent, ...suffixParts);
      } catch {
        const parent = nodePath.dirname(probe);
        if (parent === probe) return resolved;
        suffixParts.unshift(nodePath.basename(probe));
        probe = parent;
      }
    }
  }
}

function sendFileUploadError(serverLink: ServerLink, uploadId: unknown, error: string): void {
  try {
    serverLink.send({
      type: 'file.upload_error',
      uploadId,
      error,
    });
  } catch { /* ignore */ }
}

async function handleValidatedFileUpload(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
  executor: (cmd: Record<string, unknown>, serverLink: ServerLink) => Promise<void>,
): Promise<void> {
  const hasExplicitAllowedRoot = typeof cmd.allowedRoot === 'string' && cmd.allowedRoot.trim().length > 0;
  const destDir = typeof cmd.destinationDirectory === 'string' ? cmd.destinationDirectory : '';
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);
  const confinedDestination = hasExplicitAllowedRoot || (destDir.length > 0 && isNonServerSharedActor(cmd.sharedActor));
  const sessionRoot = confinedDestination
    ? await resolveFsSessionRoot(cmd)
    : { ok: true as const, realRoot: undefined, allowedRootIsFile: undefined };
  const confinedBaseDir = confinedDestination && sessionRoot.ok && sessionRoot.realRoot
    ? (sessionRoot.allowedRootIsFile ? nodePath.dirname(sessionRoot.realRoot) : sessionRoot.realRoot)
    : undefined;

  if (isParticipant) {
    const checkCwd = confinedBaseDir ?? process.cwd();
    if (await isParticipantUploadDestinationSensitive({
      destinationDirectory: destDir,
      originalName: cmd.originalName,
      sanitizedName: cmd.sanitizedName,
      cwd: checkCwd,
    })) {
      sendFileUploadError(serverLink, cmd.uploadId, FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
      return;
    }
  }

  let forwardCmd = cmd;
  if (confinedDestination) {
    if (!sessionRoot.ok || !sessionRoot.realRoot || !confinedBaseDir || !destDir) {
      sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
      return;
    }
    try {
      const rawExpanded = destDir.startsWith('~') ? destDir.replace(/^~/, homedir()) : destDir;
      const resolvedDest = nodePath.resolve(confinedBaseDir, rawExpanded);
      const linkStats = await fsLstat(resolvedDest);
      if (linkStats.isSymbolicLink() || !linkStats.isDirectory()) {
        sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
        return;
      }
      const realDest = await fsRealpath(resolvedDest);
      if (!isPathAllowed(realDest)) {
        sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
        return;
      }
      if (sessionRoot.allowedRootIsFile) {
        const targetBase = nodePath.basename(sessionRoot.realRoot);
        const targetDir = nodePath.dirname(sessionRoot.realRoot);
        const candidates = getUploadTargetFilenameCandidates({
          originalName: cmd.originalName,
          sanitizedName: cmd.sanitizedName,
        });
        const allCandidatesAllowed = candidates.length > 0 && candidates.every((fileName) => {
          const isAllowedStage = realDest === targetDir
            && fileName.startsWith('.oo-stage-')
            && fileName.endsWith(`-${targetBase}`);
          const isExactFileTarget = realDest === targetDir && fileName === targetBase;
          return isAllowedStage || isExactFileTarget;
        });
        if (!allCandidatesAllowed) {
          sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
          return;
        }
      } else if (!isSameOrInsidePath(sessionRoot.realRoot, realDest)) {
        sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
        return;
      }
      forwardCmd = { ...cmd, destinationDirectory: realDest };
    } catch {
      sendFileUploadError(serverLink, cmd.uploadId, FS_READ_ERROR_CODES.FORBIDDEN_PATH);
      return;
    }
  }

  await executor(forwardCmd, serverLink);
}

// ── P2P cancel/status handlers ────────────────────────────────────────────

async function handleP2pCancel(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const runId = cmd.runId as string | undefined;
  if (!runId) return;
  const requestedBySession = typeof cmd.sessionName === 'string'
    ? cmd.sessionName
    : typeof cmd.session === 'string'
      ? cmd.session
      : null;
  const ok = await cancelP2pRun(runId, serverLink, {
    source: 'manual_p2p_cancel',
    reason: 'browser_cancel_request',
    requestedBySession,
  });
  try { serverLink.send({ type: P2P_MSG.CANCEL_RESPONSE, runId, ok }); } catch { /* ignore */ }
}

async function handleP2pStatus(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const runId = cmd.runId as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  // Resolve scope mirror of handleP2pListDiscussions/handleP2pReadDiscussion: every
  // p2p.status request must be tied to a project context. Without scope we fail
  // closed (empty list / null run) so a browser viewer of project A cannot
  // observe runs belonging to project B that happens to share this daemon.
  const scope = await resolveP2pDiscussionProjectScope(cmd);
  if (!scope) {
    if (runId) {
      try { serverLink.send({ type: P2P_MSG.STATUS_RESPONSE, requestId, runId, run: null, error: 'missing_or_invalid_scope' }); } catch { /* ignore */ }
    } else {
      try { serverLink.send({ type: P2P_MSG.STATUS_RESPONSE, requestId, runs: [], error: 'missing_or_invalid_scope' }); } catch { /* ignore */ }
    }
    return;
  }
  const resolvedScope = scope;
  const discussionsDir = nodePath.resolve(imcSubDir(resolvedScope.projectDir, 'discussions'));
  // A run belongs to scope when its discussion file lives inside that project's
  // .imc/discussions directory. We also require initiatorSession (when set) to
  // resolve to the same canonical project — this catches edge cases where a run
  // was started against an external file path but the session itself is in a
  // different project.
  async function runMatchesScope(run: ReturnType<typeof getP2pRun>): Promise<boolean> {
    if (!run) return false;
    if (run.contextFilePath && isPathUnderDir(run.contextFilePath, discussionsDir)) return true;
    if (run.initiatorSession) {
      const initRecord = getSession(run.initiatorSession);
      if (initRecord?.projectDir) {
        const canon = await canonicalProjectDir(initRecord.projectDir);
        if (canon === resolvedScope.canonicalProjectDir) return true;
      }
    }
    return false;
  }
  if (runId) {
    const run = getP2pRun(runId);
    const inScope = await runMatchesScope(run);
    try { serverLink.send({ type: P2P_MSG.STATUS_RESPONSE, requestId, runId, run: inScope && run ? serializeP2pRun(run) : null }); } catch { /* ignore */ }
  } else {
    const runs = listP2pRuns();
    const filtered: typeof runs = [];
    for (const run of runs) {
      if (await runMatchesScope(run)) filtered.push(run);
    }
    try { serverLink.send({ type: P2P_MSG.STATUS_RESPONSE, requestId, runs: filtered.map((run) => serializeP2pRun(run)) }); } catch { /* ignore */ }
  }
}

interface FileSearchSnapshot {
  root: string;
  dirSignature: string;
  paths: string[];
}

export function getActiveP2pRunsBlockingDaemonUpgrade(runs = listP2pRuns()) {
  return runs.filter((run) => !P2P_TERMINAL_RUN_STATUSES.has(run.status));
}

/** Snapshot of why a transport session is currently blocking daemon upgrade.
 *  Embedded in the upgrade-blocked log so future "why didn't it upgrade"
 *  investigations can see the actual failing condition instead of guessing
 *  whether session.state ('idle') or runtime.getStatus() ('error') is to blame. */
export interface TransportUpgradeBlockReason {
  status: string;
  sending: boolean;
  pendingCount: number;
  backgroundWorkCount?: number;
  blockReason: 'status_thinking' | 'status_streaming' | 'sending' | 'pending' | 'background_work' | 'durable_queue' | 'resend_queue';
}

export function getTransportSessionUpgradeBlockReason(
  sessionName: string,
  opts?: { now?: number; staleTurnMs?: number },
): TransportUpgradeBlockReason | null {
  const runtime = getTransportRuntime(sessionName);
  if (!runtime) return null;
  const status = runtime.getStatus();
  const sending = !!runtime.sending;
  const pendingCount = runtime.pendingCount ?? 0;
  const backgroundWorkCount = Math.max(0, runtime.backgroundWorkCount ?? 0);

  // Detached provider work is intentionally non-blocking for ordinary user
  // input, but a daemon restart would still kill its process. Protect it before
  // applying the foreground phantom-turn escape: a quiet background shell can
  // legitimately emit no provider activity until its terminal notification.
  if (backgroundWorkCount > 0) {
    return {
      status,
      sending,
      pendingCount,
      backgroundWorkCount,
      blockReason: 'background_work',
    };
  }

  let blockReason: TransportUpgradeBlockReason['blockReason'] | null = null;
  if (TRANSPORT_IN_PROGRESS_STATUSES.has(status)) {
    blockReason = status === 'streaming' ? 'status_streaming' : 'status_thinking';
  } else if (sending) {
    blockReason = 'sending';
  } else if (pendingCount > 0) {
    blockReason = 'pending';
  }
  if (!blockReason) return null;

  // Phantom-turn staleness guard. A runtime that reports in-progress but has
  // gone silent past the threshold is wedged — do NOT let it block the
  // upgrade indefinitely. `lastActivityAt` is absent on legacy/mock runtimes;
  // when so, fall back to the original always-block behaviour (safe default).
  const lastActivityAt = (runtime as { lastActivityAt?: number }).lastActivityAt;
  if (typeof lastActivityAt === 'number' && Number.isFinite(lastActivityAt)) {
    const now = opts?.now ?? Date.now();
    const staleMs = opts?.staleTurnMs ?? TRANSPORT_STALE_TURN_MS;
    const ageMs = now - lastActivityAt;
    if (ageMs >= staleMs) {
      logger.warn(
        { sessionName, status, sending, pendingCount, blockReason, ageMs, staleMs },
        'daemon.upgrade: transport turn is stale (no provider activity past threshold) — treating as phantom, NOT blocking upgrade',
      );
      return null;
    }
  }
  return { status, sending, pendingCount, blockReason };
}

/** Process-agent session.state values that represent a genuine in-flight turn.
 *  `'running'` is set by tmux/ConPTY drivers when the underlying CLI agent
 *  (claude-code, codex, opencode, gemini) has emitted activity that the
 *  driver classifies as "agent generating" — a self-upgrade restart in that
 *  window kills the agent's child process mid-turn and discards its work.
 *
 *  `'queued'` represents a turn that the user has dispatched but the driver
 *  has not yet flipped to `'running'` (e.g. waiting in tmux for the prompt
 *  delivery to settle, or waiting for a session restart-on-relaunch handshake
 *  to complete). The web client's `isRunningSessionState` already counts
 *  `'queued'` as busy; the upgrade gate previously did not, so a turn
 *  dispatched a few hundred ms before an `daemon.upgrade` broadcast would be
 *  silently killed. Including `'queued'` here closes that race. */
/** Per-session reason a daemon upgrade is currently blocked. Covers both
 *  transport-runtime sessions (claude-code-sdk, codex-sdk, qwen, …) and
 *  process-runtime sessions (claude-code, codex, opencode, gemini, shell)
 *  so the upgrade does not restart the daemon mid-turn for either kind. */
export interface SessionUpgradeBlockReason {
  name: string;
  runtimeType: 'transport' | 'process';
  sessionState: string;
  /** Populated only for transport sessions; null for process sessions. */
  transport: TransportUpgradeBlockReason | null;
}

/**
 * Messages that survive a restart on disk (the durable transport queue) or wait in the resend queue for a provider
 * that is not connected, for a session with NO runtime yet. A runtime that exists already carries those messages in
 * its own pending count (and its phantom-turn guard decides about them), so only the runtime-less gap is covered
 * here: after a restart the queue is rehydrated when the runtime is rebuilt, which can be minutes after boot.
 */
export function getTransportSessionPendingWorkBlockReason(
  session: { name: string; state?: string },
  durablePendingBySession: ReadonlyMap<string, number>,
): TransportUpgradeBlockReason | null {
  // A stopped or errored session will not drain its queue by itself; it must not pin the version forever.
  if (session.state === 'stopped' || session.state === 'error') return null;
  if (getTransportRuntime(session.name)) return null;
  const durable = durablePendingBySession.get(session.name) ?? 0;
  if (durable > 0) {
    return { status: 'no_runtime', sending: false, pendingCount: durable, blockReason: 'durable_queue' };
  }
  const resend = getResendCount(session.name);
  if (resend > 0) {
    return { status: 'no_runtime', sending: false, pendingCount: resend, blockReason: 'resend_queue' };
  }
  return null;
}

function readDurableTransportQueuePending(): Map<string, number> {
  try {
    return new Map(getTransportQueueStore().listLiveQueueSessions().map((queue) => [queue.sessionName, queue.pendingCount]));
  } catch (err) {
    // The store being unreadable must not block (or force) an upgrade by itself; the in-memory gates still apply.
    logger.warn({ err }, 'daemon.upgrade: durable transport queue unreadable; relying on in-memory busy state');
    return new Map();
  }
}

export function getActiveSessionsBlockingDaemonUpgrade(
  sessions = listSessions(),
  opts?: { now?: number; staleTurnMs?: number; durableQueuePending?: ReadonlyMap<string, number> },
): SessionUpgradeBlockReason[] {
  const reasons: SessionUpgradeBlockReason[] = [];
  let durablePending: ReadonlyMap<string, number> | null = opts?.durableQueuePending ?? null;
  for (const session of sessions) {
    if (session.runtimeType === 'transport') {
      durablePending ??= readDurableTransportQueuePending();
      const transport = getTransportSessionUpgradeBlockReason(session.name, opts)
        ?? getTransportSessionPendingWorkBlockReason(session, durablePending);
      if (transport) {
        reasons.push({
          name: session.name,
          runtimeType: 'transport',
          sessionState: session.state,
          transport,
        });
      }
      continue;
    }
    // Process agent (tmux / ConPTY CLI). The transport-runtime block reason
    // helper is irrelevant here because there is no transport runtime to
    // probe; the only signal we have is `session.state === 'running'`,
    // which the driver flips when the CLI is mid-generation.
    if (PROCESS_IN_PROGRESS_STATES.has(session.state)) {
      reasons.push({
        name: session.name,
        runtimeType: 'process',
        sessionState: session.state,
        transport: null,
      });
    }
  }
  return reasons;
}

/**
 * Backward-compat wrapper. Retained because external callers (tests,
 * possibly third-party scripts) import the older transport-only helper
 * by name. New code should use `getActiveSessionsBlockingDaemonUpgrade`,
 * which covers both transport and process agents.
 */
export function getActiveTransportSessionsBlockingDaemonUpgrade(sessions = listSessions()) {
  const blockedNames = new Set(
    getActiveSessionsBlockingDaemonUpgrade(sessions)
      .filter((reason) => reason.runtimeType === 'transport')
      .map((reason) => reason.name),
  );
  return sessions.filter((session) => blockedNames.has(session.name));
}

async function handleFileSearch(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const query = (cmd.query as string ?? '').trim();
  const projectDir = cmd.projectDir as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  if (!requestId || !projectDir) return;
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  try {
    const sessionRoot = await resolveFsSessionRoot(cmd);
    if (!sessionRoot.ok) {
      try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: sessionRoot.error }); } catch { /* ignore */ }
      return;
    }
    if (projectDir === FS_SESSION_ROOT_PATH && !sessionRoot.realRoot) {
      try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
      return;
    }
    if (isParticipant && projectDir !== FS_SESSION_ROOT_PATH && await isParticipantSensitiveRealPath(projectDir, getParticipantPrivacyCheckOpts())) {
      try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
      return;
    }
    const searchRoot = projectDir === FS_SESSION_ROOT_PATH ? sessionRoot.realRoot! : projectDir;
    const canonical = await resolveCanonical(searchRoot, 'strict');
    if (!canonical || (sessionRoot.realRoot && !isSameOrInsidePath(sessionRoot.realRoot, canonical.realPath))) {
      try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
      return;
    }
    if (isParticipant && await isParticipantSensitiveRealPath(canonical.realPath, getParticipantPrivacyCheckOpts())) {
      try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
      return;
    }
    const snapshotPaths = (await getFileSearchSnapshot(canonical.realPath)).paths;
    const canonicalUploadRoot = isParticipant ? await resolveCanonicalUploadStorageRoot() : null;
    const allPaths = isParticipant
      ? snapshotPaths.filter((p) => {
          const candidateAbs = nodePath.resolve(canonical.realPath, p);
          return !isParticipantSensitivePath(p)
            && !isParticipantSensitivePath(candidateAbs)
            && (!canonicalUploadRoot || !isSameOrInsideNormalizedRoot(canonicalUploadRoot, candidateAbs));
        })
      : snapshotPaths;

    let top: string[];
    if (!query) {
      // No query — return first files alphabetically
      top = [...allPaths].sort().slice(0, FILE_SEARCH_MAX);
    } else {
      // 2. Fuzzy search via fzf
      const { Fzf } = await import('fzf');
      const fzf = new Fzf(allPaths, {
        fuzzy: allPaths.length >= FILE_SEARCH_MAX_INDEXED_PATHS ? 'v1' : 'v2',
        forward: false,
        casing: 'case-insensitive',
        tiebreakers: [fileSearchByBasenamePrefix, fileSearchByMatchPosFromEnd, fileSearchByLengthAsc],
      });
      const results = fzf.find(query);
      top = results.slice(0, FILE_SEARCH_MAX).map((r: { item: string }) => r.item);
    }

    try { serverLink.send({ type: 'file.search_response', requestId, results: top }); } catch { /* ignore */ }
  } catch (err) {
    try { serverLink.send({ type: 'file.search_response', requestId, results: [], error: String(err) }); } catch { /* ignore */ }
  }
}

async function loadFileSearchSnapshot(root: string): Promise<FileSearchSnapshot> {
  const paths: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    if (paths.length >= FILE_SEARCH_MAX_INDEXED_PATHS) return;
    let entries: import('fs').Dirent[];
    try { entries = await fsReaddir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (paths.length >= FILE_SEARCH_MAX_INDEXED_PATHS) return;
      if (FILE_SEARCH_EXCLUDES.has(entry.name)) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        paths.push(`${relPath}/`);
        await walk(nodePath.join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        paths.push(relPath);
      }
    }
  }
  await walk(root, '');
  return {
    root,
    dirSignature: await safeStatSignature(root),
    paths,
  };
}

async function getFileSearchSnapshot(root: string): Promise<FileSearchSnapshot> {
  sweepExpiredCache(fileSearchCache);
  const dirSignature = await safeStatSignature(root);
  const cached = fileSearchCache.get(root);
  if (cached && cached.expiresAt > Date.now() && cached.value.dirSignature === dirSignature) {
    fileSearchCache.delete(root);
    fileSearchCache.set(root, cached);
    return cached.value;
  }

  const generation = getResourceGeneration(fileSearchGenerations, root);
  const inflightKey = `${root}::${generation}`;
  const inflight = fileSearchInflight.get(inflightKey);
  if (inflight) return await inflight;

  const promise = loadFileSearchSnapshot(root)
    .then(async (value) => {
      const currentSignature = await safeStatSignature(root);
      if (getResourceGeneration(fileSearchGenerations, root) === generation && currentSignature === value.dirSignature) {
        setBoundedCache(fileSearchCache, root, { value, expiresAt: Date.now() + FILE_SEARCH_CACHE_TTL_MS }, FILE_SEARCH_CACHE_MAX_ENTRIES);
      }
      return value;
    })
    .finally(() => {
      fileSearchInflight.delete(inflightKey);
    });
  fileSearchInflight.set(inflightKey, promise);
  return await promise;
}

function invalidateFileSearchCachesForPath(targetPath: string): void {
  const normalized = normalizeFsPath(targetPath);
  const roots = new Set<string>([
    ...fileSearchCache.keys(),
    ...fileSearchGenerations.keys(),
    ...[...fileSearchInflight.keys()].map((key) => key.split('::')[0] ?? ''),
  ]);
  for (const root of roots) {
    if (!root) continue;
    if (!isPathInside(root, normalized) && !isPathInside(normalized, root)) continue;
    bumpResourceGeneration(fileSearchGenerations, root);
    fileSearchCache.delete(root);
    for (const key of fileSearchInflight.keys()) {
      if (key.startsWith(`${root}::`)) fileSearchInflight.delete(key);
    }
  }
}

interface FreshnessCacheEntry<T> {
  expiresAt: number;
  staleUntil?: number;
  value: T;
}

interface InflightWork<T> {
  promise: Promise<T>;
  attached: number;
}

interface FsLsSnapshot {
  resolvedPath: string;
  dirSignature: string;
  entries: Array<Record<string, unknown>>;
}

interface OpenSpecTaskStatsSummary {
  total: number;
  checked: number;
  unchecked: number;
}

interface FsListRequestContext {
  readonly terminal: boolean;
  markTerminal(): void;
  send(message: Record<string, unknown>): boolean;
}

function sweepExpiredCache<T, E extends FreshnessCacheEntry<T>>(cache: Map<string, E>, now = Date.now()): void {
  for (const [key, entry] of cache) {
    if ((entry.staleUntil ?? entry.expiresAt) <= now) cache.delete(key);
  }
}

function setBoundedCache<T, E extends FreshnessCacheEntry<T>>(
  cache: Map<string, E>,
  key: string,
  entry: E,
  maxEntries: number,
): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    cache.delete(oldestKey);
  }
}

async function mapWithConcurrency<T, U>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<U>,
): Promise<U[]> {
  if (items.length === 0) return [];
  const results = new Array<U>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}

function getFsListCacheKey(
  realPath: string,
  includeFiles: boolean,
  includeMetadata: boolean,
  allowDownloadHandles: boolean,
  includeSymlinkNames = false,
): string {
  const metadataMode = includeMetadata
    ? (allowDownloadHandles ? 'meta' : 'meta-no-downloads')
    : 'plain';
  return `${realPath}::${includeFiles ? 'files' : 'dirs'}${includeSymlinkNames ? '+symlinks' : ''}::${metadataMode}`;
}

function shouldAttachOpenSpecTaskStats(realPath: string, includeOpenSpecTaskStats: boolean): boolean {
  if (!includeOpenSpecTaskStats) return false;
  const normalized = nodePath.normalize(realPath);
  return nodePath.basename(normalized) === 'changes'
    && nodePath.basename(nodePath.dirname(normalized)) === 'openspec';
}

async function readOpenSpecTaskStats(changePath: string): Promise<OpenSpecTaskStatsSummary> {
  try {
    const markdown = await fsReadFileRaw(nodePath.join(changePath, 'tasks.md'), 'utf8');
    const parsed = parseOpenSpecTasksMarkdown(markdown);
    return {
      total: parsed.total,
      checked: parsed.checked,
      unchecked: parsed.unchecked,
    };
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? String((error as { code?: unknown }).code) : '';
    if (code !== 'ENOENT') {
      logger.debug({ changePath, error }, 'OpenSpec task stats read failed');
    }
    return { total: 0, checked: 0, unchecked: 0 };
  }
}

async function attachOpenSpecTaskStats(entries: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  return await mapWithConcurrency(entries, 16, async (entry) => {
    if (entry.isDir !== true || typeof entry.path !== 'string') return entry;
    return {
      ...entry,
      openSpecTaskStats: await readOpenSpecTaskStats(entry.path),
    };
  });
}

function createFsListRequestContext(serverLink: ServerLink): FsListRequestContext {
  let terminal = false;
  let sent = false;
  return {
    get terminal() {
      return terminal;
    },
    markTerminal() {
      terminal = true;
    },
    send(message: Record<string, unknown>): boolean {
      if (terminal || sent) return false;
      sent = true;
      terminal = true;
      try {
        serverLink.send(message);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function fsListErrorCode(error: unknown): string {
  if (error instanceof FsListPoolError) {
    if (error.reason === 'queue_full') return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_QUEUE_FULL;
    if (error.reason === 'timeout') return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_TIMEOUT;
    if (error.reason === 'unavailable' || error.reason === 'crashed' || error.reason === 'shutdown') {
      return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_UNAVAILABLE;
    }
    return FS_GENERIC_ERROR_CODES.INTERNAL_ERROR;
  }
  return error instanceof Error ? error.message : String(error);
}

function canUseFsListStaleCache(error: unknown): boolean {
  return error instanceof FsListPoolError
    && (
      error.reason === 'queue_full'
      || error.reason === 'timeout'
      || error.reason === 'unavailable'
      || error.reason === 'crashed'
      || error.reason === 'shutdown'
    );
}

function getCachedFsListSnapshot(cacheKey: string, dirSignature: string, allowStale: boolean): FsLsSnapshot | null {
  const cached = fsListCache.get(cacheKey);
  if (!cached || cached.value.dirSignature !== dirSignature) return null;
  const now = Date.now();
  const usableUntil = allowStale ? (cached.staleUntil ?? cached.expiresAt) : cached.expiresAt;
  if (usableUntil <= now) return null;
  fsListCache.delete(cacheKey);
  fsListCache.set(cacheKey, cached);
  return cached.value;
}

function fsListWorkerQueueDepth(): number {
  if (!shouldUseFsListWorkerPool()) return 0;
  const pool = getDefaultFsListWorkerPool() as { getQueueDepth?: () => number };
  try {
    return typeof pool.getQueueDepth === 'function' ? pool.getQueueDepth() : 0;
  } catch {
    return 0;
  }
}

function fsGitStatusWorkerQueueDepth(): number {
  if (!shouldUseFsGitStatusWorkerPool()) return 0;
  const pool = getDefaultFsGitStatusWorkerPool() as { getQueueDepth?: () => number };
  try {
    return typeof pool.getQueueDepth === 'function' ? pool.getQueueDepth() : 0;
  } catch {
    return 0;
  }
}

async function loadFsListSnapshot(
  real: string,
  includeFiles: boolean,
  includeMetadata: boolean,
  allowDownloadHandles: boolean,
  includeSymlinkNames = false,
): Promise<FsLsSnapshot> {
  const workerInput = {
    realPath: real,
    includeFiles,
    includeMetadata,
    ...(includeSymlinkNames ? { includeSymlinkNames: true } : {}),
  };
  const snapshot = shouldUseFsListWorkerPool()
    ? await getDefaultFsListWorkerPool().dispatch(workerInput)
    : await scanFsListSnapshot(workerInput);

  const entries: Array<Record<string, unknown>> = snapshot.entries.map((entry) => ({ ...entry }));
  if (includeMetadata && allowDownloadHandles) {
    await mapWithConcurrency(entries, FS_LIST_METADATA_CONCURRENCY, async (entry) => {
      if (entry.isDir === true || typeof entry.path !== 'string' || typeof entry.name !== 'string') return entry;
      const size = typeof entry.size === 'number' ? entry.size : undefined;
      const mime = typeof entry.mime === 'string' ? entry.mime : undefined;
      const handle = await tryCreateProjectFileHandle(entry.path, entry.name, mime, size);
      if (handle) entry.downloadId = handle.id;
      return entry;
    });
  }

  return {
    resolvedPath: snapshot.resolvedPath,
    dirSignature: snapshot.dirSignature,
    entries,
  };
}

async function getFsListSnapshot(
  real: string,
  includeFiles: boolean,
  includeMetadata: boolean,
  allowDownloadHandles: boolean,
  includeSymlinkNames = false,
): Promise<FsLsSnapshot> {
  sweepExpiredCache(fsListCache);
  const dirSignature = await safeStatSignature(real);
  const cacheKey = getFsListCacheKey(real, includeFiles, includeMetadata, allowDownloadHandles, includeSymlinkNames);
  const cached = getCachedFsListSnapshot(cacheKey, dirSignature, false);
  if (cached) {
    recordFsWorkerMetric({
      commandType: 'fs.ls',
      cacheStatus: 'hit',
      terminalReason: 'ok',
      queueDepth: fsListWorkerQueueDepth(),
      queueWaitMs: 0,
      workerExecutionMs: 0,
      entryCount: cached.entries.length,
      includeFiles,
      includeMetadata,
    });
    return cached;
  }
  const staleCached = getCachedFsListSnapshot(cacheKey, dirSignature, true);

  const generation = getResourceGeneration(fsListGenerations, real);
  const inflightKey = `${cacheKey}::${dirSignature}::${generation}`;
  const inflight = fsListInflight.get(inflightKey);
  if (inflight) {
    if (inflight.attached >= FS_LIST_INFLIGHT_FANOUT_CAP) throw new FsListPoolError('queue_full');
    inflight.attached += 1;
    recordFsWorkerMetric({
      commandType: 'fs.ls',
      cacheStatus: 'inflight',
      terminalReason: 'ok',
      queueDepth: fsListWorkerQueueDepth(),
      queueWaitMs: 0,
      workerExecutionMs: 0,
      attached: inflight.attached,
      includeFiles,
      includeMetadata,
    });
    return await inflight.promise;
  }

  const workerStartedAt = Date.now();
  const queueDepthAtDispatch = fsListWorkerQueueDepth();
  const promise = loadFsListSnapshot(real, includeFiles, includeMetadata, allowDownloadHandles, includeSymlinkNames)
    .then(async (value) => {
      const currentSignature = await safeStatSignature(real);
      if (
        getResourceGeneration(fsListGenerations, real) === generation
        && currentSignature === dirSignature
        && value.dirSignature === dirSignature
      ) {
        setBoundedCache(
          fsListCache,
          cacheKey,
          {
            value,
            expiresAt: Date.now() + FS_LIST_CACHE_TTL_MS,
            staleUntil: Date.now() + FS_LIST_STALE_CACHE_TTL_MS,
          },
          FS_LIST_CACHE_MAX_ENTRIES,
        );
      }
      recordFsWorkerMetric({
        commandType: 'fs.ls',
        cacheStatus: 'miss',
        terminalReason: 'ok',
        queueDepth: queueDepthAtDispatch,
        queueWaitMs: 0,
        workerExecutionMs: Date.now() - workerStartedAt,
        entryCount: value.entries.length,
        includeFiles,
        includeMetadata,
      });
      return value;
    })
    .catch((error) => {
      const terminalReason = fsListErrorCode(error);
      if (staleCached && canUseFsListStaleCache(error)) {
        recordFsWorkerMetric({
          commandType: 'fs.ls',
          cacheStatus: 'stale',
          terminalReason,
          queueDepth: queueDepthAtDispatch,
          queueWaitMs: 0,
          workerExecutionMs: Date.now() - workerStartedAt,
          lateResultSkip: true,
          entryCount: staleCached.entries.length,
          includeFiles,
          includeMetadata,
        });
        return staleCached;
      }
      recordFsWorkerMetric({
        commandType: 'fs.ls',
        cacheStatus: 'miss',
        terminalReason,
        queueDepth: queueDepthAtDispatch,
        queueWaitMs: 0,
        workerExecutionMs: Date.now() - workerStartedAt,
        includeFiles,
        includeMetadata,
      });
      throw error;
    })
    .finally(() => {
      fsListInflight.delete(inflightKey);
    });
  fsListInflight.set(inflightKey, { promise, attached: 1 });
  return await promise;
}

function invalidateFsListCachesForPath(targetPath: string): void {
  const realTarget = normalizeFsPath(targetPath);
  bumpResourceGeneration(fsListGenerations, realTarget);
  for (const includeFiles of [false, true]) {
    for (const includeSymlinkNames of [false, true]) {
      fsListCache.delete(getFsListCacheKey(realTarget, includeFiles, false, true, includeSymlinkNames));
      fsListCache.delete(getFsListCacheKey(realTarget, includeFiles, true, true, includeSymlinkNames));
      fsListCache.delete(getFsListCacheKey(realTarget, includeFiles, true, false, includeSymlinkNames));
    }
  }

  const parent = nodePath.dirname(realTarget);
  if (parent !== realTarget) {
    bumpResourceGeneration(fsListGenerations, parent);
    for (const includeFiles of [false, true]) {
      for (const includeSymlinkNames of [false, true]) {
        fsListCache.delete(getFsListCacheKey(parent, includeFiles, false, true, includeSymlinkNames));
        fsListCache.delete(getFsListCacheKey(parent, includeFiles, true, true, includeSymlinkNames));
        fsListCache.delete(getFsListCacheKey(parent, includeFiles, true, false, includeSymlinkNames));
      }
    }
  }
}

async function handleFsList(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const includeFiles = cmd.includeFiles === true;
  const includeMetadata = cmd.includeMetadata === true;
  const includeOpenSpecTaskStats = cmd.includeOpenSpecTaskStats === true;
  const includeSymlinkNames = cmd.includeSymlinkNames === true;
  if (!rawPath || !requestId) return;
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }

  if (rawPath === FS_SESSION_ROOT_PATH && !sessionRoot.realRoot) {
    try { serverLink.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
    return;
  }

  // Special sentinel paths bypass normal path resolution
  const isDrivesSentinel = rawPath === WINDOWS_DRIVES_PATH;
  if (isDrivesSentinel && sessionRoot.realRoot) {
    try { serverLink.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
    return;
  }
  if (isParticipant && !isDrivesSentinel && rawPath !== FS_SESSION_ROOT_PATH && await isParticipantSensitiveRealPath(rawPath, getParticipantPrivacyCheckOpts())) {
    try { serverLink.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }
  const expanded = rawPath === FS_SESSION_ROOT_PATH
    ? sessionRoot.realRoot!
    : isDrivesSentinel
    ? rawPath
    : (rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath);
  const resolved = isDrivesSentinel ? rawPath : nodePath.resolve(expanded);
  const requestContext = createFsListRequestContext(serverLink);

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => reject(new Error(FS_GENERIC_ERROR_CODES.FS_LIST_TIMEOUT)), FS_LIST_DEADLINE_MS);
    deadlineTimer.unref?.();
  });

  try {
    await Promise.race([handleFsListInner(resolved, rawPath, requestId, includeFiles, includeMetadata, includeOpenSpecTaskStats, includeSymlinkNames, requestContext, sessionRoot.realRoot, isParticipant), deadline]);
  } catch (err) {
    const msg = fsListErrorCode(err);
    if (msg === FS_GENERIC_ERROR_CODES.FS_LIST_TIMEOUT || msg === FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_TIMEOUT) {
      invalidateFsListCachesForPath(resolved);
    }
    if (msg === FS_GENERIC_ERROR_CODES.FS_LIST_TIMEOUT) {
      requestContext.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FS_LIST_TIMEOUT });
    } else {
      requestContext.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: msg });
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    requestContext.markTerminal();
  }
}

async function handleFsListInner(
  resolved: string,
  rawPath: string,
  requestId: string,
  includeFiles: boolean,
  includeMetadata: boolean,
  includeOpenSpecTaskStats: boolean,
  includeSymlinkNames: boolean,
  requestContext: FsListRequestContext,
  sessionRealRoot?: string,
  isParticipant = false,
): Promise<void> {
  // Windows drive picker — only triggered by the explicit `:drives:` path,
  // NOT by `~` (which always means the user's home directory on every OS).
  if (process.platform === 'win32' && rawPath === WINDOWS_DRIVES_PATH) {
    const entries = await Promise.all(
      Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
        .map(async (letter) => {
          const drive = `${letter}:\\`;
          try {
            await fsReaddir(drive, { withFileTypes: true });
            return { name: drive, path: drive, isDir: true, hidden: false };
          } catch {
            return null;
          }
        }),
    );
    requestContext.send({
      type: 'fs.ls_response',
      requestId,
      path: rawPath,
      resolvedPath: WINDOWS_DRIVES_ROOT,
      status: 'ok',
      entries: entries.filter(Boolean),
    });
    return;
  }

  const canonical = await resolveCanonical(resolved, includeMetadata ? 'lenient' : 'strict');
  if (!canonical || (sessionRealRoot && (canonical.usedFallback || !isSameOrInsidePath(sessionRealRoot, canonical.realPath)))) {
    requestContext.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH });
    return;
  }
  if (isParticipant && await isParticipantSensitiveRealPath(canonical.realPath, getParticipantPrivacyCheckOpts())) {
    requestContext.send({ type: 'fs.ls_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
    return;
  }

  const effectiveIncludeSymlinkNames = includeSymlinkNames && !sessionRealRoot && !includeMetadata;
  const snapshot = await getFsListSnapshot(
    canonical.realPath,
    includeFiles,
    includeMetadata,
    !canonical.usedFallback && !effectiveIncludeSymlinkNames,
    effectiveIncludeSymlinkNames,
  );
  let visibleEntries = snapshot.entries;
  if (sessionRealRoot || isParticipant) {
    const filtered: Array<Record<string, unknown>> = [];
    for (const entry of visibleEntries) {
      const candidatePath = typeof entry.path === 'string' && entry.path
        ? entry.path
        : typeof entry.name === 'string' && entry.name
          ? nodePath.join(canonical.realPath, entry.name)
          : '';
      if (!candidatePath) continue;
      if (isParticipant && isParticipantSensitivePath(candidatePath)) {
        continue;
      }
      try {
        const realCandidate = await fsRealpath(candidatePath);
        if (!isPathAllowed(realCandidate)) continue;
        if (sessionRealRoot && !isSameOrInsidePath(sessionRealRoot, realCandidate)) continue;
        if (isParticipant && await isParticipantSensitiveRealPath(realCandidate, getParticipantPrivacyCheckOpts())) continue;
        filtered.push(entry);
      } catch {
        // Broken symlink or inaccessible entry inside scoped root — omit for scoped roots;
        // for unconfined participant browse, keep regular entries only if non-sensitive.
        if (!sessionRealRoot && isParticipant && !(await isParticipantSensitiveRealPath(candidatePath, getParticipantPrivacyCheckOpts()))) {
          filtered.push(entry);
        }
      }
    }
    visibleEntries = filtered;
  }
  const entries = shouldAttachOpenSpecTaskStats(canonical.realPath, includeOpenSpecTaskStats)
    ? await attachOpenSpecTaskStats(visibleEntries)
    : visibleEntries;

  requestContext.send({ type: 'fs.ls_response', requestId, path: rawPath, resolvedPath: snapshot.resolvedPath, status: 'ok', entries });
}

function isDirectUploadDirFileCandidate(rawPath: string): boolean {
  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  if (expanded.replace(/\\/g, '/').split('/').includes('..')) return false;
  const resolved = nodePath.resolve(expanded);
  const uploadRoot = nodePath.resolve(imcodesStateDir(), 'uploads');
  return isSafeRelativePathInsideUploadRoot(uploadRoot, resolved);
}

async function handleFsRead(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = typeof cmd.path === 'string' ? cmd.path : '';
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
  if (!rawPath || !requestId) return;
  const isParticipant = isSharedRestrictedReadActor(cmd.sharedActor);
  const hasExplicitAllowedRoot = typeof cmd.allowedRoot === 'string' && cmd.allowedRoot.trim().length > 0;
  const confinedToSessionRoot = isNonServerSharedActor(cmd.sharedActor) || hasExplicitAllowedRoot;
  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok && confinedToSessionRoot) {
    try { serverLink.send({ type: 'fs.read_response', requestId, path: rawPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const isChatFileReference = cmd.chatFileReference === true;
  const cwdOpts = getParticipantPrivacyCheckOpts(sessionRoot.ok ? sessionRoot.realRoot : undefined);
  const isSafeAuthorizedUploadPath = (candidate: string, allowedRoots: readonly string[]): boolean => {
    if (candidate.replace(/\\/g, '/').split('/').includes('..')) return false;
    const expanded = candidate.startsWith('~') ? candidate.replace(/^~/, homedir()) : candidate;
    const resolved = nodePath.resolve(expanded);
    if (isParticipantSensitivePath(nodePath.basename(resolved))) return false;
    return allowedRoots.some((rawRoot) => Boolean(rawRoot) && isSafeRelativePathInsideUploadRoot(rawRoot, resolved));
  };
  const hasRawSensitiveSegment = (candidate: string): boolean => {
    if (isParticipantSensitivePath(candidate, cwdOpts)) return true;
    for (const seg of candidate.replace(/\\/g, '/').split('/')) {
      if (seg && seg !== '.' && seg !== '..' && isParticipantSensitivePath(seg)) return true;
    }
    return false;
  };
  const sendReadResult = (
    realPath: string,
    metadata?: {
      attemptedLocations?: string[];
      matchCount?: number;
      registeredUpload?: boolean;
      registeredUploadPreview?: RegisteredUploadPreview;
      uploadRoot?: string;
      lexicalUploadRoot?: string;
    },
  ) => {
    const defaultUploadRoot = nodePath.resolve(imcodesStateDir(), 'uploads');
    const canonicalUploadRoots = metadata?.uploadRoot ? [metadata.uploadRoot] : [defaultUploadRoot];
    const requestedUploadRoots = Array.from(new Set([
      ...canonicalUploadRoots,
      ...(metadata?.lexicalUploadRoot ? [metadata.lexicalUploadRoot] : []),
      defaultUploadRoot,
    ]));
    const allowExactRegisteredUpload = Boolean(
      metadata?.registeredUpload
      && !hasExplicitAllowedRoot
      && isSafeAuthorizedUploadPath(realPath, canonicalUploadRoots)
      && (
        (!hasRawSensitiveSegment(rawPath) && !rawPath.replace(/\\/g, '/').split('/').includes('..'))
        || isSafeAuthorizedUploadPath(rawPath, requestedUploadRoots)
      ),
    );
    if (
      isParticipant
      && !allowExactRegisteredUpload
      && (hasRawSensitiveSegment(rawPath) || isParticipantSensitivePath(realPath, cwdOpts))
    ) {
      try {
        serverLink.send({
          type: 'fs.read_response',
          requestId,
          path: rawPath,
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        });
      } catch { /* ignore */ }
      return;
    }
    const deliverResolvedRead = async () => {
      // An uploads directory may be redirected to a separate volume. The
      // registered-upload exception must not depend on its lexical .imcodes name.
      if (isParticipant && !allowExactRegisteredUpload && (await isParticipantSensitiveRealPath(realPath, cwdOpts) || await isInsideCanonicalUploadRoot(realPath))) {
        serverLink.send({
          type: 'fs.read_response', requestId, path: rawPath, status: 'error',
          error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        });
        return;
      }
      if (cmd.statOnly !== true && hasFsReadRangeParams(cmd)) {
        if (isParticipant && !allowExactRegisteredUpload && (isExactDotEnvPath(rawPath) || isExactDotEnvPath(realPath))) {
          serverLink.send({
            type: 'fs.read_response', requestId, path: rawPath, status: 'error',
            error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
          });
          return;
        }
        if (!isPathAllowed(realPath)) {
          serverLink.send({
            type: 'fs.read_response', requestId, path: rawPath, status: 'error',
            error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
          });
          return;
        }
        const parsedRange = parseFsReadRangeParams(cmd);
        if (!parsedRange.ok) {
          serverLink.send({ type: 'fs.read_response', requestId, path: rawPath, status: 'error', error: parsedRange.error });
          return;
        }
        const previewUpload = allowExactRegisteredUpload ? metadata?.registeredUploadPreview : undefined;
        const result = await readFileRangeUtf8(realPath, parsedRange.range, previewUpload);
        serverLink.send({
          type: 'fs.read_response',
          requestId,
          path: rawPath,
          ...(isChatFileReference && result.status === 'ok' ? {
            resolvedPath: realPath,
            ...(metadata?.attemptedLocations ? { attemptedLocations: metadata.attemptedLocations } : {}),
            resolutionMatchCount: metadata?.matchCount ?? 1,
          } : {}),
          ...result,
        });
        return;
      }
      const requestedMaxBytes =
        typeof cmd.maxBytes === 'number' && Number.isFinite(cmd.maxBytes) && cmd.maxBytes > 0
          ? cmd.maxBytes
          : null;
      if (cmd.statOnly === true || requestedMaxBytes !== null) {
        try {
          const st = await fsStat(realPath);
          if (typeof st.isFile === 'function' && !st.isFile()) {
            serverLink.send({ type: 'fs.read_response', requestId, path: rawPath, status: 'error', error: 'ENOENT' });
            return;
          }
          if (requestedMaxBytes !== null && st.size > requestedMaxBytes) {
            serverLink.send({
              type: 'fs.read_response',
              requestId,
              path: rawPath,
              status: 'error',
              error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE,
              size: st.size,
              mtime: st.mtimeMs,
            });
            return;
          }
          if (cmd.statOnly === true) {
            let sha256: string | undefined;
            if (cmd.includeSha256 === true) {
              const hashMaxBytes = requestedMaxBytes ?? 50 * 1024 * 1024;
              if (st.size > hashMaxBytes) {
                serverLink.send({
                  type: 'fs.read_response',
                  requestId,
                  path: rawPath,
                  status: 'error',
                  error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE,
                  size: st.size,
                  mtime: st.mtimeMs,
                });
                return;
              }
              sha256 = await new Promise<string>((resolve, reject) => {
                const hasher = createHash('sha256');
                let seenBytes = 0;
                const stream = createReadStream(realPath);
                stream.on('data', (chunk) => {
                  seenBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
                  if (seenBytes > hashMaxBytes) {
                    stream.destroy(new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE));
                    return;
                  }
                  hasher.update(chunk);
                });
                stream.on('end', () => resolve(hasher.digest('hex')));
                stream.on('error', reject);
              });
            }
            serverLink.send({
              type: 'fs.read_response',
              requestId,
              path: rawPath,
              status: 'ok',
              size: st.size,
              mtime: st.mtimeMs,
              ...(sha256 ? { sha256 } : {}),
              ...(typeof st.dev === 'number' ? { dev: st.dev } : {}),
              ...(typeof st.ino === 'number' ? { ino: st.ino } : {}),
              ...(isChatFileReference ? { resolvedPath: realPath } : {}),
            });
            return;
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          serverLink.send({
            type: 'fs.read_response',
            requestId,
            path: rawPath,
            status: 'error',
            error: code === 'ENOENT' ? 'ENOENT' : 'fs_stat_failed',
          });
          return;
        }
      }
      const cachedVersion = typeof cmd.cachedVersion === 'string' && cmd.cachedVersion.length > 0
        ? cmd.cachedVersion
        : undefined;
      const previewUpload = allowExactRegisteredUpload ? metadata?.registeredUploadPreview : undefined;
      const send = (message: FsReadResponse) => serverLink.send(isChatFileReference ? {
        ...message,
        path: rawPath,
        resolvedPath: realPath,
        ...(metadata?.attemptedLocations ? { attemptedLocations: metadata.attemptedLocations } : {}),
        resolutionMatchCount: metadata?.matchCount ?? 1,
      } : message);
      if (cachedVersion !== undefined) {
        getDefaultPreviewReadCoordinator().handle(realPath, requestId, send, previewUpload, cachedVersion);
      } else if (previewUpload) {
        getDefaultPreviewReadCoordinator().handle(realPath, requestId, send, previewUpload);
      } else {
        getDefaultPreviewReadCoordinator().handle(realPath, requestId, send);
      }
    };
    void deliverResolvedRead();
  };

  if (confinedToSessionRoot && sessionRoot.ok && sessionRoot.realRoot) {
    const target = await resolveExistingFsMutationTarget(rawPath, sessionRoot.realRoot);
    if (target.ok) {
      sendReadResult(target.real, { matchCount: 1 });
      return;
    }
    const outOfRoot = await resolveAuthorizedSessionOutOfRootReadTarget({
      cmd,
      rawPath,
      inProjectError: target.error,
      isChatFileReference,
    });
    if (outOfRoot.ok) {
      sendReadResult(outOfRoot.realPath, {
        attemptedLocations: outOfRoot.attemptedLocations,
        matchCount: outOfRoot.matchCount,
        registeredUpload: outOfRoot.registeredUpload,
        registeredUploadPreview: outOfRoot.registeredUploadPreview,
        uploadRoot: outOfRoot.uploadRoot,
        lexicalUploadRoot: outOfRoot.lexicalUploadRoot,
      });
      return;
    }
    const errorCode = isParticipant
      && !isDirectUploadDirFileCandidate(rawPath)
      && (
        await isParticipantSensitiveRealPath(rawPath, getParticipantPrivacyCheckOpts())
        || await isParticipantSensitiveRealPath(rawPath, cwdOpts)
      )
      ? FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN
      : outOfRoot.error;
    try {
      serverLink.send({
        type: 'fs.read_response',
        requestId,
        path: rawPath,
        status: 'error',
        error: errorCode,
        ...(outOfRoot.attemptedLocations ? { attemptedLocations: outOfRoot.attemptedLocations } : {}),
      });
    } catch { /* ignore */ }
    return;
  }

  const hasSessionScope = extractFsCommandSessionName(cmd).length > 0;
  if (hasSessionScope || (sessionRoot.ok && sessionRoot.realRoot)) {
    const resolvedTarget = await resolveUnconfinedSessionReadTarget({
      cmd,
      sessionRealRoot: sessionRoot.ok ? sessionRoot.realRoot : undefined,
      rawPath,
      isChatFileReference,
    });
    if (resolvedTarget.ok) {
      sendReadResult(resolvedTarget.realPath, {
        attemptedLocations: resolvedTarget.attemptedLocations,
        matchCount: resolvedTarget.matchCount,
        registeredUpload: resolvedTarget.registeredUpload,
        registeredUploadPreview: resolvedTarget.registeredUploadPreview,
        uploadRoot: resolvedTarget.uploadRoot,
        lexicalUploadRoot: resolvedTarget.lexicalUploadRoot,
      });
      return;
    }
    const errorCode = isParticipant
      && !isDirectUploadDirFileCandidate(rawPath)
      && await isParticipantSensitiveRealPath(rawPath, cwdOpts)
      ? FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN
      : resolvedTarget.error;
    try {
      serverLink.send({
        type: 'fs.read_response',
        requestId,
        path: rawPath,
        status: 'error',
        error: errorCode,
        ...(resolvedTarget.attemptedLocations ? { attemptedLocations: resolvedTarget.attemptedLocations } : {}),
      });
    } catch { /* ignore */ }
    return;
  }

  if (isParticipant) {
    const registeredUpload = !hasExplicitAllowedRoot
      ? await resolveRegisteredUploadReadTarget('', rawPath, cmd.sharedActor)
      : null;
    if (registeredUpload) {
      sendReadResult(registeredUpload.realPath, {
        matchCount: 1,
        registeredUpload: true,
        registeredUploadPreview: registeredUpload.preview,
        uploadRoot: registeredUpload.realUploadRoot,
        lexicalUploadRoot: registeredUpload.lexicalUploadRoot,
      });
      return;
    }
    if (await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
      try {
        serverLink.send({
          type: 'fs.read_response',
          requestId,
          path: rawPath,
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        });
      } catch { /* ignore */ }
      return;
    }
  }

  const canonicalReadPath = await canonicalizePathForParticipantCheck(rawPath, cwdOpts.cwd);
  sendReadResult(canonicalReadPath);
}

type GitStatusFile = { path: string; code: string; additions?: number; deletions?: number };

interface RepoContext {
  repoRoot: string;
  gitDir: string;
  repoSignature: string;
}

interface RepoContextBase {
  repoRoot: string;
  gitDir: string;
}

interface RepoSignatureState {
  repoSignature: string;
  indexSig: string;
  headSig: string;
  refPath: string | null;
  refSig: string;
}

interface GitStatusSnapshot {
  repoRoot: string;
  repoSignature: string;
  files: GitStatusFile[];
}

interface GitNumstatSnapshot {
  repoRoot: string;
  repoSignature: string;
  stats: Map<string, { additions?: number; deletions?: number }>;
}

interface GitStatusResponseSnapshot {
  repoRoot: string;
  repoSignature: string;
  requestedPath: string;
  includeStats: boolean;
  summaryOnly?: boolean;
  files: GitStatusFile[];
  totalCount?: number;
  truncated?: boolean;
}

interface GitDiffSnapshot {
  logicalPath: string;
  repoRoot: string;
  repoSignature: string;
  fileSignature: string;
  diff: string;
}

function normalizeFsPath(value: string): string {
  return nodePath.resolve(value);
}

function getResourceGeneration(map: Map<string, number>, key: string): number {
  return map.get(key) ?? 0;
}

function bumpResourceGeneration(map: Map<string, number>, key: string): void {
  map.set(key, getResourceGeneration(map, key) + 1);
}

function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeFsPath(root);
  const normalizedCandidate = normalizeFsPath(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(normalizedRoot + nodePath.sep);
}

async function safeStatSignature(targetPath: string): Promise<string> {
  try {
    const stats = await fsStat(targetPath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return 'missing';
  }
}

async function resolveGitDir(dotGitPath: string, repoRoot: string): Promise<string | null> {
  try {
    const stats = await fsStat(dotGitPath);
    if (stats.isDirectory()) return dotGitPath;
    if (!stats.isFile()) return null;
    const raw = await fsReadFileRaw(dotGitPath, 'utf8');
    const match = raw.match(/^gitdir:\s*(.+)\s*$/mi);
    if (!match?.[1]) return null;
    return nodePath.resolve(repoRoot, match[1].trim());
  } catch {
    return null;
  }
}

async function findRepoContextBase(startPath: string): Promise<RepoContextBase | null> {
  let current = normalizeFsPath(startPath);
  const traversed: string[] = [];
  const now = Date.now();
  while (true) {
    const cached = repoContextCache.get(current);
    if (cached && cached.expiresAt > now) {
      for (const traversedPath of traversed) {
        repoContextCache.set(traversedPath, { expiresAt: now + REPO_CONTEXT_CACHE_TTL_MS, value: cached.value });
      }
      return cached.value;
    }
    traversed.push(current);
    const dotGit = nodePath.join(current, '.git');
    const gitDir = await resolveGitDir(dotGit, current);
    if (gitDir) {
      const value = { repoRoot: current, gitDir };
      for (const traversedPath of traversed) {
        repoContextCache.set(traversedPath, { expiresAt: Date.now() + REPO_CONTEXT_CACHE_TTL_MS, value });
      }
      return value;
    }
    const parent = nodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const traversedPath of traversed) {
    repoContextCache.set(traversedPath, { expiresAt: Date.now() + REPO_CONTEXT_CACHE_TTL_MS, value: null });
  }
  return null;
}

async function buildRepoSignatureState(gitDir: string, indexSig?: string, headSig?: string): Promise<RepoSignatureState> {
  const resolvedIndexSig = indexSig ?? await safeStatSignature(nodePath.join(gitDir, 'index'));
  const headPath = nodePath.join(gitDir, 'HEAD');
  const resolvedHeadSig = headSig ?? await safeStatSignature(headPath);
  let refPath: string | null = null;
  let refSig = 'none';
  try {
    const headRaw = await fsReadFileRaw(headPath, 'utf8');
    const match = headRaw.match(/^ref:\s*(.+)\s*$/m);
    if (match?.[1]) {
      refPath = match[1].trim();
      refSig = await safeStatSignature(nodePath.join(gitDir, refPath));
    }
  } catch {
    refSig = 'missing';
  }
  return {
    repoSignature: `${resolvedIndexSig}|${resolvedHeadSig}|${refSig}`,
    indexSig: resolvedIndexSig,
    headSig: resolvedHeadSig,
    refPath,
    refSig,
  };
}

async function getRepoSignature(repoRoot: string, gitDir: string): Promise<string> {
  const indexSig = await safeStatSignature(nodePath.join(gitDir, 'index'));
  const headPath = nodePath.join(gitDir, 'HEAD');
  const headSig = await safeStatSignature(headPath);
  const cached = repoSignatureCache.get(repoRoot);
  if (cached && cached.indexSig === indexSig && cached.headSig === headSig) {
    if (!cached.refPath || await safeStatSignature(nodePath.join(gitDir, cached.refPath)) === cached.refSig) {
      return cached.repoSignature;
    }
  }
  const next = await buildRepoSignatureState(gitDir, indexSig, headSig);
  repoSignatureCache.set(repoRoot, next);
  return next.repoSignature;
}

async function resolveRepoContext(startPath: string): Promise<RepoContext | null> {
  const repo = await findRepoContextBase(startPath);
  if (!repo) return null;
  return {
    repoRoot: repo.repoRoot,
    gitDir: repo.gitDir,
    repoSignature: await getRepoSignature(repo.repoRoot, repo.gitDir),
  };
}

function decodeGitPath(rawPath: string): string {
  return rawPath.replace(/\\([\\\"abfnrtv])/g, (_match, escaped: string) => {
    switch (escaped) {
      case 'a': return '\u0007';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'v': return '\v';
      case '\\': return '\\';
      case '"': return '"';
      default: return escaped;
    }
  }).replace(/\\([0-7]{1,3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

function parseZRecords(stdout: string): string[] {
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

function normalizeRepoRelativePath(repoRoot: string, relativePath: string): string {
  return nodePath.join(repoRoot, decodeGitPath(relativePath));
}

function toGitPath(relativePath: string): string {
  return relativePath.split(nodePath.sep).join('/');
}

async function loadRepoGitStatusSnapshot(repoRoot: string, repoSignature: string): Promise<GitStatusSnapshot> {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '-u'], { cwd: repoRoot, timeout: 5000, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const files: GitStatusFile[] = [];
  const records = parseZRecords(stdout);
  for (let idx = 0; idx < records.length; idx++) {
    const record = records[idx];
    const code = record.slice(0, 2).trim();
    const firstPath = record.slice(3);
    let logicalPath = firstPath;
    if (code.startsWith('R') || code.startsWith('C')) {
      const renamedTo = records[idx + 1];
      if (renamedTo) {
        logicalPath = renamedTo;
        idx += 1;
      }
    }
    files.push({ path: normalizeRepoRelativePath(repoRoot, logicalPath), code });
  }
  return { repoRoot, repoSignature, files };
}

async function getRepoGitStatusSnapshot(startPath: string): Promise<GitStatusSnapshot | null> {
  const context = await resolveRepoContext(startPath);
  if (!context) return null;
  const cached = gitStatusCache.get(context.repoRoot);
  if (cached && cached.expiresAt > Date.now() && cached.value.repoSignature === context.repoSignature) {
    return cached.value;
  }
  const generation = getResourceGeneration(gitRepoGenerations, context.repoRoot);
  const inflightKey = `${context.repoRoot}::${context.repoSignature}::${generation}`;
  const inflight = gitStatusInflight.get(inflightKey);
  if (inflight) return await inflight;
  const promise = loadRepoGitStatusSnapshot(context.repoRoot, context.repoSignature)
    .then(async (value) => {
      const currentSignature = await getRepoSignature(context.repoRoot, context.gitDir);
      if (getResourceGeneration(gitRepoGenerations, context.repoRoot) === generation && currentSignature === value.repoSignature) {
        gitStatusCache.set(context.repoRoot, { value, expiresAt: Date.now() + GIT_STATUS_CACHE_TTL_MS });
      }
      return value;
    })
    .finally(() => {
      gitStatusInflight.delete(inflightKey);
    });
  gitStatusInflight.set(inflightKey, promise);
  return await promise;
}

function isNonRetryableGitStatusReadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; killed?: unknown; message?: unknown };
  if (err.killed === true || err.code === 'ETIMEDOUT' || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  return msg.includes('maxbuffer') || msg.includes('timed out');
}

async function loadRepoGitNumstatSnapshot(repoRoot: string, repoSignature: string): Promise<GitNumstatSnapshot> {
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('git', ['diff', '--numstat', '-z', 'HEAD'], { cwd: repoRoot, timeout: 5000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }));
  } catch (err) {
    if (!isNonRetryableGitStatusReadError(err)) {
      try {
        ({ stdout } = await execFileAsync('git', ['diff', '--numstat', '-z'], { cwd: repoRoot, timeout: 5000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }));
      } catch {
        stdout = '';
      }
    }
  }
  const stats = new Map<string, { additions?: number; deletions?: number }>();
  const records = parseZRecords(stdout);
  for (let idx = 0; idx < records.length; idx++) {
    const header = records[idx];
    const firstTab = header.indexOf('\t');
    const secondTab = firstTab >= 0 ? header.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) continue;
    const additionsRaw = header.slice(0, firstTab);
    const deletionsRaw = header.slice(firstTab + 1, secondTab);
    const pathRaw = header.slice(secondTab + 1);
    const additions = additionsRaw === '-' ? undefined : parseInt(additionsRaw, 10);
    const deletions = deletionsRaw === '-' ? undefined : parseInt(deletionsRaw, 10);
    let logicalPath = pathRaw;
    if (pathRaw === '') {
      const renamedTo = records[idx + 2];
      if (!renamedTo) continue;
      logicalPath = renamedTo;
      idx += 2;
    }
    stats.set(normalizeRepoRelativePath(repoRoot, logicalPath), { additions, deletions });
  }
  return { repoRoot, repoSignature, stats };
}

async function getRepoGitNumstatSnapshot(startPath: string): Promise<GitNumstatSnapshot | null> {
  const context = await resolveRepoContext(startPath);
  if (!context) return null;
  const cached = gitNumstatCache.get(context.repoRoot);
  if (cached && cached.expiresAt > Date.now() && cached.value.repoSignature === context.repoSignature) {
    return cached.value;
  }
  const generation = getResourceGeneration(gitRepoGenerations, context.repoRoot);
  const inflightKey = `${context.repoRoot}::${context.repoSignature}::${generation}`;
  const inflight = gitNumstatInflight.get(inflightKey);
  if (inflight) return await inflight;
  const promise = loadRepoGitNumstatSnapshot(context.repoRoot, context.repoSignature)
    .then(async (value) => {
      const currentSignature = await getRepoSignature(context.repoRoot, context.gitDir);
      if (getResourceGeneration(gitRepoGenerations, context.repoRoot) === generation && currentSignature === value.repoSignature) {
        gitNumstatCache.set(context.repoRoot, { value, expiresAt: Date.now() + GIT_STATUS_CACHE_TTL_MS });
      }
      return value;
    })
    .finally(() => {
      gitNumstatInflight.delete(inflightKey);
    });
  gitNumstatInflight.set(inflightKey, promise);
  return await promise;
}

function getGitStatusResponseCacheKey(
  repoRoot: string,
  requestedPath: string,
  includeStats: boolean,
  summaryOnly = false,
): string {
  const mode = summaryOnly ? 'summary' : (includeStats ? 'stats' : 'plain');
  return `${repoRoot}::${requestedPath}::${mode}`;
}

function fsGitStatusErrorCode(error: unknown): string {
  if (error instanceof FsGitStatusPoolError) {
    if (error.reason === 'queue_full') return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_QUEUE_FULL;
    if (error.reason === 'timeout') return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_TIMEOUT;
    if (
      error.reason === 'unavailable'
      || error.reason === 'crashed'
      || error.reason === 'shutdown'
      || error.reason === 'git_unavailable'
    ) {
      return FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_UNAVAILABLE;
    }
    return FS_GENERIC_ERROR_CODES.INTERNAL_ERROR;
  }
  return error instanceof Error ? error.message : String(error);
}

function canUseGitStatusStaleCache(error: unknown): boolean {
  return error instanceof FsGitStatusPoolError
    && (
      error.reason === 'queue_full'
      || error.reason === 'timeout'
      || error.reason === 'unavailable'
      || error.reason === 'crashed'
      || error.reason === 'shutdown'
      || error.reason === 'git_unavailable'
    );
}

function getCachedGitStatusResponseSnapshot(cacheKey: string, repoSignature: string, allowStale: boolean): GitStatusResponseSnapshot | null {
  const cached = gitStatusResponseCache.get(cacheKey);
  if (!cached || cached.value.repoSignature !== repoSignature) return null;
  const now = Date.now();
  const usableUntil = allowStale ? (cached.staleUntil ?? cached.expiresAt) : cached.expiresAt;
  if (usableUntil <= now) return null;
  gitStatusResponseCache.delete(cacheKey);
  gitStatusResponseCache.set(cacheKey, cached);
  return cached.value;
}

async function loadRepoGitStatusResponseSnapshot(
  context: RepoContext,
  requestedPath: string,
  includeStats: boolean,
  summaryOnly = false,
): Promise<GitStatusResponseSnapshot> {
  const effectiveIncludeStats = !summaryOnly && includeStats;
  if (shouldUseFsGitStatusWorkerPool()) {
    const snapshot = await getDefaultFsGitStatusWorkerPool().dispatch({
      repoRoot: context.repoRoot,
      repoSignature: context.repoSignature,
      requestedPath,
      includeStats: effectiveIncludeStats,
      ...(summaryOnly ? { summaryOnly: true } : {}),
    });
    if (summaryOnly) {
      const totalCount = snapshot.totalCount ?? snapshot.files.length;
      return {
        repoRoot: snapshot.repoRoot,
        repoSignature: snapshot.repoSignature,
        requestedPath: snapshot.requestedPath,
        includeStats: false,
        summaryOnly: true,
        files: [],
        totalCount,
        truncated: snapshot.truncated ?? (totalCount > 0),
      };
    }
    const capped = snapshot.totalCount !== undefined
      ? {
          files: snapshot.files,
          totalCount: snapshot.totalCount,
          truncated: snapshot.truncated ?? false,
        }
      : capFsGitStatusFiles(snapshot.files);
    return {
      repoRoot: snapshot.repoRoot,
      repoSignature: snapshot.repoSignature,
      requestedPath: snapshot.requestedPath,
      includeStats: snapshot.includeStats,
      summaryOnly: false,
      files: capped.files,
      totalCount: capped.totalCount,
      truncated: capped.truncated,
    };
  }

  const snapshot = await loadRepoGitStatusSnapshot(context.repoRoot, context.repoSignature);
  const filteredStatusFiles = filterRepoFilesForPath(snapshot.files, requestedPath);
  if (summaryOnly) {
    const totalCount = filteredStatusFiles.length;
    return {
      repoRoot: context.repoRoot,
      repoSignature: context.repoSignature,
      requestedPath,
      includeStats: false,
      summaryOnly: true,
      files: [],
      totalCount,
      truncated: totalCount > 0,
    };
  }

  const directIgnored = effectiveIncludeStats ? [] : await loadDirectIgnoredChildren(context.repoRoot, requestedPath);
  const capped = mergeFsGitStatusWithIgnored(filteredStatusFiles, directIgnored);
  const numstat = effectiveIncludeStats && capped.files.length > 0
    ? await loadRepoGitNumstatSnapshot(context.repoRoot, context.repoSignature)
    : null;
  const files = numstat
    ? capped.files.map((file) => {
        const stats = numstat.stats.get(file.path);
        return stats ? { ...file, ...stats } : file;
      })
    : capped.files;
  return {
    repoRoot: context.repoRoot,
    repoSignature: context.repoSignature,
    requestedPath,
    includeStats: effectiveIncludeStats,
    summaryOnly: false,
    files,
    totalCount: capped.totalCount,
    truncated: capped.truncated,
  };
}

async function getRepoGitStatusResponseSnapshot(
  startPath: string,
  includeStats: boolean,
  summaryOnly = false,
): Promise<GitStatusResponseSnapshot | null> {
  const effectiveIncludeStats = !summaryOnly && includeStats;
  const context = await resolveRepoContext(startPath);
  if (!context) {
    recordFsWorkerMetric({
      commandType: 'fs.git_status',
      cacheStatus: 'not_repo',
      terminalReason: 'ok',
      queueDepth: fsGitStatusWorkerQueueDepth(),
      queueWaitMs: 0,
      workerExecutionMs: 0,
      includeStats: effectiveIncludeStats,
    });
    return null;
  }
  const cacheKey = getGitStatusResponseCacheKey(context.repoRoot, startPath, effectiveIncludeStats, summaryOnly);
  const cached = getCachedGitStatusResponseSnapshot(cacheKey, context.repoSignature, false);
  if (cached) {
    recordFsWorkerMetric({
      commandType: 'fs.git_status',
      cacheStatus: 'hit',
      terminalReason: 'ok',
      queueDepth: fsGitStatusWorkerQueueDepth(),
      queueWaitMs: 0,
      workerExecutionMs: 0,
      includeStats: effectiveIncludeStats,
      fileCount: cached.totalCount ?? cached.files.length,
    });
    return cached;
  }
  if (summaryOnly) {
    const statsCacheKey = getGitStatusResponseCacheKey(context.repoRoot, startPath, true, false);
    const cachedFull = getCachedGitStatusResponseSnapshot(statsCacheKey, context.repoSignature, false);
    if (cachedFull) {
      const totalCount = cachedFull.totalCount ?? cachedFull.files.length;
      recordFsWorkerMetric({
        commandType: 'fs.git_status',
        cacheStatus: 'hit',
        terminalReason: 'ok',
        queueDepth: fsGitStatusWorkerQueueDepth(),
        queueWaitMs: 0,
        workerExecutionMs: 0,
        includeStats: false,
        fileCount: totalCount,
      });
      return {
        repoRoot: cachedFull.repoRoot,
        repoSignature: cachedFull.repoSignature,
        requestedPath: cachedFull.requestedPath,
        includeStats: false,
        summaryOnly: true,
        files: [],
        totalCount,
        truncated: totalCount > 0,
      };
    }
  }
  const staleCached = getCachedGitStatusResponseSnapshot(cacheKey, context.repoSignature, true);
  const generation = getResourceGeneration(gitRepoGenerations, context.repoRoot);
  const inflightKey = `${cacheKey}::${context.repoSignature}::${generation}`;
  const inflight = gitStatusResponseInflight.get(inflightKey);
  if (inflight) {
    if (inflight.attached >= GIT_STATUS_INFLIGHT_FANOUT_CAP) throw new FsGitStatusPoolError('queue_full');
    inflight.attached += 1;
    recordFsWorkerMetric({
      commandType: 'fs.git_status',
      cacheStatus: 'inflight',
      terminalReason: 'ok',
      queueDepth: fsGitStatusWorkerQueueDepth(),
      queueWaitMs: 0,
      workerExecutionMs: 0,
      attached: inflight.attached,
      includeStats: effectiveIncludeStats,
    });
    return await inflight.promise;
  }
  const workerStartedAt = Date.now();
  const queueDepthAtDispatch = fsGitStatusWorkerQueueDepth();
  const promise = loadRepoGitStatusResponseSnapshot(context, startPath, effectiveIncludeStats, summaryOnly)
    .then(async (value) => {
      const currentSignature = await getRepoSignature(context.repoRoot, context.gitDir);
      if (
        getResourceGeneration(gitRepoGenerations, context.repoRoot) === generation
        && currentSignature === value.repoSignature
      ) {
        setBoundedCache(
          gitStatusResponseCache,
          cacheKey,
          {
            value,
            expiresAt: Date.now() + GIT_STATUS_CACHE_TTL_MS,
            staleUntil: Date.now() + GIT_STATUS_STALE_CACHE_TTL_MS,
          },
          GIT_STATUS_CACHE_MAX_ENTRIES,
        );
      }
      recordFsWorkerMetric({
        commandType: 'fs.git_status',
        cacheStatus: 'miss',
        terminalReason: 'ok',
        queueDepth: queueDepthAtDispatch,
        queueWaitMs: 0,
        workerExecutionMs: Date.now() - workerStartedAt,
        includeStats: effectiveIncludeStats,
        fileCount: value.totalCount ?? value.files.length,
      });
      return value;
    })
    .catch((error) => {
      const terminalReason = fsGitStatusErrorCode(error);
      if (staleCached && canUseGitStatusStaleCache(error)) {
        recordFsWorkerMetric({
          commandType: 'fs.git_status',
          cacheStatus: 'stale',
          terminalReason,
          queueDepth: queueDepthAtDispatch,
          queueWaitMs: 0,
          workerExecutionMs: Date.now() - workerStartedAt,
          lateResultSkip: true,
          includeStats: effectiveIncludeStats,
          fileCount: staleCached.totalCount ?? staleCached.files.length,
        });
        return staleCached;
      }
      recordFsWorkerMetric({
        commandType: 'fs.git_status',
        cacheStatus: 'miss',
        terminalReason,
        queueDepth: queueDepthAtDispatch,
        queueWaitMs: 0,
        workerExecutionMs: Date.now() - workerStartedAt,
        includeStats: effectiveIncludeStats,
      });
      throw error;
    })
    .finally(() => {
      gitStatusResponseInflight.delete(inflightKey);
    });
  gitStatusResponseInflight.set(inflightKey, { promise, attached: 1 });
  return await promise;
}

async function loadFileGitDiffSnapshot(logicalPath: string, repoRoot: string, repoSignature: string, fileSignature: string): Promise<GitDiffSnapshot> {
  let diff = '';
  const repoRelativePath = toGitPath(nodePath.relative(repoRoot, logicalPath));
  try {
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD', '--', repoRelativePath], { cwd: repoRoot, timeout: 5000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    diff = stdout;
  } catch { /* ignore */ }
  if (!diff) {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--', repoRelativePath], { cwd: repoRoot, timeout: 5000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
      diff = stdout;
    } catch { /* ignore */ }
  }
  return { logicalPath, repoRoot, repoSignature, fileSignature, diff };
}

async function getFileGitDiffSnapshot(logicalPath: string): Promise<GitDiffSnapshot | null> {
  const context = await resolveRepoContext(nodePath.dirname(logicalPath));
  if (!context) return null;
  const fileSignature = await safeStatSignature(logicalPath);
  const cached = gitDiffCache.get(logicalPath);
  if (
    cached
    && cached.expiresAt > Date.now()
    && cached.value.repoSignature === context.repoSignature
    && cached.value.fileSignature === fileSignature
  ) {
    return cached.value;
  }
  const generation = getResourceGeneration(gitDiffGenerations, logicalPath);
  const inflightKey = `${logicalPath}::${context.repoSignature}::${fileSignature}::${generation}`;
  const inflight = gitDiffInflight.get(inflightKey);
  if (inflight) return await inflight;
  const promise = loadFileGitDiffSnapshot(logicalPath, context.repoRoot, context.repoSignature, fileSignature)
    .then(async (value) => {
      const currentContext = await resolveRepoContext(nodePath.dirname(logicalPath));
      const currentFileSignature = await safeStatSignature(logicalPath);
      if (
        getResourceGeneration(gitDiffGenerations, logicalPath) === generation
        && currentContext
        && currentContext.repoSignature === value.repoSignature
        && currentFileSignature === value.fileSignature
      ) {
        gitDiffCache.set(logicalPath, { value, expiresAt: Date.now() + GIT_DIFF_CACHE_TTL_MS });
      }
      return value;
    })
    .finally(() => {
      gitDiffInflight.delete(inflightKey);
    });
  gitDiffInflight.set(inflightKey, promise);
  return await promise;
}

function collectAffectedRepoRoots(targetPath: string): Set<string> {
  const affected = new Set<string>();
  for (const key of gitStatusCache.keys()) {
    if (isPathInside(key, targetPath)) affected.add(key);
  }
  for (const key of gitNumstatCache.keys()) {
    if (isPathInside(key, targetPath)) affected.add(key);
  }
  for (const key of gitStatusInflight.keys()) {
    const repoRoot = key.split('::')[0] ?? '';
    if (repoRoot && isPathInside(repoRoot, targetPath)) affected.add(repoRoot);
  }
  for (const key of gitNumstatInflight.keys()) {
    const repoRoot = key.split('::')[0] ?? '';
    if (repoRoot && isPathInside(repoRoot, targetPath)) affected.add(repoRoot);
  }
  for (const entry of gitStatusResponseCache.values()) {
    if (isPathInside(entry.value.repoRoot, targetPath)) affected.add(entry.value.repoRoot);
  }
  for (const key of gitStatusResponseInflight.keys()) {
    const repoRoot = key.split('::')[0] ?? '';
    if (repoRoot && isPathInside(repoRoot, targetPath)) affected.add(repoRoot);
  }
  for (const entry of repoContextCache.values()) {
    const repoRoot = entry.value?.repoRoot;
    if (repoRoot && isPathInside(repoRoot, targetPath)) affected.add(repoRoot);
  }
  return affected;
}

function invalidateGitCachesForPath(targetPath: string): void {
  const normalized = normalizeFsPath(targetPath);
  getDefaultPreviewReadCoordinator().invalidate(normalized);
  bumpResourceGeneration(gitDiffGenerations, normalized);
  for (const repoRoot of collectAffectedRepoRoots(normalized)) {
    bumpResourceGeneration(gitRepoGenerations, repoRoot);
  }
  gitDiffCache.delete(normalized);
  for (const key of gitDiffInflight.keys()) {
    if (key.startsWith(`${normalized}::`)) gitDiffInflight.delete(key);
  }
  for (const key of gitStatusCache.keys()) {
    if (isPathInside(key, normalized)) gitStatusCache.delete(key);
    if (isPathInside(key, normalized)) repoSignatureCache.delete(key);
  }
  for (const key of repoContextCache.keys()) {
    if (isPathInside(key, normalized)) repoContextCache.delete(key);
  }
  for (const key of gitNumstatCache.keys()) {
    if (isPathInside(key, normalized)) gitNumstatCache.delete(key);
    if (isPathInside(key, normalized)) repoSignatureCache.delete(key);
  }
  for (const [key, entry] of gitStatusResponseCache) {
    if (isPathInside(entry.value.repoRoot, normalized)) gitStatusResponseCache.delete(key);
  }
  for (const key of gitStatusInflight.keys()) {
    if (isPathInside(key.split('::')[0] ?? '', normalized)) gitStatusInflight.delete(key);
  }
  for (const key of gitNumstatInflight.keys()) {
    if (isPathInside(key.split('::')[0] ?? '', normalized)) gitNumstatInflight.delete(key);
  }
  for (const key of gitStatusResponseInflight.keys()) {
    if (isPathInside(key.split('::')[0] ?? '', normalized)) gitStatusResponseInflight.delete(key);
  }
}

export function __resetFsGitCachesForTests(): void {
  void __resetPreviewReadCoordinatorForTests();
  fsListCache.clear();
  fsListInflight.clear();
  fsListGenerations.clear();
  fileSearchCache.clear();
  fileSearchInflight.clear();
  fileSearchGenerations.clear();
  repoContextCache.clear();
  repoSignatureCache.clear();
  gitStatusCache.clear();
  gitStatusInflight.clear();
  gitNumstatCache.clear();
  gitNumstatInflight.clear();
  gitStatusResponseCache.clear();
  gitStatusResponseInflight.clear();
  gitDiffCache.clear();
  gitDiffInflight.clear();
  gitRepoGenerations.clear();
  gitDiffGenerations.clear();
  __resetFsGitStatusWorkerPoolForTests();
}

function filterRepoFilesForPath(files: GitStatusFile[], requestedPath: string): GitStatusFile[] {
  return files.filter((file) => isPathInside(requestedPath, file.path));
}

/** fs.git_status — return git modified file list for a directory */
async function handleFsGitStatus(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const summaryOnly = cmd.summaryOnly === true;
  const includeStats = !summaryOnly && cmd.includeStats === true;
  if (!rawPath || !requestId) return;
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: 'fs.git_status_response', requestId, path: rawPath, status: 'error', files: [], error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (isParticipant && await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
    try { serverLink.send({ type: 'fs.git_status_response', requestId, path: rawPath, status: 'error', files: [], error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);
  const requestContext = createFsListRequestContext(serverLink);

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => reject(new FsGitStatusPoolError('timeout')), GIT_STATUS_DEADLINE_MS);
    deadlineTimer.unref?.();
  });
  try {
    await Promise.race([handleFsGitStatusInner(resolved, rawPath, requestId, includeStats, summaryOnly, requestContext, sessionRoot.realRoot, isParticipant), deadline]);
  } catch (err) {
    const msg = fsGitStatusErrorCode(err);
    if (msg === FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_TIMEOUT) {
      invalidateGitCachesForPath(resolved);
    }
    // git not available or not a repo — return empty ok (not an error for the UI)
    const isNotRepo = msg.includes('not a git repository') || msg.includes('128');
    requestContext.send({ type: 'fs.git_status_response', requestId, path: rawPath, status: isNotRepo ? 'ok' : 'error', files: [], error: isNotRepo ? undefined : msg });
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    requestContext.markTerminal();
  }
}

async function handleFsGitStatusInner(
  resolved: string,
  rawPath: string,
  requestId: string,
  includeStats: boolean,
  summaryOnly: boolean,
  requestContext: FsListRequestContext,
  sessionRealRoot?: string,
  isParticipant = false,
): Promise<void> {
  const real = await fsRealpath(resolved);
  if (isParticipant && await isParticipantSensitiveRealPath(real, getParticipantPrivacyCheckOpts())) {
    requestContext.send({ type: 'fs.git_status_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
    return;
  }
  const allowed = isPathAllowed(real) && (!sessionRealRoot || isSameOrInsidePath(sessionRealRoot, real));
  if (!allowed) {
    requestContext.send({ type: 'fs.git_status_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH });
    return;
  }
  const snapshot = await getRepoGitStatusResponseSnapshot(real, includeStats, summaryOnly);
  const canonicalUploadRoot = isParticipant ? await resolveCanonicalUploadStorageRoot() : null;
  const visibleFiles = isParticipant
    ? (snapshot?.files ?? []).filter((f) => {
        const absFile = nodePath.resolve(real, f.path);
        return !isParticipantSensitivePath(f.path)
          && !isParticipantSensitivePath(absFile)
          && (!canonicalUploadRoot || !isSameOrInsideNormalizedRoot(canonicalUploadRoot, absFile));
      })
    : (snapshot?.files ?? []);
  requestContext.send({
    type: 'fs.git_status_response',
    requestId,
    path: rawPath,
    resolvedPath: real,
    status: 'ok',
    files: visibleFiles,
    ...(snapshot?.totalCount !== undefined ? { totalCount: snapshot.totalCount } : {}),
    ...(snapshot?.truncated !== undefined ? { truncated: snapshot.truncated } : {}),
  });
}

/** fs.git_diff — return git diff for a specific file */
async function handleFsGitDiff(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  if (!rawPath || !requestId) return;
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (isParticipant && await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
    try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);

  try {
    let allowedProbe = resolved;
    while (true) {
      try {
        allowedProbe = await fsRealpath(allowedProbe);
        break;
      } catch {
        const parent = nodePath.dirname(allowedProbe);
        if (parent === allowedProbe) throw new Error(`ENOENT: no such file or directory, realpath '${resolved}'`);
        allowedProbe = parent;
      }
    }
    const allowed = isPathAllowed(allowedProbe)
      && (!sessionRoot.realRoot || isSameOrInsidePath(sessionRoot.realRoot, allowedProbe));
    if (!allowed) {
      try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
      return;
    }
    if (isParticipant && await isParticipantSensitiveRealPath(allowedProbe, cwdOpts)) {
      try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
      return;
    }
    const snapshot = await getFileGitDiffSnapshot(resolved);
    const diff = snapshot?.diff ?? '';
    // Untracked files: no diff (nothing meaningful to compare against)
    try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, resolvedPath: resolved, status: 'ok', diff }); } catch { /* ignore */ }
  } catch (err) {
    try { serverLink.send({ type: 'fs.git_diff_response', requestId, path: rawPath, status: 'error', error: err instanceof Error ? err.message : String(err) }); } catch { /* ignore */ }
  }
}

/** fs.mkdir — create a directory */
async function handleFsMkdir(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  if (!rawPath || !requestId) return;
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok || sessionRoot.allowedRootIsFile) {
    try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: sessionRoot.ok ? FS_READ_ERROR_CODES.FORBIDDEN_PATH : sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (isParticipant && await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
    try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);

  // Check parent directory is in allowed roots
  const parent = nodePath.dirname(resolved);
  try {
    const realParent = await fsRealpath(parent);
    if (isParticipant && await isParticipantSensitiveRealPath(nodePath.join(realParent, nodePath.basename(resolved)), cwdOpts)) {
      try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
      return;
    }
    const allowed = isPathAllowed(realParent)
      && (!sessionRoot.realRoot || isSameOrInsidePath(sessionRoot.realRoot, realParent));
    if (!allowed) {
      try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
      return;
    }
  } catch {
    try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND }); } catch { /* ignore */ }
    return;
  }

  try {
    const { mkdir } = await import('fs/promises');
    await mkdir(resolved, { recursive: true });
    const real = await fsRealpath(resolved);
    if (!isPathAllowed(real) || (sessionRoot.realRoot && !isSameOrInsidePath(sessionRoot.realRoot, real))) {
      try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
      return;
    }
    invalidateFsListCachesForPath(real);
    invalidateFileSearchCachesForPath(real);
    try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, resolvedPath: real, status: 'ok' }); } catch { /* ignore */ }
  } catch (err) {
    try { serverLink.send({ type: 'fs.mkdir_response', requestId, path: rawPath, status: 'error', error: err instanceof Error ? err.message : String(err) }); } catch { /* ignore */ }
  }
}

/** Per-path serialization queue coordinating daemon fs.write, fs.rename, and fs.delete on target paths. */
async function canonicalMutationLockKey(rawPath: string): Promise<string> {
  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);
  let probe = resolved;
  const suffixParts: string[] = [];
  while (true) {
    try {
      const real = await fsRealpath(probe);
      if (typeof real === 'string' && real.length > 0) {
        return suffixParts.length > 0 ? nodePath.join(real, ...suffixParts) : real;
      }
    } catch {
      // fall through to nearest existing ancestor
    }
    const parent = nodePath.dirname(probe);
    if (parent === probe) return resolved;
    suffixParts.unshift(nodePath.basename(probe));
    probe = parent;
  }
}

/** fs.write — write a file (with optional mtime conflict detection) */
function getFsWriteErrorCode(err: unknown): string {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'EEXIST' || message.includes('EEXIST') || message.includes('file already exists')) return FS_WRITE_ERROR.FILE_EXISTS;
  if (code === 'ENOENT' || code === 'ENOTDIR' || message.includes('ENOENT') || message.includes('no such file')) return FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND;
  return FS_GENERIC_ERROR_CODES.INTERNAL_ERROR;
}

async function handleFsWrite(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const content = cmd.content as string | undefined;
  if (!rawPath || !requestId || content === undefined) {
    if (requestId) {
      try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath ?? '', status: 'error', error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }); } catch { /* ignore */ }
    }
    return;
  }

  const expectedMtime = typeof cmd.expectedMtime === 'number' ? cmd.expectedMtime : undefined;
  const expectedSize = typeof cmd.expectedSize === 'number' ? cmd.expectedSize : undefined;
  const expectedDev = typeof cmd.expectedDev === 'number' ? cmd.expectedDev : undefined;
  const expectedIno = typeof cmd.expectedIno === 'number' ? cmd.expectedIno : undefined;
  const requireExisting = cmd.requireExisting === true;
  const createOnly = cmd.createOnly === true;
  const isBase64 = cmd.encoding === 'base64';
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (isParticipant && await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
    try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);

  const writeBuffer = isBase64 ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8');

  // Size check first (cheap, before any I/O)
  if (writeBuffer.byteLength > FS_WRITE_MAX_BYTES) {
    try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE }); } catch { /* ignore */ }
    return;
  }

  let lockPaths = [
    resolved,
    ...(
      requireExisting
      || expectedMtime !== undefined
      || expectedSize !== undefined
      || expectedDev !== undefined
      || expectedIno !== undefined
        ? [await canonicalMutationLockKey(resolved)]
        : []
    ),
  ];

  for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
    let relockPaths: string[] | null = null;
    await withFsPathsMutationLock(lockPaths, async () => {
      // Determine if file exists inside the path lock so concurrent rename/delete cannot race between stat and open/write
      let fileExists = false;
      try {
        await fsStat(resolved);
        fileExists = true;
      } catch {
        fileExists = false;
      }

      if (fileExists) {
        // Existing file: realpath of target must be within FS_ALLOWED_ROOTS
        try {
          const real = await fsRealpath(resolved);
          const normalizedLocked = new Set(lockPaths.map((p) => nodePath.resolve(p)));
          const normalizedReal = nodePath.resolve(real);
          if (lockAttempt === 0 && !normalizedLocked.has(normalizedReal)) {
            relockPaths = [...lockPaths, normalizedReal];
            return;
          }
          const allowed = isPathAllowed(real)
            && (!sessionRoot.realRoot || isSameOrInsidePath(sessionRoot.realRoot, real));
          if (!allowed) {
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
            return;
          }
          if (isParticipant && (await isParticipantSensitiveRealPath(real, cwdOpts) || await isInsideCanonicalUploadRoot(real))) {
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
            return;
          }

          if (createOnly) {
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'error', error: FS_WRITE_ERROR.FILE_EXISTS }); } catch { /* ignore */ }
            return;
          }

          if (requireExisting) {
            // Non-creating handle open + fstat check on the open fd so concurrent delete cannot recreate
            // the file and concurrent swap/modification cannot pass stale path stat checks.
            const openFlags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0);
            let fh: Awaited<ReturnType<typeof fsOpen>>;
            try {
              fh = await fsOpen(real, openFlags);
            } catch (openErr) {
              const openCode = typeof openErr === 'object' && openErr !== null && 'code' in openErr
                ? String((openErr as { code?: unknown }).code)
                : '';
              const errCode = openCode === 'ENOENT'
                ? 'ENOENT'
                : openCode === 'ELOOP'
                  ? FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH
                  : getFsWriteErrorCode(openErr);
              try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: errCode }); } catch { /* ignore */ }
              return;
            }
            try {
              const stats = await fh.stat();
              const mtimeMismatch = expectedMtime !== undefined && stats.mtimeMs !== expectedMtime;
              const sizeMismatch = expectedSize !== undefined && stats.size !== expectedSize;
              const devMismatch = expectedDev !== undefined && typeof stats.dev === 'number' && stats.dev !== expectedDev;
              const inoMismatch = expectedIno !== undefined && typeof stats.ino === 'number' && stats.ino !== expectedIno;
              if (mtimeMismatch || sizeMismatch || devMismatch || inoMismatch) {
                let diskContent: string | undefined;
                try {
                  const diskBuf = await fh.readFile('utf-8');
                  diskContent = Buffer.byteLength(diskBuf, 'utf-8') > 1_048_576
                    ? diskBuf.slice(0, 1_048_576)
                    : diskBuf;
                } catch { /* ignore read errors for conflict content */ }
                try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'conflict', diskContent, diskMtime: stats.mtimeMs }); } catch { /* ignore */ }
                return;
              }
              await fh.truncate(0);
              let offset = 0;
              while (offset < writeBuffer.byteLength) {
                const { bytesWritten } = await fh.write(writeBuffer, offset, writeBuffer.byteLength - offset, offset);
                if (bytesWritten <= 0) throw new Error('short_write');
                offset += bytesWritten;
              }
              const newStats = await fh.stat();
              invalidateFsListCachesForPath(real);
              invalidateFileSearchCachesForPath(real);
              invalidateGitCachesForPath(real);
              try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'ok', mtime: newStats.mtimeMs }); } catch { /* ignore */ }
            } finally {
              await fh.close().catch(() => {});
            }
            return;
          }

          // Strict equality mtime / size / inode conflict check for standard overwrite path
          if (
            expectedMtime !== undefined
            || expectedSize !== undefined
            || expectedDev !== undefined
            || expectedIno !== undefined
          ) {
            const stats = await fsStat(real);
            const mtimeMismatch = expectedMtime !== undefined && stats.mtimeMs !== expectedMtime;
            const sizeMismatch = expectedSize !== undefined && stats.size !== expectedSize;
            const devMismatch = expectedDev !== undefined && typeof stats.dev === 'number' && stats.dev !== expectedDev;
            const inoMismatch = expectedIno !== undefined && typeof stats.ino === 'number' && stats.ino !== expectedIno;
            if (mtimeMismatch || sizeMismatch || devMismatch || inoMismatch) {
              // Read disk content (capped at 1MB)
              let diskContent: string | undefined;
              try {
                const diskBuf = await fsReadFileRaw(real, 'utf-8');
                diskContent = Buffer.byteLength(diskBuf, 'utf-8') > 1_048_576
                  ? diskBuf.slice(0, 1_048_576)
                  : diskBuf;
              } catch { /* ignore read errors for conflict content */ }
              try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'conflict', diskContent, diskMtime: stats.mtimeMs }); } catch { /* ignore */ }
              return;
            }
          }

          // Write the file preserving mode and inode
          if (isBase64) {
            await fsWriteFile(real, writeBuffer);
          } else {
            await fsWriteFile(real, content, 'utf-8');
          }
          const newStats = await fsStat(real);
          invalidateFsListCachesForPath(real);
          invalidateFileSearchCachesForPath(real);
          invalidateGitCachesForPath(real);
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'ok', mtime: newStats.mtimeMs }); } catch { /* ignore */ }
        } catch (err) {
          logger.warn({ requestId, errorCode: getFsWriteErrorCode(err) }, 'fs.write failed');
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: getFsWriteErrorCode(err) }); } catch { /* ignore */ }
        }
      } else {
        if (requireExisting) {
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: 'ENOENT' }); } catch { /* ignore */ }
          return;
        }
        if (sessionRoot.allowedRootIsFile) {
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
          return;
        }
        // New file: realpath of parent must be within FS_ALLOWED_ROOTS
        const parent = nodePath.dirname(resolved);
        try {
          const realParent = await fsRealpath(parent);
          const allowed = isPathAllowed(realParent)
            && (!sessionRoot.realRoot || isSameOrInsidePath(sessionRoot.realRoot, realParent));
          if (!allowed) {
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH }); } catch { /* ignore */ }
            return;
          }
          if (
            isParticipant
            && (
              await isParticipantSensitiveRealPath(nodePath.join(realParent, nodePath.basename(resolved)), cwdOpts)
              || await isInsideCanonicalUploadRoot(realParent)
            )
          ) {
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
            return;
          }
          try {
            const targetStats = await fsLstat(resolved);
            const error = targetStats.isSymbolicLink() ? FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH : FS_WRITE_ERROR.FILE_EXISTS;
            try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error }); } catch { /* ignore */ }
            return;
          } catch (err) {
            const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
            if (code !== 'ENOENT') throw err;
          }
          // Keep exclusive creation for both binary and UTF-8 text writes.
          if (isBase64) {
            await fsWriteFile(resolved, writeBuffer, { flag: 'wx' });
          } else {
            await fsWriteFile(resolved, content, { encoding: 'utf-8', flag: 'wx' });
          }
          const newStats = await fsStat(resolved);
          const real = await fsRealpath(resolved);
          invalidateFsListCachesForPath(real);
          invalidateFileSearchCachesForPath(real);
          invalidateGitCachesForPath(real);
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, resolvedPath: real, status: 'ok', mtime: newStats.mtimeMs }); } catch { /* ignore */ }
        } catch (err) {
          const errorCode = getFsWriteErrorCode(err);
          logger.warn({ requestId, errorCode }, 'fs.write failed');
          try { serverLink.send({ type: 'fs.write_response', requestId, path: rawPath, status: 'error', error: errorCode }); } catch { /* ignore */ }
        }
      }
    });
    if (!relockPaths) break;
    lockPaths = relockPaths;
  }
}

async function resolveExistingFsMutationTarget(
  rawPath: string,
  sessionRealRoot?: string,
  options?: { allowStagingNextToFileRoot?: boolean },
): Promise<
  | { ok: true; resolved: string; real: string }
  | { ok: false; error: string; resolved?: string }
> {
  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);
  try {
    const linkStats = await fsLstat(resolved);
    if (linkStats.isSymbolicLink()) {
      return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved };
    }
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
    return { ok: false, error: code === 'ENOENT' || code === 'ENOTDIR' ? FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND : FS_GENERIC_ERROR_CODES.INTERNAL_ERROR, resolved };
  }
  try {
    const real = await fsRealpath(resolved);
    if (!isPathAllowed(real)) return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved: real };
    if (sessionRealRoot && !isSameOrInsidePath(sessionRealRoot, real)) {
      const isAllowedStage = options?.allowStagingNextToFileRoot
        && nodePath.dirname(real) === nodePath.dirname(sessionRealRoot)
        && nodePath.basename(real).startsWith('.oo-stage-');
      if (!isAllowedStage) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved: real };
      }
    }
    return { ok: true, resolved, real };
  } catch {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND, resolved };
  }
}

async function resolveFsMutationDestination(
  rawPath: string,
  sessionRealRoot?: string,
  options?: { overwrite?: boolean; allowedRootIsFile?: boolean },
): Promise<
  | { ok: true; resolved: string; realParent: string }
  | { ok: false; error: string; resolved?: string }
> {
  const expanded = rawPath.startsWith('~') ? rawPath.replace(/^~/, homedir()) : rawPath;
  const resolved = nodePath.resolve(expanded);
  const parent = nodePath.dirname(resolved);
  try {
    const realParent = await fsRealpath(parent);
    if (!isPathAllowed(realParent)) return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved };
    if (sessionRealRoot) {
      if (options?.allowedRootIsFile) {
        if (nodePath.join(realParent, nodePath.basename(resolved)) !== sessionRealRoot) {
          return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved };
        }
      } else if (!isSameOrInsidePath(sessionRealRoot, realParent)) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved };
      }
    }
    try {
      const targetStats = await fsLstat(resolved);
      if (targetStats.isSymbolicLink()) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved };
      }
      if (!options?.overwrite || targetStats.isDirectory()) {
        return { ok: false, error: FS_WRITE_ERROR.FILE_EXISTS, resolved };
      }
      const realExisting = await fsRealpath(resolved);
      if (!isPathAllowed(realExisting)) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved: realExisting };
      }
      if (sessionRealRoot && !isSameOrInsidePath(sessionRealRoot, realExisting)) {
        return { ok: false, error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH, resolved: realExisting };
      }
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code !== 'ENOENT') return { ok: false, error: FS_GENERIC_ERROR_CODES.INTERNAL_ERROR, resolved };
    }
    return { ok: true, resolved, realParent };
  } catch {
    return { ok: false, error: FS_GENERIC_ERROR_CODES.PARENT_NOT_FOUND, resolved };
  }
}

async function handleFsRename(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const rawNewPath = cmd.newPath as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  const overwrite = cmd.overwrite === true;
  if (!rawPath || !rawNewPath || !requestId) {
    if (requestId) {
      try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath ?? '', newPath: rawNewPath, status: 'error', error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }); } catch { /* ignore */ }
    }
    return;
  }
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (
    isParticipant
    && (
      await isParticipantSensitiveRealPath(rawPath, cwdOpts)
      || await isParticipantSensitiveRealPath(rawNewPath, cwdOpts)
    )
  ) {
    try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const sourceLockKey = await canonicalMutationLockKey(rawPath);
  const destLockKey = await canonicalMutationLockKey(rawNewPath);
  let renameLockPaths = [sourceLockKey, destLockKey];

  for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
    let relockPaths: string[] | null = null;
    await withFsPathsMutationLock(renameLockPaths, async () => {
      const source = await resolveExistingFsMutationTarget(rawPath, sessionRoot.realRoot, {
        allowStagingNextToFileRoot: sessionRoot.allowedRootIsFile === true,
      });
      if (!source.ok) {
        try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, resolvedPath: source.resolved, status: 'error', error: source.error }); } catch { /* ignore */ }
        return;
      }
      const destination = await resolveFsMutationDestination(rawNewPath, sessionRoot.realRoot, {
        overwrite,
        allowedRootIsFile: sessionRoot.allowedRootIsFile === true,
      });
      if (!destination.ok) {
        try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, resolvedPath: destination.resolved, status: 'error', error: destination.error }); } catch { /* ignore */ }
        return;
      }
      const normalizedLocked = new Set(renameLockPaths.map((p) => nodePath.resolve(p)));
      const expandedPaths = [source.resolved, source.real, destination.resolved].map((p) => nodePath.resolve(p));
      if (lockAttempt === 0 && expandedPaths.some((p) => !normalizedLocked.has(p))) {
        relockPaths = [...renameLockPaths, ...expandedPaths];
        return;
      }
      const canonicalDest = nodePath.join(destination.realParent, nodePath.basename(destination.resolved));
      if (
        isParticipant
        && (
          await isParticipantSensitiveRealPath(source.real, cwdOpts)
          || await isParticipantSensitiveRealPath(canonicalDest, cwdOpts)
          || !(await assertParticipantSubtreeSafe(source.real, {
            ...cwdOpts,
            projectedDestinationRoot: canonicalDest,
          }))
          || (overwrite && (await fsLstat(destination.resolved).then(() => true, () => false)) && !(await assertParticipantSubtreeSafe(destination.resolved, cwdOpts)))
        )
      ) {
        try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, resolvedPath: source.real, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
        return;
      }

      const executeRename = async () => {
        try {
          const requireExisting = cmd.requireExisting === true;
          const expectedMtime = typeof cmd.expectedMtime === 'number' && Number.isFinite(cmd.expectedMtime) ? cmd.expectedMtime : undefined;
          const expectedSize = typeof cmd.expectedSize === 'number' && Number.isFinite(cmd.expectedSize) ? cmd.expectedSize : undefined;
          const expectedDev = typeof cmd.expectedDev === 'number' && Number.isFinite(cmd.expectedDev) ? cmd.expectedDev : undefined;
          const expectedIno = typeof cmd.expectedIno === 'number' && Number.isFinite(cmd.expectedIno) ? cmd.expectedIno : undefined;

          if (
            requireExisting
            || expectedMtime !== undefined
            || expectedSize !== undefined
            || expectedDev !== undefined
            || expectedIno !== undefined
          ) {
            let linkStats: Awaited<ReturnType<typeof fsLstat>> | null = null;
            try {
              linkStats = await fsLstat(destination.resolved);
            } catch (lstatErr) {
              const code = typeof lstatErr === 'object' && lstatErr !== null && 'code' in lstatErr
                ? String((lstatErr as { code?: unknown }).code)
                : '';
              if (code !== 'ENOENT') throw lstatErr;
            }
            if (linkStats?.isSymbolicLink()) {
              try {
                serverLink.send({
                  type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
                  requestId,
                  path: rawPath,
                  newPath: rawNewPath,
                  resolvedPath: destination.resolved,
                  status: 'error',
                  error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
                });
              } catch { /* ignore */ }
              return;
            }
          }

          const priorStats = (
            overwrite
            || requireExisting
            || expectedMtime !== undefined
            || expectedSize !== undefined
            || expectedDev !== undefined
            || expectedIno !== undefined
          )
            ? await fsStat(destination.resolved).catch(() => null)
            : null;

          if (requireExisting && !priorStats) {
            try {
              serverLink.send({
                type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
                requestId,
                path: rawPath,
                newPath: rawNewPath,
                resolvedPath: destination.resolved,
                status: 'error',
                error: 'ENOENT',
              });
            } catch { /* ignore */ }
            return;
          }
          if (priorStats) {
            const mtimeMismatch = expectedMtime !== undefined && priorStats.mtimeMs !== expectedMtime;
            const sizeMismatch = expectedSize !== undefined && priorStats.size !== expectedSize;
            const devMismatch = expectedDev !== undefined && typeof priorStats.dev === 'number' && priorStats.dev !== expectedDev;
            const inoMismatch = expectedIno !== undefined && typeof priorStats.ino === 'number' && priorStats.ino !== expectedIno;
            if (mtimeMismatch || sizeMismatch || devMismatch || inoMismatch) {
              try {
                serverLink.send({
                  type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
                  requestId,
                  path: rawPath,
                  newPath: rawNewPath,
                  resolvedPath: destination.resolved,
                  status: 'conflict',
                  diskMtime: priorStats.mtimeMs,
                });
              } catch { /* ignore */ }
              return;
            }
          }

          const consumedLease =
            consumeStagedTempFileLease(source.resolved)
            ?? consumeStagedTempFileLease(source.real);
          try {
            await fsRename(source.resolved, destination.resolved);
          } catch (renameErr) {
            if (consumedLease) {
              registerStagedTempFileLease(consumedLease);
            }
            throw renameErr;
          }
          const destReal = await fsRealpath(destination.resolved).catch(() => destination.resolved);
          relocateStagedTempFileLeasesUnderDirectory([
            { oldPrefix: source.resolved, newPrefix: destination.resolved },
            { oldPrefix: source.real, newPrefix: destReal },
          ]);
          if (priorStats) {
            await fsChmod(destination.resolved, priorStats.mode).catch(() => {});
          }
          const destStats = await fsStat(destination.resolved).catch(() => null);
          invalidateFsListCachesForPath(source.real);
          invalidateFsListCachesForPath(destination.resolved);
          invalidateFileSearchCachesForPath(source.real);
          invalidateFileSearchCachesForPath(destination.resolved);
          invalidateGitCachesForPath(source.real);
          invalidateGitCachesForPath(destination.resolved);
          try {
            serverLink.send({
              type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
              requestId,
              path: rawPath,
              newPath: rawNewPath,
              resolvedPath: destination.resolved,
              ...(destStats ? { mtime: destStats.mtimeMs } : {}),
              status: 'ok',
            });
          } catch { /* ignore */ }
        } catch (err) {
          logger.warn({ requestId, errorCode: getFsWriteErrorCode(err) }, 'fs.rename failed');
          try { serverLink.send({ type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId, path: rawPath, newPath: rawNewPath, status: 'error', error: getFsWriteErrorCode(err) }); } catch { /* ignore */ }
        }
      };

      await executeRename();
    });
    if (!relockPaths) break;
    renameLockPaths = relockPaths;
  }
}

async function handleFsDelete(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const rawPath = cmd.path as string | undefined;
  const requestId = cmd.requestId as string | undefined;
  if (!rawPath || !requestId) {
    if (requestId) {
      try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath ?? '', status: 'error', error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }); } catch { /* ignore */ }
    }
    return;
  }
  const isParticipant = isSharedParticipantActor(cmd.sharedActor);

  const sessionRoot = await resolveFsSessionRoot(cmd);
  if (!sessionRoot.ok) {
    try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, status: 'error', error: sessionRoot.error }); } catch { /* ignore */ }
    return;
  }
  const cwdOpts = getParticipantPrivacyCheckOpts();
  if (isParticipant && await isParticipantSensitiveRealPath(rawPath, cwdOpts)) {
    try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
    return;
  }

  const deleteLockKey = await canonicalMutationLockKey(rawPath);
  let deleteLockPaths = [deleteLockKey];
  for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
    let relockPaths: string[] | null = null;
    await withFsPathsMutationLock(deleteLockPaths, async () => {
      const target = await resolveExistingFsMutationTarget(rawPath, sessionRoot.realRoot, {
        allowStagingNextToFileRoot: sessionRoot.allowedRootIsFile === true,
      });
      if (!target.ok) {
        try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, resolvedPath: target.resolved, status: 'error', error: target.error }); } catch { /* ignore */ }
        return;
      }
      const normalizedLocked = new Set(deleteLockPaths.map((p) => nodePath.resolve(p)));
      const expandedPaths = [target.resolved, target.real].map((p) => nodePath.resolve(p));
      if (lockAttempt === 0 && expandedPaths.some((p) => !normalizedLocked.has(p))) {
        relockPaths = [...deleteLockPaths, ...expandedPaths];
        return;
      }
      if (
        isParticipant
        && !(await assertParticipantSubtreeSafe(target.real, cwdOpts))
      ) {
        try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, resolvedPath: target.real, status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }); } catch { /* ignore */ }
        return;
      }

      const consumedLease =
        consumeStagedTempFileLease(target.real)
        ?? consumeStagedTempFileLease(target.resolved);
      const consumedChildLeases = consumeStagedTempFileLeasesUnderDirectory([target.real, target.resolved]);
      try {
        await fsRm(target.real, { recursive: true, force: false });
        invalidateFsListCachesForPath(target.real);
        invalidateFileSearchCachesForPath(target.real);
        invalidateGitCachesForPath(target.real);
        try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, resolvedPath: target.real, status: 'ok' }); } catch { /* ignore */ }
      } catch (err) {
        if (getFsWriteErrorCode(err) !== 'ENOENT') {
          if (consumedLease) registerStagedTempFileLease(consumedLease);
          for (const childLease of consumedChildLeases) {
            registerStagedTempFileLease(childLease);
          }
        }
        logger.warn({ requestId, errorCode: getFsWriteErrorCode(err) }, 'fs.delete failed');
        try { serverLink.send({ type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId, path: rawPath, status: 'error', error: getFsWriteErrorCode(err) }); } catch { /* ignore */ }
      }
    });
    if (!relockPaths) break;
    deleteLockPaths = relockPaths;
  }
}

/** server.delete — remove credentials + service, then exit */
async function handleServerDelete(): Promise<void> {
  const { homedir } = await import('os');
  const { join } = await import('path');
  const { unlink, access } = await import('fs/promises');
  const { execSync } = await import('child_process');

  logger.info('server.delete received — self-destructing daemon');

  const { resolveImcodesHome } = await import('../util/windows-daemon-lock.js');
  const credsPath = join(resolveImcodesHome(), 'server.json');
  try { await unlink(credsPath); } catch { /* already gone */ }

  // Uninstall system service so daemon doesn't restart
  if (process.platform === 'darwin') {
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', 'imcodes.daemon.plist');
    try {
      await access(plistPath);
      execSync(`launchctl unload "${plistPath}" 2>/dev/null`, { stdio: 'ignore' });
      await unlink(plistPath);
    } catch { /* not installed or already removed */ }
  } else if (process.platform === 'linux') {
    try {
      execSync('systemctl --user disable --now imcodes 2>/dev/null', { stdio: 'ignore' });
    } catch { /* not installed */ }
  }

  logger.info('Daemon unbound — exiting');
  // Give the log a moment to flush before exiting
  setTimeout(() => process.exit(0), 500);
}

// ── Transport chat history replay ─────────────────────────────────────────────

async function handleTransportApprovalResponse(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionId = typeof cmd.sessionId === 'string' ? cmd.sessionId : undefined;
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const approved = typeof cmd.approved === 'boolean' ? cmd.approved : undefined;
  if (!sessionId || !requestId || approved === undefined) return;
  const runtime = getTransportRuntime(sessionId);
  if (!runtime) return;
  try {
    await runtime.respondApproval(requestId, approved);
    try {
      serverLink.send({
        type: TRANSPORT_MSG.APPROVAL_RESPONSE,
        sessionId,
        requestId,
        approved,
      });
    } catch {
      // ignore — daemon link disconnected
    }
  } catch (err) {
    logger.warn({ err, sessionId, requestId }, 'transport approval response failed');
  }
}

async function handleChatSubscribeReplay(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const sessionId = cmd.sessionId as string | undefined;
  if (!sessionId) return;
  if (isIncognitoSessionName(sessionId) || isIncognitoSession(getSession(sessionId))) return;
  try {
    const { replayTransportHistory, trimTransportHistoryEventsToReplayBudget } = await import('./transport-history.js');
    const events = trimTransportHistoryEventsToReplayBudget(sessionId, await replayTransportHistory(sessionId));
    if (events.length === 0) return;
    // Send history as a batch so the browser can render them before live events
    serverLink.send({ type: TRANSPORT_MSG.CHAT_HISTORY, sessionId, events });
    logger.debug({ sessionId, count: events.length }, 'Replayed transport chat history');
  } catch (err) {
    logger.debug({ sessionId, err }, 'Transport history replay failed');
  }
}

/** Handle provider.list_sessions — list remote sessions from a provider, materialize + respond. */
async function handleListProviderSessions(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const providerId = (cmd.providerId as string) || 'openclaw';
  try {
    // Materialize any new sessions (side-effectful — creates sessions/sub-sessions)
    if (providerId === 'openclaw') {
      const { syncOcSessions } = await import('./oc-session-sync.js');
      await syncOcSessions(serverLink).catch((e) => logger.warn({ err: e }, 'OC sync during refresh failed'));
    }
    const sessions = await listProviderSessions(providerId);
    // Send via sync_sessions — bridge handles this type: caches, persists to DB, and broadcasts to browsers
    serverLink.send({ type: 'provider.sync_sessions', providerId, sessions });
  } catch (err) {
    logger.warn({ err, providerId }, 'Failed to list provider sessions');
    serverLink.send({ type: 'provider.sync_sessions', providerId, sessions: [] });
  }
}

async function handleTransportListModels(
  cmd: Record<string, unknown>,
  serverLink: ServerLink,
): Promise<void> {
  const agentType = typeof cmd.agentType === 'string' ? cmd.agentType : '';
  const ccPreset = typeof cmd.ccPreset === 'string' ? cmd.ccPreset.trim() : '';
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : '';
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const force = cmd.force === true;
  const reply = (payload: {
    models: Array<{ id: string; name?: string; description?: string; free?: boolean; supportsReasoningEffort?: boolean; supportedEffortLevels?: readonly TransportEffortLevel[] }>;
    defaultModel?: string;
    isAuthenticated?: boolean;
    error?: string;
  }): void => {
    try {
      serverLink.send({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        agentType,
        ...(sessionName ? { sessionName } : {}),
        ...(ccPreset ? { ccPreset } : {}),
        ...(requestId ? { requestId } : {}),
        ...payload,
      });
    } catch { /* not connected */ }
  };
  try {
    const result = await getTransportListModels(cmd, agentType, force);
    reply(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, agentType }, 'transport.list_models failed');
    reply({ models: [], error: message });
  }
}

type TransportListModelsResult = {
  models: Array<{ id: string; name?: string; description?: string; free?: boolean; supportsReasoningEffort?: boolean; supportedEffortLevels?: readonly TransportEffortLevel[] }>;
  defaultModel?: string;
  isAuthenticated?: boolean;
  error?: string;
};

function resolveTransportListModelsCacheTtlMs(): number {
  const raw = process.env[TRANSPORT_LIST_MODELS_TTL_ENV];
  if (raw === undefined || raw.trim() === '') return TRANSPORT_LIST_MODELS_DEFAULT_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return TRANSPORT_LIST_MODELS_DEFAULT_TTL_MS;
  return Math.min(Math.trunc(parsed), TRANSPORT_LIST_MODELS_MAX_TTL_MS);
}

function transportListModelsCacheKey(cmd: Record<string, unknown>, agentType: string): string {
  const provider = typeof cmd.provider === 'string'
    ? cmd.provider
    : typeof cmd.providerId === 'string'
      ? cmd.providerId
      : '';
  const ccPreset = typeof cmd.ccPreset === 'string'
    ? normalizeCcPresetName(cmd.ccPreset)
    : '';
  return `${agentType}\0${provider}\0${ccPreset}`;
}

async function loadCcPresetModels(
  presetName: string,
  force: boolean,
): Promise<TransportListModelsResult> {
  const { getPresetModelCatalog } = await import('./cc-presets.js');
  const catalog = await getPresetModelCatalog(presetName, force);
  return {
    models: catalog.models,
    ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    isAuthenticated: true,
  };
}

async function loadTransportListModels(agentType: string, force: boolean): Promise<TransportListModelsResult> {
  let provider = getProvider(agentType);

  // Passive list-models requests come from model pickers and page hydration.
  // They must not start heavyweight provider runtimes; doing so on daemon
  // startup/reconnect can spawn Codex app-server/Copilot/Cursor processes before
  // the user has sent any message. Use a side-effect-free fallback unless the
  // caller explicitly forces a live probe.
  if (!provider && !force) return await loadPassiveTransportListModels(agentType);

  const canAutoConnectForModels =
    agentType === 'kimi-sdk'
    || agentType === HERMES_AGENT_PROVIDER_ID
    || agentType === 'grok-sdk'
    || agentType === AGY_SDK_PROVIDER_ID
    || agentType === 'opencode-sdk'
    || isClaudeCodeSdkAgentType(agentType)
    || agentType === 'codex-sdk'
    || agentType === 'copilot-sdk'
    || agentType === 'cursor-headless'
    || agentType === 'muse-code-sdk'
    || isCodeBuddyProviderId(agentType)
    || agentType === TRAE_CLI_PROVIDER_ID
    || agentType === DOUBAO_CLI_PROVIDER_ID;

  if (!provider && force && canAutoConnectForModels) {
    try {
      provider = await ensureProviderConnected(agentType, {});
    } catch (err) {
      if (agentType === HERMES_AGENT_PROVIDER_ID) {
        // Provider/spawn errors may contain tokens, command lines, environment
        // values, or local paths. Hermes failures cross an anonymous model
        // picker boundary, so persist only a bounded classification in logs.
        logger.debug({
          provider: agentType,
          failureClass: classifyHermesModelDiscoveryFailure(err),
        }, 'Hermes Agent auto-connect for model listing failed');
        return hermesModelDiscoveryFailure(err);
      }
      const failureClass = classifyHermesModelDiscoveryFailure(err);
      logger.debug({ provider: agentType, failureClass }, 'Auto-connect for model listing failed');
      const passive = await loadPassiveTransportListModels(agentType);
      return autoConnectModelDiscoveryFailure(agentType, failureClass, passive);
    }
  }

  if (provider && typeof provider.listModels === 'function') {
    const listed = await provider.listModels(force);
    if (agentType === AGY_SDK_PROVIDER_ID) {
      if (listed.models.length === 0 && !listed.error) {
        return {
          models: modelIdsToTransportModels(AGY_MODEL_IDS),
          defaultModel: AGY_DEFAULT_MODEL_ID,
          isAuthenticated: true,
        };
      }
      if (listed.models.some((model) => model.id === AGY_DEFAULT_MODEL_ID)) {
        return {
          ...listed,
          defaultModel: AGY_DEFAULT_MODEL_ID,
        };
      }
    }
    return listed;
  }
  if (agentType === 'qwen' || agentType === 'pi' || agentType === 'deepseek-harness' || canAutoConnectForModels) {
    return await loadPassiveTransportListModels(agentType);
  }
  return { models: [], error: `Unsupported agentType: ${agentType || '(missing)'}` };
}

type HermesModelDiscoveryFailureClass =
  | 'authentication'
  | 'rate_limited'
  | 'cli_unavailable_or_incompatible'
  | 'provider_failure';

function classifyHermesModelDiscoveryFailure(error: unknown): HermesModelDiscoveryFailureClass {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  if (code === PROVIDER_ERROR_CODES.AUTH_FAILED) return 'authentication';
  if (code === PROVIDER_ERROR_CODES.RATE_LIMITED) return 'rate_limited';
  if (code === PROVIDER_ERROR_CODES.CONFIG_ERROR || code === 'ENOENT') {
    return 'cli_unavailable_or_incompatible';
  }
  return 'provider_failure';
}

function hermesModelDiscoveryFailure(error: unknown): TransportListModelsResult {
  const failureClass = classifyHermesModelDiscoveryFailure(error);
  if (failureClass === 'authentication') {
    return {
      models: [],
      isAuthenticated: false,
      error: 'Hermes Agent authentication is required. Run `hermes model`, complete an official provider login, then refresh.',
    };
  }
  if (failureClass === 'rate_limited') {
    return {
      models: [],
      isAuthenticated: false,
      error: 'Hermes Agent model discovery is temporarily rate limited. Retry shortly.',
    };
  }
  if (failureClass === 'cli_unavailable_or_incompatible') {
    return {
      models: [],
      isAuthenticated: false,
      error: 'Hermes Agent CLI is unavailable or incompatible. Install or upgrade the official Hermes Agent, run `hermes model`, then refresh.',
    };
  }
  // Do not echo arbitrary provider/spawn text here: it can contain command
  // lines, paths or environment material. Hermes uses this bounded public
  // message and logs only the bounded failure classification above.
  return {
    models: [],
    isAuthenticated: false,
    error: 'Hermes Agent model discovery failed. Run `hermes model` to verify provider setup, then refresh.',
  };
}

function autoConnectModelDiscoveryFailure(
  agentType: string,
  failureClass: HermesModelDiscoveryFailureClass,
  passive: TransportListModelsResult,
): TransportListModelsResult {
  const base = passive.error ? { models: [] as TransportListModelsResult['models'] } : passive;
  if (failureClass === 'authentication') {
    if (agentType === DOUBAO_CLI_PROVIDER_ID) {
      return {
        ...base,
        isAuthenticated: false,
        error: 'Doubao CLI authentication is required. Run `doubao login`, then refresh.',
      };
    }
    return {
      ...base,
      isAuthenticated: false,
      error: `${agentType} authentication is required. Sign in or verify provider credentials, then refresh.`,
    };
  }
  if (failureClass === 'rate_limited') {
    return {
      ...base,
      error: `${agentType} model discovery is temporarily rate limited. Retry shortly.`,
    };
  }
  if (failureClass === 'cli_unavailable_or_incompatible') {
    if (agentType === CODEBUDDY_PROVIDER_IDS.CHINA) {
      return {
        ...base,
        error: `${agentType} runtime is unavailable or incompatible. If WorkBuddy includes only lite-wb, install the standalone codebuddy CLI. Otherwise verify the configured CLI supports ACP, then refresh.`,
      };
    }
    return {
      ...base,
      error: `${agentType} runtime is unavailable or incompatible. Verify provider setup, then refresh.`,
    };
  }
  return {
    ...base,
    error: `${agentType} model refresh failed. Verify provider setup, then refresh.`,
  };
}

function modelIdsToTransportModels(ids: readonly string[]): TransportListModelsResult['models'] {
  return ids.map((id) => ({ id }));
}

async function loadPassiveTransportListModels(agentType: string): Promise<TransportListModelsResult> {
  if (agentType === 'codex-sdk') {
    const cfg = await getCodexRuntimeConfig({ probe: false, useFileCatalogOnCold: true }).catch(() => undefined);
    const models = cfg?.models?.length
      ? cfg.models.map((model) => ({
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(model.supportsReasoningEffort ? { supportsReasoningEffort: true } : {}),
        ...(model.supportedEffortLevels?.length ? { supportedEffortLevels: model.supportedEffortLevels } : {}),
      }))
      : modelIdsToTransportModels(CODEX_MODEL_IDS);
    return {
      models,
      ...(cfg?.defaultModel !== undefined
        ? { defaultModel: cfg.defaultModel }
        : !cfg?.models?.length
          ? { defaultModel: selectLatestCodexSolModel(models) ?? CODEX_MODEL_IDS[0] }
          : {}),
      ...(cfg?.planLabel ? { isAuthenticated: true } : {}),
    };
  }
  if (isClaudeCodeSdkAgentType(agentType)) {
    return {
      models: modelIdsToTransportModels(CLAUDE_CODE_MODEL_IDS),
      defaultModel: CLAUDE_CODE_MODEL_IDS.includes(DEFAULT_CLAUDE_CODE_MODEL_ID)
        ? DEFAULT_CLAUDE_CODE_MODEL_ID
        : CLAUDE_CODE_MODEL_IDS[0],
    };
  }
  if (agentType === 'qwen') {
    return { models: modelIdsToTransportModels(QWEN_MODEL_IDS), defaultModel: QWEN_MODEL_IDS[0] };
  }
  if (agentType === 'copilot-sdk') {
    const { COPILOT_FALLBACK_MODEL_IDS } = await import('../agent/copilot-runtime-config.js');
    return {
      models: modelIdsToTransportModels(COPILOT_FALLBACK_MODEL_IDS),
      defaultModel: COPILOT_FALLBACK_MODEL_IDS[0],
    };
  }
  if (agentType === CODEBUDDY_PROVIDER_IDS.CHINA) {
    return {
      models: modelIdsToTransportModels(CODEBUDDY_CHINA_MODEL_FALLBACK),
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
    };
  }
  if (agentType === CODEBUDDY_PROVIDER_IDS.INTERNATIONAL) {
    return {
      models: modelIdsToTransportModels(CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK),
      defaultModel: CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK[0],
    };
  }
  if (agentType === 'muse-code-sdk') {
    return {
      models: modelIdsToTransportModels(MUSE_MODEL_IDS),
      defaultModel: MUSE_MODEL_IDS[0],
      isAuthenticated: true,
    };
  }
  if (agentType === AGY_SDK_PROVIDER_ID) {
    const provider = getProvider(AGY_SDK_PROVIDER_ID) as import('../agent/providers/agy-sdk.js').AgySdkProvider | undefined;
    const cached = provider?.getCachedModels?.();
    if (cached?.models?.length) {
      return cached.models.some((model) => model.id === AGY_DEFAULT_MODEL_ID)
        ? { ...cached, defaultModel: AGY_DEFAULT_MODEL_ID }
        : cached;
    }
    return {
      models: modelIdsToTransportModels(AGY_MODEL_IDS),
      defaultModel: AGY_DEFAULT_MODEL_ID,
      isAuthenticated: true,
    };
  }
  if (agentType === 'cursor-headless' || agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === 'grok-sdk'
    || agentType === 'deepseek-harness' || agentType === 'pi'
    || isTraeCliProviderId(agentType) || isDoubaoCliProviderId(agentType)) {
    // DeepSeek Harness resolves provider routes and model catalogues from its
    // own `~/.dsh` configuration; IM.codes advertises no static list.
    return { models: [] };
  }
  return { models: [], error: `Unsupported agentType: ${agentType || '(missing)'}` };
}

async function getTransportListModels(
  cmd: Record<string, unknown>,
  agentType: string,
  force: boolean,
): Promise<TransportListModelsResult> {
  const cacheKey = transportListModelsCacheKey(cmd, agentType);
  const now = Date.now();
  const ttlMs = resolveTransportListModelsCacheTtlMs();
  const generation = transportListModelsCacheGeneration;
  if (!force && ttlMs > 0) {
    const cached = transportListModelsCache.get(cacheKey);
    if (cached && cached.generation === generation && cached.expiresAt > now) return cached.value;
  }

  const inflightKey = `${cacheKey}\0${force ? 'force' : 'normal'}`;
  const inflight = transportListModelsInflight.get(inflightKey);
  if (inflight && inflight.generation === generation) return await inflight.promise;

  const ccPreset = typeof cmd.ccPreset === 'string' ? cmd.ccPreset.trim() : '';
  const loadPromise = CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(agentType) && ccPreset
    ? loadCcPresetModels(ccPreset, force)
    : loadTransportListModels(agentType, force);
  const promise = loadPromise
    .then((value) => {
      if (transportListModelsCacheGeneration !== generation) {
        recordTransportListModelsStaleCompletion({
          agentType,
          cacheKey,
          force,
          startedGeneration: generation,
          currentGeneration: transportListModelsCacheGeneration,
          result: value.error ? 'error' : 'ok',
        });
        return value;
      }
      if (ttlMs > 0 && !value.error) {
        transportListModelsCache.set(cacheKey, { value, expiresAt: Date.now() + ttlMs, generation });
      } else {
        transportListModelsCache.delete(cacheKey);
      }
      return value;
    })
    .finally(() => {
      const current = transportListModelsInflight.get(inflightKey);
      if (current?.promise === promise) transportListModelsInflight.delete(inflightKey);
    });
  transportListModelsInflight.set(inflightKey, { generation, promise });
  return await promise;
}

export function __resetTransportListModelsCacheForTests(): void {
  transportListModelsCache.clear();
  transportListModelsInflight.clear();
  transportListModelsCacheGeneration = 0;
}

function invalidateTransportListModelsCache(reason: string): void {
  transportListModelsCacheGeneration += 1;
  transportListModelsCache.clear();
  recordTransportListModelsStaleCompletion({
    reason,
    currentGeneration: transportListModelsCacheGeneration,
    result: 'invalidated',
  });
}

export function __invalidateTransportListModelsCacheForTests(reason = 'test'): void {
  invalidateTransportListModelsCache(reason);
}

export function __resolveTransportListModelsCacheTtlMsForTests(): number {
  return resolveTransportListModelsCacheTtlMs();
}

registerProviderAuthModelCacheInvalidator((reason) => {
  invalidateTransportListModelsCache(reason);
});

// ── File search tiebreakers for fzf (exported for unit testing) ──────────────

type FzfEntry = { item: string; positions: Set<number> };

/** Tiebreaker: prefer matches in the basename (filename) over directory path. */
export function fileSearchByBasenamePrefix(a: FzfEntry, b: FzfEntry): number {
  const getBasenameStart = (p: string) => {
    const trimmed = p.endsWith('/') ? p.slice(0, -1) : p;
    return Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1;
  };
  const aDiff = Math.min(...a.positions) - getBasenameStart(a.item);
  const bDiff = Math.min(...b.positions) - getBasenameStart(b.item);
  const aIsFilename = aDiff >= 0;
  const bIsFilename = bDiff >= 0;
  if (aIsFilename && !bIsFilename) return -1;
  if (!aIsFilename && bIsFilename) return 1;
  if (aIsFilename && bIsFilename) return aDiff - bDiff;
  return 0;
}

/** Tiebreaker: prefer matches closer to the end of the path. */
export function fileSearchByMatchPosFromEnd(a: FzfEntry, b: FzfEntry): number {
  const maxPosA = Math.max(-1, ...a.positions);
  const maxPosB = Math.max(-1, ...b.positions);
  return (a.item.length - maxPosA) - (b.item.length - maxPosB);
}

/** Tiebreaker: prefer shorter paths. */
export function fileSearchByLengthAsc(a: FzfEntry, b: FzfEntry): number {
  return a.item.length - b.item.length;
}

/** Reusable: fetch remote sessions from a provider. */
export async function listProviderSessions(providerId: string): Promise<Array<{ key: string; displayName?: string; agentId?: string; updatedAt?: number; percentUsed?: number }>> {
  return listProviderSessionsImpl(providerId);
}

// ── CC env presets ────────────────────────────────────────────────────────

async function handleCcPresetsList(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const { loadPresetsWithVersion } = await import('./cc-presets.js');
  const { presets, version } = await loadPresetsWithVersion();
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId.trim() : '';
  const sessionName = typeof cmd.sessionName === 'string' ? cmd.sessionName.trim() : '';
  serverLink.send({
    type: CC_PRESET_MSG.LIST_RESPONSE,
    ...(requestId ? { requestId } : {}),
    ...(sessionName ? { sessionName } : {}),
    presets,
    version,
  });
}

async function handleCcPresetsSave(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const presets = Array.isArray(cmd.presets) ? cmd.presets as CcPreset[] : undefined;
  const expectedVersion = typeof cmd.expectedVersion === 'string' ? cmd.expectedVersion : undefined;
  if (!presets) {
    serverLink.send({
      type: CC_PRESET_MSG.SAVE_RESPONSE,
      ...(requestId ? { requestId } : {}),
      ok: false,
      error: 'presets is required',
    });
    return;
  }
  const { CcPresetConflictError, savePresetsVersioned } = await import('./cc-presets.js');
  try {
    const saved = await savePresetsVersioned(presets, expectedVersion);
    serverLink.send({
      type: CC_PRESET_MSG.SAVE_RESPONSE,
      ...(requestId ? { requestId } : {}),
      ok: true,
      version: saved.version,
      presets: saved.presets,
    });
  } catch (err) {
    if (err instanceof CcPresetConflictError) {
      serverLink.send({
        type: CC_PRESET_MSG.SAVE_RESPONSE,
        ...(requestId ? { requestId } : {}),
        ok: false,
        conflict: true,
        version: err.currentVersion,
        presets: err.currentPresets,
        error: err.message,
      });
      return;
    }
    logger.error({ err }, 'Failed to save CC presets');
    serverLink.send({
      type: CC_PRESET_MSG.SAVE_RESPONSE,
      ...(requestId ? { requestId } : {}),
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleCcPresetsDiscoverModels(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const presetName = typeof cmd.presetName === 'string' ? cmd.presetName.trim() : '';
  if (!presetName) {
    serverLink.send({
      type: CC_PRESET_MSG.DISCOVER_MODELS_RESPONSE,
      ...(requestId ? { requestId } : {}),
      presetName,
      ok: false,
      error: 'presetName is required',
    });
    return;
  }

  const { getPreset, refreshPresetModels } = await import('./cc-presets.js');
  const preset = await getPreset(presetName);
  if (!preset) {
    serverLink.send({
      type: CC_PRESET_MSG.DISCOVER_MODELS_RESPONSE,
      ...(requestId ? { requestId } : {}),
      presetName,
      ok: false,
      error: `Preset "${presetName}" not found`,
    });
    return;
  }

  try {
    const catalog = await refreshPresetModels(preset.name);
    serverLink.send({
      type: CC_PRESET_MSG.DISCOVER_MODELS_RESPONSE,
      ...(requestId ? { requestId } : {}),
      presetName: catalog.preset.name,
      ok: true,
      preset: catalog.preset,
      models: catalog.models,
      endpoint: catalog.endpoint,
      ...(catalog.presets ? { presets: catalog.presets } : {}),
      ...(catalog.version ? { version: catalog.version } : {}),
    });
  } catch (error) {
    const { CcPresetDiscoveryStaleError, loadPresetsWithVersion, toSafeDiscoveryErrorMessage } = await import('./cc-presets.js');
    const message = toSafeDiscoveryErrorMessage(error);
    const latest = error instanceof CcPresetDiscoveryStaleError
      ? { presets: error.currentPresets, version: error.currentVersion }
      : await loadPresetsWithVersion();
    const normalizedName = normalizeCcPresetName(preset.name);
    const updatedPreset = latest.presets.find((item) => normalizeCcPresetName(item.name) === normalizedName);
    serverLink.send({
      type: CC_PRESET_MSG.DISCOVER_MODELS_RESPONSE,
      ...(requestId ? { requestId } : {}),
      presetName: updatedPreset?.name ?? preset.name,
      ok: false,
      error: message,
      ...(updatedPreset ? { preset: updatedPreset } : {}),
      presets: latest.presets,
      version: latest.version,
    });
  }
}

async function handleSharedContextRuntimeConfigApply(cmd: Record<string, unknown>): Promise<void> {
  const config = cmd.config as Record<string, unknown> | undefined;
  const normalized = normalizeSharedContextRuntimeConfig({
    modelSelectionMode: config?.modelSelectionMode === 'auto' || config?.modelSelectionMode === 'manual'
      ? config.modelSelectionMode
      : undefined,
    primaryContextBackend: typeof config?.primaryContextBackend === 'string' ? config.primaryContextBackend : undefined,
    primaryContextModel: typeof config?.primaryContextModel === 'string' ? config.primaryContextModel : undefined,
    primaryContextPreset: typeof config?.primaryContextPreset === 'string' ? config.primaryContextPreset : undefined,
    backupContextBackend: typeof config?.backupContextBackend === 'string' ? config.backupContextBackend : undefined,
    backupContextModel: typeof config?.backupContextModel === 'string' ? config.backupContextModel : undefined,
    backupContextPreset: typeof config?.backupContextPreset === 'string' ? config.backupContextPreset : undefined,
    memoryRecallMinScore: typeof config?.memoryRecallMinScore === 'number' ? config.memoryRecallMinScore : undefined,
    memoryScoringWeights: config?.memoryScoringWeights && typeof config.memoryScoringWeights === 'object'
      ? {
          similarity: typeof (config.memoryScoringWeights as Record<string, unknown>).similarity === 'number' ? (config.memoryScoringWeights as Record<string, unknown>).similarity as number : undefined,
          recency: typeof (config.memoryScoringWeights as Record<string, unknown>).recency === 'number' ? (config.memoryScoringWeights as Record<string, unknown>).recency as number : undefined,
          frequency: typeof (config.memoryScoringWeights as Record<string, unknown>).frequency === 'number' ? (config.memoryScoringWeights as Record<string, unknown>).frequency as number : undefined,
          project: typeof (config.memoryScoringWeights as Record<string, unknown>).project === 'number' ? (config.memoryScoringWeights as Record<string, unknown>).project as number : undefined,
        }
      : undefined,
    enablePersonalMemorySync: config?.enablePersonalMemorySync === true,
  });
  if (!normalized.primaryContextBackend || !normalized.primaryContextModel) {
    logger.warn({ cmd }, 'invalid shared-context runtime config apply command');
    return;
  }
  const { getContextModelConfig, setContextModelRuntimeConfig } = await import('../context/context-model-config.js');
  const wasSyncEnabled = getContextModelConfig().enablePersonalMemorySync === true;
  setContextModelRuntimeConfig(normalized);
  // If personal sync was just turned ON, re-queue all projections to ensure
  // any that were previously "replicated" while sync was off get sent.
  if (normalized.enablePersonalMemorySync && !wasSyncEnabled) {
    const { requeueAllForReplication } = await import('../context/processed-context-replication.js');
    await requeueAllForReplication();
  }
}

function handleMemoryFeatureConfigApply(cmd: Record<string, unknown>): void {
  const nextFlags = sanitizeMemoryFeatureFlagValues(cmd.flags);
  const previous = getRuntimeMemoryFeatureFlagValues() ?? {};
  setRuntimeMemoryFeatureFlagValues(nextFlags);
  if (
    previous[MEMORY_FEATURE_FLAGS_BY_NAME.skills] !== nextFlags[MEMORY_FEATURE_FLAGS_BY_NAME.skills]
    || previous[MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation] !== nextFlags[MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation]
  ) {
    publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
  }
}

async function handlePersonalMemoryQuery(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!requestId) return;
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({
      type: MEMORY_WS.PERSONAL_RESPONSE,
      requestId,
      stats: emptyMemoryStatsView(),
      records: [],
      pendingRecords: [],
      ...memoryManagementContextError(),
    });
    return;
  }
  const projectId = commandCanonicalRepoId(cmd) || commandString(cmd, 'projectId');
  const ownerUserId = ctx.userId;
  const projectionClass = cmd.projectionClass === 'recent_summary' || cmd.projectionClass === 'durable_memory_candidate' || cmd.projectionClass === 'master_summary'
    ? cmd.projectionClass
    : undefined;
  const query = typeof cmd.query === 'string' ? cmd.query.trim() : '';
  const limit = Math.max(1, Math.min(100, typeof cmd.limit === 'number' ? cmd.limit : 20));
  const includeArchived = cmd.includeArchived === true;
  const pendingArgs = {
    scope: 'personal' as const,
    userId: ownerUserId,
    includeLegacyPersonalOwner: true,
    projectId: projectId || undefined,
    query: query || undefined,
    limit,
  };
  const summaryArgs: ProcessedProjectionQuery = {
    scope: 'personal',
    userId: ownerUserId,
    includeLegacyPersonalOwner: true,
    projectId: projectId || undefined,
    projectionClass,
    includeArchived,
  };

  // These four context-store reads are independent of each other's results —
  // each only references another's value in its OWN error-fallback response,
  // never as an input — so fire them concurrently instead of one at a time.
  // Awaiting them in sequence was turning a request that just fills in two
  // count badges into up to 4 back-to-back worker RPC round-trips.
  const statsPromise = getContextStoreClient().run<ProcessedProjectionStats>('getProcessedProjectionStats', [{
    scope: 'personal',
    userId: ownerUserId,
    includeLegacyPersonalOwner: true,
    projectId: projectId || undefined,
    projectionClass,
    includeArchived,
  }], { priority: 'high' });
  const recordsPromise: Promise<unknown> = query
    ? searchLocalMemorySemanticForManagement({
      query,
      scope: 'personal',
      userId: ownerUserId,
      includeLegacyPersonalOwner: true,
      repo: projectId || undefined,
      // `projectionClass` is already validated to the 3 classes at its declaration.
      projectionClass: projectionClass as Parameters<typeof searchLocalMemorySemanticForManagement>[0]['projectionClass'],
      limit,
      includeArchived,
    })
    : getContextStoreClient().run<ProcessedContextProjection[]>('queryProcessedProjections', [{
      scope: 'personal',
      userId: ownerUserId,
      includeLegacyPersonalOwner: true,
      projectId: projectId || undefined,
      projectionClass,
      limit,
      includeArchived,
    } satisfies ProcessedProjectionQuery], { priority: 'high' });
  const pendingPromise = getContextStoreClient().run<ContextPendingEventView[]>('queryPendingContextEvents', [pendingArgs], { priority: 'high' });
  const projectsPromise = getContextStoreClient().run<ContextMemoryProjectView[]>('listMemoryProjectSummaries', [summaryArgs], { priority: 'high' });
  // An early return below (e.g. stats fails) must not leave a sibling
  // rejection unobserved — that crashes the daemon on Node's default
  // unhandledRejection policy. This does not affect the real `await`s below;
  // a promise's rejection is delivered to every handler attached to it.
  for (const settled of [statsPromise, recordsPromise, pendingPromise, projectsPromise]) settled.catch(() => {});

  let baseStats: ProcessedProjectionStats;
  try {
    baseStats = await statsPromise;
  } catch (error) {
    logger.warn({ error }, 'personal memory stats unavailable');
    sendPersonalMemoryUnavailable(serverLink, requestId, emptyMemoryStatsView(), error);
    return;
  }

  let records: Array<{
    id: string;
    scope: 'personal';
    projectId: string;
    ownerUserId?: string;
    createdByUserId?: string;
    updatedByUserId?: string;
    summary: string;
    projectionClass: 'recent_summary' | 'durable_memory_candidate' | 'master_summary';
    sourceEventCount: number;
    updatedAt: number;
    hitCount: number;
    lastUsedAt: number | undefined;
    status: 'active' | 'archived' | 'archived_dedup';
  }>;
  let matchedRecords: number;

  if (query) {
    // R5 management semantic read goes through the worker (bounded L3 RPC) too,
    // off the daemon main thread. Unlike R1, unavailable/timeout errors are
    // reported explicitly to the management surface instead of becoming a
    // successful empty recall.
    let semantic: Awaited<ReturnType<typeof searchLocalMemorySemanticForManagement>>;
    try {
      semantic = await recordsPromise as Awaited<ReturnType<typeof searchLocalMemorySemanticForManagement>>;
    } catch (error) {
      logger.warn({ error }, 'personal memory semantic query unavailable');
      sendPersonalMemoryUnavailable(serverLink, requestId, { ...baseStats, matchedRecords: 0 }, error);
      return;
    }
    records = semantic.items
      .filter((item) => item.type === 'processed' && item.scope === 'personal' && personalOwnerMatchesManagementUser(item.userId, ownerUserId))
      .map((item) => ({
        id: item.id,
        scope: 'personal' as const,
        projectId: item.projectId ?? '',
        ownerUserId: item.userId ?? ownerUserId,
        summary: item.summary,
        projectionClass: item.projectionClass ?? 'recent_summary',
        sourceEventCount: item.sourceEventCount ?? 0,
        updatedAt: item.updatedAt ?? item.createdAt,
        hitCount: item.hitCount ?? 0,
        lastUsedAt: item.lastUsedAt,
        status: item.status ?? 'active',
      }));
    matchedRecords = records.length;
  } else {
    try {
      records = (await recordsPromise as ProcessedContextProjection[]).map((projection) => ({
        id: projection.id,
        scope: projection.namespace.scope as 'personal',
        projectId: projection.namespace.projectId ?? '',
        ownerUserId: recordOwnerUserIdFromContent(projection.content, projection.namespace) ?? ownerUserId,
        createdByUserId: recordCreatedByUserIdFromContent(
          projection.content,
          recordOwnerUserIdFromContent(projection.content, projection.namespace) ?? ownerUserId,
        ),
        updatedByUserId: recordUpdatedByUserIdFromContent(projection.content),
        summary: projection.summary,
        projectionClass: projection.class,
        sourceEventCount: projection.sourceEventIds.length,
        updatedAt: projection.updatedAt,
        hitCount: projection.hitCount ?? 0,
        lastUsedAt: projection.lastUsedAt,
        status: projection.status ?? 'active' as const,
      }));
    } catch (error) {
      logger.warn({ error }, 'personal memory records unavailable');
      sendPersonalMemoryUnavailable(serverLink, requestId, baseStats, error);
      return;
    }
    matchedRecords = baseStats.matchedRecords;
  }

  const stats = {
    ...baseStats,
    matchedRecords,
  };
  let pendingRecords: ContextPendingEventView[];
  let projects: ContextMemoryProjectView[];
  try {
    [pendingRecords, projects] = await Promise.all([pendingPromise, projectsPromise]);
  } catch (error) {
    logger.warn({ error }, 'personal memory supplemental views unavailable');
    sendPersonalMemoryUnavailable(serverLink, requestId, stats, error);
    return;
  }
  // Any caller requesting short refs must consume handles issued by the daemon,
  // never values derived independently in UI code. Keep ordinary management-list
  // reads side-effect free; only an explicit includeShortRefs request registers
  // and persists handles.
  const referencedRecords = cmd.includeShortRefs === true
    ? attachMemoryShortRefs(records.map((record) => ({
        ...record,
        type: 'processed' as const,
      })))
    : [];
  const responseRecords = referencedRecords.length > 0
    ? records.map((record, index) => ({
        ...record,
        ...(referencedRecords[index]?.ref ? { ref: referencedRecords[index].ref } : {}),
      }))
    : records;
  serverLink.send({
    type: MEMORY_WS.PERSONAL_RESPONSE,
    requestId,
    stats,
    records: responseRecords,
    pendingRecords,
    projects,
  });
}

function commandString(cmd: Record<string, unknown>, key: string): string {
  const value = cmd[key];
  return typeof value === 'string' ? value.trim() : '';
}

function commandManagementContext(cmd: Record<string, unknown>): AuthenticatedMemoryManagementContext | null {
  const raw = cmd[MEMORY_MANAGEMENT_CONTEXT_FIELD];
  if (isAuthenticatedMemoryManagementContext(raw)) {
    const requestId = commandString(cmd, 'requestId');
    if (raw.source === 'server_bridge' && raw.requestId && requestId && raw.requestId !== requestId) {
      return null;
    }
    return {
      ...raw,
      actorId: raw.actorId.trim(),
      userId: raw.userId.trim(),
      boundProjects: raw.boundProjects ?? [],
    };
  }
  return null;
}

function commandCanonicalRepoId(cmd: Record<string, unknown>): string | undefined {
  return commandString(cmd, 'canonicalRepoId') || undefined;
}

function contextProjectHint(ctx: AuthenticatedMemoryManagementContext, projectDir?: string, canonicalRepoId?: string): {
  projectDir?: string;
  canonicalRepoId?: string;
  workspaceId?: string;
  orgId?: string;
} {
  const trimmedProjectDir = projectDir?.trim();
  const trimmedCanonicalRepoId = canonicalRepoId?.trim();
  const matched = trimmedCanonicalRepoId
    ? ctx.boundProjects?.find((project) => project.canonicalRepoId === trimmedCanonicalRepoId)
    : (trimmedProjectDir
      ? ctx.boundProjects?.find((project) => project.projectDir === trimmedProjectDir)
      : ctx.boundProjects?.[0]);
  return {
    projectDir: matched?.projectDir,
    canonicalRepoId: matched?.canonicalRepoId,
    workspaceId: matched?.workspaceId,
    orgId: matched?.orgId,
  };
}

function commandMemoryScope(cmd: Record<string, unknown>, fallback: MemoryScope): MemoryScope {
  const value = cmd.scope;
  return isMemoryScope(value) ? value : fallback;
}

function commandNamespace(cmd: Record<string, unknown>, fallbackScope: MemoryScope, ctx?: AuthenticatedMemoryManagementContext): ContextNamespace {
  const scope = commandMemoryScope(cmd, fallbackScope);
  const projectHint = ctx ? contextProjectHint(ctx, commandString(cmd, 'projectDir') || undefined, commandCanonicalRepoId(cmd)) : undefined;
  return {
    scope,
    userId: ctx?.userId || commandString(cmd, 'userId') || (scope === 'personal' || scope === 'user_private' ? DAEMON_LOCAL_PREFERENCE_USER_ID : undefined),
    projectId: ctx ? projectHint?.canonicalRepoId : commandString(cmd, 'projectId') || commandString(cmd, 'canonicalRepoId') || undefined,
    workspaceId: ctx ? projectHint?.workspaceId : commandString(cmd, 'workspaceId') || undefined,
    enterpriseId: ctx ? projectHint?.orgId : commandString(cmd, 'enterpriseId') || commandString(cmd, 'orgId') || undefined,
  };
}

function metadataUserId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function recordOwnerUserIdFromContent(content: Record<string, unknown>, namespace?: ContextNamespace): string | undefined {
  return metadataUserId(content.ownerUserId)
    ?? metadataUserId(content.ownedByUserId)
    ?? metadataUserId(content.userId)
    ?? (namespace && isOwnerPrivateMemoryScope(namespace.scope) ? metadataUserId(namespace.userId) : undefined);
}

function trustedRecordOwnerUserIdFromContent(content: Record<string, unknown>, namespace?: ContextNamespace): string | undefined {
  return metadataUserId(content.ownerUserId)
    ?? metadataUserId(content.ownedByUserId)
    ?? (namespace && isOwnerPrivateMemoryScope(namespace.scope) ? metadataUserId(namespace.userId) : undefined);
}

function recordCreatedByUserIdFromContent(content: Record<string, unknown>, fallbackOwnerUserId?: string): string | undefined {
  return metadataUserId(content.createdByUserId)
    ?? metadataUserId(content.authorUserId)
    ?? metadataUserId(content.createdBy)
    ?? fallbackOwnerUserId;
}

function trustedRecordCreatedByUserIdFromContent(content: Record<string, unknown>, fallbackOwnerUserId?: string): string | undefined {
  return metadataUserId(content.createdByUserId)
    ?? fallbackOwnerUserId;
}

function recordUpdatedByUserIdFromContent(content: Record<string, unknown>): string | undefined {
  return metadataUserId(content.updatedByUserId)
    ?? metadataUserId(content.lastEditedByUserId)
    ?? metadataUserId(content.updatedBy);
}

function recordOwnedOrCreatedByUser(content: Record<string, unknown>, namespace: ContextNamespace | undefined, userId: string): boolean {
  const ownerUserId = trustedRecordOwnerUserIdFromContent(content, namespace);
  const createdByUserId = trustedRecordCreatedByUserIdFromContent(content, ownerUserId);
  return ownerUserId === userId || createdByUserId === userId;
}

function preferenceOwnerFromObservation(observation: { content: Record<string, unknown> }): string | undefined {
  const explicitOwner = trustedRecordOwnerUserIdFromContent(observation.content);
  if (explicitOwner) return explicitOwner;

  // Older preference rows may predate explicit ownership metadata. Only
  // infer ownership from a recognized key with the matching private scope.
  const idempotencyKey = typeof observation.content.idempotencyKey === 'string' ? observation.content.idempotencyKey : '';
  const [prefix, owner, scopeKey] = idempotencyKey.split('\u0000');
  if ((prefix === PREFERENCE_IDEMPOTENCY_PREFIX || prefix === PREFERENCE_MCP_IDEMPOTENCY_PREFIX)
    && owner && scopeKey === PREFERENCE_INGEST_SCOPE + ':' + owner) {
    return owner;
  }
  return undefined;
}

function isVerifiedDaemonOwnerManagementContext(ctx: AuthenticatedMemoryManagementContext): boolean {
  if (ctx.isServerOwner === false) return false;
  const boundOwner = typeof ctx.serverId === 'string' ? getAuthenticatedCapabilityOwner(ctx.serverId) : undefined;
  if (boundOwner && boundOwner !== ctx.userId) return false;
  return ctx.source === 'local_daemon' || ctx.isServerOwner === true || boundOwner === ctx.userId;
}

function preferenceMatchesUser(ownerUserId: string | undefined, userId: string, allowDaemonLocal: boolean): boolean {
  if (ownerUserId === DAEMON_LOCAL_PREFERENCE_USER_ID) return allowDaemonLocal;
  return ownerUserId === userId;
}

function preferenceMatchesManagementUser(ownerUserId: string | undefined, ctx: AuthenticatedMemoryManagementContext): boolean {
  return preferenceMatchesUser(ownerUserId, ctx.userId,
    ownerUserId === DAEMON_LOCAL_PREFERENCE_USER_ID && isVerifiedDaemonOwnerManagementContext(ctx));
}

async function observationNamespace(namespaceId: string): Promise<ContextNamespace | undefined> {
  const namespaces = await getContextStoreClient().run<ContextNamespaceRow[]>('listContextNamespaces', []);
  return namespaces.find((namespace) => namespace.id === namespaceId);
}

function personalOwnerMatchesManagementUser(namespaceUserId: string | undefined, ownerUserId: string): boolean {
  return namespaceUserId === ownerUserId
    || !namespaceUserId?.trim()
    || namespaceUserId === DAEMON_LOCAL_PREFERENCE_USER_ID;
}

function managementContextCanAccessNamespace(namespace: ContextNamespace | undefined, ctx: AuthenticatedMemoryManagementContext): boolean {
  if (!namespace) return false;
  if (namespace.scope === 'user_private') {
    return preferenceMatchesManagementUser(namespace.userId, ctx);
  }
  const boundProjects = ctx.boundProjects ?? [];
  if (namespace.scope === 'personal') {
    if (!personalOwnerMatchesManagementUser(namespace.userId, ctx.userId)) return false;
    if (namespace.projectId) {
      if (boundProjects.length === 0) return true;
      return boundProjects.some((project) => project.canonicalRepoId === namespace.projectId);
    }
    return true;
  }
  if (namespace.scope === 'project_shared') {
    return Boolean(namespace.projectId && boundProjects.some((project) => project.canonicalRepoId === namespace.projectId));
  }
  if (namespace.scope === 'workspace_shared') {
    return Boolean(namespace.workspaceId && boundProjects.some((project) => project.workspaceId === namespace.workspaceId));
  }
  if (namespace.scope === 'org_shared') {
    return Boolean(namespace.enterpriseId && boundProjects.some((project) => project.orgId === namespace.enterpriseId));
  }
  return false;
}

function commandProjectBinding(
  cmd: Record<string, unknown>,
  ctx: AuthenticatedMemoryManagementContext,
): MemoryManagementBoundProject | undefined {
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const projectId = commandCanonicalRepoId(cmd);
  if (!projectDir && !projectId) return undefined;
  return (ctx.boundProjects ?? []).find((project) => (
    (!projectDir || project.projectDir === projectDir)
    && (!projectId || project.canonicalRepoId === projectId)
  ));
}

async function validateProjectScopedManagementBinding(
  cmd: Record<string, unknown>,
  ctx: AuthenticatedMemoryManagementContext,
): Promise<{ projectDir: string; canonicalRepoId: string; binding: MemoryManagementBoundProject } | { errorCode: MemoryManagementErrorCode }> {
  const projectDir = commandString(cmd, 'projectDir');
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!projectDir) return { errorCode: MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_DIR };
  if (!canonicalRepoId) return { errorCode: MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY };
  const binding = commandProjectBinding(cmd, ctx);
  if (!binding || binding.canonicalRepoId !== canonicalRepoId || binding.projectDir !== projectDir) {
    return { errorCode: MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH };
  }
  const stat = await fsStat(projectDir).catch(() => null);
  if (!stat?.isDirectory()) return { errorCode: MEMORY_MANAGEMENT_ERROR_CODES.INVALID_PROJECT_DIR };
  if (!(await validateCanonicalProjectIdentity(projectDir, canonicalRepoId))) {
    return { errorCode: MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH };
  }
  return { projectDir, canonicalRepoId, binding };
}

async function observationVisibleToManagementContext(
  observation: { scope: MemoryScope; namespaceId: string },
  ctx: AuthenticatedMemoryManagementContext,
): Promise<boolean> {
  return managementContextCanAccessNamespace(await observationNamespace(observation.namespaceId), ctx);
}

async function observationMutableByManagementContext(
  observation: { scope: MemoryScope; namespaceId: string; content: Record<string, unknown> },
  ctx: AuthenticatedMemoryManagementContext,
): Promise<boolean> {
  const namespace = await observationNamespace(observation.namespaceId);
  if (!managementContextCanAccessNamespace(namespace, ctx)) return false;
  if (isOwnerPrivateMemoryScope(observation.scope)) return true;
  if (isSharedProjectionScope(observation.scope)) {
    return ctx.role === 'workspace_admin'
      || ctx.role === 'org_admin'
      || recordOwnedOrCreatedByUser(observation.content, namespace, ctx.userId);
  }
  return false;
}

function projectionMutableByManagementContext(
  projection: { namespace: ContextNamespace; content: Record<string, unknown> },
  ctx: AuthenticatedMemoryManagementContext,
): boolean {
  const namespace = projection.namespace;
  if (!managementContextCanAccessNamespace(namespace, ctx)) return false;
  if (isOwnerPrivateMemoryScope(namespace.scope)) return true;
  if (isSharedProjectionScope(namespace.scope)) {
    return ctx.role === 'workspace_admin'
      || ctx.role === 'org_admin'
      || recordOwnedOrCreatedByUser(projection.content, namespace, ctx.userId);
  }
  return false;
}

function fingerprintKindForObservationClass(observationClass: string): 'preference' | 'skill' | 'decision' | 'note' {
  if (observationClass === 'preference') return 'preference';
  if (observationClass === 'skill_candidate') return 'skill';
  if (observationClass === 'decision') return 'decision';
  return 'note';
}

async function validateCanonicalProjectIdentity(projectDir: string, projectIdentity: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', '-v'], { cwd: projectDir, timeout: 3000 });
    const remotes = parseRemotes(stdout);
    const selected = remotes.find((remote) => remote.name === 'origin') ?? remotes[0];
    if (!selected) return false;
    const canonical = await processRecallRepositoryIdentityService.resolveAsync({ originUrl: selected.url });
    return canonical.key === projectIdentity.trim();
  } catch {
    return false;
  }
}

function observationText(content: Record<string, unknown>): string {
  if (typeof content.text === 'string') return content.text;
  if (typeof content.summary === 'string') return content.summary;
  if (typeof content.title === 'string') return content.title;
  return JSON.stringify(content);
}

function emptyMemoryStatsView(): ContextMemoryStatsView {
  return {
    totalRecords: 0,
    matchedRecords: 0,
    recentSummaryCount: 0,
    durableCandidateCount: 0,
    projectCount: 0,
    stagedEventCount: 0,
    dirtyTargetCount: 0,
    pendingJobCount: 0,
  };
}

function sendPersonalMemoryUnavailable(
  serverLink: ServerLink,
  requestId: string,
  stats: ContextMemoryStatsView = emptyMemoryStatsView(),
  error?: unknown,
): void {
  serverLink.send({
    type: MEMORY_WS.PERSONAL_RESPONSE,
    requestId,
    stats: { ...stats, localUnavailable: true },
    records: [],
    pendingRecords: [],
    projects: [],
    ...memoryManagementFailure(error),
  });
}

function memoryManagementError(code: MemoryManagementErrorCode): { errorCode: MemoryManagementErrorCode; error: string } {
  return { errorCode: code, error: code };
}

function memoryManagementFailure(error: unknown): { errorCode: MemoryManagementErrorCode; error: string } {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const unavailable = new Set<string>([
    CONTEXT_STORE_RPC_ERROR.unavailable,
    CONTEXT_STORE_RPC_ERROR.timeout,
    CONTEXT_STORE_RPC_ERROR.workerExit,
    CONTEXT_STORE_RPC_ERROR.workerError,
    CONTEXT_STORE_RPC_ERROR.overloaded,
    CONTEXT_STORE_RPC_ERROR.indeterminate,
  ]);
  return memoryManagementError(unavailable.has(code) || /context[- ]store (?:worker )?(?:unavailable|timeout|overloaded)/i.test(message)
    ? MEMORY_MANAGEMENT_ERROR_CODES.STORE_UNAVAILABLE
    : MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED);
}

function memoryManagementContextError(): { errorCode: MemoryManagementErrorCode; error: string } {
  incrementCounter('mem.management.unauthorized', { reason: 'missing_context' });
  return memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MANAGEMENT_REQUEST_UNROUTED);
}

function skillsFeatureEnabled(): boolean {
  return isMemoryFeatureEnabled(MEMORY_FEATURE_FLAGS_BY_NAME.skills);
}

function mdIngestFeatureEnabled(): boolean {
  return isMemoryFeatureEnabled(MD_INGEST_FEATURE_FLAG);
}

function observationStoreFeatureEnabled(): boolean {
  return isMemoryFeatureEnabled(MEMORY_FEATURE_FLAGS_BY_NAME.observationStore);
}

function processedMemoryManagementFeatureEnabled(): boolean {
  return observationStoreFeatureEnabled();
}

function buildMemoryFeatureAdminRecords() {
  const layers = readMemoryFeatureResolutionLayers();
  const requested = readRequestedMemoryFeatureFlags(layers);
  const effective = computeEffectiveMemoryFeatureFlags(requested);
  return MEMORY_FEATURE_FLAGS.map((flag) => {
    const definition = getMemoryFeatureFlagDefinition(flag);
    return {
      flag,
      requested: requested[flag] === true,
      enabled: effective[flag],
      source: featureFlagValueSource(flag, layers),
      envKey: memoryFeatureFlagEnvKey(flag),
      dependencies: definition.dependencies,
      dependencyBlocked: requested[flag] === true && !effective[flag]
        ? definition.dependencies.filter((dependency) => !effective[dependency])
        : [],
      disabledBehavior: definition.disabledBehavior,
    };
  });
}

function collectMemoryFeatureWithDependencies(flag: MemoryFeatureFlag, seen = new Set<MemoryFeatureFlag>()): Set<MemoryFeatureFlag> {
  if (seen.has(flag)) return seen;
  seen.add(flag);
  for (const dependency of getMemoryFeatureFlagDefinition(flag).dependencies) {
    collectMemoryFeatureWithDependencies(dependency, seen);
  }
  return seen;
}

function handleMemoryFeaturesQuery(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const requestId = commandString(cmd, 'requestId') || undefined;
  serverLink.send({
    type: MEMORY_WS.FEATURES_RESPONSE,
    requestId,
    records: buildMemoryFeatureAdminRecords(),
  });
}

function buildMemoryMcpProviderStatuses(): MemoryMcpProviderStatusView[] {
  return MEMORY_MCP_PROVIDER_IDS.map((providerId) => {
    const provider = getProvider(providerId);
    if (!provider) {
      return {
        providerId,
        status: MEMORY_MCP_STATUS.UNKNOWN,
        connected: false,
        degradedReasons: [MEMORY_MCP_PROVIDER_STATUS_REASON.PROVIDER_NOT_CONNECTED],
      };
    }
    const reported = provider.getMemoryMcpStatus?.();
    if (reported) {
      return {
        ...reported,
        providerId,
        connected: reported.connected ?? true,
        degradedReasons: reported.degradedReasons ?? [],
      };
    }
    return {
      providerId,
      status: MEMORY_MCP_STATUS.DEGRADED,
      connected: true,
      degradedReasons: [MEMORY_MCP_DEGRADED_REASON.STATUS_NOT_REPORTED],
    };
  });
}

function memoryMcpToolFamilyGate(): MemoryMcpToolFamilyGateView {
  const tools = [
    MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
    MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
    MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
    MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY,
    MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY,
    MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY,
    MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY,
    MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK,
    MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
    MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
  ];
  if (!isMcpFeatureEnabled(undefined, MCP_FEATURE_FLAGS_BY_NAME.memorySurface)) {
    return {
      family: MEMORY_MCP_TOOL_FAMILY.MEMORY,
      status: MEMORY_MCP_STATUS.DISABLED,
      enabled: false,
      disabledFlag: MEMORY_MCP_DISABLED_FLAGS.MEMORY_SURFACE,
      tools,
    };
  }
  const disabledFlags = [
    [MEMORY_FEATURE_FLAGS_BY_NAME.quickSearch, MEMORY_MCP_DISABLED_FLAGS.QUICK_SEARCH],
    [MEMORY_FEATURE_FLAGS_BY_NAME.observationStore, MEMORY_MCP_DISABLED_FLAGS.OBSERVATION_STORE],
    [MEMORY_FEATURE_FLAGS_BY_NAME.preferences, MEMORY_MCP_DISABLED_FLAGS.PREFERENCES],
  ] as const;
  const disabledMemoryFlags = disabledFlags
    .filter(([flag]) => !isMemoryFeatureEnabled(flag))
    .map(([, disabledFlag]) => disabledFlag);
  if (disabledMemoryFlags.length > 0) {
    return {
      family: MEMORY_MCP_TOOL_FAMILY.MEMORY,
      status: MEMORY_MCP_STATUS.DEGRADED,
      enabled: true,
      disabledFlag: disabledMemoryFlags[0],
      degradedReasons: disabledMemoryFlags,
      tools,
    };
  }
  return {
    family: MEMORY_MCP_TOOL_FAMILY.MEMORY,
    status: MEMORY_MCP_STATUS.READY,
    enabled: true,
    tools,
  };
}

function sendMcpToolFamilyGate(): MemoryMcpToolFamilyGateView {
  const enabled = isMcpFeatureEnabled(undefined, MCP_FEATURE_FLAGS_BY_NAME.sendDispatch);
  return {
    family: MEMORY_MCP_TOOL_FAMILY.SEND,
    status: enabled ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.DISABLED,
    enabled,
    ...(enabled ? {} : { disabledFlag: MEMORY_MCP_DISABLED_FLAGS.SEND_DISPATCH }),
    tools: [
      MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
      MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
      MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
      MEMORY_MCP_TOOL_NAMES.SEND_STOP,
      MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE,
    ],
  };
}

function cronMcpToolFamilyGate(): MemoryMcpToolFamilyGateView {
  const readEnabled = isMcpFeatureEnabled(undefined, MCP_FEATURE_FLAGS_BY_NAME.cronRead);
  const writeEnabled = isMcpFeatureEnabled(undefined, MCP_FEATURE_FLAGS_BY_NAME.cronWrite);
  const disabledFlags = [
    ...(readEnabled ? [] : [MEMORY_MCP_DISABLED_FLAGS.CRON_READ]),
    ...(writeEnabled ? [] : [MEMORY_MCP_DISABLED_FLAGS.CRON_WRITE]),
  ];
  return {
    family: MEMORY_MCP_TOOL_FAMILY.CRON,
    status: readEnabled && writeEnabled
      ? MEMORY_MCP_STATUS.READY
      : readEnabled || writeEnabled
        ? MEMORY_MCP_STATUS.DEGRADED
        : MEMORY_MCP_STATUS.DISABLED,
    enabled: readEnabled || writeEnabled,
    ...(disabledFlags[0] ? { disabledFlag: disabledFlags[0], degradedReasons: disabledFlags } : {}),
    tools: [
      MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
      MEMORY_MCP_TOOL_NAMES.CRON_LIST,
      MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
      MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
    ],
  };
}

function handleMemoryMcpStatusQuery(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  const requestId = commandString(cmd, 'requestId') || undefined;
  serverLink.send({
    type: MEMORY_WS.MCP_STATUS_RESPONSE,
    requestId,
    providers: buildMemoryMcpProviderStatuses(),
    toolFamilies: [
      memoryMcpToolFamilyGate(),
      sendMcpToolFamilyGate(),
      cronMcpToolFamilyGate(),
    ],
    recentCalls: [],
    updatedAt: Date.now(),
  });
}

function handleMemoryFeaturesSet(cmd: Record<string, unknown>, serverLink: ServerLink): void {
  // In normal server-backed operation the bridge consumes FEATURES_SET,
  // persists the account-level user-global config, and pushes
  // MEMORY_FEATURE_CONFIG_MSG.APPLY to every online daemon owned by that user.
  // This direct daemon write path is retained only as a local fallback for
  // legacy/offline control planes; it is not the primary UI persistence plane.
  const requestId = commandString(cmd, 'requestId') || undefined;
  const flag = commandString(cmd, 'flag');
  const enabled = cmd.enabled;
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({
      type: MEMORY_WS.FEATURES_SET_RESPONSE,
      requestId,
      success: false,
      ...memoryManagementContextError(),
    });
    return;
  }
  if (!isMemoryFeatureFlag(flag) || typeof enabled !== 'boolean') {
    serverLink.send({
      type: MEMORY_WS.FEATURES_SET_RESPONSE,
      requestId,
      success: false,
      ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.INVALID_FEATURE_FLAG),
    });
    return;
  }

  try {
    const updates: MemoryFeatureFlagValues = enabled
      ? Object.fromEntries([...collectMemoryFeatureWithDependencies(flag)].map((dependency) => [dependency, true])) as MemoryFeatureFlagValues
      : { [flag]: false };
    setPersistedMemoryFeatureFlagValues(updates);
    if (flag === MEMORY_FEATURE_FLAGS_BY_NAME.skills || flag === MEMORY_FEATURE_FLAGS_BY_NAME.skillAutoCreation) {
      publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
    }
    const records = buildMemoryFeatureAdminRecords();
    serverLink.send({
      type: MEMORY_WS.FEATURES_SET_RESPONSE,
      requestId,
      success: true,
      flag,
      requested: enabled,
      enabled: records.find((record) => record.flag === flag)?.enabled ?? false,
      records,
    });
  } catch (err) {
    logger.warn({ flag, enabled, err }, 'Failed to persist memory feature flag override');
    serverLink.send({
      type: MEMORY_WS.FEATURES_SET_RESPONSE,
      requestId,
      success: false,
      flag,
      requested: enabled,
      ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_CONFIG_WRITE_FAILED),
    });
  }
}

async function handleMemoryProjectResolve(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const projectDir = commandString(cmd, 'projectDir');
  const claimedCanonicalRepoId = commandCanonicalRepoId(cmd);
  const send = (payload: {
    success: boolean;
    status: MemoryProjectResolutionStatus;
    projectDir?: string;
    canonicalRepoId?: string;
    displayName?: string;
    error?: string;
    errorCode?: MemoryManagementErrorCode;
  }) => {
    serverLink.send({
      type: MEMORY_WS.PROJECT_RESOLVE_RESPONSE,
      requestId,
      ...payload,
    });
  };

  if (!projectDir) {
    send({
      success: false,
      status: 'invalid_dir',
      errorCode: MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_DIR,
    });
    return;
  }

  const requestedRealpath = await fsRealpath(projectDir).catch(() => undefined);
  const knownProjectDirs = listSessions()
    .map((session) => session.projectDir?.trim())
    .filter((value): value is string => Boolean(value));
  const knownProjectRealpaths = new Set<string>();
  for (const dir of knownProjectDirs) {
    const real = await fsRealpath(dir).catch(() => undefined);
    if (real) knownProjectRealpaths.add(real);
  }
  const isKnownProjectDir = knownProjectDirs.includes(projectDir)
    || Boolean(requestedRealpath && knownProjectRealpaths.has(requestedRealpath));
  if (!isKnownProjectDir) {
    send({
      success: false,
      status: 'unauthorized',
      projectDir,
      errorCode: MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH,
    });
    return;
  }

  const stat = await fsStat(projectDir).catch(() => null);
  if (!stat?.isDirectory()) {
    send({
      success: false,
      status: 'invalid_dir',
      projectDir,
      errorCode: MEMORY_MANAGEMENT_ERROR_CODES.INVALID_PROJECT_DIR,
    });
    return;
  }

  try {
    const repo = await detectRepo(projectDir);
    if (!repo.info?.remoteUrl) {
      const status: MemoryProjectResolutionStatus = repo.status === 'multiple_remotes'
        ? 'multiple_remotes'
        : repo.status === 'no_repo'
          ? 'no_repo'
          : repo.status === 'unauthorized'
            ? 'unauthorized'
            : 'error';
      send({
        success: false,
        status,
        projectDir,
        errorCode: status === 'unauthorized'
          ? MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH
          : MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY,
      });
      return;
    }

    const canonical = await processRecallRepositoryIdentityService.resolveAsync({
      cwd: projectDir,
      originUrl: repo.info.remoteUrl,
    });
    if (claimedCanonicalRepoId && claimedCanonicalRepoId !== canonical.key) {
      send({
        success: false,
        status: 'mismatch',
        projectDir,
        canonicalRepoId: canonical.key,
        displayName: `${repo.info.owner}/${repo.info.repo}`,
        errorCode: MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH,
      });
      return;
    }

    send({
      success: true,
      status: 'resolved',
      projectDir,
      canonicalRepoId: canonical.key,
      displayName: `${repo.info.owner}/${repo.info.repo}`,
    });
  } catch (error) {
    logger.warn({ error, projectDir }, 'memory project resolve failed');
    send({
      success: false,
      status: 'error',
      projectDir,
      errorCode: MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function resolveManagementPreferenceProjectKey(
  cmd: Record<string, unknown>,
  ctx: AuthenticatedMemoryManagementContext,
): string {
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!projectDir && !canonicalRepoId) {
    // Legacy client compatibility: only auto-scope when unambiguous (single bound project).
    if (ctx.boundProjects?.length === 1) {
      const only = ctx.boundProjects[0]!;
      return only.canonicalRepoId?.trim() || (only.projectDir?.trim() ? nodePath.basename(only.projectDir.trim()) : '');
    }
    return '';
  }
  const hint = contextProjectHint(ctx, projectDir, canonicalRepoId);
  if (hint.canonicalRepoId?.trim()) return hint.canonicalRepoId.trim();
  if (canonicalRepoId?.trim()) return canonicalRepoId.trim();
  if (hint.projectDir?.trim()) return nodePath.basename(hint.projectDir.trim());
  return '';
}

async function handleMemoryPreferencesQuery(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const userIdFilter = commandString(cmd, 'userId');
  if (!isPreferenceFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.PREF_RESPONSE, requestId, records: [], featureEnabled: false });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.PREF_RESPONSE, requestId, records: [], featureEnabled: true, ...memoryManagementContextError() });
    return;
  }
  if (!isVerifiedDaemonOwnerManagementContext(ctx)) {
    serverLink.send({ type: MEMORY_WS.PREF_RESPONSE, requestId, records: [], featureEnabled: true });
    return;
  }
  const projectKey = resolveManagementPreferenceProjectKey(cmd, ctx);
  const serverId = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  const isSharedHost = isDaemonHostConfirmedShared();
  void ensureLegacyPreferencesMigratedInBackground({ serverId, isSharedHost }).catch(() => {});
  try {
    const { records } = await listProjectIdentityPreferencesForManagement({
      userId: ctx.userId,
      projectKey,
      serverId,
      isSharedHost,
    });
    const filtered = userIdFilter
      ? records.filter((record) => userIdFilter === ctx.userId
        || (userIdFilter === DAEMON_LOCAL_PREFERENCE_USER_ID && isVerifiedDaemonOwnerManagementContext(ctx) && record.userId === userIdFilter))
      : records;
    serverLink.send({ type: MEMORY_WS.PREF_RESPONSE, requestId, records: filtered, featureEnabled: isPreferenceFeatureEnabled() });
  } catch (error) {
    logger.warn({ error }, 'memory preference query unavailable');
    serverLink.send({
      type: MEMORY_WS.PREF_RESPONSE,
      requestId,
      records: [],
      featureEnabled: true,
      localUnavailable: true,
      ...memoryManagementFailure(error),
    });
  }
}

async function handleMemoryPreferenceCreate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const text = commandString(cmd, 'text');
  if (!isPreferenceFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (!isVerifiedDaemonOwnerManagementContext(ctx)) {
    incrementCounter('mem.preferences.unauthorized_delete', { source: 'memory_management' });
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PREFERENCE_FORBIDDEN_OWNER) });
    return;
  }
  if (!text) {
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PREFERENCE_TEXT) });
    return;
  }
  const projectKey = resolveManagementPreferenceProjectKey(cmd, ctx);
  if (!projectKey) {
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY) });
    return;
  }
  const serverId = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  try {
    const result = await appendPreferenceToProjectIdentity({
      projectKey,
      text,
      serverId,
      isSharedHost: isDaemonHostConfirmedShared(),
    });
    if (result.status !== 'ok') {
      serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED), error: result.message });
      return;
    }
    incrementCounter(result.deduplicated ? 'mem.preferences.duplicate_ignored' : 'mem.preferences.persisted', { sendOrigin: 'interactive_user' });
    publishRuntimeMemoryCacheInvalidation({ kind: 'preference', userId: ctx.userId });
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: true, id: result.id });
  } catch (error) {
    logger.warn({ error }, 'memory preference management create failed');
    serverLink.send({ type: MEMORY_WS.PREF_CREATE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryPreferenceUpdate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const id = commandString(cmd, 'id');
  const text = commandString(cmd, 'text');
  if (!isPreferenceFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (!isVerifiedDaemonOwnerManagementContext(ctx)) {
    incrementCounter('mem.preferences.unauthorized_delete', { source: 'memory_management' });
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PREFERENCE_FORBIDDEN_OWNER) });
    return;
  }
  if (!id) {
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  if (!text) {
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PREFERENCE_TEXT) });
    return;
  }
  const projectKey = resolveManagementPreferenceProjectKey(cmd, ctx);
  if (!projectKey) {
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY) });
    return;
  }
  const serverId = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  try {
    const updated = await updateProjectIdentityPreferenceForManagement({
      id,
      text,
      projectKey,
      serverId,
      isSharedHost: isDaemonHostConfirmedShared(),
    });
    if (updated.status === 'not_found') {
      serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PREFERENCE_NOT_FOUND) });
      return;
    }
    if (updated.status !== 'ok') {
      serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED), ...(updated.reason ? { error: updated.reason } : {}) });
      return;
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'preference', userId: ctx.userId });
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: true, id: updated.id });
  } catch (error) {
    logger.warn({ error }, 'memory preference management update failed');
    serverLink.send({ type: MEMORY_WS.PREF_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryPreferenceDelete(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const id = commandString(cmd, 'id');
  if (!isPreferenceFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (!isVerifiedDaemonOwnerManagementContext(ctx)) {
    incrementCounter('mem.preferences.unauthorized_delete', { source: 'memory_management' });
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PREFERENCE_FORBIDDEN_OWNER) });
    return;
  }
  if (!id) {
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  const projectKey = resolveManagementPreferenceProjectKey(cmd, ctx);
  if (!projectKey) {
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY) });
    return;
  }
  const serverId = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  try {
    const delResult = await deleteProjectIdentityPreferenceForManagement({
      id,
      projectKey,
      serverId,
      isSharedHost: isDaemonHostConfirmedShared(),
    });
    if (delResult.status === 'not_found') {
      serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PREFERENCE_NOT_FOUND) });
      return;
    }
    if (delResult.status !== 'ok') {
      serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED), ...(delResult.reason ? { error: delResult.reason } : {}) });
      return;
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'preference', userId: ctx.userId });
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: delResult.deleted });
  } catch (error) {
    logger.warn({ error }, 'memory preference management delete failed');
    serverLink.send({ type: MEMORY_WS.PREF_DELETE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

function skillAdminRecord(entry: import('../../shared/skill-registry-types.js').SkillRegistryEntry) {
  return {
    key: entry.key,
    layer: entry.layer,
    name: entry.metadata.name,
    category: entry.metadata.category,
    description: entry.metadata.description,
    displayPath: entry.displayPath,
    uri: entry.uri,
    fingerprint: entry.fingerprint,
    updatedAt: entry.updatedAt,
    enforcement: entry.enforcement,
    project: entry.project,
  };
}

async function handleMemorySkillsQuery(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!skillsFeatureEnabled()) {
    serverLink.send({
      type: MEMORY_WS.SKILL_RESPONSE,
      requestId,
      entries: [],
      sourceCounts: {},
      featureEnabled: false,
    });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.SKILL_RESPONSE, requestId, entries: [], sourceCounts: {}, featureEnabled: true, ...memoryManagementContextError() });
    return;
  }
  if (projectDir || canonicalRepoId) {
    const validation = await validateProjectScopedManagementBinding(cmd, ctx);
    if ('errorCode' in validation) {
      serverLink.send({ type: MEMORY_WS.SKILL_RESPONSE, requestId, entries: [], sourceCounts: {}, featureEnabled: true, ...memoryManagementError(validation.errorCode) });
      return;
    }
  }
  const { ensureFreshSkillRegistries } = await import('../context/skill-registry-builder.js');
  const refreshed = ensureFreshSkillRegistries({ projectDir });
  if (refreshed.rebuiltUser || refreshed.rebuiltProject) {
    publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
  }
  const { getSkillRegistryManagementSnapshot } = await import('../context/skill-registry.js');
  const snapshot = getSkillRegistryManagementSnapshot({ projectDir });
  serverLink.send({
    type: MEMORY_WS.SKILL_RESPONSE,
    requestId,
    entries: snapshot.entries.map(skillAdminRecord),
    sourceCounts: snapshot.sourceCounts,
    featureEnabled: skillsFeatureEnabled(),
  });
}

async function handleMemorySkillsRebuild(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!skillsFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.SKILL_REBUILD_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.SKILL_REBUILD_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (projectDir || canonicalRepoId) {
    const validation = await validateProjectScopedManagementBinding(cmd, ctx);
    if ('errorCode' in validation) {
      serverLink.send({ type: MEMORY_WS.SKILL_REBUILD_RESPONSE, requestId, success: false, ...memoryManagementError(validation.errorCode) });
      return;
    }
  }
  try {
    const { buildProjectSkillRegistry, buildUserSkillRegistry } = await import('../context/skill-registry-builder.js');
    const user = buildUserSkillRegistry();
    const project = projectDir ? buildProjectSkillRegistry({ projectDir }) : undefined;
    publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
    serverLink.send({
      type: MEMORY_WS.SKILL_REBUILD_RESPONSE,
      requestId,
      success: true,
      userCount: user.entries.length,
      projectCount: project?.entries.length ?? 0,
    });
  } catch (error) {
    logger.warn({ error }, 'memory skill registry rebuild failed');
    serverLink.send({ type: MEMORY_WS.SKILL_REBUILD_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemorySkillRead(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const key = commandString(cmd, 'key');
  const layer = commandString(cmd, 'layer');
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!skillsFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (projectDir || canonicalRepoId) {
    const validation = await validateProjectScopedManagementBinding(cmd, ctx);
    if ('errorCode' in validation) {
      serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementError(validation.errorCode) });
      return;
    }
  }
  try {
    const { getSkillRegistryManagementSnapshot } = await import('../context/skill-registry.js');
    const entry = getSkillRegistryManagementSnapshot({ projectDir }).entries.find((candidate) => (
      candidate.key === key && candidate.layer === layer
    ));
    if (!entry?.path) {
      serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.SKILL_PATH_NOT_READABLE) });
      return;
    }
    let managedPath;
    try {
      const { assertReadableSkillPathSync } = await import('../context/managed-skill-path.js');
      managedPath = assertReadableSkillPathSync({ path: entry.path, projectDir, maxBytes: SKILL_MAX_BYTES });
    } catch (error) {
      const code = error instanceof ManagedSkillPathError && error.reason === 'oversize'
        ? MEMORY_MANAGEMENT_ERROR_CODES.SKILL_FILE_TOO_LARGE
        : MEMORY_MANAGEMENT_ERROR_CODES.SKILL_PATH_NOT_READABLE;
      serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementError(code) });
      return;
    }
    const content = await fsReadFileRaw(managedPath.realPath, 'utf8');
    serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: true, key, layer, content });
  } catch (error) {
    logger.warn({ error }, 'memory skill preview failed');
    serverLink.send({ type: MEMORY_WS.SKILL_READ_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemorySkillDelete(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const key = commandString(cmd, 'key');
  const layer = commandString(cmd, 'layer');
  const projectDir = commandString(cmd, 'projectDir') || undefined;
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!skillsFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (projectDir || canonicalRepoId) {
    const validation = await validateProjectScopedManagementBinding(cmd, ctx);
    if ('errorCode' in validation) {
      serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(validation.errorCode) });
      return;
    }
  }
  try {
    const { getSkillRegistryManagementSnapshot, getSkillRegistryPathsForManagement, writeSkillRegistryManagementSnapshot } = await import('../context/skill-registry.js');
    const snapshot = getSkillRegistryManagementSnapshot({ projectDir });
    const entry = snapshot.entries.find((candidate) => candidate.key === key && candidate.layer === layer);
    if (!entry?.path) {
      serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.SKILL_NOT_FOUND) });
      return;
    }
    let managedPath;
    try {
      managedPath = assertManagedSkillPathSync({ path: entry.path, projectDir });
    } catch (error) {
      serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.SKILL_OUTSIDE_MANAGED_ROOTS) });
      return;
    }
    const rootKind = managedPath.rootKind;
    await fsUnlink(managedPath.realPath).catch((error) => {
      const code = typeof error === 'object' && error && 'code' in error ? String((error as { code?: unknown }).code) : '';
      if (code !== 'ENOENT') throw error;
    });
    const { assertReadableSkillPathSync } = await import('../context/managed-skill-path.js');
    const paths = getSkillRegistryPathsForManagement({ projectDir });
    if (rootKind === 'user') {
      writeSkillRegistryManagementSnapshot(paths.user, snapshot.entries.filter((candidate) => {
        try {
          if (candidate.path && assertReadableSkillPathSync({ path: candidate.path, projectDir }).rootKind !== 'user') return false;
        } catch {
          return false;
        }
        return !(candidate.key === key && candidate.layer === layer && candidate.path === entry.path);
      }));
    } else if (paths.project) {
      writeSkillRegistryManagementSnapshot(paths.project, snapshot.entries.filter((candidate) => {
        try {
          if (candidate.path && assertReadableSkillPathSync({ path: candidate.path, projectDir }).rootKind !== 'project') return false;
        } catch {
          return false;
        }
        return !(candidate.key === key && candidate.layer === layer && candidate.path === entry.path);
      }));
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
    serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: true });
  } catch (error) {
    logger.warn({ error }, 'memory skill delete failed');
    serverLink.send({ type: MEMORY_WS.SKILL_DELETE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryMarkdownIngestRun(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const projectDir = commandString(cmd, 'projectDir');
  const projectIdentity = commandCanonicalRepoId(cmd);
  if (!mdIngestFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementContextError() });
    return;
  }
  if (!projectDir) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_DIR) });
    return;
  }
  if (!projectIdentity) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY) });
    return;
  }
  const stat = await fsStat(projectDir).catch(() => null);
  if (!stat?.isDirectory()) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.INVALID_PROJECT_DIR) });
    return;
  }
  if (!(await validateCanonicalProjectIdentity(projectDir, projectIdentity))) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH) });
    return;
  }
  if (!commandProjectBinding(cmd, ctx)) {
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PROJECT_IDENTITY_MISMATCH) });
    return;
  }
  try {
    const namespace = commandNamespace(cmd, 'personal', ctx);
    const { runMarkdownMemoryIngest } = await import('../context/md-ingest-worker.js');
    const result = await runMarkdownMemoryIngest({ projectDir, namespace, actorUserId: ctx.actorId });
    if (result.droppedReason === 'unsupported_scope') {
      serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.UNSUPPORTED_MD_INGEST_SCOPE), ...result });
      return;
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'md_ingest', projectDir, namespace });
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: true, featureEnabled: true, ...result });
  } catch (error) {
    logger.warn({ error }, 'manual markdown memory ingest failed');
    serverLink.send({ type: MEMORY_WS.MD_INGEST_RUN_RESPONSE, requestId, success: false, featureEnabled: true, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryObservationsQuery(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const scope = isMemoryScope(cmd.scope) ? cmd.scope : undefined;
  const observationClass = commandString(cmd, 'class');
  if (!observationStoreFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_RESPONSE, requestId, records: [], featureEnabled: false });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_RESPONSE, requestId, records: [], featureEnabled: true, ...memoryManagementContextError() });
    return;
  }
  const limit = Math.max(1, Math.min(200, typeof cmd.limit === 'number' ? cmd.limit : 50));
  const client = getContextStoreClient();
  const namespacesById = new Map<string, ContextNamespaceRow>();
  let observations: ContextObservationRow[];
  try {
    for (const namespace of await client.run<ContextNamespaceRow[]>('listContextNamespaces', [])) {
      if (managementContextCanAccessNamespace(namespace, ctx)) {
        namespacesById.set(namespace.id, namespace);
      }
    }
    observations = await client.run<ContextObservationRow[]>('listContextObservations', [{
      namespaceIds: [...namespacesById.keys()],
      scope,
      class: isObservationClass(observationClass) ? observationClass : undefined,
      limit,
    }]);
  } catch (error) {
    logger.warn({ error }, 'memory observation query unavailable');
    serverLink.send({
      type: MEMORY_WS.OBSERVATION_RESPONSE,
      requestId,
      records: [],
      featureEnabled: true,
      localUnavailable: true,
      ...memoryManagementFailure(error),
    });
    return;
  }
  const records = observations
    .map((observation) => {
      const namespace = namespacesById.get(observation.namespaceId);
      const ownerUserId = trustedRecordOwnerUserIdFromContent(observation.content, namespace);
      const createdByUserId = recordCreatedByUserIdFromContent(observation.content, ownerUserId);
      return {
        id: observation.id,
        scope: observation.scope,
        class: observation.class,
        origin: observation.origin,
        state: observation.state,
        ownerUserId,
        createdByUserId,
        updatedByUserId: recordUpdatedByUserIdFromContent(observation.content) ?? createdByUserId,
        text: observationText(observation.content),
        fingerprint: observation.fingerprint,
        namespaceId: observation.namespaceId,
        projectionId: observation.projectionId,
        createdAt: observation.createdAt,
        updatedAt: observation.updatedAt,
      };
    });
  serverLink.send({ type: MEMORY_WS.OBSERVATION_RESPONSE, requestId, records, featureEnabled: observationStoreFeatureEnabled() });
}

async function handleMemoryObservationUpdate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const observationId = commandString(cmd, 'id');
  const text = commandString(cmd, 'text');
  const expectedFromScope = isMemoryScope(cmd.expectedFromScope) ? cmd.expectedFromScope : undefined;
  if (!observationStoreFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (!observationId) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  if (!text) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_OBSERVATION_TEXT) });
    return;
  }
  if (!expectedFromScope) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_EXPECTED_FROM_SCOPE) });
    return;
  }
  try {
    const observation = (await getContextStoreClient().run<ContextObservationRow[]>('listContextObservations', [])).find((candidate) => candidate.id === observationId);
    if (!observation) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_NOT_FOUND) });
      return;
    }
    if (observation.scope !== expectedFromScope) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_FROM_SCOPE_MISMATCH) });
      return;
    }
    if (!(await observationMutableByManagementContext(observation, ctx))) {
      incrementCounter('mem.observation.unauthorized_promotion_attempt', { source: 'memory_management' });
      serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_MUTATION_FORBIDDEN) });
      return;
    }
    const fingerprint = computeMemoryFingerprint({
      kind: fingerprintKindForObservationClass(observation.class),
      content: text,
      scopeKey: `${observation.scope}:${observation.namespaceId}`,
    });
    const namespace = await observationNamespace(observation.namespaceId);
    const ownerUserId = trustedRecordOwnerUserIdFromContent(observation.content, namespace);
    const updateArgs = {
      observationId,
      text,
      observationClass: observation.class,
      fingerprint,
      ownerUserId,
      createdByUserId: trustedRecordCreatedByUserIdFromContent(observation.content, ownerUserId),
      updatedByUserId: ctx.actorId,
    };
    const row = await getContextStoreClient().run<ContextObservationRow | null>('updateContextObservationText', [updateArgs]);
    if (!row) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_NOT_FOUND) });
      return;
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'observation', observationId, namespace });
    if (observation.projectionId) {
      publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: observation.projectionId, namespace });
    }
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: true, id: row.id });
  } catch (error) {
    logger.warn({ error }, 'memory observation update failed');
    serverLink.send({ type: MEMORY_WS.OBSERVATION_UPDATE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryObservationDelete(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const observationId = commandString(cmd, 'id');
  const expectedFromScope = isMemoryScope(cmd.expectedFromScope) ? cmd.expectedFromScope : undefined;
  if (!observationStoreFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  if (!observationId) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  if (!expectedFromScope) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_EXPECTED_FROM_SCOPE) });
    return;
  }
  try {
    const observation = (await getContextStoreClient().run<ContextObservationRow[]>('listContextObservations', [])).find((candidate) => candidate.id === observationId);
    if (!observation) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_NOT_FOUND) });
      return;
    }
    if (observation.scope !== expectedFromScope) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_FROM_SCOPE_MISMATCH) });
      return;
    }
    if (!(await observationMutableByManagementContext(observation, ctx))) {
      incrementCounter('mem.observation.unauthorized_promotion_attempt', { source: 'memory_management' });
      serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_MUTATION_FORBIDDEN) });
      return;
    }
    const success = await getContextStoreClient().run<boolean>('deleteContextObservation', [observationId]);
    if (success) {
      const namespace = await observationNamespace(observation.namespaceId);
      publishRuntimeMemoryCacheInvalidation({ kind: 'observation', observationId, namespace });
      if (observation.projectionId) {
        publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: observation.projectionId, namespace });
      }
    }
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success });
  } catch (error) {
    logger.warn({ error }, 'memory observation delete failed');
    serverLink.send({ type: MEMORY_WS.OBSERVATION_DELETE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryObservationPromote(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = commandString(cmd, 'requestId') || undefined;
  const observationId = commandString(cmd, 'id');
  const toScopeRaw = cmd.toScope;
  const ctx = commandManagementContext(cmd);
  const reason = commandString(cmd, 'reason') || undefined;
  const expectedFromScope = isMemoryScope(cmd.expectedFromScope) ? cmd.expectedFromScope : undefined;
  if (!observationStoreFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const actorId = ctx.actorId;
  if (!observationId) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  if (!isMemoryScope(toScopeRaw)) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.INVALID_TARGET_SCOPE) });
    return;
  }
  if (!expectedFromScope) {
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_EXPECTED_FROM_SCOPE) });
    return;
  }
  const toScope = toScopeRaw;
  try {
    const observation = (await getContextStoreClient().run<ContextObservationRow[]>('listContextObservations', [])).find((candidate) => candidate.id === observationId);
    if (!observation) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_NOT_FOUND) });
      return;
    }
    if (!(await observationVisibleToManagementContext(observation, ctx))) {
      incrementCounter('mem.observation.unauthorized_promotion_attempt', { source: 'memory_management' });
      serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PROMOTION_REQUIRES_AUTHORIZATION) });
      return;
    }
    if (isOwnerPrivateMemoryScope(observation.scope) && isSharedProjectionScope(toScope) && ctx.role !== 'workspace_admin' && ctx.role !== 'org_admin') {
      incrementCounter('mem.observation.cross_scope_promotion_blocked', { source: 'memory_management' });
      serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PROMOTION_REQUIRES_AUTHORIZATION) });
      return;
    }
    if (isSharedProjectionScope(toScope) && ctx.role !== 'workspace_admin' && ctx.role !== 'org_admin') {
      incrementCounter('mem.observation.cross_scope_promotion_blocked', { source: 'memory_management' });
      serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.PROMOTION_REQUIRES_AUTHORIZATION) });
      return;
    }
    if (observation.scope !== expectedFromScope) {
      serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_FROM_SCOPE_MISMATCH) });
      return;
    }
    const promoteArgs = { observationId, actorId, toScope, reason, action: 'web_ui_promote' as const, actorRole: ctx.role, expectedFromScope };
    const audit = await getContextStoreClient().run<ObservationPromotionAuditRow>('promoteContextObservation', [promoteArgs]);
    publishRuntimeMemoryCacheInvalidation({ kind: 'observation', observationId });
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: true, audit });
  } catch (error) {
    logger.warn({ error }, 'memory observation promotion failed');
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = message === 'observation not found'
      ? MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_NOT_FOUND
      : message.startsWith('observation scope changed from expected ')
        ? MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_FROM_SCOPE_MISMATCH
        : MEMORY_MANAGEMENT_ERROR_CODES.ACTION_FAILED;
    serverLink.send({ type: MEMORY_WS.OBSERVATION_PROMOTE_RESPONSE, requestId, success: false, ...memoryManagementError(errorCode) });
  }
}

async function handleMemorySearch(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!isMemoryFeatureEnabled(MEMORY_FEATURE_FLAGS_BY_NAME.quickSearch)) {
    serverLink.send({
      type: MEMORY_WS.SEARCH_RESPONSE,
      requestId,
      items: [],
      stats: { total: 0, disabled: true },
    });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({
      type: MEMORY_WS.SEARCH_RESPONSE,
      requestId,
      items: [],
      stats: { total: 0, disabled: false },
      ...memoryManagementContextError(),
    });
    return;
  }
  const repo = typeof cmd.repo === 'string' ? cmd.repo.trim() : '';
  const effectiveRepo = repo;
  const searchBinding = (ctx.boundProjects ?? []).find((project) => project.canonicalRepoId === effectiveRepo);
  if (!effectiveRepo || !searchBinding) {
    incrementCounter('mem.search.unauthorized_lookup', { source: 'memory_management' });
    serverLink.send({
      type: MEMORY_WS.SEARCH_RESPONSE,
      requestId,
      items: [],
      stats: { total: 0, disabled: false },
      ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN),
    });
    return;
  }
  const authorizedNamespaces: ContextNamespace[] = [
    { scope: 'personal', projectId: effectiveRepo, userId: ctx.userId },
    { scope: 'project_shared', projectId: effectiveRepo, workspaceId: searchBinding.workspaceId, enterpriseId: searchBinding.orgId },
  ];
  if (searchBinding.workspaceId) authorizedNamespaces.push({ scope: 'workspace_shared', workspaceId: searchBinding.workspaceId, enterpriseId: searchBinding.orgId });
  if (searchBinding.orgId) authorizedNamespaces.push({ scope: 'org_shared', enterpriseId: searchBinding.orgId });
  try {
    const result = await searchLocalMemoryAuthorizedForManagement({
      query: typeof cmd.query === 'string' ? cmd.query : undefined,
      authorizedNamespaces,
      projectionClass: typeof cmd.projectionClass === 'string'
        ? cmd.projectionClass as 'recent_summary' | 'durable_memory_candidate'
        : undefined,
      eventType: typeof cmd.eventType === 'string' ? cmd.eventType : undefined,
      limit: typeof cmd.limit === 'number' ? cmd.limit : 50,
      offset: typeof cmd.offset === 'number' ? cmd.offset : 0,
    });
    serverLink.send({
      type: MEMORY_WS.SEARCH_RESPONSE,
      requestId,
      items: result.items,
      stats: result.stats,
    });
  } catch (error) {
    logger.warn({ error }, 'memory quick search unavailable');
    serverLink.send({
      type: MEMORY_WS.SEARCH_RESPONSE,
      requestId,
      items: [],
      stats: { total: 0, disabled: false, localUnavailable: true },
    });
  }
}

async function handleMemoryArchive(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.ARCHIVE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const id = typeof cmd.id === 'string' ? cmd.id : '';
  if (!id) {
    serverLink.send({ type: MEMORY_WS.ARCHIVE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.ARCHIVE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]);
  if (!projection || !projectionMutableByManagementContext(projection, ctx)) {
    serverLink.send({ type: MEMORY_WS.ARCHIVE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  const success = await getContextStoreClient().run<boolean>('archiveMemory', [id]);
  if (success) publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: id, namespace: projection.namespace });
  serverLink.send({ type: MEMORY_WS.ARCHIVE_RESPONSE, requestId, success });
}

async function handleMemoryRestore(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.RESTORE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const id = typeof cmd.id === 'string' ? cmd.id : '';
  if (!id) {
    serverLink.send({ type: MEMORY_WS.RESTORE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.RESTORE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]);
  if (!projection || !projectionMutableByManagementContext(projection, ctx)) {
    serverLink.send({ type: MEMORY_WS.RESTORE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  const success = await getContextStoreClient().run<boolean>('restoreArchivedMemory', [id]);
  if (success) publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: id, namespace: projection.namespace });
  serverLink.send({ type: MEMORY_WS.RESTORE_RESPONSE, requestId, success });
}

async function handleMemoryCreate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const text = commandString(cmd, 'text');
  if (!text) {
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_MEMORY_TEXT) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const canonicalRepoId = commandCanonicalRepoId(cmd);
  if (!canonicalRepoId) {
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_PROJECT_IDENTITY) });
    return;
  }
  const projectDir = commandString(cmd, 'projectDir');
  if (projectDir) {
    const projectBinding = await validateProjectScopedManagementBinding(cmd, ctx);
    if ('errorCode' in projectBinding) {
      serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(projectBinding.errorCode) });
      return;
    }
  } else if (!ctx.boundProjects?.some((project) => project.canonicalRepoId === canonicalRepoId)) {
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  const requestedClass = commandString(cmd, 'projectionClass');
  const projectionClass = requestedClass === 'recent_summary' || requestedClass === 'durable_memory_candidate'
    ? requestedClass
    : 'durable_memory_candidate';
  const namespace: ContextNamespace = { scope: 'personal', projectId: canonicalRepoId, userId: ctx.userId };
  try {
    const fingerprint = computeMemoryFingerprint({ kind: 'note', content: text, scopeKey: `personal:${ctx.userId}:${canonicalRepoId}` });
    const writeArgs: WriteProcessedProjectionInput = {
      namespace,
      class: projectionClass,
      sourceEventIds: [`manual-memory:${requestId || fingerprint}`],
      summary: text,
      content: {
        text,
        summary: text,
        manual: true,
        origin: 'user_note',
        source: 'web_management',
        ownerUserId: ctx.userId,
        createdByUserId: ctx.actorId,
        updatedByUserId: ctx.actorId,
      },
      origin: 'user_note',
    };
    const projection = await getContextStoreClient().run<ProcessedContextProjection>('writeProcessedProjection', [writeArgs]);
    publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: projection.id, namespace });
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: true, id: projection.id });
  } catch (error) {
    logger.warn({ error }, 'manual memory create failed');
    serverLink.send({ type: MEMORY_WS.CREATE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryUpdate(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const id = typeof cmd.id === 'string' ? cmd.id : '';
  const text = commandString(cmd, 'text');
  if (!id) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  if (!text) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_MEMORY_TEXT) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]);
  if (!projection) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MEMORY_NOT_FOUND) });
    return;
  }
  if (!projectionMutableByManagementContext(projection, ctx)) {
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  try {
    const ownerUserId = trustedRecordOwnerUserIdFromContent(projection.content, projection.namespace) ?? ctx.userId;
    const summaryArgs = {
      projectionId: id,
      summary: text,
      ownerUserId,
      createdByUserId: trustedRecordCreatedByUserIdFromContent(projection.content, ownerUserId),
      updatedByUserId: ctx.actorId,
    };
    const updated = await getContextStoreClient().run<ProcessedContextProjection | null>('updateProcessedProjectionSummary', [summaryArgs]);
    if (!updated) {
      serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MEMORY_NOT_FOUND) });
      return;
    }
    publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: id, namespace: updated.namespace });
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: true, id });
  } catch (error) {
    logger.warn({ error }, 'manual memory update failed');
    serverLink.send({ type: MEMORY_WS.UPDATE_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}

async function handleMemoryPin(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const id = typeof cmd.id === 'string' ? cmd.id : '';
  if (!id) {
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]);
  if (!projection) {
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MEMORY_NOT_FOUND) });
    return;
  }
  if (!projectionMutableByManagementContext(projection, ctx)) {
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  try {
    const pinnedArgs = {
      id: `projection:${projection.id}`,
      namespaceKey: serializeContextNamespace(projection.namespace),
      content: projection.summary,
      origin: 'manual_pin' as const,
    };
    const pinned = await getContextStoreClient().run<PinnedNote>('upsertPinnedNote', [pinnedArgs]);
    publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: projection.id, namespace: projection.namespace });
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: true, id: pinned.id });
  } catch (error) {
    logger.warn({ error }, 'manual memory pin failed');
    serverLink.send({ type: MEMORY_WS.PIN_RESPONSE, requestId, success: false, ...memoryManagementFailure(error) });
  }
}


/**
 * Cross-server projection source resolution.
 *
 * Triggered by the server's pod-sticky `GET /api/memory/sources?serverId=...
 * &projectionId=...` route. The server has already authenticated the caller
 * and verified they own *this* daemon's serverId before forwarding the
 * request — so by the time the handler runs, the WS payload is trustworthy
 * for THIS daemon's own data. We resolve sources directly from the daemon's
 * local SQLite (the same call `memoryGetSources` makes after its owner
 * check) and reply with the standard `MemoryGetSourcesResult` shape plus
 * `originServerId` equal to this daemon's own serverId.
 *
 * Cross-namespace access stays fail-closed because every event's
 * `target.namespace` is matched against the projection's namespace before
 * its content is returned — same isolation `memoryGetSources` provides.
 */
function normalizeNullableProjectionMetaId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function invalidateCloudSkillDocsForServerLink(serverLink: ServerLink): void {
  const sid = typeof serverLink.getServerId === 'function' ? serverLink.getServerId() : undefined;
  void import('./cloud-docs-mcp-client.js')
    .then(({ invalidateCloudSkillDocsIndexCache, prewarmCloudSkillDocsIndexCacheForServer }) => {
      invalidateCloudSkillDocsIndexCache(sid);
      const cleanSid = sid?.trim();
      if (!cleanSid) return;
      const creds = getSharedContextRuntimeCredentials();
      if (!creds?.workerUrl || !creds.serverId || !creds.token) return;
      if (creds.serverId.trim() !== cleanSid) return;
      void prewarmCloudSkillDocsIndexCacheForServer(cleanSid, {
        serverUrl: creds.workerUrl,
        serverId: creds.serverId,
        token: creds.token,
      }).catch(() => {});
    })
    .catch(() => {});
}

/** Handle cloud `shared_context.acl_invalidated` events across ACL, SQLite, owner, CloudDocs, and runtime caches. */
export async function handleSharedContextAclInvalidated(cmd: Record<string, unknown>): Promise<void> {
  try {
    const actorUserId = normalizeNullableProjectionMetaId(cmd.actorUserId);
    const scope = normalizeNullableProjectionMetaId(cmd.scope);
    const enterpriseId = normalizeNullableProjectionMetaId(cmd.enterpriseId);
    const hasWorkspaceId = Object.prototype.hasOwnProperty.call(cmd, 'workspaceId') && cmd.workspaceId !== undefined;
    const workspaceId = hasWorkspaceId ? normalizeNullableProjectionMetaId(cmd.workspaceId) : undefined;
    const projectId = normalizeNullableProjectionMetaId(cmd.projectId);
    const memoryId = normalizeNullableProjectionMetaId(cmd.memoryId);
    const reason = typeof cmd.reason === 'string' ? cmd.reason : '';
    const cacheOnly = cmd.cacheOnly === true;
    const fullEnterpriseRevoked = cmd.fullEnterpriseRevoked === true;

    const [aclMod, ownerCacheMod, cloudDocsMod] = await Promise.all([
      import('./shared-context-acl-state.js'),
      import('./memory-projection-owner-cache.js'),
      import('./cloud-docs-mcp-client.js'),
    ]);

    aclMod.invalidateSharedMemoryAcl(
      typeof cmd.aclEpoch === 'number' ? cmd.aclEpoch : undefined,
      (actorUserId || scope || enterpriseId)
        ? {
            ...(actorUserId ? { actorUserId } : {}),
            ...(scope ? { scope } : {}),
            ...(enterpriseId ? { enterpriseId } : {}),
          }
        : undefined,
    );

    cloudDocsMod.invalidateCloudSkillDocsIndexCache();

    const client = getContextStoreClient();
    if (memoryId) {
      ownerCacheMod.projectionOwnerCache.delete(memoryId);
      const existing = await client.run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [memoryId]).catch(() => undefined);
      if (!cacheOnly) {
        const existingScope = existing?.namespace.scope ?? null;
        const scopeIsShared = scope ? (isMemoryScope(scope) && isSharedProjectionScope(scope)) : null;
        const existingIsShared = existingScope ? isSharedProjectionScope(existingScope) : null;
        const originServerId = normalizeNullableProjectionMetaId(cmd.originServerId);
        if (scope === 'personal' && existingScope === 'personal' && projectId && existing?.namespace.projectId === projectId
          && originServerId && getSharedContextRuntimeCredentials()?.serverId === originServerId) {
          if (reason === MEMORY_RETIREMENT_EVENT.archive) await client.run<boolean>('archiveMemory', [memoryId]);
          if (reason === MEMORY_RETIREMENT_EVENT.delete) await client.run<boolean>('deleteMemory', [memoryId]);
        } else if (existingIsShared !== false && scopeIsShared !== false) {
          // Generic shared invalidation must never purge personal rows.
          await client.run<number>('retireProcessedProjectionsByIds', [[memoryId]]).catch(() => {});
        }
      }
      publishRuntimeMemoryCacheInvalidation({
        kind: 'projection',
        projectionId: memoryId,
        ...(existing?.namespace ? { namespace: existing.namespace } : {}),
      });
    } else if (projectId || scope || enterpriseId || hasWorkspaceId || actorUserId) {
      ownerCacheMod.projectionOwnerCache.clear();
      const isAmbiguousPartialMembership = reason === 'enterprise_membership_changed'
        && !hasWorkspaceId
        && !projectId
        && !scope
        && !fullEnterpriseRevoked;
      if (!cacheOnly && !isAmbiguousPartialMembership) {
        await client.run('purgeSharedMemoryByScope', [{
          ...(scope ? { scope } : {}),
          ...(enterpriseId ? { enterpriseId } : {}),
          ...(hasWorkspaceId ? { workspaceId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(actorUserId ? { actorUserId } : {}),
        }]).catch(() => {});
      }
      publishRuntimeMemoryCacheInvalidation({
        kind: 'projection',
        projectionId: projectId ? `acl:${projectId}` : 'acl:shared',
      });
    }
  } catch (err) {
    logger.warn({ err }, 'shared_context.acl_invalidated handling failed');
  }
}

async function handleMemoryGetSourcesRequest(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  const projectionId = typeof cmd.projectionId === 'string' ? cmd.projectionId.trim() : '';
  const expectedProjectId = typeof cmd.expectedProjectId === 'string' && cmd.expectedProjectId.trim()
    ? cmd.expectedProjectId.trim()
    : undefined;
  // The daemon's own bound serverId. Tagged on every reply so the server
  // route can fill `originServerId` even before the orchestrator knows which
  // daemon answered — useful for cache repopulation on the caller side.
  const originServerId = typeof cmd.expectedServerId === 'string' && cmd.expectedServerId.trim()
    ? cmd.expectedServerId.trim()
    : undefined;

  if (!projectionId) {
    serverLink.send({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'error',
      reason: 'validation_failed',
      message: 'projectionId is required',
      originServerId,
    });
    return;
  }

  try {
    const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [projectionId]);
    const hasExpectedScope = Object.prototype.hasOwnProperty.call(cmd, 'expectedScope');
    const hasExpectedUserId = Object.prototype.hasOwnProperty.call(cmd, 'expectedUserId');
    const hasExpectedEnterpriseId = Object.prototype.hasOwnProperty.call(cmd, 'expectedEnterpriseId');
    const hasExpectedWorkspaceId = Object.prototype.hasOwnProperty.call(cmd, 'expectedWorkspaceId');
    const expectedScope = hasExpectedScope ? normalizeNullableProjectionMetaId(cmd.expectedScope) : undefined;
    const expectedUserId = hasExpectedUserId ? normalizeNullableProjectionMetaId(cmd.expectedUserId) : undefined;
    const expectedEnterpriseId = hasExpectedEnterpriseId ? normalizeNullableProjectionMetaId(cmd.expectedEnterpriseId) : undefined;
    const expectedWorkspaceId = hasExpectedWorkspaceId ? normalizeNullableProjectionMetaId(cmd.expectedWorkspaceId) : undefined;
    const projectionStatus: string | undefined = projection
      ? (projection as ProcessedContextProjection & { status?: string }).status
      : undefined;
    const isInactive = projectionStatus === 'archived' || projectionStatus === 'archived_dedup' || projectionStatus === 'deleted';
    const rawAccessPolicy = projection ? getMemoryScopePolicy(projection.namespace.scope).rawSourceAccess : 'none';
    const isSharedProjection = projection ? isSharedProjectionScope(projection.namespace.scope) : false;
    const localUserId = projection ? normalizeNullableProjectionMetaId(projection.namespace.userId) : null;
    const localEnterpriseId = projection ? normalizeNullableProjectionMetaId(projection.namespace.enterpriseId) : null;
    const localWorkspaceId = projection ? normalizeNullableProjectionMetaId(projection.namespace.workspaceId) : null;
    const ownerMismatch = Boolean(
      projection
      && hasExpectedUserId
      && (
        isSharedProjection
          ? localUserId !== expectedUserId
          : (expectedUserId === null
              ? localUserId !== null
              : (localUserId !== 'daemon-local' && localUserId !== expectedUserId))
      ),
    );
    const scopeMetaMismatch = Boolean(
      projection
      && (
        isInactive
        || rawAccessPolicy === 'none'
        || (isSharedProjection && !expectedScope)
        || (hasExpectedScope && projection.namespace.scope !== expectedScope)
        || (hasExpectedEnterpriseId && localEnterpriseId !== expectedEnterpriseId)
        || (hasExpectedWorkspaceId && localWorkspaceId !== expectedWorkspaceId)
        || ownerMismatch
      ),
    );
    if (!projection || !expectedProjectId || projection.namespace.projectId !== expectedProjectId || scopeMetaMismatch) {
      // Isomorphic with missing/cross-project/policy-denied rows. The cloud route already
      // authenticates the caller, but the daemon still enforces project/scope/raw-source policy
      // before expanding local raw events.
      serverLink.send({
        type: MEMORY_WS.GET_SOURCES_RESPONSE,
        requestId,
        status: 'ok',
        projectionId,
        sourceEventCount: 0,
        sources: [],
        originServerId,
      });
      return;
    }

    const projectionNamespaceKey = serializeContextNamespace(projection.namespace);
    const projectionSources = await getContextStoreClient().run<ProjectionSourceRow[]>('listProjectionSources', [projectionId]);
    const sources = projectionSources.map((source) => {
      // Same defense memoryGetSources applies: only surface event content
      // when the underlying event's namespace matches the projection's.
      // The daemon's SQLite is single-user, but a corrupt row from a past
      // bug could conceivably mis-link namespaces, and silence is safer.
      const event = source.event;
      const eventInScope = !!event && serializeContextNamespace(event.target.namespace) === projectionNamespaceKey;
      return {
        eventId: source.eventId,
        status: source.status,
        content: eventInScope ? (event!.content ?? null) : null,
        eventType: eventInScope ? event!.eventType : undefined,
        createdAt: eventInScope ? event!.createdAt : undefined,
      };
    });
    const projectionSource = buildMemoryProjectionFallbackSource(projection);
    const shouldFallback = sources.length === 0
      || sources.every((source) => source.content === null && source.status === 'missing');
    const resolvedSources = shouldFallback && projectionSource
      ? [projectionSource]
      : sources;

    const partial = !(resolvedSources.length === 1 && resolvedSources[0]?.status === 'projection') && (
      sources.length !== projection.sourceEventIds.length
      || sources.some((source) => source.content === null)
    );

    serverLink.send({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'ok',
      projectionId,
      sourceEventCount: Math.max(projection.sourceEventIds.length, resolvedSources.length),
      sources: resolvedSources,
      ...(projectionSource ? { projectionSource } : {}),
      partial,
      originServerId,
    });
  } catch (error) {
    logger.warn({ error, projectionId }, 'memory.get_sources_request failed');
    serverLink.send({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'error',
      reason: FS_GENERIC_ERROR_CODES.INTERNAL_ERROR,
      message: 'failed to resolve sources',
      originServerId,
    });
  }
}


async function handleMemoryDelete(cmd: Record<string, unknown>, serverLink: ServerLink): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : undefined;
  if (!processedMemoryManagementFeatureEnabled()) {
    serverLink.send({ type: MEMORY_WS.DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_DISABLED) });
    return;
  }
  const id = typeof cmd.id === 'string' ? cmd.id : '';
  if (!id) {
    serverLink.send({ type: MEMORY_WS.DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.MISSING_ID) });
    return;
  }
  const ctx = commandManagementContext(cmd);
  if (!ctx) {
    serverLink.send({ type: MEMORY_WS.DELETE_RESPONSE, requestId, success: false, ...memoryManagementContextError() });
    return;
  }
  const projection = await getContextStoreClient().run<ProcessedContextProjection | undefined>('getProcessedProjectionById', [id]);
  if (!projection || !projectionMutableByManagementContext(projection, ctx)) {
    serverLink.send({ type: MEMORY_WS.DELETE_RESPONSE, requestId, success: false, ...memoryManagementError(MEMORY_MANAGEMENT_ERROR_CODES.OBSERVATION_QUERY_FORBIDDEN) });
    return;
  }
  const success = await getContextStoreClient().run<boolean>('deleteMemory', [id]);
  if (success) publishRuntimeMemoryCacheInvalidation({ kind: 'projection', projectionId: id, namespace: projection.namespace });
  serverLink.send({ type: MEMORY_WS.DELETE_RESPONSE, requestId, success });
}

// ── Process agent memory injection (text prepend) ────────────────────────

async function prependLocalMemory(
  prompt: string,
  sessionName: string,
  options?: { deadlineAt?: number; isCancelled?: () => boolean },
): Promise<{
  text: string;
  timelinePayload?: Omit<MemoryContextTimelinePayload, 'relatedToEventId'>;
  hitIds?: string[];
  summaryReservation?: SummarySyncReservation;
}> {
  const query = prompt.slice(0, 200);
  let summaryReservation: SummarySyncReservation | undefined;
  if (isSlashControlCommandText(prompt)) {
    return {
      text: prompt,
      timelinePayload: buildMemoryContextStatusPayload(query, 'skipped_control_message'),
    };
  }
  let semanticSkipReason: 'skipped_short_prompt' | 'skipped_template_prompt' | 'skipped_control_message' | undefined;
  if (prompt.length < 10) semanticSkipReason = 'skipped_short_prompt';
  // Template-prompt skip: OpenSpec / slash-command / skill-template prompts
  // are not natural-language questions; a recall over them returns noise.
  // See shared/template-prompt-patterns.ts.
  if (!semanticSkipReason && isTemplatePrompt(prompt)) semanticSkipReason = 'skipped_template_prompt';
  // Imperative-command skip: short terse task-control verbs ("commit&push",
  // "redeploy", "continue") are ops directives, not semantic queries.
  if (!semanticSkipReason && isImperativeCommand(prompt)) semanticSkipReason = 'skipped_control_message';
  try {
    const recallContext = await resolveProcessRecallQueryContext(sessionName);
    if (recallContext.namespace && !(await isMemoryInjectionEnabled(recallContext.namespace).catch(() => true))) {
      return { text: prompt };
    }
    // Broaden the candidate pool — the cap rule trims to 3 (or up to 5 for
    // all-strong results). We need enough candidates to survive filtering.
    const recallQuery = {
      query,
      namespace: recallContext.namespace,
      currentEnterpriseId: recallContext.currentEnterpriseId,
      repo: recallContext.repo,
      limit: 10,
    };
    // Front-of-turn recall for PROCESS sessions runs in the context-store worker
    // (bounded L3 RPC), off the daemon main thread — same as the transport path
    // (Req "Bounded front-of-turn L3 recall"). In-process fallback only when the
    // worker is not warm / unavailable, so recall never blocks the turn.
    const [searchResult, summaryCandidates] = await Promise.all([
      semanticSkipReason
        ? Promise.resolve({ items: [] })
        : searchLocalMemorySemanticFrontOfTurn(recallQuery),
      collectRecentSummarySyncCandidates(recallContext.namespace, {
        currentSessionName: sessionName,
      }),
    ]);
    if (options?.isCancelled?.()
      || (typeof options?.deadlineAt === 'number' && Date.now() > options.deadlineAt)) {
      return {
        text: prompt,
        timelinePayload: buildMemoryContextStatusPayload(query, 'failed'),
      };
    }
    summaryReservation = reserveUnsyncedSummaryFingerprints(
      sessionName,
      summaryCandidates.map((candidate) => candidate.fingerprint),
    );
    const reservedSummaryFingerprints = new Set(summaryReservation?.fingerprints ?? []);
    const summaryItems = summaryCandidates
      .filter((candidate) => reservedSummaryFingerprints.has(candidate.fingerprint))
      .map((candidate) => candidate.item);
    const summaryContentFingerprints = new Set(
      summaryItems.map((item) => fingerprintRecentSummary(item.summary)),
    );
    // 1) Template-origin legacy summaries never surface through recall.
    const notTemplate = searchResult.items.filter(
      (item) => !isTemplateOriginSummary(item.summary),
    );
    // 2) Per-session dedup: drop items already injected in the last 10 turns
    //    of THIS session. Cleared on `session.clear`.
    const ids = notTemplate.map((item) => item.id);
    const keepIds = new Set(filterRecentlyInjected(sessionName, ids));
    const deduped = notTemplate.filter((item) => (
      keepIds.has(item.id)
      && !summaryContentFingerprints.has(fingerprintRecentSummary(item.summary))
    ));
    const dedupedCount = Math.max(0, notTemplate.length - deduped.length);
    // 3) Cap rule: floor 0.5, top 3, extend to 5 iff all >= 0.6.
    //    See shared/memory-scoring.ts.
    const scored = deduped.map((item) => ({ item, score: item.relevanceScore ?? 0 }));
    const finalScored = applyRecallCapRule(scored, {
      minFloor: getContextModelConfig().memoryRecallMinScore,
    });
    const finalItems = finalScored.map((s) => s.item);
    if (finalItems.length === 0 && summaryItems.length === 0) {
      return {
        text: prompt,
        timelinePayload: semanticSkipReason
          ? buildMemoryContextStatusPayload(query, semanticSkipReason)
          : deduped.length === 0 && notTemplate.length > 0
          ? buildMemoryContextStatusPayload(query, 'deduped_recently', 'message', {
              matchedCount: notTemplate.length,
              dedupedCount,
            })
          : buildMemoryContextStatusPayload(query, 'no_matches', 'message', {
              matchedCount: notTemplate.length,
            }),
      };
    }
    if (options?.isCancelled?.()) {
      rollbackSummarySyncReservation(summaryReservation);
      return { text: prompt };
    }
    const semanticHitIds = finalItems.filter((item) => item.type === 'processed').map((item) => item.id);
    const hitIds = [...summaryItems.map((item) => item.id), ...semanticHitIds];
    const sections: string[] = [];
    if (summaryItems.length > 0) sections.push(buildStartupProjectMemoryText(attachMemoryShortRefs(summaryItems)));
    if (finalItems.length > 0) sections.push(buildRelatedPastWorkText(attachMemoryShortRefs(finalItems)));
    const injectedText = sections.join('\n\n');
    const timelineItems = [...summaryItems, ...finalItems];
    const timelinePayload = buildMemoryContextTimelinePayload(query, timelineItems);
    // 4) Record the injection into the per-session ring buffer so these
    //    same items do not re-inject on the next 10 turns.
    recordRecentInjection(sessionName, semanticHitIds);
    return {
      text: `${injectedText}\n\n${prompt}`,
      timelinePayload: timelinePayload
        ? {
            query: timelinePayload.query,
            injectedText,
            items: timelinePayload.items,
          }
        : undefined,
      hitIds: hitIds.length > 0 ? hitIds : undefined,
      summaryReservation,
    };
  } catch {
    rollbackSummarySyncReservation(summaryReservation);
    return {
      text: prompt,
      timelinePayload: buildMemoryContextStatusPayload(query, 'failed'),
    }; // non-fatal
  }
}

async function postCloudDocSummaryJson(
  deps: CloudDocSummaryExecDeps | undefined,
  url: string,
  creds: { serverId: string; token: string },
  body: Record<string, unknown>,
): Promise<Response | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetchFn = deps?.fetchImpl ?? fetch;
    const timeoutMs = Math.max(10, deps?.writebackTimeoutMs ?? DEFAULT_CLOUD_DOC_SUMMARY_WRITEBACK_TIMEOUT_MS);
    const controller = new AbortController();
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const fetchPromise = fetchFn(url, {
      method: 'POST',
      headers: daemonServerAuthHeaders(creds, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch(() => null);
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function reportCloudDocSummaryFailure(
  job: Pick<CloudDocSummaryJob, 'docId' | 'contentSha256' | 'deps'>,
  creds: { workerUrl: string; serverId: string; token: string } | null | undefined,
  summaryToken: string | undefined,
  reason: 'timeout' | 'failed',
): Promise<void> {
  if (!creds?.workerUrl || !creds?.token || !summaryToken) return;
  const baseUrl = creds.workerUrl.replace(/\/+$/, '');
  await postCloudDocSummaryJson(
    job.deps,
    `${baseUrl}/api/cloud-docs/${encodeURIComponent(job.docId)}${CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH}`,
    creds,
    {
      contentSha256: job.contentSha256,
      summaryToken,
      reason,
    },
  );
}

function stopCloudDocSummaryHeartbeatIfIdle(): void {
  if (!cloudDocSummaryActive && cloudDocSummaryQueue.length === 0 && cloudDocSummaryHeartbeatTimer) {
    clearInterval(cloudDocSummaryHeartbeatTimer);
    cloudDocSummaryHeartbeatTimer = null;
  }
}

async function sweepAndHeartbeatCloudDocSummaries(): Promise<void> {
  const jobs: CloudDocSummaryJob[] = [
    ...(activeCloudDocSummaryJob ? [activeCloudDocSummaryJob] : []),
    ...cloudDocSummaryQueue,
  ];
  if (jobs.length === 0) {
    stopCloudDocSummaryHeartbeatIfIdle();
    return;
  }
  const refDeps = jobs.find((j) => j.deps)?.deps;
  const creds = await (refDeps?.loadCreds ?? loadCredentials)().catch(() => null);
  const now = refDeps?.now?.() ?? Date.now();

  // Drop and report any queued items that exceeded their waiting deadline before model execution.
  for (let i = cloudDocSummaryQueue.length - 1; i >= 0; i -= 1) {
    const qJob = cloudDocSummaryQueue[i]!;
    const qNow = qJob.deps?.now?.() ?? now;
    if (qNow > qJob.queueDeadlineAt) {
      cloudDocSummaryQueue.splice(i, 1);
      queuedCloudDocSummaryKeys.delete(qJob.dedupeKey);
      if (qJob.isV2Protocol) {
        void reportCloudDocSummaryFailure(qJob, creds, qJob.summaryToken, 'timeout');
      }
      qJob.resolve(false);
    }
  }

  if (!creds?.workerUrl || !creds?.token) return;
  const itemsToRefresh = [
    ...(activeCloudDocSummaryJob ? [activeCloudDocSummaryJob] : []),
    ...cloudDocSummaryQueue,
  ]
    .filter((j) => j.isV2Protocol && typeof j.summaryToken === 'string' && j.summaryToken.length > 0)
    .map((j) => ({
      docId: j.docId,
      contentSha256: j.contentSha256,
      summaryToken: j.summaryToken!,
      key: j.dedupeKey,
    }));
  if (itemsToRefresh.length === 0) {
    stopCloudDocSummaryHeartbeatIfIdle();
    return;
  }

  const baseUrl = creds.workerUrl.replace(/\/+$/, '');
  const hbRes = await postCloudDocSummaryJson(
    refDeps,
    `${baseUrl}/api${CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH}`,
    creds,
    { items: itemsToRefresh },
  );
  if (hbRes?.ok) {
    const hbData = await hbRes.json().catch(() => null) as {
      results?: Array<{ docId?: string; contentSha256?: string; alive?: boolean; key?: string }>;
    } | null;
    if (hbData && Array.isArray(hbData.results)) {
      const deadDedupeKeys = new Set<string>();
      const aliveFallbackDocSha = new Set<string>();
      const rawDeadDocSha = new Set<string>();
      for (const r of hbData.results) {
        if (typeof r.key === 'string' && r.key.trim()) {
          if (r.alive === false) deadDedupeKeys.add(r.key.trim());
        } else if (r.docId && r.contentSha256) {
          const docSha = `${r.docId}:${r.contentSha256}`;
          if (r.alive === true) aliveFallbackDocSha.add(docSha);
          else if (r.alive === false) rawDeadDocSha.add(docSha);
        }
      }
      for (const docSha of rawDeadDocSha) {
        if (!aliveFallbackDocSha.has(docSha)) {
          for (const qJob of cloudDocSummaryQueue) {
            if (`${qJob.docId}:${qJob.contentSha256}` === docSha) {
              deadDedupeKeys.add(qJob.dedupeKey);
            }
          }
        }
      }
      for (let i = cloudDocSummaryQueue.length - 1; i >= 0; i -= 1) {
        const qJob = cloudDocSummaryQueue[i]!;
        if (deadDedupeKeys.has(qJob.dedupeKey)) {
          cloudDocSummaryQueue.splice(i, 1);
          queuedCloudDocSummaryKeys.delete(qJob.dedupeKey);
          qJob.resolve(false);
        }
      }
    }
  }
  stopCloudDocSummaryHeartbeatIfIdle();
}

function ensureCloudDocSummaryHeartbeatTimer(deps?: CloudDocSummaryExecDeps): void {
  if (cloudDocSummaryHeartbeatTimer) return;
  const intervalMs = Math.max(
    50,
    deps?.heartbeatIntervalMs ?? Math.floor(CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS / 3),
  );
  cloudDocSummaryHeartbeatTimer = setInterval(() => {
    void sweepAndHeartbeatCloudDocSummaries();
  }, intervalMs);
  if (typeof (cloudDocSummaryHeartbeatTimer as { unref?: () => void }).unref === 'function') {
    (cloudDocSummaryHeartbeatTimer as { unref: () => void }).unref();
  }
}

function parseUnverifiedJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  });
}

async function runCloudDocSummaryJob(job: CloudDocSummaryJob): Promise<boolean> {
  const getNow = job.deps?.now ?? Date.now;
  const creds = await (job.deps?.loadCreds ?? loadCredentials)().catch(() => null);
  let activeSummaryToken = job.summaryToken;

  if (getNow() > job.queueDeadlineAt) {
    if (job.isV2Protocol) {
      await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'timeout');
    }
    return false;
  }
  if (!creds?.workerUrl || !creds?.token) return false;
  const baseUrl = creds.workerUrl.replace(/\/+$/, '');
  const summarizeFn = job.deps?.summarize ?? summarizeTextWithCompressionModel;
  const usesRealCompressor = summarizeFn === summarizeTextWithCompressionModel;
  const autoFallbackTiers = usesRealCompressor
    ? buildAutoFallbackCompressionTiers(
        await resolveDaemonCompressionUsageContext({
          activeSessionAgentTypes: listSessions()
            .filter((record) => (
              record.state !== 'stopped'
              && !isKnownTestSessionLike(record)
              && !record.executionCloneMetadata
            ))
            .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
            .map((record) => record.agentType),
        }),
      )
    : [];

  // Explicit legacy v1 compatibility branch (baseline pods without /start, /heartbeat, /fail, or v2 protocol marker).
  if (!job.isV2Protocol) {
    const summaryRes = await summarizeFn({
      title: job.name,
      content: job.excerpt,
      ...(autoFallbackTiers.length > 0 ? { autoFallbackTiers } : {}),
    }).catch(() => null);
    const boundedSummary = sanitizeCloudDocAutoAiSummary(
      summaryRes?.summary,
      CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
    );
    if (!boundedSummary) return false;
    const res = await postCloudDocSummaryJson(
      job.deps,
      `${baseUrl}/api/cloud-docs/${encodeURIComponent(job.docId)}/auto-summary`,
      creds,
      {
        contentSha256: job.contentSha256,
        aiSummary: boundedSummary,
        ...(activeSummaryToken ? { summaryToken: activeSummaryToken } : {}),
      },
    );
    return Boolean(res?.ok);
  }

  // Strict v2 fail-closed branch: execution permit must be explicitly granted by /start after acquiring the compression slot.
  if (!activeSummaryToken) return false;

  let v2PermitState = 'pending' as 'pending' | 'granted' | 'aborted' | 'failed';
  const acquireV2ExecutionPermit = async (): Promise<boolean> => {
    const maxAttempts = 3;
    const baseRetryDelay = job.deps?.startRetryDelayMs ?? 250;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (getNow() > job.queueDeadlineAt) {
        await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'timeout');
        v2PermitState = 'failed';
        return false;
      }
      const startRes = await postCloudDocSummaryJson(
        job.deps,
        `${baseUrl}/api/cloud-docs/${encodeURIComponent(job.docId)}${CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH}`,
        creds,
        {
          contentSha256: job.contentSha256,
          summaryToken: activeSummaryToken,
        },
      );
      if (startRes === null || startRes.status === 429 || startRes.status >= 500) {
        if (attempt + 1 < maxAttempts) {
          await sleepMs(baseRetryDelay * (attempt + 1));
          continue;
        }
        await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
        v2PermitState = 'failed';
        return false;
      }
      if (!startRes.ok) {
        await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
        v2PermitState = 'failed';
        return false;
      }
      const startData = await startRes.json().catch(() => null) as {
        proceed?: unknown;
        summaryToken?: unknown;
      } | null;
      if (startData?.proceed === false) {
        v2PermitState = 'aborted';
        return false;
      }
      if (startData?.proceed === true && typeof startData.summaryToken === 'string' && startData.summaryToken.trim()) {
        activeSummaryToken = startData.summaryToken.trim();
        job.summaryToken = activeSummaryToken;
        v2PermitState = 'granted';
        return true;
      }
      await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
      v2PermitState = 'failed';
      return false;
    }
    await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
    v2PermitState = 'failed';
    return false;
  };

  if (!usesRealCompressor) {
    const permitted = await acquireV2ExecutionPermit();
    if (!permitted) return false;
  }

  let modelTimedOut = false;
  const summaryRes = await summarizeFn(
    usesRealCompressor
      ? {
          title: job.name,
          content: job.excerpt,
          beforeExecute: acquireV2ExecutionPermit,
          ...(autoFallbackTiers.length > 0 ? { autoFallbackTiers } : {}),
        }
      : {
          title: job.name,
          content: job.excerpt,
        },
  ).catch((err: unknown) => {
    const errObj = err as { name?: unknown; message?: unknown } | null;
    const msg = typeof errObj?.message === 'string' ? errObj.message : '';
    if (errObj?.name === 'AbortError' || /timeout|timed out/i.test(msg)) {
      modelTimedOut = true;
    }
    return null;
  });
  if (v2PermitState !== 'granted') {
    return false;
  }
  const boundedSummary = sanitizeCloudDocAutoAiSummary(
    summaryRes?.summary,
    CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  );
  if (!boundedSummary) {
    await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, modelTimedOut ? 'timeout' : 'failed');
    return false;
  }

  // v2 completion MUST target the v2 /auto-summary/start endpoint so legacy pods (7699a5fe5) reject instead of writing unhashed ai_summary on /auto-summary.
  const writeRes = await postCloudDocSummaryJson(
    job.deps,
    `${baseUrl}/api/cloud-docs/${encodeURIComponent(job.docId)}${CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH}`,
    creds,
    {
      contentSha256: job.contentSha256,
      aiSummary: boundedSummary,
      summaryToken: activeSummaryToken,
    },
  );
  if (!writeRes?.ok) {
    await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
    return false;
  }
  const hdrProto = writeRes.headers?.get?.(CLOUD_DOC_AUTO_SUMMARY_PROTOCOL_HEADER);
  if (hdrProto === String(CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL)) {
    return true;
  }
  const writeData = await writeRes.json().catch(() => null) as { protocolVersion?: unknown } | null;
  if (writeData?.protocolVersion === CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL) {
    return true;
  }
  await reportCloudDocSummaryFailure(job, creds, activeSummaryToken, 'failed');
  return false;
}

function drainNextQueuedCloudDocSummary(): void {
  if (cloudDocSummaryActive) return;
  while (cloudDocSummaryQueue.length > 0) {
    const next = cloudDocSummaryQueue.shift()!;
    queuedCloudDocSummaryKeys.delete(next.dedupeKey);
    const getNow = next.deps?.now ?? Date.now;
    if (getNow() > next.queueDeadlineAt) {
      if (next.isV2Protocol) {
        void (next.deps?.loadCreds ?? loadCredentials)()
          .catch(() => null)
          .then((creds) => reportCloudDocSummaryFailure(next, creds, next.summaryToken, 'timeout'))
          .finally(() => next.resolve(false));
      } else {
        next.resolve(false);
      }
      continue;
    }
    cloudDocSummaryActive = true;
    activeCloudDocSummaryJob = next;
    inFlightCloudDocSummaries.add(next.dedupeKey);
    void runCloudDocSummaryJob(next)
      .then((ok) => {
        next.resolve(ok);
      })
      .finally(() => {
        activeCloudDocSummaryJob = null;
        cloudDocSummaryActive = false;
        inFlightCloudDocSummaries.delete(next.dedupeKey);
        drainNextQueuedCloudDocSummary();
        stopCloudDocSummaryHeartbeatIfIdle();
      });
    return;
  }
  stopCloudDocSummaryHeartbeatIfIdle();
}

export async function handleCloudDocSummaryRequest(
  cmd: Record<string, unknown>,
  deps?: CloudDocSummaryExecDeps,
): Promise<boolean> {
  const requestId = typeof cmd.requestId === 'string' && cmd.requestId.trim() ? cmd.requestId.trim() : undefined;
  const docId = typeof cmd.docId === 'string' ? cmd.docId.trim() : '';
  const name = typeof cmd.name === 'string' ? cmd.name.trim() : '';
  const contentSha256 = typeof cmd.contentSha256 === 'string' ? cmd.contentSha256.trim() : '';
  const excerpt = truncateUtf8ByBytes(
    typeof cmd.excerpt === 'string' ? cmd.excerpt.trim() : '',
    CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_BYTES,
  );
  const emitAck = (accepted: boolean, reason?: string): void => {
    if (!requestId || !deps?.serverLink) return;
    try {
      deps.serverLink.send({
        type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
        requestId,
        docId,
        accepted,
        ...(reason ? { reason } : {}),
      });
    } catch {
      // Ignore WS send failure during disconnect
    }
  };
  if (!docId || !name || !contentSha256 || !excerpt) {
    emitAck(false, 'invalid');
    return false;
  }

  const summaryToken = typeof cmd.summaryToken === 'string' && cmd.summaryToken.trim()
    ? cmd.summaryToken.trim()
    : undefined;
  const rawClaimGeneration = typeof cmd.claimGeneration === 'string' && cmd.claimGeneration.trim()
    ? cmd.claimGeneration.trim()
    : '';
  const jwtPayload = parseUnverifiedJwtPayload(summaryToken);
  const jwtClaimToken = typeof jwtPayload?.claimToken === 'string' && jwtPayload.claimToken.trim()
    ? jwtPayload.claimToken.trim()
    : '';
  const isV2Protocol = cmd.protocolVersion === CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL
    || Boolean(rawClaimGeneration)
    || Boolean(jwtClaimToken)
    || jwtPayload?.tokenUse === 'dispatch';
  const claimGeneration = rawClaimGeneration
    || jwtClaimToken
    || (isV2Protocol && summaryToken ? `tok:${summaryToken}` : 'legacy');
  const dedupeKey = `${docId}:${contentSha256}:${claimGeneration}`;

  if (inFlightCloudDocSummaries.has(dedupeKey) || queuedCloudDocSummaryKeys.has(dedupeKey)) {
    emitAck(true, 'duplicate');
    return false;
  }

  // Evict superseded queued items for this docId before checking queue capacity so dead generations don't stall or fill slots.
  if (isV2Protocol) {
    for (let i = cloudDocSummaryQueue.length - 1; i >= 0; i -= 1) {
      const queuedItem = cloudDocSummaryQueue[i]!;
      if (queuedItem.docId === docId && queuedItem.dedupeKey !== dedupeKey) {
        cloudDocSummaryQueue.splice(i, 1);
        queuedCloudDocSummaryKeys.delete(queuedItem.dedupeKey);
        queuedItem.resolve(false);
      }
    }
  }

  const enqueuedAt = deps?.now?.() ?? Date.now();
  const rawCmdQueueTimeout = typeof cmd.queueTimeoutMs === 'number' && Number.isFinite(cmd.queueTimeoutMs) && cmd.queueTimeoutMs > 0
    ? cmd.queueTimeoutMs
    : undefined;
  const queueTimeoutMs = Math.max(50, deps?.queueTimeoutMs ?? rawCmdQueueTimeout ?? CLOUD_DOC_AUTO_SUMMARY_QUEUE_TTL_MS);
  const queueDeadlineAt = enqueuedAt + queueTimeoutMs;

  if (cloudDocSummaryActive) {
    const queueLimit = Math.max(0, deps?.maxQueueSize ?? CLOUD_DOC_AUTO_SUMMARY_DAEMON_QUEUE_MAX);
    if (cloudDocSummaryQueue.length >= queueLimit) {
      emitAck(false, 'queue_full');
      return false;
    }
    const queuedPromise = new Promise<boolean>((resolve) => {
      queuedCloudDocSummaryKeys.add(dedupeKey);
      cloudDocSummaryQueue.push({
        docId,
        name,
        contentSha256,
        excerpt,
        summaryToken,
        isV2Protocol,
        dedupeKey,
        enqueuedAt,
        queueDeadlineAt,
        deps,
        resolve,
      });
    });
    emitAck(true);
    ensureCloudDocSummaryHeartbeatTimer(deps);
    return queuedPromise;
  }

  cloudDocSummaryActive = true;
  inFlightCloudDocSummaries.add(dedupeKey);
  const job: CloudDocSummaryJob = {
    docId,
    name,
    contentSha256,
    excerpt,
    summaryToken,
    isV2Protocol,
    dedupeKey,
    enqueuedAt,
    queueDeadlineAt,
    deps,
    resolve: () => {},
  };
  activeCloudDocSummaryJob = job;
  emitAck(true);
  ensureCloudDocSummaryHeartbeatTimer(deps);
  try {
    return await runCloudDocSummaryJob(job);
  } finally {
    activeCloudDocSummaryJob = null;
    cloudDocSummaryActive = false;
    inFlightCloudDocSummaries.delete(dedupeKey);
    drainNextQueuedCloudDocSummary();
    stopCloudDocSummaryHeartbeatIfIdle();
  }
}
