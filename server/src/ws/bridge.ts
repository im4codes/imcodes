import {
  cancelLiveActivityRotationForUser,
  cancelPendingLiveActivityTimers,
  clearPendingLiveActivityWait,
  clearPendingLiveActivityWaitsForServer,
  recordPendingLiveActivityWait,
  registerLiveActivityBridgeProvider,
  scheduleLiveActivityStateUpdate,
  type BridgeLiveActivityServerSnapshot,
} from '../services/live-activity-push.js';
import {
  cleanStrictLiveActivityDetail,
  sliceUtf16Safe,
  type LiveActivityDetailKind,
} from '../../../shared/live-activity.js';
import { isWorkingSessionState } from '../../../shared/session-activity-types.js';
import { R2_RELAY_MSG } from '../../../shared/r2-relay.js';
import {
  isIncognitoSession,
  SESSION_INCOGNITO_CAPABILITY,
  SESSION_INCOGNITO_SERVER_READY,
  SESSION_INCOGNITO_UNSUPPORTED,
  supportsSessionIncognito,
} from '../../../shared/session-incognito-types.js';
import { withSessionPrivacy } from '../../../shared/session-incognito-context.js';
import { machineGroupInvalidationReady, machineGroupInvalidationRevision } from '../services/machine-group-invalidation.js';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
  CONTROLLED_NODE_ABI_PROFILE_FIELD, normalizeControlledNodeAbiProfile, type ControlledNodeAbiProfile,
} from '../../../shared/controlled-node-abi.js';
/**
 * WsBridge: per-server WebSocket bridge between daemon and browser clients.
 * Replaces the CF DaemonBridge Durable Object.
 *
 * Binary routing: daemon binary raw frames are routed only to browsers
 * subscribed to the target session in raw mode (not broadcast). Subscription
 * state is tracked by intercepting terminal.subscribe/unsubscribe browser
 * messages.
 *
 * Per-(session,browser) forwarding queue: text snapshot frames and binary raw
 * frames share a single queue for ordered delivery. Overflow (512KB) triggers
 * terminal.stream_reset and unsubscribes the browser from that session.
 */

import { ACCOUNT_WS_CLOSE_CODE, USER_STATUS, isUserStatusActive, userStatusDenialCode } from '../../../shared/user-status.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { applyCronExecutionResult } from '../cron/execution-result.js';
import {
  CONTROLLED_NODE_ACK_SERVER_URLS_FIELD,
  CONTROLLED_NODE_PUBLIC_URLS_ENV,
  parseControlledNodePublicUrls,
} from '../../../shared/controlled-node-endpoints.js';
import { AGENT_SKILLS_MESSAGE_PREFIX, AGENT_SKILLS_MSG } from '../../../shared/agent-skills.js';
import { AGENT_MCP_MESSAGE_PREFIX, AGENT_MCP_MSG } from '../../../shared/agent-mcp.js';
import { CLOUD_DOC_AUTO_SUMMARY_WS } from '../../../shared/cloud-docs.js';
import {
  COLLAB_LIMITS,
  COLLAB_WS_MSG,
  type CollabDeliverFrame,
  type CollabHistoryRequestFrame,
} from '../../../shared/cross-server-collab.js';
import { ControlledBrowserReadGate } from './controlled-browser-read-gate.js';
import { DaemonRequestTracker } from './daemon-request-tracker.js';
import { CommandAckOriginRouter } from './command-ack-origin-router.js';
import { MachineTerminalRouter } from './machine-terminal-router.js';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
  type MachineTerminalErrorCode,
} from '../../../shared/machine-terminal.js';
import WebSocket, { type RawData } from 'ws';
import { CLOCK_SYNC_FIELD } from '../../../shared/clock-sync.js';
import { performance } from 'node:perf_hooks';
import { randomUUID, createHash } from 'node:crypto';
import type { Database } from '../db/client.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { DAEMON_REBALANCE_WS_CLOSE_CODE, DAEMON_REBALANCE_WS_CLOSE_REASON, daemonPodRebalancer, setDefaultClaimStatePushHandler } from './daemon-pod-rebalance.js';
import type { Env } from '../env.js';
import { MemoryRateLimiter } from './rate-limiter.js';
import { SHARE_MESSAGE_LANE, SHARE_MESSAGE_LANE_MAX_PENDING, shareBrowserMessageLane, type ShareMessageLane } from './share-lanes.js';
import { randomHex, sha256Hex } from '../security/crypto.js';
import {
  hasActiveParticipantGrantForTree,
  isTokenHashParticipantGrant,
  isTurnAuthorityGrantActive,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthorityForSession,
  resolveOwnerRefreshEligibility,
  revokeAllTurnAuthorityGrantsForServer,
  revokeOwnerTurnAuthorityHashIfPresent,
  revokeTurnAuthorityGrantByHash,
  revokeTurnAuthorityGrantByToken,
} from '../share/shared-machine-authority.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_FIELD,
  SHARE_PROCESS_INPUT_COMMANDS,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  isTurnAuthorityRefreshRequestMessage,
  isTurnAuthorityRevokeMessage,
  type TurnAuthorityRefreshRequestMessage,
  type TurnAuthorityRefreshResponseMessage,
} from '../../../shared/shared-machine-authority.js';
import { resolveServerRole, resolveServerWebSocketAccess } from '../security/authorization.js';
import {
  COMPANION_REVOKED_WS_REASON,
  matchesCompanionFilter,
  tryVerifyCompanionAuthorization,
  type CompanionCredentialRecord,
  type CompanionProvenance,
  type CompanionWsFilter,
  type LiveCompanionConnectionEntry,
} from '../security/companion-ws.js';
import { isEffectiveTeamMembershipPluginActive } from '../security/effective-team-membership.js';
import { isSharedOrContributedServer } from '../security/server-share-boundary.js';
import { DAEMON_MSG } from '../../../shared/daemon-events.js';
import type { CliControlRuntimeStatus } from '../../../shared/cli-control.js';
import { TERMINAL_CONTROL, TERMINAL_STREAM_RESET_REASON } from '../../../shared/terminal-protocol.js';
import { SUPERVISION_TASK_CONSOLE_MSG } from '../../../shared/supervision-task-console.js';
import {
  CONTROLLED_NODE_HOST_AUTO_LINK_OUTCOME,
  validateControlledNodeLocalDaemonsMessage,
} from '../../../shared/controlled-node-host-link.js';
import { autoLinkControlledNodeHost } from '../services/controlled-node-host-link.js';
import type {
  CapabilityFinding,
  CapabilityInstallState,
  CapabilityOperationActivateFrame,
  CapabilityOperationCommitAckFrame,
  CapabilityOperationCommitAbortFrame,
  CapabilityOperationCommitResultFrame,
  CapabilityOperationCancelFrame,
  CapabilityOperationConfirmFrame,
  CapabilityOperationInstallFrame,
  CapabilityOperationProgressFrame,
  CapabilityOperationManageFrame,
  CapabilityOperationManageAckFrame,
  CapabilityOperationManageResultFrame,
} from '../../../shared/capability-management.js';
import {
  CAPABILITY_BLOB_ACTION,
  CAPABILITY_AUDIT_VERDICT,
  CAPABILITY_ERROR,
  CAPABILITY_FINDING_SEVERITY,
  CAPABILITY_KIND,
  CAPABILITY_INSTALL_STATE,
  CAPABILITY_LIMITS,
  CAPABILITY_MANAGE_ACTION,
  CAPABILITY_MANAGE_PHASE,
  CAPABILITY_MANAGE_RESULT_PHASE,
  CAPABILITY_OPERATION_MSG,
  CAPABILITY_READINESS,
  CAPABILITY_SCOPE,
  CAPABILITY_SOURCE_KIND,
  CAPABILITY_SYNC_MSG,
  isCapabilityInstallState,
  normalizeCapabilityMcpDefinition,
} from '../../../shared/capability-management.js';
import { issueCapabilityBlobAccess } from '../services/capability-package-storage.js';
import { CRON_DELIVERY_LEDGER_CAPABILITY_V2, CRON_MSG, normalizeCronExecutionDetail } from '../../../shared/cron-types.js';
import {
  abandonPriorGenerations,
  cancelPendingExec,
  registerPendingExec,
  resolvePendingExec,
  resolvePendingExecChunk,
  resolvePendingExecList,
  resolvePendingExecStop,
} from './machine-exec-registry.js';
import { resolvePendingComputerUse, abandonComputerUsePriorGenerations } from './computer-use-registry.js';
import {
  abandonAllCollabHistoryForTarget,
  abandonCollabHistoryPriorGenerations,
  resolvePendingCollabHistory,
  validateCollabHistoryResponseFrame,
} from './collab-history-registry.js';
import { resolvePendingAutoUnlock } from './auto-unlock-registry.js';
import { notifyRemoteDesktopAutoUnlock } from '../services/remote-desktop-auto-unlock-notification.js';
import { validateControlledNodeAutoUnlockResult } from '../../../shared/controlled-node-auto-unlock.js';
import {
  CONTROLLED_NODE_ACK_NODE_ID_FIELD,
  CONTROLLED_NODE_ACK_SERVER_ID_FIELD,
  parseControlledNodeId,
  type ControlledNodeId,
} from '../../../shared/controlled-node-identity.js';
import {
  NODE_ROLE,
  REMOTE_EXEC_MAX_ERROR_BYTES,
  REMOTE_EXEC_MAX_OUTPUT_BYTES,
  validateMachineExecFrame,
  validateMachineExecChunkFrame,
  validateMachineExecResultFrame,
  validateMachineExecListResultFrame,
  validateMachineExecStopResultFrame,
  type NodeRole,
} from '../../../shared/remote-exec.js';
import { validateComputerUseResultFrame } from '../../../shared/computer-use.js';
import { RESOURCE_EVENT_MSG, RESOURCE_TOPICS, type ResourceTopic } from '../../../shared/resource-events.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { PEER_AUDIT_COMMAND_ERRORS, PEER_AUDIT_MESSAGES } from '../../../shared/peer-audit.js';
import {
  AGY_BANKED_RESETS_DAEMON_MSG,
  AGY_BANKED_RESETS_ERROR,
  AGY_BANKED_RESETS_MSG,
  AGY_BANKED_RESETS_REQUEST_TYPES,
  AGY_BANKED_RESETS_RESPONSE_TYPES,
  AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS,
} from '../../../shared/agy-banked-resets.js';
import { PeerAuditUnicastRouter } from './peer-audit-unicast-router.js';
import { DirectFileTransferRouter } from './direct-file-transfer-router.js';
import { RemoteDesktopRouter } from './remote-desktop-router.js';
import { defaultPortForwardRouter } from './port-forward-router.js';
import { PORT_FORWARD_LIMITS, PORT_FORWARD_MSG } from '../../../shared/port-forward.js';
import type {
  RemoteDesktopGuestDeliveryResult,
  RemoteDesktopGuestOutboxAuthorityMatch,
  RemoteDesktopGuestOutboxExecutionTarget,
  RemoteDesktopPreservedRouteRef,
} from '../services/remote-desktop-guest-outbox-worker.js';
import { createTurnIceServerAuthority } from './turn-credentials.js';
import {
  DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES,
  isDirectConnectivityRuntimeStatus,
} from '../../../shared/direct-file-transfer.js';
import { FS_TRANSPORT_MSG } from '../../../shared/fs-transport-messages.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { FS_SESSION_ROOT_PATH } from '../../../src/shared/transport/fs.js';
import {
  FILE_TRANSFER_MSG,
  validateAttachmentRef,
  validateControlledFileTransferResponse,
} from '../../../shared/transport/file-transfer.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  validateMachineDirectFetchResponse,
  validateMachineDirectUploadResponse,
} from '../../../shared/machine-direct-file-transfer.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_MSG,
  SERVER_CLAIM_STATE,
  type ServerClaimState,
} from '../../../shared/anonymous-qr-auth.js';
import {
  parseAdvertisedControlledNodeCapabilities,
  type ControlledNodeCapability,
} from '../../../shared/controlled-node-capabilities.js';
import {
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_TERMINAL_REASON,
  validateRemoteDesktopActiveRoutesList,
  validateRemoteDesktopBrowserMessage,
  type RemoteDesktopAccessMode,
  type RemoteDesktopActiveRouteSummary,
  type RemoteDesktopTerminalReason,
} from '../../../shared/remote-desktop.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
} from '../../../shared/controlled-node-worker-refresh.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY,
  REMOTE_DESKTOP_CONSENT_CANCEL_REASON,
  REMOTE_DESKTOP_CONSENT_LIMITS,
  REMOTE_DESKTOP_CONSENT_MSG,
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_LINK_LIMITS,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR,
  REMOTE_DESKTOP_LOCAL_PASSWORD_MSG,
  REMOTE_DESKTOP_NODE_CONTEXT_MSG,
  REMOTE_DESKTOP_PRIVACY_MSG,
  REMOTE_DESKTOP_PRIVACY_PHASE,
  REMOTE_DESKTOP_SHELL_MSG,
  REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY,
  validateRemoteDesktopBootstrapProof,
  validateRemoteDesktopConsentMessage,
  validateRemoteDesktopLocalPasswordClientMessage,
  validateRemoteDesktopNodeAuthorityContext,
  validateRemoteDesktopPrivacyMessage,
  validateRemoteDesktopShellMessage,
  type RemoteDesktopShellLaunchContext,
  type RemoteDesktopOutboxEvent,
  type RemoteDesktopActor,
  type RemoteDesktopLocalPasswordStateMessage,
  type RemoteDesktopPrivacyBegin,
  type RemoteDesktopPrivacyEnd,
} from '../../../shared/remote-desktop-access.js';
import {
  LocalPasswordMutationError,
  UnattendedPasswordMutationError,
  UnattendedPasswordPolicyDeniedError,
  createServerUnattendedPasswordPepperRing,
  mutateLocalMachinePassword,
  queryLocalMachinePasswordState,
  selectUnattendedPasswordServerSecret,
  type UnattendedPasswordKdf,
} from '../services/remote-desktop-unattended-password.js';
import {
  HOST_ENDPOINT_ROLE,
  allocateActivePublicNodeId,
  provisionCanonicalHostIdentityForServer,
} from '../services/remote-desktop-host-identity.js';
import {
  hashBootstrapTicket,
  redeemBootstrapForRoute,
  resolveActiveGuestRouteForResume,
  resolveRedeemedGuestActor,
} from '../services/remote-desktop-guest-bootstrap.js';
import { hashBrowserKey } from '../services/remote-desktop-guest-links.js';
import {
  REMOTE_DESKTOP_CONSENT_STATE,
  REMOTE_DESKTOP_CONSENT_CANCEL_TRIGGER,
  cancelAttendedConsents,
  consumeApprovedAttendedConsent,
  createRemoteDesktopConsentResultConsumer,
  getAttendedConsent,
  remoteDesktopConsentCancellation,
  requestAttendedConsent,
  type RemoteDesktopConsentDispatchCommand,
} from '../services/remote-desktop-consent-coordinator.js';
import {
  acknowledgeFreshFrame,
  acknowledgeShield,
  getPrivacyState,
  markRecoveryRequired,
  setRemoteDesktopPendingRouteCancellationDispatcher,
  type RemoteDesktopManagementPrivacyCommand,
  type RemoteDesktopPendingRouteCancellationCommand,
} from '../services/remote-desktop-management-privacy.js';
import type {
  RemoteDesktopShellEndpointAuthority,
  RemoteDesktopShellLaunchContextDispatcher,
} from '../services/remote-desktop-shell-launch-context.js';
import { readDatabaseClock } from '../services/remote-desktop-guest-due-worker.js';
import { isRemoteDesktopFeatureEnabled } from '../../../shared/remote-desktop-feature.js';
import { resolveRemoteDesktopSessionProfile } from '../../../shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_INSTALL_MSG,
  REMOTE_DESKTOP_PERMISSION_MSG,
  validateRemoteDesktopInstallStateMessage,
} from '../../../shared/remote-desktop-install.js';
import {
  REMOTE_DESKTOP_LOGIN_SCREEN_MSG,
  validateRemoteDesktopLoginScreenStateMessage,
} from '../../../shared/remote-desktop-login-screen.js';
import {
  CONTROLLED_NODE_OS_WIN,
  isControlledNodeArch,
  isControlledNodeOs,
  type ControlledNodeOs,
} from '../../../shared/controlled-node-artifacts.js';
import {
  CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
  CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION,
} from '../../../shared/controlled-node-service.js';
import {
  buildLegacyWindowsUpgradeRescueCommand,
  buildLegacyWindowsUpgradeRestartCommand,
  LEGACY_WINDOWS_UPGRADE_RESCUE_EXEC_TIMEOUT_MS,
  LEGACY_WINDOWS_UPGRADE_RESTART_EXEC_TIMEOUT_MS,
  type LegacyWindowsUpgradeRestartThrottle,
  resolveLegacyWindowsUpgradePublisherSignerSha256,
  resolveLegacyWindowsUpgradeRestartAttempt,
} from './windows-controlled-node-upgrade-rescue.js';
import { REPO_MSG, REPO_RELAY_TYPES } from '../../../shared/repo-types.js';
import { TRANSPORT_RELAY_TYPES, TRANSPORT_MSG } from '../../../shared/transport-events.js';
import { isEmbeddingStatus } from '../../../shared/embedding-status.js';
import { isCoreLaneStatus } from '../../../shared/core-lane-status.js';
import {
  DAEMON_LIVENESS_MSG,
  DAEMON_STATS_MSG,
  hasDaemonLiveness,
  hasAnyDaemonSystemStats,
  pickDaemonLiveness,
} from '../../../shared/daemon-stats.js';
import {
  MEMORY_WS,
  isMemoryManagementRequestType,
  isMemoryManagementResponseType,
} from '../../../shared/memory-ws.js';
import { SESSION_IDENTITY_WS, SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS } from '../../../shared/session-identity-ws.js';
import {
  getLoadedEnterpriseServerPlugin,
  getPresenceRouteStore,
  notifyEnterpriseTaskPairSummaryUpdated,
} from '../enterprise-host.js';
import type {
  EffectiveUserIdentityPayload,
  PresenceRouteEntry,
  PresenceRouteStore,
  TaskPairAuditEventContext,
} from '../enterprise-contract.js';
import {
  ENTERPRISE_DELEGATION_MSG,
  parseEnterpriseDelegationReceiptPayload,
  type EnterpriseDelegationPayload,
  type EnterpriseDelegationReceipt,
} from '../../../shared/enterprise-delegation.js';
import {
  getSessionIdentityProfile as getServerSessionIdentityProfile,
  upsertSessionIdentityProfile as upsertServerSessionIdentityProfile,
  deleteSessionIdentityProfile as deleteServerSessionIdentityProfile,
  upsertSessionIdentityMetadata,
  deleteSessionIdentityMetadata,
  getSessionIdentityMetadata,
} from '../db/session-identity-queries.js';
import { sessionIdentitySessionKey } from '../../../shared/session-identity.js';
import { normalizeSessionIdentityContent, sessionIdentityContentLength } from '../../../shared/session-identity.js';
import {
  buildSupervisorDefaultsChangedFrame,
  readEffectiveServerSupervisionDefaults,
  withOwnerSupervisionPrefsTransaction,
} from '../util/supervision-defaults-sync.js';
import {
  MEMORY_MANAGEMENT_CONTEXT_FIELD,
  type AuthenticatedMemoryManagementContext,
  type MemoryManagementBoundProject,
  type MemoryManagementRole,
} from '../../../shared/memory-management-context.js';
import {
  MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES,
  MEMORY_MANAGEMENT_ERROR_CODES,
} from '../../../shared/memory-management.js';
import {
  MEMORY_FEATURE_CONFIG_MSG,
  MEMORY_FEATURE_CONFIG_PREF_KEY,
  MEMORY_FEATURE_FLAGS,
  encodeMemoryFeatureFlagValuesJson,
  getMemoryFeatureFlagDefinition,
  isMemoryFeatureFlag,
  memoryFeatureFlagEnvKey,
  parseMemoryFeatureFlagValuesJson,
  computeEffectiveMemoryFeatureFlags,
  resolveMemoryFeatureFlagValue,
  type FeatureFlagValueSource,
  type MemoryFeatureFlag,
  type MemoryFeatureFlagResolutionLayers,
  type MemoryFeatureFlagValues,
} from '../../../shared/feature-flags.js';
import { EXECUTION_CLONE_KIND } from '../../../shared/execution-clone.js';
import {
  MSG_COMMAND_ACK,
  MSG_COMMAND_FAILED,
  MSG_DAEMON_ONLINE,
  MSG_DAEMON_OFFLINE,
  ACK_FAILURE_DAEMON_OFFLINE,
  ACK_FAILURE_ACK_TIMEOUT,
  ACK_FAILURE_DAEMON_ERROR,
  RECONNECT_GRACE_MS,
  ACK_TIMEOUT_MS,
  ACK_TIMEOUT_RETRY_LIMIT,
  ACK_DEDUP_TTL_MS,
  INFLIGHT_GC_TTL_MS,
  COMMAND_ACK_ORIGIN_TTL_MS,
  type AckFailureReason,
} from '../../../shared/ack-protocol.js';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
} from '../../../shared/ask-answer.js';
import {
  TCP_TUNNEL_DAEMON_MAGIC,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  isTcpTunnelAbortClose,
  isTcpTunnelDrainedClose,
  packClientTcpTunnelCloseAbortFrame,
  packClientTcpTunnelFrame,
  packDaemonTcpTunnelCloseAbortFrame,
  packDaemonTcpTunnelFrame,
  packDaemonTcpTunnelOpenFrame,
  parseClientTcpTunnelFrame,
  parseDaemonTcpTunnelFrame,
} from '../../../shared/local-tcp-tunnel.js';
import { resolveStandardServerTunnelAccess } from '../routes/share-http-auth.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import { getSessionRuntimeType } from '../../../shared/agent-types.js';
import { updateServerHeartbeat, updateServerStatus, upsertDiscussion, insertDiscussionRound, upsertSubSessionWithResult, createSubSessionsBatch, getSubSessionById, deleteSubSession, isExecutionCloneRow, updateSubSession, upsertOrchestrationRun, updateProviderStatus, clearProviderStatus, updateProviderRemoteSessions, upsertSessionTextTailCacheEvent, scheduleSessionTextTailCacheEvent, flushSessionTextTailCacheForServer, getUserPref, setUserPref, deleteUserPref, getDbSessionsByServer, getUserById, insertDiscussionComment } from '../db/queries.js';
import {
  SUBSESSION_CREATED_BATCH_MSG,
  SUBSESSION_SYNC_BATCH_MAX_ITEMS,
  SUBSESSION_SYNC_BATCH_MSG,
} from '../../../shared/scale-limits.js';
import {
  DEFAULT_SESSION_RESTART_TIMEOUT_MS,
  type AppliedSessionRestartState,
  type SessionRestartRelayResult,
} from '../../../shared/session-restart-contract.js';
import {
  activateCapabilityVersion,
  advanceCapabilityOperation,
  updateCapabilityOperation,
  acknowledgeCapabilityReadiness,
  completeCapabilityCommit,
  expireCapabilityPendingActivations,
  expireCapabilityPreActivationOperations,
  failCapabilityOperationsForDisconnectedServer,
  getCapabilityOperation,
  getCapabilitySyncSnapshot,
  getCapabilityAuthorityRecordSet,
  getPendingCapabilityAuthorization,
  listPendingCapabilityAuthorizations,
  listPendingCapabilityBlobUploads,
  failCapabilityPendingActivation,
  advanceLocalCapabilityManageResult,
  markLocalCapabilityManageCommitSent,
  listReplayableLocalCapabilityManageRequests,
  manageCapability,
  type LocalCapabilityManageRequestView,
} from '../db/capabilities.js';
import { toDiscussionCommentView } from '../share/discussion-comment-view.js';
import { resolveCoveredSessionNames } from '../share/covered-sessions.js';
import logger from '../util/logger.js';
import {
  toCapabilityOperationAuthorizeFrame,
  toCapabilitySummary,
  toCapabilitySyncSnapshot,
  toCapabilitySyncAuthorityFrame,
} from '../services/capability-wire.js';
import {
  createCapabilityAuthorizationSigner,
  type CapabilityAuthorizationSigner,
} from '../services/capability-authorization.js';
import {
  TIMELINE_DELIVERY_METRICS,
  countableTimelineEventType,
} from '../../../shared/timeline-delivery-telemetry.js';
import { addCounter, incrementCounter, snapshotCounters } from '../util/metrics.js';
import { logAudit } from '../security/audit.js';
import { pickReadableSessionDisplay } from '../../../shared/session-display.js';
import { isKnownTestSessionLike } from '../../../shared/test-session-guard.js';
import {
  ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES,
  ASK_QUESTION_PUSH_RECOMMENDED_LABEL_MAX_CHARS,
  ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS,
  PUSH_DATA_ASK_TS_FIELD,
  PUSH_DATA_NON_BLOCKING_FIELD,
  PUSH_TIMELINE_EVENT_MAX_AGE_MS,
  TIMELINE_SUPPRESS_PUSH_FIELD,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
  classifyTaskPairNotificationType,
  isSubSessionName,
  type PushNotificationType,
} from '../../../shared/push-notifications.js';
import {
  buildDefaultAskQuestionAnswer,
  normalizeAskQuestionsPayload,
} from '../../../shared/ask-question-normalize.js';
import { isCodexAsyncQuestionId } from '../../../shared/codex-user-input.js';
import {
  TASK_PAIR_TIMELINE_EVENT,
  SUBSESSION_NAME_PREFIX,
  isAppliedVerdict,
  isAutoCreatedSubSessionName,
  type TaskPairVerdictJudgement,
} from '../../../shared/task-pair.js';
import { TASK_PAIR_CLOSE_MSG } from '../../../shared/task-pair-close.js';
import { TASK_PAIR_BRIEF_MSG } from '../../../shared/task-pair-brief.js';
import { SUPERVISION_AUTO_RESOLVE_MSG } from '../../../shared/supervision-auto-resolve.js';
import {
  GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
  isGlobalTaskTerminalStatus,
  normalizeGlobalTaskAuditSummary,
  normalizeGlobalTaskSchedulingSummary,
  type GlobalTaskSummaryRow,
} from '../../../shared/global-task-mode.js';
import {
  upsertGlobalTaskSummariesBatchChanges,
  upsertGlobalTaskSummaryWithChange,
  type GlobalTaskSummaryUpsertInput,
} from '../db/global-task-summaries.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { pushStreamHub } from '../services/push-stream-hub.js';

function isSuppressedOrStaleTimelineEvent(
  payload: Record<string, unknown> | undefined,
  eventTs: number | undefined,
  now = Date.now(),
): boolean {
  if (payload?.[TIMELINE_SUPPRESS_PUSH_FIELD] === true) return true;
  return typeof eventTs === 'number' && Number.isFinite(eventTs) && now - eventTs > PUSH_TIMELINE_EVENT_MAX_AGE_MS;
}
import {
  adaptSharedContextRuntimeConfigForSupportedBackends,
  LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
  normalizeSharedContextRuntimeConfig,
  SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL,
  SHARED_CONTEXT_RUNTIME_CONFIG_MSG,
  type SharedContextRuntimeConfigInput,
} from '../../../shared/shared-context-runtime-config.js';
import { isServerLinkResyncStatePayload } from '../../../shared/session-activity-types.js';
import {
  DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION,
  DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL,
  DAEMON_UPGRADE_BLOCK_REASON,
  DAEMON_UPGRADE_BUSY_RETRY_INTERVAL_MS,
  DAEMON_UPGRADE_DEFERRAL_FIELD,
  DAEMON_UPGRADE_DEFERRAL_RETRY_MARGIN_MS,
  DAEMON_UPGRADE_RETRY_AFTER_FIELD,
  isDaemonUpgradeDeferral,
  isTimeGatedDaemonUpgradeReason,
  DAEMON_UPGRADE_COOLDOWN_RETRY_MAX_MS,
  DAEMON_UPGRADE_COOLDOWN_RETRY_MIN_MS,
  DAEMON_UPGRADE_DELIVERY_STATUS,
  DAEMON_UPGRADE_IDLE_EDGE_MIN_INTERVAL_MS,
  DAEMON_UPGRADE_SOURCE,
  CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS,
  CONTROLLED_NODE_UPGRADE_STATUS,
  CONTROLLED_NODE_UPGRADE_WAIT_REASON,
  controlledNodeUpgradeRetryDelayMs,
  controlledNodeUpgradeStaggerMs,
  isControlledNodeUpgradeOrBridgeAvailable,
  isDaemonAutoUpgradeAvailable,
  isDaemonAutoUpgradeDisabledByEnv,
  isRetryableDaemonUpgradeBlockReason,
  validateControlledNodeUpgradeBlockedMessage,
  type ControlledNodeUpgradeStatus,
  type DaemonAutoUpgradeView,
  type DaemonUpgradeBlockedAckDisposition,
} from '../../../shared/daemon-upgrade.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_MSG,
  validateControlledNodeWorkerRefreshStatusMessage,
  type ControlledNodeWorkerRefreshStatusMessage,
} from '../../../shared/controlled-node-worker-refresh.js';
import {
  P2P_WORKFLOW_MSG,
  isP2pWorkflowRequestId,
  parseP2pWorkflowMessageType,
  type P2pWorkflowMessageDescriptor,
  type P2pWorkflowMessageType,
} from '../../../shared/p2p-workflow-messages.js';
import {
  P2P_BRIDGE_ERROR_CODES,
  P2P_BRIDGE_PENDING_REQUEST_TIMEOUT_MS,
  P2P_BRIDGE_PENDING_REQUESTS_GLOBAL,
  P2P_BRIDGE_PENDING_REQUESTS_PER_SOCKET,
  P2P_CAPABILITY_FRESHNESS_TTL_MS,
} from '../../../shared/p2p-workflow-constants.js';
import { DaemonUpgradeCoordinator, type RequestDaemonUpgradeResult } from './daemon-upgrade-coordinator.js';
import {
  resolveControlledNodeUpgradeArtifactAvailability,
  type ControlledNodeResolvedUpgradeArtifactAvailability,
} from '../services/controlled-node-artifact-catalog.js';
import {
  WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
  evaluateWindowsControlledNodeTransition,
  hasWindowsControlledNodeTransitionConfig,
  isWindowsControlledNodeOs,
  normalizeControlledNodeOsAlias,
} from '../services/windows-controlled-node-transition.js';
import type { DaemonUpgradeSource } from '../../../shared/daemon-upgrade.js';
import {
  DAEMON_AUTH_RECONCILE_BUDGET_MS,
  DAEMON_AUTH_RECONCILE_RETRY_DELAYS_MS,
  DAEMON_AUTH_SLOW_PHASE_MS,
  DAEMON_CONNECTION_DUEL_REPLACEMENTS,
  DAEMON_CONNECTION_DUEL_WINDOW_MS,
} from '../../../shared/daemon-auth.js';
import {
  SHARE_LIFECYCLE_ACTOR_COMMANDS,
  SHARE_REASONS,
  buildSharedActorEnvelope,
  commandSessionName,
  evaluateShareCommand,
  filterShareDaemonMessage,
  resolveShareCoverageFromDb,
  shareStateCoversSession,
  shareStateMayUseIdentity,
  shareTargetKey,
  type EffectiveCoverage,
  type ShareCoverageResolver,
  type ShareCommandDecision,
  type ShareLifecycleTargetContext,
  type ShareReason,
  type ShareScopedSocketState,
  type ShareSubSessionRecordLookup,
  type ShareTarget,
} from './share-policy.js';
import {
  sanitizeP2pRunForPersistAndBroadcast,
  sanitizeP2pRunUpdateForBroadcast,
} from '../p2p-workflow-sanitize.js';
import {
  OpenSpecAutoDeliverProjectionCache,
  type OpenSpecAutoDeliverConflictSummary,
  type OpenSpecAutoDeliverSanitizedProjection,
} from '../openspec-auto-deliver-projection.js';
import type { OpenSpecAutoDeliverListRow } from '../../../shared/openspec-auto-deliver-types.js';
import {
  OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE,
  OPENSPEC_AUTO_DELIVER_MSG,
  isOpenSpecAutoDeliverMessageType,
  isOpenSpecAutoDeliverTerminalStage,
} from '../../../shared/openspec-auto-deliver-constants.js';
import { sanitizeProjectName } from '../../../shared/sanitize-project-name.js';
import {
  SESSION_GROUP_CLONE_CAPABILITY_V1,
  SESSION_GROUP_CLONE_MSG,
  SESSION_GROUP_CLONE_STATES,
  cloneP2pConfigWithSessionRemap,
  mainSessionNameForProjectSlug,
  type SessionGroupCloneCleanupResource,
  type SessionGroupCloneEvent,
  type SessionGroupCloneResult,
  type SessionGroupCloneSkippedMember,
  type SessionGroupCloneWarning,
} from '../../../shared/session-group-clone.js';
import { sessionIdentityProjectKey } from '../../../shared/session-identity.js';
import { GIT_REMOTE_CLONE_CAPABILITY_V1 } from '../../../shared/git-remote-url.js';
import { AGENT_AVAILABILITY_MSG } from '../../../shared/agent-availability.js';
import { P2P_CONFIG_MSG } from '../../../shared/p2p-config-events.js';
import { p2pSessionConfigLegacyPrefKeys, p2pSessionConfigPrefKey } from '../../../shared/p2p-config-scope.js';
import { isP2pSavedConfig, type P2pSavedConfig } from '../../../shared/p2p-modes.js';
import { FS_READ_ERROR_CODES } from '../../../shared/fs-read-error-codes.js';
import {
  TIMELINE_HISTORY_CANCEL_CAPABILITY,
  TIMELINE_CURSOR_DIRECTIONS,
  isTimelineHistoryContentFilter,
  TIMELINE_MESSAGES,
  TIMELINE_PROTOCOL_CAPABILITY,
  TIMELINE_RESPONSE_SOURCES,
  TIMELINE_RESPONSE_STATUS,
  TIMELINE_SUBSCRIPTION_MODES,
  TIMELINE_FULL_LATEST_VALUE_COALESCE_WINDOW_MS,
  TIMELINE_SUMMARY_LATEST_VALUE_COALESCE_WINDOW_MS,
  TIMELINE_TERMINAL_SESSION_STATES,
  type TimelineSubscriptionMode,
} from '../../../shared/timeline-protocol.js';
import { isVisibleSessionStatePayload } from '../../../shared/session-activity-types.js';
import { TIMELINE_PAYLOAD_BUDGET_BYTES } from '../../../shared/timeline-payload-budget.js';
import {
  TIMELINE_HISTORY_LIMITS,
  clampTimelineHistoryBudget,
  clampTimelineHistoryLimit,
} from '../../../shared/timeline-history-limits.js';
import type { DaemonBuildInfo } from '../../../shared/build-manifest-types.js';
import {
  TIMELINE_REQUEST_ERROR_REASONS,
  isRecoverableTimelineRequestErrorReason,
} from '../../../shared/timeline-history-errors.js';
import {
  deriveShareTransitionKey,
  normalizeExistingShareTarget,
  shareTargetFromSessionName,
  shareTargetRef,
  writeShareAuditEvent,
  type ShareAuditActionType,
  type ShareTargetInput,
  revokeSharesForSubSession,
} from '../db/tab-sharing.js';
import { evaluateSharedCommandRateLimit } from '../share/share-rate-limit.js';
import {
  SHARE_BROWSER_COMMANDS,
  SHARE_DISCUSSION_EVENTS,
  rawSubSessionIdFromDisplayName,
  type SharedActorEnvelope,
} from '../../../shared/tab-sharing.js';
import {
  containsLegacyLiveQueueEvidence,
  isTransportQueueEventType,
  isValidTransportQueueWireEvent,
} from '../../../shared/transport-queue-wire.js';
import type { QueueSnapshot } from '../../../shared/transport-queue-types.js';

const AUTH_TIMEOUT_MS = 5000;
const MAX_QUEUE_SIZE = 100;
export const DAEMON_QUEUE_MAX_SIZE = MAX_QUEUE_SIZE;
export const DAEMON_DEFERRED_AUTO_BOOTSTRAP_MAX_SIZE = 200;
export type AutoBootstrapStartOutcome = 'sent' | 'queued' | 'rejected';
const AUTO_BOOTSTRAP_DELIVERED_TTL_MS = 5 * 60 * 1000;
const AUTO_BOOTSTRAP_DELIVERED_MAX = 1_000;
const AUTO_BOOTSTRAP_VERIFY_RETRY_MS = 250;
/**
 * A command buffered while the daemon was unreachable is only meaningful for a
 * short outage. Replaying it after a long one re-executes an intent the user
 * has long since moved past (a stale `/model`, edit, delete...), so it is
 * dropped instead of delivered on the next authentication.
 */
export const DAEMON_QUEUE_REPLAY_MAX_AGE_MS = 10 * 60 * 1000;
const DAEMON_UPGRADE_BLOCKED_FAILURE_DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DAEMON_UPGRADE_BLOCKED_FAILURE_DEDUP_MAX = 1_000;
const LEGACY_UPGRADE_RESCUE_RETRY_BASE_MS = 60_000;
const LEGACY_UPGRADE_RESCUE_RETRY_MAX_MS = 15 * 60_000;
let resolveLegacyUpgradePublisherSigner = resolveLegacyWindowsUpgradePublisherSignerSha256;

export function __setLegacyUpgradePublisherSignerResolverForTests(
  resolver: typeof resolveLegacyWindowsUpgradePublisherSignerSha256,
): () => void {
  const previous = resolveLegacyUpgradePublisherSigner;
  resolveLegacyUpgradePublisherSigner = resolver;
  return () => { resolveLegacyUpgradePublisherSigner = previous; };
}
const SUBSESSION_QUEUE_RELAY_FIELDS = [
  'queueEpoch',
  'queueAuthorityId',
  'pendingMessageVersion',
  'pendingMessageEntries',
  'failedMessageEntries',
  'resetReason',
  'dropReason',
  'activityGeneration',
  'degraded',
  'degradedReason',
] as const;

function buildSubsessionQueueRelay(msg: Record<string, unknown>): Partial<{
  queueSnapshot: QueueSnapshot;
  queueEpoch: unknown;
  queueAuthorityId: unknown;
  pendingMessageVersion: unknown;
  pendingMessageEntries: unknown;
  failedMessageEntries: unknown;
  resetReason: unknown;
  dropReason: unknown;
  activityGeneration: unknown;
  degraded: unknown;
  degradedReason: unknown;
}> {
  const relay: Record<string, unknown> = {};
  const queueSnapshot = msg.queueSnapshot;
  if (
    queueSnapshot
    && typeof queueSnapshot === 'object'
    && !Array.isArray(queueSnapshot)
    && isValidTransportQueueWireEvent(queueSnapshot)
    && queueSnapshot.type === 'transport.queue.snapshot'
  ) {
    relay.queueSnapshot = queueSnapshot;
  }
  for (const field of SUBSESSION_QUEUE_RELAY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(msg, field)) relay[field] = msg[field];
  }
  return relay;
}
const MAX_BROWSER_PAYLOAD = TIMELINE_PAYLOAD_BUDGET_BYTES.CHAT_HISTORY_TRACE_HARD_LIMIT;
/**
 * Conservative upper bound for the result envelope on the JSON wire. A single
 * UTF-8 control byte can expand to a six-byte `\u00XX` escape, so transport
 * headroom must be based on escaped JSON rather than only decoded field bytes.
 */
export const MACHINE_EXEC_RESULT_MAX_WIRE_BYTES =
  (REMOTE_EXEC_MAX_OUTPUT_BYTES * 2 + REMOTE_EXEC_MAX_ERROR_BYTES) * 6 + 64 * 1024;
/**
 * Global inbound WS ceiling. 16 MiB remains above the existing ~10 MiB
 * fs.write envelope and worst-case escaped exec-result envelope, while removing
 * ws's much wider 100 MiB default pre-parse allocation surface.
 */
export const SERVER_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_MEMORY_MANAGEMENT_REQUESTS_PER_SOCKET = 32;
// Desktop with pinned panels + many sessions can fire 60+ subscribe/repo/repo
// detect / fs.git_status / chat.subscribe / ping messages on initial connect.
// A reconnect within 10s doubles that. 120 was right at the cliff edge and
// caused user-typed `session.send` messages to be dropped (and surfaced as
// instant `command.failed`) when the limiter consumed all tokens during init.
// 300 gives 3x headroom for normal init bursts without making abuse easier:
// real abuse patterns send orders-of-magnitude more.
const BROWSER_RATE_LIMIT = 300;
const BROWSER_RATE_WINDOW = 10_000; // 10s
const FS_PENDING_UNICAST_TIMEOUT_MS = 20_000;
const SESSION_GROUP_CLONE_CONTEXT_TTL_MS = 10 * 60 * 1000;
/**
 * Master switch for the per-browser rate limiter.
 *
 * Why this exists as a flag rather than a deletion: the browser-side burst
 * problem isn't fixed yet (a reconnect or multi-panel desktop tab still
 * fires 60+ messages within the first ~2 s, and a reconnect within the
 * 10 s window doubles that). Turning the limiter off avoids the worst
 * symptom — `session.send` getting dropped → instant `command.failed` →
 * UI bubble flips to failed within milliseconds — which surfaces in
 * production as the wall-of-`rate_limited`-errors users have been seeing.
 *
 * The proper fix is reducing the burst itself (coalescing fs.git_status /
 * repo.detect, debouncing terminal.subscribe replays, etc.) rather than
 * raising the limit further. Until that lands, leave this OFF. To turn
 * the limiter back on, flip the flag — no other changes required.
 */
const BROWSER_RATE_LIMIT_ENABLED = false;
// Dedicated read-plane limiter stays enabled even while the legacy global
// limiter is disabled. It cannot block session.send/STOP/control traffic and
// bounds old browsers that predate owner-side single-flight.
const BROWSER_DATA_READ_RATE_LIMIT = 64;
const BROWSER_DATA_READ_RATE_WINDOW_MS = 10_000;
const BROWSER_DATA_READ_TYPES: ReadonlySet<string> = new Set([
  'fs.ls',
  'fs.git_status',
  TRANSPORT_MSG.LIST_MODELS,
  TIMELINE_MESSAGES.HISTORY_REQUEST,
  AGENT_AVAILABILITY_MSG.DETECT,
]);
// 4MB per (session, browser). Heavy output (build logs, large `cat`, log tail)
// can burst tens of KB per frame; at 1MB the queue overflowed within a few
// frames during heavy output and triggered stream_reset cascades, which the
// browser then de-rated to "几秒一次更新". 4MB gives ~1s of breathing room
// at typical egress rates without holding meaningful memory (a single ws
// per session, queue is reset on overflow anyway).
const QUEUE_MAX_BYTES = 4 * 1024 * 1024;
/** Resume sending only after in-flight bytes drain to a quarter of the budget.
 *  Resuming at the high-water mark would flap: one callback frees a few KB and
 *  the next full frame immediately re-triggers the overflow. */
const QUEUE_LOW_WATER_BYTES = QUEUE_MAX_BYTES / 4;
/** How long a socket may stay paused before its budget is forgiven once. Bounds
 *  the damage of a wedged peer without letting every dropped frame buy a fresh
 *  budget the way the old queue-replacement did. */
const QUEUE_PAUSE_GRACE_MS = 2_000;
const SUBSESSION_OWNERSHIP_RETRY_DELAYS_MS = [50, 150, 350] as const;
/** Timeline JSON is bounded separately from raw PTY so a slow hidden tab cannot
 * consume an unbounded amount of server memory. Control/ack frames remain on
 * their direct liveness path and never enter this queue. */
const TIMELINE_SOCKET_QUEUE_MAX_BYTES = 64 * 1024 * 1024;
// A healthy browser can legitimately have ~1.5k timeline frames queued during
// initial history hydration. Keep a bounded queue, but leave enough headroom
// that this normal burst is not mistaken for transport backpressure.
const TIMELINE_SOCKET_QUEUE_MAX_ITEMS = 65_536;
// Initial history hydration can legitimately enqueue several multi-hundred-KB
// frames on a local socket. Treat only a sustained ~16 MiB transport buffer as
// real overflow; below that, healthy sockets stay on the direct path.
const TIMELINE_SOCKET_BUFFERED_HIGH_WATER = 16 * 1024 * 1024;
/** Bound gap-control traffic when a peer remains congested for a long time. */
const TIMELINE_SOCKET_GAP_RATE_MAX = 16;
/** Frames whose send completes synchronously are drained in bounded batches
 *  per event-loop turn, then the pump yields (no recursion, no starvation). */
const TIMELINE_QUEUE_PUMP_BATCH = 256;
const TIMELINE_QUEUE_PUMP_BUDGET_MS = 4;
const TIMELINE_SOCKET_GAP_RATE_WINDOW_MS = 1_000;
const TIMELINE_SOCKET_MAX_PENDING_GAPS = 256;

/**
 * Stable identity for latest-value timeline payloads.  Daemons may construct
 * equivalent objects in a different key order on each tick; treating those
 * as different values would defeat unchanged-payload suppression.
 */
function timelinePayloadFingerprint(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(timelinePayloadFingerprint).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${timelinePayloadFingerprint(record[key])}`).join(',')}}`;
}

/**
 * Safe ws.send: checks readyState, wraps in try/catch.
 * Returns true if sent, false if socket not open or send threw.
 * Calls onFail() if the send could not be delivered.
 */
function safeSend(ws: WebSocket, data: string | Buffer, onComplete?: (err?: Error) => void): boolean {
  if (ws.readyState !== WebSocket.OPEN) {
    onComplete?.(new Error('not open'));
    return false;
  }
  try {
    ws.send(data, { binary: Buffer.isBuffer(data) }, (err) => {
      onComplete?.(err);
    });
    return true;
  } catch (e) {
    onComplete?.(e instanceof Error ? e : new Error(String(e)));
    return false;
  }
}

/** Message types allowed to be forwarded from browser → daemon */
// Browser→daemon message filtering: auth + rate-limit + payload-size are the real
// security boundaries. The daemon command-handler ignores unknown types via its
// switch default. No whitelist needed — it only caused silent message drops when
// new features were added to the daemon but not mirrored here.

// ── Terminal forwarding queue (per (session, browser)) ────────────────────────

/**
 * Per-(session, browser) forwarding queue.
 * Tracks in-flight bytes via ws.send() callbacks.
 * On overflow, triggers the provided overflow handler (send reset, unsubscribe).
 */
class TerminalForwardQueue {
  private bufferedBytes = 0;
  /** True once the high-water mark was hit; stays true until in-flight bytes
   *  drain back below the low-water mark. While set, terminal frames are
   *  dropped WITHOUT re-notifying the client (see `overflowNotified`). */
  private paused = false;
  private pausedSince = 0;
  /** Bumped when the grace valve forgives the outstanding budget. Frames sent
   *  before the bump belong to a dead generation: their `ws.send` callbacks
   *  must NOT decrement the new accounting, or a late callback would push
   *  `bufferedBytes` negative and hand the socket credit it never earned —
   *  re-opening the unbounded-in-flight hole this class exists to close. */
  private epoch = 0;
  /** One stream_reset per overflow episode, not one per dropped frame. */
  private overflowNotified = false;
  /** Frames were withheld during a pause (or forgiven by the grace valve) and
   *  the browser has not yet been told that the socket is writable again. */
  private droppedSinceResume = false;

  /** In-flight bytes this queue has handed to `ws.send` and not yet seen
   *  acknowledged. Exposed so overflow handling can decide when the socket is
   *  writable again instead of resetting the counter. */
  get inFlightBytes(): number {
    return this.bufferedBytes;
  }

  /** True while the socket is above the high-water mark. */
  get isPaused(): boolean {
    return this.paused;
  }

  /**
   * @returns `'sent'` | `'dropped'` — `'dropped'` means the frame did not go
   *          out. The caller decides whether that is the FIRST drop of this
   *          episode (worth a stream_reset) by checking `takeOverflowNotice()`.
   */
  send(ws: WebSocket, data: string | Buffer, onOverflow: () => void, onResume?: () => void): 'sent' | 'dropped' {
    const size = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    let resumeAfterSend = false;

    const now = Date.now();
    if (this.paused || this.bufferedBytes + size > QUEUE_MAX_BYTES) {
      // A single frame larger than the whole budget with NOTHING in flight is
      // not congestion — there is no backlog to drain. Drop just that frame and
      // let the next one through; pausing here would stall a healthy socket.
      //
      // Such a drop must NOT consume the overflow episode's one-shot notice.
      // It is not an episode: nothing is paused, so nothing will ever clear
      // `overflowNotified` again, and the next REAL congestion episode would be
      // silently swallowed — the browser would keep a gap it is never told
      // about and would sit there until the user reloads.
      if (!this.paused && this.bufferedBytes === 0) {
        const hadNotice = this.overflowNotified;
        onOverflow();
        this.overflowNotified = hadNotice;
        return 'dropped';
      }
      if (!this.paused) {
        this.paused = true;
        this.pausedSince = now;
      }
      // From here every drop is a gap the browser can only close with a
      // snapshot that the socket must be able to carry.
      this.droppedSinceResume = true;
      // Escape valve. If the socket never acknowledges (a wedged connection, or
      // a peer whose main thread has stopped reading), staying paused forever
      // would freeze the terminal — the exact "终端卡住不更新, 刷新才恢复"
      // regression the stream_reset design was written to avoid. So the budget
      // IS eventually forgiven, but at most once per grace window instead of on
      // every dropped frame: the old code replaced the whole queue on each
      // overflow, which handed out a brand-new 4MB while the previous 4MB was
      // still unacknowledged, so one socket's real backlog had no bound at all.
      if (now - this.pausedSince >= QUEUE_PAUSE_GRACE_MS) {
        // Forgive the outstanding budget, and retire the generation with it so
        // the still-unacknowledged frames cannot decrement the fresh counter.
        this.epoch += 1;
        this.bufferedBytes = 0;
        this.paused = false;
        this.overflowNotified = false;
        this.pausedSince = 0;
        // Frames were dropped for the whole pause and the snapshot the browser
        // asked for at its start could not be delivered either.
        resumeAfterSend = this.droppedSinceResume;
        this.droppedSinceResume = false;
      } else {
        onOverflow();
        return 'dropped';
      }
    }

    this.bufferedBytes += size;
    const sentEpoch = this.epoch;
    safeSend(ws, data, (err) => {
      // A callback from a forgiven generation refers to bytes that were already
      // written off. Decrementing here would drive the counter negative and let
      // the next burst exceed the high-water mark by exactly that much.
      const sameEpoch = sentEpoch === this.epoch;
      if (sameEpoch) this.bufferedBytes -= size;
      if (err) {
        // Socket closed or errored — treat as overflow to trigger cleanup
        this.paused = true;
        onOverflow();
        return;
      }
      // Drained far enough to resume. The low-water mark (a quarter of the
      // budget) gives the socket real headroom instead of flapping at the
      // threshold.
      if (sameEpoch && this.paused && this.bufferedBytes <= QUEUE_LOW_WATER_BYTES) {
        this.paused = false;
        this.overflowNotified = false;
        // The socket carries frames again. The frames dropped meanwhile, and the
        // snapshot requested when the drop began, never reached the browser:
        // tell it to resync now that a snapshot can get through.
        if (this.droppedSinceResume) {
          this.droppedSinceResume = false;
          onResume?.();
        }
      }
    });
    if (resumeAfterSend) onResume?.();
    return 'sent';
  }

  /** True exactly once per overflow episode — use it to send a single
   *  `terminal.stream_reset` instead of one per dropped frame. */
  takeOverflowNotice(): boolean {
    if (this.overflowNotified) return false;
    this.overflowNotified = true;
    return true;
  }
}

type TimelineQueuePriority = 'final' | 'durable' | 'coalescible';

interface TimelineQueueEvent {
  data: string;
  byteLength?: number;
  sessionId: string;
  epoch: number;
  seq: number;
  priority: TimelineQueuePriority;
  coalesceKey?: string;
  gapFromSeq?: number;
  gapToSeq?: number;
}

interface TimelineQueueNode {
  item: TimelineQueueEvent;
  byteLength: number;
  prev: TimelineQueueNode | null;
  next: TimelineQueueNode | null;
}

interface TimelinePriorityList {
  head: TimelineQueueNode | null;
  tail: TimelineQueueNode | null;
  count: number;
}

interface TimelineEnqueueOptions {
  /** Delay latest-value frames by one bounded presentation window. */
  coalesceWindowMs?: number;
  /** Flush delayed latest-value frames before this durable/terminal event. */
  flushCoalesced?: boolean;
}

/**
 * Per-browser timeline queue. It deliberately owns only timeline events;
 * command acknowledgements, stop and approval frames continue through the
 * direct control path above and therefore cannot wait behind this queue.
 */
export class TimelineOutboundQueue {
  private finalList: TimelinePriorityList = { head: null, tail: null, count: 0 };
  private durableList: TimelinePriorityList = { head: null, tail: null, count: 0 };
  private coalescibleList: TimelinePriorityList = { head: null, tail: null, count: 0 };
  private pendingCount = 0;
  private coalesceSlots = new Map<string, TimelineQueueNode>();
  private bytes = 0;
  private sending = false;
  /** One merged missing range per session/epoch congestion episode. */
  private pendingGaps = new Map<string, TimelineQueueEvent>();
  private gapEpisodes = new Set<string>();
  private gapSentAt: number[] = [];
  private gapFlushScheduled = false;
  private gapFlushTimer?: NodeJS.Timeout;
  private gapFlushHandler?: (event: TimelineQueueEvent) => void;
  private disposed = false;
  private pumpScheduled = false;
  private pendingCoalesced = new Map<string, TimelineQueueEvent>();
  private coalesceTimer?: NodeJS.Timeout;

  isIdle(): boolean {
    return !this.sending && this.pendingCount === 0 && this.bytes === 0
      && this.pendingCoalesced.size === 0 && !this.coalesceTimer;
  }

  statsForTests(): { bytes: number; pending: number; pendingGaps: number } {
    return { bytes: this.bytes, pending: this.pendingCount, pendingGaps: this.pendingGaps.size };
  }

  dispose(): void {
    this.disposed = true;
    if (this.gapFlushTimer) clearTimeout(this.gapFlushTimer);
    if (this.coalesceTimer) clearTimeout(this.coalesceTimer);
    this.gapFlushTimer = undefined;
    this.coalesceTimer = undefined;
    this.finalList = { head: null, tail: null, count: 0 };
    this.durableList = { head: null, tail: null, count: 0 };
    this.coalescibleList = { head: null, tail: null, count: 0 };
    this.pendingCount = 0;
    this.coalesceSlots.clear();
    this.bytes = 0;
    this.pendingGaps.clear();
    this.pendingCoalesced.clear();
    this.gapEpisodes.clear();
    this.gapSentAt = [];
  }

  /** Compose-only diagnostics; never used by the delivery path. */
  snapshot(): { bytes: number; pending: number; sending: boolean } {
    return { bytes: this.bytes, pending: this.pendingCount, sending: this.sending };
  }

  private listForPriority(priority: TimelineQueuePriority): TimelinePriorityList {
    return priority === 'final'
      ? this.finalList
      : priority === 'durable'
        ? this.durableList
        : this.coalescibleList;
  }

  private appendNode(list: TimelinePriorityList, node: TimelineQueueNode): void {
    node.prev = list.tail;
    node.next = null;
    if (list.tail) list.tail.next = node;
    else list.head = node;
    list.tail = node;
    list.count += 1;
    this.pendingCount += 1;
  }

  private unlinkNode(list: TimelinePriorityList, node: TimelineQueueNode): void {
    if (node.prev) node.prev.next = node.next;
    else list.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else list.tail = node.prev;
    node.prev = null;
    node.next = null;
    list.count -= 1;
    this.pendingCount -= 1;
  }

  private unlinkHead(list: TimelinePriorityList): TimelineQueueNode | null {
    const node = list.head;
    if (!node) return null;
    this.unlinkNode(list, node);
    return node;
  }

  private popNextNode(): TimelineQueueNode | null {
    const node = this.unlinkHead(this.finalList)
      ?? this.unlinkHead(this.durableList)
      ?? this.unlinkHead(this.coalescibleList);
    if (node?.item.coalesceKey) {
      this.coalesceSlots.delete(node.item.coalesceKey);
    }
    return node;
  }

  enqueue(
    ws: WebSocket,
    item: TimelineQueueEvent,
    onGap: (event: TimelineQueueEvent) => void,
    onCoalesced?: () => void,
    options?: TimelineEnqueueOptions,
  ): void {
    if (options?.flushCoalesced) this.flushCoalesced(ws, onGap, onCoalesced);
    if (item.priority === 'coalescible' && options?.coalesceWindowMs !== undefined) {
      this.enqueueCoalesced(ws, item, onGap, onCoalesced, options.coalesceWindowMs);
      return;
    }
    this.enqueueImmediate(ws, item, onGap, onCoalesced);
  }

  private enqueueCoalesced(
    ws: WebSocket,
    item: TimelineQueueEvent,
    onGap: (event: TimelineQueueEvent) => void,
    onCoalesced: (() => void) | undefined,
    windowMs: number,
  ): void {
    const key = item.coalesceKey ?? `${item.sessionId}\u0000${item.priority}`;
    const previous = this.pendingCoalesced.get(key);
    if (previous) {
      // A pressured socket still needs an explicit seq gap for values replaced
      // while it was unable to drain. Healthy presentation-window coalescing
      // intentionally does not manufacture gaps.
      if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > TIMELINE_SOCKET_BUFFERED_HIGH_WATER) {
        this.noteGap(previous);
      }
      onCoalesced?.();
    }
    this.pendingCoalesced.set(key, item);
    if (this.coalesceTimer) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined;
      this.flushCoalesced(ws, onGap, onCoalesced);
    }, Math.max(1, windowMs));
    this.coalesceTimer.unref?.();
  }

  private flushCoalesced(
    ws: WebSocket,
    onGap: (event: TimelineQueueEvent) => void,
    onCoalesced?: () => void,
  ): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = undefined;
    }
    if (this.pendingCoalesced.size === 0) return;
    const pending = [...this.pendingCoalesced.values()]
      .sort((a, b) => a.seq - b.seq);
    this.pendingCoalesced.clear();
    for (const item of pending) this.enqueueImmediate(ws, item, onGap, onCoalesced);
  }

  private enqueueImmediate(ws: WebSocket, item: TimelineQueueEvent, onGap: (event: TimelineQueueEvent) => void, onCoalesced?: () => void): void {
    const bufferedAmount = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
    const wasSocketPressured = bufferedAmount > TIMELINE_SOCKET_BUFFERED_HIGH_WATER;
    const existingNode = item.coalesceKey ? this.coalesceSlots.get(item.coalesceKey) : undefined;
    if (existingNode) {
      const previous = existingNode.item;
      // Replacing a pending latest-value frame is still a loss of its
      // sequence number. Record it for one merged gap per congestion episode;
      // emitting one frame per replacement can itself overwhelm a healthy
      // socket (and was the source of the observed gap storm).
      // A latest-value replacement on an otherwise healthy asynchronous
      // socket is normal scheduling, not backpressure. Only expose a gap when
      // the queue/socket was already over its congestion threshold; otherwise
      // a realistic status burst would manufacture seq_gap traffic despite a
      // zero bufferedAmount.
      if (wasSocketPressured) this.noteGap(previous);
      onCoalesced?.();
      const newByteLength = item.byteLength ?? Buffer.byteLength(item.data, 'utf8');
      this.bytes += newByteLength - existingNode.byteLength;
      existingNode.item = item;
      existingNode.byteLength = newByteLength;
      if (previous.priority !== item.priority) {
        this.unlinkNode(this.listForPriority(previous.priority), existingNode);
        this.appendNode(this.listForPriority(item.priority), existingNode);
      }
    } else {
      const byteLength = item.byteLength ?? Buffer.byteLength(item.data, 'utf8');
      const node: TimelineQueueNode = { item, byteLength, prev: null, next: null };
      this.appendNode(this.listForPriority(item.priority), node);
      if (item.coalesceKey) this.coalesceSlots.set(item.coalesceKey, node);
      this.bytes += byteLength;
    }

    const pressured = bufferedAmount > TIMELINE_SOCKET_BUFFERED_HIGH_WATER
      || this.bytes > TIMELINE_SOCKET_QUEUE_MAX_BYTES
      || this.pendingCount > TIMELINE_SOCKET_QUEUE_MAX_ITEMS;
    if (pressured) {
      this.trim(ws);
    }
    this.scheduleGapFlush(onGap);
    this.pump(ws, onGap);
  }

  private trim(ws: WebSocket): void {
    while (this.bytes > TIMELINE_SOCKET_QUEUE_MAX_BYTES || this.pendingCount > TIMELINE_SOCKET_QUEUE_MAX_ITEMS) {
      // Preserve final and durable events for as long as possible. Under a
      // completely wedged socket, close it for a history resync instead of
      // dropping durable/final events and pretending a gap can repair them.
      const removed = this.unlinkHead(this.coalescibleList);
      if (!removed) {
        try { ws.close(1013, 'timeline_backpressure_resync'); } catch { /* already closing */ }
        this.dispose();
        return;
      }
      if (removed.item.coalesceKey) {
        this.coalesceSlots.delete(removed.item.coalesceKey);
      }
      this.bytes -= removed.byteLength;
      // Summary/latest-value frames are intentionally lossy when only the
      // server-side queue is busy. Do not manufacture backpressure gaps on a
      // healthy socket whose transport bufferedAmount is still below HWM;
      // durable/final events always retain a gap for backfill convergence.
      if (removed.item.priority !== 'coalescible'
        || (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > TIMELINE_SOCKET_BUFFERED_HIGH_WATER)) {
        this.noteGap(removed.item);
      }
    }
  }

  private gapKey(event: TimelineQueueEvent): string {
    return `${event.sessionId}\u0000${event.epoch}`;
  }

  private noteGap(event: TimelineQueueEvent): void {
    const key = this.gapKey(event);
    const fromSeq = event.gapFromSeq ?? event.seq;
    const toSeq = event.gapToSeq ?? event.seq;
    const existing = this.pendingGaps.get(key);
    if (existing) {
      existing.gapFromSeq = Math.min(existing.gapFromSeq ?? fromSeq, fromSeq);
      existing.gapToSeq = Math.max(existing.gapToSeq ?? toSeq, toSeq);
      existing.seq = existing.gapFromSeq;
      return;
    }
    if (this.pendingGaps.size >= TIMELINE_SOCKET_MAX_PENDING_GAPS) {
      const oldest = this.pendingGaps.keys().next().value;
      if (typeof oldest === 'string') this.pendingGaps.delete(oldest);
    }
    // Gap delivery only needs session/epoch/range metadata. Never retain the
    // potentially multi-megabyte event payload in the bookkeeping map.
    this.pendingGaps.set(key, {
      ...event,
      data: '',
      seq: fromSeq,
      gapFromSeq: fromSeq,
      gapToSeq: toSeq,
    });
  }

  private flushGaps(onGap: (event: TimelineQueueEvent) => void): void {
    this.gapFlushHandler = onGap;
    const now = Date.now();
    this.gapSentAt = this.gapSentAt.filter((timestamp) => timestamp > now - TIMELINE_SOCKET_GAP_RATE_WINDOW_MS);
    for (const [key, gap] of this.pendingGaps) {
      if (this.gapEpisodes.has(key) || this.gapSentAt.length >= TIMELINE_SOCKET_GAP_RATE_MAX) continue;
      this.pendingGaps.delete(key);
      this.gapEpisodes.add(key);
      this.gapSentAt.push(now);
      onGap(gap);
    }
    if (this.pendingGaps.size > 0 && this.gapSentAt.length >= TIMELINE_SOCKET_GAP_RATE_MAX && !this.gapFlushTimer) {
      const retryAt = (this.gapSentAt[0] ?? now) + TIMELINE_SOCKET_GAP_RATE_WINDOW_MS;
      this.gapFlushTimer = setTimeout(() => {
        this.gapFlushTimer = undefined;
        if (this.gapFlushHandler) this.flushGaps(this.gapFlushHandler);
      }, Math.max(1, retryAt - now));
      this.gapFlushTimer.unref?.();
    }
  }

  private scheduleGapFlush(onGap: (event: TimelineQueueEvent) => void): void {
    if (this.gapFlushScheduled) return;
    this.gapFlushScheduled = true;
    setImmediate(() => {
      this.gapFlushScheduled = false;
      this.flushGaps(onGap);
    });
  }

  private finishCongestionEpisode(): void {
    if (this.sending || this.pendingCount > 0) return;
    this.gapEpisodes.clear();
  }

  private schedulePump(ws: WebSocket, onGap: (event: TimelineQueueEvent) => void): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this.pump(ws, onGap);
    });
  }

  private pump(ws: WebSocket, onGap: (event: TimelineQueueEvent) => void): void {
    const deadline = performance.now() + TIMELINE_QUEUE_PUMP_BUDGET_MS;
    let sent = 0;
    while (!this.disposed && !this.sending && this.pendingCount > 0) {
      // Synchronous completions are drained iteratively (never recursively)
      // and only up to a bounded batch/time budget per turn, then the pump
      // yields so one congested socket cannot starve the event loop.
      if (sent > 0 && (sent >= TIMELINE_QUEUE_PUMP_BATCH || performance.now() > deadline)) {
        this.schedulePump(ws, onGap);
        return;
      }
      const node = this.popNextNode();
      if (!node) break;
      const item = node.item;
      this.bytes -= node.byteLength;
      this.sending = true;
      sent += 1;
      let insideSend = true;
      let completedSynchronously = false;
      safeSend(ws, item.data, (error) => {
        if (this.disposed) return;
        this.sending = false;
        // A close/reload is not congestion: there is no browser left to
        // backfill, and emitting a gap on the closing socket creates telemetry
        // noise during normal reconnects. Only a failed send on an open socket
        // belongs to the congestion episode.
        if (error && ws.readyState === WebSocket.OPEN) {
          this.noteGap(item);
          this.scheduleGapFlush(onGap);
        } else if (error) {
          this.pendingGaps.clear();
          this.gapEpisodes.clear();
        }
        this.finishCongestionEpisode();
        // A synchronous completion continues the surrounding loop; an
        // asynchronous one already runs on a fresh stack.
        if (insideSend) completedSynchronously = true;
        else this.pump(ws, onGap);
      });
      insideSend = false;
      if (!completedSynchronously) break;
    }
    this.finishCongestionEpisode();
  }
}

// ── Parse session name from binary frame header ───────────────────────────────

/**
 * Parse session name from binary frame v1 header.
 * Returns null if the frame is malformed.
 */
function parseRawFrameSession(data: Buffer): string | null {
  if (data.length < 3 || data[0] !== 0x01) return null;
  const nameLen = data.readUInt16BE(1);
  if (data.length < 3 + nameLen) return null;
  return data.subarray(3, 3 + nameLen).toString('utf8');
}

export interface WatchRecentTextRow {
  eventId: string;
  type: 'user.message' | 'assistant.text' | 'session.error';
  text: string;
  ts: number;
}

export interface WatchActiveMainSessionRow {
  name: string;
  project: string;
  projectDir?: string;
  state: string;
  agentType: string;
  runtimeType?: string;
  label?: string;
}

type WatchActiveSubSessionRow = {
  name: string;
  state?: string;
  parentSession?: string;
  agentType?: string;
  runtimeType?: string;
  label?: string;
  isExecutionClone?: boolean;
  isAutoCreatedPairSession?: boolean;
};

interface DaemonP2pWorkflowCapabilities {
  daemonId: string;
  capabilities: string[];
  timelineProtocolCapability?: typeof TIMELINE_PROTOCOL_CAPABILITY;
  timelineProtocolRevision?: number;
  buildInfo?: DaemonBuildInfo;
  helloEpoch: number;
  sentAt: number;
  receivedAt: number;
}

type PendingP2pWorkflowRequest = {
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  requestType: P2pWorkflowMessageType;
  expectedResponseType: P2pWorkflowMessageType;
  createdAt: number;
};

interface SessionGroupCloneOperationContext {
  userId: string;
  sourceMainSessionName: string;
  createdAt: number;
}

interface SessionGroupCloneCachedEvent {
  event: SessionGroupCloneEvent;
  createdAt: number;
}

interface TcpTunnelRuntimeLimits {
  maxTunnelsPerUser: number;
  maxTunnelsPerBridge: number;
  idleTimeoutMs: number;
  maxLifetimeMs: number;
  bridgeWsHighWaterBytes: number;
  bridgeWsHardCapBytes: number;
  daemonAbortFlushTimeoutMs: number;
}

export interface PendingTcpTunnelRegistration {
  userId: string;
  sessionEpoch: number;
  companion?: CompanionProvenance;
  targetIssuedAt?: number;
  revoked: boolean;
  revokedHttpStatus: '401 Unauthorized' | '403 Forbidden' | '503 Service Unavailable';
  revokedBody?: string;
  revokedCloseCode: number;
  revokedReason: string;
}

type TcpTunnelFramePriority = 'normal' | 'close';

interface TcpTunnelSessionState {
  ws: WebSocket;
  userId: string;
  port: number;
  sessionEpoch: number;
  companion?: CompanionProvenance;
  targetIssuedAt?: number;
  daemonGeneration: number;
  createdAt: number;
  lastActivityAt: number;
  closed: boolean;
  pausedUplink: boolean;
  uplinkDrainTimer: ReturnType<typeof setTimeout> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  connToStream: Map<number, number>;
  drainingStreams: Set<number>;
}

interface TcpTunnelStreamState {
  streamId: number;
  connId: number;
  session: TcpTunnelSessionState;
  clientFin: boolean;
  daemonFin: boolean;
  finCompleted: boolean;
  pendingAbort?: boolean;
  pendingAbortDeadlineAt?: number;
}

type PendingHttpTimelineRequest = {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abortSignal?: AbortSignal;
  abortHandler?: () => void;
  settled?: boolean;
};

type PendingTimelineRequest = {
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  /** Subscription context captured when the request was admitted. */
  sessionName?: string;
  mode?: TimelineSubscriptionMode;
};

type TimelineDataPlaneRoute = 'browser_request' | 'http_request' | 'subscriber_fallback';

type TimelineDataPlaneSendMeta = {
  type: string;
  route: TimelineDataPlaneRoute;
  recipientCount: number;
  requestIdFanoutCount: number;
  httpCallerCount: number;
  broadcastRecipientCount: number;
  chunkCount: number;
};

type TimelineDataPlaneQueueMetrics = {
  backlogAgeMs: number;
  queueDepthAtEnqueue: number;
  queueDepthBeforeDrain: number;
  queuedBehindCount: number;
  attachmentIndex?: number;
  attachmentCount?: number;
  fanoutYieldCount?: number;
};

type TimelineDataPlaneAttachment =
  | {
    origin: 'browser_request';
    requestId?: string;
    socket: WebSocket;
    payload: Record<string, unknown>;
    estimatedBytes: number;
  }
  | {
    origin: 'http_request';
    requestId: string;
    pending: PendingHttpTimelineRequest;
    payload: Record<string, unknown>;
    estimatedBytes: number;
  }
  | {
    origin: 'subscriber_fallback';
    sessionName: string;
    sockets: WebSocket[];
    payload: Record<string, unknown>;
    estimatedBytes: number;
  };

type TimelineDataPlaneJob = {
  meta: TimelineDataPlaneSendMeta;
  attachments: TimelineDataPlaneAttachment[];
  /** Estimated encoded bytes retained by this job (per recipient). */
  estimatedBytes: number;
  enqueuedAt: number;
  deadlineAt: number;
  queueDepthAtEnqueue: number;
  queuedBehindCount: number;
};

const WATCH_RECENT_TEXT_CAP = 5;
const WATCH_RECENT_TEXT_MAX_CHARS = 160;
let idlePushSettleMs = process.env.NODE_ENV === 'test' ? 0 : 300;
// Human-facing heartbeat for no-subscriber drops. The counter records each one;
// this keeps the log readable when a whole app-background window is discarded.
const TIMELINE_NO_SUBSCRIBER_LOG_THROTTLE_MS = 30_000;
const HTTP_TIMELINE_TIMEOUT_MS = 15_000;
const TIMELINE_PENDING_UNICAST_TIMEOUT_MS = 30_000;
// Bumped from 128 → 4096 and 15s → 60s as part of the commit-42dfabec
// regression fix. The original values were tight enough that any short
// burst of timeline.history / page / detail traffic could exceed them on
// weak links, and the bridge error response wasn't marked recoverable so
// `useTimeline` treated it as terminal. With `recoverable: true` (above)
// and a more generous ceiling, we recover automatically instead of
// forcing a manual page refresh.
const DEFAULT_TIMELINE_DATA_PLANE_QUEUE_CAP = 4096;
const TIMELINE_DATA_PLANE_MAX_IN_FLIGHT = 4;
const DEFAULT_TIMELINE_DATA_PLANE_QUEUE_MAX_BYTES = 64 * 1024 * 1024;
// A single browser socket can legitimately fan out the bounded first page for
// every visible/hidden window at once. Keep the per-socket cap hard-bounded,
// but leave enough room for twenty <=2 MiB pages to queue without rejecting a
// normal one-page open burst (the global/user caps remain independent guards).
const DEFAULT_TIMELINE_DATA_PLANE_SOCKET_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMELINE_DATA_PLANE_USER_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMELINE_DATA_PLANE_JOB_DEADLINE_MS = 60_000;
let timelineDataPlaneQueueCap = DEFAULT_TIMELINE_DATA_PLANE_QUEUE_CAP;
let timelineDataPlaneQueueMaxBytes = DEFAULT_TIMELINE_DATA_PLANE_QUEUE_MAX_BYTES;
let timelineDataPlaneSocketMaxBytes = DEFAULT_TIMELINE_DATA_PLANE_SOCKET_MAX_BYTES;
let timelineDataPlaneUserMaxBytes = DEFAULT_TIMELINE_DATA_PLANE_USER_MAX_BYTES;
let timelineDataPlaneJobDeadlineMs = DEFAULT_TIMELINE_DATA_PLANE_JOB_DEADLINE_MS;
const BRIDGE_TIMELINE_LARGE_PAYLOAD_LOG_BYTES = TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE;
const BRIDGE_TIMELINE_SLOW_SEND_LOG_MS = 50;
const TIMELINE_REQUEST_TYPES = new Set<string>([
  TIMELINE_MESSAGES.HISTORY_REQUEST,
  TIMELINE_MESSAGES.REPLAY_REQUEST,
  TIMELINE_MESSAGES.PAGE_REQUEST,
  TIMELINE_MESSAGES.DETAIL_REQUEST,
]);
const TIMELINE_RESPONSE_TYPES = new Set<string>([
  TIMELINE_MESSAGES.HISTORY,
  TIMELINE_MESSAGES.REPLAY,
  TIMELINE_MESSAGES.PAGE,
  TIMELINE_MESSAGES.DETAIL,
]);

const TIMELINE_RESPONSE_TYPE_BY_REQUEST = new Map<string, string>([
  [TIMELINE_MESSAGES.HISTORY_REQUEST, TIMELINE_MESSAGES.HISTORY],
  [TIMELINE_MESSAGES.REPLAY_REQUEST, TIMELINE_MESSAGES.REPLAY],
  [TIMELINE_MESSAGES.PAGE_REQUEST, TIMELINE_MESSAGES.PAGE],
  [TIMELINE_MESSAGES.DETAIL_REQUEST, TIMELINE_MESSAGES.DETAIL],
]);

function deferTimelineDataPlaneTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function __setTimelineDataPlaneQueueConfigForTests(config: {
  queueCap?: number;
  maxBytes?: number;
  socketMaxBytes?: number;
  userMaxBytes?: number;
  deadlineMs?: number;
}): () => void {
  const previous = {
    queueCap: timelineDataPlaneQueueCap,
    maxBytes: timelineDataPlaneQueueMaxBytes,
    socketMaxBytes: timelineDataPlaneSocketMaxBytes,
    userMaxBytes: timelineDataPlaneUserMaxBytes,
    deadlineMs: timelineDataPlaneJobDeadlineMs,
  };
  if (typeof config.queueCap === 'number' && Number.isFinite(config.queueCap) && config.queueCap >= 0) {
    timelineDataPlaneQueueCap = Math.trunc(config.queueCap);
  }
  if (typeof config.maxBytes === 'number' && Number.isFinite(config.maxBytes) && config.maxBytes >= 0) {
    timelineDataPlaneQueueMaxBytes = Math.trunc(config.maxBytes);
  }
  if (typeof config.socketMaxBytes === 'number' && Number.isFinite(config.socketMaxBytes) && config.socketMaxBytes >= 0) {
    timelineDataPlaneSocketMaxBytes = Math.trunc(config.socketMaxBytes);
  }
  if (typeof config.userMaxBytes === 'number' && Number.isFinite(config.userMaxBytes) && config.userMaxBytes >= 0) {
    timelineDataPlaneUserMaxBytes = Math.trunc(config.userMaxBytes);
  }
  if (typeof config.deadlineMs === 'number' && Number.isFinite(config.deadlineMs) && config.deadlineMs >= 0) {
    timelineDataPlaneJobDeadlineMs = Math.trunc(config.deadlineMs);
  }
  return () => {
    timelineDataPlaneQueueCap = previous.queueCap;
    timelineDataPlaneQueueMaxBytes = previous.maxBytes;
    timelineDataPlaneSocketMaxBytes = previous.socketMaxBytes;
    timelineDataPlaneUserMaxBytes = previous.userMaxBytes;
    timelineDataPlaneJobDeadlineMs = previous.deadlineMs;
  };
}

export function __setIdlePushSettleMsForTests(ms: number): () => void {
  const previous = idlePushSettleMs;
  idlePushSettleMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : previous;
  return () => { idlePushSettleMs = previous; };
}

function normalizeRecentText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  return normalized.length > WATCH_RECENT_TEXT_MAX_CHARS
    ? `${normalized.slice(0, WATCH_RECENT_TEXT_MAX_CHARS - 1)}…`
    : normalized;
}

function recentTextRowFromTimelineEvent(rawEvent: Record<string, unknown>): WatchRecentTextRow | null {
  const sessionId = rawEvent.sessionId;
  const eventId = rawEvent.eventId;
  const ts = rawEvent.ts;
  const type = rawEvent.type;
  const payload = rawEvent.payload;
  if (typeof sessionId !== 'string' || typeof eventId !== 'string' || typeof ts !== 'number' || typeof type !== 'string') {
    return null;
  }
  if (type !== 'user.message' && type !== 'assistant.text') return null;
  const text = normalizeRecentText((payload as Record<string, unknown> | undefined)?.text);
  if (!text) return null;
  return { eventId, type, text, ts };
}

function mergeRecentTextRows(rows: WatchRecentTextRow[]): WatchRecentTextRow[] {
  const deduped = new Map<string, WatchRecentTextRow>();
  for (const row of rows) deduped.set(row.eventId, row);
  const merged = [...deduped.values()].sort((a, b) => a.ts - b.ts);
  if (merged.length > WATCH_RECENT_TEXT_CAP) {
    return merged.slice(merged.length - WATCH_RECENT_TEXT_CAP);
  }
  return merged;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timelineResponseRequestIds(msg: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const primary = optionalString(msg.requestId);
  if (primary) ids.push(primary);
  const fanout = Array.isArray(msg.requestIds) ? msg.requestIds : [];
  for (const item of fanout) {
    if (typeof item !== 'string' || item.length === 0 || ids.includes(item)) continue;
    ids.push(item);
  }
  return ids;
}

function timelineResponseForRequestId(msg: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const response: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (key === 'requestIds') continue;
    response[key] = value;
  }
  response.requestId = requestId;
  return response;
}

/**
 * Estimate the bytes retained by one timeline response without re-stringifying
 * daemon payloads that already carry the measured wire size. Older daemons do
 * not send actualPayloadBytes, so retain a conservative one-time fallback
 * estimate rather than allowing an unbounded object into the data-plane queue.
 */
function estimateTimelineDataPlaneBytes(payload: Record<string, unknown>): number {
  const measured = optionalNumber(payload.actualPayloadBytes);
  if (measured !== undefined && measured >= 0) return Math.max(1, Math.trunc(measured));
  const shaped = optionalNumber(payload.payloadBytes);
  if (shaped !== undefined && shaped >= 0) return Math.max(1, Math.trunc(shaped));
  try {
    return Math.max(1, Buffer.byteLength(JSON.stringify(payload), 'utf8'));
  } catch {
    return TIMELINE_HISTORY_LIMITS.MAX_BYTES;
  }
}

function boundTimelineHistoryRequest(msg: Record<string, unknown>): Record<string, unknown> {
  if (msg.type !== TIMELINE_MESSAGES.HISTORY_REQUEST && msg.type !== TIMELINE_MESSAGES.PAGE_REQUEST) return msg;
  const bounded = { ...msg };
  if (Object.prototype.hasOwnProperty.call(msg, 'limit')) {
    bounded.limit = clampTimelineHistoryLimit(msg.limit);
  }
  if (Object.prototype.hasOwnProperty.call(msg, 'budgetBytes')) {
    bounded.budgetBytes = clampTimelineHistoryBudget(msg.budgetBytes);
  }
  return bounded;
}

function timelineSerializedForRequestId(serialized: string, sourceRequestId: string | undefined, requestId: string | undefined): string {
  if (!sourceRequestId || !requestId || sourceRequestId === requestId) return serialized;
  const needle = `${JSON.stringify('requestId')}:${JSON.stringify(sourceRequestId)}`;
  const replacement = `${JSON.stringify('requestId')}:${JSON.stringify(requestId)}`;
  const index = serialized.indexOf(needle);
  return index < 0 ? serialized : `${serialized.slice(0, index)}${replacement}${serialized.slice(index + needle.length)}`;
}

function withBridgeActualPayloadBytes(msg: Record<string, unknown>): Record<string, unknown> {
  let actualPayloadBytes = 0;
  let next = { ...msg, actualPayloadBytes };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const encodedBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
    if (encodedBytes === actualPayloadBytes) break;
    actualPayloadBytes = encodedBytes;
    next = { ...msg, actualPayloadBytes };
  }
  return next;
}

function timelineDataPlaneErrorResponse(
  msg: Record<string, unknown>,
  type: string,
  errorReason: string,
): Record<string, unknown> {
  // Tag transient errors as `recoverable: true` so the web `useTimeline`
  // hook actually auto-retries them. Before this flag, any `errorReason`
  // hit `hasExplicitTimelineOutcome` and was treated as terminal; users
  // had to refresh the page to get past a queue-full or deadline blip
  // (regression observed after commit 42dfabec). The allow-list lives in
  // `shared/timeline-history-errors.ts` so server + client never disagree.
  const recoverable = isRecoverableTimelineRequestErrorReason(errorReason);
  return {
    type,
    ...(optionalString(msg.requestId) ? { requestId: optionalString(msg.requestId) } : {}),
    ...(optionalString(msg.sessionName) ? { sessionName: optionalString(msg.sessionName) } : {}),
    status: TIMELINE_RESPONSE_STATUS.ERROR,
    source: TIMELINE_RESPONSE_SOURCES.ERROR,
    errorReason,
    events: type === TIMELINE_MESSAGES.DETAIL ? undefined : [],
    payloadTruncated: false,
    hasMore: false,
    ...(recoverable ? { recoverable: true } : {}),
  };
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

type CloneOptionalStringResult =
  | { ok: true; value: string | null | undefined }
  | { ok: false };

const SESSION_GROUP_CLONE_TERMINAL_STATES = new Set<SessionGroupCloneEvent['state']>(
  SESSION_GROUP_CLONE_STATES.filter((state): state is SessionGroupCloneEvent['state'] => (
    state === 'succeeded'
    || state === 'failed'
    || state === 'cancelled'
    || state === 'cleanup_required'
  )),
);

function readCloneOptionalString(body: Record<string, unknown>, key: string): CloneOptionalStringResult {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return { ok: true, value: undefined };
  const value = body[key];
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'string') return { ok: true, value };
  return { ok: false };
}

function sanitizeCloneWarnings(value: unknown): SessionGroupCloneWarning[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const warnings: SessionGroupCloneWarning[] = [];
  for (const item of value) {
    if (!isPlainRecord(item) || typeof item.code !== 'string') continue;
    warnings.push({
      code: item.code as SessionGroupCloneWarning['code'],
      ...(typeof item.fieldPath === 'string' ? { fieldPath: item.fieldPath } : {}),
      ...(typeof item.sourceSessionName === 'string' ? { sourceSessionName: item.sourceSessionName } : {}),
      ...(typeof item.message === 'string' ? { message: item.message } : {}),
    });
  }
  return warnings.length ? warnings : undefined;
}

function sanitizeCloneSkippedMembers(value: unknown): SessionGroupCloneSkippedMember[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const skippedMembers: SessionGroupCloneSkippedMember[] = [];
  for (const item of value) {
    if (!isPlainRecord(item) || typeof item.sessionName !== 'string' || typeof item.reason !== 'string') continue;
    skippedMembers.push({
      sessionName: item.sessionName,
      reason: item.reason as SessionGroupCloneSkippedMember['reason'],
    });
  }
  return skippedMembers.length ? skippedMembers : undefined;
}

function sanitizeCloneCleanupResources(value: unknown): SessionGroupCloneCleanupResource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const resources: SessionGroupCloneCleanupResource[] = [];
  for (const item of value) {
    if (!isPlainRecord(item) || typeof item.kind !== 'string' || typeof item.id !== 'string') continue;
    resources.push({
      kind: item.kind as SessionGroupCloneCleanupResource['kind'],
      id: item.id,
      ...(typeof item.sessionName === 'string' ? { sessionName: item.sessionName } : {}),
      ...(typeof item.serverId === 'string' ? { serverId: item.serverId } : {}),
      ...(typeof item.providerId === 'string' ? { providerId: item.providerId } : {}),
      ...(typeof item.retriable === 'boolean' ? { retriable: item.retriable } : {}),
    });
  }
  return resources.length ? resources : undefined;
}

function sanitizeStringRecord(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry;
  }
  return result;
}

function sanitizeCopiedSubSessionIds(value: unknown): Array<{ sourceId: string; clonedId: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isPlainRecord(item) || typeof item.sourceId !== 'string' || typeof item.clonedId !== 'string') return [];
    return [{ sourceId: item.sourceId, clonedId: item.clonedId }];
  });
}

function sanitizeCloneResult(value: unknown): SessionGroupCloneResult | undefined {
  if (!isPlainRecord(value)) return undefined;
  const operationId = optionalString(value.operationId);
  const idempotencyKey = optionalString(value.idempotencyKey);
  const sourceMainSession = optionalString(value.sourceMainSession);
  const clonedMainSession = optionalString(value.clonedMainSession);
  const targetProjectName = optionalString(value.targetProjectName);
  const targetProjectSlug = optionalString(value.targetProjectSlug);
  if (!operationId || !idempotencyKey || !sourceMainSession || !clonedMainSession || !targetProjectName || !targetProjectSlug) {
    return undefined;
  }
  return {
    operationId,
    idempotencyKey,
    sourceMainSession,
    clonedMainSession,
    targetProjectName,
    targetProjectSlug,
    sessionNameMap: sanitizeStringRecord(value.sessionNameMap),
    copiedSubSessionIds: sanitizeCopiedSubSessionIds(value.copiedSubSessionIds),
    skippedMembers: sanitizeCloneSkippedMembers(value.skippedMembers) ?? [],
    skippedCronJobs: optionalNumber(value.skippedCronJobs) ?? 0,
    skippedOrchestrationRuns: optionalNumber(value.skippedOrchestrationRuns) ?? 0,
    warnings: sanitizeCloneWarnings(value.warnings) ?? [],
  };
}

function sanitizeSessionGroupCloneEvent(msg: Record<string, unknown>): SessionGroupCloneEvent | null {
  const operationId = optionalString(msg.operationId);
  const idempotencyKey = optionalString(msg.idempotencyKey);
  const state = optionalString(msg.state);
  if (!operationId || !idempotencyKey || !state || !SESSION_GROUP_CLONE_STATES.includes(state as never)) {
    return null;
  }
  const event: SessionGroupCloneEvent = {
    type: SESSION_GROUP_CLONE_MSG.EVENT,
    operationId,
    idempotencyKey,
    state: state as SessionGroupCloneEvent['state'],
  };
  const sourceMainSessionName = optionalString(msg.sourceMainSessionName);
  if (sourceMainSessionName) event.sourceMainSessionName = sourceMainSessionName;
  const clonedMainSessionName = optionalString(msg.clonedMainSessionName);
  if (clonedMainSessionName) event.clonedMainSessionName = clonedMainSessionName;
  const totalSubSessions = optionalNumber(msg.totalSubSessions);
  if (totalSubSessions !== undefined) event.totalSubSessions = totalSubSessions;
  const subSessionsCreated = optionalNumber(msg.subSessionsCreated);
  if (subSessionsCreated !== undefined) event.subSessionsCreated = subSessionsCreated;
  const skippedMembers = sanitizeCloneSkippedMembers(msg.skippedMembers);
  if (skippedMembers) event.skippedMembers = skippedMembers;
  const skippedCronJobs = optionalNumber(msg.skippedCronJobs);
  if (skippedCronJobs !== undefined) event.skippedCronJobs = skippedCronJobs;
  const skippedOrchestrationRuns = optionalNumber(msg.skippedOrchestrationRuns);
  if (skippedOrchestrationRuns !== undefined) event.skippedOrchestrationRuns = skippedOrchestrationRuns;
  const warnings = sanitizeCloneWarnings(msg.warnings);
  if (warnings) event.warnings = warnings;
  const errorCode = optionalString(msg.errorCode);
  if (errorCode) event.errorCode = errorCode as SessionGroupCloneEvent['errorCode'];
  const cleanupRequired = optionalBoolean(msg.cleanupRequired);
  if (cleanupRequired !== undefined) event.cleanupRequired = cleanupRequired;
  const cleanupResources = sanitizeCloneCleanupResources(msg.cleanupResources);
  if (cleanupResources) event.cleanupResources = cleanupResources;
  const result = sanitizeCloneResult(msg.result);
  if (result) event.result = result;
  return event;
}

function parseStoredP2pConfig(raw: string | null): P2pSavedConfig | null {
  if (raw === null) return null;
  try {
    let parsed = JSON.parse(raw) as unknown;
    // The web client serializes this preference to a JSON string before
    // calling PUT /api/preferences/:key, and that route JSON.stringifies the
    // body value again — so the canonical stored form is double-encoded.
    // Older server-side writes stored the object single-encoded; accept both.
    if (typeof parsed === 'string') parsed = JSON.parse(parsed) as unknown;
    return isP2pSavedConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Serialize a P2P config the same way the web client + preferences PUT route
 * do (double-encoded), so every reader sees one canonical stored form.
 */
function serializeStoredP2pConfig(config: P2pSavedConfig): string {
  return JSON.stringify(JSON.stringify(config));
}

async function getUserP2pConfigForCloneSource(
  db: Database,
  userId: string,
  serverId: string,
  sourceSessionNames: readonly string[],
): Promise<{ key: string; config: P2pSavedConfig } | null> {
  const keys = new Set<string>();
  for (const sourceSessionName of sourceSessionNames) {
    const trimmed = sourceSessionName.trim();
    if (!trimmed) continue;
    keys.add(p2pSessionConfigPrefKey(trimmed, serverId));
    for (const key of p2pSessionConfigLegacyPrefKeys(trimmed)) keys.add(key);
  }
  for (const key of keys.values()) {
    const config = parseStoredP2pConfig(await getUserPref(db, userId, key));
    if (config) return { key, config };
  }
  return null;
}

function sourceProjectSlugFromMainSessionName(sessionName: string | undefined): string | null {
  if (!sessionName) return null;
  const match = sessionName.match(/^deck_(.+)_brain$/);
  return match?.[1] ?? null;
}

function numericCount(row: Record<string, unknown> | null): number {
  const value = row?.count;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function mergeSkippedScheduledWorkCounts(
  event: SessionGroupCloneEvent,
  counts: { skippedCronJobs: number; skippedOrchestrationRuns: number },
): SessionGroupCloneEvent {
  const skippedCronJobs = Math.max(event.skippedCronJobs ?? event.result?.skippedCronJobs ?? 0, counts.skippedCronJobs);
  const skippedOrchestrationRuns = Math.max(
    event.skippedOrchestrationRuns ?? event.result?.skippedOrchestrationRuns ?? 0,
    counts.skippedOrchestrationRuns,
  );
  return {
    ...event,
    skippedCronJobs,
    skippedOrchestrationRuns,
    ...(event.result ? {
      result: {
        ...event.result,
        skippedCronJobs,
        skippedOrchestrationRuns,
      },
    } : {}),
  };
}

class SessionGroupCloneServerP2pError extends Error {
  readonly cleanupResources: SessionGroupCloneCleanupResource[];

  constructor(message: string, cleanupResources: SessionGroupCloneCleanupResource[]) {
    super(message);
    this.name = 'SessionGroupCloneServerP2pError';
    this.cleanupResources = cleanupResources;
  }
}

async function writeSessionGroupCloneAudit(
  db: Database,
  entry: {
    userId?: string;
    serverId: string;
    action: string;
    details: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await db.execute(
      'INSERT INTO audit_log (id, user_id, server_id, action, details, ip, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [
        sha256Hex(`${entry.serverId}:${entry.userId ?? 'unknown'}:${entry.action}:${Date.now()}:${Math.random()}`).slice(0, 32),
        entry.userId ?? null,
        entry.serverId,
        entry.action,
        JSON.stringify(entry.details),
        null,
        Date.now(),
      ],
    );
  } catch (err) {
    logger.error({ action: entry.action, err }, 'Audit log write failed');
  }
}

// ── Inflight command bookkeeping (ack reliability) ───────────────────────

type InflightState = 'buffered' | 'dispatched' | 'acked';

interface InflightCommand {
  commandId: string;
  sessionName: string;
  browser: WebSocket;
  rawPayload: string;          // the original session.send JSON as received from browser
  state: InflightState;
  sentAt: number;              // when the inflight was created (dispatch or buffer)
  dispatchAttempts: number;    // daemon sends attempted by the bridge
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  share?: {
    userId: string;
    target: ShareTarget;
    requiredRole: 'participant';
  };
}

type FsPendingRouteKind =
  | 'fs.ls'
  | 'fs.read'
  | 'fs.git_status'
  | 'fs.git_diff'
  | 'file.search'
  | 'fs.write'
  | typeof FS_TRANSPORT_MSG.RENAME
  | typeof FS_TRANSPORT_MSG.DELETE;

interface PendingFsRoute {
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  kind: FsPendingRouteKind;
  requestId: string;
  path: string;
}

type PendingFsRouteMap = Map<string, PendingFsRoute>;

interface PendingRepoRoute {
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  sessionName?: string;
}

const REPO_REQUEST_TYPES = new Set<string>([
  REPO_MSG.DETECT,
  REPO_MSG.LIST_ISSUES,
  REPO_MSG.LIST_PRS,
  REPO_MSG.LIST_BRANCHES,
  REPO_MSG.LIST_COMMITS,
  REPO_MSG.LIST_ACTIONS,
  REPO_MSG.CHECKOUT_BRANCH,
  REPO_MSG.ACTION_DETAIL,
  REPO_MSG.COMMIT_DETAIL,
  REPO_MSG.PR_DETAIL,
  REPO_MSG.ISSUE_DETAIL,
  REPO_MSG.CALLBACK_CHECK_NOW,
  REPO_MSG.CALLBACK_STATUS_REQUEST,
]);

// Periodic cleanup interval handle (module-level, shared across all bridge instances)
let cleanupSweepHandle: ReturnType<typeof setInterval> | null = null;
// Periodic share-expiry & controlled-read sweep handle (module-level, shared across all active bridges)
let shareExpirySweepHandle: ReturnType<typeof setInterval> | null = null;
const SHARE_EXPIRY_SWEEP_INTERVAL_MS = 30_000;
let shareClockNow = (): number => Date.now();

export function __setShareBridgeClockForTests(clock: (() => number) | null): void {
  shareClockNow = clock ?? (() => Date.now());
}

// ── WsBridge ─────────────────────────────────────────────────────────────────

/**
 * Hard ceiling on how long a share socket may run on a cached coverage
 * snapshot. Shares without an expiry produce no recheck deadline of their own.
 */
const SHARE_COVERAGE_MAX_STALENESS_MS = 60_000;
/**
 * How long a share socket's resolved coverage serves the commands it sends
 * (keystrokes, resize, stop...) before it is re-read from the DB. Any share
 * grant change (create, update, revoke, sub-session close) bumps
 * `shareCoverageEpoch` and so ends every socket's window at once, so a
 * revocation never waits for this TTL; the TTL only bounds how long a change
 * that never reached this process can go unseen.
 */
const SHARE_HOT_PATH_COVERAGE_TTL_MS = 5_000;
/**
 * A participant's terminal keystrokes reuse one machine-authority token per
 * socket+session for this long, so the DB read and JWT mint behind it happen at
 * most once per window, never per keystroke. The token is only a claim: the
 * daemon hands it to the MCP child and the server re-verifies it and re-reads
 * the live grant on every machine call, so reuse cannot outlive a revocation.
 */
const SHARE_INPUT_AUTHORITY_REUSE_MS = 30_000;
/** Share-command audit rows that may be waiting to be written; beyond it new ones are dropped and counted. */
const SHARE_AUDIT_MAX_PENDING = 500;
/** Throttle periodic heartbeat DB writes well below MACHINE_PRESENCE_STALENESS_MS (90s) and cron timeout (10m). */
const HEARTBEAT_DB_WRITE_INTERVAL_MS = 30_000;
/** Online route-lease TTL when an enterprise PresenceRouteStore is registered (matches MACHINE_PRESENCE_STALENESS_MS). */
const PRESENCE_LEASE_TTL_MS = 90_000;
/**
 * Bounded compatibility DB heartbeat ceiling when PresenceRouteStore is registered:
 * still skips ~90% of steady-state 30s PG writes (well past 90s staleness) while
 * keeping durable PG status < 10m healthCheckCron timeout and healing any DB drift.
 */
const COMPAT_HEARTBEAT_DB_WRITE_INTERVAL_MS = 5 * 60_000;
/** Long fallback interval for cross-pod capability sync checks on heartbeat when no operations are active. */
const CAPABILITY_HEARTBEAT_FALLBACK_INTERVAL_MS = 60_000;
/** Cache controlled-node hostId resolution within a connection generation before periodic fallback recheck. */
const REMOTE_DESKTOP_NODE_CONTEXT_RECHECK_MS = 60_000;
/** Bounded positive ownership cache for DB-verified main sessions; invalidated on session removal/disconnect. */
const SESSION_OWNERSHIP_CACHE_TTL_MS = 5 * 60_000;
const SESSION_OWNERSHIP_CACHE_MAX_ENTRIES = 2048;

function capabilityOpaqueId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.length <= 128 ? value : null;
}

function capabilityDigest(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function capabilityStringList(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const output: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length > CAPABILITY_LIMITS.FINDING_TEXT_BYTES) return null;
    output.push(entry);
  }
  return output;
}

function sanitizeCapabilityFindings(value: unknown): CapabilityFinding[] | null {
  if (!Array.isArray(value) || value.length > CAPABILITY_LIMITS.FINDINGS) return null;
  const output: CapabilityFinding[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) return null;
    const finding = raw as Record<string, unknown>;
    if (typeof finding.code !== 'string'
      || finding.code.length > 128
      || typeof finding.message !== 'string'
      || finding.message.length > CAPABILITY_LIMITS.FINDING_TEXT_BYTES
      || typeof finding.severity !== 'string'
      || !Object.values(CAPABILITY_FINDING_SEVERITY).includes(finding.severity as CapabilityFinding['severity'])
      || typeof finding.source !== 'string'
      || !['scanner', 'auditor', 'runtime'].includes(finding.source)
      || typeof finding.blocking !== 'boolean') return null;
    output.push({
      code: finding.code,
      severity: finding.severity as CapabilityFinding['severity'],
      message: finding.message,
      ...(typeof finding.path === 'string' ? { path: finding.path.slice(0, CAPABILITY_LIMITS.PATH_BYTES) } : {}),
      ...(typeof finding.remediation === 'string'
        ? { remediation: finding.remediation.slice(0, CAPABILITY_LIMITS.FINDING_TEXT_BYTES) }
        : {}),
      source: finding.source as CapabilityFinding['source'],
      blocking: finding.blocking,
    });
  }
  return output;
}

function toCapabilityManageJournalFrame(
  request: LocalCapabilityManageRequestView,
  phase: typeof CAPABILITY_MANAGE_PHASE[keyof typeof CAPABILITY_MANAGE_PHASE],
): CapabilityOperationManageFrame {
  return {
    type: CAPABILITY_OPERATION_MSG.MANAGE,
    requestId: request.requestId,
    phase,
    ownerId: request.ownerUserId,
    serverId: request.serverId,
    capabilityId: request.itemId,
    bindingId: request.bindingId,
    action: request.action,
    expectedRevision: request.expectedRevision,
    authorityRevision: request.authorityRevision,
    ...(request.targetVersionId ? { versionId: request.targetVersionId } : {}),
    ...(request.authorization ? { authorization: request.authorization } : {}),
  };
}

/**
 * The heartbeat ack doubles as the clock-sync round trip: echo the peer's send
 * time and add this Server's own, so the peer can place Server-stamped
 * deadlines on its local clock (shared/clock-sync.ts). Peers that send no
 * timestamp get the Server time alone, which older peers ignore.
 */
let advertisedUrlsRaw: string | undefined;
let advertisedUrls: string[] = [];

/**
 * The public origins of this deployment a controlled node may fall back to (IMCODES_PUBLIC_URLS, comma separated). Empty/unset =
 * advertise nothing, the node keeps using only the address it was enrolled with. Parsed once per distinct value.
 */
export function controlledNodeAdvertisedUrls(raw: string | undefined = process.env[CONTROLLED_NODE_PUBLIC_URLS_ENV]): string[] {
  if (raw !== advertisedUrlsRaw) {
    advertisedUrlsRaw = raw;
    advertisedUrls = parseControlledNodePublicUrls(raw);
  }
  return advertisedUrls;
}

function heartbeatAckWithClock(
  heartbeat: Record<string, unknown>,
  /** Controlled nodes only: their own public ID, so a node enrolled before it existed can adopt it. */
  controlledNodeId?: ControlledNodeId | null,
  serverId?: string,
  /** Controlled nodes only: the deployment's public origins (see controlledNodeAdvertisedUrls). */
  publicUrls?: readonly string[],
  abiProfile?: ControlledNodeAbiProfile,
): Record<string, unknown> {
  const sentAt = heartbeat[CLOCK_SYNC_FIELD.SENT_AT];
  return {
    type: 'heartbeat_ack',
    ...(abiProfile && abiProfile !== CONTROLLED_NODE_ABI_MODERN ? { [CONTROLLED_NODE_ABI_PROFILE_FIELD]: abiProfile } : {}),
    ...(publicUrls && publicUrls.length > 0 ? { [CONTROLLED_NODE_ACK_SERVER_URLS_FIELD]: publicUrls } : {}),
    ...(controlledNodeId && serverId
      ? { [CONTROLLED_NODE_ACK_NODE_ID_FIELD]: controlledNodeId, [CONTROLLED_NODE_ACK_SERVER_ID_FIELD]: serverId }
      : {}),
    [CLOCK_SYNC_FIELD.SERVER_TIME]: Date.now(),
    ...(typeof sentAt === 'number' && Number.isFinite(sentAt) ? { [CLOCK_SYNC_FIELD.SENT_AT]: sentAt } : {}),
  };
}

export class WsBridge {
  // Session names are only unique within a daemon, never across owners.
  private readonly incognitoSessions = new Set<string>();
  private readonly pendingIncognitoSubSessionStarts = new Map<string, { id: string; sessionName: string }>();
  private readonly incognitoSubSessionMetadata = new Map<string, Record<string, unknown>>();
  private readonly rejectedIncognitoSubSessions = new Set<string>();
  private static instances = new Map<string, WsBridge>();
  private static remoteDesktopReconnectRevalidator: ((
    serverId: string,
    preserveRoutes?: readonly RemoteDesktopPreservedRouteRef[],
  ) => Promise<void>) | null = null;

  private daemonWs: WebSocket | null = null;
  /** Bumped on every new daemon connection; binds pending MACHINE_EXEC results to a generation. */
  private daemonGeneration = 0;
  /** Persistent JWT key used only for stateless direct-file lease resume tickets. */
  private directFileTransferTicketSigningKey: string | null = null;
  private capabilityBlobSigningKey: string | null = null;
  private capabilityAuthorizationSigner: CapabilityAuthorizationSigner | null = null;
  /**
   * Capability frames from the daemon, handled one at a time in arrival order.
   * Each progress frame is a revision-checked UPDATE in its own transaction;
   * run concurrently, a frame could be checked before the previous one
   * committed, match nothing, and be dropped as stale -- a local Skill sends
   * acquiring, scanning and auditing within milliseconds, and every install
   * stuck in acquiring.
   */
  private capabilityInbound: Promise<unknown> = Promise.resolve();
  private enterpriseNotificationQueue: Promise<void> = Promise.resolve();
  private globalTaskIngestQueue: Promise<void> = Promise.resolve();

  private pendingCapabilityManage = new Map<string, {
    ownerUserId: string;
    frame: CapabilityOperationManageFrame;
    resolve: (result: CapabilityOperationManageResultFrame | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  /** Count of inbound frames dropped from CONTROLLED nodes by the 10.2 allowlist (diagnostics/tests). */
  static controlledInboundDropped = 0;
  /** Count of malformed/oversized MACHINE_EXEC_RESULT frames rejected before pending-RPC resolution. */
  static invalidMachineExecResultsDropped = 0;
  /** Count of malformed/oversized MACHINE_EXEC_CHUNK frames rejected before pending-RPC delivery. */
  static invalidMachineExecChunksDropped = 0;
  /** Count of malformed/oversized COMPUTER_USE_RESULT frames rejected before pending-RPC resolution. */
  static invalidComputerUseResultsDropped = 0;
  /** Count of malformed, reverse-direction, stale or non-owning privacy frames. */
  static invalidRemoteDesktopPrivacyFramesDropped = 0;
  /** Count of malformed, stale or non-owning signed-shell lifecycle frames. */
  static invalidRemoteDesktopShellFramesDropped = 0;
  /** Count of privileged inbound frames dropped while a node is in unclaimed anonymous state. */
  static unclaimedInboundDropped = 0;
  /** DB-authoritative role of the connected daemon (controlled nodes are a restricted surface). */
  private daemonNodeRole: NodeRole = NODE_ROLE.FULL;
  /** DB-authoritative claim state ('unclaimed' nodes are strictly restricted until QR-claimed). */
  private daemonClaimState: ServerClaimState = SERVER_CLAIM_STATE.CLAIMED;
  /** Generation-bound claim transition received while an auth handshake was still in flight. */
  private pendingClaimTransition: {
    generation: number;
    userId: string;
    teamId?: string | null;
    nodeId?: string;
    serverName?: string;
  } | null = null;
  /** Generation that has already sent `daemon.claim_updated` over the live WS. */
  private claimUpdatedSentGeneration: number | null = null;
  private authenticated = false;
  private daemonAuthenticatedAt = 0;
  private rebalanceClosedWs = new WeakSet<WebSocket>();
  /** Current daemon generation has completed durable route reconciliation. */
  getCliControlRuntimeStatus(): CliControlRuntimeStatus | null {
    return this.cliControlRuntimeStatus;
  }

  setCliControlRuntimeStatus(status: CliControlRuntimeStatus | null): void {
    this.cliControlRuntimeStatus = status;
  }

  private dispatchPostClaimFeatures(db: Database, ws: WebSocket, generation: number): void {
    if (this.daemonWs !== ws || this.daemonGeneration !== generation || !this.authenticated) return;
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      this.remoteDesktopNodeContextCache = null;
      void this.sendRemoteDesktopNodeContext(db, ws, generation);
    } else {
      void this.sendCapabilitySnapshot(db, ws, generation).catch((err) => {
        logger.warn({ err, serverId: this.serverId }, 'Post-claim capability snapshot failed');
      });
      this.sendToDaemon(JSON.stringify({ type: SESSION_INCOGNITO_SERVER_READY }));
      this.broadcastToBrowsers(JSON.stringify({ type: MSG_DAEMON_ONLINE }));
      void globalTaskHub.notifyServerState(db, this.serverId, true).catch(() => {});
    }
  }

  /**
   * Transition a live connected anonymous node from `unclaimed` -> `claimed`
   * without dropping its active WebSocket or remote-desktop routes.
   * Coordinates by `daemonGeneration` so concurrent in-flight auth handshakes
   * cannot overwrite the transition with stale DB snapshots.
   */
  applyClaimTransition(input: {
    userId: string;
    teamId?: string | null;
    nodeId?: string;
    serverName?: string;
  }): boolean {
    const ws = this.daemonWs;
    const generation = this.daemonGeneration;
    const prevClaimState = this.daemonClaimState;
    this.daemonClaimState = SERVER_CLAIM_STATE.CLAIMED;
    this.daemonOwnerUserId = input.userId;
    if (typeof input.serverName === 'string' && input.serverName.trim()) {
      this.serverName = input.serverName.trim();
    }
    this.remoteDesktopNodeContextCache = null;

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.pendingClaimTransition = null;
      return false;
    }
    // Handshake still in progress (`!authenticated` or `authPromise` active):
    // queue for this exact generation so auth completion merges it cleanly and
    // sends `daemon.claim_updated` before releasing `authPromise`.
    if (!this.authenticated || this.authPromise) {
      this.pendingClaimTransition = { generation, ...input };
      return false;
    }
    this.pendingClaimTransition = null;
    if (this.claimUpdatedSentGeneration === generation) {
      return true;
    }
    try {
      ws.send(JSON.stringify({
        type: QR_AUTH_MSG.CLAIMED,
        claimState: SERVER_CLAIM_STATE.CLAIMED,
        serverId: this.serverId,
        userId: input.userId,
        teamId: input.teamId ?? null,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(this.serverName ? { serverName: this.serverName } : {}),
      }));
      this.claimUpdatedSentGeneration = generation;
    } catch {
      return false;
    }
    if (prevClaimState === SERVER_CLAIM_STATE.UNCLAIMED && this.db) {
      this.dispatchPostClaimFeatures(this.db, ws, generation);
    }
    return true;
  }

  private persistCliControlRuntimeStatus(status: CliControlRuntimeStatus): void {
    if (!this.db || this.daemonNodeRole !== NODE_ROLE.FULL) return;
    void this.db.execute(
      `UPDATE servers
          SET cli_control_runtime_status = CASE
            WHEN COALESCE(cli_control_enabled, FALSE) THEN $2
            ELSE 'disabled'
          END
        WHERE id = $1`,
      [this.serverId, status],
    ).catch((err) => {
      logger.warn({ err, serverId: this.serverId, status }, 'Failed to persist CLI control runtime status');
    });
  }

  private remoteDesktopAuthorityReadyGeneration: number | null = null;
  private localPasswordGenerationQueue: { generation: number; tail: Promise<void> } | null = null;
  private localPasswordKdf?: UnattendedPasswordKdf;
  private daemonVersion: string | null = null;
  private cliControlRuntimeStatus: CliControlRuntimeStatus | null = null;
  private taskPairEngineEnvDisabled = false;
  private supportedSharedContextRuntimeBackends: readonly string[] | null = null;
  private daemonControlledAbiProfile: ControlledNodeAbiProfile = CONTROLLED_NODE_ABI_MODERN;
  private daemonControlledOs: ControlledNodeOs | null = null;
  private daemonControlledArch: string | null = null;
  private controlledNodeArtifactAvailable = true;
  private controlledNodeArtifactUnavailableReason: string | null = null;
  private controlledNodeArtifactTargetVersion: string | null = null;
  private controlledNodeBridgedToEdge = false;
  private controlledNodeTransitionDbWritePendingGeneration: number | null = null;
  private controlledNodeTransitionVersionSyncUnproven = false;
  private controlledNodeTransitionAuthGenToken: string | null = null;
  private controlledNodeTransitionConfirmedSync: {
    generation: number;
    version: string | null;
  } | null = null;

  private static normalizeTransitionDaemonVersion(version: string | null | undefined): string | null {
    return typeof version === 'string' && version.trim() ? version.trim() : null;
  }
  private controlledAbiPromotionSeq = 0;
  private controlledAbiPromotionCommitSeq = 0;
  private controlledAbiPromotionPromise: Promise<void> | null = null;
  /** The authenticated controlled node's public ID (from `servers.node_id`), sent back in its heartbeat acks. */
  private daemonControlledNodeId: ControlledNodeId | null = null;
  private daemonOwnerUserId: string | null = null;
  private lastUserIdentityPublishAttemptPushed = 0;
  private serverName: string | null = null;
  private lastCapabilityRevisionSent = 0;
  private capabilitySyncInitialized = false;
  private lastCapabilityHeartbeatRefreshAt = 0;
  private activeCapabilityOperations = new Set<string>();
  private remoteDesktopNodeContextCache: {
    generation: number;
    hostId: string;
    checkedAt: number;
  } | null = null;
  private remoteDesktopNodeContextLastUnavailableGeneration: number | null = null;
  private remoteDesktopPublicIdCheckedGeneration: number | null = null;
  private remoteDesktopNodeContextInFlight: {
    generation: number;
    promise: Promise<void>;
  } | null = null;
  private lastHeartbeatDbWriteAt = 0;
  private lastHeartbeatReceivedAt = 0;
  private lastHeartbeatDbVersion: string | null = null;
  private lastHeartbeatDbGeneration: number | null = null;
  private lastHeartbeatDbCapabilitiesGeneration: number | null = null;
  private lastHeartbeatDbStatus: 'online' | 'offline' | null = null;
  private controlledNodeRuntimeArch: string | null = null;
  private heartbeatDbStateSeq = 0;
  private lastPresenceLeaseSuccessAt = 0;
  private presenceLeaseOwnerSeq = 0;
  private presenceLeaseInFlight = false;
  private pendingPresenceLeaseUpdate: {
    seq: number;
    ws: WebSocket | null;
    generation: number;
    entry: PresenceRouteEntry;
    waiters: Array<(err: unknown | null) => void>;
  } | null = null;
  private pendingPresenceLeaseDisconnect: (() => Promise<void>) | null = null;

  private resetHeartbeatDbPersistenceState(status: 'online' | 'offline' | null = null): void {
    this.lastHeartbeatDbWriteAt = 0;
    this.lastHeartbeatDbVersion = null;
    this.lastHeartbeatDbGeneration = null;
    this.lastHeartbeatDbCapabilitiesGeneration = null;
    this.lastHeartbeatDbStatus = status;
    this.heartbeatDbStateSeq += 1;
    if (status === 'offline' || status === null) {
      this.lastHeartbeatReceivedAt = 0;
      this.lastPresenceLeaseSuccessAt = 0;
    }
  }

  private isCurrentAuthenticatedDaemon(ws: WebSocket | null | undefined, connectionGeneration: number): boolean {
    return Boolean(
      ws
      && this.daemonWs === ws
      && this.daemonGeneration === connectionGeneration
      && this.authenticated,
    );
  }

  private async safePresenceOp(op: () => Promise<void> | void): Promise<void> {
    await op();
  }

  private enqueuePresenceLeaseUpdate(
    presenceStore: PresenceRouteStore,
    seq: number,
    ws: WebSocket | null,
    connectionGeneration: number,
    entry: PresenceRouteEntry,
  ): Promise<unknown | null> {
    if (this.presenceLeaseInFlight) {
      return new Promise<unknown | null>((resolve) => {
        if (this.pendingPresenceLeaseUpdate && this.pendingPresenceLeaseUpdate.seq === seq) {
          this.pendingPresenceLeaseUpdate.entry = entry;
          this.pendingPresenceLeaseUpdate.ws = ws;
          this.pendingPresenceLeaseUpdate.generation = connectionGeneration;
          this.pendingPresenceLeaseUpdate.waiters.push(resolve);
          return;
        }
        if (this.pendingPresenceLeaseUpdate) {
          const stale = this.pendingPresenceLeaseUpdate;
          this.pendingPresenceLeaseUpdate = null;
          for (const w of stale.waiters) w(new Error('connection_closed'));
        }
        this.pendingPresenceLeaseUpdate = {
          seq,
          ws,
          generation: connectionGeneration,
          entry,
          waiters: [resolve],
        };
      });
    }

    this.presenceLeaseInFlight = true;
    return this.safePresenceOp(() => presenceStore.recordLease(entry))
      .then(() => null, (err) => err)
      .finally(() => {
        void this.drainPresenceLeaseQueue(presenceStore);
      });
  }

  private enqueuePresenceDisconnectCleanup(
    presenceStore: PresenceRouteStore,
    task: () => Promise<void>,
  ): void {
    this.pendingPresenceLeaseDisconnect = task;
    if (!this.presenceLeaseInFlight) {
      this.presenceLeaseInFlight = true;
      void this.drainPresenceLeaseQueue(presenceStore);
    }
  }

  private async drainPresenceLeaseQueue(presenceStore: PresenceRouteStore): Promise<void> {
    try {
      while (this.pendingPresenceLeaseDisconnect || this.pendingPresenceLeaseUpdate) {
        if (this.pendingPresenceLeaseDisconnect) {
          const disconnectTask = this.pendingPresenceLeaseDisconnect;
          this.pendingPresenceLeaseDisconnect = null;
          await disconnectTask();
          continue;
        }
        const next = this.pendingPresenceLeaseUpdate;
        if (!next) continue;
        this.pendingPresenceLeaseUpdate = null;
        if (
          next.seq !== this.presenceLeaseOwnerSeq
          || !this.isCurrentAuthenticatedDaemon(next.ws, next.generation)
        ) {
          const closedErr = new Error('connection_closed');
          for (const waiter of next.waiters) waiter(closedErr);
          continue;
        }
        let leaseErr: unknown | null = null;
        try {
          await presenceStore.recordLease(next.entry);
        } catch (err) {
          leaseErr = err;
        }
        for (const waiter of next.waiters) waiter(leaseErr);
      }
    } finally {
      this.presenceLeaseInFlight = false;
    }
  }

  private persistHeartbeatIfDue(
    db: Database,
    connectionGeneration: number,
    daemonVersion: string | null | undefined,
    options?: {
      ws?: WebSocket;
      force?: boolean;
      clearDaemonVersion?: boolean;
      controlledTransitionAuthGeneration?: string | null;
      controlledCapabilities?: ControlledNodeCapability[];
      runtimeArch?: string | null;
      logLabel?: string;
      preserveContinuousOnlineAt?: boolean;
    },
  ): Promise<boolean> {
    const expectedWs = options?.ws ?? this.daemonWs;
    const normalizedVersion = typeof daemonVersion === 'string' && daemonVersion.trim()
      ? daemonVersion.trim()
      : null;
    const now = Date.now();
    const force = options?.force === true;
    const needsControlledCapabilitiesPersist = this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.lastHeartbeatDbCapabilitiesGeneration !== connectionGeneration;
    const controlledCapabilities = options?.controlledCapabilities
      ?? (needsControlledCapabilitiesPersist ? [...this.controlledNodeCapabilities] : undefined);
    const runtimeArch = options?.runtimeArch !== undefined
      ? options.runtimeArch
      : (needsControlledCapabilitiesPersist ? this.controlledNodeRuntimeArch : undefined);
    const presenceStore = getPresenceRouteStore();
    const leaseGapExceeded = Boolean(
      presenceStore
      && this.lastPresenceLeaseSuccessAt > 0
      && (now - this.lastPresenceLeaseSuccessAt) >= PRESENCE_LEASE_TTL_MS,
    );
    const compatDbDue = Boolean(
      presenceStore
      && (now - this.lastHeartbeatDbWriteAt) >= COMPAT_HEARTBEAT_DB_WRITE_INTERVAL_MS,
    );
    const mustPersistDb = force
      || this.lastHeartbeatDbStatus !== 'online'
      || this.lastHeartbeatDbGeneration !== connectionGeneration
      || this.lastHeartbeatDbVersion !== normalizedVersion
      || this.lastHeartbeatDbWriteAt <= 0
      || needsControlledCapabilitiesPersist
      || options?.clearDaemonVersion === true
      || options?.controlledTransitionAuthGeneration !== undefined
      || leaseGapExceeded
      || compatDbDue;
    const periodicDbDue = (now - this.lastHeartbeatDbWriteAt) >= HEARTBEAT_DB_WRITE_INTERVAL_MS;

    if (presenceStore) {
      if (!this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
        return Promise.resolve(false);
      }
      const leaseSeq = this.presenceLeaseOwnerSeq;
      const leaseEntry: PresenceRouteEntry = {
        serverId: this.serverId,
        ...(this.daemonControlledNodeId ? { nodeId: this.daemonControlledNodeId } : {}),
        podId: getPodIdentity(),
        generation: connectionGeneration,
        status: 'online',
        ttlMs: PRESENCE_LEASE_TTL_MS,
        updatedAt: now,
      };
      if (mustPersistDb) {
        void this.enqueuePresenceLeaseUpdate(
          presenceStore,
          leaseSeq,
          expectedWs,
          connectionGeneration,
          leaseEntry,
        ).then((err) => {
          if (err === null && this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
            this.lastPresenceLeaseSuccessAt = Math.max(this.lastPresenceLeaseSuccessAt, leaseEntry.updatedAt);
          } else if (err && this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
            logger.warn({ err, serverId: this.serverId }, 'PresenceRouteStore recordLease failed during heartbeat DB write');
          }
        });
        const preserveContinuousOnlineAt = !force
          && this.lastHeartbeatDbStatus === 'online'
          && this.lastHeartbeatDbGeneration === connectionGeneration
          && !leaseGapExceeded
          && compatDbDue;
        return this.persistHeartbeatToDb(
          db,
          connectionGeneration,
          normalizedVersion,
          now,
          controlledCapabilities,
          runtimeArch,
          preserveContinuousOnlineAt
            ? { ...(options ?? {}), preserveContinuousOnlineAt: true }
            : options,
        );
      }
      if (!periodicDbDue) {
        void this.enqueuePresenceLeaseUpdate(
          presenceStore,
          leaseSeq,
          expectedWs,
          connectionGeneration,
          leaseEntry,
        ).then((err) => {
          if (err === null && this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
            this.lastPresenceLeaseSuccessAt = Math.max(this.lastPresenceLeaseSuccessAt, leaseEntry.updatedAt);
          } else if (err && this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
            logger.warn({ err, serverId: this.serverId }, 'PresenceRouteStore recordLease failed');
          }
        });
        return Promise.resolve(true);
      }
      const capturedDbStateSeq = this.heartbeatDbStateSeq;
      // Steady-state >= 30s heartbeat: refresh lease and skip steady-state PG write when lease succeeds;
      // fall back to PG write ONLY if this exact WebSocket is still current AND no newer DB heartbeat write ran.
      return this.enqueuePresenceLeaseUpdate(
        presenceStore,
        leaseSeq,
        expectedWs,
        connectionGeneration,
        leaseEntry,
      ).then((leaseErr) => {
        if (!this.isCurrentAuthenticatedDaemon(expectedWs, connectionGeneration)) {
          return false;
        }
        if (leaseErr === null) {
          this.lastPresenceLeaseSuccessAt = Math.max(this.lastPresenceLeaseSuccessAt, leaseEntry.updatedAt);
          return true;
        }
        // If a newer heartbeat (e.g. a daemon_version bump) already wrote DB on this socket,
        // never let the stale snapshot overwrite the newer DB state.
        if (this.heartbeatDbStateSeq !== capturedDbStateSeq) {
          return true;
        }
        logger.warn(
          { err: leaseErr, serverId: this.serverId },
          'PresenceRouteStore recordLease failed; falling back to heartbeat DB write',
        );
        const preserveContinuousOnlineAt = !force
          && this.lastHeartbeatDbStatus === 'online'
          && this.lastHeartbeatDbGeneration === connectionGeneration
          && !leaseGapExceeded
          && compatDbDue;
        return this.persistHeartbeatToDb(
          db,
          connectionGeneration,
          normalizedVersion,
          now,
          controlledCapabilities,
          runtimeArch,
          preserveContinuousOnlineAt
            ? { ...(options ?? {}), preserveContinuousOnlineAt: true }
            : options,
        );
      });
    }

    if (!mustPersistDb && !periodicDbDue) return Promise.resolve(true);

    return this.persistHeartbeatToDb(
      db,
      connectionGeneration,
      normalizedVersion,
      now,
      controlledCapabilities,
      runtimeArch,
      options,
    );
  }

  private persistHeartbeatToDb(
    db: Database,
    connectionGeneration: number,
    normalizedVersion: string | null,
    now: number,
    controlledCapabilities: ControlledNodeCapability[] | undefined,
    runtimeArch: string | null | undefined,
    options?: {
      ws?: WebSocket;
      force?: boolean;
      clearDaemonVersion?: boolean;
      controlledTransitionAuthGeneration?: string | null;
      controlledCapabilities?: ControlledNodeCapability[];
      runtimeArch?: string | null;
      logLabel?: string;
      preserveContinuousOnlineAt?: boolean;
    },
  ): Promise<boolean> {
    if (options?.ws && !this.isCurrentAuthenticatedDaemon(options.ws, connectionGeneration)) {
      return Promise.resolve(false);
    }
    this.heartbeatDbStateSeq += 1;
    const prevWriteAt = this.lastHeartbeatDbWriteAt;
    const prevVersion = this.lastHeartbeatDbVersion;
    const prevGeneration = this.lastHeartbeatDbGeneration;
    const prevCapabilitiesGeneration = this.lastHeartbeatDbCapabilitiesGeneration;
    const prevStatus = this.lastHeartbeatDbStatus;

    this.lastHeartbeatDbWriteAt = now;
    this.lastHeartbeatDbVersion = normalizedVersion;
    this.lastHeartbeatDbGeneration = connectionGeneration;
    if (controlledCapabilities !== undefined) {
      this.lastHeartbeatDbCapabilitiesGeneration = connectionGeneration;
    }
    this.lastHeartbeatDbStatus = 'online';

    const rollbackTrackedState = () => {
      if (this.daemonGeneration === connectionGeneration) {
        if (this.lastHeartbeatDbWriteAt === now) {
          this.lastHeartbeatDbWriteAt = prevWriteAt;
          this.lastHeartbeatDbVersion = prevVersion;
          this.lastHeartbeatDbGeneration = prevGeneration;
          this.lastHeartbeatDbStatus = prevStatus;
        }
        if (controlledCapabilities !== undefined
          && this.lastHeartbeatDbCapabilitiesGeneration === connectionGeneration) {
          this.lastHeartbeatDbCapabilitiesGeneration = prevCapabilitiesGeneration;
        }
      }
    };

    const heartbeatOptions = {
      ...(options?.clearDaemonVersion ? { clearDaemonVersion: true } : {}),
      ...(options?.controlledTransitionAuthGeneration !== undefined
        ? { controlledTransitionAuthGeneration: options.controlledTransitionAuthGeneration }
        : {}),
      ...(options?.preserveContinuousOnlineAt ? { preserveContinuousOnlineAt: true } : {}),
      heartbeatAtMs: now,
    };

    const writePromise = updateServerHeartbeat(
      db,
      this.serverId,
      normalizedVersion,
      controlledCapabilities,
      runtimeArch,
      heartbeatOptions,
    );

    return writePromise.then(
      (updated) => {
        if (!updated) rollbackTrackedState();
        return updated;
      },
      (err) => {
        rollbackTrackedState();
        logger.error({ err }, options?.logLabel ?? 'Failed to update heartbeat');
        return false;
      },
    );
  }

  invalidateRemoteDesktopNodeContext(): void {
    this.remoteDesktopNodeContextCache = null;
    this.remoteDesktopNodeContextLastUnavailableGeneration = null;
  }

  static invalidateRemoteDesktopNodeContext(serverId?: string): void {
    if (serverId) {
      WsBridge.instances.get(serverId)?.invalidateRemoteDesktopNodeContext();
      return;
    }
    for (const bridge of WsBridge.instances.values()) {
      bridge.invalidateRemoteDesktopNodeContext();
    }
  }

  /**
   * Publish the two authority coordinates a controlled node cannot derive:
   * its canonical physical-host principal and this Server connection's
   * generation. Absence is fail closed -- the node may stay online, but it
   * cannot answer attended-consent requests against a guessed identity.
   */
  private async sendRemoteDesktopNodeContext(
    db: Database,
    ws: WebSocket,
    connectionGeneration: number,
  ): Promise<void> {
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || this.daemonWs !== ws
      || this.daemonGeneration !== connectionGeneration
      || !this.authenticated) return;
    if (this.remoteDesktopNodeContextInFlight?.generation === connectionGeneration) {
      await this.remoteDesktopNodeContextInFlight.promise;
      return;
    }
    const cached = this.remoteDesktopNodeContextCache;
    if (cached
      && cached.generation === connectionGeneration
      && (Date.now() - cached.checkedAt) < REMOTE_DESKTOP_NODE_CONTEXT_RECHECK_MS) {
      return;
    }
    const sendUnavailable = () => {
      if (this.daemonWs !== ws
        || this.daemonGeneration !== connectionGeneration
        || !this.authenticated) return;
      ws.send(JSON.stringify({
        type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.UNAVAILABLE,
        daemonGeneration: connectionGeneration,
      }));
    };
    const run = (async () => {
      try {
        const hadCachedCurrent = this.remoteDesktopNodeContextCache?.generation === connectionGeneration;
        let row = await db.queryOne<{ host_id: string }>(
          'SELECT host_id FROM remote_desktop_host_endpoints WHERE server_id = $1',
          [this.serverId],
        );
        if (this.daemonWs !== ws
          || this.daemonGeneration !== connectionGeneration
          || !this.authenticated) return;
        const rdEligible = resolveRemoteDesktopSessionProfile([...this.controlledNodeCapabilities]) !== null;
        if (!hadCachedCurrent && rdEligible) {
          if (!row) {
            const provisioned = await provisionCanonicalHostIdentityForServer({
              db,
              serverId: this.serverId,
              now: Date.now(),
            });
            this.remoteDesktopPublicIdCheckedGeneration = connectionGeneration;
            row = { host_id: provisioned.hostId };
          } else if (row.host_id && this.remoteDesktopPublicIdCheckedGeneration !== connectionGeneration) {
            this.remoteDesktopPublicIdCheckedGeneration = connectionGeneration;
            await allocateActivePublicNodeId({
              db,
              hostId: row.host_id,
              now: Date.now(),
            });
          }
          if (this.daemonWs !== ws
            || this.daemonGeneration !== connectionGeneration
            || !this.authenticated) return;
        }
        const context = row ? validateRemoteDesktopNodeAuthorityContext({
          type: REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT,
          hostId: row.host_id,
          daemonGeneration: connectionGeneration,
        }) : null;
        if (!context?.ok || context.value.type !== REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT) {
          const hadCachedCurrent = this.remoteDesktopNodeContextCache?.generation === connectionGeneration;
          this.remoteDesktopNodeContextCache = null;
          if (hadCachedCurrent || this.remoteDesktopNodeContextLastUnavailableGeneration !== connectionGeneration) {
            this.remoteDesktopNodeContextLastUnavailableGeneration = connectionGeneration;
            sendUnavailable();
          }
          return;
        }
        const previousHostId = this.remoteDesktopNodeContextCache?.generation === connectionGeneration
          ? this.remoteDesktopNodeContextCache.hostId
          : null;
        this.remoteDesktopNodeContextCache = {
          generation: connectionGeneration,
          hostId: context.value.hostId,
          checkedAt: Date.now(),
        };
        this.remoteDesktopNodeContextLastUnavailableGeneration = null;
        if (previousHostId !== context.value.hostId) {
          ws.send(JSON.stringify(context.value));
          void this.pushRemoteDesktopLocalPasswordState(
            db,
            ws,
            connectionGeneration,
            context.value.hostId,
          );
        }
      } catch (error) {
        // Host backfill/migration failure removes consent authority; it must not
        // take unrelated controlled-node exec/file-transfer liveness down.
        logger.warn({ error, serverId: this.serverId },
          'could not publish remote desktop canonical-host context');
        if (this.daemonWs !== ws
          || this.daemonGeneration !== connectionGeneration
          || !this.authenticated) return;
        const hadCachedCurrent = this.remoteDesktopNodeContextCache?.generation === connectionGeneration;
        this.remoteDesktopNodeContextCache = null;
        if (hadCachedCurrent || this.remoteDesktopNodeContextLastUnavailableGeneration !== connectionGeneration) {
          this.remoteDesktopNodeContextLastUnavailableGeneration = connectionGeneration;
          sendUnavailable();
        }
      }
    })();
    const inFlight = { generation: connectionGeneration, promise: run };
    this.remoteDesktopNodeContextInFlight = inFlight;
    try {
      await run;
    } finally {
      if (this.remoteDesktopNodeContextInFlight === inFlight) {
        this.remoteDesktopNodeContextInFlight = null;
      }
    }
  }
  /**
   * A controlled node's heartbeat is acknowledged and its server-side bookkeeping updated. Shared by the ordinary
   * path (after authentication) and the early path (credentials verified, remote-desktop tail still running).
   */
  private acknowledgeControlledNodeHeartbeat(
    msg: Record<string, unknown>,
    ws: WebSocket,
    db: Database,
    connectionGeneration: number,
  ): void {
    this.lastHeartbeatReceivedAt = Date.now();
    const prevVersionNorm = WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion);
    const hbVersion = typeof msg.daemonVersion === 'string' ? msg.daemonVersion : this.daemonVersion;
    const hbVersionNorm = WsBridge.normalizeTransitionDaemonVersion(hbVersion);
    if (typeof hbVersion === 'string') this.daemonVersion = hbVersion;
    const winTransitionScope = this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && hasWindowsControlledNodeTransitionConfig()
      && isWindowsControlledNodeOs(this.daemonControlledOs);
    const hbVersionChanged = hbVersionNorm !== prevVersionNorm;
    const pendingTransitionSync = winTransitionScope && (
      this.controlledNodeTransitionDbWritePendingGeneration === connectionGeneration
      || hbVersionChanged
      || !this.isControlledNodeTransitionVersionConfirmed()
    );
    if (pendingTransitionSync) {
      if (hbVersionChanged || !this.isControlledNodeTransitionVersionConfirmed()) {
        this.controlledNodeTransitionConfirmedSync = null;
        this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
        this.controlledNodeTransitionVersionSyncUnproven = true;
        if (this.authPromise === null) {
          this.syncControlledNodeArtifactAvailability({
            configured: true,
            available: false,
            reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
          });
        }
      }
      if (!this.controlledNodeTransitionAuthGenToken) {
        this.controlledNodeTransitionAuthGenToken = randomUUID();
      }
    }
    const needsTransitionRetry = pendingTransitionSync
      && evaluateWindowsControlledNodeTransition({
        nodeRole: this.daemonNodeRole,
        os: this.daemonControlledOs,
        daemonVersion: this.daemonVersion,
      }).required;
    const retryAuthGeneration = pendingTransitionSync
      ? (!needsTransitionRetry ? (this.controlledNodeTransitionAuthGenToken ?? randomUUID()) : null)
      : undefined;
    const heartbeatPersist = this.persistHeartbeatIfDue(
      db,
      connectionGeneration,
      hbVersion,
      pendingTransitionSync
        ? {
            ws,
            force: true,
            clearDaemonVersion: true,
            controlledTransitionAuthGeneration: retryAuthGeneration,
          }
        : { ws },
    );
    if (winTransitionScope) {
      void heartbeatPersist.then(async (persistedOk) => {
        if (
          this.daemonWs !== ws
          || this.daemonGeneration !== connectionGeneration
          || !this.authenticated
        ) {
          return;
        }
        if (!persistedOk) {
          this.controlledNodeTransitionConfirmedSync = null;
          this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
          this.controlledNodeTransitionVersionSyncUnproven = true;
          this.syncControlledNodeArtifactAvailability({
            configured: true,
            available: false,
            reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
          });
          return;
        }
        if (WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion) !== hbVersionNorm) {
          return;
        }
        if (pendingTransitionSync) {
          if (this.controlledNodeTransitionDbWritePendingGeneration === connectionGeneration) {
            this.controlledNodeTransitionDbWritePendingGeneration = null;
          }
          this.controlledNodeTransitionVersionSyncUnproven = false;
          this.controlledNodeTransitionConfirmedSync = {
            generation: connectionGeneration,
            version: hbVersionNorm,
          };
          const availability = await resolveControlledNodeUpgradeArtifactAvailability({
            os: this.daemonControlledOs,
            arch: this.daemonControlledArch,
            abiProfile: this.daemonControlledAbiProfile,
            nodeRole: this.daemonNodeRole,
            daemonVersion: this.daemonVersion,
          });
          if (
            this.daemonWs === ws
            && this.daemonGeneration === connectionGeneration
            && this.authenticated
            && WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion) === hbVersionNorm
          ) {
            this.syncControlledNodeArtifactAvailability(availability);
            if (this.authPromise === null) {
              this.maybeAutoUpgradeDaemon();
              this.flushPendingDaemonUpgrade(ws);
            }
          }
        }
      });
    }
    let ackSent = false;
    try {
      ws.send(JSON.stringify(heartbeatAckWithClock(
        msg,
        this.daemonControlledNodeId,
        this.serverId,
        this.daemonNodeRole === NODE_ROLE.CONTROLLED ? controlledNodeAdvertisedUrls() : undefined,
        this.daemonControlledAbiProfile,
      )));
      ackSent = true;
    } catch { /* ignore */ }
    if (ackSent && this.daemonWs === ws && this.daemonGeneration === connectionGeneration) {
      const firstHeartbeatAck = this.controlledNodeHeartbeatAckedGeneration !== connectionGeneration;
      this.controlledNodeHeartbeatAckedGeneration = connectionGeneration;
      if (
        firstHeartbeatAck
        && this.authenticated
        && this.authPromise === null
      ) {
        setImmediate(() => {
          if (
            this.daemonWs !== ws
            || this.daemonGeneration !== connectionGeneration
            || !this.authenticated
          ) return;
          this.flushPendingDaemonUpgrade(ws);
        });
      }
    }
    void this.sendRemoteDesktopNodeContext(db, ws, connectionGeneration);
  }

  /**
   * Remote-desktop reconcile + revalidate for a freshly authenticated connection, with a bounded wait.
   *
   * The pair of steps can legitimately take ~35 s (a restarted node with a live route must cold-start its worker
   * and ack the replacement route), but nothing else on the connection may wait that long: the node gives a socket
   * up after 30 s of silence. Authentication therefore continues after DAEMON_AUTH_RECONCILE_BUDGET_MS while the
   * steps keep running in the background, and remote desktop stays unavailable for this generation
   * (`remoteDesktopAuthorityReadyGeneration` unset: fail closed) until they really finish. A failure is retried and
   * finally reported -- never left as a silent half-aligned state.
   */
  private async awaitRemoteDesktopReconcileForAuth(
    generation: number,
    isCurrent: () => boolean,
    phases: { reconcileMs: number | null; revalidateMs: number | null },
    preserveRoutes: readonly RemoteDesktopPreservedRouteRef[] = [],
  ): Promise<boolean> {
    const tail = this.runRemoteDesktopReconcileWithRetry(generation, isCurrent, phases, preserveRoutes);
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    const outcome = await Promise.race([
      tail.then(() => 'done' as const),
      new Promise<'budget'>((resolve) => {
        budgetTimer = setTimeout(() => resolve('budget'), DAEMON_AUTH_RECONCILE_BUDGET_MS);
        (budgetTimer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (budgetTimer) clearTimeout(budgetTimer);
    if (outcome === 'budget') {
      logger.warn({
        serverId: this.serverId,
        generation,
        budgetMs: DAEMON_AUTH_RECONCILE_BUDGET_MS,
      }, 'remote desktop reconcile is still running; authentication continues and remote desktop stays unavailable on this connection until it finishes');
    }
    return outcome === 'done';
  }

  private async runRemoteDesktopReconcileWithRetry(
    generation: number,
    isCurrent: () => boolean,
    phases: { reconcileMs: number | null; revalidateMs: number | null },
    preserveRoutes: readonly RemoteDesktopPreservedRouteRef[],
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const startedAt = Date.now();
        const recovered = await this.remoteDesktopRouter.reconcileDaemonReplacement(generation);
        const reconciledAt = Date.now();
        // The legacy reconciler closes every process-lost route. Running it after a
        // privacy-fenced transparent replacement would immediately destroy that
        // replacement, so it is used only when no in-memory route was recovered.
        if (recovered === 0) {
          await (preserveRoutes.length > 0
            ? WsBridge.remoteDesktopReconnectRevalidator?.(this.serverId, preserveRoutes)
            : WsBridge.remoteDesktopReconnectRevalidator?.(this.serverId));
        }
        if (attempt === 0) {
          phases.reconcileMs = reconciledAt - startedAt;
          phases.revalidateMs = recovered === 0 ? Date.now() - reconciledAt : 0;
        }
        if (isCurrent()) this.remoteDesktopAuthorityReadyGeneration = generation;
        return;
      } catch (error) {
        if (!isCurrent()) return;
        const retryDelay = DAEMON_AUTH_RECONCILE_RETRY_DELAYS_MS[attempt];
        if (retryDelay === undefined) {
          incrementCounter('remote_desktop.reconcile_gave_up');
          logger.error({ error, serverId: this.serverId, generation, attempts: attempt + 1 },
            'remote desktop reconcile gave up; remote desktop stays unavailable on this connection until the node reconnects');
          return;
        }
        // Keep the daemon available for unrelated services but fail closed for remote desktop;
        // do not replay process-local remote authority.
        logger.warn({ error, serverId: this.serverId, generation, attempt: attempt + 1, retryInMs: retryDelay },
          'Remote desktop reconnect authority reconciliation failed; it will be retried');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, retryDelay);
          (timer as { unref?: () => void }).unref?.();
        });
        if (!isCurrent()) return;
      }
    }
  }

  /**
   * An authenticated daemon connection was just replaced. One replacement is a normal reconnect; several within
   * a minute mean two processes are using the same credential (a duplicated service, a misconfigured copy) and are
   * kicking each other. The per-daemon connect limiter bounds the rate; this makes the situation visible.
   */
  private noteAuthenticatedConnectionReplaced(now = Date.now()): void {
    if (!this.authenticated) return;
    this.authenticatedReplacementTimes = this.authenticatedReplacementTimes
      .filter((at) => now - at < DAEMON_CONNECTION_DUEL_WINDOW_MS);
    this.authenticatedReplacementTimes.push(now);
    if (this.authenticatedReplacementTimes.length >= DAEMON_CONNECTION_DUEL_REPLACEMENTS
      && now - this.lastDuelWarnAt >= DAEMON_CONNECTION_DUEL_WINDOW_MS) {
      this.lastDuelWarnAt = now;
      logger.warn({
        serverId: this.serverId,
        replacements: this.authenticatedReplacementTimes.length,
        windowMs: DAEMON_CONNECTION_DUEL_WINDOW_MS,
      }, 'daemon connection replaced repeatedly');
    }
  }

  private legacyUpgradeRescuePreparedGeneration: number | null = null;
  /** A safe-self-upgrade node can still retain its process-local latch when a
   *  detached task fails before replacing the process. Arm the same verified
   *  rescue/restart path lazily for that exact connected generation. */
  private upgradeLatchRescueRequiredGeneration: number | null = null;
  private controlledUpgradeManualSupersededAt: number | null = null;
  private legacyUpgradeRescuePreparation: {
    generation: number;
    attempts: number;
    inFlight: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    preparedRescueId: string | null;
    restartAttempts: number;
    restartInFlight: boolean;
    restartTimer: ReturnType<typeof setTimeout> | null;
    restartDeferredWhileBusy?: boolean;
  } | null = null;
  /** Restart backoff for the legacy Windows restart-nudge, kept outside
   *  `legacyUpgradeRescuePreparation` so it survives that per-generation
   *  state being rebuilt on every disconnect/reconnect. Without this, a node
   *  that disconnects every time the restart command runs never actually
   *  experiences the exponential backoff — see resolveLegacyWindowsUpgradeRestartAttempt. */
  private legacyUpgradeRestartThrottle: LegacyWindowsUpgradeRestartThrottle | null = null;
  private daemonUpgradeCoordinator = new DaemonUpgradeCoordinator();
  private autoUpgradeStatus: ControlledNodeUpgradeStatus = CONTROLLED_NODE_UPGRADE_STATUS.CURRENT;
  private autoUpgradeReason: string | null = null;
  private autoUpgradeTargetVersion: string | null = null;
  /** Attempt bookkeeping for ONE target; in memory only, so a pod restart
   *  grants a failed node one fresh retry instead of a permanent block. */
  private autoUpgradeAttemptTarget: string | null = null;
  private autoUpgradeAttempts = 0;
  private autoUpgradeLastAttemptAt: number | null = null;
  private autoUpgradeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Epoch ms the armed retry fires at (surfaced to the card), or null. */
  private autoUpgradeNextRetryAt: number | null = null;
  /** The full daemon told us its own opt-out refused source:auto; reset per connection. */
  private autoUpgradeDisabledOnDaemon = false;
  /** Daemon connection generation the last upgrade command was written to. */
  private daemonUpgradeSentGeneration: number | null = null;
  private lastLoggedAutoUpgradeWait: string | null = null;
  private autoUpgradePersistence: Promise<void> = Promise.resolve();
  private controlledNodeWorkerRefreshStatus: ControlledNodeWorkerRefreshStatusMessage | null = null;
  private controlledNodeWorkerRefreshPersistence: Promise<void> = Promise.resolve();
  private browserSockets = new Set<WebSocket>();
  private batchCreatedBrowsers = new WeakSet<WebSocket>();
  /**
   * Task-console subscriptions each browser socket opened, so a socket that
   * goes away without saying so (tab closed, phone asleep, network drop) can
   * be unsubscribed on the daemon's behalf. The daemon holds one subscription
   * per viewer and sends every delta once per subscription; without this a
   * dead viewer's subscription (and its pair view) lived as long as the
   * daemon connection did. Keyed by viewer (`clientId`, else the subscription
   * id) + scope; a viewer's newer subscribe replaces its older entry.
   */
  private consoleSubscriptions = new Map<WebSocket, Map<string, { subscriptionId: string; projectName: string; coordinatorSessionName: string }>>();
  private mobileSockets = new Set<WebSocket>();
  private queue: Array<{
    message: string;
    queuedAt: number;
    autoBootstrapSubSessionId?: string;
    cancelled?: boolean;
  }> = [];
  private deferredAutoBootstrapStarts = new Map<string, { message: string; queuedAt: number }>();
  private verifyingAutoBootstrapStarts = new Map<string, number>();
  private pendingExpiredAutoBootstrapCleanupIds = new Set<string>();
  private deliveredAutoBootstrapStarts = new Map<string, number>();
  private cancelledAutoBootstrapIds = new Set<string>();
  private autoBootstrapVerifyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Audit fix (78-server reconnect-storm investigation, 2026-05-11) —
   * holds the in-flight auth promise so concurrent message handlers
   * don't race against the DB lookup.
   *
   * The daemon sends `auth` immediately followed by `daemon.hello` on
   * every WS connect (`server-link.ts:201-202`). With the previous
   * `async` message handler, both messages started executing in
   * parallel; the `auth` handler awaited `db.queryOne(...)` for the
   * token check, and while that await was pending the `daemon.hello`
   * handler observed `this.authenticated === false` and
   * `msg.type !== 'auth'` → `ws.close(4001, 'auth_required')`. The
   * server logged "Daemon authenticated" (success path) AFTER the
   * close, but the daemon saw the 4001 first and reconnected — every
   * ~500 ms — producing the auth-storm we found in production logs.
   *
   * Fix: every message handler awaits this promise before evaluating
   * `this.authenticated`, so the `daemon.hello` cannot run until the
   * auth check has settled.
   */
  private authPromise: Promise<void> | null = null;
  /**
   * The FIRST half of `authPromise`: resolved as soon as this connection's own credentials are verified (one
   * `servers` row lookup) or authentication failed. A controlled node's heartbeat -- the frame its watchdog
   * counts as the auth ack -- waits only for this, never for the slow remote-desktop tail behind `authPromise`:
   * a node gives a socket up after 30 s without any server frame.
   */
  private credentialPromise: Promise<void> | null = null;
  /** When authenticated connections were replaced by a newer one; two processes sharing a credential show up here. */
  private authenticatedReplacementTimes: number[] = [];
  private lastDuelWarnAt = 0;
  /** Connection generation that advertised outbox-sync support during auth. */
  private upgradeBlockedSyncRequiredGeneration: number | null = null;
  /** Connection generation whose persisted blocker replay has completed. */
  private upgradeBlockedSyncCompleteGeneration: number | null = null;
  /** Connection generation whose controlled-node heartbeat_ack has been sent on the wire. */
  private controlledNodeHeartbeatAckedGeneration = 0;
  private daemonSupportsRestartResponse = false;
  private daemonSupportsCloudDocSummaryAck = false;
  private sessionDbMutationChains = new Map<string, Promise<void>>();
  private sessionRestartEpochs = new Map<string, number>();
  private committedSessionRestartEpochs = new Map<string, number>();
  private lastObservedSubSessionRuntimeEpoch = new Map<string, string>();
  private supersededSubSessionRuntimeEpochs = new Map<string, Set<string>>();
  private pendingRestartEntries = new Map<string, {
    sessionName: string;
    epoch: number;
    timedOut: boolean;
    persistApplied?: (applied: AppliedSessionRestartState) => Promise<void>;
    cleanupTimer: ReturnType<typeof setTimeout>;
  }>();
  private seenUpgradeBlockedFailures = new Map<string, number>();
  private browserRateLimiter = new MemoryRateLimiter();
  /** Per share socket, per lane: the tail of the ordered command chain and how many wait in it. */
  private shareMessageLanes = new WeakMap<WebSocket, Map<ShareMessageLane, { tail: Promise<void>; pending: number }>>();
  /** Bumped on every share grant change; a socket whose coverage predates it is re-read before its next command. */
  private shareCoverageEpoch = 0;
  /** The coverage re-read in progress for a socket; concurrent commands wait on it instead of each querying. */
  private shareCoverageRefreshes = new WeakMap<WebSocket, Promise<ShareScopedSocketState | null>>();
  private shareInputAuthorityTokens = new WeakMap<WebSocket, Map<string, { token: string | null; at: number }>>();
  private shareInputAuthorityMints = new WeakMap<WebSocket, Map<string, Promise<string | null>>>();
  private ownerInputAuthorityTokens = new WeakMap<WebSocket, Map<string, { token: string | null; at: number }>>();
  private ownerInputAuthorityMints = new WeakMap<WebSocket, Map<string, Promise<string | null>>>();
  private ownerCommandChains = new WeakMap<WebSocket, Promise<void>>();
  private pendingShareAudits = 0;
  private browserDataReadRateLimiter = new MemoryRateLimiter();

  /** browser socket → session name → raw-enabled flag */
  private browserSubscriptions = new Map<WebSocket, Map<string, boolean>>();

  /** browser socket → set of subscribed transport session IDs */
  private transportSubscriptions = new Map<WebSocket, Set<string>>();
  private transportSubscriptionRevisions = new Map<WebSocket, Map<string, number>>();
  /** browser socket → explicit timeline mode per session. */
  private timelineSubscriptions = new Map<WebSocket, Map<string, TimelineSubscriptionMode>>();
  /** Sockets that have spoken the v2 timeline protocol, including after unsubscribe. */
  private timelineProtocolSockets = new Set<WebSocket>();
  /** Bounded live timeline queues; control frames never use these queues. */
  private timelineQueues = new Map<WebSocket, TimelineOutboundQueue>();
  /** Last delivered/pending value per socket, used to suppress unchanged signals. */
  private timelineLatestValueFingerprints = new Map<WebSocket, Map<string, string>>();

  /** browser socket → userId (for session ownership checks) */
  private browserUserIds = new Map<WebSocket, string>();
  /** browser socket → user's sessions_valid_after epoch at connection time */
  private browserSessionEpochs = new Map<WebSocket, number>();
  /** browser socket → companion credential provenance when connected as a companion */
  private browserCompanionProvenance = new Map<WebSocket, CompanionCredentialRecord>();
  /** Sockets admitted through Owner/Participant controlled-machine access. */
  private controlledTargetBrowserSockets = new Set<WebSocket>();
  /** Non-owner standard FULL sockets admitted via machine-group membership. */
  private standardGroupBrowserSockets = new Set<WebSocket>();
  private readonly controlledBrowserReads: ControlledBrowserReadGate;
  /** browser socket → live share-scoped authorization state */
  private browserShareStates = new Map<WebSocket, ShareScopedSocketState>();
  private shareCoverageResolver: ShareCoverageResolver = resolveShareCoverageFromDb;
  private sessionRuntimeTypes = new Map<string, 'process' | 'transport' | 'unknown'>();
  private sessionAgentTypes = new Map<string, { agentType: string | null; cachedAt: number }>();
  private sessionAgentTypeInvalidated = new Set<string>();
  private sessionAgentTypeEpoch = 0;
  private activeDispatchIds = new Map<string, string>();

  /** db reference for session ownership checks */
  private db: Database | null = null;

  /** Cached provider connection status — pushed to browsers on connect, persisted to DB. */
  private providerStatus = new Map<string, boolean>();
  /** Cached advanced P2P capabilities for the current authenticated daemon socket. */
  private daemonP2pWorkflowCapabilities: DaemonP2pWorkflowCapabilities | null = null;
  private pendingPreAuthDaemonHello: {
    ws: WebSocket;
    generation: number;
    msg: Record<string, unknown>;
  } | null = null;
  /** Strict auth-advertised capability versions for a CONTROLLED node socket. */
  private controlledNodeCapabilities = new Set<ControlledNodeCapability>();
  /** Latest sanitized OpenSpec Auto Deliver projections; protocol routing waits for shared message constants. */
  private openspecAutoDeliverProjectionCache = new OpenSpecAutoDeliverProjectionCache();
  private pendingOpenSpecAutoDeliverRequests = new Map<string, { socket: WebSocket; timer: ReturnType<typeof setTimeout>; requestId: string; sessionName?: string; messageType: string }>();
  /** idempotencyKey → initiating user/source, used to copy user-scoped P2P preferences after daemon success. */
  private sessionGroupCloneContexts = new Map<string, SessionGroupCloneOperationContext>();
  /**
   * idempotencyKey → latest daemon operation event.
   * This server-side idempotency cache starts after the daemon has emitted an
   * operation event, because the daemon owns operationId creation.
   */
  private sessionGroupCloneEvents = new Map<string, SessionGroupCloneCachedEvent>();
  /** Cached remote sessions from providers — pushed to browsers on connect, persisted to DB. */
  private providerRemoteSessions = new Map<string, unknown[]>();

  /** Per-request FS/search pending maps used to single-cast daemon responses. */
  private pendingFsRequests: PendingFsRouteMap = new Map();
  private pendingFsReadRequests: PendingFsRouteMap = new Map();
  private pendingFsGitStatusRequests: PendingFsRouteMap = new Map();
  private pendingFsGitDiffRequests: PendingFsRouteMap = new Map();
  private pendingFileSearchRequests: PendingFsRouteMap = new Map();
  private pendingFsWriteRequests: PendingFsRouteMap = new Map();
  private pendingFsRenameRequests: PendingFsRouteMap = new Map();
  private pendingFsDeleteRequests: PendingFsRouteMap = new Map();
  /** Repo responses are request-scoped and must never be broadcast to another shared browser. */
  private pendingRepoRequests = new Map<string, PendingRepoRoute>();

  /** Per-request timeline pending map — routes responses via requestId unicast. */
  private pendingTimelineRequests = new Map<string, PendingTimelineRequest>();

  /** Per-request P2P workflow pending map — routes request-scoped responses via requestId unicast. */
  private pendingP2pWorkflowRequests = new Map<string, PendingP2pWorkflowRequest>();

  /**
   * Peer-audit RPC unicast router. Bound by `(responseType, commandId)` to the
   * originating browser socket. Daemon reconnect bumps `daemonGeneration`,
   * which atomically invalidates all outstanding routes. Default deny:
   * any peer-audit response without a matching route is dropped, never
   * broadcast.
   */
  /**
   * commandId -> originating browser socket for command.ack delivery to a
   * sender that isn't subscribed to the session. See CommandAckOriginRouter.
   */
  private readonly commandAckOrigins = new CommandAckOriginRouter(COMMAND_ACK_ORIGIN_TTL_MS);
  private readonly pendingLiveActivityQuestions = new Map<string, {
    sessionName: string;
    header?: string;
    question?: string;
    suppressedAuto?: boolean;
    waitToken?: string;
    updatedAt: number;
  }>();
  private askQuestionWaitSeq = 0;
  private readonly askQuestionWaitTokens = new WeakMap<object, string>();
  private resolveAskQuestionWaitToken(rawEvent: Record<string, unknown>, payload: Record<string, unknown>): string {
    const cached = this.askQuestionWaitTokens.get(rawEvent);
    if (cached) return cached;
    const rawEventId = typeof rawEvent.eventId === 'string' && rawEvent.eventId.trim() ? rawEvent.eventId.trim() : '';
    const toolUseId = typeof payload.toolUseId === 'string' && payload.toolUseId.trim() ? payload.toolUseId.trim() : '';
    const token = rawEventId
      ? `evt:${rawEventId}`
      : toolUseId
        ? `tool:${toolUseId}`
        : `seq:${++this.askQuestionWaitSeq}`;
    this.askQuestionWaitTokens.set(rawEvent, token);
    return token;
  }
  private readonly pendingRestAskAnswers = new Map<string, {
    token: symbol;
    generation: number;
    sessionName: string;
    toolUseId: string;
    actorKey: string;
    answer: string;
    waiters: Set<(result: {
      status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
      error?: string;
      delivery?: string;
    }) => void>;
  }>();

  private readonly peerAuditRouter: PeerAuditUnicastRouter = new PeerAuditUnicastRouter(
    undefined,
    0,
    {
      send: (socket, json) => { safeSend(socket, json); },
      increment: (metric, tags) => { incrementCounter(metric, tags); },
      logWarn: (scope, fields, message) => { logger.warn(fields as Record<string, unknown>, message); },
    },
  );

  /** Capability-bound WebRTC signaling routes; direct frames are never broadcast. */
  private readonly directFileTransferRouter = new DirectFileTransferRouter({
    serverId: () => this.serverId,
    daemonAvailable: () => Boolean(
      this.authenticated
      && this.daemonNodeRole === NODE_ROLE.FULL
      && this.daemonWs?.readyState === WebSocket.OPEN,
    ),
    daemonSupportsDirect: () => DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES.every((capability) => (
      this.daemonP2pWorkflowCapabilities?.capabilities.includes(capability) ?? false
    )),
    daemonGeneration: () => this.daemonGeneration,
    resumeTicketSigningKey: () => this.directFileTransferTicketSigningKey,
    iceServers: (userId) => createTurnIceServerAuthority(userId),
    sendDaemon: (message, generation) => this.trySendDirectFileTransfer(message, generation),
    sendBrowser: (socket, message) => { safeSend(socket, JSON.stringify(message)); },
    authorizeIdentityOperation: (socket, scope, scopeKey, sessionName) => (
      !!sessionName && this.canonicalIdentityScopeKeyForSocket(socket, scope, sessionName) === scopeKey
    ),
  });

  /** Continuous-authority remote desktop signaling; media/input never enter Server. */
  private readonly remoteDesktopRouter = new RemoteDesktopRouter({
    serverId: () => this.serverId,
    database: () => this.db,
    // Remote desktop is served either by a controlled node or by a normal
    // Windows daemon that has the native worker installed. A controlled node
    // advertises the capability at auth; a FULL daemon advertises it in
    // `daemon.hello` and withdraws it when the worker is missing — so the
    // capability, not the node role, is what gates the feature.
    daemonAvailable: () => Boolean(
      this.authenticated
      && this.remoteDesktopAuthorityReadyGeneration === this.daemonGeneration
      && this.daemonWs?.readyState === WebSocket.OPEN
      && (this.daemonNodeRole === NODE_ROLE.CONTROLLED
        || this.hasDaemonCapability(REMOTE_DESKTOP_CAPABILITY)),
    ),
    daemonSupportsRemoteDesktop: () => resolveRemoteDesktopSessionProfile(
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
        ? [...this.controlledNodeCapabilities]
        : this.daemonP2pWorkflowCapabilities?.capabilities,
    ) !== null,
    daemonRemoteDesktopCapabilities: () => (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
        ? [...this.controlledNodeCapabilities]
        : [...(this.daemonP2pWorkflowCapabilities?.capabilities ?? [])]
    ),
    featureEnabled: () => isRemoteDesktopFeatureEnabled(
      process.env.IMCODES_REMOTE_DESKTOP_ENABLED,
      process.env.NODE_ENV,
    ),
    daemonGeneration: () => this.daemonGeneration,
    iceServers: (userId) => createTurnIceServerAuthority(userId),
    sendDaemon: (message, generation) => this.trySendRemoteDesktop(message, generation),
    sendBrowser: (socket, message) => { safeSend(socket, JSON.stringify(message)); },
    redeemGuestBootstrap: async ({ proof, routeGeneration, clientIp, now }) => {
      const db = this.db;
      if (!db) return null;
      const redeemed = await redeemBootstrapForRoute({
        db,
        proof,
        redeemingServerId: this.serverId,
        routeGeneration,
        clientIp,
        now,
      });
      if (!redeemed) return null;
      // Bootstrap storage binds the independent route incarnation.  Runtime
      // actor authority remains bound to the authenticated daemon channel.
      return {
        ...redeemed,
        actor: { ...redeemed.actor, endpointGeneration: this.daemonGeneration },
      };
    },
    resolveGuestActor: async (actor, now) => {
      const db = this.db;
      if (!db) return null;
      return resolveRedeemedGuestActor({
        db,
        previous: actor,
        serverId: this.serverId,
        endpointGeneration: this.daemonGeneration,
        now,
      });
    },
    resolveActiveGuestRouteForResume: async ({ sessionId, now }) => {
      const db = this.db;
      if (!db) return null;
      return resolveActiveGuestRouteForResume({
        db,
        serverId: this.serverId,
        sessionId,
        endpointGeneration: this.daemonGeneration,
        now,
      });
    },
    requestAttendedConsent: (input) => this.requestRemoteDesktopAttendedConsent(input),
    cancelPendingGuestConsent: async (actor, cause) => {
      const db = this.db;
      if (!db || actor.source !== REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK) return;
      const dispatch = (command: RemoteDesktopConsentDispatchCommand) => (
        this.trySendRemoteDesktopConsent(command)
      );
      if (cause === 'privacy_epoch') {
        await cancelAttendedConsents(db, {
          selector: { actorAuditId: actor.auditId },
          reason: REMOTE_DESKTOP_CONSENT_CANCEL_REASON.LOCAL_UI_FAILED,
          trigger: REMOTE_DESKTOP_CONSENT_CANCEL_TRIGGER.CALLER_CANCEL,
          dispatch,
        });
      } else if (cause === 'authority_revoked') {
        await remoteDesktopConsentCancellation.linkRevoked(db, actor.auditId, dispatch);
      } else {
        await remoteDesktopConsentCancellation.browserDisconnected(
          db,
          hashBrowserKey(actor.browserKeyThumbprint),
          dispatch,
        );
      }
    },
    cancelHostAttendedConsents: async (hostId) => {
      const db = this.db;
      if (!db) return;
      await remoteDesktopConsentCancellation.localStop(
        db,
        hostId,
        (command) => this.trySendRemoteDesktopConsent(command),
      );
    },
    supportsDefaultShieldedRoute: () => (
      this.hasDaemonCapability(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)
      && this.hasDaemonCapability(REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY)
    ),
    audit: (event, fields) => {
      incrementCounter('remote_desktop.session_event', { event });
      const db = this.db;
      if (!db) return;
      const { userId, serverId, ...details } = fields;
      void logAudit({
        userId: typeof userId === 'string' ? userId : undefined,
        serverId: typeof serverId === 'string' ? serverId : this.serverId,
        action: event,
        details,
      }, db);
    },
    autoUnlockSucceeded: (event) => {
      const db = this.db;
      const env = this.pushEnv;
      if (!db || !env) return;
      void notifyRemoteDesktopAutoUnlock(db, env, event);
    },
    onIdle: () => this.scheduleAutoUpgradeFlushAtIdleBoundary(),
    now: () => Date.now(),
  });

  /** Interactive controlled-node PTY sessions; single-cast per owning browser socket. */
  private readonly machineTerminalRouter = new MachineTerminalRouter({
    serverId: () => this.serverId,
    database: () => this.db,
    daemonAvailable: () => Boolean(
      this.authenticated
      && this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.daemonWs?.readyState === WebSocket.OPEN,
    ),
    daemonSupportsTerminal: () => (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.hasDaemonCapability(MACHINE_TERMINAL_CAPABILITY)
    ),
    daemonSupportsTerminalReattach: () => (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.hasDaemonCapability(MACHINE_TERMINAL_REATTACH_CAPABILITY)
    ),
    daemonGeneration: () => this.daemonGeneration,
    sendDaemon: (message, generation) => this.trySendMachineTerminal(message, generation),
    sendBrowser: (socket, message) => { safeSend(socket, JSON.stringify(message)); },
    browserBufferedBytes: (socket) => (
      typeof socket.bufferedAmount === 'number' && Number.isFinite(socket.bufferedAmount)
        ? socket.bufferedAmount
        : 0
    ),
    daemonBufferedBytes: () => (
      this.daemonWs && typeof this.daemonWs.bufferedAmount === 'number' && Number.isFinite(this.daemonWs.bufferedAmount)
        ? this.daemonWs.bufferedAmount
        : 0
    ),
    audit: (event, fields) => {
      incrementCounter('machine_terminal.session_event', { event });
      const db = this.db;
      if (!db) return;
      const { userId, serverId, ...details } = fields;
      void logAudit({
        userId: typeof userId === 'string' ? userId : undefined,
        serverId: typeof serverId === 'string' ? serverId : this.serverId,
        action: event,
        details,
      }, db);
    },
  });

  /** Per-request memory management pending map — routes sensitive admin responses via requestId unicast. */
  private pendingMemoryManagementRequests = new Map<string, { socket: WebSocket; timer: ReturnType<typeof setTimeout> }>();
  /** Timed, daemon-generation-bound unicast routes for owner-only AGY banked reset responses. */
  private pendingAgyBankedResetsRequests = new Map<string, {
    socket: WebSocket;
    responseType: string;
    requestId: string;
    daemonGeneration: number;
    timer: ReturnType<typeof setTimeout>;
  }>();

  /** Per-request HTTP timeline/history relay pending map. */
  private pendingHttpTimelineRequests = new Map<string, PendingHttpTimelineRequest>();
  private pendingRecentTextBackfills = new Map<string, Promise<WatchRecentTextRow[]>>();

  private timelineDataPlaneQueue: TimelineDataPlaneJob[] = [];
  private timelineDataPlaneQueueHead = 0;
  private timelineDataPlaneScheduled = false;
  private timelineDataPlaneActiveJobs = new Set<TimelineDataPlaneJob>();
  /** Bytes retained by queued and active timeline data-plane jobs. */
  private timelineDataPlaneQueueBytes = 0;
  private timelineDataPlaneBytesBySocket = new Map<WebSocket, number>();
  private timelineDataPlaneBytesByUser = new Map<string, number>();
  /** Canonical request id for each identical in-flight history/page request. */
  private timelineInFlightByKey = new Map<string, string>();
  private timelineRequestKeys = new Map<string, string>();
  private timelineRequestAliases = new Map<string, Set<string>>();

  /** Lightweight per-session hot cache for Watch first-paint text. */
  private recentTextBySession = new Map<string, WatchRecentTextRow[]>();
  /** Latest completed (non-streaming) live main-session text for Live Activity detail. */
  private liveActivityCompletedTextBySession = new Map<string, { eventId: string; text: string; ts: number; detailKind: 'user_prompt' | 'reply' }>();
  /** Latest active streaming assistant text per working main session (>= 12 chars). */
  private liveActivityStreamingTextBySession = new Map<string, { eventId: string; text: string; ts: number }>();
  /** Epoch ms of last Live Activity push triggered by a streaming reply chunk per main session. */
  private liveActivityLastStreamingPushAtBySession = new Map<string, number>();
  /** Start timestamp (epoch ms) per currently working/waiting non-incognito main session. */
  private liveActivityStartedAtBySession = new Map<string, number>();
  /** Streaming/automation eventIds stored in recentTextBySession that must never leak to Live Activity. */
  private liveActivityExcludedRecentEventIds = new Map<string, Set<string>>();
  /** Latest terminal timeline timestamp per main session to fence stale pre-idle Live Activity replays. */
  private liveActivityLastTerminalTsBySession = new Map<string, number>();
  /** Content-bearing timeline events discarded because nobody was subscribed. */
  private timelineNoSubscriberDrops = 0;
  private lastTimelineNoSubscriberLogAt = 0;
  /** Push credentials of the daemon connection, for owner security pushes. */
  private pushEnv: Env | null = null;
  private pendingIdlePushes = new Map<string, {
    timer: ReturnType<typeof setTimeout> | null;
    db: Database;
    env: Env;
    msg: Record<string, unknown>;
  }>();

  /** Latest daemon-owned active main-session snapshot for watch list responses. */
  private activeMainSessions = new Map<string, WatchActiveMainSessionRow>();
  /** Latest daemon-owned active sub-session snapshot for push title resolution. */
  private activeSubSessions = new Map<string, WatchActiveSubSessionRow>();
  private hasActiveMainSessionSnapshot = false;
  /** Bounded LRU+TTL positive cache of DB-verified main session names scoped strictly to this serverId. */
  private verifiedMainSessionOwnership = new Map<string, number>();
  /** Monotonic epoch incremented on any session ownership/snapshot invalidation to fence stale in-flight DB reads. */
  private sessionOwnershipEpoch = 0;
  private disposed = false;
  /**
   * Project-identity scope key per session, exactly as the daemon derives it
   * (sessionIdentityProjectKey). Browser session lists for share recipients
   * omit `contextNamespace`, so a participant's browser cannot know the key;
   * the shared identity route resolves it here instead.
   */
  private mainIdentityProjectKeys = new Map<string, string>();
  private subIdentityProjectKeys = new Map<string, string>();

  /**
   * File transfer correlation: requestId → { resolve, reject, timer }.
   * Used by HTTP upload/download handlers to await daemon responses.
   */
  private pendingFileTransfers = new Map<string, {
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    onProgress?: (msg: Record<string, unknown>) => void;
  }>();

  /**
   * Cross-server projection source resolution correlation: requestId →
   * pending resolver. Populated by `sendMemorySourcesRequest()` (the
   * `/api/memory/sources` HTTP route's helper) and drained when the daemon
   * replies with `MEMORY_WS.GET_SOURCES_RESPONSE`. See
   * openspec/changes/memory-source-server-routing.
   */
  private readonly memorySourcesRequests = new DaemonRequestTracker();

  /**
   * requestId -> awaiting HTTP route caller, for PROJECT/SESSION identity
   * get/set/delete forwarded to the daemon (the daemon is the sole content
   * owner for those scopes; this is the only way to reach it, never HTTP).
   */
  private readonly sessionIdentityRequests = new DaemonRequestTracker();

  /**
   * `/api/agent-skills` and `/api/agent-mcp` callers awaiting the daemon's
   * reply: owner-only reads and changes of the machine's agent configuration.
   */
  private readonly machineConfigRequests = new DaemonRequestTracker();
  private readonly cloudDocSummaryAckRequests = new DaemonRequestTracker();

  private readonly pendingTcpTunnelRegistrations = new Set<PendingTcpTunnelRegistration>();
  private readonly tcpTunnelSessions = new Set<TcpTunnelSessionState>();
  private readonly tcpTunnelStreams = new Map<number, TcpTunnelStreamState>();
  private pendingDaemonAbortTimer: ReturnType<typeof setTimeout> | null = null;
  private nextTcpTunnelStreamId = 1;
  private tcpTunnelLimitsOverride: Partial<TcpTunnelRuntimeLimits> | null = null;

  /**
   * Per-session subscription reference counts derived from browser sockets.
   * totalRefs tracks active browser subscribers; rawRefs tracks raw-enabled subscribers.
   */
  private daemonSessionRefs = new Map<string, { totalRefs: number; rawRefs: number }>();

  /**
   * browser socket → session name → monotonically increasing intent revision.
   * Used to ignore stale async subscribe callbacks when a later subscribe/unsubscribe wins.
   */
  private terminalSubscriptionRevisions = new Map<WebSocket, Map<string, number>>();
  /** In-flight async ownership/addBrowserSessionSubscription promises keyed by (ws, session). */
  private pendingTerminalSubscribes = new Map<WebSocket, Map<string, Promise<void>>>();

  /**
   * Per-(session, browser) forwarding queues.
   * Used for both terminal_update (snapshot JSON) and binary raw frames.
   * session → browser → queue
   */
  private terminalQueues = new Map<string, Map<WebSocket, TerminalForwardQueue>>();
  /** Pending unicast terminal.raw_replay requests mapped by bridge-allocated requestId. */
  private pendingTerminalReplayRequests = new Map<string, {
    socket: WebSocket;
    sessionName: string;
    clientRequestId?: string;
    timer: ReturnType<typeof setTimeout>;
  }>();

  // ── Command ack reliability (see shared/ack-protocol.ts) ────────────────
  /** commandId → inflight state; sticky-pod makes this authoritative per daemon. */
  private inflightCommands = new Map<string, InflightCommand>();
  /** LRU-ish dedup for replayed acks from daemon outbox flushes. */
  private seenCommandAcks = new Map<string, number>();
  /** Set while the daemon WS is closed but we're still inside the grace window. */
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  /** True iff we have broadcast `daemon.offline` for the current outage (resets on online). */
  private daemonOfflineAnnounced = false;
  /** Periodic GC for inflightCommands + seenCommandAcks. */
  private ackHousekeepingTimer: ReturnType<typeof setInterval> | null = null;

  private constructor(private serverId: string) {
    this.controlledBrowserReads = new ControlledBrowserReadGate(serverId, () => this.db, (socket) => {
      this.cleanupBrowserSocket(socket);
      try { socket.close(1008, 'controlled_read_revoked'); } catch { /* already closed */ }
    }, () => machineGroupInvalidationReady(this.db), () => this.db
      ? machineGroupInvalidationRevision(this.db) : Promise.reject(new Error('controlled_read_authority_unavailable')));
    setRemoteDesktopPendingRouteCancellationDispatcher(
      (command) => WsBridge.dispatchRemoteDesktopPendingRouteCancellation(command),
    );
    // Start periodic cleanup sweep (shared across all bridge instances)
    if (!cleanupSweepHandle) {
      cleanupSweepHandle = setInterval(() => {
        for (const bridge of WsBridge.instances.values()) {
          bridge.sweepStaleTunnels();
        }
      }, 60_000);
      // Don't keep the process alive just for cleanup
      cleanupSweepHandle.unref?.();
    }
  }

  private static shareSweepBridges = new Set<WsBridge>();

  private hasActiveShareSweepState(): boolean {
    return this.browserShareStates.size > 0 || this.controlledTargetBrowserSockets.size > 0;
  }

  private syncShareSweepRegistration(): void {
    if (this.hasActiveShareSweepState() && !this.disposed) {
      WsBridge.shareSweepBridges.add(this);
      WsBridge.ensureShareExpirySweepTimer();
    } else {
      WsBridge.shareSweepBridges.delete(this);
      if (WsBridge.shareSweepBridges.size === 0) {
        WsBridge.stopShareExpirySweepTimer();
      }
    }
  }

  private static ensureShareExpirySweepTimer(): void {
    if (shareExpirySweepHandle || WsBridge.shareSweepBridges.size === 0) return;
    shareExpirySweepHandle = setInterval(() => {
      if (WsBridge.shareSweepBridges.size === 0) {
        WsBridge.stopShareExpirySweepTimer();
        return;
      }
      for (const bridge of [...WsBridge.shareSweepBridges]) {
        if (!bridge.hasActiveShareSweepState() || bridge.disposed) {
          WsBridge.shareSweepBridges.delete(bridge);
          continue;
        }
        void bridge.sweepShareSockets().catch((err) =>
          logger.warn({ err, serverId: bridge.serverId }, 'Share expiry sweep failed'),
        );
      }
      if (WsBridge.shareSweepBridges.size === 0) {
        WsBridge.stopShareExpirySweepTimer();
      }
    }, SHARE_EXPIRY_SWEEP_INTERVAL_MS);
    shareExpirySweepHandle.unref?.();
  }

  private static stopShareExpirySweepTimer(): void {
    if (shareExpirySweepHandle) {
      clearInterval(shareExpirySweepHandle);
      shareExpirySweepHandle = null;
    }
  }

  private static syncShareExpirySweepTimer(): void {
    for (const bridge of [...WsBridge.shareSweepBridges]) {
      if (!bridge.hasActiveShareSweepState() || bridge.disposed) {
        WsBridge.shareSweepBridges.delete(bridge);
      }
    }
    if (WsBridge.shareSweepBridges.size > 0) {
      WsBridge.ensureShareExpirySweepTimer();
    } else {
      WsBridge.stopShareExpirySweepTimer();
    }
  }

  static get(serverId: string): WsBridge {
    let bridge = WsBridge.instances.get(serverId);
    if (!bridge) {
      bridge = new WsBridge(serverId);
      WsBridge.instances.set(serverId, bridge);
    }
    return bridge;
  }

  /** Read an already-created bridge without manufacturing per-pod state. */
  static find(serverId: string): WsBridge | undefined {
    return WsBridge.instances.get(serverId);
  }

  static {
    defaultPortForwardRouter.configure({
      lookupBridge: (serverId) => WsBridge.find(serverId),
    });
  }

  /** Update cached server display name when renamed via HTTP API. */
  setServerName(name: string): void {
    const trimmed = name.trim();
    this.serverName = trimmed || null;
  }

  getDaemonVersion(): string | null {
    return this.daemonVersion;
  }

  isControlledNodeTransitionVersionConfirmed(): boolean {
    const currentVersion = WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion);
    return this.daemonWs !== null
      && this.authenticated
      && this.controlledNodeTransitionConfirmedSync !== null
      && this.controlledNodeTransitionConfirmedSync.generation === this.daemonGeneration
      && this.controlledNodeTransitionConfirmedSync.version === currentVersion;
  }

  isControlledNodeTransitionVersionUnproven(): boolean {
    return this.controlledNodeTransitionVersionSyncUnproven;
  }

  isControlledNodeTransitionDbWritePending(): boolean {
    return this.controlledNodeTransitionDbWritePendingGeneration !== null
      && this.controlledNodeTransitionDbWritePendingGeneration === this.daemonGeneration;
  }

  getControlledNodeUpgradeStatus(): {
    status: ControlledNodeUpgradeStatus;
    targetVersion?: string;
    reason?: string;
  } {
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !this.controlledNodeArtifactAvailable) {
      return { status: CONTROLLED_NODE_UPGRADE_STATUS.CURRENT };
    }
    return {
      status: this.autoUpgradeStatus,
      ...(this.autoUpgradeTargetVersion ? { targetVersion: this.autoUpgradeTargetVersion } : {}),
      ...(this.autoUpgradeReason ? { reason: this.autoUpgradeReason } : {}),
    };
  }

  /**
   * Apply verified artifact availability for a controlled node and immediately
   * clear any stale failed/deferred/available upgrade state if the running
   * server image intentionally omits that platform's executable bundle.
   */
  syncControlledNodeArtifactAvailability(availability: ControlledNodeResolvedUpgradeArtifactAvailability): void {
    this.controlledNodeArtifactAvailable = availability.available;
    this.controlledNodeArtifactUnavailableReason = availability.available
      ? null
      : (availability.reason ?? 'executable_not_built');
    this.controlledNodeArtifactTargetVersion = availability.available
      ? (availability.targetVersion ?? null)
      : null;
    this.controlledNodeBridgedToEdge = availability.available && Boolean(availability.bridgedToEdge);
    if (!availability.available && this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      this.clearControlledNodeUnavailableUpgradeState();
      return;
    }
    if (availability.available && availability.targetVersion && this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      const pending = this.daemonUpgradeCoordinator.snapshot();
      if (pending && pending.targetVersion !== availability.targetVersion) {
        this.daemonUpgradeCoordinator.clear();
        this.resetAutoUpgradeAttempts(availability.targetVersion);
      }
    }
  }

  private clearControlledNodeUnavailableUpgradeState(): void {
    this.daemonUpgradeCoordinator.clear();
    this.resetAutoUpgradeAttempts(null);
    if (
      this.autoUpgradeStatus !== CONTROLLED_NODE_UPGRADE_STATUS.CURRENT
      || this.autoUpgradeTargetVersion !== null
      || this.autoUpgradeReason !== null
    ) {
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.CURRENT, null, null);
    }
  }

  getControlledNodeWorkerRefreshStatus(): ControlledNodeWorkerRefreshStatusMessage | null {
    return this.controlledNodeWorkerRefreshStatus;
  }

  private setControlledNodeWorkerRefreshStatus(status: ControlledNodeWorkerRefreshStatusMessage): void {
    this.controlledNodeWorkerRefreshStatus = status;
    const db = this.db;
    if (!db) {
      this.broadcastToBrowsers(JSON.stringify(status));
      return;
    }
    this.controlledNodeWorkerRefreshPersistence = this.controlledNodeWorkerRefreshPersistence
      .catch(() => {})
      .then(() => db.execute(
        `UPDATE servers
            SET controlled_worker_refresh_attempt_id = $1,
                controlled_worker_refresh_phase = $2,
                controlled_worker_refresh_installed_version = $3,
                controlled_worker_refresh_target_version = $4,
                controlled_worker_refresh_artifact_sha256 = $5,
                controlled_worker_refresh_reason = $6,
                controlled_worker_refresh_recorded_at = $7
          WHERE id = $8 AND node_role = $9 AND revoked_at IS NULL`,
        [
          status.attemptId,
          status.phase,
          status.installedVersion ?? null,
          status.targetVersion ?? null,
          status.artifactSha256 ?? null,
          status.reason ?? null,
          status.recordedAt,
          this.serverId,
          NODE_ROLE.CONTROLLED,
        ],
      ))
      .then(() => undefined)
      .catch((error) => logger.warn({ error, serverId: this.serverId }, 'Controlled worker refresh status persistence failed'));
    this.broadcastToBrowsers(JSON.stringify(status));
  }

  private setAutoUpgradeState(
    status: ControlledNodeUpgradeStatus,
    targetVersion: string | null = this.autoUpgradeTargetVersion,
    reason: string | null = null,
  ): void {
    this.autoUpgradeStatus = status;
    this.autoUpgradeTargetVersion = targetVersion;
    this.autoUpgradeReason = reason;
    // Discovery is served by any API pod, so persist the bounded state rather
    // than exposing a process-local WS snapshot as the authority. A stale or
    // unavailable DB must never block the live daemon transition.
    if (this.db && this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      const db = this.db;
      this.autoUpgradePersistence = this.autoUpgradePersistence
        .catch(() => {})
        .then(() => db.execute(
          `UPDATE servers
              SET controlled_upgrade_status = $1,
                  controlled_upgrade_target_version = $2,
                  controlled_upgrade_reason = $3
            WHERE id = $4 AND node_role = $5 AND revoked_at IS NULL`,
          [status, targetVersion, reason, this.serverId, NODE_ROLE.CONTROLLED],
        ))
        .then(() => undefined)
        .catch((error) => logger.warn({ error, serverId: this.serverId }, 'Controlled upgrade state persistence failed'));
    }
  }

  static getAll(): Map<string, WsBridge> {
    return WsBridge.instances;
  }

  static getEarliestConnectedDaemonAt(): number | null {
    let earliest: number | null = null;
    for (const bridge of WsBridge.getAll().values()) {
      if (!bridge.authenticated || !bridge.daemonWs) continue;
      if (bridge.daemonNodeRole !== NODE_ROLE.FULL) continue;
      const connectedAt = bridge.daemonAuthenticatedAt;
      if (connectedAt > 0 && (earliest === null || connectedAt < earliest)) {
        earliest = connectedAt;
      }
    }
    return earliest;
  }

  private static liveActivityProviderRegistered = false;

  static ensureLiveActivityBridgeProvider(): void {
    if (WsBridge.liveActivityProviderRegistered) return;
    WsBridge.liveActivityProviderRegistered = true;
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: (_userId, allowedServerIds) => {
        const snapshots: BridgeLiveActivityServerSnapshot[] = [];
        for (const bridge of WsBridge.getAll().values()) {
          if (!bridge.isAuthenticated) continue;
          const snap = bridge.getLiveActivitySessionsSnapshot();
          if (!allowedServerIds.has(snap.serverId)) continue;
          snapshots.push(snap);
        }
        return snapshots;
      },
      hasActiveMobileSocketForUser: (userId) => WsBridge.hasActiveMobileSocketForUser(userId),
    });
  }

  static hasActiveMobileSocketForUser(userId: string): boolean {
    for (const bridge of WsBridge.getAll().values()) {
      if (bridge.getUserPushSocketPresence(userId).hasMobileSocket) return true;
    }
    return false;
  }

  timelineQueueStatsForTests(ws: WebSocket): { bytes: number; pending: number; pendingGaps: number } {
    return this.timelineQueues.get(ws)?.statsForTests() ?? { bytes: 0, pending: 0, pendingGaps: 0 };
  }

  static setRemoteDesktopReconnectRevalidator(
    revalidator: ((
      serverId: string,
      preserveRoutes?: readonly RemoteDesktopPreservedRouteRef[],
    ) => Promise<void>) | null,
  ): void {
    WsBridge.remoteDesktopReconnectRevalidator = revalidator;
  }

  private static collabBridgeHandlers: {
    drainPending: (db: Database, serverId: string, generation: number) => Promise<number>;
    ackMessage: (db: Database, messageId: string, toServerId: string) => Promise<unknown>;
  } | null = null;

  static setCollabBridgeHandlers(handlers: {
    drainPending: (db: Database, serverId: string, generation: number) => Promise<number>;
    ackMessage: (db: Database, messageId: string, toServerId: string) => Promise<unknown>;
  } | null): void {
    WsBridge.collabBridgeHandlers = handlers;
  }

  /** Deliver one durable privacy command only through the currently
   * authenticated, generation-bound daemon channel. It is never queued or
   * replayed onto a replacement generation. */
  static dispatchRemoteDesktopManagementPrivacy(
    command: RemoteDesktopManagementPrivacyCommand,
  ): boolean {
    const bridge = WsBridge.instances.get(command.executionServerId);
    return bridge?.trySendRemoteDesktopManagementPrivacy(
      command.message,
      command.daemonGeneration,
    ) ?? false;
  }

  static async notifyRemoteDesktopLocalPasswordStateChanged(
    db: Database,
    hostId: string,
  ): Promise<void> {
    if (!hostId) return;
    const rows = await db.query<{ server_id: string }>(
      'SELECT server_id FROM remote_desktop_host_endpoints WHERE host_id = $1 AND endpoint_role = $2',
      [hostId, HOST_ENDPOINT_ROLE.CONTROLLED],
    ).catch(() => [] as Array<{ server_id: string }>);
    await Promise.all(rows.map(async (row) => {
      const bridge = WsBridge.instances.get(row.server_id);
      if (!bridge
        || bridge.daemonNodeRole !== NODE_ROLE.CONTROLLED
        || !bridge.authenticated
        || !bridge.daemonWs
        || bridge.daemonGeneration <= 0) {
        return;
      }
      await bridge.pushRemoteDesktopLocalPasswordState(
        db,
        bridge.daemonWs,
        bridge.daemonGeneration,
        hostId,
      );
    }));
  }

  /**
   * Production adapter for one-use signed-shell launch contexts. Resolution
   * and delivery both re-check the same live, authenticated controlled-node
   * generation and never queue onto a replacement connection.
   */
  static remoteDesktopShellLaunchContextDispatcher(): RemoteDesktopShellLaunchContextDispatcher {
    return {
      currentControlledEndpoint: async (input) => {
        let selected: RemoteDesktopShellEndpointAuthority | null = null;
        for (const bridge of WsBridge.instances.values()) {
          const candidate = await bridge.currentRemoteDesktopShellEndpoint(input);
          if (!candidate) continue;
          // More than one live controlled endpoint for one canonical host is
          // ambiguous presentation identity, not a reason to pick the first.
          if (selected) return null;
          selected = candidate;
        }
        return selected;
      },
      dispatch: async (input) => {
        const bridge = WsBridge.instances.get(input.executionServerId);
        return bridge?.trySendRemoteDesktopShellLaunchContext(
          input.ownerUserId,
          input.hostId,
          input.context,
          input.endpointGeneration,
        ) ?? false;
      },
    };
  }

  static dispatchRemoteDesktopPendingRouteCancellation(
    command: RemoteDesktopPendingRouteCancellationCommand,
  ): boolean {
    const bridge = WsBridge.instances.get(command.executionServerId);
    if (!bridge) return false;
    bridge.remoteDesktopRouter.cancelPendingRoutes(command.hostId, command.routes);
    return true;
  }

  /** Resolve only an already-created bridge on this pod. Merely observing an
   * outbox row must never instantiate a fake owner. */
  static remoteDesktopGuestOutboxTarget(
    serverId: string,
  ): RemoteDesktopGuestOutboxExecutionTarget | null {
    const bridge = WsBridge.instances.get(serverId);
    if (!bridge) return null;
    return {
      isAvailable: () => bridge.isRemoteDesktopGuestOutboxTargetAvailable(),
      apply: (event, routeId, routeGeneration, authority) => (
        bridge.applyRemoteDesktopGuestOutboxEffect(event, routeId, routeGeneration, authority)
      ),
    };
  }

  /** Immediate same-process fan-out; heartbeat revision checks cover other pods. */
  static async broadcastCapabilitySync(
    ownerUserId: string,
    db: Database,
    afterRevision: number,
  ): Promise<number> {
    const record = await getCapabilitySyncSnapshot(db, {
      ownerUserId,
      maxItems: CAPABILITY_LIMITS.LIST_MAX,
      afterRevision,
    });
    let delivered = 0;
    for (const bridge of WsBridge.instances.values()) {
      if (!bridge.canAcceptCapabilityOperation(ownerUserId)
        || !bridge.daemonWs
        || !bridge.capabilitySyncInitialized) continue;
      try {
        const keys = bridge.capabilityAuthorizationSigner ? [bridge.capabilityAuthorizationSigner.key] : [];
        bridge.daemonWs.send(JSON.stringify(toCapabilitySyncSnapshot(
          record,
          CAPABILITY_SYNC_MSG.DELTA,
          keys,
        )));
        const authority = await getCapabilityAuthorityRecordSet(db, {
          ownerUserId,
          serverId: bridge.serverId,
        });
        bridge.daemonWs.send(JSON.stringify(toCapabilitySyncAuthorityFrame(authority, keys)));
        bridge.lastCapabilityRevisionSent = record.revision;
        bridge.lastCapabilityHeartbeatRefreshAt = Date.now();
        delivered += 1;
      } catch (error) {
        logger.warn({ error, serverId: bridge.serverId }, 'Capability sync fan-out failed');
      }
    }
    return delivered;
  }

  static async dispatchPendingCapabilityAuthorization(
    ownerUserId: string,
    db: Database,
    operationId: string,
  ): Promise<boolean> {
    const pending = await getPendingCapabilityAuthorization(db, { ownerUserId, operationId });
    if (!pending) return false;
    const bridge = WsBridge.instances.get(pending.targetServerId);
    if (!bridge?.canAcceptCapabilityOperation(ownerUserId)
      || !bridge.daemonWs
      || !bridge.capabilityAuthorizationSigner) return false;
    try {
      bridge.daemonWs.send(JSON.stringify(toCapabilityOperationAuthorizeFrame(
        pending,
        [bridge.capabilityAuthorizationSigner.key],
      )));
      bridge.activeCapabilityOperations.add(pending.operationId);
      return true;
    } catch (error) {
      logger.warn({ error, serverId: pending.targetServerId, operationId }, 'Capability authorization dispatch failed');
      return false;
    }
  }

  /**
   * True only for the authenticated same-account FULL daemon currently bound
   * to this bridge. HTTP capability intake uses this before creating durable
   * queued work so an offline/wrong-account/controlled target fails fast.
   */
  canAcceptCapabilityOperation(ownerUserId: string): boolean {
    return this.authenticated
      && this.daemonNodeRole === NODE_ROLE.FULL
      && this.daemonOwnerUserId === ownerUserId
      && this.daemonWs?.readyState === WebSocket.OPEN;
  }

  /** Operation install frames are live-generation control messages, never replayed. */
  dispatchCapabilityInstall(ownerUserId: string, frame: CapabilityOperationInstallFrame): boolean {
    if (!this.canAcceptCapabilityOperation(ownerUserId) || !this.daemonWs) return false;
    try {
      this.daemonWs.send(JSON.stringify(frame));
      this.activeCapabilityOperations.add(frame.operationId);
      return true;
    } catch (error) {
      logger.warn({ error, serverId: this.serverId }, 'Capability install dispatch failed');
      return false;
    }
  }

  /** Browser confirmation is delivered live to the same owner daemon only. */
  dispatchCapabilityConfirmation(ownerUserId: string, frame: CapabilityOperationConfirmFrame): boolean {
    if (!this.canAcceptCapabilityOperation(ownerUserId) || !this.daemonWs) return false;
    try {
      this.daemonWs.send(JSON.stringify(frame));
      if (frame.decision === 'install') this.activeCapabilityOperations.add(frame.operationId);
      else this.activeCapabilityOperations.delete(frame.operationId);
      return true;
    } catch (error) {
      logger.warn({ error, serverId: this.serverId }, 'Capability confirmation dispatch failed');
      return false;
    }
  }

  /** Owner cancellation is authoritative server-side; delivery only cleans up live work. */
  dispatchCapabilityCancellation(ownerUserId: string, frame: CapabilityOperationCancelFrame): boolean {
    if (!this.canAcceptCapabilityOperation(ownerUserId) || !this.daemonWs) return false;
    try {
      this.daemonWs.send(JSON.stringify(frame));
      this.activeCapabilityOperations.delete(frame.operationId);
      return true;
    } catch (error) {
      logger.warn({ error, serverId: this.serverId }, 'Capability cancellation dispatch failed');
      return false;
    }
  }

  /** Local authority mutates only after the exact daemon reports durable success. */
  dispatchCapabilityManage(
    ownerUserId: string,
    frame: CapabilityOperationManageFrame,
    timeoutMs = 10_000,
  ): Promise<CapabilityOperationManageResultFrame | null> {
    if (!this.canAcceptCapabilityOperation(ownerUserId) || !this.daemonWs) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingCapabilityManage.get(frame.requestId);
        if (!pending) return;
        this.pendingCapabilityManage.delete(frame.requestId);
        pending.resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.pendingCapabilityManage.set(frame.requestId, { ownerUserId, frame, resolve, timer });
      try {
        this.daemonWs!.send(JSON.stringify(frame));
      } catch (error) {
        clearTimeout(timer);
        this.pendingCapabilityManage.delete(frame.requestId);
        logger.warn({ error, serverId: this.serverId, requestId: frame.requestId }, 'Capability manage dispatch failed');
        resolve(null);
      }
    });
  }

  private rejectPendingCapabilityManage(): void {
    for (const [requestId, pending] of this.pendingCapabilityManage) {
      clearTimeout(pending.timer);
      this.pendingCapabilityManage.delete(requestId);
      pending.resolve(null);
    }
  }

  private failDisconnectedCapabilityOperations(db: Database, ownerUserId: string): void {
    this.rejectPendingCapabilityManage();
    void failCapabilityOperationsForDisconnectedServer(db, {
      ownerUserId,
      serverId: this.serverId,
    }).then((operations) => {
      for (const operation of operations) {
        this.broadcastToBrowsers(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.PROGRESS,
          operationId: operation.id,
          revision: operation.revision,
          state: operation.state,
          errorCode: operation.errorCode,
        }));
      }
    }).catch((error: unknown) => {
      logger.warn({ error, serverId: this.serverId }, 'Failed to terminate disconnected capability operations');
    });
  }

  private async sendCapabilitySnapshot(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
    afterRevision?: number,
  ): Promise<void> {
    const ownerUserId = this.daemonOwnerUserId;
    if (!ownerUserId || !this.canAcceptCapabilityOperation(ownerUserId)) return;
    await this.expirePreActivationCapabilityOperations(
      db,
      socket,
      expectedGeneration,
      ownerUserId,
    );
    const record = await getCapabilitySyncSnapshot(db, {
      ownerUserId,
      maxItems: CAPABILITY_LIMITS.LIST_MAX,
      afterRevision,
    });
    if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
    socket.send(JSON.stringify(toCapabilitySyncSnapshot(
      record,
      afterRevision === undefined ? CAPABILITY_SYNC_MSG.SNAPSHOT : CAPABILITY_SYNC_MSG.DELTA,
      this.capabilityAuthorizationSigner ? [this.capabilityAuthorizationSigner.key] : [],
    )));
    const authority = await getCapabilityAuthorityRecordSet(db, {
      ownerUserId,
      serverId: this.serverId,
    });
    if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
    socket.send(JSON.stringify(toCapabilitySyncAuthorityFrame(
      authority,
      this.capabilityAuthorizationSigner ? [this.capabilityAuthorizationSigner.key] : [],
    )));
    this.lastCapabilityRevisionSent = record.revision;
    this.capabilitySyncInitialized = true;
    this.lastCapabilityHeartbeatRefreshAt = Date.now();
    await this.replayPendingCapabilityBlobUploads(db, socket, expectedGeneration, ownerUserId);
    await this.replayPendingCapabilityAuthorizations(db, socket, expectedGeneration, ownerUserId);
    await this.replayLocalCapabilityManageRequests(db, socket, expectedGeneration, ownerUserId);
  }

  private async refreshCapabilitySyncOnHeartbeat(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
  ): Promise<void> {
    const ownerUserId = this.daemonOwnerUserId;
    if (!ownerUserId
      || !this.capabilitySyncInitialized
      || !this.canAcceptCapabilityOperation(ownerUserId)) return;
    const hasPendingWork = this.activeCapabilityOperations.size > 0 || this.pendingCapabilityManage.size > 0;
    const now = Date.now();
    if (!hasPendingWork
      && (now - this.lastCapabilityHeartbeatRefreshAt) < CAPABILITY_HEARTBEAT_FALLBACK_INTERVAL_MS) {
      return;
    }
    const prevRefreshAt = this.lastCapabilityHeartbeatRefreshAt;
    this.lastCapabilityHeartbeatRefreshAt = now;
    try {
      await this.expirePreActivationCapabilityOperations(
        db,
        socket,
        expectedGeneration,
        ownerUserId,
      );
      const expired = await expireCapabilityPendingActivations(db, {
        ownerUserId,
        targetServerId: this.serverId,
      });
      for (const entry of expired) {
        this.activeCapabilityOperations.delete(entry.operation.id);
        this.broadcastToBrowsers(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.PROGRESS,
          operationId: entry.operation.id,
          revision: entry.operation.revision,
          state: entry.operation.state,
          errorCode: entry.operation.errorCode,
        }));
        if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.COMMIT_ABORT,
            operationId: entry.operation.id,
            capabilityId: entry.capabilityId,
            versionId: entry.versionId,
            bindingId: entry.bindingId,
            authorityRevision: entry.authorityRevision,
            errorCode: CAPABILITY_ERROR.RUNTIME_PENDING,
          } satisfies CapabilityOperationCommitAbortFrame));
        }
      }
      const record = await getCapabilitySyncSnapshot(db, {
        ownerUserId,
        maxItems: CAPABILITY_LIMITS.LIST_MAX,
        afterRevision: this.lastCapabilityRevisionSent,
      });
      if (record.revision <= this.lastCapabilityRevisionSent
        || this.daemonWs !== socket
        || this.daemonGeneration !== expectedGeneration) return;
      socket.send(JSON.stringify(toCapabilitySyncSnapshot(
        record,
        CAPABILITY_SYNC_MSG.DELTA,
        this.capabilityAuthorizationSigner ? [this.capabilityAuthorizationSigner.key] : [],
      )));
      const authority = await getCapabilityAuthorityRecordSet(db, {
        ownerUserId,
        serverId: this.serverId,
      });
      if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
      socket.send(JSON.stringify(toCapabilitySyncAuthorityFrame(
        authority,
        this.capabilityAuthorizationSigner ? [this.capabilityAuthorizationSigner.key] : [],
      )));
      this.lastCapabilityRevisionSent = record.revision;
    } catch (error) {
      if (this.lastCapabilityHeartbeatRefreshAt === now) {
        this.lastCapabilityHeartbeatRefreshAt = prevRefreshAt;
      }
      throw error;
    }
  }

  private async expirePreActivationCapabilityOperations(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
    ownerUserId: string,
  ): Promise<void> {
    // A few non-capability bridge embedders intentionally expose a read-only
    // Database-shaped test seam. Expiry requires a real transactional store;
    // skipping it there keeps the snapshot itself available.
    if (typeof db.transaction !== 'function') return;
    const expired = await expireCapabilityPreActivationOperations(db, {
      ownerUserId,
      serverId: this.serverId,
    });
    for (const operation of expired) {
      this.activeCapabilityOperations.delete(operation.id);
      this.broadcastToBrowsers(JSON.stringify({
        type: CAPABILITY_OPERATION_MSG.PROGRESS,
        operationId: operation.id,
        revision: operation.revision,
        state: operation.state,
        errorCode: operation.errorCode,
      }));
      if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.CANCEL,
          operationId: operation.id,
          expectedRevision: operation.revision,
        } satisfies CapabilityOperationCancelFrame));
      }
    }
  }

  private async replayPendingCapabilityAuthorizations(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
    ownerUserId: string,
  ): Promise<void> {
    if (!this.capabilityAuthorizationSigner) return;
    const expired = await expireCapabilityPendingActivations(db, {
      ownerUserId,
      targetServerId: this.serverId,
    });
    for (const entry of expired) {
      const { operation } = entry;
      this.activeCapabilityOperations.delete(operation.id);
      this.broadcastToBrowsers(JSON.stringify({
        type: CAPABILITY_OPERATION_MSG.PROGRESS,
        operationId: operation.id,
        revision: operation.revision,
        state: operation.state,
        errorCode: operation.errorCode,
      }));
      if (entry.targetServerId === this.serverId
        && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.COMMIT_ABORT,
          operationId: operation.id,
          capabilityId: entry.capabilityId,
          versionId: entry.versionId,
          bindingId: entry.bindingId,
          authorityRevision: entry.authorityRevision,
          errorCode: CAPABILITY_ERROR.RUNTIME_PENDING,
        } satisfies CapabilityOperationCommitAbortFrame));
      }
    }
    const pending = await listPendingCapabilityAuthorizations(db, {
      ownerUserId,
      serverId: this.serverId,
    });
    for (const entry of pending) {
      if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
      this.activeCapabilityOperations.add(entry.operationId);
      socket.send(JSON.stringify(toCapabilityOperationAuthorizeFrame(
        entry,
        [this.capabilityAuthorizationSigner.key],
      )));
    }
  }

  private async replayPendingCapabilityBlobUploads(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
    ownerUserId: string,
  ): Promise<void> {
    if (!this.capabilityBlobSigningKey) return;
    const pending = await listPendingCapabilityBlobUploads(db, {
      ownerUserId,
      serverId: this.serverId,
    });
    for (const entry of pending) {
      if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
      this.activeCapabilityOperations.add(entry.operationId);
      const access = await issueCapabilityBlobAccess(db, {
        ownerUserId,
        serverId: this.serverId,
        capabilityId: entry.capabilityId,
        versionId: entry.versionId,
        action: CAPABILITY_BLOB_ACTION.UPLOAD,
        signingKey: this.capabilityBlobSigningKey,
      });
      if (access) socket.send(JSON.stringify({
        type: CAPABILITY_SYNC_MSG.BLOB_CAPABILITY,
        operationId: entry.operationId,
        expectedRevision: entry.expectedRevision,
        access,
      }));
    }
  }

  private async replayLocalCapabilityManageRequests(
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
    ownerUserId: string,
  ): Promise<void> {
    const requests = await listReplayableLocalCapabilityManageRequests(db, {
      ownerUserId,
      serverId: this.serverId,
    });
    for (const request of requests) {
      if (this.daemonWs !== socket || this.daemonGeneration !== expectedGeneration) return;
      if (request.phase === 'committed') {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.MANAGE_ACK,
          requestId: request.requestId,
          capabilityId: request.itemId,
          bindingId: request.bindingId,
          authorityRevision: request.authorityRevision,
        } satisfies CapabilityOperationManageAckFrame));
        continue;
      }
      if (request.phase === 'aborted') {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.MANAGE_ACK,
          requestId: request.requestId,
          capabilityId: request.itemId,
          bindingId: request.bindingId,
          authorityRevision: request.authorityRevision,
        } satisfies CapabilityOperationManageAckFrame));
        continue;
      }
      const phase = request.phase === 'prepare_sent'
        ? CAPABILITY_MANAGE_PHASE.PREPARE
        : CAPABILITY_MANAGE_PHASE.COMMIT;
      socket.send(JSON.stringify(toCapabilityManageJournalFrame(request, phase)));
    }
  }

  private async handleCapabilityDaemonMessage(
    msg: Record<string, unknown>,
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
  ): Promise<boolean> {
    const ownerUserId = this.daemonOwnerUserId;
    if (!ownerUserId || !this.canAcceptCapabilityOperation(ownerUserId)) return false;

    if (msg.type === CAPABILITY_SYNC_MSG.REQUEST) {
      const afterRevision = msg.afterRevision === undefined
        ? undefined
        : Number.isSafeInteger(msg.afterRevision) && (msg.afterRevision as number) >= 0
          ? msg.afterRevision as number
          : null;
      if (afterRevision === null) return true;
      await this.sendCapabilitySnapshot(db, socket, expectedGeneration, afterRevision);
      return true;
    }

    if (msg.type === CAPABILITY_SYNC_MSG.READINESS) {
      const capabilityId = capabilityOpaqueId(msg.capabilityId);
      const revision = Number.isSafeInteger(msg.revision) && (msg.revision as number) >= 0
        ? msg.revision as number
        : null;
      const readiness = Object.values(CAPABILITY_READINESS).find((candidate) => candidate === msg.readiness);
      const reasons = capabilityStringList(msg.reasons, CAPABILITY_LIMITS.FINDINGS);
      if (!capabilityId || revision === null || !readiness || !reasons) return true;
      const result = await acknowledgeCapabilityReadiness(db, {
        ownerUserId,
        itemId: capabilityId,
        serverId: this.serverId,
        state: readiness,
        reasonCode: reasons[0] ?? null,
        accountRevision: revision,
        manifestDigest: msg.manifestDigest === undefined ? null : capabilityDigest(msg.manifestDigest),
      });
      if (result && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
        socket.send(JSON.stringify({
          type: CAPABILITY_SYNC_MSG.ACK,
          revision,
          digest: sha256Hex(JSON.stringify({ capabilityId, readiness, revision })),
        }));
      }
      return true;
    }

    if (msg.type === CAPABILITY_OPERATION_MSG.MANAGE_RESULT) {
      const frame = msg as unknown as CapabilityOperationManageResultFrame;
      const requestId = capabilityOpaqueId(frame.requestId);
      const capabilityId = capabilityOpaqueId(frame.capabilityId);
      const bindingId = capabilityOpaqueId(frame.bindingId);
      const expectedRevision = Number.isSafeInteger(frame.expectedRevision) && frame.expectedRevision >= 1
        ? frame.expectedRevision
        : null;
      const authorityRevision = Number.isSafeInteger(frame.authorityRevision) && frame.authorityRevision >= 1
        ? frame.authorityRevision
        : null;
      const resultPhase = Object.values(CAPABILITY_MANAGE_RESULT_PHASE)
        .find((candidate) => candidate === frame.phase);
      const action = Object.values(CAPABILITY_MANAGE_ACTION).find((candidate) => candidate === frame.action);
      if (!requestId || !capabilityId || !bindingId || expectedRevision === null
        || authorityRevision === null || !resultPhase || !action
        || action === CAPABILITY_MANAGE_ACTION.DELETE_CREDENTIALS
        || action === CAPABILITY_MANAGE_ACTION.CANCEL_OPERATION
        || typeof frame.ok !== 'boolean') return true;
      const pending = this.pendingCapabilityManage.get(requestId);
      if (pending && (pending.ownerUserId !== ownerUserId
        || pending.frame.capabilityId !== capabilityId
        || pending.frame.bindingId !== bindingId
        || pending.frame.action !== frame.action
        || pending.frame.expectedRevision !== expectedRevision
        || pending.frame.authorityRevision !== authorityRevision)) return true;
      const journal = await advanceLocalCapabilityManageResult(db, {
        requestId,
        ownerUserId,
        serverId: this.serverId,
        itemId: capabilityId,
        bindingId,
        action,
        expectedRevision,
        authorityRevision,
        resultPhase,
        ok: frame.ok,
        errorCode: frame.errorCode,
      });
      if (!journal) return true;
      if (resultPhase === CAPABILITY_MANAGE_RESULT_PHASE.ABORTED) {
        if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.MANAGE_ACK,
            requestId,
            capabilityId,
            bindingId,
            authorityRevision,
          } satisfies CapabilityOperationManageAckFrame));
        }
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCapabilityManage.delete(requestId);
          pending.resolve(frame);
        }
        return true;
      }
      if (!frame.ok) {
        if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify(toCapabilityManageJournalFrame(journal, CAPABILITY_MANAGE_PHASE.ABORT)));
        }
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCapabilityManage.delete(requestId);
          pending.resolve(frame);
        }
        return true;
      }
      if (resultPhase === CAPABILITY_MANAGE_RESULT_PHASE.PREPARED) {
        const commit = await markLocalCapabilityManageCommitSent(db, {
          requestId,
          ownerUserId,
          serverId: this.serverId,
        });
        if (commit && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify(toCapabilityManageJournalFrame(commit, CAPABILITY_MANAGE_PHASE.COMMIT)));
        }
        return true;
      }
      if (!this.capabilityAuthorizationSigner) return true;
      const committed = await manageCapability(db, {
        ownerUserId,
        itemId: capabilityId,
        expectedRevision,
        action,
        bindingId,
        targetVersionId: journal.targetVersionId,
        scope: CAPABILITY_SCOPE.LOCAL,
        serverId: this.serverId,
        localRequestId: requestId,
        authorizationSigner: this.capabilityAuthorizationSigner,
      });
      if (committed.status !== 'ok') {
        logger.warn({ serverId: this.serverId, requestId, status: committed.status }, 'Capability local manage commit rejected');
        const aborted = await advanceLocalCapabilityManageResult(db, {
          requestId,
          ownerUserId,
          serverId: this.serverId,
          itemId: capabilityId,
          bindingId,
          action,
          expectedRevision,
          authorityRevision,
          resultPhase: CAPABILITY_MANAGE_RESULT_PHASE.ABORTED,
          ok: false,
          errorCode: CAPABILITY_ERROR.CONFLICT,
        });
        if (aborted && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify(toCapabilityManageJournalFrame(aborted, CAPABILITY_MANAGE_PHASE.ABORT)));
        }
        return true;
      }
      if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.MANAGE_ACK,
          requestId,
          capabilityId,
          bindingId,
          authorityRevision,
        } satisfies CapabilityOperationManageAckFrame));
      }
      await WsBridge.broadcastCapabilitySync(
        ownerUserId,
        db,
        Math.max(0, committed.accountRevision - 1),
      );
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingCapabilityManage.delete(requestId);
        pending.resolve(frame);
      }
      return true;
    }

    if (msg.type === CAPABILITY_OPERATION_MSG.PROGRESS) {
      const frame = msg as unknown as CapabilityOperationProgressFrame;
      const operationId = capabilityOpaqueId(frame.operationId);
      const expectedRevision = Number.isSafeInteger(frame.expectedRevision) && frame.expectedRevision >= 1
        ? frame.expectedRevision
        : null;
      const state = isCapabilityInstallState(frame.state) ? frame.state : null;
      const artifactDigest = frame.artifactDigest === undefined ? undefined : capabilityDigest(frame.artifactDigest);
      const auditDigest = frame.auditDigest === undefined ? undefined : capabilityDigest(frame.auditDigest);
      const findings = frame.findings === undefined ? [] : sanitizeCapabilityFindings(frame.findings);
      const auditVerdict = frame.auditVerdict === undefined
        ? undefined
        : Object.values(CAPABILITY_AUDIT_VERDICT).find((candidate) => candidate === frame.auditVerdict);
      const errorCode = frame.errorCode === undefined
        ? undefined
        : Object.values(CAPABILITY_ERROR).find((candidate) => candidate === frame.errorCode);
      const stdioCommand = frame.stdioCommand === undefined
        ? undefined
        : capabilityStringList(frame.stdioCommand, CAPABILITY_LIMITS.PATH_BYTES);
      const tools = frame.tools === undefined
        ? undefined
        : capabilityStringList(frame.tools, CAPABILITY_LIMITS.FINDINGS);
      const permissions = frame.permissions === undefined
        ? undefined
        : capabilityStringList(frame.permissions, CAPABILITY_LIMITS.FINDINGS);
      const updateDiff = frame.updateDiff === undefined
        ? undefined
        : capabilityStringList(frame.updateDiff, CAPABILITY_LIMITS.FINDINGS);
      const allowedProgressFrom: Partial<Record<CapabilityInstallState, CapabilityInstallState[]>> = {
        [CAPABILITY_INSTALL_STATE.ACQUIRING]: [CAPABILITY_INSTALL_STATE.QUEUED],
        [CAPABILITY_INSTALL_STATE.SCANNING]: [CAPABILITY_INSTALL_STATE.ACQUIRING],
        [CAPABILITY_INSTALL_STATE.AUDITING]: [CAPABILITY_INSTALL_STATE.SCANNING],
        // Current daemon versions may run the full local acquisition/scan/audit
        // pipeline and emit only the terminal pre-confirmation frame.
        [CAPABILITY_INSTALL_STATE.AWAITING_CONFIRMATION]: [
          CAPABILITY_INSTALL_STATE.QUEUED,
          CAPABILITY_INSTALL_STATE.AUDITING,
        ],
        [CAPABILITY_INSTALL_STATE.SYNCING]: [CAPABILITY_INSTALL_STATE.INSTALLING],
        [CAPABILITY_INSTALL_STATE.REWORK]: [
          CAPABILITY_INSTALL_STATE.QUEUED,
          CAPABILITY_INSTALL_STATE.SCANNING,
          CAPABILITY_INSTALL_STATE.AUDITING,
        ],
        [CAPABILITY_INSTALL_STATE.FAILED]: [
          CAPABILITY_INSTALL_STATE.QUEUED,
          CAPABILITY_INSTALL_STATE.ACQUIRING,
          CAPABILITY_INSTALL_STATE.SCANNING,
          CAPABILITY_INSTALL_STATE.AUDITING,
          CAPABILITY_INSTALL_STATE.INSTALLING,
          CAPABILITY_INSTALL_STATE.SYNCING,
        ],
      };
      const allowedCurrentStates = state ? allowedProgressFrom[state] : undefined;
      if (!operationId || expectedRevision === null || !state || !allowedCurrentStates || findings === null
        || (frame.artifactDigest !== undefined && !artifactDigest)
        || (frame.auditDigest !== undefined && !auditDigest)
        || (frame.auditVerdict !== undefined && !auditVerdict)
        || (frame.errorCode !== undefined && !errorCode)
        || (frame.stdioCommand !== undefined && !stdioCommand)
        || (frame.tools !== undefined && !tools)
        || (frame.permissions !== undefined && !permissions)
        || (frame.updateDiff !== undefined && !updateDiff)
        || (state === CAPABILITY_INSTALL_STATE.AWAITING_CONFIRMATION
          && (!artifactDigest || !auditDigest || auditVerdict !== CAPABILITY_AUDIT_VERDICT.PASS))) return true;

      const evidence = auditVerdict && artifactDigest && auditDigest
        ? {
          kind: 'audit',
          evidenceDigest: auditDigest,
          artifactDigest,
          policyVersion: 'daemon-isolated-auditor-v1',
          verdict: auditVerdict,
          findings,
        } as const
        : findings.length > 0 && artifactDigest
          ? {
          kind: 'scan',
          evidenceDigest: sha256Hex(JSON.stringify({
            policyVersion: 'daemon-deterministic-scan-v1',
            artifactDigest,
            findings,
          })),
          artifactDigest,
          policyVersion: 'daemon-deterministic-scan-v1',
          verdict: null,
          findings,
          } as const
          : undefined;

      const updated = await advanceCapabilityOperation(db, {
        ownerUserId,
        operationId,
        expectedRevision,
        state,
        artifactDigest,
        auditDigest,
        errorCode,
        allowedCurrentStates,
        evidence,
        requestSummaryPatch: {
          ...(typeof frame.displayName === 'string'
            ? { displayName: frame.displayName.slice(0, CAPABILITY_LIMITS.DISPLAY_NAME_CHARS) }
            : {}),
          ...(frame.hasScripts !== undefined ? { hasScripts: frame.hasScripts === true } : {}),
          ...(frame.hasExecutables !== undefined ? { hasExecutables: frame.hasExecutables === true } : {}),
          ...(stdioCommand ? { stdioCommand } : {}),
          ...(tools ? { tools } : {}),
          ...(permissions ? { permissions } : {}),
          ...(updateDiff ? { updateDiff } : {}),
        },
      });
      if (!updated) {
        // A reviewed candidate is durable on the daemon before this progress
        // frame is sent.  After reconnect it may replay the same exact frame
        // whether or not the first write reached us.  Treat only the precise
        // already-applied awaiting-confirmation transition as idempotent;
        // every other stale revision remains rejected.
        if (state === CAPABILITY_INSTALL_STATE.AWAITING_CONFIRMATION) {
          const current = await getCapabilityOperation(db, { ownerUserId, operationId });
          if (current?.state === CAPABILITY_INSTALL_STATE.AWAITING_CONFIRMATION
            && current.revision === expectedRevision + 1
            && current.artifactDigest === artifactDigest
            && current.auditDigest === auditDigest) {
            this.broadcastToBrowsers(JSON.stringify({ ...frame, revision: current.revision }));
            return true;
          }
        }
        logger.warn({ serverId: this.serverId, operationId, expectedRevision }, 'Dropped stale capability progress');
        return true;
      }
      if (updated.state === CAPABILITY_INSTALL_STATE.INSTALLED
        || updated.state === CAPABILITY_INSTALL_STATE.REWORK
        || updated.state === CAPABILITY_INSTALL_STATE.FAILED
        || updated.state === CAPABILITY_INSTALL_STATE.CANCELLED) {
        this.activeCapabilityOperations.delete(operationId);
      } else {
        this.activeCapabilityOperations.add(operationId);
      }
      this.broadcastToBrowsers(JSON.stringify({ ...frame, revision: updated.revision }));
      return true;
    }

    if (msg.type === CAPABILITY_OPERATION_MSG.ACTIVATE) {
      const frame = msg as unknown as CapabilityOperationActivateFrame;
      const operationId = capabilityOpaqueId(frame.operationId);
      const capabilityId = capabilityOpaqueId(frame.capability?.id);
      const versionId = capabilityOpaqueId(frame.version?.id);
      const bindingId = capabilityOpaqueId(frame.binding?.id);
      const expectedRevision = Number.isSafeInteger(frame.expectedRevision) && frame.expectedRevision >= 1
        ? frame.expectedRevision
        : null;
      const artifactDigest = capabilityDigest(frame.version?.artifactDigest);
      const blobDigest = frame.version?.blobDigest === undefined
        ? undefined
        : capabilityDigest(frame.version.blobDigest);
      const blobByteSize = frame.version?.blobByteSize === undefined
        ? undefined
        : Number.isSafeInteger(frame.version.blobByteSize)
          && frame.version.blobByteSize > 0
          && frame.version.blobByteSize <= CAPABILITY_LIMITS.PACKAGE_BYTES
          ? frame.version.blobByteSize
          : null;
      const auditDigest = capabilityDigest(frame.version?.auditDigest);
      const scope = Object.values(CAPABILITY_SCOPE).find((candidate) => candidate === frame.binding?.scope);
      const sourceKind = Object.values(CAPABILITY_SOURCE_KIND).find((candidate) => candidate === frame.version?.sourceKind);
      const name = typeof frame.capability?.name === 'string'
        && frame.capability.name.trim()
        && frame.capability.name.length <= CAPABILITY_LIMITS.DISPLAY_NAME_CHARS
        ? frame.capability.name.trim()
        : null;
      const providers = capabilityStringList(frame.binding?.providers, CAPABILITY_LIMITS.PROVIDERS);
      const machines = capabilityStringList(frame.binding?.machines, CAPABILITY_LIMITS.MACHINES);
      const tools = capabilityStringList(frame.capability?.tools ?? [], CAPABILITY_LIMITS.FINDINGS);
      const permissions = capabilityStringList(frame.capability?.permissions ?? [], CAPABILITY_LIMITS.FINDINGS);
      const activationFindings = sanitizeCapabilityFindings(frame.capability?.findings ?? []);
      const scopeId = frame.binding?.scopeId === undefined
        ? undefined
        : capabilityOpaqueId(frame.binding.scopeId);
      const normalizedDefinition = frame.capability?.kind === CAPABILITY_KIND.MCP && frame.definition
        ? normalizeCapabilityMcpDefinition({
          kind: CAPABILITY_SOURCE_KIND.MCP_CONFIG,
          mcpConfig: frame.definition as unknown as Record<string, unknown>,
        })
        : null;
      const synchronizedSkill = frame.capability?.kind === CAPABILITY_KIND.SKILL
        && scope !== CAPABILITY_SCOPE.LOCAL;
      if (!operationId || !capabilityId || !versionId || !bindingId || expectedRevision === null
        || !artifactDigest || !auditDigest || !scope || !sourceKind || !name
        || !providers || !machines || !tools || !permissions || !activationFindings
        || (frame.binding?.scopeId !== undefined && !scopeId)
        || frame.version.capabilityId !== capabilityId
        || frame.binding.capabilityId !== capabilityId
        || frame.binding.versionId !== versionId
        || frame.version.auditVerdict !== CAPABILITY_AUDIT_VERDICT.PASS
        || frame.capability.artifactDigest !== artifactDigest
        || frame.capability.kind !== CAPABILITY_KIND.SKILL && frame.capability.kind !== CAPABILITY_KIND.MCP
        || (frame.capability.kind === CAPABILITY_KIND.MCP && !normalizedDefinition)
        || (frame.capability.kind === CAPABILITY_KIND.SKILL && frame.definition !== undefined)
        || (frame.version.blobDigest !== undefined && !blobDigest)
        || (frame.version.blobByteSize !== undefined && blobByteSize === null)
        || (synchronizedSkill && (!blobDigest || blobByteSize === undefined))
        || (!synchronizedSkill && (blobDigest !== undefined || blobByteSize !== undefined))) return true;

      if (!this.capabilityAuthorizationSigner) return true;
      let activationError: unknown = null;
      const activated = await activateCapabilityVersion(db, {
        ownerUserId,
        targetServerId: this.serverId,
        operationId,
        expectedOperationRevision: expectedRevision,
        requestedItemId: capabilityId,
        requestedBindingId: bindingId,
        name,
        kind: frame.capability.kind,
        sourceKind,
        sourceSummary: frame.capability.sourceLabel?.slice(0, CAPABILITY_LIMITS.SOURCE_CHARS) ?? '',
        artifactDigest,
        blobDigest,
        blobByteSize,
        auditDigest,
        manifest: {
          findings: activationFindings,
          scripts: frame.capability.hasScripts ? ['declared'] : [],
          executables: frame.capability.hasExecutables ? ['declared'] : [],
          tools,
        },
        definition: frame.capability.kind === CAPABILITY_KIND.MCP
          ? normalizedDefinition!
          : null,
        permissionSummary: permissions,
        scope,
        projectKey: scope === CAPABILITY_SCOPE.PROJECT ? scopeId ?? null : null,
        sessionKey: scope === CAPABILITY_SCOPE.SESSION ? scopeId ?? null : null,
        serverId: scope === CAPABILITY_SCOPE.LOCAL ? this.serverId : null,
        providerFilter: providers,
        machineFilter: machines,
        authorizationSigner: this.capabilityAuthorizationSigner,
      }).catch((error: unknown) => {
        activationError = error;
        logger.warn({ error, serverId: this.serverId, operationId }, 'Capability activation rejected');
        return null;
      });
      if (!activated) {
        const errorCode = activationError instanceof Error
          && activationError.message === 'capability_sync_item_quota_exceeded'
          ? CAPABILITY_ERROR.CONFLICT
          : CAPABILITY_ERROR.INTEGRITY_FAILED;
        const failed = await updateCapabilityOperation(db, {
          ownerUserId,
          operationId,
          expectedRevision,
          state: CAPABILITY_INSTALL_STATE.FAILED,
          errorCode,
          allowedCurrentStates: [CAPABILITY_INSTALL_STATE.INSTALLING],
        });
        if (failed) {
          if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
            socket.send(JSON.stringify({
              type: CAPABILITY_OPERATION_MSG.CANCEL,
              operationId,
              expectedRevision: failed.revision,
            } satisfies CapabilityOperationCancelFrame));
          }
          this.broadcastToBrowsers(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.PROGRESS,
            operationId,
            revision: failed.revision,
            state: failed.state,
            errorCode: failed.errorCode,
          }));
        } else {
          // A periodic expiry sweep may already have failed this durable
          // daemon journal while it was offline. Its replay is still useful:
          // answer with the current authoritative revision so the daemon can
          // discard the stale candidate instead of replaying forever.
          const current = await getCapabilityOperation(db, { ownerUserId, operationId });
          if (current
            && current.requestSummary.targetServerId === this.serverId
            && this.daemonWs === socket
            && this.daemonGeneration === expectedGeneration) {
            socket.send(JSON.stringify({
              type: CAPABILITY_OPERATION_MSG.CANCEL,
              operationId,
              expectedRevision: current.revision,
            } satisfies CapabilityOperationCancelFrame));
          }
        }
        this.activeCapabilityOperations.delete(operationId);
        return true;
      }
      if (activated.pendingBlob && this.capabilityBlobSigningKey) {
        const access = await issueCapabilityBlobAccess(db, {
          ownerUserId,
          serverId: this.serverId,
          capabilityId: activated.item.id,
          versionId: activated.candidate.versionId,
          action: CAPABILITY_BLOB_ACTION.UPLOAD,
          signingKey: this.capabilityBlobSigningKey,
        }).catch((error: unknown) => {
          logger.warn({ error, serverId: this.serverId, operationId }, 'Capability blob upload access failed');
          return null;
        });
        if (access && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify({
            type: CAPABILITY_SYNC_MSG.BLOB_CAPABILITY,
            operationId,
            expectedRevision: activated.operation.revision,
            access,
          }));
        } else if (!access) {
          const failed = await failCapabilityPendingActivation(db, {
            ownerUserId,
            operationId,
            errorCode: CAPABILITY_ERROR.RUNTIME_PENDING,
            expectedRevision: activated.operation.revision,
            capabilityId: activated.item.id,
            versionId: activated.candidate.versionId,
            bindingId: activated.candidate.bindingId,
            targetServerId: this.serverId,
          });
          if (failed) this.broadcastToBrowsers(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.PROGRESS,
            operationId,
            revision: failed.revision,
            state: failed.state,
            errorCode: failed.errorCode,
          }));
          this.activeCapabilityOperations.delete(operationId);
          return true;
        }
      } else if (this.capabilityAuthorizationSigner) {
        const pending = await getPendingCapabilityAuthorization(db, { ownerUserId, operationId });
        if (pending && this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify(toCapabilityOperationAuthorizeFrame(
            pending,
            [this.capabilityAuthorizationSigner.key],
          )));
        }
      }
      if (activated.operation.state === CAPABILITY_INSTALL_STATE.INSTALLED
        || activated.operation.state === CAPABILITY_INSTALL_STATE.REWORK
        || activated.operation.state === CAPABILITY_INSTALL_STATE.FAILED
        || activated.operation.state === CAPABILITY_INSTALL_STATE.CANCELLED) {
        this.activeCapabilityOperations.delete(operationId);
      } else {
        this.activeCapabilityOperations.add(operationId);
      }
      this.broadcastToBrowsers(JSON.stringify({
        type: CAPABILITY_OPERATION_MSG.PROGRESS,
        operationId,
        revision: activated.operation.revision,
        state: activated.operation.state,
      }));
      return true;
    }

    if (msg.type === CAPABILITY_OPERATION_MSG.COMMIT_RESULT) {
      const frame = msg as unknown as CapabilityOperationCommitResultFrame;
      const operationId = capabilityOpaqueId(frame.operationId);
      const capabilityId = capabilityOpaqueId(frame.capabilityId);
      const versionId = capabilityOpaqueId(frame.versionId);
      const bindingId = capabilityOpaqueId(frame.bindingId);
      const expectedRevision = Number.isSafeInteger(frame.expectedRevision) && frame.expectedRevision >= 1
        ? frame.expectedRevision
        : null;
      const authorityRevision = Number.isSafeInteger(frame.authorityRevision) && frame.authorityRevision >= 1
        ? frame.authorityRevision
        : null;
      const errorCode = frame.errorCode === undefined
        ? CAPABILITY_ERROR.RUNTIME_PENDING
        : Object.values(CAPABILITY_ERROR).find((candidate) => candidate === frame.errorCode);
      if (!operationId || !capabilityId || !versionId || !bindingId || expectedRevision === null
        || authorityRevision === null
        || typeof frame.ok !== 'boolean' || !errorCode) return true;
      if (!frame.ok) {
        const failed = await failCapabilityPendingActivation(db, {
          ownerUserId,
          operationId,
          errorCode,
          expectedRevision,
          capabilityId,
          versionId,
          bindingId,
          authorityRevision,
          targetServerId: this.serverId,
        });
        if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.COMMIT_ABORT,
            operationId,
            capabilityId,
            versionId,
            bindingId,
            authorityRevision,
            errorCode,
          } satisfies CapabilityOperationCommitAbortFrame));
        }
        if (failed) {
          this.activeCapabilityOperations.delete(operationId);
          this.broadcastToBrowsers(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.PROGRESS,
            operationId,
            revision: failed.revision,
            state: failed.state,
            errorCode: failed.errorCode,
          }));
        }
        return true;
      }
      const completed = await completeCapabilityCommit(db, {
        ownerUserId,
        targetServerId: this.serverId,
        operationId,
        expectedRevision,
        capabilityId,
        versionId,
        bindingId,
        authorityRevision,
      });
      if (completed.status !== 'ok') {
        logger.warn({ serverId: this.serverId, operationId, status: completed.status }, 'Capability commit rejected');
        if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
          socket.send(JSON.stringify({
            type: CAPABILITY_OPERATION_MSG.COMMIT_ABORT,
            operationId,
            capabilityId,
            versionId,
            bindingId,
            authorityRevision,
            errorCode: CAPABILITY_ERROR.RUNTIME_PENDING,
          } satisfies CapabilityOperationCommitAbortFrame));
        }
        return true;
      }
      if (this.daemonWs === socket && this.daemonGeneration === expectedGeneration) {
        socket.send(JSON.stringify({
          type: CAPABILITY_OPERATION_MSG.COMMIT_ACK,
          operationId,
          capabilityId,
          versionId,
          bindingId,
          authorityRevision,
        } satisfies CapabilityOperationCommitAckFrame));
      }
      this.activeCapabilityOperations.delete(operationId);
      await WsBridge.broadcastCapabilitySync(
        ownerUserId,
        db,
        Math.max(0, completed.accountRevision - 1),
      ).catch((error: unknown) => {
        logger.warn({ error, serverId: this.serverId, operationId }, 'Capability commit sync fan-out failed');
        return 0;
      });
      this.broadcastToBrowsers(JSON.stringify({
        type: CAPABILITY_OPERATION_MSG.ACTIVATE,
        operationId,
        capability: toCapabilitySummary(completed.item),
      }));
      return true;
    }

    return false;
  }

  /** Narrow test seam for validated daemon capability frames. */
  async handleCapabilityDaemonMessageForTests(
    msg: Record<string, unknown>,
    db: Database,
    socket: WebSocket,
    expectedGeneration: number,
  ): Promise<boolean> {
    return this.handleCapabilityDaemonMessage(msg, db, socket, expectedGeneration);
  }

  /**
   * Generic browser pub/sub: tell every browser viewing `serverId` that a
   * server-scoped resource (identified by `topic`) changed, so open views can
   * refetch over HTTP instead of polling. No-op when no bridge/browsers exist on
   * this pod — pod-sticky routing guarantees the daemon's bridge (and thus its
   * browser viewers) live on the pod that handled the serverId-scoped request,
   * so the publisher and subscribers are always co-located.
   */
  static publishResourceChanged(serverId: string, topic: ResourceTopic, extra?: Record<string, unknown>): void {
    const bridge = WsBridge.instances.get(serverId);
    if (!bridge) return;
    bridge.broadcastToBrowsers(JSON.stringify({ type: RESOURCE_EVENT_MSG.CHANGED, topic, serverId, ...extra }));
  }

  private pendingFsRouteMap(kind: FsPendingRouteKind): PendingFsRouteMap {
    switch (kind) {
      case 'fs.ls':
        return this.pendingFsRequests;
      case 'fs.read':
        return this.pendingFsReadRequests;
      case 'fs.git_status':
        return this.pendingFsGitStatusRequests;
      case 'fs.git_diff':
        return this.pendingFsGitDiffRequests;
      case 'file.search':
        return this.pendingFileSearchRequests;
      case 'fs.write':
        return this.pendingFsWriteRequests;
      case FS_TRANSPORT_MSG.RENAME:
        return this.pendingFsRenameRequests;
      case FS_TRANSPORT_MSG.DELETE:
        return this.pendingFsDeleteRequests;
    }
  }

  private registerPendingFsRoute(kind: FsPendingRouteKind, ws: WebSocket, msg: Record<string, unknown>): void {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (!requestId) return;
    const map = this.pendingFsRouteMap(kind);
    const previous = map.get(requestId);
    if (previous) {
      clearTimeout(previous.timer);
      logger.warn({ kind, requestId, serverId: this.serverId }, 'WsBridge: duplicate FS request id replaced');
    }
    const path = typeof msg.path === 'string' ? msg.path : '';
    const timer = setTimeout(() => this.timeoutPendingFsRoute(kind, requestId), FS_PENDING_UNICAST_TIMEOUT_MS);
    timer.unref?.();
    map.set(requestId, { socket: ws, timer, kind, requestId, path });
  }

  private timeoutPendingFsRoute(kind: FsPendingRouteKind, requestId: string): void {
    const map = this.pendingFsRouteMap(kind);
    const pending = map.get(requestId);
    if (!pending) return;
    map.delete(requestId);
    incrementCounter('ws_bridge_fs_pending_timeout', { kind });
    safeSend(pending.socket, JSON.stringify(this.buildPendingFsTimeoutResponse(pending)));
  }

  private buildPendingFsTimeoutResponse(pending: PendingFsRoute): Record<string, unknown> {
    const error = FS_READ_ERROR_CODES.PREVIEW_BRIDGE_TIMEOUT;
    switch (pending.kind) {
      case 'fs.ls':
        return { type: 'fs.ls_response', requestId: pending.requestId, path: pending.path, status: 'error', error };
      case 'fs.read':
        return { type: 'fs.read_response', requestId: pending.requestId, path: pending.path, status: 'error', error };
      case 'fs.git_status':
        return { type: 'fs.git_status_response', requestId: pending.requestId, path: pending.path, status: 'error', files: [], error };
      case 'fs.git_diff':
        return { type: 'fs.git_diff_response', requestId: pending.requestId, path: pending.path, status: 'error', error };
      case 'file.search':
        return { type: 'file.search_response', requestId: pending.requestId, results: [], error };
      case 'fs.write':
        return { type: 'fs.write_response', requestId: pending.requestId, path: pending.path, status: 'error', error };
      case FS_TRANSPORT_MSG.RENAME:
        return { type: FS_TRANSPORT_MSG.RENAME_RESPONSE, requestId: pending.requestId, path: pending.path, status: 'error', error };
      case FS_TRANSPORT_MSG.DELETE:
        return { type: FS_TRANSPORT_MSG.DELETE_RESPONSE, requestId: pending.requestId, path: pending.path, status: 'error', error };
    }
  }

  private forwardPendingFsRoute(kind: FsPendingRouteKind, requestId: string | undefined, msg: Record<string, unknown>): boolean {
    if (!requestId) return false;
    const map = this.pendingFsRouteMap(kind);
    const pending = map.get(requestId);
    if (!pending) {
      incrementCounter('ws_bridge_fs_unrouted_response', { kind });
      return false;
    }
    clearTimeout(pending.timer);
    map.delete(requestId);
    safeSend(pending.socket, JSON.stringify(msg));
    return true;
  }

  private clearPendingFsRoutesForSocket(ws: WebSocket): void {
    const maps = [
      this.pendingFsRequests,
      this.pendingFsReadRequests,
      this.pendingFsGitStatusRequests,
      this.pendingFsGitDiffRequests,
      this.pendingFileSearchRequests,
      this.pendingFsWriteRequests,
      this.pendingFsRenameRequests,
      this.pendingFsDeleteRequests,
    ];
    for (const map of maps) {
      for (const [requestId, pending] of map) {
        if (pending.socket !== ws) continue;
        clearTimeout(pending.timer);
        map.delete(requestId);
      }
    }
  }

  private registerPendingRepoRoute(ws: WebSocket, msg: Record<string, unknown>): void {
    const requestId = optionalString(msg.requestId);
    if (!requestId) return;
    const sessionName = commandSessionName(msg);
    const previous = this.pendingRepoRequests.get(requestId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => this.pendingRepoRequests.delete(requestId), FS_PENDING_UNICAST_TIMEOUT_MS);
    timer.unref?.();
    this.pendingRepoRequests.set(requestId, { socket: ws, timer, ...(sessionName ? { sessionName } : {}) });
  }

  private forwardPendingRepoRoute(msg: Record<string, unknown>): boolean {
    const requestId = optionalString(msg.requestId);
    if (!requestId) return false;
    const pending = this.pendingRepoRequests.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingRepoRequests.delete(requestId);
    const resolvedMsg = pending.sessionName && !commandSessionName(msg)
      ? { ...msg, sessionName: pending.sessionName }
      : msg;
    const outgoing = this.filterShareOutgoingJson(pending.socket, resolvedMsg, JSON.stringify(resolvedMsg));
    if (outgoing) {
      if (typeof msg.projectDir === 'string' && msg.projectDir) {
        const state = this.browserShareStates.get(pending.socket);
        if (state && state.target.kind !== 'server') {
          const currentDirs = state.coveredProjectDirs ?? [];
          if (!currentDirs.includes(msg.projectDir)) {
            this.browserShareStates.set(pending.socket, {
              ...state,
              coveredProjectDirs: [...currentDirs, msg.projectDir],
            });
          }
        }
      }
      safeSend(pending.socket, outgoing);
    }
    return true;
  }

  private registerPendingTimelineRequest(
    ws: WebSocket,
    msg: Record<string, unknown>,
    mode?: TimelineSubscriptionMode,
  ): void {
    const requestId = optionalString(msg.requestId);
    if (!requestId) return;
    const previous = this.pendingTimelineRequests.get(requestId);
    if (previous) {
      clearTimeout(previous.timer);
      logger.warn({ requestId, serverId: this.serverId, type: msg.type }, 'WsBridge: duplicate timeline request id replaced');
    }
    const timer = setTimeout(() => {
      const cancelId = this.leaveTimelineRequestGroupMember(requestId);
      if (cancelId) this.cancelDaemonTimelineRequest(cancelId);
    }, TIMELINE_PENDING_UNICAST_TIMEOUT_MS);
    timer.unref?.();
    const sessionName = optionalString(msg.sessionName);
    const subscriptionMode = mode
      ?? (msg.mode === TIMELINE_SUBSCRIPTION_MODES.SUMMARY
        ? TIMELINE_SUBSCRIPTION_MODES.SUMMARY
        : msg.mode === TIMELINE_SUBSCRIPTION_MODES.FULL
          ? TIMELINE_SUBSCRIPTION_MODES.FULL
          : sessionName ? this.timelineSubscriptions.get(ws)?.get(sessionName) : undefined);
    this.pendingTimelineRequests.set(requestId, {
      socket: ws,
      timer,
      ...(sessionName ? { sessionName } : {}),
      ...(subscriptionMode ? { mode: subscriptionMode } : {}),
    });
  }

  /**
   * Removes one caller from a timeline deduplication group. Returns the canonical
   * daemon requestId only when no surviving aliases remain and upstream cancellation
   * is needed (or returns `requestId` for non-deduplicated requests).
   */
  private leaveTimelineRequestGroupMember(requestId: string): string | null {
    const pending = this.pendingTimelineRequests.get(requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingTimelineRequests.delete(requestId);
    }
    const pendingHttp = this.pendingHttpTimelineRequests.get(requestId);
    if (pendingHttp) {
      clearTimeout(pendingHttp.timer);
      if (pendingHttp.abortSignal && pendingHttp.abortHandler) {
        pendingHttp.abortSignal.removeEventListener('abort', pendingHttp.abortHandler);
      }
      this.pendingHttpTimelineRequests.delete(requestId);
    }
    const key = this.timelineRequestKeys.get(requestId);
    if (!key) return requestId;
    const aliases = this.timelineRequestAliases.get(key);
    const canonical = this.timelineInFlightByKey.get(key);
    if (!aliases || !canonical) {
      this.timelineRequestKeys.delete(requestId);
      return requestId;
    }
    aliases.delete(requestId);
    if (requestId !== canonical) {
      this.timelineRequestKeys.delete(requestId);
    }
    if (aliases.size === 0) {
      this.timelineRequestAliases.delete(key);
      this.timelineInFlightByKey.delete(key);
      this.timelineRequestKeys.delete(canonical);
      this.timelineRequestKeys.delete(requestId);
      return canonical;
    }
    return null;
  }

  /**
   * Tell the daemon nobody is waiting for this timeline reply any more, so it
   * can drop it if still queued unsent. On a slow daemon uplink those replies
   * otherwise keep occupying the link long after we would discard them
   * ("timeline response missing pending request - dropped"). Best effort;
   * daemons that do not advertise the capability are never sent the frame.
   */
  private cancelDaemonTimelineRequest(requestId: string): void {
    if (!this.isDaemonConnected() || !this.hasDaemonCapability(TIMELINE_HISTORY_CANCEL_CAPABILITY)) return;
    try {
      this.daemonWs!.send(JSON.stringify({ type: TIMELINE_MESSAGES.HISTORY_CANCEL, requestId }));
      incrementCounter('ws_bridge_timeline_request_cancelled');
    } catch { /* daemon socket closing; nothing to cancel against */ }
  }

  private sendTimelineRequestError(
    ws: WebSocket,
    msg: Record<string, unknown>,
    errorReason: string,
  ): void {
    const responseType = typeof msg.type === 'string'
      ? TIMELINE_RESPONSE_TYPE_BY_REQUEST.get(msg.type)
      : undefined;
    if (!responseType) return;
    safeSend(ws, JSON.stringify(withBridgeActualPayloadBytes(
      timelineDataPlaneErrorResponse(msg, responseType, errorReason),
    )));
  }

  private rejectBrowserDataReadOverload(ws: WebSocket, msg: Record<string, unknown>): void {
    const type = optionalString(msg.type);
    if (type === TIMELINE_MESSAGES.HISTORY_REQUEST) {
      this.sendTimelineRequestError(ws, msg, TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL);
      return;
    }
    if (type === 'fs.ls') {
      safeSend(ws, JSON.stringify({
        type: 'fs.ls_response',
        requestId: msg.requestId,
        path: optionalString(msg.path) ?? '',
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_QUEUE_FULL,
        recoverable: true,
      }));
      return;
    }
    if (type === 'fs.git_status') {
      safeSend(ws, JSON.stringify({
        type: 'fs.git_status_response',
        requestId: msg.requestId,
        path: optionalString(msg.path) ?? '',
        status: 'error',
        files: [],
        error: FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_QUEUE_FULL,
        recoverable: true,
      }));
      return;
    }
    if (type === TRANSPORT_MSG.LIST_MODELS) {
      safeSend(ws, JSON.stringify({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: msg.requestId,
        agentType: optionalString(msg.agentType) ?? '',
        ...(optionalString(msg.sessionName) ? { sessionName: optionalString(msg.sessionName) } : {}),
        ...(optionalString(msg.ccPreset) ? { ccPreset: optionalString(msg.ccPreset) } : {}),
        models: [],
        error: TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL,
        recoverable: true,
      }));
    }
  }

  private async verifyTimelineBrowserRequest(ws: WebSocket, msg: Record<string, unknown>): Promise<boolean> {
    const sessionName = optionalString(msg.sessionName);
    if (!sessionName) {
      this.sendTimelineRequestError(ws, msg, TIMELINE_REQUEST_ERROR_REASONS.MALFORMED_REQUEST);
      return false;
    }
    const allowed = await this.verifySessionOwnership(sessionName);
    if (!allowed) {
      logger.warn({ serverId: this.serverId, sessionName, type: msg.type }, 'timeline request: session not owned by this server — rejected');
      this.sendTimelineRequestError(ws, msg, TIMELINE_REQUEST_ERROR_REASONS.REQUEST_UNAUTHORIZED);
      return false;
    }
    return true;
  }

  private async handleTimelineSubscription(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const sessionName = optionalString(msg.sessionName);
    if (!sessionName) return;
    const mode = msg.mode === TIMELINE_SUBSCRIPTION_MODES.SUMMARY
      ? TIMELINE_SUBSCRIPTION_MODES.SUMMARY
      : msg.mode === TIMELINE_SUBSCRIPTION_MODES.FULL
        ? TIMELINE_SUBSCRIPTION_MODES.FULL
        : undefined;
    if (!mode || !(await this.verifySessionOwnership(sessionName))) {
      logger.warn({ serverId: this.serverId, sessionName }, 'timeline.subscribe: rejected or malformed subscription');
      return;
    }
    this.timelineProtocolSockets.add(ws);
    let subscriptions = this.timelineSubscriptions.get(ws);
    if (!subscriptions) {
      subscriptions = new Map();
      this.timelineSubscriptions.set(ws, subscriptions);
    }
    this.clearTimelineLatestValueFingerprints(ws, sessionName);
    subscriptions.set(sessionName, mode);

    // A mode switch can carry the last cursor in one round trip. Reuse the
    // existing history API so the browser receives authoritative durable rows,
    // including a completed assistant message that was produced while hidden.
    const afterSeq = typeof msg.afterSeq === 'number' && Number.isFinite(msg.afterSeq)
      ? Math.max(0, Math.trunc(msg.afterSeq))
      : undefined;
    const epoch = typeof msg.epoch === 'number' && Number.isFinite(msg.epoch)
      ? Math.trunc(msg.epoch)
      : undefined;
    if (afterSeq !== undefined && epoch !== undefined) {
      const requestId = typeof msg.requestId === 'string' && msg.requestId.length > 0
        ? msg.requestId
        : `timeline-sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const history: Record<string, unknown> = {
        type: TIMELINE_MESSAGES.HISTORY_REQUEST,
        sessionName,
        requestId,
        cursor: { epoch, afterSeq, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER },
      };
      this.registerPendingTimelineRequest(ws, history, mode);
      this.sendToDaemon(JSON.stringify(history));
    }
  }

  private settlePendingHttpTimelineRequest(
    requestId: string | null,
    pending: PendingHttpTimelineRequest,
    fn: () => void,
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    if (pending.abortSignal && pending.abortHandler) {
      pending.abortSignal.removeEventListener('abort', pending.abortHandler);
      pending.abortHandler = undefined;
    }
    if (requestId) this.pendingHttpTimelineRequests.delete(requestId);
    fn();
  }

  private scheduleTimelineDataPlaneDrain(): void {
    if (this.timelineDataPlaneScheduled || this.timelineDataPlaneActiveJobs.size >= TIMELINE_DATA_PLANE_MAX_IN_FLIGHT) return;
    this.timelineDataPlaneScheduled = true;
    setImmediate(() => this.drainTimelineDataPlaneQueue());
  }

  private timelineAttachmentSockets(attachment: TimelineDataPlaneAttachment): WebSocket[] {
    if (attachment.origin === 'browser_request') return [attachment.socket];
    if (attachment.origin === 'subscriber_fallback') return attachment.sockets;
    return [];
  }

  private timelineAttachmentBytes(attachment: TimelineDataPlaneAttachment): number {
    const recipients = attachment.origin === 'http_request' ? 1 : this.timelineAttachmentSockets(attachment).length;
    return attachment.estimatedBytes * Math.max(1, recipients);
  }

  private adjustTimelineDataPlaneAccounting(attachment: TimelineDataPlaneAttachment, delta: number): void {
    const amount = this.timelineAttachmentBytes(attachment) * delta;
    this.timelineDataPlaneQueueBytes = Math.max(0, this.timelineDataPlaneQueueBytes + amount);
    for (const socket of this.timelineAttachmentSockets(attachment)) {
      const next = Math.max(0, (this.timelineDataPlaneBytesBySocket.get(socket) ?? 0) + attachment.estimatedBytes * delta);
      if (next === 0) this.timelineDataPlaneBytesBySocket.delete(socket);
      else this.timelineDataPlaneBytesBySocket.set(socket, next);
      const userId = this.browserUserIds.get(socket);
      if (userId) {
        const userNext = Math.max(0, (this.timelineDataPlaneBytesByUser.get(userId) ?? 0) + attachment.estimatedBytes * delta);
        if (userNext === 0) this.timelineDataPlaneBytesByUser.delete(userId);
        else this.timelineDataPlaneBytesByUser.set(userId, userNext);
      }
    }
  }

  private releaseTimelineDataPlaneAttachment(attachment: TimelineDataPlaneAttachment): void {
    if (attachment.estimatedBytes > 0
      && (attachment.origin !== 'subscriber_fallback' || attachment.sockets.length > 0)) {
      this.adjustTimelineDataPlaneAccounting(attachment, -1);
    }
    attachment.estimatedBytes = 0;
    attachment.payload = {};
    if (attachment.origin === 'subscriber_fallback') attachment.sockets = [];
  }

  private get timelineDataPlaneQueueLength(): number {
    return this.timelineDataPlaneQueue.length - this.timelineDataPlaneQueueHead;
  }

  private shiftTimelineDataPlaneJob(): TimelineDataPlaneJob | undefined {
    const idx = this.timelineDataPlaneQueueHead;
    if (idx >= this.timelineDataPlaneQueue.length) {
      this.timelineDataPlaneQueue.length = 0;
      this.timelineDataPlaneQueueHead = 0;
      return undefined;
    }
    const job = this.timelineDataPlaneQueue[idx]!;
    this.timelineDataPlaneQueue[idx] = undefined as unknown as TimelineDataPlaneJob;
    this.timelineDataPlaneQueueHead = idx + 1;
    if (this.timelineDataPlaneQueueHead >= this.timelineDataPlaneQueue.length) {
      this.timelineDataPlaneQueue.length = 0;
      this.timelineDataPlaneQueueHead = 0;
    } else if (this.timelineDataPlaneQueueHead > 64 && this.timelineDataPlaneQueueHead * 2 >= this.timelineDataPlaneQueue.length) {
      this.timelineDataPlaneQueue = this.timelineDataPlaneQueue.slice(this.timelineDataPlaneQueueHead);
      this.timelineDataPlaneQueueHead = 0;
    }
    return job;
  }

  private pruneCanceledTimelineDataPlaneJobs(): void {
    const retained: TimelineDataPlaneJob[] = [];
    for (let i = this.timelineDataPlaneQueueHead; i < this.timelineDataPlaneQueue.length; i += 1) {
      const job = this.timelineDataPlaneQueue[i]!;
      const attachments: TimelineDataPlaneAttachment[] = [];
      for (const attachment of job.attachments) {
        if (this.isTimelineDataPlaneAttachmentCanceled(attachment)) {
          if (attachment.estimatedBytes > 0) {
            incrementCounter('ws_bridge_timeline_data_plane_canceled', {
              type: job.meta.type,
              route: job.meta.route,
            });
          }
          this.releaseTimelineDataPlaneAttachment(attachment);
          continue;
        }
        if (attachment.origin === 'subscriber_fallback') {
          const openSockets = attachment.sockets.filter((socket) => socket.readyState === WebSocket.OPEN);
          if (openSockets.length !== attachment.sockets.length) {
            for (const socket of attachment.sockets) {
              if (openSockets.includes(socket)) continue;
              const perSocket: TimelineDataPlaneAttachment = { ...attachment, sockets: [socket] };
              this.adjustTimelineDataPlaneAccounting(perSocket, -1);
            }
            attachment.sockets = openSockets;
          }
          if (attachment.sockets.length === 0) {
            this.releaseTimelineDataPlaneAttachment(attachment);
            continue;
          }
        }
        attachments.push(attachment);
      }
      job.attachments = attachments;
      if (attachments.length > 0) {
        job.estimatedBytes = attachments.reduce((sum, attachment) => sum + this.timelineAttachmentBytes(attachment), 0);
        retained.push(job);
      }
    }
    this.timelineDataPlaneQueue = retained;
    this.timelineDataPlaneQueueHead = 0;
  }

  private cancelTimelineDataPlaneForSocket(ws: WebSocket): void {
    for (let i = this.timelineDataPlaneQueueHead; i < this.timelineDataPlaneQueue.length; i += 1) {
      const job = this.timelineDataPlaneQueue[i]!;
      for (const attachment of job.attachments) {
        if (attachment.origin === 'browser_request' && attachment.socket === ws) {
          incrementCounter('ws_bridge_timeline_data_plane_canceled', {
            type: job.meta.type,
            route: job.meta.route,
          });
          this.releaseTimelineDataPlaneAttachment(attachment);
        } else if (attachment.origin === 'subscriber_fallback' && attachment.sockets.includes(ws)) {
          const remaining = attachment.sockets.filter((socket) => socket !== ws);
          const removed: TimelineDataPlaneAttachment = { ...attachment, sockets: [ws] };
          this.adjustTimelineDataPlaneAccounting(removed, -1);
          attachment.sockets = remaining;
          if (remaining.length === 0) this.releaseTimelineDataPlaneAttachment(attachment);
        }
      }
    }
    for (const active of this.timelineDataPlaneActiveJobs) {
      for (const attachment of active.attachments) {
        if (attachment.origin === 'browser_request' && attachment.socket === ws) {
          incrementCounter('ws_bridge_timeline_data_plane_canceled', {
            type: active.meta.type,
            route: active.meta.route,
          });
          this.releaseTimelineDataPlaneAttachment(attachment);
        } else if (attachment.origin === 'subscriber_fallback' && attachment.sockets.includes(ws)) {
          const removed: TimelineDataPlaneAttachment = { ...attachment, sockets: [ws] };
          this.adjustTimelineDataPlaneAccounting(removed, -1);
          attachment.sockets = attachment.sockets.filter((socket) => socket !== ws);
          if (attachment.sockets.length === 0) this.releaseTimelineDataPlaneAttachment(attachment);
        }
      }
    }
    this.pruneCanceledTimelineDataPlaneJobs();
    for (const [requestId, pending] of [...this.pendingTimelineRequests]) {
      if (pending.socket !== ws) continue;
      const cancelId = this.leaveTimelineRequestGroupMember(requestId);
      if (cancelId) this.cancelDaemonTimelineRequest(cancelId);
    }
  }

  private timelineHistoryDedupeKey(msg: Record<string, unknown>): string | null {
    if (msg.type !== TIMELINE_MESSAGES.HISTORY_REQUEST && msg.type !== TIMELINE_MESSAGES.PAGE_REQUEST) return null;
    const sessionName = optionalString(msg.sessionName);
    if (!sessionName) return null;
    return JSON.stringify({
      sessionName,
      type: msg.type,
      limit: clampTimelineHistoryLimit(msg.limit),
      budgetBytes: clampTimelineHistoryBudget(msg.budgetBytes),
      afterTs: optionalNumber(msg.afterTs) ?? optionalNumber((msg.cursor as Record<string, unknown> | undefined)?.afterTs) ?? null,
      beforeTs: optionalNumber(msg.beforeTs) ?? optionalNumber((msg.cursor as Record<string, unknown> | undefined)?.beforeTs) ?? null,
      afterSeq: optionalNumber((msg.cursor as Record<string, unknown> | undefined)?.afterSeq) ?? optionalNumber(msg.afterSeq) ?? null,
      epoch: optionalNumber((msg.cursor as Record<string, unknown> | undefined)?.epoch) ?? optionalNumber(msg.epoch) ?? null,
      direction: (msg.cursor as Record<string, unknown> | undefined)?.direction ?? null,
      // A text-only window and a full window with the same bounds are different answers.
      contentFilter: isTimelineHistoryContentFilter(msg.contentFilter) ? msg.contentFilter : null,
    });
  }

  private registerTimelineHistoryAlias(msg: Record<string, unknown>): boolean {
    const requestId = optionalString(msg.requestId);
    const key = this.timelineHistoryDedupeKey(msg);
    if (!requestId || !key) return false;
    const canonical = this.timelineInFlightByKey.get(key);
    this.timelineRequestKeys.set(requestId, key);
    if (!canonical) {
      this.timelineInFlightByKey.set(key, requestId);
      this.timelineRequestAliases.set(key, new Set([requestId]));
      return false;
    }
    this.timelineRequestAliases.get(key)?.add(requestId);
    incrementCounter('ws_bridge_timeline_history_deduplicated');
    return true;
  }

  private finishTimelineDataPlaneJob(job: TimelineDataPlaneJob): void {
    if (this.timelineDataPlaneActiveJobs.delete(job)) {
      for (const attachment of job.attachments) this.releaseTimelineDataPlaneAttachment(attachment);
    }
    if (this.timelineDataPlaneQueueLength > 0 && this.timelineDataPlaneActiveJobs.size < TIMELINE_DATA_PLANE_MAX_IN_FLIGHT) {
      this.scheduleTimelineDataPlaneDrain();
    }
  }

  private enqueueTimelineDataPlaneJob(
    meta: TimelineDataPlaneSendMeta,
    attachments: TimelineDataPlaneAttachment[],
    options: {
      deadlineMs?: number;
    } = {},
  ): boolean {
    if (attachments.length === 0) return true;
    this.pruneCanceledTimelineDataPlaneJobs();
    const queuedBehindCount = this.timelineDataPlaneQueueLength;
    const estimatedBytes = attachments.reduce((sum, attachment) => sum + this.timelineAttachmentBytes(attachment), 0);
    const socketTotals = new Map<WebSocket, number>();
    const userTotals = new Map<string, number>();
    for (const attachment of attachments) {
      for (const socket of this.timelineAttachmentSockets(attachment)) {
        socketTotals.set(socket, (socketTotals.get(socket) ?? 0) + attachment.estimatedBytes);
        const userId = this.browserUserIds.get(socket);
        if (userId) userTotals.set(userId, (userTotals.get(userId) ?? 0) + attachment.estimatedBytes);
      }
    }
    const overSocketBudget = [...socketTotals].some(([socket, bytes]) => (
      (this.timelineDataPlaneBytesBySocket.get(socket) ?? 0) + bytes > timelineDataPlaneSocketMaxBytes
    ));
    const overUserBudget = [...userTotals].some(([userId, bytes]) => (
      (this.timelineDataPlaneBytesByUser.get(userId) ?? 0) + bytes > timelineDataPlaneUserMaxBytes
    ));
    if (queuedBehindCount >= timelineDataPlaneQueueCap
      || this.timelineDataPlaneQueueBytes + estimatedBytes > timelineDataPlaneQueueMaxBytes
      || overSocketBudget
      || overUserBudget) {
      incrementCounter('ws_bridge_timeline_data_plane_queue_full', {
        type: meta.type,
        route: meta.route,
      });
      logger.warn({
        serverId: this.serverId,
        type: meta.type,
        route: meta.route,
        queueDepth: queuedBehindCount,
        queueCap: timelineDataPlaneQueueCap,
        queueBytes: this.timelineDataPlaneQueueBytes,
        estimatedBytes,
        queueMaxBytes: timelineDataPlaneQueueMaxBytes,
        overSocketBudget,
        overUserBudget,
      }, 'WsBridge timeline data-plane queue full');
      return false;
    }
    const queueDepthAtEnqueue = queuedBehindCount + 1;
    const enqueuedAt = performance.now();
    this.timelineDataPlaneQueue.push({
      meta,
      attachments,
      estimatedBytes,
      enqueuedAt,
      deadlineAt: enqueuedAt + (options.deadlineMs ?? timelineDataPlaneJobDeadlineMs),
      queueDepthAtEnqueue,
      queuedBehindCount,
    });
    for (const attachment of attachments) this.adjustTimelineDataPlaneAccounting(attachment, 1);
    incrementCounter('ws_bridge_timeline_data_plane_enqueue', {
      type: meta.type,
      route: meta.route,
      backlog: queuedBehindCount > 0 ? 'queued' : 'empty',
    });
    this.scheduleTimelineDataPlaneDrain();
    return true;
  }

  private isTimelineDataPlaneJobCanceled(job: TimelineDataPlaneJob): boolean {
    return job.attachments.every((attachment) => this.isTimelineDataPlaneAttachmentCanceled(attachment));
  }

  private isTimelineDataPlaneAttachmentCanceled(attachment: TimelineDataPlaneAttachment): boolean {
    if (attachment.origin === 'browser_request') {
      return attachment.socket.readyState !== WebSocket.OPEN;
    }
    if (attachment.origin === 'http_request') {
      return attachment.pending.settled === true;
    }
    return attachment.sockets.every((socket) => socket.readyState !== WebSocket.OPEN);
  }

  private handleTimelineDataPlaneJobDeadline(job: TimelineDataPlaneJob): void {
    const { meta } = job;
    for (const attachment of job.attachments) {
      if (this.isTimelineDataPlaneAttachmentCanceled(attachment)) continue;
      if (attachment.origin === 'browser_request') {
        if (attachment.socket.readyState === WebSocket.OPEN) {
          safeSend(attachment.socket, JSON.stringify(withBridgeActualPayloadBytes(
            timelineDataPlaneErrorResponse(attachment.payload, meta.type, TIMELINE_REQUEST_ERROR_REASONS.DEADLINE_EXCEEDED),
          )));
        }
        continue;
      }
      if (attachment.origin === 'http_request') {
        this.settlePendingHttpTimelineRequest(null, attachment.pending, () => {
          attachment.pending.reject(new Error(TIMELINE_REQUEST_ERROR_REASONS.DEADLINE_EXCEEDED));
        });
      }
    }
  }

  private async runTimelineDataPlaneJob(job: TimelineDataPlaneJob, queue: TimelineDataPlaneQueueMetrics): Promise<void> {
    const { meta } = job;
    const canceledCount = job.attachments.filter((attachment) => this.isTimelineDataPlaneAttachmentCanceled(attachment)).length;
    if (canceledCount > 0) {
      incrementCounter('ws_bridge_timeline_data_plane_canceled', {
        type: job.meta.type,
        route: job.meta.route,
      });
    }
    const attachments = job.attachments.filter((attachment) => !this.isTimelineDataPlaneAttachmentCanceled(attachment));
    if (attachments.length === 0) return;
    const sharedSource = attachments.find((attachment) => attachment.origin !== 'http_request');
    const sharedSerialized = sharedSource && this.stringifyTimelineDataPlaneResponse(sharedSource.payload, job.meta);
    const sharedRequestId = sharedSource?.origin === 'browser_request'
      ? optionalString(sharedSource.payload.requestId)
      : undefined;
    let fanoutYieldCount = 0;
    for (let index = 0; index < attachments.length; index += 1) {
      if (index > 0) {
        fanoutYieldCount += 1;
        await deferTimelineDataPlaneTurn();
      }
      const attachment = attachments[index]!;
      if (this.isTimelineDataPlaneAttachmentCanceled(attachment)) {
        incrementCounter('ws_bridge_timeline_data_plane_canceled', {
          type: job.meta.type,
          route: job.meta.route,
        });
        continue;
      }
      const serialized = sharedSerialized && attachment.origin !== 'http_request'
        ? {
          ...sharedSerialized,
          json: timelineSerializedForRequestId(
            sharedSerialized.json,
            sharedRequestId,
            attachment.origin === 'browser_request' ? optionalString(attachment.payload.requestId) : undefined,
          ),
          stringifyMs: index === attachments.findIndex((candidate) => candidate === sharedSource)
            ? sharedSerialized.stringifyMs
            : 0,
        }
        : undefined;
      await this.runTimelineDataPlaneAttachment(attachment, meta, {
        ...queue,
        attachmentIndex: index + 1,
        attachmentCount: attachments.length,
        fanoutYieldCount,
      }, serialized);
    }
  }

  private runTimelineDataPlaneAttachment(
    attachment: TimelineDataPlaneAttachment,
    meta: TimelineDataPlaneSendMeta,
    queue: TimelineDataPlaneQueueMetrics,
    sharedSerialized?: { json: string; jsonBytes: number; stringifyMs: number },
  ): void | Promise<void> {
    if (attachment.origin === 'http_request') {
      if (attachment.pending.settled) return;
      const measured = withBridgeActualPayloadBytes(attachment.payload);
      this.settlePendingHttpTimelineRequest(null, attachment.pending, () => attachment.pending.resolve(measured));
      this.logTimelineDataPlaneSend(meta, {
        jsonBytes: optionalNumber(measured.actualPayloadBytes),
        stringifyMs: 0,
        sendWaitMs: 0,
        queue,
      });
      return;
    }

    if (attachment.origin === 'browser_request') {
      const serialized = sharedSerialized ?? this.stringifyTimelineDataPlaneResponse(attachment.payload, meta);
      if (!serialized) {
        if (attachment.socket.readyState === WebSocket.OPEN) {
          safeSend(attachment.socket, JSON.stringify(withBridgeActualPayloadBytes(
            timelineDataPlaneErrorResponse(attachment.payload, meta.type, TIMELINE_REQUEST_ERROR_REASONS.INTERNAL_ERROR),
          )));
        }
        return;
      }
      const sendStart = performance.now();
      return new Promise<void>((resolve) => {
        safeSend(attachment.socket, serialized.json, (err) => {
          this.logTimelineDataPlaneSend(meta, {
            jsonBytes: serialized.jsonBytes,
            stringifyMs: serialized.stringifyMs,
            sendWaitMs: performance.now() - sendStart,
            failed: !!err,
            queue,
          });
          resolve();
        });
      });
    }

    const serialized = sharedSerialized ?? this.stringifyTimelineDataPlaneResponse(attachment.payload, meta);
    if (!serialized) return;
    const sockets = attachment.sockets.filter((socket) => socket.readyState === WebSocket.OPEN);
    if (sockets.length === 0) return;
    const sendStart = performance.now();
    let pendingCallbacks = sockets.length;
    let failed = false;
    return new Promise<void>((resolve) => {
      for (const socket of sockets) {
        safeSend(socket, serialized.json, (err) => {
          pendingCallbacks -= 1;
          failed = failed || !!err;
          if (pendingCallbacks !== 0) return;
          this.logTimelineDataPlaneSend(meta, {
            jsonBytes: serialized.jsonBytes,
            stringifyMs: serialized.stringifyMs,
            sendWaitMs: performance.now() - sendStart,
            failed,
            queue,
          });
          resolve();
        });
      }
    });
  }

  private drainTimelineDataPlaneQueue(): void {
    this.timelineDataPlaneScheduled = false;
    this.pruneCanceledTimelineDataPlaneJobs();
    while (this.timelineDataPlaneActiveJobs.size < TIMELINE_DATA_PLANE_MAX_IN_FLIGHT) {
      const queueDepthBeforeDrain = this.timelineDataPlaneQueueLength;
      const job = this.shiftTimelineDataPlaneJob();
      if (!job) break;
      this.timelineDataPlaneActiveJobs.add(job);
      const queueMetrics: TimelineDataPlaneQueueMetrics = {
        backlogAgeMs: performance.now() - job.enqueuedAt,
        queueDepthAtEnqueue: job.queueDepthAtEnqueue,
        queueDepthBeforeDrain,
        queuedBehindCount: job.queuedBehindCount,
      };
      if (this.isTimelineDataPlaneJobCanceled(job)) {
        incrementCounter('ws_bridge_timeline_data_plane_canceled', {
          type: job.meta.type,
          route: job.meta.route,
        });
        this.finishTimelineDataPlaneJob(job);
        continue;
      }
      if (performance.now() > job.deadlineAt) {
        incrementCounter('ws_bridge_timeline_data_plane_deadline_exceeded', {
          type: job.meta.type,
          route: job.meta.route,
        });
        logger.warn({
          serverId: this.serverId,
          type: job.meta.type,
          route: job.meta.route,
          backlogAgeMs: queueMetrics.backlogAgeMs,
          deadlineMs: Math.max(0, job.deadlineAt - job.enqueuedAt),
        }, 'WsBridge timeline data-plane deadline exceeded');
        this.handleTimelineDataPlaneJobDeadline(job);
        this.finishTimelineDataPlaneJob(job);
        continue;
      }
      void Promise.resolve()
        .then(() => this.runTimelineDataPlaneJob(job, queueMetrics))
        .catch((err) => {
          logger.warn({ serverId: this.serverId, err, type: job.meta.type, route: job.meta.route }, 'WsBridge timeline data-plane delivery failed');
        })
        .finally(() => this.finishTimelineDataPlaneJob(job));
    }
  }

  private stringifyTimelineDataPlaneResponse(
    msg: Record<string, unknown>,
    meta: TimelineDataPlaneSendMeta,
  ): { json: string; jsonBytes: number; stringifyMs: number } | null {
    const stringifyStart = performance.now();
    try {
      const measured = withBridgeActualPayloadBytes(msg);
      const json = JSON.stringify(measured);
      const stringifyMs = performance.now() - stringifyStart;
      const jsonBytes = Buffer.byteLength(json, 'utf8');
      return { json, jsonBytes, stringifyMs };
    } catch (err) {
      incrementCounter('ws_bridge_timeline_data_plane_serialize_error', { type: meta.type, route: meta.route });
      logger.warn({ serverId: this.serverId, err, type: meta.type, route: meta.route }, 'WsBridge failed to serialize timeline data-plane response');
      return null;
    }
  }

  private logTimelineDataPlaneSend(
    meta: TimelineDataPlaneSendMeta,
    timing: {
      jsonBytes?: number;
      stringifyMs?: number;
      sendWaitMs?: number;
      failed?: boolean;
      queue?: TimelineDataPlaneQueueMetrics;
    },
  ): void {
    incrementCounter('ws_bridge_timeline_data_plane_send', {
      type: meta.type,
      route: meta.route,
      result: timing.failed ? 'failed' : 'ok',
    });

    const jsonBytes = timing.jsonBytes ?? 0;
    const stringifyMs = timing.stringifyMs ?? 0;
    const sendWaitMs = timing.sendWaitMs ?? 0;
    const shouldLog = timing.failed
      || jsonBytes >= BRIDGE_TIMELINE_LARGE_PAYLOAD_LOG_BYTES
      || stringifyMs >= BRIDGE_TIMELINE_SLOW_SEND_LOG_MS
      || sendWaitMs >= BRIDGE_TIMELINE_SLOW_SEND_LOG_MS;
    if (!shouldLog) return;

    const payload = {
      serverId: this.serverId,
      type: meta.type,
      route: meta.route,
      dataPlaneClass: 'timeline',
      jsonBytes: timing.jsonBytes,
      stringifyMs: timing.stringifyMs,
      sendWaitMs: timing.sendWaitMs,
      recipientCount: meta.recipientCount,
      requestIdFanoutCount: meta.requestIdFanoutCount,
      httpCallerCount: meta.httpCallerCount,
      broadcastRecipientCount: meta.broadcastRecipientCount,
      chunkCount: meta.chunkCount,
      backlogAgeMs: timing.queue?.backlogAgeMs,
      queueDepthAtEnqueue: timing.queue?.queueDepthAtEnqueue,
      queueDepthBeforeDrain: timing.queue?.queueDepthBeforeDrain,
      queuedBehindCount: timing.queue?.queuedBehindCount,
      attachmentIndex: timing.queue?.attachmentIndex,
      attachmentCount: timing.queue?.attachmentCount,
      fanoutYieldCount: timing.queue?.fanoutYieldCount,
    };
    if (timing.failed) logger.warn(payload, 'WsBridge timeline data-plane send failed');
    else logger.info(payload, 'WsBridge timeline data-plane send');
  }

  private rejectTimelineDataPlaneAttachmentsQueueFull(
    attachments: TimelineDataPlaneAttachment[],
    meta: TimelineDataPlaneSendMeta,
  ): void {
    for (const attachment of attachments) {
      if (attachment.origin === 'browser_request') {
        if (attachment.socket.readyState === WebSocket.OPEN) {
          safeSend(attachment.socket, JSON.stringify(withBridgeActualPayloadBytes(
            timelineDataPlaneErrorResponse(attachment.payload, meta.type, TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL),
          )));
        }
        continue;
      }
      if (attachment.origin === 'http_request') {
        this.settlePendingHttpTimelineRequest(attachment.requestId, attachment.pending, () => {
          attachment.pending.reject(new Error(TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL));
        });
      }
    }
  }

  private enqueueTimelineDataPlaneFanout(
    attachments: TimelineDataPlaneAttachment[],
    meta: TimelineDataPlaneSendMeta,
  ): void {
    const queued = this.enqueueTimelineDataPlaneJob(meta, attachments);
    if (!queued) this.rejectTimelineDataPlaneAttachmentsQueueFull(attachments, meta);
  }

  private collectTimelineSubscriberSockets(sessionName: string): WebSocket[] {
    const sockets: WebSocket[] = [];
    const seen = new Set<WebSocket>();
    // Share-scoped sockets are excluded outright. This path carries
    // `timeline.history` / `replay` / `page` / `detail`, none of which appear
    // in SHARE_SCOPED_DAEMON_MESSAGE_POLICY — the policy default-denies them —
    // yet the sends here never went through filterShareOutgoingJson, so the
    // full payloads (tool arguments, absolute paths, cwd) reached share
    // sockets anyway. Dropping them here restores the policy's own verdict.
    const admit = (ws: WebSocket): boolean => !this.browserShareStates.has(ws);
    for (const [ws, sessions] of this.browserSubscriptions) {
      if (!sessions.has(sessionName) || seen.has(ws) || !admit(ws)) continue;
      seen.add(ws);
      sockets.push(ws);
    }
    for (const [ws, sessions] of this.transportSubscriptions) {
      if (!sessions.has(sessionName) || seen.has(ws) || !admit(ws)) continue;
      seen.add(ws);
      sockets.push(ws);
    }
    return sockets;
  }

  private enqueueTimelineDataPlaneSubscriberSend(sessionName: string, msg: Record<string, unknown>, type: string): void {
    const sockets = this.collectTimelineSubscriberSockets(sessionName);
    if (sockets.length === 0) return;
    const meta: TimelineDataPlaneSendMeta = {
      type,
      route: 'subscriber_fallback',
      recipientCount: sockets.length,
      requestIdFanoutCount: 0,
      httpCallerCount: 0,
      broadcastRecipientCount: sockets.length,
      chunkCount: 1,
    };
    this.enqueueTimelineDataPlaneJob(meta, [{
      origin: 'subscriber_fallback',
      sessionName,
      sockets,
      payload: msg,
      estimatedBytes: estimateTimelineDataPlaneBytes(msg),
    }]);
  }

  /**
   * Apply the same summary projection to request/response backfills that live
   * fanout already applies.  A history response is routed directly to the
   * requesting socket, so it cannot pass through deliverTimelineEventToSubscribers;
   * without this projection a minimized summary window receives streaming text
   * during cold backfill and loses the bytes/finality guarantees of summary mode.
   */
  private shapeTimelineResponseForSocket(
    response: Record<string, unknown>,
    pending: PendingTimelineRequest,
  ): Record<string, unknown> {
    if (pending.mode !== TIMELINE_SUBSCRIPTION_MODES.SUMMARY) return response;
    if (response.type !== TIMELINE_MESSAGES.HISTORY
      && response.type !== TIMELINE_MESSAGES.PAGE
      && response.type !== TIMELINE_MESSAGES.REPLAY) return response;
    if (!Array.isArray(response.events)) return response;
    const inputEvents = response.events;
    const events = inputEvents
      .filter((event): event is Record<string, unknown> => isPlainRecord(event) && this.isTimelineSummaryEvent(event))
      .map((event) => this.summarizeTimelineEvent(event));
    incrementCounter('ws_bridge_timeline_summary_projection', {
      responseType: String(response.type),
      inputEvents: String(inputEvents.length),
      outputEvents: String(events.length),
    });
    return { ...response, events };
  }

  private handleTimelineDataPlaneResponse(msg: Record<string, unknown>, type: string): void {
    const primaryRequestId = optionalString(msg.requestId);
    if (primaryRequestId) {
      const key = this.timelineRequestKeys.get(primaryRequestId);
      const aliases = key ? this.timelineRequestAliases.get(key) : undefined;
      if (key && aliases) {
        msg = { ...msg, requestIds: [...aliases] };
        this.timelineInFlightByKey.delete(key);
        this.timelineRequestAliases.delete(key);
        this.timelineRequestKeys.delete(primaryRequestId);
        for (const alias of aliases) this.timelineRequestKeys.delete(alias);
      }
    }
    const requestIds = timelineResponseRequestIds(msg);
    if (requestIds.length > 0) {
      const socketDeliveries: Array<{ requestId: string; pending: PendingTimelineRequest }> = [];
      const httpDeliveries: Array<{ requestId: string; pending: PendingHttpTimelineRequest }> = [];
      for (const requestId of requestIds) {
        const pendingHttp = this.pendingHttpTimelineRequests.get(requestId);
        if (pendingHttp) {
          clearTimeout(pendingHttp.timer);
          this.pendingHttpTimelineRequests.delete(requestId);
          httpDeliveries.push({ requestId, pending: pendingHttp });
        }

        const pending = this.pendingTimelineRequests.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingTimelineRequests.delete(requestId);
          socketDeliveries.push({ requestId, pending });
        }
      }

      const recipientCount = socketDeliveries.length + httpDeliveries.length;
      if (recipientCount === 0) {
        incrementCounter('ws_bridge_timeline_unrouted_response', { type });
        logger.warn({ serverId: this.serverId, type, requestIdCount: requestIds.length }, 'timeline response missing pending request - dropped');
        return;
      }

      const attachments: TimelineDataPlaneAttachment[] = [
        ...httpDeliveries.map(({ requestId, pending }): TimelineDataPlaneAttachment => ({
          origin: 'http_request',
          requestId,
          pending,
          payload: timelineResponseForRequestId(msg, requestId),
          estimatedBytes: estimateTimelineDataPlaneBytes(msg),
        })),
        ...socketDeliveries.map(({ requestId, pending }): TimelineDataPlaneAttachment => ({
          origin: 'browser_request',
          requestId,
          socket: pending.socket,
          payload: this.shapeTimelineResponseForSocket(
            timelineResponseForRequestId(msg, requestId),
            pending,
          ),
          estimatedBytes: estimateTimelineDataPlaneBytes(msg),
        })),
      ];
      this.enqueueTimelineDataPlaneFanout(attachments, {
        type,
        route: httpDeliveries.length > 0 && socketDeliveries.length === 0 ? 'http_request' : 'browser_request',
        recipientCount,
        requestIdFanoutCount: requestIds.length,
        httpCallerCount: httpDeliveries.length,
        broadcastRecipientCount: 0,
        chunkCount: 1,
      });
      return;
    }

    const sessionName = optionalString(msg.sessionName);
    if (!sessionName) {
      logger.warn({ serverId: this.serverId, type }, 'timeline message missing sessionName - discarded');
      return;
    }

    this.enqueueTimelineDataPlaneSubscriberSend(sessionName, msg, type);
  }

  private pruneSessionGroupCloneContexts(now = Date.now()): void {
    for (const [key, context] of this.sessionGroupCloneContexts.entries()) {
      if (now - context.createdAt > SESSION_GROUP_CLONE_CONTEXT_TTL_MS) {
        this.sessionGroupCloneContexts.delete(key);
      }
    }
    for (const [key, cached] of this.sessionGroupCloneEvents.entries()) {
      if (now - cached.createdAt > SESSION_GROUP_CLONE_CONTEXT_TTL_MS) {
        this.sessionGroupCloneEvents.delete(key);
      }
    }
  }

  registerSessionGroupCloneOperationContext(context: {
    idempotencyKey: string;
    userId: string;
    sourceMainSessionName: string;
  }): void {
    const idempotencyKey = context.idempotencyKey.trim();
    const userId = context.userId.trim();
    const sourceMainSessionName = context.sourceMainSessionName.trim();
    if (!idempotencyKey || !userId || !sourceMainSessionName) return;
    this.pruneSessionGroupCloneContexts();
    this.sessionGroupCloneContexts.set(idempotencyKey, {
      userId,
      sourceMainSessionName,
      createdAt: Date.now(),
    });
  }

  getSessionGroupCloneOperationEvent(idempotencyKey: string): SessionGroupCloneEvent | null {
    const key = idempotencyKey.trim();
    if (!key) return null;
    this.pruneSessionGroupCloneContexts();
    return this.sessionGroupCloneEvents.get(key)?.event ?? null;
  }

  async findExplicitSessionGroupCloneTargetConflict(targetProjectName: string | null | undefined): Promise<string | null> {
    if (typeof targetProjectName !== 'string' || !targetProjectName.trim()) return null;
    const targetMainSessionName = mainSessionNameForProjectSlug(sanitizeProjectName(targetProjectName.trim()));
    if (this.activeMainSessions.has(targetMainSessionName)) return targetMainSessionName;
    if (!this.db) return null;
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
      [this.serverId, targetMainSessionName],
    );
    return row ? targetMainSessionName : null;
  }

  private async getServerVisibleSessionNames(): Promise<string[]> {
    if (!this.db) return [];
    try {
      const sessions = await getDbSessionsByServer(this.db, this.serverId);
      return sessions
        .map((session) => session.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0);
    } catch (err) {
      logger.warn({ err, serverId: this.serverId }, 'session-group clone server-visible session lookup failed');
      return [];
    }
  }

  private rememberSessionGroupCloneOperationEvent(event: SessionGroupCloneEvent): void {
    this.pruneSessionGroupCloneContexts();
    this.sessionGroupCloneEvents.set(event.idempotencyKey, {
      event,
      createdAt: Date.now(),
    });
  }

  private registerMemoryManagementRequest(ws: WebSocket, msg: Record<string, unknown>): string | null {
    if (!isMemoryManagementRequestType(msg.type)) return null;
    const userId = this.browserUserIds.get(ws)?.trim();
    if (!userId) {
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.UNAUTHENTICATED,
        message: 'memory management requests require an authenticated browser session',
        originalType: msg.type,
      }));
      return null;
    }
    const pendingForSocket = [...this.pendingMemoryManagementRequests.values()].filter((pending) => pending.socket === ws).length;
    if (pendingForSocket >= MAX_PENDING_MEMORY_MANAGEMENT_REQUESTS_PER_SOCKET) {
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.TOO_MANY_PENDING_REQUESTS,
        message: 'too many pending memory management requests',
        originalType: msg.type,
      }));
      return null;
    }
    const requestId = typeof msg.requestId === 'string' && msg.requestId.trim()
      ? msg.requestId.trim()
      : null;
    if (!requestId) {
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.MISSING_REQUEST_ID,
        message: 'memory management requests require requestId',
        originalType: msg.type,
      }));
      return null;
    }
    const existing = this.pendingMemoryManagementRequests.get(requestId);
    if (existing) {
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.DUPLICATE_REQUEST_ID,
        message: 'memory management requestId is already pending',
        originalType: msg.type,
        requestId,
      }));
      return null;
    }
    const timer = setTimeout(() => this.pendingMemoryManagementRequests.delete(requestId), 30_000);
    this.pendingMemoryManagementRequests.set(requestId, { socket: ws, timer });
    return requestId;
  }

  private clearPendingMemoryManagementRequest(requestId: string): WebSocket | undefined {
    const pending = this.pendingMemoryManagementRequests.get(requestId);
    if (!pending) return undefined;
    clearTimeout(pending.timer);
    this.pendingMemoryManagementRequests.delete(requestId);
    return pending.socket;
  }

  private failMemoryManagementForward(ws: WebSocket, msg: Record<string, unknown>, requestId: string, error: unknown): void {
    this.clearPendingMemoryManagementRequest(requestId);
    logger.warn({
      serverId: this.serverId,
      type: msg.type,
      requestId,
      error: error instanceof Error ? error.message : String(error),
    }, 'memory management context injection failed');
    safeSend(ws, JSON.stringify({
      type: 'error',
      code: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.CONTEXT_INJECTION_FAILED,
      message: 'memory management request could not be authorized',
      originalType: msg.type,
      requestId,
    }));
  }

  private readMemoryFeatureEnvironmentDefaults(): MemoryFeatureFlagValues {
    const environmentStartupDefault: MemoryFeatureFlagValues = {};
    for (const flag of MEMORY_FEATURE_FLAGS) {
      const key = memoryFeatureFlagEnvKey(flag);
      const raw = process.env[key];
      if (raw != null) environmentStartupDefault[flag] = raw === 'true' || raw === '1';
    }
    return environmentStartupDefault;
  }

  private memoryFeatureLayers(userConfig: MemoryFeatureFlagValues): MemoryFeatureFlagResolutionLayers {
    return {
      persistedConfig: userConfig,
      environmentStartupDefault: this.readMemoryFeatureEnvironmentDefaults(),
    };
  }

  private featureFlagValueSource(flag: MemoryFeatureFlag, layers: MemoryFeatureFlagResolutionLayers): FeatureFlagValueSource {
    if (layers.runtimeConfigOverride?.[flag] !== undefined) return 'runtime_config_override';
    if (layers.persistedConfig?.[flag] !== undefined) return 'persisted_config';
    if (layers.environmentStartupDefault?.[flag] !== undefined) return 'environment_startup_default';
    return 'registry_default';
  }

  private requestedMemoryFeatureFlags(layers: MemoryFeatureFlagResolutionLayers): MemoryFeatureFlagValues {
    const requested: MemoryFeatureFlagValues = {};
    for (const flag of MEMORY_FEATURE_FLAGS) {
      requested[flag] = resolveMemoryFeatureFlagValue(flag, layers);
    }
    return requested;
  }

  private buildMemoryFeatureAdminRecords(userConfig: MemoryFeatureFlagValues) {
    const layers = this.memoryFeatureLayers(userConfig);
    const requested = this.requestedMemoryFeatureFlags(layers);
    const effective = computeEffectiveMemoryFeatureFlags(requested);
    return MEMORY_FEATURE_FLAGS.map((flag) => {
      const definition = getMemoryFeatureFlagDefinition(flag);
      return {
        flag,
        requested: requested[flag] === true,
        enabled: effective[flag],
        source: this.featureFlagValueSource(flag, layers),
        envKey: memoryFeatureFlagEnvKey(flag),
        dependencies: definition.dependencies,
        dependencyBlocked: requested[flag] === true && !effective[flag]
          ? definition.dependencies.filter((dependency) => !effective[dependency])
          : [],
        disabledBehavior: definition.disabledBehavior,
      };
    });
  }

  private collectMemoryFeatureWithDependencies(flag: MemoryFeatureFlag, seen = new Set<MemoryFeatureFlag>()): Set<MemoryFeatureFlag> {
    if (seen.has(flag)) return seen;
    seen.add(flag);
    for (const dependency of getMemoryFeatureFlagDefinition(flag).dependencies) {
      this.collectMemoryFeatureWithDependencies(dependency, seen);
    }
    return seen;
  }

  private async readUserMemoryFeatureFlags(userId: string): Promise<MemoryFeatureFlagValues> {
    if (!this.db) return {};
    return parseMemoryFeatureFlagValuesJson(await getUserPref(this.db, userId, MEMORY_FEATURE_CONFIG_PREF_KEY));
  }

  private async writeUserMemoryFeatureFlags(userId: string, flags: MemoryFeatureFlagValues): Promise<MemoryFeatureFlagValues> {
    if (!this.db) throw new Error('database_unavailable');
    const normalized = parseMemoryFeatureFlagValuesJson(encodeMemoryFeatureFlagValuesJson(flags));
    await setUserPref(this.db, userId, MEMORY_FEATURE_CONFIG_PREF_KEY, encodeMemoryFeatureFlagValuesJson(normalized));
    return normalized;
  }

  private sendMemoryFeatureConfigApply(flags: MemoryFeatureFlagValues): void {
    this.sendToDaemon(JSON.stringify({
      type: MEMORY_FEATURE_CONFIG_MSG.APPLY,
      flags,
    }));
  }

  private async pushUserMemoryFeatureConfigToOnlineDaemons(userId: string, flags: MemoryFeatureFlagValues): Promise<void> {
    const entries = [...WsBridge.instances.values()];
    await Promise.all(entries.map(async (bridge) => {
      if (!bridge.authenticated || !bridge.daemonWs || !bridge.db) return;
      if (bridge.daemonOwnerUserId) {
        if (bridge.daemonOwnerUserId !== userId) return;
      } else {
        const row = await bridge.db.queryOne<{ user_id?: string }>(
          'SELECT user_id FROM servers WHERE id = $1',
          [bridge.serverId],
        ).catch(() => null);
        if (row?.user_id !== userId) return;
      }
      try {
        bridge.sendMemoryFeatureConfigApply(flags);
      } catch (error) {
        logger.warn({ err: error, serverId: bridge.serverId }, 'failed to apply global memory feature config to daemon');
      }
    }));
  }

  /**
   * Identity-over-the-lease access, mirroring the HTTP identity routes
   * (server/src/routes/session-mgmt.ts: resolveSupervisorDefaultsOwner +
   * canonicalSessionIdentityScopeKey): a server member/owner socket, or a
   * share PARTICIPANT whose share covers `sessionName` (never a viewer, read
   * or write), and only for the canonical scope key of THAT session -- so a
   * participant cannot reach another session's or project's identity.
   * Returns that canonical key, or null when access is denied.
   */
  private canonicalIdentityScopeKeyForSocket(
    ws: WebSocket,
    scope: 'project' | 'session' | 'pair',
    sessionName: string,
  ): string | null {
    if (!sessionName) return null;
    const shareState = this.browserShareStates.get(ws);
    if (shareState && !shareStateMayUseIdentity(shareState, sessionName)) return null;
    if (scope === 'session') {
      return sessionIdentitySessionKey(this.serverId, sessionName);
    }
    if (scope === 'pair') {
      return null;
    }
    return this.resolveSessionIdentityProjectKey(sessionName);
  }

  /**
   * Identity-over-lease (phase 2): pure server-side, never touches the
   * daemon. Same access rule as the HTTP identity routes (see
   * canonicalIdentityScopeKeyForSocket); anything else gets `ok: false` and
   * falls back to the HTTP relay path.
   */
  private async handleSessionIdentityResolveQuery(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (!requestId) return;
    const scope = msg.scope === 'project' || msg.scope === 'session' ? msg.scope : null;
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : '';
    const ownerUserId = this.daemonOwnerUserId;
    const scopeKey = scope ? this.canonicalIdentityScopeKeyForSocket(ws, scope, sessionName) : null;
    if (!scope || !ownerUserId || !scopeKey || !this.db) {
      safeSend(ws, JSON.stringify({ type: SESSION_IDENTITY_WS.RESOLVE_RESPONSE, requestId, ok: false }));
      return;
    }
    try {
      const metadata = await getSessionIdentityMetadata(this.db, ownerUserId, scope, scopeKey);
      safeSend(ws, JSON.stringify({
        type: SESSION_IDENTITY_WS.RESOLVE_RESPONSE,
        requestId,
        ok: true,
        scopeKey,
        ...(metadata ? { contentHash: metadata.contentHash, revision: metadata.revision, updatedAt: metadata.updatedAt } : {}),
      }));
    } catch {
      safeSend(ws, JSON.stringify({ type: SESSION_IDENTITY_WS.RESOLVE_RESPONSE, requestId, ok: false }));
    }
  }

  private async handleMemoryFeaturesQuery(ws: WebSocket, msg: Record<string, unknown>): Promise<boolean> {
    if (msg.type !== MEMORY_WS.FEATURES_QUERY) return false;
    const requestId = this.registerMemoryManagementRequest(ws, msg);
    if (!requestId) return true;
    const userId = this.browserUserIds.get(ws)?.trim();
    try {
      const flags = userId ? await this.readUserMemoryFeatureFlags(userId) : {};
      this.clearPendingMemoryManagementRequest(requestId);
      safeSend(ws, JSON.stringify({
        type: MEMORY_WS.FEATURES_RESPONSE,
        requestId,
        records: this.buildMemoryFeatureAdminRecords(flags),
      }));
    } catch (error) {
      this.failMemoryManagementForward(ws, msg, requestId, error);
    }
    return true;
  }

  private async handleMemoryFeaturesSet(ws: WebSocket, msg: Record<string, unknown>): Promise<boolean> {
    if (msg.type !== MEMORY_WS.FEATURES_SET) return false;
    const requestId = this.registerMemoryManagementRequest(ws, msg);
    if (!requestId) return true;
    const userId = this.browserUserIds.get(ws)?.trim();
    const flag = typeof msg.flag === 'string' ? msg.flag : undefined;
    const enabled = msg.enabled;
    const sendSetResponse = (payload: Record<string, unknown>) => {
      this.clearPendingMemoryManagementRequest(requestId);
      safeSend(ws, JSON.stringify({
        type: MEMORY_WS.FEATURES_SET_RESPONSE,
        requestId,
        ...payload,
      }));
    };
    if (!userId) {
      sendSetResponse({ success: false, error: MEMORY_MANAGEMENT_BRIDGE_ERROR_CODES.UNAUTHENTICATED });
      return true;
    }
    if (!isMemoryFeatureFlag(flag) || typeof enabled !== 'boolean') {
      sendSetResponse({
        success: false,
        error: MEMORY_MANAGEMENT_ERROR_CODES.INVALID_FEATURE_FLAG,
        errorCode: MEMORY_MANAGEMENT_ERROR_CODES.INVALID_FEATURE_FLAG,
      });
      return true;
    }
    try {
      const current = await this.readUserMemoryFeatureFlags(userId);
      const updates: MemoryFeatureFlagValues = enabled
        ? Object.fromEntries([...this.collectMemoryFeatureWithDependencies(flag)].map((dependency) => [dependency, true])) as MemoryFeatureFlagValues
        : { [flag]: false };
      const next = await this.writeUserMemoryFeatureFlags(userId, { ...current, ...updates });
      await this.pushUserMemoryFeatureConfigToOnlineDaemons(userId, next);
      const records = this.buildMemoryFeatureAdminRecords(next);
      sendSetResponse({
        success: true,
        flag,
        requested: enabled,
        enabled: records.find((record) => record.flag === flag)?.enabled ?? false,
        records,
      });
    } catch (error) {
      logger.warn({ err: error, serverId: this.serverId, flag }, 'failed to persist global memory feature config');
      sendSetResponse({
        success: false,
        flag,
        requested: enabled,
        error: MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_CONFIG_WRITE_FAILED,
        errorCode: MEMORY_MANAGEMENT_ERROR_CODES.FEATURE_CONFIG_WRITE_FAILED,
      });
    }
    return true;
  }

  private roleFromMembership(role: unknown, elevatedRole: Exclude<MemoryManagementRole, 'user'>): MemoryManagementRole {
    return role === 'owner' || role === 'admin' ? elevatedRole : 'user';
  }

  private async resolveMemoryManagementAuthorization(params: {
    userId: string;
    canonicalRepoId?: string;
    projectDir?: string;
    workspaceId?: string;
    orgId?: string;
  }): Promise<{ role: MemoryManagementRole; boundProjects: MemoryManagementBoundProject[] }> {
    if (!this.db) return { role: 'user', boundProjects: [] };
    const { userId, canonicalRepoId, projectDir, workspaceId, orgId } = params;
    try {
      if (canonicalRepoId) {
        const row = await this.db.queryOne<{ role?: string; workspace_id?: string | null; enterprise_id?: string | null }>(
          `SELECT tm.role, e.workspace_id, e.enterprise_id
             FROM shared_project_enrollments e
             JOIN team_members tm ON tm.team_id = e.enterprise_id AND tm.user_id = $2
            WHERE e.canonical_repo_id = $1
              AND e.status = 'active'
            ORDER BY CASE tm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END
            LIMIT 1`,
          [canonicalRepoId, userId],
        );
        if (typeof row?.role === 'string') {
          return {
            role: this.roleFromMembership(row.role, 'workspace_admin'),
            boundProjects: [{
              projectDir,
              canonicalRepoId,
              workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : undefined,
              orgId: typeof row.enterprise_id === 'string' ? row.enterprise_id : undefined,
            }],
          };
        }
        if (projectDir) {
          const localSession = await this.db.queryOne<{ name?: string }>(
            'SELECT name FROM sessions WHERE server_id = $1 AND project_dir = $2 LIMIT 1',
            [this.serverId, projectDir],
          );
          const localSubSession = localSession ? null : await this.db.queryOne<{ id?: string }>(
            'SELECT id FROM sub_sessions WHERE server_id = $1 AND cwd = $2 AND closed_at IS NULL LIMIT 1',
            [this.serverId, projectDir],
          );
          if (localSession || localSubSession) {
            return {
              role: 'user',
              boundProjects: [{ projectDir, canonicalRepoId }],
            };
          }
        }
        return { role: 'user', boundProjects: [] };
      }

      if (workspaceId) {
        const row = await this.db.queryOne<{ role?: string; enterprise_id?: string | null }>(
          `SELECT tm.role, w.enterprise_id
             FROM shared_context_workspaces w
             JOIN team_members tm ON tm.team_id = w.enterprise_id AND tm.user_id = $2
            WHERE w.id = $1`,
          [workspaceId, userId],
        );
        if (typeof row?.role === 'string') {
          return {
            role: this.roleFromMembership(row.role, 'workspace_admin'),
            boundProjects: [{
              workspaceId,
              orgId: typeof row.enterprise_id === 'string' ? row.enterprise_id : undefined,
            }],
          };
        }
        return { role: 'user', boundProjects: [] };
      }

      if (orgId) {
        const row = await this.db.queryOne<{ role?: string }>(
          'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
          [orgId, userId],
        );
        if (typeof row?.role === 'string') {
          return {
            role: this.roleFromMembership(row.role, 'org_admin'),
            boundProjects: [{ orgId }],
          };
        }
      }
    } catch (error) {
      logger.warn({ err: error, serverId: this.serverId }, 'memory management authorization derivation failed');
    }
    return { role: 'user', boundProjects: [] };
  }

  private async withMemoryManagementContext(ws: WebSocket, msg: Record<string, unknown>, requestId: string): Promise<Record<string, unknown>> {
    const userId = this.browserUserIds.get(ws)?.trim();
    if (!userId) return msg;
    const canonicalRepoId = typeof msg.canonicalRepoId === 'string' && msg.canonicalRepoId.trim()
      ? msg.canonicalRepoId.trim()
      : undefined;
    const projectDir = typeof msg.projectDir === 'string' && msg.projectDir.trim() ? msg.projectDir.trim() : undefined;
    const workspaceId = typeof msg.workspaceId === 'string' && msg.workspaceId.trim() ? msg.workspaceId.trim() : undefined;
    const orgId = typeof msg.orgId === 'string' && msg.orgId.trim()
      ? msg.orgId.trim()
      : (typeof msg.enterpriseId === 'string' && msg.enterpriseId.trim() ? msg.enterpriseId.trim() : undefined);
    const authorization = await this.resolveMemoryManagementAuthorization({ userId, canonicalRepoId, projectDir, workspaceId, orgId });
    const context: AuthenticatedMemoryManagementContext = {
      actorId: userId,
      userId,
      role: authorization.role,
      serverId: this.serverId,
      ...(this.daemonOwnerUserId ? { isServerOwner: this.daemonOwnerUserId === userId } : {}),
      requestId,
      source: 'server_bridge',
      boundProjects: authorization.boundProjects,
    };
    const { [MEMORY_MANAGEMENT_CONTEXT_FIELD]: _ignoredContext, managementContext: _ignoredLegacyContext, ...safeMsg } = msg;
    void _ignoredContext;
    void _ignoredLegacyContext;
    return {
      ...safeMsg,
      [MEMORY_MANAGEMENT_CONTEXT_FIELD]: context,
    };
  }

  // ── Daemon connection ──────────────────────────────────────────────────────

  handleDaemonConnection(ws: WebSocket, db: Database, env: Env, onAuthenticated?: () => void): void {
    this.db = db;
    this.pushEnv = env;
    this.directFileTransferTicketSigningKey = env.JWT_SIGNING_KEY;
    // Production startup already enforces a strong JWT_SIGNING_KEY. Some
    // narrowly-scoped bridge tests and embedded callers intentionally omit it;
    // keep unrelated daemon transport alive while capability signing remains
    // fail-closed unavailable instead of deriving from an undefined value.
    const capabilitySigningKey = typeof env.JWT_SIGNING_KEY === 'string' && env.JWT_SIGNING_KEY.length > 0
      ? env.JWT_SIGNING_KEY
      : null;
    this.capabilityBlobSigningKey = capabilitySigningKey;
    this.capabilityAuthorizationSigner = capabilitySigningKey
      ? createCapabilityAuthorizationSigner(capabilitySigningKey)
      : null;
    // Replace existing daemon connection
    if (this.daemonWs) {
      this.noteAuthenticatedConnectionReplaced();
      const replacedGeneration = this.daemonGeneration;
      void remoteDesktopConsentCancellation.endpointReplaced(
        db,
        this.serverId,
        replacedGeneration,
      ).catch(() => {});
      if (this.daemonOwnerUserId) {
        this.failDisconnectedCapabilityOperations(db, this.daemonOwnerUserId);
      }
      // `ws.close()` completes asynchronously in production. Reject the old
      // generation's request waiters before swapping `daemonWs`; otherwise the
      // old socket's identity-guarded close handler cannot see or drain them.
      this.rejectAllPendingFileTransfers('daemon_disconnected');
      for (const pending of this.pendingTerminalReplayRequests.values()) {
        clearTimeout(pending.timer);
      }
      this.pendingTerminalReplayRequests.clear();
      defaultPortForwardRouter.onDaemonDisconnected(this.serverId, replacedGeneration);
      revokeAllTurnAuthorityGrantsForServer(this.serverId);
      const oldWs = this.daemonWs;
      this.authenticated = false;
      this.closeAllTcpTunnels(1001, 'daemon_replaced');
      this.clearPendingDaemonTunnelAbortsForGeneration(replacedGeneration);
      try { oldWs.close(1001, 'replaced'); } catch { /* ignore */ }
    }
    this.daemonWs = ws;
    // A test double or abrupt transport can emit `close` synchronously while
    // the old socket is being replaced, causing maybeCleanup() to remove this
    // otherwise live bridge before the assignment above. Re-register the same
    // object; this never manufactures ownership because the new socket still
    // has to authenticate and complete durable reconciliation.
    WsBridge.instances.set(this.serverId, this);
    // New connection generation: abandon any pending exec bound to a prior
    // generation (they resolve as indeterminate) so a reconnect never delivers a
    // stale result to a new waiter (10.6).
    this.daemonGeneration++;
    const connectionGeneration = this.daemonGeneration;
    this.lastSentCronExecutionByJob.clear();
    // `daemon.hello.helloEpoch` is process-local and restarts from one after a
    // daemon upgrade.  Scope the cached capability advertisement to this exact
    // transport generation: when a replacement socket closes asynchronously,
    // its identity-guarded close handler cannot clear the old cache after
    // `daemonWs` has already moved to `ws`.  Retaining it would make the new
    // process's lower hello epoch look stale forever, leaving browsers on the
    // pre-upgrade capability snapshot even though the new daemon is healthy.
    this.daemonP2pWorkflowCapabilities = null;
    this.pendingPreAuthDaemonHello = null;
    this.pendingClaimTransition = null;
    this.claimUpdatedSentGeneration = null;
    this.remoteDesktopAuthorityReadyGeneration = null;
    this.localPasswordGenerationQueue = null;
    this.directFileTransferRouter.setDaemonGeneration(connectionGeneration);
    this.remoteDesktopRouter.setDaemonGeneration(connectionGeneration);
    this.machineTerminalRouter.setDaemonGeneration(connectionGeneration);
    abandonPriorGenerations(this.serverId, this.daemonGeneration);
    // Invalidate every pending peer-audit response route: the prior daemon
    // is gone, and any reply that arrives for it must not be delivered to a
    // browser that has since reconnected.
    this.peerAuditRouter.setDaemonGeneration(this.daemonGeneration);
    this.rejectAllPendingAgyBankedResetsRequests(AGY_BANKED_RESETS_ERROR.OFFLINE);
    this.resolvePendingRestAskAnswersOffline(this.daemonGeneration);
    abandonComputerUsePriorGenerations(this.serverId, this.daemonGeneration);
    abandonCollabHistoryPriorGenerations(this.serverId, this.daemonGeneration);
    this.authenticated = false;
    this.daemonAuthenticatedAt = 0;
    this.lastCapabilityRevisionSent = 0;
    this.capabilitySyncInitialized = false;
    this.lastCapabilityHeartbeatRefreshAt = 0;
    this.activeCapabilityOperations.clear();
    this.remoteDesktopNodeContextCache = null;
    this.remoteDesktopNodeContextLastUnavailableGeneration = null;
    this.remoteDesktopNodeContextInFlight = null;
    this.resetHeartbeatDbPersistenceState(null);
    this.controlledNodeCapabilities.clear();
    // New connection: drop any auth promise from a prior connection so
    // late-arriving messages don't await a stale (and possibly resolved
    // for a different `ws`) auth.
    this.authPromise = null;
    this.credentialPromise = null;
    this.upgradeBlockedSyncRequiredGeneration = null;
    this.upgradeBlockedSyncCompleteGeneration = null;
    this.controlledNodeHeartbeatAckedGeneration = 0;
    this.daemonSupportsRestartResponse = false;
    this.daemonSupportsCloudDocSummaryAck = false;
    this.supportedSharedContextRuntimeBackends = null;

    // Auth timeout
    this.authTimer = setTimeout(() => {
      if (!this.authenticated) {
        logger.warn({ serverId: this.serverId }, 'Daemon auth timeout');
        ws.close(4001, 'auth_timeout');
      }
    }, AUTH_TIMEOUT_MS);

    ws.on('message', async (data, isBinary) => {
      // A replaced socket can still emit already-buffered frames while ws is in
      // CLOSING. Never let those frames borrow the replacement connection's
      // authenticated/shared bridge state.
      if (this.daemonWs !== ws || this.daemonGeneration !== connectionGeneration) return;

      // Handle binary raw PTY frames
      if (isBinary) {
        // Binary PTY data is a FULL-daemon claimed capability. Never route
        // unauthenticated bytes, and never let a CONTROLLED or UNCLAIMED node
        // bypass the text-frame allowlist by switching WebSocket opcode.
        if (!this.authenticated || this.daemonNodeRole === NODE_ROLE.CONTROLLED || this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
          if (this.authenticated) {
            if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
              WsBridge.controlledInboundDropped++;
            } else {
              WsBridge.unclaimedInboundDropped++;
            }
          }
          return;
        }
        this.routeBinaryFrame(data as Buffer);
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse((data as Buffer).toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      // Audit fix (78-server reconnect-storm) — wait for any in-flight
      // auth handshake before evaluating `this.authenticated`. Without
      // this, `daemon.hello` (sent back-to-back with `auth` by every
      // daemon) raced the auth DB lookup and was rejected with
      // `ws.close(4001, 'auth_required')` even though auth was about to
      // succeed milliseconds later. See `authPromise` field doc above.
      // A controlled node's heartbeat is what its watchdog counts as the auth ack, and the node gives a socket up
      // after 30 s without any server frame. It therefore waits only for THIS connection's own credential check,
      // never for the remote-desktop tail behind `authPromise` (up to 35 s on a restarted node with a live route).
      // Every other frame still waits for the complete chain below, and a connection that was replaced or whose
      // credentials failed falls through to the unchanged paths: it is never acknowledged.
      if (msg.type === 'heartbeat' && this.credentialPromise && this.authPromise) {
        const pendingCredential = this.credentialPromise;
        try { await pendingCredential; } catch { /* resolves, never rejects */ }
        if (this.daemonWs !== ws || this.daemonGeneration !== connectionGeneration) return;
        if (this.authenticated && this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
          this.acknowledgeControlledNodeHeartbeat(msg, ws, db, connectionGeneration);
          return;
        }
      }
      if (
        msg.type === P2P_WORKFLOW_MSG.DAEMON_HELLO
        && this.authPromise
        && !this.authenticated
      ) {
        this.pendingPreAuthDaemonHello = { ws, generation: connectionGeneration, msg };
        return;
      }
      if (this.authPromise) {
        const pendingAuth = this.authPromise;
        try { await pendingAuth; } catch { /* ignore — closed below */ }
        // The connection may have been closed while we awaited (auth
        // failed / timed out / replaced). Bail out before processing.
        if (this.daemonWs !== ws || this.daemonGeneration !== connectionGeneration) return;
      }

      if (!this.authenticated) {
        if (msg.type !== 'auth' || typeof msg.token !== 'string' || typeof msg.serverId !== 'string') {
          ws.close(4001, 'auth_required');
          return;
        }
        if (this.authTimer) clearTimeout(this.authTimer);

        // Capture the auth flow in `authPromise` so concurrent message
        // handlers (the `daemon.hello` that arrives ~1 ms after `auth`)
        // can `await` it instead of racing the DB lookup. The promise
        // ALWAYS resolves (never rejects) — failure modes are signaled
        // via `ws.close()` + `this.daemonWs = null`, which the awaiting
        // handlers detect with their `daemonWs !== ws` bail-out check.
        // Resolving (vs rejecting) avoids unhandled-rejection warnings
        // when no concurrent handler is currently awaiting.
        let resolveAuth!: () => void;
        const localAuthPromise = new Promise<void>((res) => { resolveAuth = res; });
        this.authPromise = localAuthPromise;
        // First half of the barrier (see `credentialPromise`): created synchronously, with `authPromise`, so a
        // heartbeat sent in the same breath as the auth frame can find it.
        let resolveCredential!: () => void;
        const localCredentialPromise = new Promise<void>((res) => { resolveCredential = res; });
        this.credentialPromise = localCredentialPromise;
        const authStartedAt = Date.now();
        const isCurrentAuthConnection = (): boolean =>
          this.daemonWs === ws && this.daemonGeneration === connectionGeneration;
        const finishLocalAuth = (): void => {
          resolveCredential();
          resolveAuth();
          // A replacement connection owns a different auth promise. A stale
          // continuation may release only its own waiters; it must never clear
          // the replacement's auth barrier.
          if (this.authPromise === localAuthPromise) {
            this.authPromise = null;
          }
          if (this.credentialPromise === localCredentialPromise) {
            this.credentialPromise = null;
          }
        };

        if (this.controlledAbiPromotionPromise) {
          await this.controlledAbiPromotionPromise;
          if (!isCurrentAuthConnection()) {
            finishLocalAuth();
            return;
          }
        }
        const authStartPromotionSeq = this.controlledAbiPromotionSeq;
        const authStartPromotionCommitSeq = this.controlledAbiPromotionCommitSeq;
        const tokenHash = sha256Hex(msg.token);
        const lookupStartedAt = Date.now();
        let server: {
          token_hash: string;
          user_id?: string;
          name?: string | null;
          node_role?: string | null;
          revoked_at?: number | null;
          os?: string | null;
          arch?: string | null;
          node_id?: string | null;
          abi_profile?: unknown;
          claim_state?: string | null;
          owner_status?: string | null;
          controlled_upgrade_status?: string | null;
          controlled_upgrade_target_version?: string | null;
          controlled_upgrade_reason?: string | null;
          controlled_worker_refresh_attempt_id?: string | null;
          controlled_worker_refresh_phase?: string | null;
          controlled_worker_refresh_installed_version?: string | null;
          controlled_worker_refresh_target_version?: string | null;
          controlled_worker_refresh_artifact_sha256?: string | null;
          controlled_worker_refresh_reason?: string | null;
          controlled_worker_refresh_recorded_at?: number | null;
        } | null = null;
        try {
          server = await db.queryOne<{
            token_hash: string;
            user_id?: string;
            node_role?: string | null;
            revoked_at?: number | null;
            os?: string | null;
            arch?: string | null;
            node_id?: string | null;
            abi_profile?: unknown;
            claim_state?: string | null;
            owner_status?: string | null;
            controlled_upgrade_status?: string | null;
            controlled_upgrade_target_version?: string | null;
            controlled_upgrade_reason?: string | null;
          }>(
            `SELECT token_hash, user_id, name, node_role, revoked_at, os, arch, node_id, abi_profile, claim_state,
                    (SELECT u.status FROM users u WHERE u.id = servers.user_id) AS owner_status,
                    controlled_upgrade_status, controlled_upgrade_target_version, controlled_upgrade_reason,
                    controlled_worker_refresh_attempt_id, controlled_worker_refresh_phase,
                    controlled_worker_refresh_installed_version, controlled_worker_refresh_target_version,
                    controlled_worker_refresh_artifact_sha256, controlled_worker_refresh_reason,
                    controlled_worker_refresh_recorded_at
               FROM servers WHERE id = $1`,
            [this.serverId],
          );
        } catch (err) {
          const stillCurrent = isCurrentAuthConnection();
          finishLocalAuth();
          if (!stillCurrent) return;
          throw err;
        }
        const lookupMs = Date.now() - lookupStartedAt;
        // The DB lookup is the first asynchronous auth boundary. A replacement
        // may have installed a new socket and auth promise while it was pending.
        // Never let the stale continuation overwrite generation-bound state.
        if (!isCurrentAuthConnection()) {
          finishLocalAuth();
          return;
        }

        if (!server || server.token_hash !== tokenHash) {
          logger.warn({ serverId: this.serverId }, 'Daemon auth failed');
          ws.close(4001, 'auth_failed');
          finishLocalAuth();
          return;
        }

        // A revoked credential is denied at the WS entry point too (10.3).
        if (server.revoked_at != null) {
          logger.warn({ serverId: this.serverId }, 'Daemon auth rejected: revoked');
          ws.close(4003, 'revoked');
          finishLocalAuth();
          return;
        }

        // A daemon acts as its owner: when the owner's account is disabled (or still pending) the credential is refused,
        // EXCEPT an anonymous self-enrolled `unclaimed` device owned by the non-loginable sentinel `ANONYMOUS_USER_ID`,
        // which stays isolated to heartbeat + remote desktop signaling until claimed via QR auth.
        const isUnclaimedAnonymous = server.claim_state === SERVER_CLAIM_STATE.UNCLAIMED
          && server.user_id === ANONYMOUS_USER_ID;
        if (!isUnclaimedAnonymous && !isUserStatusActive(server.owner_status)) {
          logger.warn({ serverId: this.serverId }, 'Daemon auth rejected: owner account is not active');
          ws.close(ACCOUNT_WS_CLOSE_CODE, userStatusDenialCode(server.owner_status ?? USER_STATUS.DISABLED));
          finishLocalAuth();
          return;
        }

        const resolvedRole = server.node_role === NODE_ROLE.CONTROLLED ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL;
        const resolvedControlledCapabilities = resolvedRole === NODE_ROLE.CONTROLLED
          ? parseAdvertisedControlledNodeCapabilities(msg.capabilities)
          : { ok: true as const, value: [] as const };
        if (!resolvedControlledCapabilities.ok && resolvedRole === NODE_ROLE.CONTROLLED) {
          // Wait until ABI validation runs before emitting capability close if ABI is already invalid.
        }
        let resolvedControlledAbiProfile: ControlledNodeAbiProfile = CONTROLLED_NODE_ABI_MODERN;
        if (resolvedRole === NODE_ROLE.CONTROLLED) {
          if (
            this.controlledAbiPromotionPromise
            || this.controlledAbiPromotionSeq !== authStartPromotionSeq
            || this.controlledAbiPromotionCommitSeq !== authStartPromotionCommitSeq
          ) {
            if (this.controlledAbiPromotionPromise) {
              await this.controlledAbiPromotionPromise;
              if (!isCurrentAuthConnection()) {
                finishLocalAuth();
                return;
              }
            }
            const freshRow = await db.queryOne<{
              node_role?: string | null;
              abi_profile?: unknown;
              revoked_at?: unknown;
            }>(
              'SELECT node_role, abi_profile, revoked_at FROM servers WHERE id = $1 LIMIT 1',
              [this.serverId],
            ).catch(() => null);
            if (!isCurrentAuthConnection()) {
              finishLocalAuth();
              return;
            }
            if (!freshRow || freshRow.revoked_at != null) {
              ws.close(4003, 'revoked');
              finishLocalAuth();
              return;
            }
            if (freshRow.node_role !== NODE_ROLE.CONTROLLED) {
              ws.close(4002, 'abi_profile_mismatch');
              finishLocalAuth();
              return;
            }
            server.abi_profile = freshRow.abi_profile;
          }
          const rawStoredProfile = server.abi_profile;
          const storedProfile = rawStoredProfile === null || rawStoredProfile === undefined
            ? CONTROLLED_NODE_ABI_MODERN
            : normalizeControlledNodeAbiProfile(rawStoredProfile);
          const advertisedProfile = normalizeControlledNodeAbiProfile(msg[CONTROLLED_NODE_ABI_PROFILE_FIELD]);
          if (!storedProfile || !advertisedProfile) {
            ws.close(4002, 'abi_profile_mismatch');
            finishLocalAuth();
            return;
          }
          const needsEdgePromotion = advertisedProfile === CONTROLLED_NODE_ABI_EDGE
            && storedProfile !== CONTROLLED_NODE_ABI_EDGE;
          if (!needsEdgePromotion && advertisedProfile !== storedProfile) {
            ws.close(4002, 'abi_profile_mismatch');
            finishLocalAuth();
            return;
          }
          // Validate the entire controlled auth contract before persisting an
          // ABI profile promotion in DB so rejected frames never mutate state.
          if (!resolvedControlledCapabilities.ok) {
            logger.warn({ serverId: this.serverId }, 'Controlled daemon auth rejected: invalid capabilities');
            ws.close(4002, 'invalid_capabilities');
            finishLocalAuth();
            return;
          }
          if (needsEdgePromotion) {
            if (!isCurrentAuthConnection()) {
              finishLocalAuth();
              return;
            }
            this.controlledAbiPromotionSeq += 1;
            let resolvePromotion!: () => void;
            const promotionLock = new Promise<void>((res) => { resolvePromotion = res; });
            this.controlledAbiPromotionPromise = promotionLock;
            try {
              let promotionResult: { changes: number };
              try {
                promotionResult = await db.execute(
                  `UPDATE servers
                      SET abi_profile = $2
                    WHERE id = $1
                      AND node_role = $3
                      AND (abi_profile IS NULL OR abi_profile IN ($4, $5))
                      AND revoked_at IS NULL`,
                  [
                    this.serverId,
                    CONTROLLED_NODE_ABI_EDGE,
                    NODE_ROLE.CONTROLLED,
                    CONTROLLED_NODE_ABI_MODERN,
                    CONTROLLED_NODE_ABI_GLIBC217,
                  ],
                );
              } catch (err) {
                if (!isCurrentAuthConnection()) {
                  finishLocalAuth();
                  return;
                }
                logger.warn({ err, serverId: this.serverId }, 'Controlled daemon auth aborted: failed to persist edge abi_profile promotion');
                ws.close(1011, 'auth_error');
                finishLocalAuth();
                return;
              }
              let promotionCommitted = promotionResult.changes === 1;
              if (!promotionCommitted) {
                const freshRow = await db.queryOne<{
                  node_role?: string | null;
                  abi_profile?: unknown;
                  revoked_at?: unknown;
                }>(
                  'SELECT node_role, abi_profile, revoked_at FROM servers WHERE id = $1 LIMIT 1',
                  [this.serverId],
                ).catch(() => null);
                if (
                  freshRow
                  && freshRow.revoked_at == null
                  && freshRow.node_role === NODE_ROLE.CONTROLLED
                  && normalizeControlledNodeAbiProfile(freshRow.abi_profile) === CONTROLLED_NODE_ABI_EDGE
                ) {
                  promotionCommitted = true;
                }
              }
              if (promotionCommitted) {
                this.controlledAbiPromotionCommitSeq += 1;
              }
              if (!isCurrentAuthConnection()) {
                if (
                  promotionCommitted
                  && this.daemonWs
                  && this.daemonWs !== ws
                  && this.authenticated
                  && this.daemonNodeRole === NODE_ROLE.CONTROLLED
                  && this.daemonControlledAbiProfile !== CONTROLLED_NODE_ABI_EDGE
                ) {
                  logger.warn({ serverId: this.serverId }, 'Closing incompatible legacy controlled connection after overlapping edge promotion');
                  try { this.daemonWs.close(4002, 'abi_profile_mismatch'); } catch { /* already closing */ }
                }
                finishLocalAuth();
                return;
              }
              if (!promotionCommitted) {
                logger.warn({ serverId: this.serverId }, 'Controlled daemon auth aborted: edge abi_profile promotion rejected by authoritative row');
                ws.close(4002, 'abi_profile_mismatch');
                finishLocalAuth();
                return;
              }
              server.abi_profile = CONTROLLED_NODE_ABI_EDGE;
              resolvedControlledAbiProfile = CONTROLLED_NODE_ABI_EDGE;
            } finally {
              if (this.controlledAbiPromotionPromise === promotionLock) {
                this.controlledAbiPromotionPromise = null;
              }
              resolvePromotion();
            }
          } else {
            resolvedControlledAbiProfile = storedProfile;
          }
        }
        if (!isCurrentAuthConnection()) {
          finishLocalAuth();
          return;
        }
        const validatedControlledCapabilities = resolvedControlledCapabilities.ok ? resolvedControlledCapabilities.value : [];
        // node_role is authoritative from the DB; any client-declared `nodeRole`
        // in the auth frame is IGNORED (10.2). A controlled node's WS is only a
        // presence/heartbeat + MACHINE_EXEC_RESULT surface.
        const pendingClaimForGen = this.pendingClaimTransition?.generation === connectionGeneration
          ? this.pendingClaimTransition
          : null;
        this.daemonNodeRole = resolvedRole;
        this.daemonClaimState = pendingClaimForGen
          ? SERVER_CLAIM_STATE.CLAIMED
          : (isUnclaimedAnonymous ? SERVER_CLAIM_STATE.UNCLAIMED : SERVER_CLAIM_STATE.CLAIMED);
        this.daemonControlledAbiProfile = resolvedControlledAbiProfile;
        if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
          this.closeAllTcpTunnels(1008, 'controlled_node_denied');
        }
        if (this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
          this.closeAllTcpTunnels(1008, 'server_unclaimed');
          for (const bs of [...this.browserSockets]) {
            try { bs.close(1008, 'server_unclaimed'); } catch { /* ignore */ }
            this.browserSockets.delete(bs);
          }
        }
        this.daemonOwnerUserId = pendingClaimForGen
          ? pendingClaimForGen.userId
          : (typeof server.user_id === 'string' ? server.user_id : null);
        this.lastUserIdentityPublishAttemptPushed = 0;
        const baseServerName = typeof server.name === 'string' && server.name.trim() ? server.name.trim() : null;
        this.serverName = pendingClaimForGen?.serverName?.trim()
          ? pendingClaimForGen.serverName.trim()
          : baseServerName;
        const normalizedServerOs = normalizeControlledNodeOsAlias(server.os);
        this.daemonControlledOs = this.daemonNodeRole === NODE_ROLE.CONTROLLED
          && normalizedServerOs
          && isControlledNodeOs(normalizedServerOs)
          ? normalizedServerOs
          : null;
        this.daemonControlledArch = this.daemonNodeRole === NODE_ROLE.CONTROLLED
          ? (typeof msg.runtimeArch === 'string' && isControlledNodeArch(msg.runtimeArch)
            ? msg.runtimeArch
            : typeof server.arch === 'string' && isControlledNodeArch(server.arch)
              ? server.arch
              : null)
          : null;
        const winTransitionAuthScope = this.daemonNodeRole === NODE_ROLE.CONTROLLED
          && hasWindowsControlledNodeTransitionConfig()
          && isWindowsControlledNodeOs(this.daemonControlledOs);
        this.controlledNodeTransitionConfirmedSync = null;
        this.controlledNodeTransitionAuthGenToken = null;
        if (winTransitionAuthScope) {
          this.controlledNodeArtifactAvailable = false;
          this.controlledNodeArtifactUnavailableReason = WINDOWS_TRANSITION_UNAVAILABLE_ERROR;
          this.controlledNodeArtifactTargetVersion = null;
          this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
          this.controlledNodeTransitionVersionSyncUnproven = true;
          this.controlledNodeTransitionAuthGenToken = randomUUID();
        } else {
          this.controlledNodeArtifactAvailable = true;
          this.controlledNodeArtifactUnavailableReason = null;
          this.controlledNodeArtifactTargetVersion = null;
          this.controlledNodeTransitionDbWritePendingGeneration = null;
          this.controlledNodeTransitionVersionSyncUnproven = false;
        }
        this.controlledNodeBridgedToEdge = false;
        this.daemonControlledNodeId = this.daemonNodeRole === NODE_ROLE.CONTROLLED ? parseControlledNodeId(server.node_id) : null;
        const supportsUpgradeBlockedSync = this.daemonNodeRole === NODE_ROLE.FULL
          && msg[DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.AUTH_REVISION_FIELD]
            === DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION;
        this.upgradeBlockedSyncRequiredGeneration = supportsUpgradeBlockedSync
          ? connectionGeneration
          : null;
        this.upgradeBlockedSyncCompleteGeneration = supportsUpgradeBlockedSync
          ? null
          : connectionGeneration;
        this.daemonSupportsRestartResponse = this.daemonNodeRole === NODE_ROLE.FULL
          && msg.supportsSessionRestartResponse === true;
        this.daemonSupportsCloudDocSummaryAck = this.daemonNodeRole === NODE_ROLE.FULL
          && msg.supportsCloudDocSummaryAck === true;
        this.controlledNodeCapabilities = new Set(validatedControlledCapabilities);
        if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
          const persistedStatus = typeof server.controlled_upgrade_status === 'string'
            && Object.values(CONTROLLED_NODE_UPGRADE_STATUS).includes(
              server.controlled_upgrade_status as ControlledNodeUpgradeStatus,
            )
            ? server.controlled_upgrade_status as ControlledNodeUpgradeStatus
            : CONTROLLED_NODE_UPGRADE_STATUS.CURRENT;
          // An UPGRADING marker is only a durable observation of the previous
          // socket. A fresh auth with the old version must be allowed to retry
          // once at this new authoritative idle boundary.
          this.autoUpgradeStatus = persistedStatus === CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
            ? CONTROLLED_NODE_UPGRADE_STATUS.AVAILABLE
            : persistedStatus;
          this.autoUpgradeTargetVersion = typeof server.controlled_upgrade_target_version === 'string'
            ? server.controlled_upgrade_target_version
            : null;
          this.autoUpgradeReason = typeof server.controlled_upgrade_reason === 'string'
            ? server.controlled_upgrade_reason
            : null;
          this.controlledNodeWorkerRefreshStatus = server.controlled_worker_refresh_attempt_id
            && server.controlled_worker_refresh_phase
            && typeof server.controlled_worker_refresh_recorded_at === 'number'
            ? {
              type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
              attemptId: server.controlled_worker_refresh_attempt_id,
              phase: server.controlled_worker_refresh_phase as ControlledNodeWorkerRefreshStatusMessage['phase'],
              ...(server.controlled_worker_refresh_installed_version ? { installedVersion: server.controlled_worker_refresh_installed_version } : {}),
              ...(server.controlled_worker_refresh_target_version ? { targetVersion: server.controlled_worker_refresh_target_version } : {}),
              ...(server.controlled_worker_refresh_artifact_sha256 ? { artifactSha256: server.controlled_worker_refresh_artifact_sha256 } : {}),
              ...(server.controlled_worker_refresh_reason ? { reason: server.controlled_worker_refresh_reason } : {}),
              recordedAt: server.controlled_worker_refresh_recorded_at,
            }
            : null;
        }
        this.resetLegacyUpgradeRescueForGeneration(connectionGeneration);
        this.clearAutoBootstrapVerifyRetryTimer();
        this.authenticated = true;
        this.daemonAuthenticatedAt = Date.now();
        defaultPortForwardRouter.onDaemonConnected(this.serverId, connectionGeneration);
        this.daemonVersion = typeof msg.daemonVersion === 'string' ? msg.daemonVersion : null;
        const advertisedRuntimeBackends = Array.isArray(msg[SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.AUTH_BACKENDS_FIELD])
          ? (msg[SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.AUTH_BACKENDS_FIELD] as unknown[])
              .filter((entry): entry is string => typeof entry === 'string')
              .map((entry) => entry.trim())
              .filter(Boolean)
          : [];
        this.supportedSharedContextRuntimeBackends = advertisedRuntimeBackends.length > 0
          ? advertisedRuntimeBackends
          : [...LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS];
        this.recentTextBySession.clear();
        this.liveActivityCompletedTextBySession.clear();
        this.liveActivityStreamingTextBySession.clear();
        this.liveActivityLastStreamingPushAtBySession.clear();
        this.liveActivityStartedAtBySession.clear();
        this.liveActivityExcludedRecentEventIds.clear();
        this.liveActivityLastTerminalTsBySession.clear();
        if (this.db) {
          void flushSessionTextTailCacheForServer(this.db, this.serverId).catch((err) =>
            logger.warn({ err, serverId: this.serverId }, 'Failed to flush session_text_tail_cache on disconnect'),
          );
        }
        this.incognitoSessions.clear();
        this.pendingIncognitoSubSessionStarts.clear();
        this.incognitoSubSessionMetadata.clear();
        this.rejectedIncognitoSubSessions.clear();
        this.clearPendingIdlePushes();
        this.resolvePendingRestAskAnswersOffline();
        abandonAllCollabHistoryForTarget(this.serverId);
        this.pendingLiveActivityQuestions.clear();
        clearPendingLiveActivityWaitsForServer(this.serverId);
        this.activeMainSessions.clear();
        this.activeSubSessions.clear();
        this.invalidateSessionOwnershipCache();
        this.invalidateSessionAgentTypeCache();
        this.hasActiveMainSessionSnapshot = false;
        // This connection's own credentials are verified: a controlled node's heartbeat may be acknowledged now.
        let activeRemoteDesktopRoutes: RemoteDesktopActiveRouteSummary[] = [];
        if (msg.activeRemoteDesktopRoutes !== undefined) {
          const parsedActiveRoutes = validateRemoteDesktopActiveRoutesList(msg.activeRemoteDesktopRoutes);
          if (parsedActiveRoutes.ok) {
            activeRemoteDesktopRoutes = parsedActiveRoutes.value;
          } else {
            logger.warn({ serverId: this.serverId }, 'Ignoring invalid activeRemoteDesktopRoutes in auth');
          }
        }
        if (activeRemoteDesktopRoutes.length > 0) {
          this.remoteDesktopRouter.registerReattachableRoutes(activeRemoteDesktopRoutes, connectionGeneration);
        }
        const preserveRoutes: RemoteDesktopPreservedRouteRef[] = activeRemoteDesktopRoutes.map((route) => ({
          routeId: route.sessionId,
          ...(route.routeGeneration === undefined ? {} : { routeGeneration: route.routeGeneration }),
        }));
        const credentialMs = Date.now() - authStartedAt;
        resolveCredential();
        // The legacy reconciler closes every process-lost route. It runs only when no in-memory route was
        // recovered by a privacy-fenced transparent replacement (which it would destroy). Bounded wait, background
        // completion and retry: see awaitRemoteDesktopReconcileForAuth.
        const phases: { reconcileMs: number | null; revalidateMs: number | null } = { reconcileMs: null, revalidateMs: null };
        const reconcileStartedAt = Date.now();
        const reconcileDone = await this.awaitRemoteDesktopReconcileForAuth(
          connectionGeneration,
          isCurrentAuthConnection,
          phases,
          preserveRoutes,
        );
        const reconcileWaitedMs = Date.now() - reconcileStartedAt;
        const contextStartedAt = Date.now();
        await this.sendRemoteDesktopNodeContext(db, ws, connectionGeneration);
        const contextMs = Date.now() - contextStartedAt;
        if (!isCurrentAuthConnection()) {
          finishLocalAuth();
          return;
        }
        const authTimings = {
          lookupMs,
          credentialMs,
          // A step that is still running when authentication completes is reported as the time waited so far.
          reconcileMs: phases.reconcileMs ?? reconcileWaitedMs,
          revalidateMs: phases.revalidateMs ?? (phases.reconcileMs === null ? 0 : Math.max(0, reconcileWaitedMs - phases.reconcileMs)),
          reconcilePending: !reconcileDone,
          contextMs,
          totalMs: Date.now() - authStartedAt,
        };
        logger.info({ serverId: this.serverId, daemonVersion: this.daemonVersion, ...authTimings }, 'Daemon authenticated');
        if (authTimings.totalMs > DAEMON_AUTH_SLOW_PHASE_MS
          || authTimings.lookupMs > DAEMON_AUTH_SLOW_PHASE_MS
          || authTimings.reconcileMs > DAEMON_AUTH_SLOW_PHASE_MS
          || authTimings.revalidateMs > DAEMON_AUTH_SLOW_PHASE_MS
          || authTimings.contextMs > DAEMON_AUTH_SLOW_PHASE_MS) {
          logger.warn({ serverId: this.serverId, daemonVersion: this.daemonVersion, ...authTimings }, 'slow daemon auth');
        }
        onAuthenticated?.();

        this.lastHeartbeatReceivedAt = Date.now();
        this.controlledNodeRuntimeArch = this.daemonNodeRole === NODE_ROLE.CONTROLLED
          && typeof msg.runtimeArch === 'string'
          && isControlledNodeArch(msg.runtimeArch)
          ? msg.runtimeArch
          : null;
        const authPersistTargetVersion = WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion);
        let winTransitionAuthGenerationToken: string | null = null;
        if (winTransitionAuthScope) {
          if (!this.isControlledNodeTransitionVersionConfirmed()) {
            this.controlledNodeArtifactAvailable = false;
            this.controlledNodeArtifactUnavailableReason = WINDOWS_TRANSITION_UNAVAILABLE_ERROR;
            this.controlledNodeArtifactTargetVersion = null;
            this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
            this.controlledNodeTransitionVersionSyncUnproven = true;
          }
          if (!this.controlledNodeTransitionAuthGenToken) {
            this.controlledNodeTransitionAuthGenToken = randomUUID();
          }
          const needsTransition = evaluateWindowsControlledNodeTransition({
            nodeRole: this.daemonNodeRole,
            os: this.daemonControlledOs,
            daemonVersion: this.daemonVersion,
          }).required;
          winTransitionAuthGenerationToken = !needsTransition ? this.controlledNodeTransitionAuthGenToken : null;
        }
        const authHeartbeatPersist = this.persistHeartbeatIfDue(db, connectionGeneration, this.daemonVersion, {
          ws,
          force: true,
          clearDaemonVersion: winTransitionAuthScope,
          ...(winTransitionAuthScope ? { controlledTransitionAuthGeneration: winTransitionAuthGenerationToken } : {}),
          controlledCapabilities: this.daemonNodeRole === NODE_ROLE.CONTROLLED ? [...this.controlledNodeCapabilities] : undefined,
          // Validated before it is stored: this column is read by artifact
          // selection, and an unrecognised value is worse than the stale one
          // it would replace.
          runtimeArch: this.controlledNodeRuntimeArch,
          logLabel: 'Failed to update heartbeat on auth',
        });
        const postAuthTasks: Array<Promise<void>> = [];
        if (winTransitionAuthScope) {
          postAuthTasks.push((async () => {
            // Complete generation-constrained DB persistence and check affected rows
            // BEFORE publishing this connection as upgrade-ready.
            const persistedOk = await authHeartbeatPersist;
            if (!isCurrentAuthConnection()) return;
            if (WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion) !== authPersistTargetVersion) {
              // A newer heartbeat version superseded this auth write while it was in flight.
              // If this stale write still reported success (e.g. same-millisecond tie), do
              // not leave the newer version falsely confirmed against a possibly overwritten DB row.
              if (persistedOk) {
                if (this.controlledNodeTransitionConfirmedSync?.generation === connectionGeneration) {
                  this.controlledNodeTransitionConfirmedSync = null;
                }
                this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
                this.controlledNodeTransitionVersionSyncUnproven = true;
                this.syncControlledNodeArtifactAvailability({
                  configured: true,
                  available: false,
                  reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
                });
              }
              return;
            }
            if (!persistedOk) {
              if (this.controlledNodeTransitionConfirmedSync?.generation === connectionGeneration) {
                this.controlledNodeTransitionConfirmedSync = null;
              }
              this.controlledNodeTransitionDbWritePendingGeneration = connectionGeneration;
              this.controlledNodeTransitionVersionSyncUnproven = true;
              this.syncControlledNodeArtifactAvailability({
                configured: true,
                available: false,
                reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
              });
              return;
            }
            if (this.controlledNodeTransitionDbWritePendingGeneration === connectionGeneration) {
              this.controlledNodeTransitionDbWritePendingGeneration = null;
            }
            this.controlledNodeTransitionVersionSyncUnproven = false;
            this.controlledNodeTransitionConfirmedSync = {
              generation: connectionGeneration,
              version: authPersistTargetVersion,
            };
            const availability = await resolveControlledNodeUpgradeArtifactAvailability({
              os: this.daemonControlledOs,
              arch: this.daemonControlledArch,
              abiProfile: this.daemonControlledAbiProfile,
              nodeRole: this.daemonNodeRole,
              daemonVersion: this.daemonVersion,
            });
            if (
              !isCurrentAuthConnection()
              || WsBridge.normalizeTransitionDaemonVersion(this.daemonVersion) !== authPersistTargetVersion
            ) {
              return;
            }
            this.syncControlledNodeArtifactAvailability(availability);
          })());
        } else {
          void authHeartbeatPersist;
          if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
            if (process.env.IMCODES_NODE_EXE_DIR?.trim() || hasWindowsControlledNodeTransitionConfig()) {
              postAuthTasks.push((async () => {
                const availability = await resolveControlledNodeUpgradeArtifactAvailability({
                  os: this.daemonControlledOs,
                  arch: this.daemonControlledArch,
                  abiProfile: this.daemonControlledAbiProfile,
                  nodeRole: this.daemonNodeRole,
                  daemonVersion: this.daemonVersion,
                });
                if (!isCurrentAuthConnection()) return;
                this.syncControlledNodeArtifactAvailability(availability);
              })());
            } else {
              this.syncControlledNodeArtifactAvailability({ configured: false, available: true });
            }
          }
        }
        // Full-daemon-only traffic (memory feature config + user identity) is NOT pushed to a
        // controlled node or an unclaimed anonymous node (10.2).
        if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED && this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED && typeof server.user_id === 'string' && server.user_id.trim()) {
          const authUserId = server.user_id;
          postAuthTasks.push((async () => {
            try {
              const [cliRow, sharedHost] = await Promise.all([
                db.queryOne<{ cli_control_enabled?: boolean | null; revoked_at?: number | null }>(
                  'SELECT COALESCE(cli_control_enabled, FALSE) AS cli_control_enabled, revoked_at FROM servers WHERE id = $1 LIMIT 1',
                  [this.serverId],
                ),
                isSharedOrContributedServer(db, this.serverId),
              ]);
              if (!isCurrentAuthConnection()) return;
              const cliEnabled = Boolean(cliRow && cliRow.revoked_at == null && cliRow.cli_control_enabled === true);
              this.cliControlRuntimeStatus = cliEnabled ? 'unconfirmed' : 'disabled';
              this.persistCliControlRuntimeStatus(this.cliControlRuntimeStatus);
              this.sendToDaemon(JSON.stringify({
                type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
                enabled: cliEnabled,
                sharedHost,
              }));
            } catch (err) {
              logger.warn({ err, serverId: this.serverId }, 'failed to push CLI control policy on daemon auth');
            }
          })());
          postAuthTasks.push((async () => {
            try {
              const memoryFeatureFlags = await this.readUserMemoryFeatureFlags(authUserId);
              if (!isCurrentAuthConnection()) return;
              this.sendMemoryFeatureConfigApply(memoryFeatureFlags);
            } catch (err) {
              logger.warn({ err, serverId: this.serverId }, 'failed to push global memory feature config on daemon auth');
            }
          })());
          postAuthTasks.push((async () => {
            try {
              const resolution = await withOwnerSupervisionPrefsTransaction(db, authUserId, async (tx) => (
                readEffectiveServerSupervisionDefaults(tx, authUserId, this.serverId)
              ));
              if (!isCurrentAuthConnection()) return;
              this.sendToDaemon(buildSupervisorDefaultsChangedFrame(resolution.defaults, resolution.revision));
            } catch (err) {
              logger.warn({ err, serverId: this.serverId }, 'failed to push supervision defaults on daemon auth');
            }
          })());
          // USER-scope identity content lives on the server; push it now
          // instead of the daemon polling for it (owner rule,
          // tsk_cd_identity_daemon_storage). When no enterprise compose hook
          // is active, read the fast personal DB row inside postAuthTasks;
          // when an enterprise compose hook is active, run it detached after
          // finishLocalAuth() so a slow/hanging plugin hook never blocks auth.
          if (typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity !== 'function') {
            postAuthTasks.push((async () => {
              try {
                const userProfile = await getServerSessionIdentityProfile(db, authUserId, 'user', '');
                if (!isCurrentAuthConnection()) return;
                if (userProfile && userProfile.content) {
                  this.sendSessionIdentityUserPush(userProfile);
                }
              } catch (err) {
                logger.warn({ err, serverId: this.serverId }, 'failed to push user identity on daemon auth');
              }
            })());
          }
        }
        if (this.daemonNodeRole === NODE_ROLE.FULL && this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED) {
          postAuthTasks.push((async () => {
            try {
              await this.sendCapabilitySnapshot(db, ws, connectionGeneration);
            } catch (error) {
              // Capability sync is fail-closed and independent from core daemon
              // liveness. Keep the connection, report the unavailable slice, and
              // let the daemon retry with CAPABILITY_SYNC_MSG.REQUEST.
              logger.warn({ error, serverId: this.serverId }, 'Initial capability snapshot failed');
            }
          })());
          postAuthTasks.push((async () => {
            try {
              await WsBridge.collabBridgeHandlers?.drainPending(db, this.serverId, connectionGeneration);
            } catch (error) {
              logger.warn({ error, serverId: this.serverId }, 'Initial cross-server collab drain failed');
            }
          })());
        }
        if (postAuthTasks.length > 0) {
          await Promise.all(postAuthTasks);
          if (!isCurrentAuthConnection()) {
            finishLocalAuth();
            return;
          }
        }
        if (
          this.daemonNodeRole === NODE_ROLE.CONTROLLED
          && this.daemonControlledAbiProfile !== CONTROLLED_NODE_ABI_EDGE
          && (
            this.controlledAbiPromotionPromise
            || this.controlledAbiPromotionSeq !== authStartPromotionSeq
            || this.controlledAbiPromotionCommitSeq !== authStartPromotionCommitSeq
          )
        ) {
          if (this.controlledAbiPromotionPromise) {
            await this.controlledAbiPromotionPromise;
            if (!isCurrentAuthConnection()) {
              finishLocalAuth();
              return;
            }
          }
          const reconciledRow = await db.queryOne<{
            node_role?: string | null;
            abi_profile?: unknown;
            revoked_at?: unknown;
          }>(
            'SELECT node_role, abi_profile, revoked_at FROM servers WHERE id = $1 LIMIT 1',
            [this.serverId],
          ).catch(() => null);
          if (!isCurrentAuthConnection()) {
            finishLocalAuth();
            return;
          }
          const reconciledAbi = normalizeControlledNodeAbiProfile(reconciledRow?.abi_profile);
          if (
            !reconciledRow
            || reconciledRow.revoked_at != null
            || reconciledRow.node_role !== NODE_ROLE.CONTROLLED
            || reconciledAbi === CONTROLLED_NODE_ABI_EDGE
          ) {
            logger.warn({ serverId: this.serverId }, 'Controlled daemon auth rejected after overlapping ABI promotion');
            ws.close(4002, 'abi_profile_mismatch');
            finishLocalAuth();
            return;
          }
        }
        this.daemonUpgradeCoordinator.clearIfTargetVersionMatches(this.daemonVersion, {
          migrationPending: this.isLegacyControlledBridgeMigrationPending(),
        });
        this.flushPendingDaemonUpgrade(ws);

        // Replay queued messages, skipping terminal.subscribe/unsubscribe — refs replay below is authoritative
        const queuedBatch = this.queue;
        this.queue = [];
        const deferredBatch = [...this.deferredAutoBootstrapStarts.entries()].map(([subId, entry]) => ({
          subId,
          message: entry.message,
          queuedAt: entry.queuedAt,
        }));
        this.deferredAutoBootstrapStarts.clear();
        this.clearAutoBootstrapVerifyRetryTimer();
        const replayNow = Date.now();
        let staleDropped = 0;
        const replayedSubSessionStartIds = new Set<string>();
        const autoBootstrapEntriesToVerify: Array<{ subId: string; message: string; queuedAt: number }> = [];
        const seenAutoBootstrapIds = new Set<string>();
        const expiredAutoBootstrapIds = new Set<string>();
        for (const item of queuedBatch) {
          try {
            if (item.cancelled) continue;
            if (item.autoBootstrapSubSessionId) {
              const subId = item.autoBootstrapSubSessionId;
              if (this.cancelledAutoBootstrapIds.has(subId)) continue;
              if (replayNow - item.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
                staleDropped += 1;
                expiredAutoBootstrapIds.add(subId);
                continue;
              }
              if (!seenAutoBootstrapIds.has(subId)) {
                seenAutoBootstrapIds.add(subId);
                autoBootstrapEntriesToVerify.push({ subId, message: item.message, queuedAt: item.queuedAt });
              }
              continue;
            }
            if (replayNow - item.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
              staleDropped += 1;
              continue;
            }
            const parsed = JSON.parse(item.message) as { type?: string; id?: unknown; commandId?: unknown };
            if (parsed.type === 'subsession.start' && typeof parsed.id === 'string') {
              const subId = parsed.id;
              if (this.cancelledAutoBootstrapIds.has(subId)) continue;
              if (replayedSubSessionStartIds.has(subId)) continue;
              replayedSubSessionStartIds.add(subId);
            }
            // A session.send still tracked as inflight is replayed (once, with the
            // bridge-retry marker) by replayInflightToDaemon below; sending the raw
            // copy here as well delivered the same command twice.
            if (parsed.type === 'session.send' && typeof parsed.commandId === 'string'
              && this.inflightCommands.has(parsed.commandId)) continue;
            if (parsed.type === 'terminal.subscribe' || parsed.type === 'terminal.unsubscribe') continue;
            // MACHINE_EXEC is never replayed — a one-shot SYSTEM command must not
            // execute on a fresh generation after the relay gave up (10.6).
            if (parsed.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC) continue;
            if (parsed.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST) continue;
            if (parsed.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP) continue;
            if (parsed.type === DAEMON_COMMAND_TYPES.COMPUTER_USE) continue;
            if (parsed.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES
              || parsed.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START
              || parsed.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_CANCEL
              || parsed.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED) continue;
            if (parsed.type === DAEMON_COMMAND_TYPES.DAEMON_UPGRADE) {
              this.requestDaemonUpgrade({
                targetVersion: (parsed as { targetVersion?: unknown }).targetVersion,
                source: 'replay',
                isStillCurrent: () => this.daemonWs === ws && this.authenticated,
              });
              continue;
            }
            ws.send(this.adaptOutgoingDaemonMessage(item.message));
          } catch { /* ignore */ }
        }
        for (const deferred of deferredBatch) {
          if (this.cancelledAutoBootstrapIds.has(deferred.subId)) continue;
          if (replayNow - deferred.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
            staleDropped += 1;
            expiredAutoBootstrapIds.add(deferred.subId);
            continue;
          }
          if (!seenAutoBootstrapIds.has(deferred.subId)) {
            seenAutoBootstrapIds.add(deferred.subId);
            autoBootstrapEntriesToVerify.push(deferred);
          }
        }
        if (staleDropped > 0) {
          logger.warn({ serverId: this.serverId, staleDropped }, 'Dropped stale queued daemon commands instead of replaying them');
        }
        for (const expiredSubId of expiredAutoBootstrapIds) {
          this.pendingExpiredAutoBootstrapCleanupIds.add(expiredSubId);
        }
        for (const pendingCleanupId of [...this.pendingExpiredAutoBootstrapCleanupIds]) {
          await this.cleanupExpiredAutoBootstrapPlaceholder(db, pendingCleanupId);
        }
        if (autoBootstrapEntriesToVerify.length > 0) {
          const stillConnected = await this.verifyAndDispatchAutoBootstrapEntries(
            ws,
            db,
            autoBootstrapEntriesToVerify,
            replayedSubSessionStartIds,
            isCurrentAuthConnection,
          );
          if (!stillConnected) {
            finishLocalAuth();
            return;
          }
        }

        this.broadcastToBrowsers(JSON.stringify({ type: DAEMON_MSG.RECONNECTED }));

        // Re-subscribe daemon to all sessions that still have active browser subscribers
        for (const [sessionName, refs] of this.daemonSessionRefs) {
          if (refs.totalRefs > 0) {
            try {
              ws.send(JSON.stringify({
                type: 'terminal.subscribe',
                session: sessionName,
                raw: refs.rawRefs > 0,
              }));
            } catch { /* ignore */ }
          }
        }

        // ── Ack reliability: cancel grace, replay inflight, announce online ──
        if (this.graceTimer) {
          clearTimeout(this.graceTimer);
          this.graceTimer = null;
        }
        this.daemonOfflineAnnounced = false;
        if (
          this.pendingPreAuthDaemonHello
          && this.pendingPreAuthDaemonHello.ws === ws
          && this.pendingPreAuthDaemonHello.generation === connectionGeneration
          && this.daemonNodeRole !== NODE_ROLE.CONTROLLED
        ) {
          const helloMsg = this.pendingPreAuthDaemonHello.msg;
          this.pendingPreAuthDaemonHello = null;
          this.handleDaemonP2pWorkflowHello(helloMsg);
          if (this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED) {
            try {
              ws.send(JSON.stringify({ type: SESSION_INCOGNITO_SERVER_READY }));
            } catch { /* ignore */ }
          }
        } else {
          this.pendingPreAuthDaemonHello = null;
        }
        if (this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED) {
          await this.replayInflightToDaemon(ws, connectionGeneration);
          if (!isCurrentAuthConnection()) {
            finishLocalAuth();
            return;
          }
          this.broadcastToBrowsers(JSON.stringify({ type: MSG_DAEMON_ONLINE }));
          if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED) {
            void globalTaskHub.notifyServerState(db, this.serverId, true).catch((err) =>
              logger.warn({ err, serverId: this.serverId }, 'Global task server online notify failed'),
            );
          }
        }
        this.startAckHousekeepingIfNeeded();

        // Reconcile any claim transition that arrived or committed while this
        // handshake was awaiting DB / reconcile / postAuth steps.
        if (
          this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED
          && this.pendingClaimTransition?.generation !== connectionGeneration
        ) {
          const latestClaimRow = await db.queryOne<{
            user_id?: string | null;
            team_id?: string | null;
            name?: string | null;
            node_id?: string | null;
            claim_state?: string | null;
          }>(
            'SELECT user_id, team_id, name, node_id, claim_state FROM servers WHERE id = $1 LIMIT 1',
            [this.serverId],
          ).catch(() => null);
          if (!isCurrentAuthConnection()) {
            finishLocalAuth();
            return;
          }
          if (
            latestClaimRow
            && latestClaimRow.claim_state === SERVER_CLAIM_STATE.CLAIMED
            && typeof latestClaimRow.user_id === 'string'
            && latestClaimRow.user_id.trim().length > 0
            && latestClaimRow.user_id !== ANONYMOUS_USER_ID
          ) {
            this.pendingClaimTransition = {
              generation: connectionGeneration,
              userId: latestClaimRow.user_id,
              teamId: latestClaimRow.team_id ?? null,
              ...(typeof latestClaimRow.node_id === 'string' ? { nodeId: latestClaimRow.node_id } : {}),
              ...(typeof latestClaimRow.name === 'string' && latestClaimRow.name.trim() ? { serverName: latestClaimRow.name.trim() } : {}),
            };
          }
        }
        if (this.pendingClaimTransition?.generation === connectionGeneration) {
          const pendingClaim = this.pendingClaimTransition;
          this.pendingClaimTransition = null;
          this.daemonClaimState = SERVER_CLAIM_STATE.CLAIMED;
          this.daemonOwnerUserId = pendingClaim.userId;
          if (typeof pendingClaim.serverName === 'string' && pendingClaim.serverName.trim()) {
            this.serverName = pendingClaim.serverName.trim();
          }
          this.remoteDesktopNodeContextCache = null;
          if (this.claimUpdatedSentGeneration !== connectionGeneration && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({
                type: QR_AUTH_MSG.CLAIMED,
                claimState: SERVER_CLAIM_STATE.CLAIMED,
                serverId: this.serverId,
                userId: pendingClaim.userId,
                teamId: pendingClaim.teamId ?? null,
                ...(pendingClaim.nodeId ? { nodeId: pendingClaim.nodeId } : {}),
                ...(this.serverName ? { serverName: this.serverName } : {}),
              }));
              this.claimUpdatedSentGeneration = connectionGeneration;
            } catch { /* ignore */ }
          }
          this.dispatchPostClaimFeatures(db, ws, connectionGeneration);
        }

        // Audit fix (78-server reconnect-storm) — release waiters now
        // that auth + replay are complete. Concurrent message handlers
        // (e.g. the `daemon.hello` that landed before auth finished)
        // will resume past their `await this.authPromise` and observe
        // `this.authenticated === true`.
        finishLocalAuth();
        if (
          this.daemonNodeRole === NODE_ROLE.FULL
          && this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED
          && typeof server.user_id === 'string'
          && server.user_id.trim()
          && typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity === 'function'
        ) {
          void this.syncEffectiveUserIdentityOnConnect(db, server.user_id, ws, connectionGeneration);
        }
        // Do not arm an auto-upgrade timer until the auth turn has fully
        // yielded. daemon.upgrade_blocked is sent immediately after auth by a
        // reconnecting daemon, and its handler was waiting on authPromise. A
        // next-turn flush lets that persisted terminal blocker run first,
        // regardless of how long replayInflightToDaemon() made auth take.
        if (this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED) {
          const runPostAuthUpgrade = (autoTrigger: boolean) => {
            if (
              this.daemonWs !== ws
              || this.daemonGeneration !== connectionGeneration
              || !this.authenticated
            ) return;
            if (autoTrigger) this.maybeAutoUpgradeDaemon();
            this.flushPendingDaemonUpgrade(ws);
          };
          // A new connection restarts the daemon's own opt-out evaluation and
          // owns the retry schedule: a timer armed for an earlier socket must
          // not keep this one from arming its own.
          this.autoUpgradeDisabledOnDaemon = false;
          this.clearAutoUpgradeRetryTimer();
          // Per-daemon stagger: see CONTROLLED_NODE_UPGRADE_STAGGER_MAX_MS. A
          // server restart reconnects everything at once; the automatic trigger
          // is spread, while a request already pending (an offline manual
          // upgrade) still flushes immediately on a full daemon.
          const staggerTimer = setTimeout(() => runPostAuthUpgrade(true), controlledNodeUpgradeStaggerMs(this.serverId));
          (staggerTimer as { unref?: () => void }).unref?.();
          if (
            this.daemonNodeRole !== NODE_ROLE.CONTROLLED
            || (
              this.daemonControlledAbiProfile === CONTROLLED_NODE_ABI_EDGE
              && this.controlledNodeHeartbeatAckedGeneration === connectionGeneration
            )
          ) {
            setImmediate(() => runPostAuthUpgrade(false));
          }
        }
        return;
      }

      // Local-consent results/cancels are endpoint/generation bound and are
      // never relayed to browsers. Request is Server→node only.
      if (typeof msg.type === 'string' && msg.type.startsWith('remote_desktop.consent.')) {
        const parsed = validateRemoteDesktopConsentMessage(msg);
        if (parsed.ok
          && (parsed.value.type === REMOTE_DESKTOP_CONSENT_MSG.RESULT
            || parsed.value.type === REMOTE_DESKTOP_CONSENT_MSG.CANCEL)
          && this.db && this.authenticated
          && this.daemonGeneration === connectionGeneration
          && this.remoteDesktopAuthorityReadyGeneration === connectionGeneration
          && this.hasDaemonCapability(REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY)) {
          await createRemoteDesktopConsentResultConsumer(this.db)({
            executionServerId: this.serverId,
            daemonGeneration: connectionGeneration,
            message: parsed.value,
          }).catch(() => false);
        }
        return;
      }

      // Local single-machine connection passwords (`set`/`clear`/`query`) belong
      // exclusively to an authenticated owning CONTROLLED endpoint; malformed or
      // unauthenticated frames are consumed and never fall through to browser relay.
      if (typeof msg.type === 'string' && msg.type.startsWith('remote_desktop.local_password.')) {
        await this.handleRemoteDesktopLocalPasswordMessage(msg, ws, connectionGeneration);
        return;
      }

      // A shell may only report fail-closed recovery state in this direction.
      // Launch is Server→node only; malformed/reversed frames are consumed and
      // never reach browsers or the generic CONTROLLED-node allowlist.
      if (msg.type === REMOTE_DESKTOP_SHELL_MSG.LAUNCH
        || msg.type === REMOTE_DESKTOP_SHELL_MSG.RECOVERY_REQUIRED) {
        if (msg.type === REMOTE_DESKTOP_SHELL_MSG.RECOVERY_REQUIRED) {
          await this.handleRemoteDesktopShellRecoveryRequired(msg, connectionGeneration);
        } else {
          WsBridge.invalidRemoteDesktopShellFramesDropped += 1;
        }
        return;
      }

      // Privacy ACK is a Server-only control response. Consume the entire
      // exact type before the ordinary remote-desktop namespace/CONTROLLED
      // allowlist so malformed or stale acknowledgements cannot fall through
      // to browser relay.
      if (typeof msg.type === 'string' && msg.type.startsWith('management_privacy.')) {
        if (msg.type === REMOTE_DESKTOP_PRIVACY_MSG.ACK) {
          await this.handleRemoteDesktopManagementPrivacyAck(msg, connectionGeneration);
        } else {
          WsBridge.invalidRemoteDesktopPrivacyFramesDropped += 1;
        }
        return;
      }

      // Remote desktop is the only continuous CONTROLLED-node extension and is
      // admitted through its exact validator/session/generation registry before
      // the legacy allowlist. The router consumes the entire namespace, including
      // malformed frames, so none can fall through to generic browser relay.
      // A daemon's reports on installs on its own computer share the namespace
      // with signalling but are not signalling: the router below dropped them,
      // so an install's progress and outcome never reached the browser that
      // asked for it. Validated, then relayed to this daemon's browsers.
      if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED && this.daemonClaimState !== SERVER_CLAIM_STATE.UNCLAIMED) {
        const installState = validateRemoteDesktopInstallStateMessage(msg)
          ?? validateRemoteDesktopLoginScreenStateMessage(msg);
        if (installState) {
          this.broadcastToBrowsers(JSON.stringify(installState));
          return;
        }
      }
      if (this.remoteDesktopRouter.handleDaemon(msg, connectionGeneration)) {
        return;
      }
      // Fail-closed isolation fence for anonymous `unclaimed` devices:
      // only remote-desktop signaling (above), heartbeat, and full-node
      // capability hello are admitted while unclaimed; every terminal, exec,
      // file transfer, session, capability, port-forward, or browser broadcast
      // message is dropped before reaching any privileged router.
      if (this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
        if (msg.type === P2P_WORKFLOW_MSG.DAEMON_HELLO && this.daemonNodeRole !== NODE_ROLE.CONTROLLED) {
          this.handleDaemonP2pWorkflowHello(msg);
          return;
        }
        if (msg.type === 'heartbeat') {
          if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
            this.acknowledgeControlledNodeHeartbeat(msg, ws, db, connectionGeneration);
          } else {
            this.lastHeartbeatReceivedAt = Date.now();
            const heartbeatDaemonVersion = typeof msg.daemonVersion === 'string'
              ? msg.daemonVersion
              : this.daemonVersion;
            if (typeof heartbeatDaemonVersion === 'string') this.daemonVersion = heartbeatDaemonVersion;
            void this.persistHeartbeatIfDue(db, connectionGeneration, heartbeatDaemonVersion);
            try { ws.send(JSON.stringify(heartbeatAckWithClock(msg))); } catch { /* ignore */ }
          }
          return;
        }
        WsBridge.unclaimedInboundDropped++;
        return;
      }
      if (this.machineTerminalRouter.handleDaemon(msg, connectionGeneration)) {
        return;
      }
      if (defaultPortForwardRouter.handleDaemonMessage(this.serverId, connectionGeneration, msg)) {
        return;
      }

      // 10.2 — a CONTROLLED node's WS is a strict allowlist surface: it may ONLY
      // deliver validated remote-desktop signaling, bounded session-readiness
      // metadata, exec/file results, and heartbeats. Every other inbound frame is dropped
      // here BEFORE it can reach `relayToBrowsers` or the push dispatch below, so a
      // compromised controlled node cannot inject browser timeline messages or
      // trigger APNs/FCM. Client-declared role is irrelevant — `daemonNodeRole` is
      // DB-authoritative (set during auth).
      if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
        // Session readiness is a narrow, non-relayed control-plane surface.
        // It establishes the authoritative idle/busy fence for upgrades while
        // keeping controlled-node content and notifications fail-closed.
        if (msg.type === 'session_list') {
          if (!Array.isArray(msg.sessions)) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.replaceActiveMainSessions(msg.sessions);
          return;
        }
        if (msg.type === 'session.idle') {
          const sessionName = typeof msg.session === 'string' ? msg.session : null;
          if (!sessionName) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.updateAuthoritativeSessionState(sessionName, 'idle');
          return;
        }
        if (msg.type === TIMELINE_MESSAGES.EVENT) {
          const event = msg.event as Record<string, unknown> | undefined;
          const payload = event?.payload as Record<string, unknown> | undefined;
          const sessionId = typeof event?.sessionId === 'string' ? event.sessionId : null;
          const state = typeof payload?.state === 'string' ? payload.state : null;
          if (!sessionId || event?.type !== 'session.state' || !state) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.updateAuthoritativeSessionState(sessionId, state);
          return;
        }
        if (msg.type === DAEMON_MSG.UPGRADE_BLOCKED) {
          const blocked = validateControlledNodeUpgradeBlockedMessage(msg);
          if (!blocked.ok) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.handleDaemonUpgradeBlocked(
            blocked.value,
            ws,
          );
          return;
        }
        if (msg.type === DAEMON_MSG.UPGRADING) {
          const targetVersion = typeof msg.targetVersion === 'string' ? msg.targetVersion : null;
          if (!targetVersion) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.controlledUpgradeManualSupersededAt = null;
          this.setAutoUpgradeState(
            CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING,
            targetVersion,
            null,
          );
          return;
        }
        if (msg.type === DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS) {
          const status = validateControlledNodeWorkerRefreshStatusMessage(msg);
          if (!status.ok) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          this.setControlledNodeWorkerRefreshStatus(status.value);
          return;
        }
        if (msg.type === DAEMON_MSG.MACHINE_EXEC_CHUNK) {
          if (!this.resolveValidatedMachineExecChunk(msg)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.MACHINE_EXEC_RESULT) {
          if (!this.resolveValidatedMachineExecResult(msg)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.MACHINE_EXEC_LIST_RESULT) {
          if (!this.resolveValidatedMachineExecListResult(msg)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.MACHINE_EXEC_STOP_RESULT) {
          if (!this.resolveValidatedMachineExecStopResult(msg)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.COMPUTER_USE_RESULT) {
          if (!this.resolveValidatedComputerUseResult(msg)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.CONTROLLED_NODE_AUTO_UNLOCK_RESULT) {
          const result = validateControlledNodeAutoUnlockResult(
            msg,
            DAEMON_MSG.CONTROLLED_NODE_AUTO_UNLOCK_RESULT,
          );
          if (!result
            || !resolvePendingAutoUnlock(this.serverId, this.daemonGeneration, result)) {
            WsBridge.controlledInboundDropped++;
          }
          return;
        }
        if (msg.type === DAEMON_MSG.CONTROLLED_NODE_LOCAL_DAEMONS) {
          // The daemons bound on this node's computer. Only their ids arrive,
          // and the link is decided against the DB: a node can only ever be
          // joined to a daemon of its own owner, so a forged report can at most
          // mislink that owner's own button.
          const report = validateControlledNodeLocalDaemonsMessage(msg);
          const db = this.db;
          if (!report || !db) {
            WsBridge.controlledInboundDropped++;
            return;
          }
          void autoLinkControlledNodeHost(db, {
            nodeServerId: this.serverId,
            reportedServerIds: report.serverIds,
          }).then((outcome) => {
            if (outcome === CONTROLLED_NODE_HOST_AUTO_LINK_OUTCOME.LINKED) {
              logger.info({ serverId: this.serverId }, 'controlled node linked to the daemon on its computer');
            }
          }).catch((err) => {
            logger.warn({ err, serverId: this.serverId }, 'controlled node host auto-link failed');
          });
          return;
        }
        if (msg.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE || msg.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR) {
          const direct = validateMachineDirectUploadResponse(msg, validateAttachmentRef);
          const resolved = direct.ok ? this.resolveFileTransfer(direct.value.requestId, direct.value as unknown as Record<string, unknown>) : false;
          if (!resolved) WsBridge.controlledInboundDropped++;
          return;
        }
        if (msg.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE || msg.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR) {
          const direct = validateMachineDirectFetchResponse(msg);
          const resolved = direct.ok ? this.resolveFileTransfer(direct.value.requestId, direct.value as unknown as Record<string, unknown>) : false;
          if (!resolved) WsBridge.controlledInboundDropped++;
          return;
        }
        const fileTransfer = validateControlledFileTransferResponse(msg);
        if (fileTransfer.ok) {
          const value = fileTransfer.value as unknown as Record<string, unknown>;
          const requestId = typeof value.uploadId === 'string'
            ? value.uploadId
            : typeof value.downloadId === 'string'
              ? value.downloadId
              : typeof value.requestId === 'string'
                ? value.requestId
                : null;
          const resolved = requestId
            ? value.type === FILE_TRANSFER_MSG.UPLOAD_PROGRESS
              ? this.notifyFileTransferProgress(requestId, value)
              : this.resolveFileTransfer(requestId, value)
            : false;
          if (!resolved) WsBridge.controlledInboundDropped++;
          return;
        }
        if (msg.type === 'heartbeat') {
          this.acknowledgeControlledNodeHeartbeat(msg, ws, db, connectionGeneration);
          return;
        }
        WsBridge.controlledInboundDropped++;
        return;
      }

      // Preserve the synchronous ordering of every established daemon message
      // family (notably preview RESPONSE_START followed immediately by binary
      // body frames). Only capability frames may cross this async DB boundary;
      // unknown capability frames are default-denied rather than broadcast.
      if (typeof msg.type === 'string' && msg.type.startsWith('capability.')) {
        const handled = this.capabilityInbound
          .catch(() => undefined)
          .then(() => this.handleCapabilityDaemonMessage(msg, db, ws, connectionGeneration));
        this.capabilityInbound = handled;
        await handled;
        return;
      }

      if (msg.type === DAEMON_MSG.UPGRADE_BLOCKED_SYNC) {
        if (
          this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.upgradeBlockedSyncRequiredGeneration === connectionGeneration
          && msg.revision === DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION
        ) {
          this.upgradeBlockedSyncCompleteGeneration = connectionGeneration;
          setImmediate(() => {
            if (this.daemonWs !== ws || this.daemonGeneration !== connectionGeneration) return;
            this.flushPendingDaemonUpgrade(ws);
          });
        }
        return;
      }

      if (msg.type === P2P_WORKFLOW_MSG.DAEMON_HELLO) {
        this.handleDaemonP2pWorkflowHello(msg);
        this.sendToDaemon(JSON.stringify({ type: SESSION_INCOGNITO_SERVER_READY }));
        return;
      }

      if (msg.type === COLLAB_WS_MSG.ACK) {
        if (
          db
          && this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.authenticated
          && this.daemonNodeRole === NODE_ROLE.FULL
          && typeof msg.messageId === 'string'
        ) {
          const messageId = msg.messageId.trim();
          if (messageId && messageId.length <= COLLAB_LIMITS.MAX_ID_CHARS) {
            void WsBridge.collabBridgeHandlers?.ackMessage(db, messageId, this.serverId).catch((err) => {
              logger.warn({ err, messageId, serverId: this.serverId }, 'Collab WS ACK failed');
            });
          }
        }
        return;
      }

      if (msg.type === COLLAB_WS_MSG.HISTORY_RESPONSE) {
        if (
          this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.authenticated
          && this.daemonNodeRole === NODE_ROLE.FULL
        ) {
          const validated = validateCollabHistoryResponseFrame(msg);
          if (validated.ok) {
            resolvePendingCollabHistory(this.serverId, this.daemonGeneration, validated.value);
          }
        }
        return;
      }

      if (this.directFileTransferRouter.handleDaemon(msg, connectionGeneration)) {
        return;
      }
      // A controlled node's exec result — deliver to the pending relay request,
      // bound to this connection's (serverId, generation). Unmatched/forged
      // correlationIds are dropped by the registry (10.6). FULL daemons can
      // still return this compatibility frame, but cross the exact same schema
      // trust boundary before registry resolution.
      if (msg.type === DAEMON_MSG.MACHINE_EXEC_CHUNK) {
        this.resolveValidatedMachineExecChunk(msg);
        return;
      }
      if (msg.type === DAEMON_MSG.MACHINE_EXEC_RESULT) {
        this.resolveValidatedMachineExecResult(msg);
        return;
      }
      if (msg.type === DAEMON_MSG.MACHINE_EXEC_LIST_RESULT) {
        this.resolveValidatedMachineExecListResult(msg);
        return;
      }
      if (msg.type === DAEMON_MSG.MACHINE_EXEC_STOP_RESULT) {
        this.resolveValidatedMachineExecStopResult(msg);
        return;
      }
      if (msg.type === DAEMON_MSG.COMPUTER_USE_RESULT) {
        this.resolveValidatedComputerUseResult(msg);
        return;
      }

      if (msg.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE) {
        if (isTurnAuthorityRevokeMessage(msg)) {
          revokeTurnAuthorityGrantByHash(this.serverId, msg.rootSessionName, msg.tokenHash);
        }
        return;
      }

      if (msg.type === DAEMON_MSG.TURN_AUTHORITY_REFRESH) {
        if (
          this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.authenticated
          && this.daemonNodeRole === NODE_ROLE.FULL
          && isTurnAuthorityRefreshRequestMessage(msg)
        ) {
          void this.handleTurnAuthorityRefreshRequest(ws, connectionGeneration, msg);
        }
        return;
      }

      if (msg.type === DAEMON_MSG.CLI_CONTROL_STATUS) {
        if (
          this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.authenticated
          && this.daemonNodeRole === NODE_ROLE.FULL
          && (
            msg.status === 'disabled'
            || msg.status === 'active'
            || msg.status === 'stale'
            || msg.status === 'unconfirmed'
          )
        ) {
          this.cliControlRuntimeStatus = msg.status;
          this.persistCliControlRuntimeStatus(msg.status);
        }
        return;
      }

      if (msg.type === DAEMON_MSG.UPGRADE_BLOCKED) {
        if (!this.handleDaemonUpgradeBlocked(msg, ws)) return;
      }

      if (msg.type === 'heartbeat') {
        this.lastHeartbeatReceivedAt = Date.now();
        const heartbeatDaemonVersion = typeof msg.daemonVersion === 'string'
          ? msg.daemonVersion
          : this.daemonVersion;
        if (typeof heartbeatDaemonVersion === 'string') this.daemonVersion = heartbeatDaemonVersion;
        void this.persistHeartbeatIfDue(db, connectionGeneration, heartbeatDaemonVersion, { ws });
        // Ack heartbeat so daemon watchdog doesn't consider the connection dead
        try { ws.send(JSON.stringify(heartbeatAckWithClock(msg))); } catch { /* ignore */ }
        void this.refreshCapabilitySyncOnHeartbeat(db, ws, connectionGeneration).catch((error: unknown) => {
          logger.warn({ error, serverId: this.serverId }, 'Capability heartbeat sync refresh failed');
        });
      }

      if (msg.type === ENTERPRISE_DELEGATION_MSG.RECEIPT) {
        if (
          db
          && this.daemonWs === ws
          && this.daemonGeneration === connectionGeneration
          && this.authenticated
          && this.daemonNodeRole === NODE_ROLE.FULL
        ) {
          const userId = this.daemonOwnerUserId?.trim() || '';
          const parsed = userId ? parseEnterpriseDelegationReceiptPayload(msg) : null;
          if (parsed && getLoadedEnterpriseServerPlugin()?.onDelegationReceipt) {
            const receiptSnapshot: EnterpriseDelegationReceipt = Object.freeze({
              ...parsed,
              serverId: this.serverId,
              userId,
              receivedAt: Date.now(),
            });
            this.enqueueEnterpriseNotification(
              () => this.handleEnterpriseDelegationReceipt(db, receiptSnapshot),
              'Enterprise delegation receipt handling failed',
            );
          }
        }
        return;
      }

      if (msg.type === GLOBAL_TASK_FLEET_SNAPSHOT_MSG) {
        if (db) {
          void this.ingestGlobalTaskFleetSnapshot(db, msg).catch((err) =>
            logger.warn({ err, serverId: this.serverId }, 'Global task fleet snapshot ingest failed'),
          );
        }
        return;
      }

      const rolledBackIncognito = msg.type === 'session.error'
        ? this.rollbackIncognitoSubSessionsOnDaemonError(msg)
        : false;

      this.relayToBrowsers(msg);

      // Push notifications for key events
      const eventForPrivacy = msg.event as { sessionId?: unknown; payload?: unknown } | undefined;
      const sessionHint = eventForPrivacy?.sessionId ?? msg.sessionName ?? msg.session
        ?? (typeof msg.id === 'string' && msg.id ? `deck_sub_${msg.id}` : undefined);
      const projectHint = typeof msg.project === 'string' && msg.project ? msg.project : undefined;
      const sessionHintStr = sessionHint ? String(sessionHint) : undefined;
      const privateSession = rolledBackIncognito
        || isIncognitoSession(msg)
        || isIncognitoSession(eventForPrivacy?.payload)
        || (sessionHintStr
          ? (this.incognitoSessions.has(sessionHintStr)
            || this.pendingIncognitoSubSessionStarts.has(sessionHintStr)
            || this.rejectedIncognitoSubSessions.has(sessionHintStr))
          : false)
        || (projectHint ? this.incognitoSessions.has(projectHint) : false);
      if (db && !privateSession) {
        void this.ingestGlobalTaskFrame(db, msg).catch((err) =>
          logger.warn({ err, serverId: this.serverId }, 'Global task frame ingest failed'),
        );
      }
      if (env && !privateSession) {
        const pushType = msg.type as string;
        if (pushType === 'session.idle') {
          if (msg[TIMELINE_SUPPRESS_PUSH_FIELD] === true) return;
          this.scheduleIdleEventPush(db, env, msg);
        } else if (pushType === 'session.error') {
          this.dispatchEventPush(db, env, msg).catch((err) =>
            logger.error({ err }, 'Push dispatch failed'),
          );
        }
        // Timeline events: session.state(idle) and ask.question
        if (pushType === TIMELINE_MESSAGES.EVENT) {
          const event = (msg as Record<string, unknown>).event as Record<string, unknown> | undefined;
          if (event?.type === 'ask.question') {
            const payload = event.payload && typeof event.payload === 'object'
              ? (event.payload as Record<string, unknown>)
              : {};
            const eventTs = typeof event.ts === 'number' ? event.ts : undefined;
            if (isSuppressedOrStaleTimelineEvent(payload, eventTs)) return;
            const waitToken = this.resolveAskQuestionWaitToken(event, payload);
            this.dispatchEventPush(db, env, {
              type: 'ask.question',
              session: event.sessionId ?? '',
              eventId: event.eventId,
              eventTs: event.ts,
              liveActivityBridgeOrigin: true,
              liveActivityWaitToken: waitToken,
              ...payload,
            }).catch((err) => logger.error({ err }, 'Push dispatch failed'));
          }
          // session.state idle from timeline (covers all agent types: CC, codex, gemini)
          if (event?.type === 'session.state' && (event.payload as Record<string, unknown>)?.state === 'idle') {
            const payload = event.payload as Record<string, unknown>;
            const eventTs = typeof event.ts === 'number' ? event.ts : undefined;
            if (isSuppressedOrStaleTimelineEvent(payload, eventTs)) return;
            // A daemon link-restore resync re-states every session's CURRENT
            // state so browsers stop rendering a stale "working" spinner. It is
            // a re-announcement, never a fresh completion, so it must not push:
            // one link restore would otherwise fan one "Task complete" per idle
            // session (seen on the 43 deployment as ~90 dispatches in 500ms right
            // after four daemons re-authenticated). The age guard below cannot
            // catch it — resync events are newly minted even though the state
            // they describe is old.
            //
            // Checked HERE as well as suppressed at the daemon, on purpose:
            // daemons are user-installed and upgrade on their own schedule, so a
            // daemon-only fix leaves every not-yet-updated daemon still storming
            // until it happens to update. This makes a server deploy sufficient.
            if (isServerLinkResyncStatePayload(payload)) return;
            this.scheduleIdleEventPush(db, env, {
              type: 'session.idle',
              session: event.sessionId ?? '',
              lastText: (msg as Record<string, unknown>).lastText ?? '',
              eventId: event.eventId,
              eventTs: event.ts,
            });
          }
          // task_pair.event for task lifecycle push notifications (DONE, PAUSED, AUDIT)
          if (event?.type === TASK_PAIR_TIMELINE_EVENT || event?.type === 'task_pair.event') {
            const payload = (event.payload && typeof event.payload === 'object')
              ? (event.payload as Record<string, unknown>)
              : {};
            const eventTs = typeof event.ts === 'number' ? event.ts : undefined;
            if (eventTs && Date.now() - eventTs > PUSH_TIMELINE_EVENT_MAX_AGE_MS) return;
            this.dispatchTaskPairPush(db, env, event.sessionId ? String(event.sessionId) : '', payload, event.eventId as string | undefined, eventTs).catch((err) =>
              logger.error({ err }, 'Task pair push dispatch failed'),
            );
          }
        }
      }
    });

    ws.on('close', () => {
      if (this.daemonWs === ws) {
        const disconnectedOwnerUserId = this.daemonOwnerUserId;
        const wasControlled = this.daemonNodeRole === NODE_ROLE.CONTROLLED;
        this.daemonWs = null;
        this.authenticated = false;
        this.daemonAuthenticatedAt = 0;
        this.taskPairEngineEnvDisabled = false;
        this.clearAutoBootstrapVerifyRetryTimer();
        // Audit fix (78-server reconnect-storm) — drop the auth promise
        // so the next reconnect's message handlers don't await a stale
        // pending promise. If auth was still in flight when the socket
        // closed, the awaiting handlers will fall through and observe
        // `this.daemonWs !== ws` and bail out.
        this.authPromise = null;
        this.credentialPromise = null;
        this.upgradeBlockedSyncRequiredGeneration = null;
        this.upgradeBlockedSyncCompleteGeneration = null;
        this.controlledNodeHeartbeatAckedGeneration = 0;
        this.controlledNodeTransitionDbWritePendingGeneration = null;
        this.localPasswordGenerationQueue = null;
        this.cliControlRuntimeStatus = null;
        if (!wasControlled) {
          this.persistCliControlRuntimeStatus('unconfirmed');
        }
        this.supportedSharedContextRuntimeBackends = null;
        this.recentTextBySession.clear();
        this.liveActivityCompletedTextBySession.clear();
        this.liveActivityStreamingTextBySession.clear();
        this.liveActivityLastStreamingPushAtBySession.clear();
        this.liveActivityStartedAtBySession.clear();
        this.liveActivityExcludedRecentEventIds.clear();
        this.liveActivityLastTerminalTsBySession.clear();
        if (this.db) {
          void flushSessionTextTailCacheForServer(this.db, this.serverId).catch((err) =>
            logger.warn({ err, serverId: this.serverId }, 'Failed to flush session_text_tail_cache on disconnect'),
          );
        }
        this.incognitoSessions.clear();
        this.pendingIncognitoSubSessionStarts.clear();
        this.incognitoSubSessionMetadata.clear();
        this.rejectedIncognitoSubSessions.clear();
        this.clearPendingIdlePushes();
        this.resolvePendingRestAskAnswersOffline();
        abandonAllCollabHistoryForTarget(this.serverId);
        this.pendingLiveActivityQuestions.clear();
        clearPendingLiveActivityWaitsForServer(this.serverId);
        this.activeMainSessions.clear();
        this.activeSubSessions.clear();
        this.invalidateSessionOwnershipCache();
        this.invalidateSessionAgentTypeCache();
        this.hasActiveMainSessionSnapshot = false;
        this.clearAutoUpgradeRetryTimer();
        this.rejectAllPendingFileTransfers('daemon_disconnected');
      for (const pending of this.pendingTerminalReplayRequests.values()) {
        clearTimeout(pending.timer);
      }
      this.pendingTerminalReplayRequests.clear();
        this.rejectAllPendingMemorySourcesRequests('daemon_disconnected');
        this.rejectAllPendingHttpTimelineRequests('daemon_disconnected');
        this.rejectAllPendingOpenSpecAutoDeliverRequests('daemon_offline');
        this.rejectAllPendingAgyBankedResetsRequests(AGY_BANKED_RESETS_ERROR.OFFLINE);
        defaultPortForwardRouter.onDaemonDisconnected(this.serverId, connectionGeneration);
        revokeAllTurnAuthorityGrantsForServer(this.serverId);
        // Close all L4 TCP tunnel sessions — daemon is gone
        this.closeAllTcpTunnels(1001, 'daemon_disconnected');
        this.clearPendingDaemonTunnelAbortsForGeneration(connectionGeneration);
        // Clear provider statuses — daemon is gone, providers are unreachable
        for (const [providerId] of this.providerStatus) {
          this.broadcastToBrowsers(JSON.stringify({ type: TRANSPORT_MSG.PROVIDER_STATUS, providerId, connected: false }));
        }
        this.providerStatus.clear();
        this.daemonP2pWorkflowCapabilities = null;
    this.pendingPreAuthDaemonHello = null;
        this.controlledNodeCapabilities.clear();
        this.controlledNodeRuntimeArch = null;
        this.daemonControlledOs = null;
        this.daemonControlledArch = null;
        const disconnectedControlledNodeId = this.daemonControlledNodeId;
        this.daemonControlledNodeId = null;
        this.controlledNodeArtifactAvailable = true;
        this.controlledNodeArtifactUnavailableReason = null;
        this.controlledNodeArtifactTargetVersion = null;
        this.controlledNodeBridgedToEdge = false;
        this.controlledNodeTransitionConfirmedSync = null;
        this.controlledNodeTransitionDbWritePendingGeneration = null;
        this.controlledNodeTransitionAuthGenToken = null;
        this.daemonOwnerUserId = null;
        this.daemonClaimState = SERVER_CLAIM_STATE.CLAIMED;
        this.pendingClaimTransition = null;
        this.claimUpdatedSentGeneration = null;
        this.serverName = null;
        this.lastCapabilityHeartbeatRefreshAt = 0;
        this.activeCapabilityOperations.clear();
        this.remoteDesktopNodeContextCache = null;
        this.remoteDesktopNodeContextLastUnavailableGeneration = null;
        this.remoteDesktopNodeContextInFlight = null;
        const isRebalanceClose = this.rebalanceClosedWs.delete(ws);
        this.resetHeartbeatDbPersistenceState(isRebalanceClose ? null : 'offline');
        if (disconnectedOwnerUserId) {
          this.failDisconnectedCapabilityOperations(db, disconnectedOwnerUserId);
        }
        this.resetLegacyUpgradeRescueForGeneration(this.daemonGeneration);
        void remoteDesktopConsentCancellation.daemonDisconnected(
          db,
          this.serverId,
          connectionGeneration,
        ).catch(() => {});
        this.remoteDesktopRouter.suspendDaemonGeneration(connectionGeneration);
        this.machineTerminalRouter.suspendDaemonGeneration(connectionGeneration);
        this.openspecAutoDeliverProjectionCache.clearActive();
        this.broadcastToBrowsers(JSON.stringify({ type: DAEMON_MSG.DISCONNECTED }));
        // Rebalance closes clean only Pod A's local socket state: never emit
        // shared offline/provider-clear writes or global offline notifications
        // that could race ahead of/behind the target pod's reconnect. If the
        // daemon never reconnects anywhere, health-check marks it offline.
        if (!isRebalanceClose) {
          void clearProviderStatus(db, this.serverId).catch(() => {});
          updateServerStatus(db, this.serverId, 'offline').catch((err) =>
            logger.error({ err }, 'Failed to mark server offline'),
          );
          if (!wasControlled) {
            void globalTaskHub.notifyServerState(db, this.serverId, false).catch((err) =>
              logger.warn({ err, serverId: this.serverId }, 'Global task server offline notify failed'),
            );
          }
        }
        this.presenceLeaseOwnerSeq += 1;
        if (this.pendingPresenceLeaseUpdate) {
          const pending = this.pendingPresenceLeaseUpdate;
          this.pendingPresenceLeaseUpdate = null;
          const closedErr = new Error('connection_closed');
          for (const waiter of pending.waiters) waiter(closedErr);
        }
        const closeSeq = this.presenceLeaseOwnerSeq;
        const presenceStore = getPresenceRouteStore();
        if (presenceStore) {
          this.enqueuePresenceDisconnectCleanup(presenceStore, async () => {
            try {
              await this.safePresenceOp(async () => {
                if (presenceStore.clearLease) {
                  await presenceStore.clearLease(this.serverId, getPodIdentity(), connectionGeneration);
                } else if (!isRebalanceClose && this.presenceLeaseOwnerSeq === closeSeq) {
                  await presenceStore.recordLease({
                    serverId: this.serverId,
                    ...(disconnectedControlledNodeId ? { nodeId: disconnectedControlledNodeId } : {}),
                    podId: getPodIdentity(),
                    generation: connectionGeneration,
                    status: 'offline',
                    ttlMs: PRESENCE_LEASE_TTL_MS,
                    updatedAt: Date.now(),
                  });
                }
              });
            } catch (err) {
              logger.warn({ err, serverId: this.serverId }, 'PresenceRouteStore disconnect lease cleanup failed');
            }
          });
        }

        // ── Ack reliability: start grace window, don't yet announce offline ──
        // If daemon reconnects within RECONNECT_GRACE_MS, we replay inflight
        // commands and users never see a failure.
        if (this.graceTimer) clearTimeout(this.graceTimer);
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null;
          this.onReconnectGraceExpired();
        }, RECONNECT_GRACE_MS);
      }
      this.maybeCleanup();
    });

    ws.on('error', (err) => {
      // Errors from a replaced socket belong to its abandoned generation and
      // must not reject requests owned by the current daemon connection.
      if (this.daemonWs !== ws || this.daemonGeneration !== connectionGeneration) return;
      logger.error({ serverId: this.serverId, err }, 'Daemon WS error');
      this.rejectAllPendingFileTransfers('daemon_error');
      this.rejectAllPendingMemorySourcesRequests('daemon_error');
      this.rejectAllPendingHttpTimelineRequests('daemon_error');
      this.rejectAllPendingAgyBankedResetsRequests(AGY_BANKED_RESETS_ERROR.OFFLINE);
      defaultPortForwardRouter.onDaemonDisconnected(this.serverId, connectionGeneration);
      this.closeAllTcpTunnels(1001, 'daemon_error');
      this.clearPendingDaemonTunnelAbortsForGeneration(connectionGeneration);
    });
  }

  // ── Browser connection ─────────────────────────────────────────────────────

  setShareCoverageResolverForTests(resolver: ShareCoverageResolver): void {
    this.shareCoverageResolver = resolver;
  }

  handleShareBrowserConnection(
    ws: WebSocket,
    userId: string,
    db: Database,
    options: {
      ticketId: string;
      target: ShareTarget;
      snapshot: EffectiveCoverage;
      isMobile?: boolean;
      sessionEpoch?: number;
      companion?: CompanionCredentialRecord;
    },
  ): void {
    const effectiveTarget = options.snapshot.serverParticipantAuthority === true
      ? { kind: 'server' as const, serverId: options.target.serverId }
      : options.target;
    const coveredSessionNames = this.baseCoveredSessionNames(effectiveTarget);
    const coveredProjectDirs = this.baseCoveredProjectDirs(effectiveTarget, coveredSessionNames);
    this.browserShareStates.set(ws, {
      userId,
      actorDisplayName: userId,
      ticketId: options.ticketId,
      target: effectiveTarget,
      requestedTarget: options.target,
      snapshot: options.snapshot,
      connectedAt: shareClockNow(),
      coveredSessionNames,
      coveredProjectDirs,
    });
    this.syncShareSweepRegistration();
    this.handleBrowserConnection(ws, userId, db, options.isMobile ?? false, false, options.sessionEpoch ?? 0, false, options.companion);
    void this.refreshShareActorDisplayName(ws);
    void this.refreshShareCoveredSessions(ws);
  }

  async revalidateShareSocketForTests(ws: WebSocket): Promise<void> {
    await this.revalidateShareSocket(ws);
  }

  async sweepShareSocketsForTests(): Promise<void> {
    await this.sweepShareSockets();
  }

  countSharePendingCommandsForUser(userId: string, sessionName: string, commandType: string): number {
    return [...this.inflightCommands.values()].filter((entry) => (
      entry.share?.userId === userId
      && entry.sessionName === sessionName
      && this.rawPayloadType(entry.rawPayload) === commandType
    )).length;
  }

  getActiveDispatchIdForSession(sessionName: string): string | null {
    return this.activeDispatchIds.get(sessionName) ?? null;
  }

  getActiveSubSessionState(sessionName: string): string | null {
    return this.activeSubSessions.get(sessionName)?.state ?? null;
  }

  broadcastShareDiscussionComment(target: ShareTarget, payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    const targetRef = shareTargetKey(target);
    for (const [ws, state] of this.browserShareStates) {
      if (state.target.serverId !== target.serverId) continue;
      if (state.target.kind !== 'server' && shareTargetKey(state.target) !== targetRef) continue;
      safeSend(ws, serialized);
    }
  }

  /**
   * Distributed authority is unavailable/stopped: fence controlled reads synchronously,
   * and when hierarchical team-membership hooks are active, also fence team-dependent
   * standard FULL sockets while preserving owner, explicit share, and public paths.
   */
  failClosedMachineGroupAccess(): void {
    this.controlledBrowserReads.invalidateAll();
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      this.remoteDesktopRouter.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED);
      this.machineTerminalRouter.stopAll(MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED);
    }
    if (isEffectiveTeamMembershipPluginActive()) {
      for (const ws of [...this.standardGroupBrowserSockets]) {
        if (this.browserShareStates.has(ws) || this.controlledTargetBrowserSockets.has(ws)) continue;
        this.cleanupBrowserSocket(ws);
        try { ws.close(1008, 'machine_group_authority_unavailable'); } catch { /* ignore */ }
      }
      this.revokePendingTcpTunnelRegistrations(
        () => true,
        '403 Forbidden',
        1008,
        'machine_group_authority_unavailable',
      );
      this.closeAllTcpTunnels(1008, 'machine_group_authority_unavailable');
    }
  }

  /** A node's group association changed: revoke lost reads immediately, preserving other live coverage. */
  async revalidateMachineGroupAccess(): Promise<void> {
    await Promise.all([
      this.controlledBrowserReads.revalidate(),
      this.remoteDesktopRouter.revalidateUser(),
      this.machineTerminalRouter.revalidateUser(),
      this.revalidateTcpTunnelSessions(),
    ]);
  }

  async revalidateShareSocketsForUser(userId: string): Promise<void> {
    // Synchronous, before any await: from here no socket's cached coverage serves a command.
    this.shareCoverageEpoch += 1;
    // Controlled-node desktop sessions use the same server_shares grant but are
    // not ordinary shared-tab sockets. Revalidate them independently so a
    // Viewer downgrade/revoke ends only that user's peers immediately.
    const remoteDesktopRevalidation = this.remoteDesktopRouter.revalidateUser(userId);
    const machineTerminalRevalidation = this.machineTerminalRouter.revalidateUser(userId);
    const sockets = [...this.browserShareStates]
      .filter(([, state]) => state.userId === userId)
      .map(([ws]) => ws);
    await Promise.all([
      remoteDesktopRevalidation,
      machineTerminalRevalidation,
      this.controlledBrowserReads.revalidate(userId),
      this.revalidateTcpTunnelSessions(userId),
      ...sockets.map((ws) => this.revalidateShareSocket(ws)),
    ]);
  }

  /**
   * Revalidate ordinary non-share FULL browser sockets against live server WS access.
   * Used only on machine-group invalidation when hierarchical team membership hooks are active.
   * On DB lookup failure, fences every affected user's candidate sockets before rethrowing so
   * stale sockets cannot keep receiving broadcasts and durable invalidation is never receipted.
   */
  async revalidateStandardBrowserSockets(userId?: string, dbOverride?: Database): Promise<void> {
    const activeDb = dbOverride ?? this.db;
    if (!activeDb) return;
    const candidates: Array<{ ws: WebSocket; userId: string }> = [];
    for (const ws of this.browserSockets) {
      if (this.browserShareStates.has(ws)) continue;
      if (this.controlledTargetBrowserSockets.has(ws)) continue;
      const socketUserId = this.browserUserIds.get(ws)?.trim();
      if (!socketUserId) continue;
      if (userId && socketUserId !== userId) continue;
      candidates.push({ ws, userId: socketUserId });
    }
    if (candidates.length === 0) return;
    const uniqueUsers = [...new Set(candidates.map((entry) => entry.userId))];
    let firstFailure: unknown = null;
    for (const uid of uniqueUsers) {
      let access: Awaited<ReturnType<typeof resolveServerWebSocketAccess>>;
      try {
        access = await resolveServerWebSocketAccess(activeDb, this.serverId, uid);
      } catch (err) {
        logger.warn({ err, serverId: this.serverId, userId: uid }, 'Standard browser WS revalidation failed; fencing candidate sockets');
        if (firstFailure === null) firstFailure = err;
        for (const entry of candidates) {
          if (entry.userId !== uid) continue;
          if (this.browserUserIds.get(entry.ws) !== uid) continue;
          this.cleanupBrowserSocket(entry.ws);
          try { entry.ws.close(1008, 'machine_group_revalidation_failed'); } catch { /* ignore */ }
        }
        continue;
      }
      if (access) continue;
      for (const entry of candidates) {
        if (entry.userId !== uid) continue;
        if (this.browserUserIds.get(entry.ws) !== uid) continue;
        this.cleanupBrowserSocket(entry.ws);
        try { entry.ws.close(1008, 'machine_group_revoked'); } catch { /* ignore */ }
      }
    }
    if (firstFailure !== null) {
      throw firstFailure;
    }
    await this.revalidateTcpTunnelSessions(userId, activeDb);
  }

  remoteDesktopSessionsForUser(userId: string) {
    return this.remoteDesktopRouter.sessionsForUser(userId);
  }

  stopRemoteDesktopSessionForUser(userId: string, sessionId: string): boolean {
    return this.remoteDesktopRouter.stopSessionForUser(userId, sessionId);
  }

  stopAllRemoteDesktop(
    reason: RemoteDesktopTerminalReason = REMOTE_DESKTOP_TERMINAL_REASON.INTERNAL_ERROR,
  ): void {
    this.remoteDesktopRouter.stopAll(reason);
  }

  stopAllMachineTerminals(
    reason: MachineTerminalErrorCode | string = MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED,
  ): void {
    this.machineTerminalRouter.stopAll(reason);
  }

  /**
   * Anonymous remote-desktop signaling socket. It has no browser/session
   * subscriptions and cannot reach any ordinary bridge command. The sole
   * bounded first frame is the shared bootstrap proof, or an exact route-
   * scoped RESUME after a transient socket loss; only after either authority
   * check can standard remote-desktop signaling enter the Router.
   */
  static handleOpaqueGuestRemoteDesktopConnection(ws: WebSocket, db: Database, clientIp = '0.0.0.0'): void {
    WsBridge.attachGuestRemoteDesktopSocket(ws, db, null, clientIp);
  }

  handleGuestRemoteDesktopConnection(ws: WebSocket, db: Database, clientIp = '0.0.0.0'): void {
    this.db = db;
    WsBridge.attachGuestRemoteDesktopSocket(ws, db, this, clientIp);
  }

  private static attachGuestRemoteDesktopSocket(
    ws: WebSocket,
    db: Database,
    fixedBridge: WsBridge | null,
    clientIp = '0.0.0.0',
  ): void {
    let activeBridge: WsBridge | null = fixedBridge;
    let state: 'quarantined' | 'verifying' | 'admitted' | 'closed' = 'quarantined';
    let receivedFirstFrame = false;
    let inbound = Promise.resolve();
    let quarantineTimer: ReturnType<typeof setTimeout> | null = null;
    const closeUniformly = () => {
      if (state === 'closed') return;
      state = 'closed';
      if (quarantineTimer) clearTimeout(quarantineTimer);
      quarantineTimer = null;
      activeBridge?.remoteDesktopRouter.dropSocket(ws);
      try { ws.close(1008, 'unavailable'); } catch { /* socket already gone */ }
    };
    quarantineTimer = setTimeout(
      closeUniformly,
      REMOTE_DESKTOP_LINK_LIMITS.BOOTSTRAP_TTL_MS,
    );
    quarantineTimer.unref?.();
    const handleMessage = async (data: RawData) => {
      const raw = (data as Buffer).toString();
      if (state === 'closed') return;
      if (state === 'quarantined') {
        if (Buffer.byteLength(raw, 'utf8') > 1024) {
          closeUniformly();
          return;
        }
        let value: unknown;
        try { value = JSON.parse(raw); } catch { closeUniformly(); return; }
        const resume = validateRemoteDesktopBrowserMessage(value);
        if (resume.ok && resume.value.type === REMOTE_DESKTOP_MSG.RESUME) {
          state = 'verifying';
          let targetBridge = fixedBridge;
          if (!targetBridge) {
            const routeRow = await db.queryOne<{ execution_server_id: string | null }>(
              `SELECT execution_server_id
                 FROM remote_desktop_host_routes
                WHERE route_id = $1 AND state IN ('admitting', 'active') AND expires_at > $2
                LIMIT 1`,
              [resume.value.sessionId, Date.now()],
            );
            if (!routeRow?.execution_server_id) {
              closeUniformly();
              return;
            }
            targetBridge = WsBridge.get(routeRow.execution_server_id);
          }
          targetBridge.db = db;
          activeBridge = targetBridge;
          const resumed = await targetBridge.remoteDesktopRouter.resumeGuestBrowser(ws, resume.value);
          if (!resumed || (state as string) === 'closed') {
            closeUniformly();
            return;
          }
          state = 'admitted';
          if (quarantineTimer) clearTimeout(quarantineTimer);
          quarantineTimer = null;
          return;
        }
        const proof = validateRemoteDesktopBootstrapProof(value);
        if (!proof.ok) { closeUniformly(); return; }
        state = 'verifying';
        let targetBridge = fixedBridge;
        if (!targetBridge) {
          const bootRow = await db.queryOne<{ target_server_id: string | null }>(
            `SELECT target_server_id
               FROM remote_desktop_guest_bootstraps
              WHERE ticket_hash = $1 AND redeemed_at IS NULL AND expires_at > $2
              LIMIT 1`,
            [hashBootstrapTicket(proof.value.ticket), Date.now()],
          );
          if (!bootRow?.target_server_id) {
            closeUniformly();
            return;
          }
          targetBridge = WsBridge.get(bootRow.target_server_id);
        }
        targetBridge.db = db;
        activeBridge = targetBridge;
        const admitted = await targetBridge.remoteDesktopRouter.redeemGuestBootstrap(ws, proof.value, clientIp);
        if (!admitted || (state as string) === 'closed') {
          targetBridge.remoteDesktopRouter.dropSocket(ws);
          closeUniformly();
          return;
        }
        state = 'admitted';
        if (quarantineTimer) clearTimeout(quarantineTimer);
        quarantineTimer = null;
        if (!safeSend(ws, JSON.stringify({ type: REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED }))) {
          closeUniformly();
        }
        return;
      }
      if (state !== 'admitted' || !activeBridge || Buffer.byteLength(raw, 'utf8') > SERVER_WS_MAX_PAYLOAD_BYTES) {
        closeUniformly();
        return;
      }
      let message: unknown;
      try { message = JSON.parse(raw); } catch { closeUniformly(); return; }
      const handled = await activeBridge.remoteDesktopRouter.handleGuestBrowser(ws, message);
      if (!handled) closeUniformly();
    };
    ws.on('message', (data) => {
      // The bootstrap proof is the sole frame permitted before atomic
      // redemption. Record first-frame receipt synchronously: a same-tick
      // second frame must close even before the async verifier advances state.
      if (!receivedFirstFrame) {
        receivedFirstFrame = true;
      } else if (state !== 'admitted') {
        closeUniformly();
        return;
      }
      // Once admitted, preserve signaling order across async Router handlers.
      inbound = inbound.then(() => handleMessage(data)).catch(closeUniformly);
    });
    ws.once('close', () => {
      state = 'closed';
      if (quarantineTimer) clearTimeout(quarantineTimer);
      quarantineTimer = null;
      activeBridge?.remoteDesktopRouter.dropSocket(ws);
    });
    ws.once('error', closeUniformly);
  }

  async revalidateShareSocketsForTarget(target: ShareTarget): Promise<void> {
    // Synchronous, before any await: from here no socket's cached coverage serves a command.
    this.shareCoverageEpoch += 1;
    if (target.kind === 'main') {
      this.invalidateSessionOwnershipCache(target.sessionName);
      this.invalidateSessionAgentTypeCache(target.sessionName);
      this.activeMainSessions.delete(target.sessionName);
    } else if (target.kind === 'subsession') {
      const subName = `deck_sub_${target.subSessionId}`;
      this.invalidateSessionOwnershipCache(subName);
      this.invalidateSessionAgentTypeCache(subName);
      this.activeSubSessions.delete(subName);
    } else if (target.kind === 'server') {
      this.invalidateSessionOwnershipCache();
      this.invalidateSessionAgentTypeCache();
    }
    const sockets = [...this.browserShareStates]
      .filter(([, state]) => (
        state.target.serverId === target.serverId
        && (state.target.kind === 'server' || shareTargetKey(state.target) === shareTargetKey(target))
      ))
      .map(([ws]) => ws);
    await Promise.all(sockets.map((ws) => this.revalidateShareSocket(ws)));
  }

  handleBrowserConnection(ws: WebSocket,
    userId: string,
    db: Database,
    isMobile = false,
    controlledTarget = false,
    sessionEpoch = 0,
    standardGroupAuthorized = false,
    companion?: CompanionCredentialRecord,
  ): void {
    if (this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED || this.daemonOwnerUserId === ANONYMOUS_USER_ID) {
      try { ws.close(1008, 'server_unclaimed'); } catch { /* ignore */ }
      return;
    }
    const isStandardGroupSocket = !controlledTarget && !this.browserShareStates.has(ws) && standardGroupAuthorized;
    if (isStandardGroupSocket && isEffectiveTeamMembershipPluginActive() && !machineGroupInvalidationReady(db)) {
      try { ws.close(1008, 'machine_group_authority_unavailable'); } catch { /* ignore */ }
      return;
    }
    this.db = db;
    this.browserSockets.add(ws);
    if (isMobile) {
      this.mobileSockets.add(ws);
      cancelLiveActivityRotationForUser(userId);
    }
    this.browserSubscriptions.set(ws, new Map());
    this.transportSubscriptions.set(ws, new Set());
    this.timelineSubscriptions.set(ws, new Map());
    this.browserUserIds.set(ws, userId);
    this.browserSessionEpochs.set(ws, sessionEpoch);
    if (companion) {
      this.browserCompanionProvenance.set(ws, companion);
    }
    if (isStandardGroupSocket) {
      this.standardGroupBrowserSockets.add(ws);
    }
    if (controlledTarget) {
      this.controlledTargetBrowserSockets.add(ws);
      this.controlledBrowserReads.register(ws, userId);
      this.syncShareSweepRegistration();
      void this.controlledBrowserReads.revalidate(userId);
    }
    const sendInitial = (json: string) => controlledTarget ? this.controlledBrowserReads.send(ws, json) : safeSend(ws, json);
    const shareState = this.browserShareStates.get(ws);

    // Push cached provider statuses so the browser has them immediately — no WS race.
    if (!shareState) {
      for (const [providerId, connected] of this.providerStatus) {
        sendInitial(JSON.stringify({ type: TRANSPORT_MSG.PROVIDER_STATUS, providerId, connected }));
      }
      // Push cached remote sessions for each connected provider
      for (const [providerId, sessions] of this.providerRemoteSessions) {
        sendInitial(JSON.stringify({ type: TRANSPORT_MSG.SESSIONS_RESPONSE, providerId, sessions }));
      }
      for (const [subName, meta] of this.incognitoSubSessionMetadata) {
        const liveState = this.activeSubSessions.get(subName)?.state;
        sendInitial(JSON.stringify(liveState ? { ...meta, state: liveState } : meta));
      }
    }
    // Worker refresh status is durable per controlled node. Replay the latest
    // validated snapshot to browsers that connect after the daemon emitted it,
    // just like the cached capability snapshot below; otherwise a reconnecting
    // UI would regress to the stale worker version until the next refresh.
    if (this.controlledNodeWorkerRefreshStatus) {
      sendInitial(JSON.stringify(this.controlledNodeWorkerRefreshStatus));
    }
    /*
     * R3 v2 PR-σ — Replay the cached `daemon.hello` to newly-connected
     * browsers. Previously the daemon only sent hello on (a) WS
     * connect/reconnect and (b) capability change, and the bridge
     * forwarded it as it arrived but never replayed cached state. Any
     * browser that opened AFTER the daemon's most recent hello would
     * never receive one and its `capability_stale` 30 s TTL would
     * fire as a false-positive "lost contact with the daemon" banner
     * even though the daemon was healthy. Replaying the cached snapshot
     * here gives every newly-connected browser the same starting
     * capability picture as one that was open during the original
     * hello broadcast.
     *
     * A participant share connection needs this exactly as much as the
     * owner: `capabilities` also carries file.transfer.direct.lease.v2,
     * which a participant's own file upload/download and the "WebRTC
     * runtime" diagnostic both gate on. Excluding every share connection
     * here (originally meant to withhold owner-only P2P *workflow launch*
     * state, not general daemon capability) left a participant who joined
     * after the original hello permanently without a capability snapshot
     * — direct transfer never even attempted, and the diagnostic panel
     * stuck on "unavailable" with nothing left to ever correct it. A
     * read-only viewer still doesn't need it.
     */
    if ((!shareState || shareState.snapshot.effectiveRole === 'participant') && this.daemonP2pWorkflowCapabilities) {
      sendInitial(JSON.stringify({
        type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
        daemonId: this.daemonP2pWorkflowCapabilities.daemonId,
        capabilities: this.daemonP2pWorkflowCapabilities.capabilities,
        ...(this.daemonP2pWorkflowCapabilities.timelineProtocolRevision !== undefined
          ? {
            timelineProtocolCapability: TIMELINE_PROTOCOL_CAPABILITY,
            timelineProtocolRevision: this.daemonP2pWorkflowCapabilities.timelineProtocolRevision,
          }
          : {}),
        helloEpoch: this.daemonP2pWorkflowCapabilities.helloEpoch,
        ...(this.daemonP2pWorkflowCapabilities.buildInfo ? { buildInfo: this.daemonP2pWorkflowCapabilities.buildInfo } : {}),
        sentAt: this.daemonP2pWorkflowCapabilities.sentAt,
      }));
    }

    const processBrowserMessage = async (data: unknown): Promise<void> => {
      if (!this.browserUserIds.has(ws)) return;
      let raw = (data as Buffer).toString();
      if (Buffer.byteLength(raw, 'utf8') > MAX_BROWSER_PAYLOAD) {
        logger.warn({ serverId: this.serverId }, 'Browser message too large — dropped');
        try { ws.send(JSON.stringify({ type: 'error', error: 'payload_too_large' })); } catch { /* ignore */ }
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        const hasValidId = (typeof msg.id === 'number' && Number.isFinite(msg.id)) || typeof msg.id === 'string';
        safeSend(ws, JSON.stringify(hasValidId ? { type: 'pong', id: msg.id } : { type: 'pong' }));
        return;
      }

      // Browser rate limit — drop with error response so frontend can handle it.
      // Gated by BROWSER_RATE_LIMIT_ENABLED. See the constant's docs above for
      // why it's currently off; the entire block is preserved (and inert) so
      // re-enabling is a one-line flip with no semantic risk.
      if (BROWSER_RATE_LIMIT_ENABLED) {
        const browserId = this.getBrowserId(ws);
        if (!this.browserRateLimiter.check(browserId, BROWSER_RATE_LIMIT, BROWSER_RATE_WINDOW)) {
          logger.warn({ serverId: this.serverId, type: msg.type }, 'Browser rate limit exceeded — dropped');
          safeSend(ws, JSON.stringify({ type: 'error', code: 'rate_limited', message: 'Too many requests', originalType: msg.type, requestId: msg.requestId }));
          // If the dropped message is a session.send, also emit command.failed
          // so the web UI's optimistic bubble flips to failed immediately
          // instead of waiting 30s for the client-side timeout. Without this,
          // a mobile browser that flaps subscribe/unsubscribe can easily
          // exceed the per-browser rate limit — the user then sees their
          // send bubble spin for 30 full seconds with no signal why.
          if (msg.type === 'session.send' && typeof msg.commandId === 'string') {
            const rlSessionName = typeof msg.sessionName === 'string'
              ? msg.sessionName
              : (typeof msg.session === 'string' ? msg.session : '');
            if (rlSessionName) {
              safeSend(ws, JSON.stringify({
                type: MSG_COMMAND_FAILED,
                commandId: msg.commandId,
                session: rlSessionName,
                reason: ACK_FAILURE_DAEMON_ERROR,
                retryable: true,
              }));
            }
          }
          return;
        }
      }

      if (typeof msg.type !== 'string') {
        return;
      }

      // Test-only observability for the real-browser performance harness. It
      // is disabled unless explicitly enabled in the compose environment and
      // exposes counters plus live per-socket queue/buffer state without
      // routing through the daemon or delaying any control frame.
      if (msg.type === 'perf.debug.timeline_metrics' && process.env.IMCODES_PERF_DEBUG === '1') {
        const sockets = [...this.browserSockets].map((socket, index) => ({
          index,
          bufferedAmount: typeof socket.bufferedAmount === 'number' ? socket.bufferedAmount : 0,
          queue: this.timelineQueues.get(socket)?.snapshot() ?? { bytes: 0, pending: 0, sending: false },
          subscriptions: [...(this.timelineSubscriptions.get(socket)?.entries() ?? [])].map(([sessionName, mode]) => ({ sessionName, mode })),
        }));
        safeSend(ws, JSON.stringify({ type: msg.type, requestId: msg.requestId, counters: snapshotCounters(), sockets }));
        return;
      }

      const shareState = this.browserShareStates.get(ws);
      if (shareState) {
        const shareCommandDecision = await this.evaluateShareScopedBrowserCommand(ws, msg);
        if (!shareCommandDecision.allowed) {
          this.rejectShareScopedBrowserCommand(ws, msg, shareCommandDecision.reason);
          if (shareCommandDecision.closeSocket) {
            try { ws.close(1008, shareCommandDecision.reason); } catch { /* ignore */ }
          }
          return;
        }
        if ('stampedMessage' in shareCommandDecision && shareCommandDecision.stampedMessage) {
          msg = shareCommandDecision.stampedMessage;
          raw = JSON.stringify(msg);
        }
        if (shareState.target.kind !== 'server' && typeof msg.type === 'string' && REPO_REQUEST_TYPES.has(msg.type) && msg.projectDir !== FS_SESSION_ROOT_PATH) {
          this.rejectShareScopedBrowserCommand(ws, msg, SHARE_REASONS.DIRECT_SURFACE_DENIED);
          return;
        }
      } else if (
        Object.prototype.hasOwnProperty.call(msg, OWNER_MACHINE_AUTHORITY_FIELD)
        || Object.prototype.hasOwnProperty.call(msg, SHARED_MACHINE_AUTHORITY_FIELD)
        || Object.prototype.hasOwnProperty.call(msg, 'sharedActor')
      ) {
        const sanitized = { ...msg };
        delete sanitized[OWNER_MACHINE_AUTHORITY_FIELD];
        delete sanitized[SHARED_MACHINE_AUTHORITY_FIELD];
        delete sanitized.sharedActor;
        msg = sanitized;
        raw = JSON.stringify(msg);
      }
      const browserMessageType = typeof msg.type === 'string' ? msg.type : '';
      if (!browserMessageType) {
        return;
      }
      // Preferences are private to the authenticated sender, including
      // ordinary server-group member sockets and queued/replayed sends.
      if (browserMessageType === 'session.send' && userId) {
        msg = { ...msg, userId };
        raw = JSON.stringify(msg);
      }

      // Clamp browser-controlled history page sizes before the daemon or
      // bridge can retain the request. This applies to every ingress path,
      // including older clients that still ask for thousands of events.
      if (msg.type === TIMELINE_MESSAGES.HISTORY_REQUEST || msg.type === TIMELINE_MESSAGES.PAGE_REQUEST) {
        msg = boundTimelineHistoryRequest(msg);
        raw = JSON.stringify(msg);
      }

      if (BROWSER_DATA_READ_TYPES.has(browserMessageType)) {
        const browserId = this.getBrowserId(ws);
        if (!this.browserDataReadRateLimiter.check(
          `data-read:${browserId}`,
          BROWSER_DATA_READ_RATE_LIMIT,
          BROWSER_DATA_READ_RATE_WINDOW_MS,
        )) {
          incrementCounter('ws_bridge_browser_data_read_rate_limited', { type: browserMessageType });
          logger.warn({ serverId: this.serverId, type: browserMessageType }, 'Browser data read rate limit exceeded');
          this.rejectBrowserDataReadOverload(ws, msg);
          return;
        }
      }

      if (this.directFileTransferRouter.handleBrowser(ws, userId, msg)) {
        return;
      }
      // Installs on the daemon's own computer share the remote_desktop.*
      // namespace with signalling but are not signalling: the router below
      // answered them `invalid_request`, so the install buttons never reached
      // the daemon. Routed first, and only for the daemon's owner.
      if (browserMessageType === REMOTE_DESKTOP_INSTALL_MSG.REQUEST
        || browserMessageType === REMOTE_DESKTOP_LOGIN_SCREEN_MSG.REQUEST) {
        this.forwardDaemonInstallRequest(userId, raw);
        return;
      }
      // Keep every non-remote browser message on the existing synchronous
      // fast path. Only the remote-desktop namespace can enter DB-backed
      // admission, and the router consumes invalid namespaced frames too.
      if (this.remoteDesktopRouter.handlesType(browserMessageType)) {
        await this.remoteDesktopRouter.handleBrowser(ws, userId, msg);
        return;
      }
      if (this.machineTerminalRouter.handlesType(browserMessageType)) {
        await this.machineTerminalRouter.handleBrowser(ws, userId, msg);
        return;
      }
      if (this.controlledTargetBrowserSockets.has(ws)) {
        incrementCounter('remote_desktop.controlled_browser_non_remote_drop', { type: browserMessageType });
        return;
      }

      if (AGY_BANKED_RESETS_REQUEST_TYPES.has(browserMessageType)) {
        this.handleAgyBankedResetsBrowserMessage(ws, userId, msg);
        return;
      }

      if (msg.type === SESSION_GROUP_CLONE_MSG.START || msg.type === SESSION_GROUP_CLONE_MSG.CANCEL) {
        await this.handleBrowserSessionGroupCloneCommand(ws, msg);
        return;
      }

      const isOpenSpecAutoDeliverNamespace = browserMessageType.startsWith(`${OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE}.`);
      if (isOpenSpecAutoDeliverNamespace && !isOpenSpecAutoDeliverMessageType(browserMessageType)) {
        safeSend(ws, JSON.stringify({
          type: 'error',
          code: 'unknown_openspec_auto_deliver_type',
          originalType: browserMessageType,
          requestId: msg.requestId,
        }));
        return;
      }

      if (isOpenSpecAutoDeliverMessageType(browserMessageType)) {
        if (
          browserMessageType !== OPENSPEC_AUTO_DELIVER_MSG.LAUNCH
          && browserMessageType !== OPENSPEC_AUTO_DELIVER_MSG.STOP
          && browserMessageType !== OPENSPEC_AUTO_DELIVER_MSG.STATUS_REQUEST
          && browserMessageType !== OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST
        ) {
          safeSend(ws, JSON.stringify({
            type: 'error',
            code: 'wrong_peer',
            originalType: browserMessageType,
            requestId: msg.requestId,
          }));
          return;
        }
        if (typeof msg.serverId === 'string' && msg.serverId !== this.serverId) {
          safeSend(ws, JSON.stringify({
            type: 'error',
            code: 'wrong_server',
            originalType: browserMessageType,
            requestId: msg.requestId,
          }));
          return;
        }
        const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : '';
        const auth = await this.authorizeOpenSpecAutoDeliverBrowserRequest(ws, sessionName, browserMessageType);
        if (!auth.ok) {
          this.sendOpenSpecAutoDeliverUnauthorized(ws, browserMessageType, msg.requestId);
          return;
        }
        if (browserMessageType === OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST) {
          const shareState = this.browserShareStates.get(ws);
          let rows = sessionName
            ? this.openspecAutoDeliverProjectionCache.getListRowsForSession(sessionName)
            : this.openspecAutoDeliverProjectionCache.getAllListRows();
          if (shareState) {
            rows = rows.filter((row) =>
              shareStateCoversSession(shareState, row.owningMainSessionName)
              || (row.launchedFromSessionName ? shareStateCoversSession(shareState, row.launchedFromSessionName) : false)
              || (row.targetImplementationSessionName ? shareStateCoversSession(shareState, row.targetImplementationSessionName) : false),
            );
          }
          safeSend(ws, JSON.stringify({
            type: OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE,
            requestId: msg.requestId,
            rows,
            authoritative: true,
          }));
          return;
        }
        if (!this.daemonWs || this.daemonWs.readyState !== WebSocket.OPEN || !this.authenticated) {
          if (browserMessageType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH) {
            safeSend(ws, JSON.stringify({
              type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH_ERROR,
              requestId: msg.requestId,
              error: 'daemon_offline',
            }));
          } else if (browserMessageType === OPENSPEC_AUTO_DELIVER_MSG.STOP) {
            safeSend(ws, JSON.stringify({
              type: OPENSPEC_AUTO_DELIVER_MSG.STOP_ACK,
              requestId: msg.requestId,
              ok: false,
              error: 'daemon_offline',
            }));
          } else {
            safeSend(ws, JSON.stringify({
              type: OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION,
              requestId: msg.requestId,
              projection: null,
            }));
          }
          return;
        }
        if (!this.registerPendingOpenSpecAutoDeliverRequest(ws, msg)) {
          this.sendOpenSpecAutoDeliverDuplicateRequest(ws, browserMessageType, msg.requestId);
          return;
        }
        this.sendToDaemon(JSON.stringify({ ...msg, serverId: this.serverId }));
        return;
      }

      const p2pBrowserMessage = parseP2pWorkflowMessageType(browserMessageType);
      if (p2pBrowserMessage.kind === 'drop' && p2pBrowserMessage.reason === 'unknown_p2p_message') {
        incrementCounter('p2p.bridge.unknown_message_drop', { direction: 'browser_to_daemon' });
        logger.warn({ serverId: this.serverId, type: browserMessageType }, 'unknown browser p2p message — dropped');
        return;
      }
      if (p2pBrowserMessage.kind === 'known') {
        const descriptor = p2pBrowserMessage.descriptor;
        if (
          !descriptor.allowedIngress.includes('browser')
          || descriptor.response
          || descriptor.serverHandling !== 'forward_to_daemon'
        ) {
          incrementCounter('p2p.bridge.wrong_peer_drop', { direction: 'browser_to_daemon', type: browserMessageType });
          logger.warn({ serverId: this.serverId, type: browserMessageType }, 'browser attempted disallowed p2p route — dropped');
          safeSend(ws, JSON.stringify({
            type: 'error',
            code: P2P_BRIDGE_ERROR_CODES.WRONG_PEER,
            originalType: browserMessageType,
            requestId: msg.requestId,
          }));
          return;
        }
        if (descriptor.requestScoped && !this.registerP2pWorkflowRequest(ws, msg, descriptor)) {
          return;
        }
      }

      if (this.isBrowserForbiddenDaemonCommandType(browserMessageType)) {
        logger.warn({ serverId: this.serverId, type: browserMessageType }, 'Browser attempted server-only daemon command — rejected');
        safeSend(ws, JSON.stringify({
          type: 'error',
          code: 'server_only_command',
          originalType: browserMessageType,
          requestId: msg.requestId,
        }));
        return;
      }

      if (msg.type === SESSION_IDENTITY_WS.RESOLVE_QUERY) {
        await this.handleSessionIdentityResolveQuery(ws, msg);
        return;
      }
      if (msg.type === MEMORY_WS.FEATURES_QUERY) {
        await this.handleMemoryFeaturesQuery(ws, msg);
        return;
      }
      if (msg.type === MEMORY_WS.FEATURES_SET) {
        await this.handleMemoryFeaturesSet(ws, msg);
        return;
      }

      if (isMemoryManagementRequestType(msg.type)) {
        const requestId = this.registerMemoryManagementRequest(ws, msg);
        if (!requestId) return;
        try {
          this.sendToDaemon(JSON.stringify(await this.withMemoryManagementContext(ws, msg, requestId)));
        } catch (error) {
          this.failMemoryManagementForward(ws, msg, requestId, error);
        }
        return;
      }

      if (msg.type === REPO_MSG.CHECKOUT_BRANCH) {
        const authorized = await this.verifyRepoCheckoutAuthorization(ws, msg);
        if (!authorized) return;
      }

      if (REPO_REQUEST_TYPES.has(browserMessageType)) {
        this.registerPendingRepoRoute(ws, msg);
      }

      // Track fs.ls requests for single-cast response routing
      if (msg.type === 'fs.ls' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('fs.ls', ws, msg);
      }

      // Track fs.read requests for single-cast response routing
      if (msg.type === 'fs.read' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('fs.read', ws, msg);
      }

      // Track fs.git_status requests for single-cast response routing
      if (msg.type === 'fs.git_status' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('fs.git_status', ws, msg);
      }

      // Track fs.git_diff requests for single-cast response routing
      if (msg.type === 'fs.git_diff' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('fs.git_diff', ws, msg);
      }

      // Track file.search requests for single-cast response routing
      if (msg.type === 'file.search' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('file.search', ws, msg);
      }

      // Track fs.write requests for single-cast response routing
      if (msg.type === 'fs.write' && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute('fs.write', ws, msg);
      }

      // Track fs.rename requests for single-cast response routing
      if (msg.type === FS_TRANSPORT_MSG.RENAME && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute(FS_TRANSPORT_MSG.RENAME, ws, msg);
      }

      // Track fs.delete requests for single-cast response routing
      if (msg.type === FS_TRANSPORT_MSG.DELETE && typeof msg.requestId === 'string') {
        this.registerPendingFsRoute(FS_TRANSPORT_MSG.DELETE, ws, msg);
      }

      // Validate and track timeline request ids for single-cast response routing.
      // This eliminates the race where terminal.subscribe's async ownership check hasn't completed
      // before the daemon responds with timeline data - without this, the response is silently dropped.
      if (TIMELINE_REQUEST_TYPES.has(browserMessageType)) {
        if (!await this.verifyTimelineBrowserRequest(ws, msg)) return;
        if (typeof msg.requestId === 'string') {
          this.registerPendingTimelineRequest(ws, msg);
        }
      }

      // Explicit per-socket timeline quality. This is intentionally separate
      // from terminal/chat subscriptions: a companion tab can subscribe to a
      // session in summary mode without inheriting another socket's stream.
      if (msg.type === TIMELINE_MESSAGES.SUBSCRIBE) {
        if (typeof msg.sessionName === 'string') {
          await this.handleTimelineSubscription(ws, msg);
        }
        return;
      }
      if (msg.type === TIMELINE_MESSAGES.UNSUBSCRIBE) {
        if (typeof msg.sessionName === 'string') {
          this.timelineProtocolSockets.add(ws);
          this.timelineSubscriptions.get(ws)?.delete(msg.sessionName);
          this.clearTimelineLatestValueFingerprints(ws, msg.sessionName);
        }
        return;
      }

      // Track terminal subscriptions for binary routing + ref-counted daemon forwarding
      if (msg.type === 'terminal.subscribe' && typeof msg.session === 'string') {
        const sessionName = msg.session;
        const rawMode = typeof msg.raw === 'boolean' ? msg.raw : true;
        const revision = this.bumpTerminalSubscriptionRevision(ws, sessionName);
        let socketPendingSubs = this.pendingTerminalSubscribes.get(ws);
        if (!socketPendingSubs) {
          socketPendingSubs = new Map();
          this.pendingTerminalSubscribes.set(ws, socketPendingSubs);
        }
        const subPromise = this.verifySessionOwnershipWithSubSessionRetry(sessionName)
          .then((allowed) => {
            if (!allowed) {
              logger.warn({ serverId: this.serverId, sessionName }, 'terminal.subscribe: session not owned by this server — rejected');
              return;
            }
            if (!this.isCurrentTerminalSubscriptionRevision(ws, sessionName, revision)) return;
            this.addBrowserSessionSubscription(ws, sessionName, rawMode, raw, revision);
          })
          .finally(() => {
            const currentMap = this.pendingTerminalSubscribes.get(ws);
            if (currentMap?.get(sessionName) === subPromise) {
              currentMap.delete(sessionName);
              if (currentMap.size === 0) this.pendingTerminalSubscribes.delete(ws);
            }
          });
        socketPendingSubs.set(sessionName, subPromise);
        return;
      } else if (msg.type === 'terminal.unsubscribe' && typeof msg.session === 'string') {
        this.removeBrowserSessionSubscription(ws, msg.session);
        return; // forwarding handled inside (only on 1→0)
      }

      if (msg.type === 'terminal.snapshot_request' && typeof msg.sessionName === 'string') {
        const sessionName = msg.sessionName;
        if (shareState && !shareStateCoversSession(shareState, sessionName)) {
          return;
        }
        const clientRequestId = typeof msg.requestId === 'string' && msg.requestId.trim()
          ? msg.requestId.trim()
          : undefined;
        const pendingSub = this.pendingTerminalSubscribes.get(ws)?.get(sessionName);
        void (async () => {
          if (pendingSub) {
            await pendingSub.catch(() => {});
          }
          const allowed = await this.verifySessionOwnershipWithSubSessionRetry(sessionName);
          if (!allowed) {
            logger.warn({ serverId: this.serverId, sessionName }, 'terminal.snapshot_request: session not owned by this server — rejected');
            return;
          }
          if (ws.readyState !== WebSocket.OPEN) return;
          const shareNow = this.browserShareStates.get(ws);
          if (shareNow && !shareStateCoversSession(shareNow, sessionName)) return;
          const bridgeRequestId = `trr_${randomHex(12)}`;
          const timer = setTimeout(() => {
            this.pendingTerminalReplayRequests.delete(bridgeRequestId);
          }, 15_000);
          this.pendingTerminalReplayRequests.set(bridgeRequestId, {
            socket: ws,
            sessionName,
            ...(clientRequestId ? { clientRequestId } : {}),
            timer,
          });
          this.sendToDaemon(JSON.stringify({
            ...msg,
            sessionName,
            requestId: bridgeRequestId,
          }));
        })();
        return;
      }

      // Track transport (chat) subscriptions for session-scoped transport event delivery
      if (msg.type === TRANSPORT_MSG.CHAT_SUBSCRIBE && typeof msg.sessionId === 'string') {
        const sessionId = msg.sessionId;
        const hasForceHistoryFlag = Object.prototype.hasOwnProperty.call(msg, 'forceHistory');
        const forceHistory = (msg as { forceHistory?: unknown }).forceHistory === true;
        const alreadySubscribed = this.transportSubscriptions.get(ws)?.has(sessionId) ?? false;
        const revision = this.bumpTransportSubscriptionRevision(ws, sessionId);
        void this.verifySessionOwnershipWithSubSessionRetry(sessionId).then((allowed) => {
          if (!allowed) {
            logger.warn({ serverId: this.serverId, sessionId }, 'chat.subscribe: session not owned by this server — rejected');
            return;
          }
          if (!this.isCurrentTransportSubscriptionRevision(ws, sessionId, revision)) return;
          if (ws.readyState !== WebSocket.OPEN) return;
          this.transportSubscriptions.get(ws)?.add(sessionId);
          // Client v2 can explicitly send forceHistory:false to repair the
          // transport live subscription after a foreground probe without
          // triggering daemon chat.history replay. Legacy clients omit the flag,
          // so their first subscribe keeps the old replay behavior.
          if (forceHistory || (!hasForceHistoryFlag && !alreadySubscribed)) {
            this.sendToDaemon(raw);
          }
        });
        return;
      }
      if (msg.type === TRANSPORT_MSG.CHAT_UNSUBSCRIBE && typeof msg.sessionId === 'string') {
        this.bumpTransportSubscriptionRevision(ws, msg.sessionId);
        this.transportSubscriptions.get(ws)?.delete(msg.sessionId);
        return;
      }

      if (containsLegacyLiveQueueEvidence(msg)) {
        logger.warn({ serverId: this.serverId, type: browserMessageType }, 'legacy transport queue evidence from browser rejected');
        return;
      }

      if (browserMessageType === SHARE_BROWSER_COMMANDS.DISCUSSION_COMMENT && this.browserShareStates.has(ws)) {
        await this.handleShareDiscussionCommentCommand(ws, msg);
        return;
      }

      const isOwnerTurnCommand = this.isTurnAuthorityCommandType(browserMessageType);
      if (!shareState && (isOwnerTurnCommand || SHARE_PROCESS_INPUT_COMMANDS.has(browserMessageType))) {
        const targetSession = typeof msg.sessionName === 'string'
          ? msg.sessionName.trim()
          : (typeof msg.session === 'string' ? msg.session.trim() : '');
        const capturedMsg = msg;
        const capturedRaw = raw;
        await this.enqueueOwnerCommand(ws, async () => {
          const commandId = typeof capturedMsg.commandId === 'string' ? capturedMsg.commandId : '';
          const isTrackedAckTurn = isOwnerTurnCommand && commandId.length > 0 && targetSession.length > 0;
          if (isTrackedAckTurn && this.inflightCommands.has(commandId)) {
            return;
          }
          if (isTrackedAckTurn && !this.isDaemonConnected()) {
            if (capturedMsg.type === ASK_ANSWER_COMMAND) {
              this.commandAckOrigins.record(commandId, ws);
            }
            this.handleOutboundSessionSend(ws, commandId, targetSession, capturedRaw);
            return;
          }
          if (!isTrackedAckTurn && !this.isDaemonConnected()) {
            this.sendToDaemon(capturedRaw);
            return;
          }
          let stampedMsg = capturedMsg;
          let stampedRaw = capturedRaw;
          if (targetSession && this.db && this.directFileTransferTicketSigningKey && userId) {
            const actionId = commandId || `${browserMessageType === ASK_ANSWER_COMMAND ? 'owner-ask' : 'owner-send'}-${randomHex(8)}`;
            const maxAttempts = !isTrackedAckTurn && isOwnerTurnCommand ? 2 : 1;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              const expectedWs = this.daemonWs;
              const expectedGen = this.daemonConnectionGeneration();
              if (!expectedWs || !this.isDaemonConnected()) break;
              const token = isOwnerTurnCommand
                ? await this.mintOwnerTurnAuthority(userId, targetSession, actionId, { ws: expectedWs, generation: expectedGen })
                : await this.ownerInputMachineAuthority(ws, userId, targetSession);
              if (token) {
                if (!this.isDaemonConnected() || this.daemonWs !== expectedWs || this.daemonConnectionGeneration() !== expectedGen) {
                  revokeTurnAuthorityGrantByToken(this.serverId, token);
                } else {
                  stampedMsg = { ...capturedMsg, [OWNER_MACHINE_AUTHORITY_FIELD]: token };
                  stampedRaw = JSON.stringify(stampedMsg);
                  break;
                }
              } else if (
                !this.isDaemonConnected()
                || this.daemonWs !== expectedWs
                || this.daemonConnectionGeneration() !== expectedGen
              ) {
                continue;
              } else {
                break;
              }
            }
          }
          if (isTrackedAckTurn) {
            if (stampedMsg.type === ASK_ANSWER_COMMAND) {
              this.commandAckOrigins.record(commandId, ws);
            }
            this.handleOutboundSessionSend(ws, commandId, targetSession, stampedRaw);
            return;
          }
          this.sendToDaemon(stampedRaw);
        });
        return;
      }

      // ── command.ack reliability: intercept user sends and cancels ───────
      //
      // Three cases:
      //   1. daemon fully offline (past grace)       → immediately command.failed
      //   2. daemon transiently offline (in grace)   → buffer + replay on reconnect
      //   3. daemon online                           → forward + arm 5s ack timeout
      //
      // In all cases we record an inflight entry so that the later command.ack
      // (or timeout / disconnect) can correlate back to the right browser.
      if ((msg.type === 'session.send'
        || msg.type === DAEMON_COMMAND_TYPES.SESSION_CANCEL
        || msg.type === 'session.undo_queued_message'
        || msg.type === ASK_ANSWER_COMMAND)
        && typeof msg.commandId === 'string') {
        const sessionName = typeof msg.sessionName === 'string'
          ? msg.sessionName
          : (typeof msg.session === 'string' ? msg.session : '');
        if (sessionName) {
          // An answer can come from a page that never subscribed to the session
          // (the question card is app-level): route its ack back to this socket.
          if (msg.type === ASK_ANSWER_COMMAND) this.commandAckOrigins.record(msg.commandId, ws);
          this.handleOutboundSessionSend(ws, msg.commandId, sessionName, raw);
          return;
        }
        // Malformed: no sessionName — fall through to regular forwarding,
        // the daemon will ignore it. Don't drop silently here.
      }

      // Peer-audit controls are non-queueing RPCs. Never replay an audit after
      // the browser timed out against an older daemon generation.
      if ((msg.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES
        || msg.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START
        || msg.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_CANCEL)
        && typeof msg.commandId === 'string') {
        const responseType = msg.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES
          ? PEER_AUDIT_MESSAGES.CANDIDATES
          : msg.type === DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START
            ? PEER_AUDIT_MESSAGES.QUICK_RESULT
            : PEER_AUDIT_MESSAGES.CANCEL_RESULT;
        if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) {
          safeSend(ws, JSON.stringify({ type: responseType, commandId: msg.commandId, ok: false, error: PEER_AUDIT_COMMAND_ERRORS.DAEMON_UNAVAILABLE }));
          return;
        }
        // Reserve the unicast route BEFORE forwarding to daemon. This
        // ensures a late reply cannot be broadcast even if the request
        // hits an idle daemon or fails to land.
        const reservation = this.peerAuditRouter.insert({
          socket: ws,
          commandId: msg.commandId,
          requestType: msg.type,
          responseType,
        });
        if (!reservation.ok) {
          // Per-socket / global capacity reached. Fail closed: refuse the
          // request rather than letting it leak via broadcast.
          safeSend(ws, JSON.stringify({
            type: responseType,
            commandId: msg.commandId,
            ok: false,
            error: PEER_AUDIT_COMMAND_ERRORS.ROUTE_RESERVATION_FAILED,
            reason: reservation.reason,
          }));
          return;
        }
        try {
          this.daemonWs.send(raw);
        } catch {
          // Forward failed; release the reserved route and report.
          this.peerAuditRouter.drop(responseType, msg.commandId, ws);
          safeSend(ws, JSON.stringify({ type: responseType, commandId: msg.commandId, ok: false, error: PEER_AUDIT_COMMAND_ERRORS.DAEMON_UNAVAILABLE }));
        }
        return;
      }

      if (TIMELINE_REQUEST_TYPES.has(browserMessageType) && this.registerTimelineHistoryAlias(msg)) return;
      // Generic commandId-bearing commands (session.identity.refresh,
      // session.edit_queued_message, transport-queue append, timeline
      // message delete, ...) aren't tracked by a more specific mechanism
      // (inflightCommands / peerAuditRouter above) -- record the origin so
      // their eventual command.ack can reach this socket even if it never
      // subscribes to the session.
      if (typeof msg.commandId === 'string') {
        this.commandAckOrigins.record(msg.commandId, ws);
        this.startAckHousekeepingIfNeeded();
      }
      if (msg.type === SUPERVISION_TASK_CONSOLE_MSG.SUBSCRIBE || msg.type === SUPERVISION_TASK_CONSOLE_MSG.UNSUBSCRIBE) {
        this.trackBrowserConsoleSubscription(ws, msg);
      }
      if (browserMessageType === 'subsession.start' && msg.incognito === true && typeof msg.id === 'string' && msg.id) {
        const agentType = typeof msg.sessionType === 'string' && msg.sessionType ? msg.sessionType : undefined;
        const parentSession = typeof msg.parentSession === 'string' && msg.parentSession ? msg.parentSession : undefined;
        const subSessionName = `deck_sub_${msg.id}`;
        const daemonCapable = !this.daemonP2pWorkflowCapabilities
          || this.daemonP2pWorkflowCapabilities.capabilities.includes(SESSION_INCOGNITO_CAPABILITY);
        if (
          !supportsSessionIncognito(agentType)
          || !this.daemonWs
          || !this.authenticated
          || this.daemonWs.readyState !== WebSocket.OPEN
          || !daemonCapable
        ) {
          this.cleanupIncognitoSubSession(subSessionName, msg.id);
          const errorFrame = JSON.stringify({
            type: 'session.error',
            id: msg.id,
            session: subSessionName,
            sessionName: subSessionName,
            ...(parentSession ? { project: parentSession } : {}),
            incognito: true,
            message: SESSION_INCOGNITO_UNSUPPORTED,
          });
          this.broadcastToBrowsers(errorFrame);
          this.broadcastToBrowsers(JSON.stringify({
            type: 'subsession.removed',
            id: msg.id,
            sessionName: subSessionName,
          }));
          return;
        }
        const subLabel = typeof msg.label === 'string' && msg.label.trim() ? msg.label.trim() : undefined;
        const subRuntimeType = agentType ? getSessionRuntimeType(agentType) : undefined;
        this.rejectedIncognitoSubSessions.delete(subSessionName);
        this.incognitoSessions.add(subSessionName);
        this.pendingIncognitoSubSessionStarts.set(subSessionName, { id: msg.id, sessionName: subSessionName });
        this.activeSubSessions.set(subSessionName, {
          name: subSessionName,
          state: 'starting',
          label: subLabel,
          parentSession,
          agentType,
          runtimeType: subRuntimeType,
        });
        this.incognitoSubSessionMetadata.set(subSessionName, {
          type: 'subsession.created',
          id: msg.id,
          sessionName: subSessionName,
          sessionType: agentType ?? null,
          runtimeType: subRuntimeType ?? null,
          providerId: subRuntimeType === 'transport' ? (agentType ?? null) : null,
          cwd: typeof msg.cwd === 'string' ? msg.cwd : null,
          label: subLabel ?? null,
          parentSession: parentSession ?? null,
          state: 'starting',
          ...(typeof msg.ccPresetId === 'string'
            ? { ccPresetId: msg.ccPresetId }
            : (typeof msg.ccPreset === 'string' ? { ccPresetId: msg.ccPreset } : {})),
          requestedModel: typeof msg.requestedModel === 'string'
            ? msg.requestedModel
            : (typeof msg.model === 'string' ? msg.model : null),
          activeModel: typeof msg.requestedModel === 'string'
            ? msg.requestedModel
            : (typeof msg.model === 'string' ? msg.model : null),
          effort: typeof msg.thinking === 'string'
            ? msg.thinking
            : (typeof msg.effort === 'string' ? msg.effort : null),
          transportConfig: msg.transportConfig && typeof msg.transportConfig === 'object' ? msg.transportConfig : null,
          incognito: true,
        });
      }
      if (browserMessageType === 'subsession.stop' && typeof msg.sessionName === 'string' && msg.sessionName) {
        const stopTarget = msg.sessionName;
        const isIncognitoTarget = this.incognitoSessions.has(stopTarget)
          || this.pendingIncognitoSubSessionStarts.has(stopTarget);
        const daemonUnavailable = !this.daemonWs
          || !this.authenticated
          || this.daemonWs.readyState !== WebSocket.OPEN;
        if (isIncognitoTarget && (this.pendingIncognitoSubSessionStarts.has(stopTarget) || daemonUnavailable)) {
          this.cleanupIncognitoSubSession(stopTarget);
        }
      }
      if (browserMessageType === 'subsession.rebuild_all') {
        if (msg.supportsCreatedBatch === true) this.batchCreatedBrowsers.add(ws);
        this.sendToDaemon(JSON.stringify({ ...msg, supportsSyncBatch: true }));
        return;
      }
      this.sendToDaemon(raw);
    };
    // An owner socket runs each message straight away. A share-scoped socket
    // is checked against the DB before each command, so its messages go
    // through per-socket ordered lanes (see scheduleShareBrowserMessage).
    ws.on('message', (data) => {
      if (!this.browserShareStates.has(ws)) {
        void processBrowserMessage(data);
        return;
      }
      this.scheduleShareBrowserMessage(ws, data, processBrowserMessage);
    });

    ws.on('close', () => {
      this.cleanupBrowserSocket(ws);
      this.maybeCleanup();
    });

    ws.on('error', () => {
      this.cleanupBrowserSocket(ws);
      this.maybeCleanup();
    });
  }

  /**
   * Order a share-scoped socket's commands. Each one awaits a coverage check
   * (possibly a DB round trip), and unordered awaits let a later keystroke
   * overtake an earlier one. Messages are therefore chained per socket and per
   * lane: keyboard input and resize in one lane, every other command in
   * another, so a slow `session.send` never delays typing and typing never
   * delays it. Stop, approval answers and pings take no lane at all, so they
   * are never queued behind anything.
   */
  private scheduleShareBrowserMessage(
    ws: WebSocket,
    data: unknown,
    run: (data: unknown) => Promise<void>,
  ): void {
    const lane = shareBrowserMessageLane(data);
    if (lane === SHARE_MESSAGE_LANE.PRIORITY) {
      void run(data).catch((err) => {
        logger.warn({ err, serverId: this.serverId }, 'Share priority command failed');
        this.rejectShareCommandFailure(ws, data);
      });
      return;
    }
    let lanes = this.shareMessageLanes.get(ws);
    if (!lanes) {
      lanes = new Map();
      this.shareMessageLanes.set(ws, lanes);
    }
    const current = lanes.get(lane) ?? { tail: Promise.resolve(), pending: 0 };
    if (current.pending >= SHARE_MESSAGE_LANE_MAX_PENDING) {
      incrementCounter('ws_bridge_share_lane_overflow', { lane });
      logger.warn({ serverId: this.serverId, lane, pending: current.pending }, 'Share command lane overflow — message dropped');
      this.rejectShareCommandFailure(ws, data, SHARE_REASONS.RATE_LIMITED);
      return;
    }
    current.pending += 1;
    current.tail = current.tail
      .then(() => run(data))
      .catch((err) => {
        logger.warn({ err, serverId: this.serverId, lane }, 'Share command failed');
        this.rejectShareCommandFailure(ws, data);
      })
      .finally(() => { current.pending -= 1; });
    lanes.set(lane, current);
  }

  /**
   * A share command that could not be processed (the DB was unavailable while its
   * grant was re-read, the lane was full...) is answered, never just logged: the
   * participant's browser gets the same `command.failed` / error frame as any other
   * refusal, so a tap that did nothing says so.
   */
  private rejectShareCommandFailure(ws: WebSocket, data: unknown, reason: ShareReason = SHARE_REASONS.TARGET_UNAVAILABLE): void {
    let msg: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse((data as Buffer).toString()) as unknown;
      if (parsed && typeof parsed === 'object') msg = parsed as Record<string, unknown>;
    } catch { /* not JSON: nothing to answer */ }
    if (!msg || msg.type === 'ping') return;
    this.rejectShareScopedBrowserCommand(ws, msg, reason);
  }

  private async evaluateShareScopedBrowserCommand(
    ws: WebSocket,
    msg: Record<string, unknown>,
  ): Promise<ShareCommandDecision> {
    const state = this.browserShareStates.get(ws);
    if (!state) return { allowed: true };
    // Commands arrive at keystroke rate, so the grant is not re-read from the
    // DB for each one: the socket's coverage serves them until it is older than
    // the TTL or a grant changed (epoch). Anything not fresh is re-resolved
    // from the DB (single flight), and a failed re-resolution denies.
    let current = this.shareCoverageIsFresh(state)
      ? state
      : await this.refreshShareCoverage(ws, state);
    if (!current) {
      const decision: ShareCommandDecision = {
        allowed: false,
        reason: this.shareStateLooksExpired(state) ? SHARE_REASONS.EXPIRED : SHARE_REASONS.REVOKED,
        closeSocket: true,
      };
      this.queueShareCommandAudit(state, msg, decision);
      return {
        allowed: false,
        reason: decision.reason,
        closeSocket: true,
      };
    }
    const msgType = typeof msg.type === 'string' ? msg.type : '';
    const sessionName = commandSessionName(msg);
    // Only a cancel depends on the runtime type, so a keystroke never waits on it.
    const runtimeType = sessionName && msg.type === DAEMON_COMMAND_TYPES.SESSION_CANCEL
      ? await this.resolveSessionRuntimeType(sessionName)
      : 'unknown';
    const lifecycleContext = SHARE_LIFECYCLE_ACTOR_COMMANDS.has(msgType)
      ? await this.resolveShareLifecycleTargetContext(msg)
      : undefined;
    // If HTTP POST /sub-sessions persisted a child under a covered parent within the 5s coverage TTL,
    // refresh authoritative live coverage once so valid `subsession.start` / `subsession.restart` sees it
    // while still filtering execution clones, closed rows, and revoked grants via resolveCoveredSessionNames.
    if (
      (msgType === 'subsession.start' || msgType === 'subsession.restart')
      && lifecycleContext?.subSessionRecord?.exists
      && !lifecycleContext.subSessionRecord.lookupFailed
      && !lifecycleContext.subSessionRecord.incognito
      && lifecycleContext.subSessionRecord.parentSession
      && shareStateCoversSession(current, lifecycleContext.subSessionRecord.parentSession)
    ) {
      const targetSubSession = msgType === 'subsession.start'
        ? (typeof msg.id === 'string' && msg.id.trim() && !msg.id.trim().startsWith('deck_sub_')
          ? `deck_sub_${msg.id.trim()}`
          : null)
        : (typeof msg.sessionName === 'string' && msg.sessionName.trim().startsWith('deck_sub_')
          ? msg.sessionName.trim()
          : null);
      if (targetSubSession && !shareStateCoversSession(current, targetSubSession)) {
        const refreshed = await this.refreshShareCoverage(ws, current);
        if (!refreshed) {
          const decision: ShareCommandDecision = {
            allowed: false,
            reason: this.shareStateLooksExpired(current) ? SHARE_REASONS.EXPIRED : SHARE_REASONS.REVOKED,
            closeSocket: true,
          };
          this.queueShareCommandAudit(current, msg, decision);
          return decision;
        }
        current = refreshed;
      }
    }
    const decision = evaluateShareCommand({
      msg,
      state: current,
      now: shareClockNow(),
      runtimeType,
      activeDispatchId: sessionName ? this.activeDispatchIds.get(sessionName) ?? null : null,
      lifecycleContext,
    });
    const effectiveSessionName = (
      SHARE_LIFECYCLE_ACTOR_COMMANDS.has(msgType)
      && decision.allowed
      && decision.stampedMessage
        ? commandSessionName(decision.stampedMessage)
        : null
    ) ?? sessionName;
    if (decision.allowed && effectiveSessionName) {
      const rateLimitReason = this.evaluateShareScopedRateLimit(current, msg, effectiveSessionName, shareClockNow());
      if (rateLimitReason) {
        const rateLimitedDecision: ShareCommandDecision = { allowed: false, reason: rateLimitReason };
        this.queueShareCommandAudit(current, msg, rateLimitedDecision);
        return rateLimitedDecision;
      }
    }
    const isTurnCommand = typeof msg.type === 'string' && this.isTurnAuthorityCommandType(msg.type);
    const isDuplicateInflight = isTurnCommand
      && typeof msg.commandId === 'string'
      && this.inflightCommands.has(msg.commandId);
    if (decision.allowed && sessionName && isTurnCommand && decision.stampedMessage && !isDuplicateInflight) {
      const daemonGraceOrHandshake = !this.isDaemonConnected() && Boolean(this.graceTimer || this.daemonWs);
      if (!daemonGraceOrHandshake) {
        const actor = decision.stampedMessage.sharedActor as SharedActorEnvelope | undefined;
        const token = actor ? await this.issueShareMachineAuthority(actor, sessionName) : null;
        if (!token) {
          const denied: ShareCommandDecision = { allowed: false, reason: SHARE_REASONS.TARGET_UNAVAILABLE };
          this.queueShareCommandAudit(current, msg, denied);
          return denied;
        }
        decision.stampedMessage = {
          ...decision.stampedMessage,
          [SHARED_MACHINE_AUTHORITY_FIELD]: token,
        };
      }
    } else if (decision.allowed && sessionName && typeof msg.type === 'string'
      && SHARE_PROCESS_INPUT_COMMANDS.has(msg.type) && decision.stampedMessage) {
      // Keystrokes are never refused for want of a token (ESC/Ctrl-C must keep
      // working); without one the daemon still binds the participant context
      // with no authority, so machine tools fail closed.
      const actor = decision.stampedMessage.sharedActor as SharedActorEnvelope | undefined;
      const token = actor ? await this.shareInputMachineAuthority(ws, actor, sessionName) : null;
      if (token) {
        decision.stampedMessage = { ...decision.stampedMessage, [SHARED_MACHINE_AUTHORITY_FIELD]: token };
      }
    }
    this.queueShareCommandAudit(current, msg, decision);
    return decision;
  }

  private async issueShareMachineAuthority(actor: SharedActorEnvelope, sessionName: string): Promise<string | null> {
    const signingKey = this.directFileTransferTicketSigningKey;
    if (!signingKey || !this.db) return null;
    if (!this.isDaemonConnected() || !this.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)) return null;
    const expectedWs = this.daemonWs;
    const expectedGen = this.daemonConnectionGeneration();
    const isSameLiveConnection = (): boolean => (
      this.isDaemonConnected()
      && this.daemonWs === expectedWs
      && this.daemonConnectionGeneration() === expectedGen
    );
    let token: string | null = null;
    try {
      token = await issueSharedMachineAuthorityForSession(this.db, {
        actorUserId: actor.actorUserId,
        sourceServerId: this.serverId,
        sessionName,
        shareTarget: actor.snapshot.target,
        actionId: actor.actionId,
        signingKey,
        shouldCommit: isSameLiveConnection,
      });
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, sessionName }, 'Failed to mint share machine authority');
      return null;
    }
    if (token && !isSameLiveConnection()) {
      revokeTurnAuthorityGrantByToken(this.serverId, token);
      return null;
    }
    return token;
  }

  private async handleTurnAuthorityRefreshRequest(
    ws: WebSocket,
    connectionGeneration: number,
    msg: TurnAuthorityRefreshRequestMessage,
  ): Promise<void> {
    const isSameSocket = (): boolean => (
      this.daemonWs === ws
      && this.daemonGeneration === connectionGeneration
      && this.authenticated
      && this.daemonNodeRole === NODE_ROLE.FULL
      && ws.readyState === 1 /* WebSocket.OPEN */
    );
    const sendReply = (payload: Omit<TurnAuthorityRefreshResponseMessage, 'type' | 'requestId'>): void => {
      if (!isSameSocket()) return;
      try {
        ws.send(JSON.stringify({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId: msg.requestId,
          ...payload,
        } satisfies TurnAuthorityRefreshResponseMessage));
      } catch {
        // Ignore send errors on closing sockets; daemon request times out cleanly.
      }
    };
    if (
      !this.db
      || !this.daemonOwnerUserId
      || !this.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)
    ) {
      sendReply({ ok: false, reason: 'unavailable' });
      return;
    }
    let eligibility: Awaited<ReturnType<typeof resolveOwnerRefreshEligibility>>;
    try {
      eligibility = await resolveOwnerRefreshEligibility(this.db, {
        serverId: this.serverId,
        ownerUserId: this.daemonOwnerUserId,
        sessionName: msg.sessionName,
        staleTokenHash: msg.staleTokenHash,
      });
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, sessionName: msg.sessionName }, 'Failed to verify owner turn authority refresh');
      sendReply({ ok: false, reason: 'unavailable' });
      return;
    }
    if (!eligibility.ok) {
      sendReply({ ok: false, reason: eligibility.reason });
      return;
    }
    if (
      hasActiveParticipantGrantForTree(this.serverId, eligibility.rootSessionName)
      || (msg.staleTokenHash && isTokenHashParticipantGrant(this.serverId, msg.staleTokenHash))
    ) {
      sendReply({ ok: false, reason: 'participant_turn_forbidden' });
      return;
    }
    if (!isSameSocket()) {
      return;
    }
    if (msg.staleTokenHash) {
      revokeOwnerTurnAuthorityHashIfPresent(this.serverId, eligibility.rootSessionName, msg.staleTokenHash);
    }
    sendReply({ ok: true, mode: eligibility.mode });
  }

  private async mintOwnerTurnAuthority(
    userId: string,
    sessionName: string,
    actionId: string,
    expectedConnection?: { ws: WebSocket; generation: number } | null,
  ): Promise<string | null> {
    if (!this.db || !this.directFileTransferTicketSigningKey || !sessionName || !userId) return null;
    if (!this.isDaemonConnected() || !this.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)) return null;
    const bound = expectedConnection ?? (
      this.daemonWs
        ? { ws: this.daemonWs, generation: this.daemonGeneration }
        : null
    );
    if (!bound || this.daemonWs !== bound.ws || this.daemonGeneration !== bound.generation) return null;
    const isSameBoundConnection = (): boolean => (
      this.isDaemonConnected()
      && this.daemonWs === bound.ws
      && this.daemonConnectionGeneration() === bound.generation
    );
    let token: string | null = null;
    try {
      token = await issueOwnerMachineAuthorityForSession(this.db, {
        actorUserId: userId,
        sourceServerId: this.serverId,
        sessionName,
        projectName: this.activeMainSessions.get(sessionName)?.project,
        actionId,
        signingKey: this.directFileTransferTicketSigningKey,
        shouldCommit: isSameBoundConnection,
      });
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, sessionName }, 'Failed to mint owner machine authority');
      return null;
    }
    if (token && !isSameBoundConnection()) {
      revokeTurnAuthorityGrantByToken(this.serverId, token);
      return null;
    }
    return token;
  }

  /** Per socket+session token for a participant's keystrokes; see SHARE_INPUT_AUTHORITY_REUSE_MS. */
  private async shareInputMachineAuthority(
    ws: WebSocket,
    actor: SharedActorEnvelope,
    sessionName: string,
  ): Promise<string | null> {
    if (!this.isDaemonConnected() || !this.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)) return null;
    let perSession = this.shareInputAuthorityTokens.get(ws);
    if (!perSession) {
      perSession = new Map();
      this.shareInputAuthorityTokens.set(ws, perSession);
    }
    const cached = perSession.get(sessionName);
    const now = shareClockNow();
    // A clock that went backwards never extends the window, and a grant that was
    // revoked or replaced on the server is never re-issued from cache. A failed
    // mint is remembered for the window (token null): a session the server
    // cannot bind must not turn every keystroke into a DB read.
    if (
      cached
      && now >= cached.at
      && now - cached.at < SHARE_INPUT_AUTHORITY_REUSE_MS
      && (cached.token === null || isTurnAuthorityGrantActive(cached.token, now))
    ) return cached.token;
    const inFlight = this.shareInputAuthorityMints.get(ws)?.get(sessionName);
    if (inFlight) return inFlight;
    const run = this.issueShareMachineAuthority(actor, sessionName)
      .catch(() => null)
      .then((token) => {
        perSession.set(sessionName, { token, at: shareClockNow() });
        return token;
      })
      .finally(() => {
        const mints = this.shareInputAuthorityMints.get(ws);
        mints?.delete(sessionName);
      });
    let mints = this.shareInputAuthorityMints.get(ws);
    if (!mints) {
      mints = new Map();
      this.shareInputAuthorityMints.set(ws, mints);
    }
    mints.set(sessionName, run);
    return run;
  }

  private enqueueOwnerCommand(ws: WebSocket, task: () => Promise<void>): Promise<void> {
    const prev = this.ownerCommandChains.get(ws) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.ownerCommandChains.set(ws, next);
    return next;
  }

  private async ownerInputMachineAuthority(
    ws: WebSocket,
    userId: string,
    sessionName: string,
  ): Promise<string | null> {
    if (!this.db || !this.directFileTransferTicketSigningKey) return null;
    if (!this.isDaemonConnected() || !this.hasDaemonCapability(TURN_AUTHORITY_REVOKE_CAPABILITY_V1)) return null;
    let perSession = this.ownerInputAuthorityTokens.get(ws);
    if (!perSession) {
      perSession = new Map();
      this.ownerInputAuthorityTokens.set(ws, perSession);
    }
    const cached = perSession.get(sessionName);
    const now = shareClockNow();
    if (
      cached
      && now >= cached.at
      && now - cached.at < SHARE_INPUT_AUTHORITY_REUSE_MS
      && (cached.token === null || isTurnAuthorityGrantActive(cached.token, now))
    ) return cached.token;
    const inFlight = this.ownerInputAuthorityMints.get(ws)?.get(sessionName);
    if (inFlight) return inFlight;
    const db = this.db;
    const signingKey = this.directFileTransferTicketSigningKey;
    const expectedWs = this.daemonWs;
    const expectedGen = this.daemonConnectionGeneration();
    const isSameInputConnection = (): boolean => (
      this.isDaemonConnected()
      && this.daemonWs === expectedWs
      && this.daemonConnectionGeneration() === expectedGen
    );
    const run = issueOwnerMachineAuthorityForSession(db, {
      actorUserId: userId,
      sourceServerId: this.serverId,
      sessionName,
      actionId: `owner-input-${randomHex(8)}`,
      signingKey,
      now,
      shouldCommit: isSameInputConnection,
    })
      .catch(() => null)
      .then((token) => {
        if (token && !isSameInputConnection()) {
          revokeTurnAuthorityGrantByToken(this.serverId, token);
          return null;
        }
        perSession.set(sessionName, { token, at: shareClockNow() });
        return token;
      })
      .finally(() => {
        const mints = this.ownerInputAuthorityMints.get(ws);
        mints?.delete(sessionName);
      });
    let mints = this.ownerInputAuthorityMints.get(ws);
    if (!mints) {
      mints = new Map();
      this.ownerInputAuthorityMints.set(ws, mints);
    }
    mints.set(sessionName, run);
    return run;
  }

  private shareCoverageIsFresh(state: ShareScopedSocketState): boolean {
    if (state.coverageEpoch !== this.shareCoverageEpoch) return false;
    const checkedAt = state.coverageCheckedAt;
    if (checkedAt === undefined) return false;
    const now = shareClockNow();
    // A clock that went backwards never extends the window.
    if (now < checkedAt || now - checkedAt >= SHARE_HOT_PATH_COVERAGE_TTL_MS) return false;
    // A grant with an expiry stops serving commands at it, whatever the TTL.
    const expiresAt = state.snapshot.nextCoverageRecheckAt;
    return !(typeof expiresAt === 'number' && now >= expiresAt);
  }

  /**
   * Re-read a share socket's coverage from the DB (one read in flight per socket;
   * a command that arrives meanwhile waits for it). Resolves to the new state, or
   * null when the grant is gone, so every failure path denies.
   */
  private refreshShareCoverage(ws: WebSocket, state: ShareScopedSocketState): Promise<ShareScopedSocketState | null> {
    const inFlight = this.shareCoverageRefreshes.get(ws);
    if (inFlight) return inFlight;
    const epoch = this.shareCoverageEpoch;
    const run = (async (): Promise<ShareScopedSocketState | null> => {
      const coverage = await this.resolveLiveShareCoverage(state);
      if (!coverage) return null;
      await this.refreshShareActorDisplayName(ws);
      const refreshedState = this.browserShareStates.get(ws) ?? state;
      return this.applyShareCoverage(ws, refreshedState, coverage, epoch);
    })().finally(() => { this.shareCoverageRefreshes.delete(ws); });
    this.shareCoverageRefreshes.set(ws, run);
    return run;
  }

  /**
   * Write a share-command audit row without holding the command back. The queue
   * is bounded: past SHARE_AUDIT_MAX_PENDING waiting writes (a slow or failing
   * DB) further rows are dropped, counted and logged rather than piling up.
   * A failed write is logged by auditShareScopedBrowserCommand.
   */
  private queueShareCommandAudit(
    state: ShareScopedSocketState,
    msg: Record<string, unknown>,
    decision: ShareCommandDecision,
  ): void {
    if (this.pendingShareAudits >= SHARE_AUDIT_MAX_PENDING) {
      incrementCounter('ws_bridge_share_audit_dropped', { reason: 'queue_full' });
      logger.warn({ serverId: this.serverId, pending: this.pendingShareAudits }, 'Share command audit queue full — audit row dropped');
      return;
    }
    this.pendingShareAudits += 1;
    void this.auditShareScopedBrowserCommand(state, msg, decision)
      .catch((err) => logger.warn({ err, serverId: this.serverId }, 'Share command audit failed'))
      .finally(() => { this.pendingShareAudits -= 1; });
  }

  private async handleShareDiscussionCommentCommand(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const state = this.browserShareStates.get(ws);
    if (!state || !this.db) return;
    const now = shareClockNow();
    const requestId = typeof msg.requestId === 'string' && msg.requestId.trim() ? msg.requestId.trim() : this.shareCommandActionId(msg);
    const actionId = requestId ?? `share-comment-${randomHex(8)}`;
    const target = await this.resolveShareDiscussionCommentTarget(state, msg);
    if (!target) {
      await this.auditShareDiscussionComment(state, state.target, actionId, 'rejected', 'share-target-unavailable', now);
      this.rejectShareScopedBrowserCommand(ws, { ...msg, commandId: actionId }, SHARE_REASONS.TARGET_UNAVAILABLE);
      return;
    }
    const body = typeof msg.body === 'string' ? msg.body.trim() : '';
    if (!body || body.length > 20_000) {
      await this.auditShareDiscussionComment(state, target, actionId, 'rejected', 'share-comment-invalid', now);
      this.rejectShareScopedBrowserCommand(ws, { ...msg, commandId: actionId }, SHARE_REASONS.COMMENT_INVALID);
      return;
    }

    const user = await getUserById(this.db, state.userId);
    const actor: SharedActorEnvelope = {
      actorUserId: state.userId,
      actorDisplayName: user?.display_name ?? user?.username ?? state.userId,
      snapshot: state.snapshot,
      primaryShareId: state.snapshot.primaryShareId,
      effectiveActorRole: state.snapshot.effectiveRole,
      actionId,
      origin: target.kind === 'server' ? 'shared-server' : 'shared-tab',
      authorizedAt: state.snapshot.authorizedAt,
      queuedAt: now,
    };
    const commentId = randomHex(16);
    const comment = await insertDiscussionComment(this.db, {
      id: commentId,
      serverId: this.serverId,
      threadId: typeof msg.threadId === 'string' && msg.threadId.trim() ? msg.threadId.trim() : null,
      scope: target,
      createdByUserId: state.userId,
      actorEnvelope: actor,
      authorizationSnapshot: state.snapshot,
      body,
      createdAt: now,
    });
    await this.auditShareDiscussionComment(state, target, actionId, 'accepted', null, now);
    this.broadcastShareDiscussionComment(target, {
      type: SHARE_DISCUSSION_EVENTS.COMMENT_CREATED,
      requestId: requestId ?? undefined,
      comment: toDiscussionCommentView(comment),
      targetRef: shareTargetRef(target),
    });
  }

  private async resolveShareDiscussionCommentTarget(
    state: ShareScopedSocketState,
    msg: Record<string, unknown>,
  ): Promise<ShareTarget | null> {
    if (!this.db) return null;
    let target = state.target;
    if (msg.scope && typeof msg.scope === 'object') {
      const normalized = await normalizeExistingShareTarget(this.db, msg.scope as ShareTargetInput);
      if (!normalized) return null;
      target = normalized;
    }
    if (target.serverId !== this.serverId) return null;
    if (state.target.kind !== 'server' && shareTargetKey(state.target) !== shareTargetKey(target)) return null;
    return target;
  }

  private async auditShareDiscussionComment(
    state: ShareScopedSocketState,
    target: ShareTarget,
    actionId: string,
    decision: 'accepted' | 'rejected',
    reason: ShareReason | null,
    now: number,
  ): Promise<void> {
    if (!this.db) return;
    try {
      const auditEventId = randomHex(16);
      await writeShareAuditEvent(this.db, {
        id: auditEventId,
        serverId: this.serverId,
        actorKind: 'user',
        actorUserId: state.userId,
        targetUserId: state.userId,
        effectiveActorRole: state.snapshot.effectiveRole,
        target,
        actionType: SHARE_BROWSER_COMMANDS.DISCUSSION_COMMENT,
        decision,
        reason,
        snapshot: state.snapshot,
        primaryShareId: state.snapshot.primaryShareId,
        actionId,
        idempotencyKey: deriveShareTransitionKey({
          actionType: SHARE_BROWSER_COMMANDS.DISCUSSION_COMMENT,
          target,
          primaryShareId: state.snapshot.primaryShareId,
          transitionEpochMs: now,
          decision,
          attemptId: auditEventId,
        }),
        createdAt: now,
      });
    } catch (err) {
      logger.error({ err, serverId: this.serverId, actionId }, 'Share discussion comment audit write failed');
    }
  }

  private async auditShareScopedBrowserCommand(
    state: ShareScopedSocketState,
    msg: Record<string, unknown>,
    decision: ShareCommandDecision,
  ): Promise<void> {
    if (!this.db) return;
    const actionType = this.shareAuditActionTypeForCommand(msg);
    if (!actionType) return;
    const now = shareClockNow();
    const sessionName = commandSessionName(msg);
    const target = sessionName
      ? shareTargetFromSessionName(this.serverId, sessionName) ?? state.target
      : state.target;
    const actionId = this.shareCommandActionId(msg);
    try {
      const auditEventId = randomHex(16);
      await writeShareAuditEvent(this.db, {
        id: auditEventId,
        serverId: this.serverId,
        actorKind: 'user',
        actorUserId: state.userId,
        targetUserId: state.userId,
        effectiveActorRole: state.snapshot.effectiveRole,
        target,
        actionType,
        decision: decision.allowed ? 'accepted' : 'rejected',
        reason: decision.allowed ? null : decision.reason,
        snapshot: state.snapshot,
        primaryShareId: state.snapshot.primaryShareId,
        actionId,
        idempotencyKey: deriveShareTransitionKey({
          actionType,
          target,
          primaryShareId: state.snapshot.primaryShareId,
          transitionEpochMs: now,
          decision: decision.allowed ? 'accepted' : 'rejected',
          attemptId: auditEventId,
        }),
        createdAt: now,
      });
    } catch (err) {
      logger.error({ err, serverId: this.serverId, actionType, actionId }, 'Share command audit write failed');
    }
  }

  private shareAuditActionTypeForCommand(msg: Record<string, unknown>): ShareAuditActionType | null {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (type === 'session.send'
      || type === 'subsession.set_model'
      || type === TRANSPORT_MSG.LIST_MODELS) return 'session.send';
    if (type === DAEMON_COMMAND_TYPES.SESSION_CANCEL) return 'session.cancel';
    if (type === 'discussion.start' || type === P2P_CONFIG_MSG.SAVE) return 'p2p.orchestration';
    return null;
  }

  private shareCommandActionId(msg: Record<string, unknown>): string | null {
    for (const key of ['actionId', 'commandId', 'requestId']) {
      const value = msg[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  }

  private evaluateShareScopedRateLimit(
    state: ShareScopedSocketState,
    msg: Record<string, unknown>,
    sessionName: string,
    now: number,
  ): ShareReason | null {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (!this.isTurnAuthorityCommandType(type)
      && type !== 'subsession.set_model'
      && type !== TRANSPORT_MSG.LIST_MODELS
      && type !== DAEMON_COMMAND_TYPES.SESSION_CANCEL) return null;
    const commandId = typeof msg.commandId === 'string' ? msg.commandId.trim() : '';
    if (commandId && this.inflightCommands.has(commandId)) return null;
    if (this.isTurnAuthorityCommandType(type) || type === 'subsession.set_model' || type === TRANSPORT_MSG.LIST_MODELS) {
      const pending = [...this.inflightCommands.values()].filter((entry) => (
        entry.share?.userId === state.userId
        && entry.sessionName === sessionName
        && this.rawPayloadType(entry.rawPayload) === type
      )).length;
      return evaluateSharedCommandRateLimit({
        userId: state.userId,
        serverId: this.serverId,
        sessionName,
        commandType: 'session.send',
        now,
        pendingSendCount: pending,
      });
    }
    return evaluateSharedCommandRateLimit({
      userId: state.userId,
      serverId: this.serverId,
      sessionName,
      commandType: 'session.cancel',
      now,
    });
  }

  private rejectShareScopedBrowserCommand(
    ws: WebSocket,
    msg: Record<string, unknown>,
    reason: ShareReason,
  ): void {
    const sessionName = commandSessionName(msg);
    const commandId = typeof msg.commandId === 'string' ? msg.commandId.trim() : '';
    if ((msg.type === 'session.send' || msg.type === DAEMON_COMMAND_TYPES.SESSION_CANCEL) && commandId && sessionName) {
      // A cancel refused because the turn changed names the turn that is running now,
      // so the participant's browser can show it and tap Stop again on the right one.
      const extra = msg.type === DAEMON_COMMAND_TYPES.SESSION_CANCEL && reason === SHARE_REASONS.DISPATCH_CHANGED
        ? { activeDispatchId: this.activeDispatchIds.get(sessionName) ?? null }
        : {};
      this.emitCommandFailed(ws, commandId, sessionName, reason, extra);
      return;
    }
    if (commandId) {
      // Every other command that carries a commandId — queue append/edit/undo —
      // has an optimistic UI mutation waiting on an ack keyed by that id. A bare
      // `error` frame carries no commandId, so the browser could never roll the
      // mutation back: the row vanished, nothing reached the daemon, and no
      // timeline event ever arrived. Deny it the same way the daemon denies it.
      safeSend(ws, JSON.stringify({
        type: MSG_COMMAND_ACK,
        commandId,
        ...(sessionName ? { session: sessionName, sessionName } : {}),
        status: 'error',
        error: reason,
      }));
      return;
    }
    safeSend(ws, JSON.stringify({
      type: 'error',
      code: reason,
      reason,
      originalType: msg.type,
      requestId: msg.requestId,
    }));
  }

  private async resolveLiveShareCoverage(state: ShareScopedSocketState): Promise<EffectiveCoverage | null> {
    if (!this.db) return null;
    return this.shareCoverageResolver({
      db: this.db,
      serverId: this.serverId,
      userId: state.userId,
      target: state.requestedTarget ?? state.target,
      now: shareClockNow(),
    });
  }

  private async applyShareCoverage(
    ws: WebSocket,
    state: ShareScopedSocketState,
    coverage: EffectiveCoverage,
    epoch: number,
  ): Promise<ShareScopedSocketState> {
    const effectiveTarget = coverage.serverParticipantAuthority === true
      ? { kind: 'server' as const, serverId: coverage.target.serverId }
      : coverage.target;
    const coveredSessionNames = await this.resolveShareCoveredSessionNames(effectiveTarget);
    const coveredProjectDirs = await this.resolveShareCoveredProjectDirs(effectiveTarget, coveredSessionNames);
    const next: ShareScopedSocketState = {
      ...state,
      target: effectiveTarget,
      snapshot: coverage,
      coveredSessionNames,
      coveredProjectDirs,
    };
    if (state.snapshot.effectiveRole !== coverage.effectiveRole) {
      safeSend(ws, JSON.stringify({
        type: 'share.role_changed',
        reason: SHARE_REASONS.ROLE_CHANGED,
        effectiveRole: coverage.effectiveRole,
        target: coverage.target,
      }));
    }
    next.coverageCheckedAt = shareClockNow();
    next.coverageEpoch = epoch;
    this.browserShareStates.set(ws, next);
    return next;
  }

  private baseCoveredSessionNames(target: ShareTarget): string[] | undefined {
    if (target.kind === 'server') return undefined;
    if (target.kind === 'main') return [target.sessionName];
    return [`deck_sub_${target.subSessionId}`];
  }

  private baseCoveredProjectDirs(target: ShareTarget, coveredSessionNames?: readonly string[]): string[] | undefined {
    if (target.kind === 'server') return undefined;
    const dirs = new Set<string>();
    const sessionNames = new Set<string>(coveredSessionNames ?? []);
    if (target.kind === 'main') sessionNames.add(target.sessionName);
    if (target.kind === 'subsession') sessionNames.add(`deck_sub_${target.subSessionId}`);

    for (const name of sessionNames) {
      const active = this.activeMainSessions.get(name);
      if (active?.projectDir) {
        dirs.add(active.projectDir);
      }
      const activeSub = this.activeSubSessions.get(name);
      if (activeSub?.parentSession) {
        const parentActive = this.activeMainSessions.get(activeSub.parentSession);
        if (parentActive?.projectDir) {
          dirs.add(parentActive.projectDir);
        }
      }
    }
    return dirs.size > 0 ? Array.from(dirs) : undefined;
  }

  private async refreshShareCoveredSessions(ws: WebSocket): Promise<void> {
    const state = this.browserShareStates.get(ws);
    if (!state) return;
    const coveredSessionNames = await this.resolveShareCoveredSessionNames(state.target);
    const coveredProjectDirs = await this.resolveShareCoveredProjectDirs(state.target, coveredSessionNames);
    const current = this.browserShareStates.get(ws);
    if (!current || current.ticketId !== state.ticketId) return;
    this.browserShareStates.set(ws, { ...current, coveredSessionNames, coveredProjectDirs });
  }

  private async refreshAllNonServerShareCoveredSessions(): Promise<void> {
    const sockets = [...this.browserShareStates.entries()]
      .filter(([, state]) => state.target.kind !== 'server')
      .map(([ws]) => ws);
    if (sockets.length === 0) return;
    await Promise.all(sockets.map((ws) => this.refreshShareCoveredSessions(ws)));
  }

  private async refreshShareActorDisplayName(ws: WebSocket): Promise<void> {
    const state = this.browserShareStates.get(ws);
    if (!state || !this.db) return;
    if (state.actorDisplayName !== state.userId) return;
    try {
      const user = await getUserById(this.db, state.userId);
      const current = this.browserShareStates.get(ws);
      if (!current || current.ticketId !== state.ticketId) return;
      this.browserShareStates.set(ws, {
        ...current,
        actorDisplayName: user?.display_name ?? user?.username ?? current.userId,
      });
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, userId: state.userId }, 'Failed to resolve share actor display name');
    }
  }

  private async resolveShareCoveredSessionNames(target: ShareTarget): Promise<string[] | undefined> {
    if (!this.db) return this.baseCoveredSessionNames(target);
    try {
      return await resolveCoveredSessionNames(this.db, target);
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, target }, 'Failed to refresh covered share sub-sessions');
    }
    return this.baseCoveredSessionNames(target);
  }

  private async resolveShareCoveredProjectDirs(target: ShareTarget, coveredSessionNames?: readonly string[]): Promise<string[] | undefined> {
    const base = this.baseCoveredProjectDirs(target, coveredSessionNames);
    if (target.kind === 'server') return undefined;
    if (!this.db) return base;
    try {
      const dirs = new Set<string>(base ?? []);
      const sessionNames = Array.from(new Set([
        ...(coveredSessionNames ?? []),
        ...(target.kind === 'main' ? [target.sessionName] : []),
      ]));
      if (sessionNames.length > 0) {
        const rows = await this.db.query<{ project_dir: string }>(
          `SELECT DISTINCT project_dir FROM sessions WHERE server_id = $1 AND name = ANY($2) AND project_dir != ''`,
          [this.serverId, sessionNames],
        );
        for (const row of rows) {
          if (row.project_dir) dirs.add(row.project_dir);
        }
        const subSessionIds = sessionNames
          .map((name) => rawSubSessionIdFromDisplayName(name))
          .filter((id): id is string => typeof id === 'string');
        if (subSessionIds.length > 0) {
          const subRows = await this.db.query<{ cwd: string | null }>(
            `SELECT DISTINCT cwd FROM sub_sessions WHERE server_id = $1 AND id = ANY($2) AND cwd IS NOT NULL AND cwd != ''`,
            [this.serverId, subSessionIds],
          );
          for (const row of subRows) {
            if (row.cwd) dirs.add(row.cwd);
          }
        }
      }
      return dirs.size > 0 ? Array.from(dirs) : undefined;
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, target }, 'Failed to resolve covered project dirs');
      return base;
    }
  }

  private syncCoveredProjectDirsAcrossShareSockets(): void {
    for (const [ws, state] of this.browserShareStates.entries()) {
      if (state.target.kind === 'server') continue;
      const baseDirs = this.baseCoveredProjectDirs(state.target, state.coveredSessionNames);
      if (baseDirs && baseDirs.length > 0) {
        const merged = Array.from(new Set([...(state.coveredProjectDirs ?? []), ...baseDirs]));
        this.browserShareStates.set(ws, { ...state, coveredProjectDirs: merged });
      }
    }
  }

  private shareStateLooksExpired(state: ShareScopedSocketState): boolean {
    const next = state.snapshot.nextCoverageRecheckAt;
    return typeof next === 'number' && shareClockNow() >= next;
  }

  private async revalidateShareSocket(ws: WebSocket): Promise<void> {
    const state = this.browserShareStates.get(ws);
    if (!state) return;
    // Every caller is fire-and-forget (`void ...`), and nothing below used to
    // catch: a transient DB error during a revoke became an unobserved
    // rejection while the revoke route still answered 200. Swallow it here and
    // let the staleness bound in sweepShareSockets retry within a minute,
    // rather than leaving the socket un-revalidated with no second chance.
    let coverage: EffectiveCoverage | null;
    const epoch = this.shareCoverageEpoch;
    try {
      coverage = await this.resolveLiveShareCoverage(state);
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, userId: state.userId }, 'Share coverage revalidation failed; will retry on sweep');
      return;
    }
    if (!coverage) {
      this.teardownShareSocket(ws, this.shareStateLooksExpired(state) ? SHARE_REASONS.EXPIRED : SHARE_REASONS.REVOKED);
      return;
    }
    await this.applyShareCoverage(ws, state, coverage, epoch);
  }

  private async sweepShareSockets(): Promise<void> {
    const now = shareClockNow();
    // Two reasons to re-check, not one. `nextCoverageRecheckAt` is derived from
    // the grant's expiry, and a share created without one — the default — leaves
    // it null, so this filter used to skip those sockets forever: the sweep was
    // an expiry sweep, never a revocation backstop. A viewer that subscribes and
    // then stays silent never reaches `applyShareCoverage` either, so its
    // connect-time snapshot was its only authorization for the life of the
    // socket, and the single fire-and-forget push on revoke was the only thing
    // that could end it. Bound the staleness instead.
    const candidates = [...this.browserShareStates].filter(([, state]) => {
      const dueAt = state.snapshot.nextCoverageRecheckAt;
      if (typeof dueAt === 'number' && dueAt <= now) return true;
      const lastCheckedAt = state.coverageCheckedAt ?? state.connectedAt;
      return now - lastCheckedAt >= SHARE_COVERAGE_MAX_STALENESS_MS;
    });
    await Promise.all([this.controlledBrowserReads.revalidate(), ...candidates.map(([ws]) => this.revalidateShareSocket(ws))]);
  }

  private teardownShareSocket(ws: WebSocket, reason: ShareReason): void {
    safeSend(ws, JSON.stringify({ type: 'share.teardown', reason }));
    this.cleanupBrowserSocket(ws);
    try { ws.close(1008, reason); } catch { /* ignore */ }
  }

  invalidateSessionAgentTypeCache(sessionName?: string): void {
    this.sessionAgentTypeEpoch += 1;
    if (sessionName !== undefined) {
      this.sessionAgentTypes.delete(sessionName);
      this.sessionAgentTypeInvalidated.add(sessionName);
      return;
    }
    this.sessionAgentTypes.clear();
    this.sessionAgentTypeInvalidated.clear();
  }

  private setCachedSessionAgentType(sessionName: string, agentType: string | null): void {
    this.sessionAgentTypeEpoch += 1;
    this.sessionAgentTypeInvalidated.delete(sessionName);
    if (agentType) {
      this.sessionAgentTypes.set(sessionName, { agentType, cachedAt: shareClockNow() });
    } else {
      this.sessionAgentTypes.delete(sessionName);
    }
  }

  private resolveCachedSessionAgentType(sessionName: string): { hit: true; agentType: string | null } | { hit: false } {
    if (this.sessionAgentTypeInvalidated.has(sessionName)) return { hit: false };
    const cached = this.sessionAgentTypes.get(sessionName);
    if (cached && shareClockNow() - cached.cachedAt <= SHARE_HOT_PATH_COVERAGE_TTL_MS) {
      return { hit: true, agentType: cached.agentType };
    }
    const activeMain = this.activeMainSessions.get(sessionName);
    if (activeMain?.agentType) return { hit: true, agentType: activeMain.agentType };
    const activeSub = this.activeSubSessions.get(sessionName);
    if (activeSub?.agentType) return { hit: true, agentType: activeSub.agentType };
    return { hit: false };
  }

  getLiveSubSessionCloneState(subSessionName: string): { known: true; state: string; agentType: string | null } | { known: false } {
    const live = this.activeSubSessions.get(subSessionName);
    if (!live) return { known: false };
    return { known: true, state: live.state ?? 'unknown', agentType: live.agentType ?? null };
  }

  private async resolveShareSubSessionRecord(subSessionName: string): Promise<ShareSubSessionRecordLookup> {
    const rawId = subSessionName.match(/^deck_sub_([A-Za-z0-9_-]+)$/)?.[1]
      ?? (subSessionName.startsWith('deck_sub_') ? subSessionName.slice('deck_sub_'.length) : null);
    if (!rawId) return { exists: false, parentSession: null };

    const norm = (value: unknown): string | null => (
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
    );
    const liveSub = this.activeSubSessions.get(subSessionName);
    const liveIncogMeta = this.incognitoSubSessionMetadata.get(subSessionName);
    const pendingIncog = this.pendingIncognitoSubSessionStarts.get(subSessionName);
    const incognito = this.incognitoSessions.has(subSessionName)
      || Boolean(liveIncogMeta)
      || Boolean(pendingIncog);
    const liveParent = norm(liveSub?.parentSession) ?? norm(liveIncogMeta?.parentSession);

    let dbFound = false;
    let dbParent: string | null = null;
    let lookupFailed = false;
    if (this.db) {
      try {
        const row = await this.db.queryOne<{ id?: string | null; parent_session?: string | null }>(
          'SELECT id, parent_session FROM sub_sessions WHERE id = $1 AND server_id = $2 LIMIT 1',
          [rawId, this.serverId],
        );
        if (row) {
          dbFound = true;
          dbParent = norm(row.parent_session);
        }
      } catch {
        lookupFailed = true;
      }
    }

    const exists = Boolean(liveSub || liveIncogMeta || pendingIncog || incognito || dbFound);
    const parentConflict = liveParent !== null && dbParent !== null && liveParent !== dbParent;
    const parentSession = parentConflict ? null : (liveParent ?? dbParent);
    return {
      exists,
      parentSession,
      ...(incognito ? { incognito: true } : {}),
      ...(lookupFailed ? { lookupFailed: true } : {}),
    };
  }

  private async resolveShareLifecycleTargetContext(
    msg: Record<string, unknown>,
  ): Promise<ShareLifecycleTargetContext> {
    const type = typeof msg.type === 'string' ? msg.type : '';
    const norm = (value: unknown): string | null => (
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
    );
    if (type === 'subsession.start') {
      const rawId = norm(msg.id);
      const claimedParent = norm(msg.parentSession);
      const parentIncognito = claimedParent ? this.incognitoSessions.has(claimedParent) : false;
      if (!rawId || rawId.startsWith('deck_sub_')) {
        return {
          subSessionRecord: { exists: false, parentSession: null },
          ...(parentIncognito ? { parentIncognito: true } : {}),
        };
      }
      const subSessionRecord = await this.resolveShareSubSessionRecord(`deck_sub_${rawId}`);
      return {
        subSessionRecord,
        ...(parentIncognito ? { parentIncognito: true } : {}),
      };
    }
    if (type === 'session.start') {
      const project = norm(msg.project);
      if (project) {
        const canonicalMain = mainSessionNameForProjectSlug(sanitizeProjectName(project));
        if (this.incognitoSessions.has(canonicalMain)) {
          return { targetIncognito: true };
        }
      }
      return {};
    }
    if (type === 'subsession.restart' || type === 'session.restart') {
      const sessionName = norm(msg.sessionName);
      if (sessionName && sessionName.startsWith('deck_sub_')) {
        const subSessionRecord = await this.resolveShareSubSessionRecord(sessionName);
        return { subSessionRecord };
      }
      if (sessionName && this.incognitoSessions.has(sessionName)) {
        return { targetIncognito: true };
      }
    }
    return {};
  }

  async resolveSessionAgentType(sessionName: string): Promise<string | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const cached = this.resolveCachedSessionAgentType(sessionName);
      if (cached.hit) return cached.agentType;
      if (!this.db) return null;
      const epochBefore = this.sessionAgentTypeEpoch;
      try {
        const subSessionId = sessionName.match(/^deck_sub_([A-Za-z0-9_-]+)$/)?.[1];
        const row = subSessionId
          ? await this.db.queryOne<{ agent_type: string | null }>(
            'SELECT type AS agent_type FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
            [this.serverId, subSessionId],
          )
          : await this.db.queryOne<{ agent_type: string | null }>(
            'SELECT agent_type FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
            [this.serverId, sessionName],
          );
        const agentType = typeof row?.agent_type === 'string' && row.agent_type.trim() ? row.agent_type.trim() : null;
        if (this.sessionAgentTypeEpoch === epochBefore) {
          this.sessionAgentTypeInvalidated.delete(sessionName);
          this.sessionAgentTypes.set(sessionName, { agentType, cachedAt: shareClockNow() });
          return agentType;
        }
        // A newer live sync or invalidation arrived while this DB query was in
        // flight; prefer any fresh live/cached snapshot and otherwise retry.
        const refreshed = this.resolveCachedSessionAgentType(sessionName);
        if (refreshed.hit) return refreshed.agentType;
      } catch {
        return null;
      }
    }
    const finalCached = this.resolveCachedSessionAgentType(sessionName);
    return finalCached.hit ? finalCached.agentType : null;
  }

  private async resolveSessionRuntimeType(sessionName: string): Promise<'process' | 'transport' | 'unknown'> {
    const cached = this.sessionRuntimeTypes.get(sessionName);
    if (cached) return cached;
    const activeMain = this.activeMainSessions.get(sessionName);
    if (activeMain?.runtimeType) return this.normalizeRuntimeType(activeMain.runtimeType);
    const activeSub = this.activeSubSessions.get(sessionName);
    if (activeSub?.runtimeType) return this.normalizeRuntimeType(activeSub.runtimeType);
    if (!this.db) return 'unknown';
    try {
      const subSessionId = sessionName.match(/^deck_sub_([A-Za-z0-9_-]+)$/)?.[1];
      const row = subSessionId
        ? await this.db.queryOne<{ runtime_type: string | null }>(
          'SELECT runtime_type FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
          [this.serverId, subSessionId],
        )
        : await this.db.queryOne<{ runtime_type: string | null }>(
          'SELECT runtime_type FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
          [this.serverId, sessionName],
        );
      const runtimeType = this.normalizeRuntimeType(row?.runtime_type ?? null);
      this.sessionRuntimeTypes.set(sessionName, runtimeType);
      return runtimeType;
    } catch {
      return 'unknown';
    }
  }

  private normalizeRuntimeType(value: string | null | undefined): 'process' | 'transport' | 'unknown' {
    if (value === 'process' || value === 'transport') return value;
    return 'unknown';
  }

  private updateActiveDispatchFromDaemonMessage(sessionId: string, msg: Record<string, unknown>): void {
    const directDispatchId = this.firstStringField(msg, ['activeDispatchId', 'runningTurnId', 'dispatchId', 'messageId']);
    if (directDispatchId && msg.type !== 'chat.complete' && msg.type !== 'chat.error') {
      this.activeDispatchIds.set(sessionId, directDispatchId);
      return;
    }
    if (msg.type === 'chat.status' && msg.status === 'idle') {
      this.activeDispatchIds.delete(sessionId);
      this.scheduleAutoUpgradeFlushAtIdleBoundary();
      return;
    }
    if (msg.type === 'chat.complete' || msg.type === 'chat.error') {
      this.activeDispatchIds.delete(sessionId);
      this.scheduleAutoUpgradeFlushAtIdleBoundary();
    }
  }

  private clearPendingLiveActivityQuestionState(sessionName: string): boolean {
    const bridgeCleared = this.pendingLiveActivityQuestions.delete(sessionName);
    const serviceCleared = clearPendingLiveActivityWait(this.serverId, sessionName);
    return bridgeCleared || serviceCleared;
  }

  private maybeScheduleLiveActivityUpdate(): void {
    WsBridge.ensureLiveActivityBridgeProvider();
    if (this.disposed || !this.authenticated || this.daemonNodeRole === NODE_ROLE.CONTROLLED) return;
    if (!this.db || !this.pushEnv || !this.daemonOwnerUserId) return;
    if (this.getUserPushSocketPresence(this.daemonOwnerUserId).hasMobileSocket) return;
    scheduleLiveActivityStateUpdate(this.db, this.pushEnv, this.daemonOwnerUserId);
  }

  private clearLiveActivitySessionTracking(sessionName: string, clearCompleted = false): void {
    this.liveActivityStartedAtBySession.delete(sessionName);
    this.liveActivityStreamingTextBySession.delete(sessionName);
    this.liveActivityLastStreamingPushAtBySession.delete(sessionName);
    if (clearCompleted) {
      this.liveActivityCompletedTextBySession.delete(sessionName);
      this.liveActivityExcludedRecentEventIds.delete(sessionName);
      this.liveActivityLastTerminalTsBySession.delete(sessionName);
      this.recentTextBySession.delete(sessionName);
    }
  }

  private resolveLiveActivityMainSessionDetail(
    sessionName: string,
  ): { detail: string; detailKind?: LiveActivityDetailKind } | undefined {
    const completed = this.liveActivityCompletedTextBySession.get(sessionName);
    const stream = this.liveActivityStreamingTextBySession.get(sessionName);
    if (stream && (!completed || stream.ts >= completed.ts)) {
      return { detail: stream.text, detailKind: 'reply' };
    }
    if (completed) {
      return { detail: completed.text, detailKind: completed.detailKind };
    }
    const rows = this.recentTextBySession.get(sessionName);
    if (!rows || rows.length === 0) return undefined;
    const excluded = this.liveActivityExcludedRecentEventIds.get(sessionName);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (excluded?.has(row.eventId)) continue;
      const cleaned = cleanStrictLiveActivityDetail(row.text);
      if (cleaned) {
        return {
          detail: cleaned,
          detailKind: row.type === 'user.message' ? 'user_prompt' : 'reply',
        };
      }
    }
    return undefined;
  }

  getLiveActivitySessionsSnapshot(): BridgeLiveActivityServerSnapshot {
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      return { serverId: this.serverId, mainSessions: [], subSessions: [] };
    }
    const mainSessions: BridgeLiveActivityServerSnapshot['mainSessions'] = [];
    for (const session of this.activeMainSessions.values()) {
      if (this.incognitoSessions.has(session.name)) continue;
      const resolvedDetail = this.resolveLiveActivityMainSessionDetail(session.name);
      const startedAt = this.liveActivityStartedAtBySession.get(session.name);
      mainSessions.push({
        name: session.name,
        label: session.label ?? null,
        project: session.project || null,
        agentType: session.agentType || null,
        state: session.state,
        ...(resolvedDetail ? { detail: resolvedDetail.detail, ...(resolvedDetail.detailKind ? { detailKind: resolvedDetail.detailKind } : {}) } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
    }
    const subSessions: BridgeLiveActivityServerSnapshot['subSessions'] = [];
    for (const sub of this.activeSubSessions.values()) {
      if (sub.isExecutionClone) continue;
      if (this.incognitoSessions.has(sub.name) || (sub.parentSession && this.incognitoSessions.has(sub.parentSession))) {
        continue;
      }
      subSessions.push({
        serverId: this.serverId,
        sessionName: sub.name,
        label: sub.label ?? null,
        type: sub.agentType ?? null,
        state: sub.state,
        parentSession: sub.parentSession ?? null,
        ...(sub.isAutoCreatedPairSession || isAutoCreatedSubSessionName(sub.name) ? { suppressedAuto: true } : {}),
      });
    }
    const pendingQuestions: NonNullable<BridgeLiveActivityServerSnapshot['pendingQuestions']> = [];
    for (const q of this.pendingLiveActivityQuestions.values()) {
      if (this.incognitoSessions.has(q.sessionName)) continue;
      const suppressedAuto = Boolean(q.suppressedAuto || this.isSuppressedIdlePushSession(q.sessionName));
      pendingQuestions.push({
        serverId: this.serverId,
        sessionName: q.sessionName,
        ...(suppressedAuto ? { suppressedAuto: true } : {}),
        ...(q.waitToken ? { waitToken: q.waitToken } : {}),
        ...(q.header || q.question
          ? {
              questions: [
                {
                  ...(q.header ? { header: q.header } : {}),
                  ...(q.question ? { question: q.question } : {}),
                },
              ],
            }
          : {}),
      });
    }
    return {
      serverId: this.serverId,
      mainSessions,
      subSessions,
      pendingQuestions,
    };
  }

  private updateAuthoritativeSessionState(
    sessionName: string,
    state: string,
    suppressLiveActivity = false,
  ): void {
    const main = this.activeMainSessions.get(sessionName);
    const prevState = main?.state ?? this.activeSubSessions.get(sessionName)?.state;
    if (main) {
      this.activeMainSessions.set(sessionName, { ...main, state });
      if (!this.incognitoSessions.has(sessionName)) {
        if (isWorkingSessionState(state) || state === 'permission') {
          if (!suppressLiveActivity && !this.liveActivityStartedAtBySession.has(sessionName)) {
            this.liveActivityStartedAtBySession.set(sessionName, Date.now());
          }
        } else {
          this.clearLiveActivitySessionTracking(sessionName);
        }
      } else {
        this.clearLiveActivitySessionTracking(sessionName, true);
      }
    }
    const sub = this.activeSubSessions.get(sessionName);
    if (sub) this.activeSubSessions.set(sessionName, { ...sub, state });
    if (state === 'idle' || state === 'stopped') this.activeDispatchIds.delete(sessionName);
    this.scheduleAutoUpgradeFlushAtIdleBoundary();
    if (!suppressLiveActivity && prevState !== state && !this.incognitoSessions.has(sessionName)) {
      this.maybeScheduleLiveActivityUpdate();
    }
  }

  private hasAuthoritativeBusySession(): boolean {
    if (this.activeDispatchIds.size > 0) return true;
    for (const session of this.activeMainSessions.values()) {
      if (session.state !== 'idle' && session.state !== 'stopped') return true;
    }
    for (const session of this.activeSubSessions.values()) {
      if (session.state !== undefined && session.state !== 'idle' && session.state !== 'stopped') return true;
    }
    return false;
  }

  /**
   * Next safe edge for a deferred upgrade.
   *
   * CONTROLLED node: a live authenticated socket is necessary but not
   * sufficient; an active dispatch must reach its idle/terminal edge first, so
   * the request that was deferred while busy is flushed at that edge.
   *
   * FULL daemon: the daemon owns the idle decision (its own busy gates). This
   * edge is only a TRIGGER: it is armed solely after the daemon answered a
   * delivered command with a retryable block receipt (status DEFERRED), it
   * never sends without such a receipt, it waits for the server's own view of
   * the sessions to be quiet purely to avoid a pointless round trip, and it is
   * spaced by DAEMON_UPGRADE_IDLE_EDGE_MIN_INTERVAL_MS. The daemon then decides
   * again; a still-busy daemon simply answers another block receipt.
   */
  private hasActiveRemoteDesktopSessions(): boolean {
    return this.remoteDesktopRouter?.hasActiveSessions?.() === true;
  }

  private scheduleAutoUpgradeFlushAtIdleBoundary(): void {
    if (!this.authenticated || !this.daemonWs) return;
    if (this.daemonNodeRole === NODE_ROLE.FULL) {
      if (this.hasAuthoritativeBusySession() || this.hasActiveRemoteDesktopSessions()) return;
      const pendingSnap = this.daemonUpgradeCoordinator.snapshot();
      // A settle/recovery hold for an automatic upgrade ends by the daemon's clock,
      // not at a session or RD idle edge: its own timer asks again.
      if (
        this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
        && this.autoUpgradeReason !== null
        && isTimeGatedDaemonUpgradeReason(this.autoUpgradeReason)
        && pendingSnap?.source !== DAEMON_UPGRADE_SOURCE.MANUAL
      ) {
        return;
      }
      const hasCoordinatorPending = pendingSnap?.status === 'pending_offline'
        || pendingSnap?.status === 'pending_publication';
      const isDeferredRetry = this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
        && this.autoUpgradeReason !== null
        && isRetryableDaemonUpgradeBlockReason(this.autoUpgradeReason)
        // A settle/recovery hold ends by the daemon's clock, not at an idle edge: its own timer asks again.
        && !isTimeGatedDaemonUpgradeReason(this.autoUpgradeReason);
      if (!isDeferredRetry && !hasCoordinatorPending) return;
      const hasRetryTimer = this.autoUpgradeRetryTimer !== null;
      const last = this.autoUpgradeLastAttemptAt;
      if (hasRetryTimer && last !== null && Date.now() - last < DAEMON_UPGRADE_IDLE_EDGE_MIN_INTERVAL_MS) return;
      const fullWs = this.daemonWs;
      const fullGeneration = this.daemonGeneration;
      setImmediate(() => {
        if (this.daemonWs !== fullWs
          || this.daemonGeneration !== fullGeneration
          || !this.authenticated
          || this.hasAuthoritativeBusySession()
          || this.hasActiveRemoteDesktopSessions()) return;
        const snapNow = this.daemonUpgradeCoordinator.snapshot();
        if (
          this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
          && this.autoUpgradeReason !== null
          && isTimeGatedDaemonUpgradeReason(this.autoUpgradeReason)
          && snapNow?.source !== DAEMON_UPGRADE_SOURCE.MANUAL
        ) {
          return;
        }
        const stillCoordinatorPending = snapNow?.status === 'pending_offline'
          || snapNow?.status === 'pending_publication';
        const stillDeferredRetry = this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
          && this.autoUpgradeReason !== null
          && isRetryableDaemonUpgradeBlockReason(this.autoUpgradeReason)
          && !isTimeGatedDaemonUpgradeReason(this.autoUpgradeReason);
        if (!stillDeferredRetry && !stillCoordinatorPending) return;
        if (snapNow?.source === DAEMON_UPGRADE_SOURCE.MANUAL && stillCoordinatorPending) {
          this.flushPendingDaemonUpgrade(fullWs);
        } else {
          this.maybeAutoUpgradeDaemon();
          this.flushPendingDaemonUpgrade(fullWs);
        }
      });
      return;
    }
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || this.hasAuthoritativeBusySession()
      || this.hasActiveRemoteDesktopSessions()) return;
    const ws = this.daemonWs;
    const generation = this.daemonGeneration;
    setImmediate(() => {
      if (this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || this.hasAuthoritativeBusySession()
        || this.hasActiveRemoteDesktopSessions()) return;
      if (
        this.legacyUpgradeRescuePreparation?.restartDeferredWhileBusy
        && this.legacyUpgradeRescuePreparedGeneration === generation
        && this.legacyUpgradeRescuePreparation.preparedRescueId
        && !this.legacyUpgradeRescuePreparation.restartInFlight
        && !this.legacyUpgradeRescuePreparation.restartTimer
        && this.canPrepareWindowsUpgradeRescue()
      ) {
        this.ensureLegacyWindowsUpgradeRestart(ws);
      }
      this.flushPendingDaemonUpgrade(ws);
    });
  }

  private firstStringField(msg: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
      const value = msg[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  }

  private async handleBrowserSessionGroupCloneCommand(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const type = msg.type;
    const requestId = msg.requestId;
    const sendError = (code: string, extra: Record<string, unknown> = {}) => {
      safeSend(ws, JSON.stringify({
        type: 'error',
        code,
        error: code,
        originalType: type,
        ...(typeof requestId === 'string' ? { requestId } : {}),
        ...extra,
      }));
    };

    if (msg.serverId !== this.serverId) {
      sendError('invalid_request', { reason: 'serverId_required' });
      return;
    }

    const db = this.db;
    const shareState = this.browserShareStates.get(ws);
    const userId = (this.browserUserIds.get(ws) ?? shareState?.userId)?.trim();
    if (!db || !userId) {
      sendError('forbidden');
      return;
    }

    const role = await resolveServerRole(db, this.serverId, userId);
    if (role !== 'owner' && role !== 'admin') {
      await writeSessionGroupCloneAudit(db, {
        userId,
        serverId: this.serverId,
        action: 'session_group_clone.forbidden',
        details: {
          role,
          sourceMainSessionName: typeof msg.sourceMainSessionName === 'string' ? msg.sourceMainSessionName : undefined,
          idempotencyKey: typeof msg.idempotencyKey === 'string' && msg.idempotencyKey.trim() ? msg.idempotencyKey.trim() : undefined,
          errorCode: 'forbidden',
        },
      });
      sendError('forbidden');
      return;
    }

    if (type === SESSION_GROUP_CLONE_MSG.START) {
      const duplicateEvent = this.getSessionGroupCloneOperationEvent(
        typeof msg.idempotencyKey === 'string' ? msg.idempotencyKey : '',
      );
      if (duplicateEvent) {
        this.broadcastToBrowsers(JSON.stringify(duplicateEvent));
        return;
      }
    }

    if (!this.isDaemonConnected()) {
      sendError('daemon_offline');
      return;
    }

    if (!this.hasDaemonCapability(SESSION_GROUP_CLONE_CAPABILITY_V1)) {
      sendError('unsupported_command', { missingCapability: SESSION_GROUP_CLONE_CAPABILITY_V1 });
      return;
    }

    if (type === SESSION_GROUP_CLONE_MSG.CANCEL) {
      const operationId = typeof msg.operationId === 'string' ? msg.operationId.trim() : '';
      const idempotencyKey = typeof msg.idempotencyKey === 'string' ? msg.idempotencyKey.trim() : '';
      if (!operationId && !idempotencyKey) {
        sendError('invalid_request', { reason: 'operationId_or_idempotencyKey_required' });
        return;
      }
      this.sendToDaemon(JSON.stringify({
        type: SESSION_GROUP_CLONE_MSG.CANCEL,
        serverId: this.serverId,
        ...(operationId ? { operationId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(shareState ? {
          sharedActor: buildSharedActorEnvelope(
            shareState,
            idempotencyKey || operationId || `share-action-${shareClockNow()}`,
            shareClockNow(),
          ),
        } : {}),
      }));
      return;
    }

    const sourceMainSessionName = typeof msg.sourceMainSessionName === 'string' ? msg.sourceMainSessionName.trim() : '';
    const idempotencyKey = typeof msg.idempotencyKey === 'string' ? msg.idempotencyKey.trim() : '';
    const targetProjectName = readCloneOptionalString(msg, 'targetProjectName');
    const cwdOverride = readCloneOptionalString(msg, 'cwdOverride');
    const gitRemoteUrl = readCloneOptionalString(msg, 'gitRemoteUrl');
    if (!sourceMainSessionName || !idempotencyKey || !targetProjectName.ok || !cwdOverride.ok || !gitRemoteUrl.ok) {
      sendError('invalid_request');
      return;
    }
    if (typeof targetProjectName.value === 'string' && targetProjectName.value.trim() === '') {
      sendError('blank_target_project');
      return;
    }
    if (typeof gitRemoteUrl.value === 'string' && gitRemoteUrl.value.trim()
      && !this.hasDaemonCapability(GIT_REMOTE_CLONE_CAPABILITY_V1)) {
      sendError('unsupported_command', { missingCapability: GIT_REMOTE_CLONE_CAPABILITY_V1 });
      return;
    }
    const targetMainSessionName = await this.findExplicitSessionGroupCloneTargetConflict(targetProjectName.value);
    if (targetMainSessionName) {
      await writeSessionGroupCloneAudit(db, {
        userId,
        serverId: this.serverId,
        action: 'session_group_clone.failed',
        details: {
          role,
          sourceMainSessionName,
          idempotencyKey,
          targetProjectSlug: typeof targetProjectName.value === 'string' && targetProjectName.value.trim()
            ? sanitizeProjectName(targetProjectName.value.trim())
            : undefined,
          errorCode: 'name_taken',
        },
      });
      sendError('name_taken', { targetMainSessionName });
      return;
    }

    const payload: Record<string, unknown> = {
      type: SESSION_GROUP_CLONE_MSG.START,
      serverId: this.serverId,
      sourceMainSessionName,
      idempotencyKey,
      ...(shareState ? {
        sharedActor: buildSharedActorEnvelope(shareState, idempotencyKey, shareClockNow()),
      } : {}),
    };
    if (targetProjectName.value !== undefined) payload.targetProjectName = targetProjectName.value;
    if (cwdOverride.value !== undefined) payload.cwdOverride = cwdOverride.value;
    if (gitRemoteUrl.value !== undefined) payload.gitRemoteUrl = gitRemoteUrl.value;
    const unavailableSessionNames = await this.getServerVisibleSessionNames();
    if (unavailableSessionNames.length > 0) payload.unavailableSessionNames = unavailableSessionNames;
    this.registerSessionGroupCloneOperationContext({ idempotencyKey, userId, sourceMainSessionName });
    this.sendToDaemon(JSON.stringify(payload));
    await writeSessionGroupCloneAudit(db, {
      userId,
      serverId: this.serverId,
      action: 'session_group_clone.accepted',
      details: {
        role,
        sourceMainSessionName,
        idempotencyKey,
        targetProjectSlug: typeof targetProjectName.value === 'string' && targetProjectName.value.trim()
          ? sanitizeProjectName(targetProjectName.value.trim())
          : undefined,
      },
    });
  }

  private auditSessionGroupCloneTerminalEvent(event: SessionGroupCloneEvent): void {
    if (!this.db || !SESSION_GROUP_CLONE_TERMINAL_STATES.has(event.state)) return;
    const result = event.result;
    void writeSessionGroupCloneAudit(this.db, {
      serverId: this.serverId,
      action: `session_group_clone.${event.state}`,
      details: {
        operationId: event.operationId,
        idempotencyKey: event.idempotencyKey,
        sourceMainSessionName: event.sourceMainSessionName ?? result?.sourceMainSession,
        clonedMainSessionName: event.clonedMainSessionName ?? result?.clonedMainSession,
        targetProjectSlug: result?.targetProjectSlug,
        clonedSubSessionCount: result?.copiedSubSessionIds.length,
        skippedCronJobs: event.skippedCronJobs ?? result?.skippedCronJobs,
        skippedOrchestrationRuns: event.skippedOrchestrationRuns ?? result?.skippedOrchestrationRuns,
        errorCode: event.errorCode,
        cleanupRequired: event.cleanupRequired === true ? true : undefined,
        cleanupResources: event.cleanupResources?.map((resource) => ({
          kind: resource.kind,
          id: resource.id,
          sessionName: resource.sessionName,
          serverId: resource.serverId,
          providerId: resource.providerId,
          retriable: resource.retriable,
        })),
      },
    });
  }

  private async prepareSucceededSessionGroupCloneEvent(event: SessionGroupCloneEvent): Promise<SessionGroupCloneEvent> {
    let finalEvent = event;
    try {
      const counts = await this.countSkippedScheduledWorkForClone(event);
      if (counts) finalEvent = mergeSkippedScheduledWorkCounts(event, counts);
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, operationId: event.operationId }, 'session-group clone skipped scheduled-work count failed');
    }

    try {
      const copyWarnings = await this.copyServerSyncedP2pConfigForClone(finalEvent);
      if (copyWarnings.length) {
        finalEvent = {
          ...finalEvent,
          warnings: [...(finalEvent.warnings ?? []), ...copyWarnings],
          ...(finalEvent.result ? {
            result: {
              ...finalEvent.result,
              warnings: [...finalEvent.result.warnings, ...copyWarnings],
            },
          } : {}),
        };
      }
    } catch (err) {
      const cleanupResources = err instanceof SessionGroupCloneServerP2pError ? err.cleanupResources : [];
      logger.warn({ err, serverId: this.serverId, operationId: event.operationId }, 'session-group clone server-synced P2P preference copy failed');
      finalEvent = {
        ...finalEvent,
        state: 'cleanup_required',
        errorCode: 'server_p2p_commit_failed',
        cleanupRequired: true,
        ...(cleanupResources.length ? { cleanupResources } : {}),
      };
    }
    return finalEvent;
  }

  private async countSkippedScheduledWorkForClone(event: SessionGroupCloneEvent): Promise<{
    skippedCronJobs: number;
    skippedOrchestrationRuns: number;
  } | null> {
    const db = this.db;
    const result = event.result;
    if (!db || !result) return null;

    const sourceSessionNames = Array.from(new Set([
      ...Object.keys(result.sessionNameMap),
      result.sourceMainSession,
      event.sourceMainSessionName,
    ].filter((name): name is string => typeof name === 'string' && name.length > 0)));
    if (!sourceSessionNames.length) return null;

    const sourceProjectSlug = sourceProjectSlugFromMainSessionName(result.sourceMainSession || event.sourceMainSessionName);
    const cronRow = await db.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*)::int AS count
       FROM cron_jobs
       WHERE server_id = $1
         AND (
           target_session_name = ANY($2)
           OR ($3::text IS NOT NULL AND target_role = $4 AND project_name = $3)
         )`,
      [this.serverId, sourceSessionNames, sourceProjectSlug, 'brain'],
    );
    const orchestrationRow = await db.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*)::int AS count
       FROM discussion_orchestration_runs
       WHERE server_id = $1
         AND (
           main_session = ANY($2)
           OR initiator_session = ANY($2)
           OR current_target_session = ANY($2)
           OR final_return_session = ANY($2)
         )`,
      [this.serverId, sourceSessionNames],
    );

    return {
      skippedCronJobs: numericCount(cronRow),
      skippedOrchestrationRuns: numericCount(orchestrationRow),
    };
  }

  private async copyServerSyncedP2pConfigForClone(event: SessionGroupCloneEvent): Promise<SessionGroupCloneWarning[]> {
    const db = this.db;
    const result = event.result;
    if (!db || event.state !== 'succeeded' || !result) return [];

    this.pruneSessionGroupCloneContexts();
    const context = this.sessionGroupCloneContexts.get(event.idempotencyKey);
    if (!context) {
      logger.warn({ serverId: this.serverId, operationId: event.operationId }, 'session-group clone P2P preference copy skipped — operation context missing');
      return [{ code: 'p2p_config_missing', fieldPath: 'server_pref_context' }];
    }

    const sourceMainSessionName = result.sourceMainSession || event.sourceMainSessionName || context.sourceMainSessionName;
    const sourceSessionNames = Array.from(new Set([
      sourceMainSessionName,
      ...Object.keys(result.sessionNameMap),
      ...result.skippedMembers.map((member) => member.sessionName),
    ].filter((name): name is string => typeof name === 'string' && name.trim().length > 0)));
    const source = await getUserP2pConfigForCloneSource(db, context.userId, this.serverId, sourceSessionNames);
    if (!source) {
      logger.warn({ serverId: this.serverId, operationId: event.operationId, sourceMainSessionName }, 'session-group clone P2P preference copy skipped — no source preference found');
      return [{ code: 'p2p_config_missing', fieldPath: 'server_pref' }];
    }

    const targetKey = p2pSessionConfigPrefKey(result.clonedMainSession, this.serverId);
    const previousTargetValue = await getUserPref(db, context.userId, targetKey);
    const remapped = cloneP2pConfigWithSessionRemap(source.config, result.sessionNameMap, Date.now(), {
      sourceGroupSessionNames: [
        ...Object.keys(result.sessionNameMap),
        ...result.skippedMembers.map((member) => member.sessionName),
      ],
    });

    try {
      await setUserPref(db, context.userId, targetKey, serializeStoredP2pConfig(remapped.config));
      this.sendToDaemon(JSON.stringify({
        type: P2P_CONFIG_MSG.SAVE,
        requestId: `session-group-clone:${event.operationId}`,
        scopeSession: result.clonedMainSession,
        config: remapped.config,
      }));
      await writeSessionGroupCloneAudit(db, {
        userId: context.userId,
        serverId: this.serverId,
        action: 'session_group_clone.p2p_config_copied',
        details: {
          operationId: event.operationId,
          idempotencyKey: event.idempotencyKey,
          sourceMainSessionName,
          clonedMainSessionName: result.clonedMainSession,
          sourcePreferenceKey: source.key,
          targetPreferenceKey: targetKey,
          warningCount: remapped.warnings.length,
        },
      });
      return [];
    } catch (err) {
      try {
        if (previousTargetValue === null) {
          await deleteUserPref(db, context.userId, targetKey);
        } else {
          await setUserPref(db, context.userId, targetKey, previousTargetValue);
        }
      } catch (restoreErr) {
        logger.warn({ err: restoreErr, serverId: this.serverId, targetKey }, 'session-group clone P2P preference rollback failed');
      }
      logger.warn({ err, serverId: this.serverId, operationId: event.operationId }, 'session-group clone server-synced P2P preference copy failed');
      await writeSessionGroupCloneAudit(db, {
        userId: context.userId,
        serverId: this.serverId,
        action: 'session_group_clone.p2p_config_failed',
        details: {
          operationId: event.operationId,
          idempotencyKey: event.idempotencyKey,
          sourceMainSessionName,
          clonedMainSessionName: result.clonedMainSession,
        },
      });
      throw new SessionGroupCloneServerP2pError('server-synced P2P preference copy failed', [{
        kind: 'server_p2p_pref',
        id: targetKey,
        sessionName: result.clonedMainSession,
        serverId: this.serverId,
        retriable: true,
      }]);
    }
  }

  private registerP2pWorkflowRequest(
    ws: WebSocket,
    msg: Record<string, unknown>,
    descriptor: P2pWorkflowMessageDescriptor,
  ): boolean {
    if (!isP2pWorkflowRequestId(msg.requestId)) {
      incrementCounter('p2p.bridge.invalid_request_id_drop', { type: descriptor.type });
      logger.warn({ serverId: this.serverId, type: descriptor.type }, 'p2p request missing valid requestId — dropped');
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: P2P_BRIDGE_ERROR_CODES.INVALID_REQUEST_ID,
        originalType: descriptor.type,
        requestId: msg.requestId,
      }));
      return false;
    }
    const expectedResponseType = descriptor.expectedResponseType;
    if (!expectedResponseType) {
      incrementCounter('p2p.bridge.route_policy_drop', { direction: 'browser_to_daemon', type: descriptor.type });
      logger.warn({ serverId: this.serverId, type: descriptor.type }, 'p2p request missing expected response policy — dropped');
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: P2P_BRIDGE_ERROR_CODES.ROUTE_POLICY_ERROR,
        originalType: descriptor.type,
        requestId: msg.requestId,
      }));
      return false;
    }

    const requestId = msg.requestId;
    const existing = this.pendingP2pWorkflowRequests.get(requestId);
    if (existing) {
      incrementCounter('p2p.bridge.duplicate_request_id_drop', { type: descriptor.type });
      logger.warn({ serverId: this.serverId, type: descriptor.type, requestId }, 'p2p duplicate active requestId — dropped');
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: P2P_BRIDGE_ERROR_CODES.DUPLICATE_REQUEST_ID,
        originalType: descriptor.type,
        requestId,
      }));
      return false;
    }

    let socketPendingCount = 0;
    for (const pending of this.pendingP2pWorkflowRequests.values()) {
      if (pending.socket === ws) socketPendingCount += 1;
    }
    if (socketPendingCount >= P2P_BRIDGE_PENDING_REQUESTS_PER_SOCKET) {
      incrementCounter('p2p.bridge.pending_request_cap_drop', { scope: 'socket', type: descriptor.type });
      logger.warn({ serverId: this.serverId, type: descriptor.type, requestId }, 'p2p per-socket pending cap exceeded — dropped');
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: P2P_BRIDGE_ERROR_CODES.PENDING_LIMIT_EXCEEDED,
        scope: 'socket',
        originalType: descriptor.type,
        requestId,
      }));
      return false;
    }
    if (this.pendingP2pWorkflowRequests.size >= P2P_BRIDGE_PENDING_REQUESTS_GLOBAL) {
      incrementCounter('p2p.bridge.pending_request_cap_drop', { scope: 'global', type: descriptor.type });
      logger.warn({ serverId: this.serverId, type: descriptor.type, requestId }, 'p2p global pending cap exceeded — dropped');
      safeSend(ws, JSON.stringify({
        type: 'error',
        code: P2P_BRIDGE_ERROR_CODES.PENDING_LIMIT_EXCEEDED,
        scope: 'global',
        originalType: descriptor.type,
        requestId,
      }));
      return false;
    }

    const timer = setTimeout(() => this.pendingP2pWorkflowRequests.delete(requestId), P2P_BRIDGE_PENDING_REQUEST_TIMEOUT_MS);
    this.pendingP2pWorkflowRequests.set(requestId, {
      socket: ws,
      timer,
      requestType: descriptor.type,
      expectedResponseType,
      createdAt: Date.now(),
    });
    return true;
  }

  // ── Relay helpers ──────────────────────────────────────────────────────────

  /**
   * Relay a daemon→browser message. Default-allow: unrecognised types are
   * broadcast to all browsers. Session-scoped types still require a session
   * identifier (missing → discard + warn). DB-only types (discussion.save,
   * subsession.sync, etc.) are consumed server-side and never forwarded.
   */
  private relayToBrowsers(msg: Record<string, unknown>): void {
    const type = msg.type as string;
    if (type === GLOBAL_TASK_FLEET_SNAPSHOT_MSG) return;

    if (type === SESSION_GROUP_CLONE_MSG.EVENT) {
      const event = sanitizeSessionGroupCloneEvent(msg);
      if (!event) {
        logger.warn({ serverId: this.serverId }, 'session group clone event malformed — discarded');
        return;
      }
      if (event.state === 'succeeded') {
        void this.prepareSucceededSessionGroupCloneEvent(event)
          .then((finalEvent) => {
            this.auditSessionGroupCloneTerminalEvent(finalEvent);
            this.rememberSessionGroupCloneOperationEvent(finalEvent);
            this.broadcastToBrowsers(JSON.stringify(finalEvent));
          });
        return;
      }
      this.auditSessionGroupCloneTerminalEvent(event);
      this.rememberSessionGroupCloneOperationEvent(event);
      this.broadcastToBrowsers(JSON.stringify(event));
      return;
    }

    const p2pDaemonMessage = parseP2pWorkflowMessageType(type);
    if (p2pDaemonMessage.kind === 'known' && !p2pDaemonMessage.descriptor.allowedIngress.includes('daemon')) {
      incrementCounter('p2p.bridge.wrong_peer_drop', { direction: 'daemon_to_browser', type });
      logger.warn({ serverId: this.serverId, type }, 'daemon attempted disallowed p2p route — dropped');
      return;
    }
    if (p2pDaemonMessage.kind === 'known' && p2pDaemonMessage.descriptor.response && p2pDaemonMessage.descriptor.requestScoped) {
      const requestId = msg.requestId;
      if (!isP2pWorkflowRequestId(requestId)) {
        incrementCounter('p2p.bridge.unrouted_response_drop', { type });
        logger.warn({ serverId: this.serverId, type, requestId }, 'p2p response missing valid requestId — dropped');
        return;
      }
      const pending = this.pendingP2pWorkflowRequests.get(requestId);
      if (!pending) {
        incrementCounter('p2p.bridge.unrouted_response_drop', { type });
        logger.warn({ serverId: this.serverId, type, requestId }, 'p2p response missing pending request — dropped');
        return;
      }
      if (pending.expectedResponseType !== type) {
        incrementCounter('p2p.bridge.response_type_mismatch_drop', {
          expected: pending.expectedResponseType,
          received: type,
          requestType: pending.requestType,
        });
        logger.warn({
          serverId: this.serverId,
          requestId,
          requestType: pending.requestType,
          expectedResponseType: pending.expectedResponseType,
          receivedResponseType: type,
          createdAt: pending.createdAt,
        }, 'p2p response type mismatch — dropped without clearing pending request');
        return;
      }
      clearTimeout(pending.timer);
      this.pendingP2pWorkflowRequests.delete(requestId);
      if (pending.socket.readyState === WebSocket.OPEN) {
        pending.socket.send(JSON.stringify(msg));
      }
      return;
    }

    if (type.startsWith(`${OPENSPEC_AUTO_DELIVER_PROTOCOL_NAMESPACE}.`) && !isOpenSpecAutoDeliverMessageType(type)) {
      logger.warn({ serverId: this.serverId, type }, 'unknown OpenSpec Auto Deliver daemon message — dropped');
      return;
    }

    if (isOpenSpecAutoDeliverMessageType(type)) {
      const rawProjection = (msg as Record<string, unknown>).projection ?? (msg as Record<string, unknown>).run;
      const projection = rawProjection == null
        ? null
        : this.openspecAutoDeliverProjectionCache.remember(rawProjection);
      const responseMsg: Record<string, unknown> = {
        ...msg,
        ...(projection ? { projection } : { projection: null }),
      };
      this.completePendingOpenSpecAutoDeliverRequest(responseMsg);
      if (projection && type !== OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION) {
        const terminal = type === OPENSPEC_AUTO_DELIVER_MSG.TERMINAL || projection.terminal === true;
        this.broadcastOpenSpecAutoDeliverProjection(
          terminal ? OPENSPEC_AUTO_DELIVER_MSG.TERMINAL : OPENSPEC_AUTO_DELIVER_MSG.PROJECTION,
          projection,
          terminal ? { terminal: true } : {},
        );
      }
      return;
    }

    if (isMemoryManagementResponseType(type)) {
      const requestId = msg.requestId as string | undefined;
      const pending = requestId ? this.pendingMemoryManagementRequests.get(requestId) : undefined;
      if (!requestId || !pending) {
        incrementCounter('mem.bridge.unrouted_response', { type: String(type) });
        logger.warn({ serverId: this.serverId, type, requestId }, 'memory management response missing pending request — dropped');
        return;
      }
      this.clearPendingMemoryManagementRequest(requestId);
      if (pending.socket.readyState === WebSocket.OPEN) {
        pending.socket.send(JSON.stringify(msg));
      }
      return;
    }

    // ── fs.ls_response: single-cast back to requesting browser ────────────────
    if (type === 'fs.ls_response') {
      this.forwardPendingFsRoute('fs.ls', msg.requestId as string | undefined, msg);
      return;
    }

    // ── fs.read_response: single-cast back to requesting browser ─────────────
    if (type === 'fs.read_response') {
      this.forwardPendingFsRoute('fs.read', msg.requestId as string | undefined, msg);
      return;
    }

    // ── fs.git_status_response: single-cast back to requesting browser ────────
    if (type === 'fs.git_status_response') {
      this.forwardPendingFsRoute('fs.git_status', msg.requestId as string | undefined, msg);
      return;
    }

    // ── fs.git_diff_response: single-cast back to requesting browser ──────────
    if (type === 'fs.git_diff_response') {
      this.forwardPendingFsRoute('fs.git_diff', msg.requestId as string | undefined, msg);
      return;
    }

    // ── fs.write_response: single-cast back to requesting browser ────────────
    if (type === 'fs.write_response') {
      this.forwardPendingFsRoute('fs.write', msg.requestId as string | undefined, msg);
      if (msg.status === 'ok' && typeof msg.path === 'string' && msg.path.trim()) {
        const cleanPath = msg.path.replace(/\\/g, '/').trim();
        void globalTaskHub.notifyServerDocUpdated(this.db ?? null, this.serverId, cleanPath).catch(() => {});
      }
      return;
    }

    // ── fs.rename_response: single-cast back to requesting browser ───────────
    if (type === FS_TRANSPORT_MSG.RENAME_RESPONSE) {
      this.forwardPendingFsRoute(FS_TRANSPORT_MSG.RENAME, msg.requestId as string | undefined, msg);
      return;
    }

    // ── fs.delete_response: single-cast back to requesting browser ───────────
    if (type === FS_TRANSPORT_MSG.DELETE_RESPONSE) {
      this.forwardPendingFsRoute(FS_TRANSPORT_MSG.DELETE, msg.requestId as string | undefined, msg);
      return;
    }

    // ── file.search_response: single-cast back to requesting browser ─────────
    if (type === 'file.search_response') {
      this.forwardPendingFsRoute('file.search', msg.requestId as string | undefined, msg);
      return;
    }

    // ── File transfer responses: resolve HTTP handler Promises ─────────────────
    if (type === R2_RELAY_MSG.PROGRESS) {
      const requestId = msg.downloadId as string | undefined;
      if (requestId) this.notifyFileTransferProgress(requestId, msg);
      return;
    }
    if (type === 'file.upload_progress') {
      const requestId = msg.uploadId as string | undefined;
      if (requestId) this.notifyFileTransferProgress(requestId, msg);
      return;
    }
    if (type === 'file.upload_done' || type === 'file.upload_error') {
      const requestId = msg.uploadId as string | undefined;
      if (requestId) this.resolveFileTransfer(requestId, msg);
      return;
    }
    if (type === FILE_TRANSFER_MSG.DELETE_DONE || type === FILE_TRANSFER_MSG.DELETE_ERROR) {
      const requestId = msg.requestId as string | undefined;
      if (requestId) this.resolveFileTransfer(requestId, msg);
      return;
    }
    if (type === R2_RELAY_MSG.DONE || type === 'file.download_done' || type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY || type === 'file.download_error') {
      const requestId = msg.downloadId as string | undefined;
      if (requestId) this.resolveFileTransfer(requestId, msg);
      return;
    }

    // ── memory.get_sources response: resolve HTTP /api/memory/sources caller ─
    // Mirrors the file-transfer pattern: a server-side route awaits a daemon
    // reply via a requestId-keyed pending map. See
    // openspec/changes/memory-source-server-routing.
    if (type === MEMORY_WS.GET_SOURCES_RESPONSE) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (requestId) this.resolveMemorySources(requestId, msg);
      return;
    }

    // ── PROJECT/SESSION identity: daemon is the sole content owner ────────
    if (type === SESSION_IDENTITY_WS.LOCAL_RESPONSE) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (requestId) this.resolveSessionIdentityLocal(requestId, msg);
      return;
    }
    if (type === SESSION_IDENTITY_WS.MIGRATE_REQUEST) {
      void this.handleSessionIdentityMigrateRequest(msg);
      return;
    }
    if (type === SESSION_IDENTITY_WS.MIGRATE_CONFIRM) {
      void this.handleSessionIdentityMigrateConfirm(msg);
      return;
    }
    if (type === SESSION_IDENTITY_WS.LOCAL_REPORT) {
      void this.handleSessionIdentityLocalReport(msg);
      return;
    }
    if (type === SESSION_IDENTITY_WS.USER_REPORT) {
      void this.handleSessionIdentityUserReport(msg);
      return;
    }

    // Agent-configuration replies go to the waiting owner-only route only,
    // never to browsers.
    if (type === AGENT_SKILLS_MSG.LIST_RESPONSE || type === AGENT_SKILLS_MSG.RUN_RESPONSE
      || type === AGENT_MCP_MSG.LIST_RESPONSE || type === AGENT_MCP_MSG.RUN_RESPONSE
      || type === TASK_PAIR_CLOSE_MSG.RESPONSE
      || type === TASK_PAIR_BRIEF_MSG.RESPONSE
      || type === SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (requestId) this.machineConfigRequests.resolve(requestId, msg);
      return;
    }

    if (type === CLOUD_DOC_AUTO_SUMMARY_WS.ACK) {
      this.daemonSupportsCloudDocSummaryAck = this.daemonNodeRole === NODE_ROLE.FULL;
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (requestId) this.cloudDocSummaryAckRequests.resolve(requestId, msg);
      return;
    }

    if (type === 'session.restart_response' || type === 'subsession.restart_response') {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
      if (requestId) {
        const pending = this.pendingRestartEntries.get(requestId);
        const resolvedSyncWaiter = this.machineConfigRequests.resolve(requestId, msg);
        if (!resolvedSyncWaiter && pending?.timedOut) {
          clearTimeout(pending.cleanupTimer);
          this.pendingRestartEntries.delete(requestId);
          const applied = this.parseAppliedRestartState(msg.applied);
          const previousRuntimeEpoch = typeof msg.previousRuntimeEpoch === 'string' && msg.previousRuntimeEpoch
            ? msg.previousRuntimeEpoch
            : null;
          if (msg.ok === true && applied) {
            void this.commitAuthoritativeRestart(
              pending.sessionName,
              pending.epoch,
              applied,
              pending.persistApplied,
              previousRuntimeEpoch,
            ).catch((err) => logger.warn({ err, sessionName: pending.sessionName }, 'Failed to commit late restart response'));
          }
        }
      }
      return;
    }

    // ── Terminal diff: session-scoped ─────────────────────────────────────────
    if (type === 'terminal_update') {
      const sessionName = (msg.diff as Record<string, unknown> | undefined)?.sessionName as string | undefined;
      if (!sessionName) {
        logger.warn({ serverId: this.serverId }, 'terminal_update missing sessionName — discarded');
        return;
      }
      this.sendToSessionSubscribers(sessionName, JSON.stringify({ ...msg, type: 'terminal.diff' }));
      return;
    }

    if (type === 'terminal.raw_replay') {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
      const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : '';
      if (!requestId || !sessionName) return;
      const pending = this.pendingTerminalReplayRequests.get(requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingTerminalReplayRequests.delete(requestId);
      if (pending.sessionName !== sessionName) return;
      if (pending.socket.readyState !== WebSocket.OPEN) return;
      const payload = JSON.stringify({
        type: 'terminal.raw_replay',
        sessionName,
        data: typeof msg.data === 'string' ? msg.data : '',
        ...(pending.clientRequestId ? { requestId: pending.clientRequestId } : {}),
      });
      if (!this.canShareSocketReceiveSession(pending.socket, sessionName, payload)) return;
      safeSend(pending.socket, payload);
      return;
    }

    if (isTransportQueueEventType(type)) {
      if (!isValidTransportQueueWireEvent(msg)) {
        logger.warn({ serverId: this.serverId, type }, 'invalid transport queue wire event rejected');
        return;
      }
      this.sendJsonToSessionSubscribers(msg.sessionName, JSON.stringify(msg));
      return;
    }

    // ── Lifecycle events: broadcast whitelist ─────────────────────────────────
    if (type === 'session_event') {
      if (typeof msg.session === 'string' && msg.session
        && (msg.event === 'stopped' || msg.event === 'deleted' || msg.event === 'removed' || msg.event === 'closed')) {
        this.invalidateSessionOwnershipCache(msg.session);
        this.invalidateSessionAgentTypeCache(msg.session);
        const hadPendingQuestion = this.clearPendingLiveActivityQuestionState(msg.session);
        if (msg.event === 'deleted' || msg.event === 'removed') {
          this.activeMainSessions.delete(msg.session);
          this.clearLiveActivitySessionTracking(msg.session, true);
        }
        if (msg.event === 'stopped') {
          this.incognitoSessions.delete(msg.session);
          this.recentTextBySession.delete(msg.session);
          this.clearLiveActivitySessionTracking(msg.session, true);
        }
        if (hadPendingQuestion) {
          this.maybeScheduleLiveActivityUpdate();
        }
      } else if (typeof msg.session === 'string' && msg.session && msg.event === 'started') {
        this.invalidateSessionAgentTypeCache(msg.session);
      }
      this.broadcastToBrowsers(JSON.stringify({ ...msg, type: 'session.event' }));
      return;
    }

      if (type === 'session_list') {
        for (const session of Array.isArray(msg.sessions) ? msg.sessions : []) {
          if (session && typeof session === 'object' && typeof session.name === 'string') {
            if (isIncognitoSession(session)) this.incognitoSessions.add(session.name);
            else this.incognitoSessions.delete(session.name);
          }
        }
        this.taskPairEngineEnvDisabled = msg.taskPairEngineEnvDisabled === true;
        this.replaceActiveMainSessions(msg.sessions);
        this.pruneMainSessionRecentText(msg.sessions);
        const sessions = Array.isArray(msg.sessions)
          ? msg.sessions.map((rawSession) => {
              if (!rawSession || typeof rawSession !== 'object') return rawSession;
              const session = rawSession as Record<string, unknown>;
              const name = typeof session.name === 'string' ? session.name : '';
              return {
                ...session,
                activeDispatchId: name ? this.activeDispatchIds.get(name) ?? null : null,
              };
            })
          : msg.sessions;
        this.broadcastToBrowsers(JSON.stringify({
          ...msg,
          sessions,
          daemonVersion: typeof msg.daemonVersion === 'string' ? msg.daemonVersion : this.daemonVersion,
        }));
        return;
      }

    // ── Timeline events: session-scoped ───────────────────────────────────────
    if (type === TIMELINE_MESSAGES.EVENT) {
      const rawEvent = msg.event as Record<string, unknown> | undefined;
      const sessionId = rawEvent?.sessionId as string | undefined;
      if (!rawEvent || !sessionId) {
        logger.warn({ serverId: this.serverId }, 'timeline event missing sessionId - discarded');
        return;
      }
      if (isIncognitoSession(rawEvent.payload)) {
        this.incognitoSessions.add(sessionId);
        this.clearLiveActivitySessionTracking(sessionId, true);
      }
      if (rawEvent.type !== 'session.state' || (rawEvent.payload as Record<string, unknown> | undefined)?.state !== 'error') {
        this.markIncognitoSubSessionStarted(sessionId);
      }
      const isPrivate = isIncognitoSession(rawEvent.payload) || this.incognitoSessions.has(sessionId);
      withSessionPrivacy(undefined, isPrivate, () => {
        if (rawEvent.type === 'user.message') {
          const payload = rawEvent.payload as Record<string, unknown> | undefined;
          const commandId = typeof payload?.commandId === 'string' ? payload.commandId : '';
          if (commandId) this.clearInflightOnAuthoritativeEcho(commandId);
          if (!isPrivate && this.clearPendingLiveActivityQuestionState(sessionId)) {
            this.maybeScheduleLiveActivityUpdate();
          }
        }
        if (rawEvent.type === 'ask.question' && !isPrivate) {
          const payload = rawEvent.payload && typeof rawEvent.payload === 'object'
            ? (rawEvent.payload as Record<string, unknown>)
            : {};
          const eventTs = typeof rawEvent.ts === 'number' ? rawEvent.ts : undefined;
          if (!isSuppressedOrStaleTimelineEvent(payload, eventTs)) {
            const suppressedAuto = this.isSuppressedIdlePushSession(sessionId);
            const questionBody = this.extractAskQuestionBody(payload) || undefined;
            const firstQuestion = Array.isArray(payload.questions) && payload.questions[0] && typeof payload.questions[0] === 'object'
              ? (payload.questions[0] as Record<string, unknown>)
              : undefined;
            const header = typeof firstQuestion?.header === 'string' && firstQuestion.header.trim()
              ? firstQuestion.header.trim()
              : undefined;
            const waitToken = this.resolveAskQuestionWaitToken(rawEvent, payload);
            this.pendingLiveActivityQuestions.set(sessionId, {
              sessionName: sessionId,
              ...(header ? { header } : {}),
              ...(questionBody ? { question: questionBody } : {}),
              ...(suppressedAuto ? { suppressedAuto: true } : {}),
              waitToken,
              updatedAt: Date.now(),
            });
            while (this.pendingLiveActivityQuestions.size > 256) {
              const oldest = this.pendingLiveActivityQuestions.keys().next().value;
              if (oldest === undefined) break;
              this.pendingLiveActivityQuestions.delete(oldest);
            }
            if (!suppressedAuto) {
              recordPendingLiveActivityWait(this.serverId, sessionId, {
                ...(header ? { header } : {}),
                ...(questionBody ? { question: questionBody } : {}),
              });
            }
          }
        }
        if (rawEvent.type === 'session.state') {
          const payload = rawEvent.payload as Record<string, unknown> | undefined;
          if (typeof payload?.state === 'string') {
            const isTerminalState = payload.state === 'idle' || payload.state === 'stopped' || payload.state === 'error';
            const isActiveState = isWorkingSessionState(payload.state) || payload.state === 'permission';
            const prevTerm = this.liveActivityLastTerminalTsBySession.get(sessionId);
            const hasFiniteTs = typeof rawEvent.ts === 'number' && Number.isFinite(rawEvent.ts);
            const stateTs = hasFiniteTs ? (rawEvent.ts as number) : Date.now();
            const staleActiveBeforeTerminal =
              !isPrivate
              && isActiveState
              && prevTerm !== undefined
              && hasFiniteTs
              && stateTs < prevTerm;
            const hadPendingQuestion = !isPrivate && isTerminalState
              ? this.clearPendingLiveActivityQuestionState(sessionId)
              : false;
            if (!isPrivate && isTerminalState && (prevTerm === undefined || stateTs > prevTerm)) {
              this.liveActivityLastTerminalTsBySession.set(sessionId, stateTs);
            }
            if (!staleActiveBeforeTerminal) {
              this.updateAuthoritativeSessionState(sessionId, payload.state, payload.automation === true);
            }
            if (hadPendingQuestion) {
              this.maybeScheduleLiveActivityUpdate();
            }
          }
        }
        this.ingestRecentTextFromTimelineEvent(rawEvent);
        const liveDetailUpdated = !isPrivate && this.ingestLiveActivityDetailFromTimelineEvent(rawEvent);
        const mainSession = this.activeMainSessions.get(sessionId);
        if (
          liveDetailUpdated
          && mainSession
          && (isWorkingSessionState(mainSession.state) || mainSession.state === 'permission')
        ) {
          this.maybeScheduleLiveActivityUpdate();
        }
        if (this.db && !isPrivate) {
          void scheduleSessionTextTailCacheEvent(
            this.db,
            this.serverId,
            rawEvent,
            upsertSessionTextTailCacheEvent,
          ).catch((err) => logger.warn({ err, serverId: this.serverId, sessionId }, 'Failed to update session_text_tail_cache'));
        }
        // New clients have per-socket explicit mode subscriptions. Legacy
        // clients retain the old path until they speak timeline.subscribe.
        const timelineRecipients = this.timelineProtocolSockets.size > 0
          ? this.deliverTimelineEventToSubscribers(sessionId, rawEvent, msg)
          : this.sendJsonToSessionUserDevices(sessionId, JSON.stringify(msg), msg);
        this.recordTimelineFanout(sessionId, rawEvent, timelineRecipients);
      });
      return;
    }

    // Timeline history/replay/page/detail responses are data-plane. Defer
    // stringify/send so later control-plane messages can jump ahead, while
    // requestId responses remain unicast to browser or HTTP callers.
    if (TIMELINE_RESPONSE_TYPES.has(type)) {
      this.handleTimelineDataPlaneResponse(msg, type);
      return;
    }

    // ── Command & subsession: session-scoped ──────────────────────────────────
    if (type === MSG_COMMAND_ACK) {
      const sessionName = msg.session as string | undefined;
      if (!sessionName) {
        logger.warn({ serverId: this.serverId }, 'command.ack missing session — discarded');
        return;
      }
      const commandId = typeof msg.commandId === 'string' ? msg.commandId : null;
      const status = typeof msg.status === 'string' ? msg.status : '';
      if (commandId) {
        // Dedup replayed acks from daemon outbox flush (sticky-pod keeps this
        // LRU authoritative within a pod lifetime), unless a REST waiter is
        // actively awaiting this commandId (e.g. concurrent/retried submission).
        if (
          this.seenCommandAcks.has(commandId)
          && !this.inflightCommands.has(commandId)
          && !this.pendingRestAskAnswers.has(commandId)
        ) {
          logger.debug({ serverId: this.serverId, commandId }, 'command.ack dedup — dropping replay');
          return;
        }
        this.seenCommandAcks.set(commandId, Date.now());
        this.clearInflightOnAck(commandId);
        if ((status === 'error' || status === 'conflict') && this.activeDispatchIds.get(sessionName) === commandId) {
          this.activeDispatchIds.delete(sessionName);
        }
        const restWaiter = this.pendingRestAskAnswers.get(commandId);
        if (restWaiter && restWaiter.generation === this.daemonGeneration && restWaiter.sessionName === sessionName) {
          if (this.pendingRestAskAnswers.get(commandId)?.token === restWaiter.token) {
            this.pendingRestAskAnswers.delete(commandId);
          }
          const ackResult = (status === 'accepted' || status === 'accepted_legacy')
            ? {
                status: 'accepted' as const,
                ...(typeof msg.delivery === 'string' && msg.delivery ? { delivery: msg.delivery } : {}),
              }
            : {
                status: 'rejected' as const,
                error: typeof msg.error === 'string' && msg.error ? msg.error : 'ask_answer_rejected',
              };
          const listeners = [...restWaiter.waiters];
          restWaiter.waiters.clear();
          for (const listener of listeners) {
            listener(ackResult);
          }
          if (!this.commandAckOrigins.take(commandId)) {
            this.sendJsonToSessionSubscribers(sessionName, JSON.stringify({
              ...msg,
              activeDispatchId: this.activeDispatchIds.get(sessionName) ?? null,
            }));
          }
          return;
        }
      }
      // Control-plane: bypass the PTY queue. command.ack drives the UI
      // optimistic-bubble state — must never head-of-line block.
      // The originating socket (if recorded and not itself a subscriber)
      // gets this too, so a command sent from a page not subscribed to the
      // session still receives its own ack instead of timing out.
      const originSocket = commandId ? this.commandAckOrigins.take(commandId) : null;
      this.sendJsonToSessionSubscribers(sessionName, JSON.stringify({
        ...msg,
        activeDispatchId: this.activeDispatchIds.get(sessionName) ?? null,
      }), originSocket ?? undefined);
      return;
    }

    // subsession.shells — broadcast to all browsers (response to detect_shells)
    if (type === 'subsession.shells') {
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    // session.agents_availability — broadcast host agent availability to all browsers
    if (type === AGENT_AVAILABILITY_MSG.RESULT) {
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    if (type === 'subsession.response') {
      const sessionName = msg.sessionName as string | undefined;
      if (!sessionName) {
        logger.warn({ serverId: this.serverId }, 'subsession.response missing sessionName — discarded');
        return;
      }
      this.markIncognitoSubSessionStarted(sessionName);
      // Control-plane: bypass the PTY queue.
      this.sendJsonToSessionSubscribers(sessionName, JSON.stringify(msg));
      return;
    }

    // ── Session notifications: session-scoped ─────────────────────────────────
    if (type === 'session.idle' || type === 'session.notification' || type === 'session.tool') {
      const sessionName = msg.session as string | undefined;
      if (!sessionName) {
        logger.warn({ serverId: this.serverId, type }, 'session notification missing session — discarded');
        return;
      }
      this.markIncognitoSubSessionStarted(sessionName);
      // Control-plane: bypass the PTY queue. session.idle is the WS twin
      // of the cancel/stop push notification — must arrive without queueing
      // behind PTY frames so the browser spinner clears in lockstep with
      // the push.
      if (type === 'session.idle') {
        const hadPendingQuestion = this.clearPendingLiveActivityQuestionState(sessionName);
        this.updateAuthoritativeSessionState(sessionName, 'idle');
        if (hadPendingQuestion) {
          this.maybeScheduleLiveActivityUpdate();
        }
      }
      this.sendJsonToSessionSubscribers(sessionName, JSON.stringify(msg));
      return;
    }

    // ── Sub-session sync: daemon creates sub-sessions → persist to DB ────────
    if (type === 'subsession.sync' || type === SUBSESSION_SYNC_BATCH_MSG) {
      const isBatch = type === SUBSESSION_SYNC_BATCH_MSG;
      const rawItems = isBatch
        ? (Array.isArray(msg.items) ? msg.items.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [])
        : [msg];
      const eligibleItems = rawItems.flatMap((item) => {
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id) return [];
        const sessionName = `deck_sub_${id}`;
        if (isKnownTestSessionLike({
          name: sessionName,
          cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
          parentSession: typeof item.parentSession === 'string' ? item.parentSession : undefined,
        })) {
          return [];
        }
        return [{ item, sessionName }];
      });
      if (eligibleItems.length === 0) return;

      // Handle incognito sync immediately in memory — works even without Postgres
      // (`this.db`) and never queues a Postgres sub_sessions mutation.
      const nonIncognitoItems: Array<{ item: Record<string, unknown>; sessionName: string }> = [];
      for (const entry of eligibleItems) {
        if (isIncognitoSession(entry.item) || this.incognitoSessions.has(entry.sessionName)) {
          if (this.isSupersededSubSessionSync(entry.sessionName, entry.item)) {
            logger.debug({ id: entry.item.id, runtimeEpoch: entry.item.runtimeEpoch }, 'Ignoring superseded incognito subsession sync after restart commit');
            continue;
          }
          this.registerInMemoryIncognitoSubSession(entry.item);
          if (typeof entry.item.runtimeEpoch === 'string' && entry.item.runtimeEpoch) {
            this.lastObservedSubSessionRuntimeEpoch.set(entry.sessionName, entry.item.runtimeEpoch);
          }
          continue;
        }
        nonIncognitoItems.push(entry);
      }
      if (nonIncognitoItems.length === 0 || !this.db) return;
      const db = this.db;

      void this.runSerializedMultiSessionDbMutation(
        nonIncognitoItems.map((entry) => entry.sessionName),
        async () => {
          const acceptedItems: Array<{ item: Record<string, unknown>; sessionName: string }> = [];
          for (const { item, sessionName } of nonIncognitoItems) {
            if (this.isSupersededSubSessionSync(sessionName, item)) {
              logger.debug({ id: item.id, runtimeEpoch: item.runtimeEpoch }, 'Ignoring superseded subsession sync after restart commit');
              continue;
            }
            acceptedItems.push({ item, sessionName });
          }
          if (acceptedItems.length === 0) return;

          if (!isBatch) {
            const single = acceptedItems[0]!;
            const resolved = await this.resolveSubSessionSyncItem(db, single.item);
            if (!resolved) {
              logger.warn({ id: single.item.id }, 'Skipping sub-session DB sync without sessionType');
              return;
            }
            this.registerActiveSubSessionFromSync(single.item);
            const upsertResult = await upsertSubSessionWithResult(
              db,
              resolved.row.id,
              this.serverId,
              resolved.row.type,
              resolved.row.shellBin,
              resolved.row.cwd,
              resolved.row.label,
              resolved.row.ccSessionId,
              resolved.row.geminiSessionId ?? null,
              resolved.row.parentSession ?? null,
              resolved.row.runtimeType ?? null,
              resolved.row.providerId ?? null,
              resolved.row.providerSessionId ?? null,
              resolved.row.description ?? null,
              resolved.row.ccPresetId ?? null,
              resolved.row.requestedModel ?? null,
              resolved.row.activeModel ?? null,
              resolved.row.effort ?? null,
              resolved.row.transportConfig ?? null,
              resolved.row.executionCloneMetadata ?? null,
            );
            const confirmedTransport = upsertResult.confirmedTransport;
            if (Object.keys(resolved.explicitClearFields).length > 0) {
              await updateSubSession(db, resolved.row.id, this.serverId, resolved.explicitClearFields);
            }
            if (confirmedTransport) {
              resolved.frame.transportConfig = confirmedTransport.transportConfig;
              resolved.frame.transportConfigVersion = confirmedTransport.transportConfigVersion;
            }
            if (typeof single.item.runtimeEpoch === 'string' && single.item.runtimeEpoch) {
              this.lastObservedSubSessionRuntimeEpoch.set(single.sessionName, single.item.runtimeEpoch);
            }
            this.setCachedSessionAgentType(single.sessionName, resolved.row.type);
            await this.refreshAllNonServerShareCoveredSessions();
            this.broadcastToBrowsers(JSON.stringify(resolved.frame));
            return;
          }

          const resolvedPairs = (await Promise.all(
            acceptedItems.map(async ({ item, sessionName }) => {
              const resolved = await this.resolveSubSessionSyncItem(db, item);
              return resolved ? { item, sessionName, resolved } : null;
            }),
          )).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
          for (let i = 0; i < resolvedPairs.length; i += SUBSESSION_SYNC_BATCH_MAX_ITEMS) {
            const chunk = resolvedPairs.slice(i, i + SUBSESSION_SYNC_BATCH_MAX_ITEMS);
            const confirmedById = await createSubSessionsBatch(db, chunk.map((entry) => entry.resolved.row));
            for (const entry of chunk) {
              this.registerActiveSubSessionFromSync(entry.item);
              const confirmed = confirmedById.get(entry.resolved.row.id);
              if (Object.keys(entry.resolved.explicitClearFields).length > 0) {
                await updateSubSession(db, entry.resolved.row.id, this.serverId, entry.resolved.explicitClearFields);
              }
              if (confirmed) {
                entry.resolved.frame.transportConfig = confirmed.transportConfig;
                entry.resolved.frame.transportConfigVersion = confirmed.transportConfigVersion;
              }
              if (typeof entry.item.runtimeEpoch === 'string' && entry.item.runtimeEpoch) {
                this.lastObservedSubSessionRuntimeEpoch.set(entry.sessionName, entry.item.runtimeEpoch);
              }
              this.setCachedSessionAgentType(entry.sessionName, entry.resolved.row.type);
            }
            await this.refreshAllNonServerShareCoveredSessions();
            this.broadcastSubsessionCreatedBatch(chunk.map((entry) => entry.resolved.frame));
          }
        },
      ).catch((e) => logger.error({ err: e, count: eligibleItems.length, type }, 'Failed to sync sub-sessions to DB'));
      return;
    }
    if (type === 'subsession.update_gemini_id' && this.db) {
      if (typeof msg.id === 'string' && this.incognitoSessions.has(`deck_sub_${msg.id}`)) return;
      void updateSubSession(this.db, msg.id as string, this.serverId, {
        gemini_session_id: msg.geminiSessionId as string,
      }).catch((e) => logger.error({ err: e, id: msg.id }, 'Failed to update gemini_session_id'));
      return;
    }
    if (type === 'subsession.close' && this.db) {
      if (typeof msg.id === 'string' && this.incognitoSessions.has(`deck_sub_${msg.id}`)) return;
      if (typeof msg.id === 'string' && msg.id) {
        const sessionName = `deck_sub_${msg.id}`;
        const hadActive = this.activeSubSessions.delete(sessionName);
        const hadPending = this.clearPendingLiveActivityQuestionState(sessionName);
        this.clearLiveActivitySessionTracking(sessionName, true);
        if (hadActive || hadPending) {
          this.maybeScheduleLiveActivityUpdate();
        }
      }
      void updateSubSession(this.db, msg.id as string, this.serverId, { closed_at: Date.now() })
        .catch((e) => logger.error({ err: e, id: msg.id }, 'Failed to close sub-session in DB'));
      return;
    }

    // ── Discussion persistence: daemon → DB (not relayed to browsers) ────────
    if (type === 'discussion.save' && this.db) {
      void upsertDiscussion(this.db, {
        id: msg.id as string,
        serverId: this.serverId,
        topic: msg.topic as string,
        state: msg.state as string,
        maxRounds: msg.maxRounds as number,
        currentRound: (msg.currentRound as number) ?? 0,
        totalRounds: (msg.totalRounds as number) ?? 1,
        completedHops: (msg.completedHops as number) ?? 0,
        totalHops: (msg.totalHops as number) ?? 0,
        currentSpeaker: (msg.currentSpeaker as string) || null,
        participants: (msg.participants as string) || null,
        filePath: (msg.filePath as string) || null,
        conclusion: (msg.conclusion as string) || null,
        fileContent: (msg.fileContent as string) || null,
        error: (msg.error as string) || null,
        startedAt: msg.startedAt as number,
        finishedAt: (msg.finishedAt as number) || null,
      }).catch((e) => logger.error({ err: e, discussionId: msg.id }, 'Failed to save discussion'));
      return;
    }
    if (type === 'discussion.round_save' && this.db) {
      void insertDiscussionRound(this.db, {
        id: msg.roundId as string,
        discussionId: msg.discussionId as string,
        serverId: this.serverId,
        round: msg.round as number,
        speakerRole: msg.speakerRole as string,
        speakerAgent: msg.speakerAgent as string,
        speakerModel: (msg.speakerModel as string) || null,
        response: msg.response as string,
      }).catch((e) => logger.error({ err: e, discussionId: msg.discussionId }, 'Failed to save discussion round'));
      return;
    }

    // ── Discussion messages: broadcast to all browsers ────────────────────────
    if (
      type === 'discussion.started' ||
      type === 'discussion.update' ||
      type === 'discussion.done' ||
      type === 'discussion.error' ||
      type === 'discussion.list'
    ) {
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    // ── Sub-session closed by daemon → mark in DB + notify browsers ─────────
    if (type === 'subsession.closed') {
      const id = typeof msg.id === 'string' ? msg.id : '';
      const incognitoSubName = id ? `deck_sub_${id}` : '';
      if (
        id
        && (
          this.incognitoSessions.has(incognitoSubName)
          || this.pendingIncognitoSubSessionStarts.has(incognitoSubName)
          || this.rejectedIncognitoSubSessions.has(incognitoSubName)
          || msg.incognito === true
        )
      ) {
        const hadLiveEntry = this.incognitoSessions.has(incognitoSubName)
          || this.activeSubSessions.has(incognitoSubName)
          || this.pendingIncognitoSubSessionStarts.has(incognitoSubName);
        this.cleanupIncognitoSubSession(incognitoSubName, id);
        if (!hadLiveEntry) {
          this.broadcastToBrowsers(JSON.stringify({ type: 'subsession.removed', id, sessionName: msg.sessionName ?? incognitoSubName }));
        }
        return;
      }
      if (id) {
        const sessionName = `deck_sub_${id}`;
        this.recentTextBySession.delete(sessionName);
        const hadActiveSub = this.activeSubSessions.delete(sessionName);
        const hadPending = this.clearPendingLiveActivityQuestionState(sessionName);
        this.clearLiveActivitySessionTracking(sessionName, true);
        if (typeof msg.sessionName === 'string' && msg.sessionName && msg.sessionName !== sessionName) {
          this.clearPendingLiveActivityQuestionState(msg.sessionName);
          this.clearLiveActivitySessionTracking(msg.sessionName, true);
        }
        this.invalidateSessionOwnershipCache(sessionName);
        this.invalidateSessionAgentTypeCache(sessionName);
        if (hadPending || hadActiveSub) {
          this.maybeScheduleLiveActivityUpdate();
        }
        if (this.db) {
          void this.db.execute('UPDATE sub_sessions SET closed_at = $1 WHERE id = $2 AND server_id = $3',
            [Date.now(), id, this.serverId])
            .then(() => {
              this.broadcastToBrowsers(JSON.stringify({ type: 'subsession.removed', id, sessionName: msg.sessionName }));
              // Revoke the grants as well, not just the live sockets. Closing
              // masks coverage (`targetExists` needs `closed_at IS NULL`) but the
              // rows survive, and the daemon's upsert clears `closed_at` on
              // re-open — so the same id coming back restored the recipient's
              // access with no fresh authorization. See revokeSharesForSubSession.
              void revokeSharesForSubSession(this.db!, { serverId: this.serverId, subSessionId: id, now: Date.now() })
                .catch((err: unknown) => logger.warn({ err, serverId: this.serverId, subSessionId: id }, 'Failed to revoke shares for closed sub-session'));
              void this.revalidateShareSocketsForTarget({ kind: 'subsession', serverId: this.serverId, subSessionId: id });
            })
            .catch((err) => {
              logger.error({ err, id, sessionName: msg.sessionName }, 'Failed to persist sub-session close from daemon');
            });
        }
      }
      return;
    }

    // ── P2P conflict → broadcast to browsers ────────────────────────────────
    if (type === P2P_WORKFLOW_MSG.CONFLICT) {
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    // ── Cron→P2P linking: update execution detail with discussion ID ──────
    if (type === 'cron.p2p_linked' && this.db) {
      const { jobId, executionId, discussionId } = msg as { jobId: string; executionId?: string; discussionId: string };
      this.broadcastToBrowsers(JSON.stringify({ type: 'cron.p2p_linked', jobId, discussionId }));
      if (jobId && discussionId) {
        this.dispatchCronReceiptUpdate({
          jobId,
          ...(typeof executionId === 'string' && executionId ? { executionId } : {}),
          detail: `p2p:${discussionId}`,
        });
      }
      return;
    }

    // ── Cron command result: update execution detail with agent response ──
    if (type === CRON_MSG.COMMAND_RESULT && this.db) {
      const { jobId, executionId, detail, status, ledgerState } = msg as {
        jobId: string;
        executionId?: string;
        detail?: string;
        status?: string;
        ledgerState?: 'accepted' | 'delivered' | 'failed';
      };
      if (jobId && (detail || status || ledgerState)) {
        // Accept results from independently-upgraded older daemons without
        // persisting their newline-joined cumulative streaming snapshots.
        this.dispatchCronReceiptUpdate({
          jobId,
          ...(typeof executionId === 'string' && executionId ? { executionId } : {}),
          ...(status ? { status } : {}),
          ...(ledgerState ? { ledgerState } : {}),
          supportsRetryableBusy: this.hasDaemonCapability(CRON_DELIVERY_LEDGER_CAPABILITY_V2),
          detail: normalizeCronExecutionDetail((detail ?? '').slice(0, 4000)),
        });
      }
      return;
    }

    // ── P2P orchestration run persistence + broadcast ────────────────────────
    // For RUN_SAVE/RUN_COMPLETE/RUN_ERROR we sanitize ONCE and reuse the same
    // workflow_projection (and the same JSON progress_snapshot bytes) for both
    // the DB upsert and the browser broadcast. This guarantees the diagnostic
    // code set the browser sees matches what gets persisted.
    if (type === P2P_WORKFLOW_MSG.RUN_SAVE) {
      const { persisted, broadcast } = sanitizeP2pRunForPersistAndBroadcast(msg.run, { serverId: this.serverId });
      if (this.db) void upsertOrchestrationRun(this.db, persisted).catch(() => {});
      this.broadcastToBrowsers(JSON.stringify({
        type: P2P_WORKFLOW_MSG.RUN_UPDATE,
        run: broadcast,
      }));
      return;
    }
    if (type === P2P_WORKFLOW_MSG.RUN_COMPLETE) {
      const completedAt = new Date().toISOString();
      const overrides = {
        serverId: this.serverId,
        status: 'completed',
        completedAt,
        updatedAt: completedAt,
      };
      const { persisted, broadcast } = sanitizeP2pRunForPersistAndBroadcast(msg.run, overrides);
      if (this.db) void upsertOrchestrationRun(this.db, persisted).catch(() => {});
      this.broadcastToBrowsers(JSON.stringify({
        type: P2P_WORKFLOW_MSG.RUN_UPDATE,
        run: broadcast,
      }));
      return;
    }
    if (type === P2P_WORKFLOW_MSG.RUN_ERROR) {
      const updatedAt = new Date().toISOString();
      const overrides = {
        serverId: this.serverId,
        updatedAt,
      };
      const { persisted, broadcast } = sanitizeP2pRunForPersistAndBroadcast(msg.run, overrides);
      if (this.db) void upsertOrchestrationRun(this.db, persisted).catch(() => {});
      this.broadcastToBrowsers(JSON.stringify({
        type: P2P_WORKFLOW_MSG.RUN_UPDATE,
        run: broadcast,
      }));
      return;
    }
    if (type === P2P_WORKFLOW_MSG.RUN_UPDATE) {
      const run = sanitizeP2pRunUpdateForBroadcast(msg.run, { serverId: this.serverId });
      this.broadcastToBrowsers(JSON.stringify({ type: P2P_WORKFLOW_MSG.RUN_UPDATE, run }));
      return;
    }
    if (
      p2pDaemonMessage.kind === 'known'
      && p2pDaemonMessage.descriptor.serverHandling === 'broadcast_to_browsers'
      && p2pDaemonMessage.descriptor.browserDelivery === 'broadcast'
    ) {
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }
    if (p2pDaemonMessage.kind === 'drop' && p2pDaemonMessage.reason === 'unknown_p2p_message') {
      incrementCounter('p2p.bridge.unknown_message_drop', { direction: 'daemon_to_browser' });
      logger.warn({ serverId: this.serverId, type }, 'unknown daemon p2p message — dropped');
      return;
    }
    if (p2pDaemonMessage.kind === 'known') {
      incrementCounter('p2p.bridge.route_policy_drop', { direction: 'daemon_to_browser', type });
      logger.warn({ serverId: this.serverId, type }, 'known daemon p2p message had no bridge route — dropped');
      return;
    }

    // ── Daemon stats: extract from heartbeat or standalone, broadcast to browsers ─
    // A heartbeat from the core-lane link worker carries only event-loop
    // liveness. Rebuilding it as a full daemon.stats put undefined into every
    // number, and viewers that replace their last stats rendered NaN/unknown
    // until the next full frame. It goes out as its own frame instead.
    if (type === 'heartbeat' && !hasAnyDaemonSystemStats(msg) && hasDaemonLiveness(msg)) {
      if (typeof msg.daemonVersion === 'string') this.daemonVersion = msg.daemonVersion;
      this.syncDaemonAutoUpgradeLiveOptOut(msg);
      this.broadcastToBrowsers(JSON.stringify({
        type: DAEMON_LIVENESS_MSG,
        daemonVersion: typeof msg.daemonVersion === 'string' ? msg.daemonVersion : this.daemonVersion,
        ...pickDaemonLiveness(msg),
      }));
      return;
    }
    if (type === DAEMON_STATS_MSG || (type === 'heartbeat' && hasAnyDaemonSystemStats(msg))) {
      if (typeof msg.daemonVersion === 'string') this.daemonVersion = msg.daemonVersion;
      this.syncDaemonAutoUpgradeLiveOptOut(msg);
      this.broadcastToBrowsers(JSON.stringify({
        type: DAEMON_STATS_MSG,
        daemonVersion: typeof msg.daemonVersion === 'string' ? msg.daemonVersion : this.daemonVersion,
        latestDaemonVersion: process.env.APP_VERSION ?? null,
        ...(this.daemonAutoUpgradeView() ? { autoUpgrade: this.daemonAutoUpgradeView() } : {}),
        cpu: msg.cpu, memUsed: msg.memUsed, memTotal: msg.memTotal,
        load1: msg.load1, load5: msg.load5, load15: msg.load15, uptime: msg.uptime,
        // The bridge rebuilds daemon.stats from an explicit allowlist. Keep
        // embedding health on that list so the UI does not permanently fall
        // back to "unknown" even while a current daemon is connected.
        ...(isEmbeddingStatus(msg.embedding) ? { embedding: msg.embedding } : {}),
        ...(Array.isArray(msg.disks) ? { disks: msg.disks } : {}),
        ...(isDirectConnectivityRuntimeStatus(msg.directConnectivity)
          ? { directConnectivity: msg.directConnectivity }
          : {}),
        // Memory-handle persistence failures ride this frame because the
        // daemon's own counter and log cannot leave a machine whose disk is
        // full. Rebuilding the payload without them put the signal in a hole:
        // it reached this pod and went no further.
        ...(isPlainRecord(msg.shortRefHealth) ? { shortRefHealth: msg.shortRefHealth } : {}),
        ...(isCoreLaneStatus(msg) ? {
          ...(typeof msg.mainEventLoopLagMs === 'number' ? { mainEventLoopLagMs: msg.mainEventLoopLagMs } : {}),
          ...(typeof msg.mainEventLoopBlockedMs === 'number' ? { mainEventLoopBlockedMs: msg.mainEventLoopBlockedMs } : {}),
          ...(typeof msg.mainEventLoopBusy === 'boolean' ? { mainEventLoopBusy: msg.mainEventLoopBusy } : {}),
        } : {}),
      }));
      return;
    }

    // Repo messages: use shared constants to prevent type-name drift between daemon and bridge
    if ((REPO_RELAY_TYPES as Set<string>).has(type)) {
      if (this.forwardPendingRepoRoute(msg)) return;
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    // Provider status: cache + persist to DB + broadcast to all browsers
    if (type === TRANSPORT_MSG.PROVIDER_STATUS) {
      const providerId = msg.providerId as string;
      const connected = msg.connected as boolean;
      if (providerId) {
        this.providerStatus.set(providerId, connected);
        if (this.db) {
          void updateProviderStatus(this.db, this.serverId, providerId, connected)
            .catch((e) => logger.error({ err: e, providerId }, 'Failed to persist provider status'));
        }
      }
      this.broadcastToBrowsers(JSON.stringify(msg));
      return;
    }

    // Provider remote sessions sync: cache + persist to DB + broadcast to browsers
    if (type === 'provider.sync_sessions') {
      const providerId = msg.providerId as string;
      const sessions = msg.sessions as unknown[];
      if (providerId && Array.isArray(sessions)) {
        this.providerRemoteSessions.set(providerId, sessions);
        if (this.db) {
          void updateProviderRemoteSessions(this.db, this.serverId, providerId, sessions)
            .catch((e) => logger.error({ err: e, providerId }, 'Failed to sync provider remote sessions'));
        }
      }
      // Broadcast as sessions_response so browsers update immediately
      this.broadcastToBrowsers(JSON.stringify({
        type: TRANSPORT_MSG.SESSIONS_RESPONSE,
        providerId,
        sessions: sessions ?? [],
      }));
      return;
    }

    // Transport events: route to browsers subscribed to the transport session
    if ((TRANSPORT_RELAY_TYPES as Set<string>).has(type)) {
      const sessionId = msg.sessionId as string | undefined;
      if (sessionId) {
        this.updateActiveDispatchFromDaemonMessage(sessionId, msg);
        this.sendToTransportSubscribers(sessionId, JSON.stringify(msg));
      }
      return;
    }

    // Peer-audit RPC responses: route ONLY to the originating browser via
    // the unicast router. Default deny: any peer-audit response without a
    // matching route is dropped (NOT broadcast) — late replies after socket
    // close, expired TTL, daemon reconnect, or mismatched commandId are all
    // dropped silently with a metric increment.
    if (type === PEER_AUDIT_MESSAGES.CANDIDATES
      || type === PEER_AUDIT_MESSAGES.QUICK_RESULT
      || type === PEER_AUDIT_MESSAGES.CANCEL_RESULT) {
      const resolved = this.peerAuditRouter.resolve(msg);
      if (resolved && resolved.socket.readyState === WebSocket.OPEN) {
        safeSend(resolved.socket, JSON.stringify(msg));
      }
      return;
    }

    // AGY banked quota resets: route ONLY to the originating owner socket via
    // daemon-generation-bound timed unicast. Never fall through to broadcast.
    if (AGY_BANKED_RESETS_RESPONSE_TYPES.has(type)) {
      this.handleAgyBankedResetsDaemonResponse(msg);
      return;
    }

    // A daemon-originated terminal reset belongs only to the browsers watching
    // that session. Falling through to default-allow broadcast made every other
    // tab reset a terminal it was never subscribed to and that never congested.
    if (type === 'terminal.stream_reset') {
      const session = typeof msg.session === 'string' ? msg.session : '';
      if (session) {
        this.sendJsonToSessionSubscribers(session, JSON.stringify(msg));
        return;
      }
    }

    // ── Default-allow: forward unrecognised types to all browsers ─────────────
    this.broadcastToBrowsers(JSON.stringify(msg));
  }

  private handleDaemonP2pWorkflowHello(msg: Record<string, unknown>): void {
    const daemonId = typeof msg.daemonId === 'string' ? msg.daemonId : null;
    const helloEpoch = typeof msg.helloEpoch === 'number' && Number.isFinite(msg.helloEpoch)
      ? msg.helloEpoch
      : null;
    const sentAt = typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)
      ? msg.sentAt
      : null;
    const capabilities = Array.isArray(msg.capabilities)
      ? msg.capabilities.filter((capability): capability is string => typeof capability === 'string')
      : null;
    if (!daemonId || helloEpoch === null || sentAt === null || !capabilities) {
      incrementCounter('p2p.bridge.invalid_daemon_hello_drop');
      logger.warn({ serverId: this.serverId }, 'invalid daemon.hello — dropped');
      return;
    }
    const existing = this.daemonP2pWorkflowCapabilities;
    if (existing && helloEpoch < existing.helloEpoch) {
      incrementCounter('p2p.bridge.stale_daemon_hello_drop');
      logger.warn({ serverId: this.serverId, helloEpoch, currentEpoch: existing.helloEpoch }, 'stale daemon.hello — dropped');
      return;
    }
    const sortedCapabilities = [...new Set(capabilities)].sort();
    const timelineProtocolRevision = sortedCapabilities.includes(TIMELINE_PROTOCOL_CAPABILITY)
      && typeof msg.timelineProtocolRevision === 'number'
      && Number.isFinite(msg.timelineProtocolRevision)
      ? msg.timelineProtocolRevision
      : undefined;
    const buildInfo = msg.buildInfo && typeof msg.buildInfo === 'object'
      ? msg.buildInfo as DaemonBuildInfo
      : undefined;
    this.daemonP2pWorkflowCapabilities = {
      daemonId,
      capabilities: sortedCapabilities,
      ...(timelineProtocolRevision !== undefined
        ? {
          timelineProtocolCapability: TIMELINE_PROTOCOL_CAPABILITY,
          timelineProtocolRevision,
        }
        : {}),
      ...(buildInfo ? { buildInfo } : {}),
      helloEpoch,
      sentAt,
      receivedAt: Date.now(),
    };
    // Persist remote desktop / local-consent capabilities for FULL nodes so
    // DB-only attended direct checks see them even while unclaimed.
    if (this.db && this.daemonNodeRole === NODE_ROLE.FULL) {
      const rdCaps = sortedCapabilities.filter(
        (cap) => cap === REMOTE_DESKTOP_CAPABILITY
          || cap === REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY
          || cap.startsWith('remote_desktop.'),
      );
      if (rdCaps.length > 0) {
        void this.db.execute(
          'UPDATE servers SET controlled_capabilities = $2 WHERE id = $1',
          [this.serverId, JSON.stringify(rdCaps)],
        ).then(() => {
          if (!this.db || resolveRemoteDesktopSessionProfile(rdCaps) === null) return;
          return provisionCanonicalHostIdentityForServer({
            db: this.db,
            serverId: this.serverId,
            now: Date.now(),
          });
        }).catch(() => {});
      }
    }
    if (this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
      return;
    }
    // Forward a sanitized snapshot to all browsers connected to this serverId
    // so the web capability gate can react to missing/stale/downgraded caps.
    // Per the message registry this is `browserDelivery: 'broadcast'`.
    this.broadcastToBrowsers(JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId,
      capabilities: sortedCapabilities,
      ...(timelineProtocolRevision !== undefined
        ? {
          timelineProtocolCapability: TIMELINE_PROTOCOL_CAPABILITY,
          timelineProtocolRevision,
        }
        : {}),
      ...(buildInfo ? { buildInfo } : {}),
      helloEpoch,
      sentAt,
    }));
  }

  private markIncognitoSubSessionStarted(sessionName: string): void {
    if (!sessionName) return;
    this.pendingIncognitoSubSessionStarts.delete(sessionName);
  }

  private registerInMemoryIncognitoSubSession(item: Record<string, unknown>): void {
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) return;
    const subSessionName = `deck_sub_${id}`;
    if (isKnownTestSessionLike({
      name: subSessionName,
      cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
      parentSession: typeof item.parentSession === 'string' ? item.parentSession : undefined,
    })) {
      return;
    }
    this.rejectedIncognitoSubSessions.delete(subSessionName);
    this.incognitoSessions.add(subSessionName);
    this.pendingIncognitoSubSessionStarts.delete(subSessionName);
    this.registerActiveSubSessionFromSync(item);
    const agentType = typeof item.sessionType === 'string' && item.sessionType ? item.sessionType : undefined;
    const runtimeType = typeof item.runtimeType === 'string'
      ? item.runtimeType
      : (agentType ? getSessionRuntimeType(agentType) : undefined);
    const payload: Record<string, unknown> = {
      type: 'subsession.created',
      id,
      sessionName: subSessionName,
      sessionType: agentType ?? null,
      runtimeType: runtimeType ?? null,
      providerId: typeof item.providerId === 'string' ? item.providerId : (runtimeType === 'transport' ? (agentType ?? null) : null),
      ccSessionId: null,
      geminiSessionId: null,
      providerSessionId: null,
      cwd: typeof item.cwd === 'string' ? item.cwd : null,
      label: typeof item.label === 'string' ? item.label : null,
      parentSession: typeof item.parentSession === 'string' ? item.parentSession : null,
      state: typeof item.state === 'string' ? item.state : null,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.ccPresetId !== undefined ? { ccPresetId: item.ccPresetId } : {}),
      ...(item.sessionInstanceId !== undefined ? { sessionInstanceId: item.sessionInstanceId } : {}),
      ...(item.runtimeEpoch !== undefined ? { runtimeEpoch: item.runtimeEpoch } : {}),
      ...(item.requestedModel !== undefined ? { requestedModel: item.requestedModel } : {}),
      ...(item.activeModel !== undefined ? { activeModel: item.activeModel } : {}),
      ...(item.modelDisplay !== undefined ? { modelDisplay: item.modelDisplay } : {}),
      ...(item.codexAvailableModels !== undefined ? { codexAvailableModels: item.codexAvailableModels } : {}),
      ...(item.qwenModel !== undefined ? { qwenModel: item.qwenModel } : {}),
      ...(item.qwenAuthType !== undefined ? { qwenAuthType: item.qwenAuthType } : {}),
      ...(item.qwenAuthLimit !== undefined ? { qwenAuthLimit: item.qwenAuthLimit } : {}),
      ...(item.qwenAvailableModels !== undefined ? { qwenAvailableModels: item.qwenAvailableModels } : {}),
      ...(item.codexCreditsBalance !== undefined ? { codexCreditsBalance: item.codexCreditsBalance } : {}),
      ...(item.codexCreditsHasCredits !== undefined ? { codexCreditsHasCredits: item.codexCreditsHasCredits } : {}),
      ...(item.codexCreditsUnlimited !== undefined ? { codexCreditsUnlimited: item.codexCreditsUnlimited } : {}),
      ...(item.planLabel !== undefined ? { planLabel: item.planLabel } : {}),
      ...(item.quotaLabel !== undefined ? { quotaLabel: item.quotaLabel } : {}),
      ...(item.quotaUsageLabel !== undefined ? { quotaUsageLabel: item.quotaUsageLabel } : {}),
      ...(item.quotaMeta !== undefined ? { quotaMeta: item.quotaMeta } : {}),
      ...(item.effort !== undefined ? { effort: item.effort } : {}),
      ...(item.transportConfig !== undefined ? { transportConfig: item.transportConfig } : {}),
      incognito: true,
    };
    this.incognitoSubSessionMetadata.set(subSessionName, payload);
    this.broadcastToBrowsers(JSON.stringify(payload));
  }

  private cleanupIncognitoSubSession(sessionName: string, explicitId?: string): void {
    const id = explicitId || rawSubSessionIdFromDisplayName(sessionName) || '';
    const canonicalName = sessionName || (id ? `deck_sub_${id}` : '');
    if (!canonicalName) return;
    const wasTracked = this.incognitoSessions.delete(canonicalName);
    const hadActive = this.activeSubSessions.delete(canonicalName);
    const wasPending = this.pendingIncognitoSubSessionStarts.delete(canonicalName);
    this.incognitoSubSessionMetadata.delete(canonicalName);
    if (this.rejectedIncognitoSubSessions.size >= 256) {
      this.rejectedIncognitoSubSessions.clear();
    }
    this.rejectedIncognitoSubSessions.add(canonicalName);
    this.recentTextBySession.delete(canonicalName);
    this.activeDispatchIds.delete(canonicalName);
    this.sessionRuntimeTypes.delete(canonicalName);
    this.clearPendingLiveActivityQuestionState(canonicalName);
    this.clearLiveActivitySessionTracking(canonicalName, true);
    this.invalidateSessionAgentTypeCache(canonicalName);
    for (const [ws, subs] of this.timelineSubscriptions) {
      subs.delete(canonicalName);
      this.clearTimelineLatestValueFingerprints(ws, canonicalName);
    }
    for (const [ws, subs] of this.browserSubscriptions) {
      if (subs.has(canonicalName)) this.removeBrowserSessionSubscription(ws, canonicalName);
    }
    for (const subs of this.transportSubscriptions.values()) {
      subs.delete(canonicalName);
    }
    this.invalidateSessionOwnershipCache(canonicalName);
    if ((wasTracked || hadActive || wasPending) && id) {
      this.broadcastToBrowsers(JSON.stringify({
        type: 'subsession.removed',
        id,
        sessionName: canonicalName,
      }));
    }
  }

  private rollbackIncognitoSubSessionsOnDaemonError(msg: Record<string, unknown>): boolean {
    const errorId = typeof msg.id === 'string' && msg.id ? msg.id : '';
    const rawSession = typeof msg.sessionName === 'string' && msg.sessionName
      ? msg.sessionName
      : (typeof msg.session === 'string' && msg.session ? msg.session : '');
    const targetSession = rawSession || (errorId ? `deck_sub_${errorId}` : '');
    const projectSession = typeof msg.project === 'string' && msg.project ? msg.project : '';
    const messageText = typeof msg.message === 'string' ? msg.message : '';
    if (targetSession) {
      const wasIncognito = isIncognitoSession(msg)
        || this.pendingIncognitoSubSessionStarts.has(targetSession)
        || this.incognitoSessions.has(targetSession)
        || this.rejectedIncognitoSubSessions.has(targetSession)
        || (projectSession ? this.incognitoSessions.has(projectSession) : false);
      if (
        this.pendingIncognitoSubSessionStarts.has(targetSession)
        || (this.incognitoSessions.has(targetSession) && messageText === SESSION_INCOGNITO_UNSUPPORTED)
      ) {
        this.cleanupIncognitoSubSession(targetSession, errorId || undefined);
      }
      return wasIncognito;
    }
    if (
      this.pendingIncognitoSubSessionStarts.size > 0
      && (messageText === SESSION_INCOGNITO_UNSUPPORTED || /incognito/i.test(messageText))
    ) {
      for (const [subName, pending] of [...this.pendingIncognitoSubSessionStarts]) {
        this.cleanupIncognitoSubSession(subName, pending.id);
      }
      return true;
    }
    return isIncognitoSession(msg) || (projectSession ? this.incognitoSessions.has(projectSession) : false);
  }

  private routeBinaryFrame(data: Buffer): void {
    if (data.length > 0 && data[0] === TCP_TUNNEL_DAEMON_MAGIC) {
      this.handleDaemonTcpTunnelFrame(data);
      return;
    }

    const sessionName = parseRawFrameSession(data);
    if (!sessionName) {
      logger.warn({ serverId: this.serverId }, 'Binary frame: invalid v1 header');
      return;
    }
    this.sendToRawSessionSubscribers(sessionName, data);
  }

  getActiveMainSessions(): WatchActiveMainSessionRow[] {
    return Array.from(this.activeMainSessions.values());
  }

  /**
   * Live main-session rows safe to project onto shared/public surfaces (excludes
   * any session marked incognito in this bridge instance).
   */
  getPublicActiveMainSessions(): WatchActiveMainSessionRow[] {
    return Array.from(this.activeMainSessions.values())
      .filter((session) => !this.incognitoSessions.has(session.name));
  }

  isIncognitoSessionName(sessionName: string): boolean {
    return this.incognitoSessions.has(sessionName);
  }

  hasReceivedActiveMainSessionSnapshot(): boolean {
    return this.hasActiveMainSessionSnapshot;
  }

  private replaceActiveMainSessions(rawSessions: unknown): void {
    const prevDigest = [...this.activeMainSessions.values()]
      .filter((s) => !this.incognitoSessions.has(s.name))
      .map((s) => `${s.name}:${s.state}`)
      .sort()
      .join('|');
    this.activeMainSessions.clear();
    this.mainIdentityProjectKeys.clear();
    this.hasActiveMainSessionSnapshot = true;
    if (!Array.isArray(rawSessions)) {
      this.invalidateSessionOwnershipCache();
      this.syncCoveredProjectDirsAcrossShareSockets();
      this.liveActivityStartedAtBySession.clear();
      this.liveActivityStreamingTextBySession.clear();
      this.liveActivityLastStreamingPushAtBySession.clear();
      this.scheduleAutoUpgradeFlushAtIdleBoundary();
      if (prevDigest !== '') this.maybeScheduleLiveActivityUpdate();
      return;
    }
    const nowMs = Date.now();
    for (const item of rawSessions) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const name = typeof row.name === 'string' ? row.name : '';
      const identityProjectKey = sessionIdentityProjectKey({
        contextNamespace: row.contextNamespace as { projectId?: unknown } | null | undefined,
        project: row.project,
      });
      if (name && identityProjectKey) this.mainIdentityProjectKeys.set(name, identityProjectKey);
      const project = typeof row.project === 'string' ? row.project : '';
      const projectDir = typeof row.projectDir === 'string' && row.projectDir.trim() ? row.projectDir.trim() : undefined;
      const state = typeof row.state === 'string' ? row.state : 'stopped';
      const agentType = typeof row.agentType === 'string' ? row.agentType : '';
      const runtimeType = typeof row.runtimeType === 'string' ? row.runtimeType : undefined;
      const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim() : undefined;
      if (!name) continue;
      this.activeMainSessions.set(name, { name, project, projectDir, state, agentType, runtimeType, label });
      this.sessionRuntimeTypes.set(name, this.normalizeRuntimeType(runtimeType));
      this.setCachedSessionAgentType(name, agentType || null);
      if (state === 'idle' || state === 'stopped') this.activeDispatchIds.delete(name);
      if (this.incognitoSessions.has(name)) {
        this.clearLiveActivitySessionTracking(name, true);
      } else if (isWorkingSessionState(state) || state === 'permission') {
        if (!this.liveActivityStartedAtBySession.has(name)) {
          this.liveActivityStartedAtBySession.set(name, nowMs);
        }
      } else {
        this.clearLiveActivitySessionTracking(name);
      }
    }
    for (const sessionName of [...this.liveActivityStartedAtBySession.keys()]) {
      if (!this.activeMainSessions.has(sessionName) || this.incognitoSessions.has(sessionName)) {
        this.liveActivityStartedAtBySession.delete(sessionName);
      }
    }
    for (const sessionName of [...this.liveActivityStreamingTextBySession.keys()]) {
      if (!this.activeMainSessions.has(sessionName) || this.incognitoSessions.has(sessionName)) {
        this.liveActivityStreamingTextBySession.delete(sessionName);
        this.liveActivityLastStreamingPushAtBySession.delete(sessionName);
      }
    }
    this.pruneSessionOwnershipCacheToActive(this.activeMainSessions);
    this.syncCoveredProjectDirsAcrossShareSockets();
    this.scheduleAutoUpgradeFlushAtIdleBoundary();
    const nextDigest = [...this.activeMainSessions.values()]
      .filter((s) => !this.incognitoSessions.has(s.name))
      .map((s) => `${s.name}:${s.state}`)
      .sort()
      .join('|');
    if (prevDigest !== nextDigest) this.maybeScheduleLiveActivityUpdate();
  }

  private pruneMainSessionRecentText(rawSessions: unknown): void {
    if (!Array.isArray(rawSessions)) return;
    const activeMainSessions = new Set<string>();
    for (const item of rawSessions) {
      if (!item || typeof item !== 'object') continue;
      const name = (item as Record<string, unknown>).name;
      if (typeof name === 'string' && name) activeMainSessions.add(name);
    }
    for (const sessionName of this.recentTextBySession.keys()) {
      if (sessionName.startsWith('deck_sub_')) continue;
      if (!activeMainSessions.has(sessionName)) this.recentTextBySession.delete(sessionName);
    }
    for (const sessionName of this.liveActivityCompletedTextBySession.keys()) {
      if (!activeMainSessions.has(sessionName)) this.liveActivityCompletedTextBySession.delete(sessionName);
    }
    for (const sessionName of this.liveActivityExcludedRecentEventIds.keys()) {
      if (!activeMainSessions.has(sessionName)) this.liveActivityExcludedRecentEventIds.delete(sessionName);
    }
  }

  private syncLiveActivityExcludedRecentIdsForSession(
    sessionName: string,
    updates?: ReadonlyArray<{ eventId: string; excluded: boolean }>,
  ): void {
    if (!sessionName || sessionName.startsWith(SUBSESSION_NAME_PREFIX)) return;
    const retainedRows = this.recentTextBySession.get(sessionName);
    if (!retainedRows || retainedRows.length === 0) {
      this.liveActivityExcludedRecentEventIds.delete(sessionName);
      return;
    }
    const retainedIds = new Set(retainedRows.map((row) => row.eventId));
    const excludedSet = new Set(
      [...(this.liveActivityExcludedRecentEventIds.get(sessionName) ?? [])].filter((id) => retainedIds.has(id)),
    );
    if (updates) {
      for (const entry of updates) {
        if (!entry.eventId || !retainedIds.has(entry.eventId)) continue;
        if (entry.excluded) excludedSet.add(entry.eventId);
        else excludedSet.delete(entry.eventId);
      }
    }
    if (excludedSet.size > 0) {
      this.liveActivityExcludedRecentEventIds.set(sessionName, excludedSet);
    } else {
      this.liveActivityExcludedRecentEventIds.delete(sessionName);
    }
  }

  private ingestLiveActivityDetailFromTimelineEvent(rawEvent: Record<string, unknown>): boolean {
    const sessionId = rawEvent.sessionId;
    const eventType = rawEvent.type;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.startsWith(SUBSESSION_NAME_PREFIX)) return false;
    if (isIncognitoSession(rawEvent.payload) || this.incognitoSessions.has(sessionId)) return false;
    const payload = rawEvent.payload as Record<string, unknown> | undefined;
    if (payload?.automation === true) return false;
    const isStreaming = payload?.streaming === true;
    const rawTs = rawEvent.ts;
    if (typeof rawTs !== 'number' || !Number.isFinite(rawTs)) return false;
    const lastTerminalTs = this.liveActivityLastTerminalTsBySession.get(sessionId);
    if (lastTerminalTs !== undefined && rawTs < lastTerminalTs) return false;
    const isWithinPushWindow = Date.now() - rawTs <= 5 * 60 * 1000;
    const rawEventId = typeof rawEvent.eventId === 'string' && rawEvent.eventId.trim()
      ? rawEvent.eventId.trim()
      : `${String(eventType)}:${rawTs}`;

    const prevCompleted = this.liveActivityCompletedTextBySession.get(sessionId);
    const prevStream = this.liveActivityStreamingTextBySession.get(sessionId);

    if (eventType === 'assistant.text' && isStreaming) {
      const mainSession = this.activeMainSessions.get(sessionId);
      if (!mainSession || (!isWorkingSessionState(mainSession.state) && mainSession.state !== 'permission')) {
        return false;
      }
      const detail = cleanStrictLiveActivityDetail(payload?.text);
      if (!detail || detail.length < 12) return false;
      if (prevCompleted) {
        if (rawTs < prevCompleted.ts) return false;
        if (prevCompleted.detailKind === 'reply' && rawTs <= prevCompleted.ts) return false;
      }
      if (prevStream) {
        if (rawTs < prevStream.ts) return false;
        if (prevStream.text === detail && rawTs <= prevStream.ts) return false;
      }
      const prevResolved = this.resolveLiveActivityMainSessionDetail(sessionId);
      const transitionedFromPrompt = !prevResolved || prevResolved.detailKind !== 'reply';
      this.liveActivityStreamingTextBySession.set(sessionId, {
        eventId: rawEventId,
        text: detail,
        ts: rawTs,
      });
      if (!isWithinPushWindow) return false;
      const nowMs = Date.now();
      if (transitionedFromPrompt) {
        this.liveActivityLastStreamingPushAtBySession.set(sessionId, nowMs);
        return true;
      }
      const lastPushAt = this.liveActivityLastStreamingPushAtBySession.get(sessionId) ?? 0;
      if (nowMs - lastPushAt >= 2500) {
        this.liveActivityLastStreamingPushAtBySession.set(sessionId, nowMs);
        return true;
      }
      return false;
    }

    if (isStreaming) return false;

    if (eventType === 'user.message' || eventType === 'assistant.text') {
      const detail = cleanStrictLiveActivityDetail(payload?.text);
      if (!detail) return false;
      const detailKind: 'user_prompt' | 'reply' = eventType === 'user.message' ? 'user_prompt' : 'reply';
      if (prevCompleted && rawTs < prevCompleted.ts) return false;
      if (prevStream && rawTs < prevStream.ts) return false;
      if (
        prevCompleted
        && prevCompleted.eventId === rawEventId
        && prevCompleted.text === detail
        && prevCompleted.detailKind === detailKind
        && prevCompleted.ts === rawTs
        && !prevStream
      ) {
        return false;
      }
      this.liveActivityCompletedTextBySession.set(sessionId, {
        eventId: rawEventId,
        text: detail,
        ts: rawTs,
        detailKind,
      });
      this.liveActivityStreamingTextBySession.delete(sessionId);
      this.liveActivityLastStreamingPushAtBySession.delete(sessionId);
      return isWithinPushWindow;
    }

    return false;
  }

  private ingestRecentTextFromTimelineEvent(rawEvent: Record<string, unknown>): void {
    const sessionId = rawEvent.sessionId;
    if (typeof sessionId !== 'string') return;
    if (isIncognitoSession(rawEvent.payload) || this.incognitoSessions.has(sessionId)) return;
    const row = recentTextRowFromTimelineEvent(rawEvent);
    if (!row) return;
    const payload = rawEvent.payload as Record<string, unknown> | undefined;
    const excluded = payload?.streaming === true || payload?.automation === true;
    const rows = this.recentTextBySession.get(sessionId);
    if (!rows || rows.length === 0) {
      this.recentTextBySession.set(sessionId, [row]);
      this.syncLiveActivityExcludedRecentIdsForSession(sessionId, [{ eventId: row.eventId, excluded }]);
      return;
    }
    const last = rows[rows.length - 1]!;
    if (row.ts >= last.ts) {
      let duplicate = false;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]!.eventId === row.eventId) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        const next = rows.length >= WATCH_RECENT_TEXT_CAP
          ? [...rows.slice(rows.length - WATCH_RECENT_TEXT_CAP + 1), row]
          : [...rows, row];
        this.recentTextBySession.set(sessionId, next);
        this.syncLiveActivityExcludedRecentIdsForSession(sessionId, [{ eventId: row.eventId, excluded }]);
        return;
      }
    }
    this.recentTextBySession.set(sessionId, mergeRecentTextRows([...rows, row]));
    this.syncLiveActivityExcludedRecentIdsForSession(sessionId, [{ eventId: row.eventId, excluded }]);
  }

  private sendToSessionSubscribers(sessionName: string, data: string | Buffer): void {
    for (const [ws, sessions] of this.browserSubscriptions) {
      if (!sessions.has(sessionName)) continue;
      if (!this.canShareSocketReceiveSession(ws, sessionName, data)) continue;
      const queue = this.getOrCreateQueue(sessionName, ws);
      queue.send(ws, data, () => this.handleQueueOverflow(sessionName, ws), () => this.handleQueueResume(sessionName, ws));
    }
  }

  /**
   * Direct JSON delivery to session subscribers — bypasses the per-(session, ws)
   * TerminalForwardQueue used for backpressure on heavy PTY output AND fans
   * out across BOTH terminal-mode and transport-mode subscriptions.
   *
   * Why this exists:
   *
   * 1. Control-plane messages (command.ack, session.state, session.idle,
   *    timeline.event with assistant.text/user.message, etc.) are tiny but
   *    latency-critical. When PTY frames are queued (e.g. agent was streaming
   *    a long response right before a cancel), the old path queued cancel JSON
   *    behind hundreds of KB of PTY data — the push notification (out-of-band
   *    APNs/FCM) arrived seconds before the WS confirmation, leaving the
   *    browser spinner hanging. Direct `safeSend` jumps the queue.
   *
   * 2. Session subscriptions live in TWO maps: `browserSubscriptions` (filled
   *    by `terminal.subscribe`, used by process/tmux agents) and
   *    `transportSubscriptions` (filled by `chat.subscribe`, used by SDK
   *    agents like qwen / openclaw / codex-sdk / cursor-headless). Transport
   *    agents have no tmux pane so the web client never issues
   *    `terminal.subscribe` for them — meaning the browser appears in
   *    `transportSubscriptions` only.
   *
   *    Before this fan-out, control-plane messages routed via
   *    `browserSubscriptions` alone NEVER REACHED transport-only browsers.
   *    Result: the user pressed stop on a Codex-SDK / Qwen session, the SDK
   *    cancel completed, the push notification fired (proving the daemon
   *    saw idle), but the browser's chat record never received the matching
   *    session.idle / command.ack / session.state events — they were silently
   *    dropped on the floor. The chat list spinner stayed on indefinitely.
   *
   *    Fanning out to BOTH maps fixes that. Same WS may live in both maps
   *    simultaneously (a process session that the user also has chat-mode
   *    subscriptions to); we dedup per-WS so the same JSON is never sent
   *    twice.
   */
  private createShareFilter(json: string, preParsedMsg?: Record<string, unknown>): (ws: WebSocket) => string | null {
    if (this.browserShareStates.size === 0) return () => json;
    let msgParsed = preParsedMsg !== undefined;
    let parsedMsg: Record<string, unknown> | null = preParsedMsg ?? null;
    return (ws: WebSocket) => {
      if (!this.browserShareStates.has(ws)) return json;
      if (!msgParsed) {
        parsedMsg = this.tryParseJsonRecord(json);
        msgParsed = true;
      }
      return this.filterShareOutgoingJson(ws, parsedMsg, json);
    };
  }

  private sendJsonToSessionSubscribers(sessionName: string, json: string, extraRecipient?: WebSocket): number {
    const filterForSocket = this.createShareFilter(json);
    const sent = new Set<WebSocket>();
    for (const [ws, sessions] of this.browserSubscriptions) {
      if (!sessions.has(sessionName) || sent.has(ws)) continue;
      const outgoing = filterForSocket(ws);
      if (!outgoing) continue;
      sent.add(ws);
      safeSend(ws, outgoing);
    }
    for (const [ws, sessions] of this.transportSubscriptions) {
      if (!sessions.has(sessionName) || sent.has(ws)) continue;
      const outgoing = filterForSocket(ws);
      if (!outgoing) continue;
      sent.add(ws);
      safeSend(ws, outgoing);
    }
    // Additive unicast to the socket that sent the originating command, when
    // it isn't already among the subscribers above (see CommandAckOriginRouter).
    if (extraRecipient && !sent.has(extraRecipient)) {
      const outgoing = filterForSocket(extraRecipient);
      if (outgoing) {
        sent.add(extraRecipient);
        safeSend(extraRecipient, outgoing);
      }
    }
    return sent.size;
  }

  /**
   * Deliver a live timeline event to current subscribers and to every other
   * browser connection owned by those same users.
   *
   * Subscription state is still the authorization/routing anchor: a user with
   * no socket subscribed to `sessionName` receives nothing. Once one of their
   * devices is subscribed, companion devices must see the same chat stream
   * even while their own reconnect/ownership/runtime-classification subscribe
   * is still settling. This preserves cross-user session isolation while
   * preventing the mobile-live / desktop-final-only split.
   */
  private sendJsonToSessionUserDevices(sessionName: string, json: string, preParsedMsg?: Record<string, unknown>): number {
    const filterForSocket = this.createShareFilter(json, preParsedMsg);
    const sent = new Set<WebSocket>();
    const viewerUserIds = new Set<string>();

    const send = (ws: WebSocket, anchorViewer: boolean): void => {
      if (sent.has(ws)) return;
      const outgoing = filterForSocket(ws);
      if (!outgoing || !safeSend(ws, outgoing)) return;
      sent.add(ws);
      if (!anchorViewer) return;
      const userId = this.browserUserIds.get(ws);
      if (userId) viewerUserIds.add(userId);
    };

    for (const [ws, sessions] of this.browserSubscriptions) {
      if (sessions.has(sessionName)) send(ws, true);
    }
    for (const [ws, sessions] of this.transportSubscriptions) {
      if (sessions.has(sessionName)) send(ws, true);
    }

    // Ruled out as the cause of the sub-session streaming report: this fan-out
    // was disabled in production for a full deploy cycle (the server image
    // carries the web bundle, so app-build.json dates the running container)
    // and sub-sessions still did not stream. It was also the only behavioural
    // change on the streaming path between master and dev, so that path holds
    // no regression — whatever breaks sub-session streaming is not in it.
    if (viewerUserIds.size === 0) return sent.size;
    for (const ws of this.browserSockets) {
      const userId = this.browserUserIds.get(ws);
      if (userId && viewerUserIds.has(userId)) send(ws, false);
    }
    return sent.size;
  }

  private isTimelineSummaryEvent(event: Record<string, unknown>): boolean {
    const type = typeof event.type === 'string' ? event.type : '';
    const payload = event.payload && typeof event.payload === 'object'
      ? event.payload as Record<string, unknown>
      : {};
    if (type === 'assistant.text') return payload.streaming !== true;
    // Provider adapters may use assistant.final/assistant.message for the
    // committed answer.  Summary/history projection must retain every
    // terminal assistant event, not just the canonical assistant.text name.
    if (type.startsWith('assistant.')) return payload.streaming !== true;
    if (type === 'user.message' || type === 'ask.question' || type === 'task_pair.event'
      || type === 'memory.context' || type === 'memory.compression' || type.startsWith('peer_audit.')
      || type.startsWith('delegation.') || type.startsWith('execution_clone.')) return true;
    return type === 'session.state' || type === 'agent.status' || type === 'usage.update'
      || type === 'tool.call' || type === 'tool.result';
  }

  private summarizeTimelineEvent(event: Record<string, unknown>): Record<string, unknown> {
    const type = typeof event.type === 'string' ? event.type : '';
    const payload = event.payload && typeof event.payload === 'object'
      ? event.payload as Record<string, unknown>
      : {};
    // Summary sockets need the latest state/status/usage values, not the
    // transport's often-large diagnostic/detail trees. Keep primitive fields
    // (state, status, model, token/cost counters, timestamps) and discard
    // nested payloads so background windows cannot receive megabytes of
    // repeated status metadata. Full-mode delivery remains byte-for-byte
    // unchanged. This is deliberately generic because providers add fields
    // over time; primitive values are the stable, renderable projection.
    if (type === 'session.state' || type === 'agent.status' || type === 'usage.update') {
      const compactPayload: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(payload)) {
        if (typeof value === 'string') compactPayload[key] = value.length > 256 ? `${value.slice(0, 256)}…` : value;
        else if (typeof value === 'number' || typeof value === 'boolean') compactPayload[key] = value;
      }
      if (type === 'session.state') {
        const rawGen = payload.activityGeneration;
        if (isPlainRecord(rawGen)
          && typeof rawGen.scope === 'string'
          && typeof rawGen.sessionName === 'string'
          && rawGen.sessionName.trim().length > 0
          && typeof rawGen.generation === 'number'
          && Number.isFinite(rawGen.generation)) {
          compactPayload.activityGeneration = {
            scope: rawGen.scope.length > 64 ? rawGen.scope.slice(0, 64) : rawGen.scope,
            sessionName: rawGen.sessionName.length > 256 ? rawGen.sessionName.slice(0, 256) : rawGen.sessionName,
            generation: rawGen.generation,
          };
        }
        if (Array.isArray(payload.clearInputs)) {
          const compactClearInputs: Array<Record<string, unknown>> = [];
          for (const entry of payload.clearInputs.slice(0, 16)) {
            if (!isPlainRecord(entry)) continue;
            const source = typeof entry.source === 'string' ? (entry.source.length > 128 ? entry.source.slice(0, 128) : entry.source) : undefined;
            const reason = typeof entry.reason === 'string' ? (entry.reason.length > 64 ? entry.reason.slice(0, 64) : entry.reason) : undefined;
            if (source === undefined && reason === undefined) continue;
            const compactEntry: Record<string, unknown> = {};
            if (source !== undefined) compactEntry.source = source;
            if (reason !== undefined) compactEntry.reason = reason;
            if (typeof entry.count === 'number' && Number.isFinite(entry.count)) compactEntry.count = entry.count;
            compactClearInputs.push(compactEntry);
          }
          compactPayload.clearInputs = compactClearInputs;
        }
      }
      return { ...event, summary: true, payload: compactPayload };
    }
    if (type !== 'tool.call' && type !== 'tool.result') return event;
    const previewFields = ['command', 'description', 'input', 'output', 'text', 'error', 'status'];
    const preview: Record<string, unknown> = {};
    for (const key of previewFields) {
      const value = payload[key];
      if (typeof value === 'string') preview[key] = value.length > 256 ? `${value.slice(0, 256)}…` : value;
      else if (typeof value === 'number' || typeof value === 'boolean') preview[key] = value;
    }
    const compactToolPayload: Record<string, unknown> = {
      name: payload.name ?? payload.toolName ?? 'tool',
      status: payload.status ?? type,
      preview,
    };
    for (const key of ['toolCallId', 'toolUseId', 'callId', 'id', 'terminalStatus', 'terminalReason']) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim()) {
        compactToolPayload[key] = value.length > 256 ? value.slice(0, 256) : value;
      }
    }
    if (isPlainRecord(payload.detail) && payload.detail.kind === 'sdkSubagent') {
      compactToolPayload.detail = { kind: 'sdkSubagent' };
    }
    return {
      ...event,
      summary: true,
      payload: compactToolPayload,
      detailAvailable: true,
    };
  }

  private suppressUnchangedTimelineValue(
    ws: WebSocket,
    sessionName: string,
    eventType: string,
    payload: Record<string, unknown>,
    precomputedFingerprint?: string,
  ): boolean {
    let fingerprints = this.timelineLatestValueFingerprints.get(ws);
    if (!fingerprints) {
      fingerprints = new Map();
      this.timelineLatestValueFingerprints.set(ws, fingerprints);
    }
    const key = `${sessionName}\u0000${eventType}`;
    const fingerprint = precomputedFingerprint ?? timelinePayloadFingerprint(payload);
    if (fingerprints.get(key) === fingerprint) return true;
    fingerprints.set(key, fingerprint);
    return false;
  }

  private clearTimelineLatestValueFingerprints(ws: WebSocket, sessionName?: string): void {
    if (!sessionName) {
      this.timelineLatestValueFingerprints.delete(ws);
      return;
    }
    const fingerprints = this.timelineLatestValueFingerprints.get(ws);
    if (!fingerprints) return;
    const prefix = `${sessionName}\u0000`;
    for (const key of fingerprints.keys()) {
      if (key.startsWith(prefix)) fingerprints.delete(key);
    }
    if (fingerprints.size === 0) this.timelineLatestValueFingerprints.delete(ws);
  }

  private deliverTimelineEventToSubscribers(
    sessionName: string,
    rawEvent: Record<string, unknown>,
    envelope: Record<string, unknown>,
  ): number {
    const eventType = typeof rawEvent.type === 'string' ? rawEvent.type : '';
    const payload = rawEvent.payload && typeof rawEvent.payload === 'object'
      ? rawEvent.payload as Record<string, unknown>
      : {};
    const sessionId = typeof rawEvent.sessionId === 'string' ? rawEvent.sessionId : sessionName;
    const epoch = typeof rawEvent.epoch === 'number' ? rawEvent.epoch : 0;
    const seq = typeof rawEvent.seq === 'number' ? rawEvent.seq : 0;
    const terminalSessionState = eventType === 'session.state'
      && TIMELINE_TERMINAL_SESSION_STATES.includes(String(payload.state) as (typeof TIMELINE_TERMINAL_SESSION_STATES)[number]);
    const visibleSessionState = eventType === 'session.state' && isVisibleSessionStatePayload(payload);
    const terminalUsage = eventType === 'usage.update' && payload.streaming === false;
    const latestValueEvent = eventType === 'session.state' || eventType === 'agent.status' || eventType === 'usage.update';
    // Terminal and user-visible states are authoritative transition boundaries.
    // Never suppress or coalesce them in summary mode so transient follow-up
    // idle/running frames cannot overwrite visible feedback like "Stop requested".
    const suppressCandidate = latestValueEvent && !terminalSessionState && !visibleSessionState && !terminalUsage;
    const finalPriorityBase: TimelineQueuePriority = eventType === 'assistant.text' && payload.streaming !== true
      ? 'final'
      : terminalSessionState || terminalUsage ? 'final' : 'durable';

    let singleWs: WebSocket | null = null;
    let multiSockets: Set<WebSocket> | null = null;
    const addSocket = (ws: WebSocket) => {
      if (multiSockets) {
        multiSockets.add(ws);
      } else if (singleWs === null || singleWs === ws) {
        singleWs = ws;
      } else {
        multiSockets = new Set([singleWs, ws]);
        singleWs = null;
      }
    };
    for (const [ws, subscriptions] of this.timelineSubscriptions) {
      if (!subscriptions.has(sessionName)) continue;
      addSocket(ws);
    }
    for (const [ws, subscriptions] of this.browserSubscriptions) {
      if (this.timelineProtocolSockets.has(ws) || !subscriptions.has(sessionName)) continue;
      addSocket(ws);
    }
    for (const [ws, subscriptions] of this.transportSubscriptions) {
      if (this.timelineProtocolSockets.has(ws) || !subscriptions.has(sessionName)) continue;
      addSocket(ws);
    }
    if (singleWs === null && !multiSockets) return 0;

    const hasShares = this.browserShareStates.size > 0;
    let summaryAllowed: boolean | undefined;
    let latestFingerprint: string | undefined;
    let fullEnvelope: Record<string, unknown> | undefined;
    let fullJson: string | undefined;
    let fullByteLength: number | undefined;
    let summaryEnvelope: Record<string, unknown> | undefined;
    let summaryJson: string | undefined;
    let summaryByteLength: number | undefined;
    let recipients = 0;

    const socketList: Iterable<WebSocket> = multiSockets ?? [singleWs!];
    for (const ws of socketList) {
      const mode = this.timelineSubscriptions.get(ws)?.get(sessionName);
      if (this.timelineProtocolSockets.has(ws) && !mode) continue;
      const summaryMode = mode === TIMELINE_SUBSCRIPTION_MODES.SUMMARY;
      if (summaryMode) {
        summaryAllowed ??= this.isTimelineSummaryEvent(rawEvent);
        if (!summaryAllowed) continue;
      }

      const shareState = hasShares ? this.browserShareStates.get(ws) : undefined;
      let outgoing: string;
      let outgoingByteLength: number;

      if (!shareState) {
        if (summaryMode && suppressCandidate) {
          latestFingerprint ??= timelinePayloadFingerprint(payload);
          if (this.suppressUnchangedTimelineValue(ws, sessionName, eventType, payload, latestFingerprint)) continue;
        }
        if (summaryMode) {
          summaryEnvelope ??= { ...envelope, event: this.summarizeTimelineEvent(rawEvent) };
          if (summaryJson === undefined) {
            summaryJson = JSON.stringify(summaryEnvelope);
            summaryByteLength = Buffer.byteLength(summaryJson, 'utf8');
          }
          outgoing = summaryJson;
          outgoingByteLength = summaryByteLength!;
        } else {
          fullEnvelope ??= envelope.event === rawEvent ? envelope : { ...envelope, event: rawEvent };
          if (fullJson === undefined) {
            fullJson = JSON.stringify(fullEnvelope);
            fullByteLength = Buffer.byteLength(fullJson, 'utf8');
          }
          outgoing = fullJson;
          outgoingByteLength = fullByteLength!;
        }
      } else {
        const baseEnvelope = summaryMode
          ? (summaryEnvelope ??= { ...envelope, event: this.summarizeTimelineEvent(rawEvent) })
          : (fullEnvelope ??= envelope.event === rawEvent ? envelope : { ...envelope, event: rawEvent });
        const filtered = filterShareDaemonMessage(baseEnvelope, shareState);
        if (!filtered) continue;
        if (summaryMode && suppressCandidate) {
          latestFingerprint ??= timelinePayloadFingerprint(payload);
          if (this.suppressUnchangedTimelineValue(ws, sessionName, eventType, payload, latestFingerprint)) continue;
        }
        if (filtered === baseEnvelope) {
          if (summaryMode) {
            if (summaryJson === undefined) {
              summaryJson = JSON.stringify(baseEnvelope);
              summaryByteLength = Buffer.byteLength(summaryJson, 'utf8');
            }
            outgoing = summaryJson;
            outgoingByteLength = summaryByteLength!;
          } else {
            if (fullJson === undefined) {
              fullJson = JSON.stringify(baseEnvelope);
              fullByteLength = Buffer.byteLength(fullJson, 'utf8');
            }
            outgoing = fullJson;
            outgoingByteLength = fullByteLength!;
          }
        } else {
          outgoing = JSON.stringify(filtered);
          outgoingByteLength = Buffer.byteLength(outgoing, 'utf8');
        }
      }

      const coalescible = summaryMode && suppressCandidate;
      const priority: TimelineQueuePriority = coalescible ? 'coalescible' : finalPriorityBase;
      const item: TimelineQueueEvent = {
        data: outgoing,
        byteLength: outgoingByteLength,
        sessionId,
        epoch,
        seq,
        priority,
        ...(coalescible ? { coalesceKey: `${sessionId}\0${eventType}` } : {}),
      };
      // Latest-value signals are coalesced only for summary sockets. Full
      // (visible) sockets remain fully live; text and status frames retain
      // their provider cadence while terminal state is always authoritative.
      let queue = this.timelineQueues.get(ws);
      if (!queue) {
        queue = new TimelineOutboundQueue();
        this.timelineQueues.set(ws, queue);
      }
      incrementCounter(TIMELINE_DELIVERY_METRICS.SERVER_SOCKET_RECIPIENT, { mode: mode ?? 'legacy', eventType });
      addCounter(TIMELINE_DELIVERY_METRICS.SERVER_SOCKET_BYTES, outgoingByteLength, { mode: mode ?? 'legacy', eventType });
      if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > TIMELINE_SOCKET_BUFFERED_HIGH_WATER) {
        addCounter(TIMELINE_DELIVERY_METRICS.SERVER_SOCKET_BUFFERED, ws.bufferedAmount, { mode: mode ?? 'legacy' });
      }
      queue.enqueue(ws, item, (dropped) => {
        incrementCounter(TIMELINE_DELIVERY_METRICS.SERVER_SOCKET_GAP, { mode: mode ?? 'legacy', eventType });
        incrementCounter('ws_bridge_timeline_socket_gap', { reason: dropped.priority });
        const gap = {
          type: TIMELINE_MESSAGES.SEQ_GAP,
          sessionId: dropped.sessionId,
          epoch: dropped.epoch,
          fromSeq: dropped.gapFromSeq ?? dropped.seq,
          toSeq: dropped.gapToSeq ?? dropped.seq,
          reason: 'backpressure',
          backfill: true,
        };
        safeSend(ws, JSON.stringify(gap));
      }, () => {
        incrementCounter(TIMELINE_DELIVERY_METRICS.SERVER_SOCKET_COALESCED, { mode: mode ?? 'legacy', eventType });
      }, {
        coalesceWindowMs: coalescible
          ? mode === TIMELINE_SUBSCRIPTION_MODES.SUMMARY
            ? TIMELINE_SUMMARY_LATEST_VALUE_COALESCE_WINDOW_MS
            : TIMELINE_FULL_LATEST_VALUE_COALESCE_WINDOW_MS
          : undefined,
        flushCoalesced: !coalescible,
      });
      recipients += 1;
    }
    return recipients;
  }

  /**
   * Observe the fan-out result for a live timeline event.
   *
   * With zero subscribers both loops in `sendJsonToSessionSubscribers` simply never
   * execute a body: the event is discarded with no queue, no replay and — until now
   * — no trace. That is the normal state of a BACKGROUNDED app, which is exactly why
   * "the push notification arrived but the chat was empty" was so reproducible. The
   * browser now heals this with a no-lower-bound backfill on activation, so without
   * a counter a rising drop rate would be permanently masked by recovery.
   *
   * Takes the already-parsed event and the recipient count the fan-out returned:
   * this runs for every event of every session, so it must not re-parse the
   * serialized copy. Only content-bearing events are counted; status/usage chatter
   * fires about once a second during a turn and would drown the signal.
   */
  private recordTimelineFanout(sessionName: string, event: unknown, recipientCount: number): void {
    const eventType = countableTimelineEventType(event);
    if (!eventType) return;
    if (recipientCount > 0) {
      incrementCounter(TIMELINE_DELIVERY_METRICS.SERVER_DELIVERED, { eventType });
      return;
    }
    incrementCounter(TIMELINE_DELIVERY_METRICS.SERVER_NO_SUBSCRIBER_DROPPED, { eventType });
    this.timelineNoSubscriberDrops += 1;
    const now = Date.now();
    if (now - this.lastTimelineNoSubscriberLogAt < TIMELINE_NO_SUBSCRIBER_LOG_THROTTLE_MS) return;
    this.lastTimelineNoSubscriberLogAt = now;
    logger.warn({
      serverId: this.serverId,
      sessionName,
      eventType,
      droppedTotal: this.timelineNoSubscriberDrops,
    }, 'Timeline event discarded: no subscribed viewer (client must heal via backfill)');
  }

  /** Total content-bearing timeline events discarded for lack of a subscriber. */
  get timelineNoSubscriberDropCount(): number {
    return this.timelineNoSubscriberDrops;
  }

  private sendToRawSessionSubscribers(sessionName: string, data: string | Buffer): void {
    for (const [ws, sessions] of this.browserSubscriptions) {
      if (sessions.get(sessionName) !== true) continue;
      // Terminal PTY streaming is an independent data plane from timeline
      // subscriptions. A browser commonly keeps its timeline in summary mode
      // while the terminal is visible; that must not suppress raw PTY bytes.
      if (!this.canShareSocketReceiveSession(ws, sessionName, data)) continue;
      const queue = this.getOrCreateQueue(sessionName, ws);
      queue.send(ws, data, () => this.handleQueueOverflow(sessionName, ws), () => this.handleQueueResume(sessionName, ws));
    }
  }

  private sendToTransportSubscribers(sessionId: string, data: string): void {
    const filterForSocket = this.createShareFilter(data);
    for (const [ws, sessions] of this.transportSubscriptions) {
      if (!sessions.has(sessionId)) continue;
      const outgoing = filterForSocket(ws);
      if (!outgoing) continue;
      safeSend(ws, outgoing);
    }
  }

  private canShareSocketReceiveSession(ws: WebSocket, sessionName: string, data: string | Buffer): boolean {
    const state = this.browserShareStates.get(ws);
    if (!state) return true;
    if (!shareStateCoversSession(state, sessionName)) return false;
    if (typeof data !== 'string') return true;
    const msg = this.tryParseJsonRecord(data);
    return !!this.filterShareOutgoingJson(ws, msg, data);
  }

  /**
   * The slow browser socket is writable again after dropped frames: send it one
   * more `terminal.stream_reset` so it asks for a snapshot NOW. The reset sent
   * when the drop began made it ask while the socket was still full, so that
   * snapshot (a `terminal.diff` through the same queue) was dropped like
   * everything else, and the browser - discarding every byte until a snapshot
   * arrives - stayed on its stale picture with no further signal ever sent.
   */
  private handleQueueResume(sessionName: string, ws: WebSocket): void {
    safeSend(ws, JSON.stringify({
      type: TERMINAL_CONTROL.STREAM_RESET,
      session: sessionName,
      reason: TERMINAL_STREAM_RESET_REASON.BACKPRESSURE_RESUME,
    }));
  }

  private handleQueueOverflow(sessionName: string, ws: WebSocket): void {
    // One reset per overflow EPISODE, not per dropped frame. Every reset makes
    // the client ask for a fresh full-frame snapshot, which is exactly the work
    // that overflowed the socket in the first place — notifying per frame turns
    // congestion into a feedback loop.
    const queue = this.terminalQueues.get(sessionName)?.get(ws);
    if (queue && !queue.takeOverflowNotice()) return;

    const resetMsg = JSON.stringify({
      type: TERMINAL_CONTROL.STREAM_RESET,
      session: sessionName,
      reason: TERMINAL_STREAM_RESET_REASON.BACKPRESSURE,
    });

    const sent = safeSend(ws, resetMsg, (err) => {
      if (err) {
        // Browser actually disconnected (socket CLOSING/CLOSED). Real cleanup
        // — drop the subscription and force close.
        this.removeBrowserSessionSubscription(ws, sessionName);
        try { ws.close(1011, 'backpressure_notify_failed'); } catch { /* ignore */ }
      }
    });

    if (!sent) {
      logger.warn({ serverId: this.serverId, sessionName }, 'Backpressure reset failed to send — socket closed');
      return;
    }

    // Reset the per-(session, ws) queue to a fresh accounting state instead
    // of unsubscribing. Prior behavior unsubscribed on every overflow which
    // created a churn cycle on heavy shell output:
    //   heavy stdout → 1MB queue → overflow → server unsubscribes → daemon
    //   stops pipe-pane → client receives stream_reset → client retries
    //   subscribe → daemon restarts pipe → flood begins again → overflow.
    // Each cycle the client's `resetState` count climbs; once it crosses
    // the cooldown threshold the terminal sits frozen for 5s, and if the
    // session keeps producing output the cooldown re-engages indefinitely
    // — which is exactly the "shell terminal 断流, 刷新才能恢复" symptom.
    //
    // By keeping the subscription alive we let the client treat the reset
    // as a discontinuity (request a snapshot, redraw) without forcing a
    // full re-subscribe roundtrip. The fresh queue gives us a clean budget
    // for subsequent sends; orphaned in-flight callbacks from the old
    // queue still decrement only their own (now-unreachable) counter.
    // Deliberately NOT `sessionQueues.set(ws, new TerminalForwardQueue())`.
    //
    // Replacing the queue handed out a fresh 4MB budget while the previous
    // ~4MB was still sitting unacknowledged in the socket/kernel: the orphaned
    // callbacks only decremented a counter nobody could read any more. Repeated
    // overflows could therefore keep buying new budget, so the real in-flight
    // backlog for one socket was unbounded — the opposite of backpressure. The
    // queue now stays put, keeps its counter, and resumes on its own once
    // in-flight bytes drain below the low-water mark.
  }

  private getOrCreateQueue(sessionName: string, ws: WebSocket): TerminalForwardQueue {
    let sessionQueues = this.terminalQueues.get(sessionName);
    if (!sessionQueues) {
      sessionQueues = new Map();
      this.terminalQueues.set(sessionName, sessionQueues);
    }
    let queue = sessionQueues.get(ws);
    if (!queue) {
      queue = new TerminalForwardQueue();
      sessionQueues.set(ws, queue);
    }
    return queue;
  }

  /**
   * Add or update a browser subscription for sessionName.
   * totalRefs/rawRefs are derived from live browser sockets.
   * rawMsg is the original JSON string to forward on the first 0→1 transition.
   */
  private addBrowserSessionSubscription(ws: WebSocket, sessionName: string, raw: boolean, rawMsg: string, revision: number): void {
    if (!this.isCurrentTerminalSubscriptionRevision(ws, sessionName, revision)) return;

    const subs = this.browserSubscriptions.get(ws);
    if (!subs) return;

    const existing = subs.get(sessionName);
    if (existing === raw) return;

    const refs = this.getOrCreateSessionRefs(sessionName);
    const effectiveRawBefore = refs.rawRefs > 0;

    if (existing === undefined) {
      subs.set(sessionName, raw);
      refs.totalRefs += 1;
      if (raw) refs.rawRefs += 1;
      this.daemonSessionRefs.set(sessionName, refs);

      if (refs.totalRefs === 1) {
        // First browser subscriber — tell daemon to start streaming
        this.sendToDaemon(rawMsg);
      } else if (effectiveRawBefore !== (refs.rawRefs > 0)) {
        this.sendToDaemon(JSON.stringify({ type: 'terminal.subscribe', session: sessionName, raw: refs.rawRefs > 0 }));
      }
      return;
    }

    subs.set(sessionName, raw);
    if (existing) refs.rawRefs = Math.max(0, refs.rawRefs - 1);
    if (raw) refs.rawRefs += 1;
    this.daemonSessionRefs.set(sessionName, refs);
    if (effectiveRawBefore !== (refs.rawRefs > 0)) {
      this.sendToDaemon(JSON.stringify({ type: 'terminal.subscribe', session: sessionName, raw: refs.rawRefs > 0 }));
    }
  }

  private getOrCreateSessionRefs(sessionName: string): { totalRefs: number; rawRefs: number } {
    const existing = this.daemonSessionRefs.get(sessionName);
    if (existing) return existing;
    const refs = { totalRefs: 0, rawRefs: 0 };
    this.daemonSessionRefs.set(sessionName, refs);
    return refs;
  }

  /**
   * Remove a browser subscription for sessionName.
   * Forwards terminal.unsubscribe to daemon only on 1→0 transition.
   */
  private removeBrowserSessionSubscription(ws: WebSocket, sessionName: string): void {
    this.bumpTerminalSubscriptionRevision(ws, sessionName);

    const subs = this.browserSubscriptions.get(ws);
    if (!subs?.has(sessionName)) return; // not subscribed
    const wasRaw = subs.get(sessionName) === true;
    subs.delete(sessionName);

    this.terminalQueues.get(sessionName)?.delete(ws);
    if (this.terminalQueues.get(sessionName)?.size === 0) {
      this.terminalQueues.delete(sessionName);
    }

    const refs = this.daemonSessionRefs.get(sessionName);
    if (!refs) return;

    refs.totalRefs = Math.max(0, refs.totalRefs - 1);
    if (wasRaw) refs.rawRefs = Math.max(0, refs.rawRefs - 1);

    if (refs.totalRefs === 0) {
      this.daemonSessionRefs.delete(sessionName);
      // Last browser unsubscribed — tell daemon to stop streaming
      this.sendToDaemon(JSON.stringify({ type: 'terminal.unsubscribe', session: sessionName }));
    } else {
      this.daemonSessionRefs.set(sessionName, refs);
      if (wasRaw && refs.rawRefs === 0) {
        this.sendToDaemon(JSON.stringify({ type: 'terminal.subscribe', session: sessionName, raw: false }));
      }
    }
  }

  private bumpTerminalSubscriptionRevision(ws: WebSocket, sessionName: string): number {
    let sessions = this.terminalSubscriptionRevisions.get(ws);
    if (!sessions) {
      sessions = new Map();
      this.terminalSubscriptionRevisions.set(ws, sessions);
    }
    const next = (sessions.get(sessionName) ?? 0) + 1;
    sessions.set(sessionName, next);
    return next;
  }

  private isCurrentTerminalSubscriptionRevision(ws: WebSocket, sessionName: string, revision: number): boolean {
    return this.terminalSubscriptionRevisions.get(ws)?.get(sessionName) === revision;
  }

  private bumpTransportSubscriptionRevision(ws: WebSocket, sessionId: string): number {
    let sessions = this.transportSubscriptionRevisions.get(ws);
    if (!sessions) {
      sessions = new Map();
      this.transportSubscriptionRevisions.set(ws, sessions);
    }
    const next = (sessions.get(sessionId) ?? 0) + 1;
    sessions.set(sessionId, next);
    return next;
  }

  private isCurrentTransportSubscriptionRevision(ws: WebSocket, sessionId: string, revision: number): boolean {
    return this.transportSubscriptionRevisions.get(ws)?.get(sessionId) === revision;
  }

  private trackBrowserConsoleSubscription(ws: WebSocket, msg: Record<string, unknown>): void {
    const subscriptionId = msg.subscriptionId;
    const scope = msg.scope as { projectName?: unknown; coordinatorSessionName?: unknown } | undefined;
    if (typeof subscriptionId !== 'string' || !subscriptionId
      || typeof scope?.projectName !== 'string' || typeof scope.coordinatorSessionName !== 'string') return;
    let entries = this.consoleSubscriptions.get(ws);
    if (msg.type === SUPERVISION_TASK_CONSOLE_MSG.UNSUBSCRIBE) {
      if (!entries) return;
      for (const [key, entry] of entries) if (entry.subscriptionId === subscriptionId) entries.delete(key);
      if (entries.size === 0) this.consoleSubscriptions.delete(ws);
      return;
    }
    if (!entries) { entries = new Map(); this.consoleSubscriptions.set(ws, entries); }
    const viewer = typeof msg.clientId === 'string' && msg.clientId ? msg.clientId : subscriptionId;
    const key = JSON.stringify([viewer, scope.projectName, scope.coordinatorSessionName]);
    entries.delete(key);
    entries.set(key, { subscriptionId, projectName: scope.projectName, coordinatorSessionName: scope.coordinatorSessionName });
    // A socket cannot legitimately hold many; bound what a hostile one can make us keep.
    while (entries.size > 32) entries.delete(entries.keys().next().value as string);
  }

  /** The socket is gone: release the daemon-side subscriptions it opened (no-op for ones already replaced). */
  private releaseBrowserConsoleSubscriptions(ws: WebSocket): void {
    const entries = this.consoleSubscriptions.get(ws);
    this.consoleSubscriptions.delete(ws);
    if (!entries) return;
    for (const entry of entries.values()) {
      try {
        this.sendToDaemon(JSON.stringify({
          type: SUPERVISION_TASK_CONSOLE_MSG.UNSUBSCRIBE,
          subscriptionId: entry.subscriptionId,
          scope: { projectName: entry.projectName, coordinatorSessionName: entry.coordinatorSessionName },
        }));
      } catch { /* the daemon link is down: its subscriptions died with it */ }
    }
  }

  private scheduleLiveActivityBackgroundHandoff(userId: string): void {
    WsBridge.ensureLiveActivityBridgeProvider();
    let targetDb: Database | null = null;
    let targetEnv: Env | null = null;
    for (const bridge of WsBridge.instances.values()) {
      if (bridge.disposed || !bridge.authenticated) continue;
      if (bridge.daemonOwnerUserId === userId && bridge.db && bridge.pushEnv) {
        targetDb = bridge.db;
        targetEnv = bridge.pushEnv;
        break;
      }
    }
    if (!targetDb || !targetEnv) {
      if (!this.disposed && this.db && this.pushEnv) {
        targetDb = this.db;
        targetEnv = this.pushEnv;
      }
    }
    if (!targetDb || !targetEnv) return;
    scheduleLiveActivityStateUpdate(targetDb, targetEnv, userId, { reason: 'handoff' });
  }

  private cleanupBrowserSocket(ws: WebSocket): void {
    const wasMobile = this.mobileSockets.has(ws);
    const socketUserId = this.browserUserIds.get(ws);
    this.releaseBrowserConsoleSubscriptions(ws);
    this.browserSockets.delete(ws);
    this.mobileSockets.delete(ws);
    this.browserUserIds.delete(ws);
    if (wasMobile && socketUserId && !this.disposed && !WsBridge.hasActiveMobileSocketForUser(socketUserId)) {
      this.scheduleLiveActivityBackgroundHandoff(socketUserId);
    }
    this.browserSessionEpochs.delete(ws);
    this.browserCompanionProvenance.delete(ws);
    this.controlledTargetBrowserSockets.delete(ws);
    this.standardGroupBrowserSockets.delete(ws);
    this.controlledBrowserReads.remove(ws);
    this.browserShareStates.delete(ws);
    this.syncShareSweepRegistration();
    const sessions = this.browserSubscriptions.get(ws);
    if (sessions) {
      for (const sessionName of [...sessions.keys()]) {
        // Use removeBrowserSessionSubscription to correctly handle ref counting + daemon notify
        this.removeBrowserSessionSubscription(ws, sessionName);
      }
    }
    this.browserSubscriptions.delete(ws);
    this.terminalSubscriptionRevisions.delete(ws);
    this.pendingTerminalSubscribes.delete(ws);
    this.transportSubscriptionRevisions.delete(ws);
    this.transportSubscriptions.delete(ws);
    this.timelineSubscriptions.delete(ws);
    this.timelineProtocolSockets.delete(ws);
    this.clearTimelineLatestValueFingerprints(ws);
    this.cancelTimelineDataPlaneForSocket(ws);
    this.timelineQueues.get(ws)?.dispose();
    this.timelineQueues.delete(ws);
    this.clearPendingFsRoutesForSocket(ws);
    for (const [requestId, pending] of this.pendingRepoRequests) {
      if (pending.socket !== ws) continue;
      clearTimeout(pending.timer);
      this.pendingRepoRequests.delete(requestId);
    }
    for (const [requestId, pending] of this.pendingTerminalReplayRequests) {
      if (pending.socket !== ws) continue;
      clearTimeout(pending.timer);
      this.pendingTerminalReplayRequests.delete(requestId);
    }
    this.peerAuditRouter.dropSocket(ws);
    this.commandAckOrigins.dropSocket(ws);
    this.directFileTransferRouter.dropSocket(ws);
    this.remoteDesktopRouter.dropSocket(ws);
    this.machineTerminalRouter.dropSocket(ws);
    // Clean up pending timeline requests for this socket
    for (const [reqId, pending] of [...this.pendingTimelineRequests]) {
      if (pending.socket === ws) {
        const cancelId = this.leaveTimelineRequestGroupMember(reqId);
        if (cancelId) this.cancelDaemonTimelineRequest(cancelId);
      }
    }
    for (const [reqId, pending] of this.pendingMemoryManagementRequests) {
      if (pending.socket === ws) {
        clearTimeout(pending.timer);
        this.pendingMemoryManagementRequests.delete(reqId);
      }
    }
    for (const [reqId, pending] of this.pendingP2pWorkflowRequests) {
      if (pending.socket === ws) {
        clearTimeout(pending.timer);
        this.pendingP2pWorkflowRequests.delete(reqId);
      }
    }
    for (const [key, pending] of this.pendingAgyBankedResetsRequests) {
      if (pending.socket === ws) {
        clearTimeout(pending.timer);
        this.pendingAgyBankedResetsRequests.delete(key);
      }
    }
  }

  private agyBankedResetsRouteKey(responseType: string, requestId: string): string {
    return `${responseType}\u0000${requestId}`;
  }

  private rejectAllPendingAgyBankedResetsRequests(errorCode: string): void {
    for (const [key, pending] of this.pendingAgyBankedResetsRequests) {
      clearTimeout(pending.timer);
      this.pendingAgyBankedResetsRequests.delete(key);
      if (pending.socket.readyState === WebSocket.OPEN) {
        safeSend(pending.socket, JSON.stringify({
          type: pending.responseType,
          requestId: pending.requestId,
          ok: false,
          error: errorCode,
        }));
      }
    }
  }

  private handleAgyBankedResetsBrowserMessage(
    ws: WebSocket,
    userId: string,
    msg: Record<string, unknown>,
  ): void {
    const reqType = typeof msg.type === 'string' ? msg.type : '';
    const responseType = reqType === AGY_BANKED_RESETS_MSG.LIST
      ? AGY_BANKED_RESETS_MSG.LIST_RESPONSE
      : reqType === AGY_BANKED_RESETS_MSG.CONSUME
        ? AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE
        : null;

    const sendUnicastReject = (error: string): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (responseType) {
        safeSend(ws, JSON.stringify({
          type: responseType,
          requestId: typeof msg.requestId === 'string' ? msg.requestId : '',
          ok: false,
          error,
        }));
      } else {
        safeSend(ws, JSON.stringify({
          type: 'error',
          code: error,
          originalType: reqType,
        }));
      }
    };

    const explicitNonOwner = this.browserShareStates.has(ws)
      || this.standardGroupBrowserSockets.has(ws)
      || this.controlledTargetBrowserSockets.has(ws)
      || this.daemonNodeRole === NODE_ROLE.CONTROLLED
      || (typeof userId !== 'string' || !userId)
      || Boolean(this.daemonOwnerUserId && userId !== this.daemonOwnerUserId);
    if (explicitNonOwner) {
      incrementCounter('agy_resets.bridge.unauthorized_drop', { type: reqType });
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.UNAUTHORIZED);
      return;
    }

    if (!this.authenticated || !this.daemonWs || this.daemonWs.readyState !== WebSocket.OPEN || !this.daemonOwnerUserId || userId !== this.daemonOwnerUserId) {
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.OFFLINE);
      return;
    }

    if (!responseType) {
      // SET_OPT_IN: owner-only, never buffered when offline, strict boolean check.
      if (typeof msg.enabled !== 'boolean') {
        sendUnicastReject(AGY_BANKED_RESETS_ERROR.INVALID_PARAMS);
        return;
      }
      try {
        this.daemonWs.send(JSON.stringify({ ...msg, type: AGY_BANKED_RESETS_DAEMON_MSG.SET_OPT_IN }));
      } catch {
        sendUnicastReject(AGY_BANKED_RESETS_ERROR.OFFLINE);
      }
      return;
    }

    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    if (!requestId || requestId.length > 256) {
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.INVALID_PARAMS);
      return;
    }

    const key = this.agyBankedResetsRouteKey(responseType, requestId);
    if (this.pendingAgyBankedResetsRequests.has(key)) {
      incrementCounter('agy_resets.bridge.duplicate_route_drop', { type: reqType });
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.INVALID_PARAMS);
      return;
    }
    if (this.pendingAgyBankedResetsRequests.size >= 1024) {
      incrementCounter('agy_resets.bridge.global_cap_drop', { type: reqType });
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.REQUEST_FAILED);
      return;
    }
    let perSocket = 0;
    for (const pending of this.pendingAgyBankedResetsRequests.values()) {
      if (pending.socket === ws) perSocket += 1;
    }
    if (perSocket >= 32) {
      incrementCounter('agy_resets.bridge.per_socket_cap_drop', { type: reqType });
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.REQUEST_FAILED);
      return;
    }

    const daemonGeneration = this.daemonGeneration;
    const timer = setTimeout(() => {
      const current = this.pendingAgyBankedResetsRequests.get(key);
      if (current && current.daemonGeneration === daemonGeneration) {
        this.pendingAgyBankedResetsRequests.delete(key);
        incrementCounter('agy_resets.bridge.route_expired', { type: responseType });
      }
    }, AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS);
    timer.unref?.();

    this.pendingAgyBankedResetsRequests.set(key, {
      socket: ws,
      responseType,
      requestId,
      daemonGeneration,
      timer,
    });

    const daemonType = reqType === AGY_BANKED_RESETS_MSG.LIST
      ? AGY_BANKED_RESETS_DAEMON_MSG.LIST
      : AGY_BANKED_RESETS_DAEMON_MSG.CONSUME;
    try {
      this.daemonWs.send(JSON.stringify({ ...msg, type: daemonType }));
    } catch {
      const pending = this.pendingAgyBankedResetsRequests.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAgyBankedResetsRequests.delete(key);
      }
      sendUnicastReject(AGY_BANKED_RESETS_ERROR.OFFLINE);
    }
  }

  private handleAgyBankedResetsDaemonResponse(msg: Record<string, unknown>): void {
    const responseType = typeof msg.type === 'string' ? msg.type : '';
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    if (!responseType || !requestId) {
      incrementCounter('agy_resets.bridge.unrouted_response', { type: responseType, reason: 'missing_request_id' });
      return;
    }
    const key = this.agyBankedResetsRouteKey(responseType, requestId);
    const pending = this.pendingAgyBankedResetsRequests.get(key);
    if (!pending) {
      incrementCounter('agy_resets.bridge.unrouted_response', { type: responseType, reason: 'no_route' });
      return;
    }
    clearTimeout(pending.timer);
    this.pendingAgyBankedResetsRequests.delete(key);
    if (pending.daemonGeneration !== this.daemonGeneration) {
      incrementCounter('agy_resets.bridge.unrouted_response', { type: responseType, reason: 'generation_mismatch' });
      return;
    }
    if (pending.socket.readyState === WebSocket.OPEN) {
      safeSend(pending.socket, JSON.stringify(msg));
    }
  }

  private invalidateSessionOwnershipCache(sessionName?: string): void {
    this.sessionOwnershipEpoch += 1;
    if (sessionName !== undefined) {
      this.verifiedMainSessionOwnership.delete(sessionName);
      return;
    }
    this.verifiedMainSessionOwnership.clear();
  }

  private pruneSessionOwnershipCacheToActive(activeSessions: ReadonlyMap<string, unknown>): void {
    this.sessionOwnershipEpoch += 1;
    for (const cachedSession of this.verifiedMainSessionOwnership.keys()) {
      if (!activeSessions.has(cachedSession)) {
        this.verifiedMainSessionOwnership.delete(cachedSession);
      }
    }
  }

  private cacheVerifiedMainSessionOwnership(sessionName: string, expectedEpoch: number): void {
    if (sessionName.startsWith('deck_sub_')) return;
    if (this.disposed || expectedEpoch !== this.sessionOwnershipEpoch) return;
    this.verifiedMainSessionOwnership.delete(sessionName);
    this.verifiedMainSessionOwnership.set(sessionName, Date.now());
    while (this.verifiedMainSessionOwnership.size > SESSION_OWNERSHIP_CACHE_MAX_ENTRIES) {
      const oldestKey = this.verifiedMainSessionOwnership.keys().next().value;
      if (oldestKey === undefined) break;
      this.verifiedMainSessionOwnership.delete(oldestKey);
    }
  }

  /**
   * Verify that a session name belongs to this server.
   * Checks both regular sessions and sub-sessions.
   */
  private async verifySessionOwnership(sessionName: string, attempt = 0): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.db) return true; // no db = dev/test mode, allow all
    if (this.activeSubSessions.has(sessionName)) return true;
    if (this.authenticated && this.incognitoSessions.has(sessionName)) return true;
    if (this.authenticated
      && this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      && this.activeMainSessions.has(sessionName)) {
      return true;
    }
    const cachedAt = this.verifiedMainSessionOwnership.get(sessionName);
    if (cachedAt !== undefined) {
      if ((Date.now() - cachedAt) < SESSION_OWNERSHIP_CACHE_TTL_MS) {
        this.verifiedMainSessionOwnership.delete(sessionName);
        this.verifiedMainSessionOwnership.set(sessionName, cachedAt);
        return true;
      }
      this.verifiedMainSessionOwnership.delete(sessionName);
    }
    const observedEpoch = this.sessionOwnershipEpoch;
    try {
      // Check regular sessions
      const row = await this.db.queryOne<Record<string, unknown>>(
        'SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
        [this.serverId, sessionName],
      );
      if (this.disposed) return false;
      if (observedEpoch !== this.sessionOwnershipEpoch) {
        return attempt === 0 ? this.verifySessionOwnership(sessionName, 1) : false;
      }
      if (row) {
        this.cacheVerifiedMainSessionOwnership(sessionName, observedEpoch);
        return true;
      }

      // Check sub-sessions: name is deck_sub_{id}
      const subMatch = sessionName.match(/^deck_sub_(.+)$/);
      if (subMatch) {
        const subId = subMatch[1];
        const subRow = await this.db.queryOne<Record<string, unknown>>(
          'SELECT 1 FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
          [this.serverId, subId],
        );
        if (this.disposed) return false;
        if (observedEpoch !== this.sessionOwnershipEpoch) {
          return attempt === 0 ? this.verifySessionOwnership(sessionName, 1) : false;
        }
        if (subRow) return true;
      }

      return false;
    } catch (err) {
      logger.warn({ serverId: this.serverId, sessionName, err }, 'verifySessionOwnership: db error — denying');
      return false; // fail-closed: deny on transient DB errors to prevent unauthorized access
    }
  }

  private async verifySessionOwnershipWithSubSessionRetry(sessionName: string): Promise<boolean> {
    if (await this.verifySessionOwnership(sessionName)) return true;
    if (!rawSubSessionIdFromDisplayName(sessionName)) return false;

    for (const delayMs of SUBSESSION_OWNERSHIP_RETRY_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (await this.verifySessionOwnership(sessionName)) return true;
    }
    return false;
  }

  private async verifyRepoCheckoutAuthorization(ws: WebSocket, msg: Record<string, unknown>): Promise<boolean> {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
    const projectDir = typeof msg.projectDir === 'string' ? msg.projectDir : '';
    const sendRepoError = (error: 'invalid_params' | 'unauthorized') => {
      safeSend(ws, JSON.stringify({
        type: REPO_MSG.ERROR,
        ...(requestId ? { requestId } : {}),
        ...(projectDir ? { projectDir } : {}),
        error,
      }));
    };

    if (!requestId || !sessionId || !projectDir || typeof msg.branch !== 'string') {
      sendRepoError('invalid_params');
      return false;
    }

    // Share-scoped commands have already passed the live participant + covered
    // session policy immediately above this handler. Tab shares may address only the
    // daemon-owned virtual session root; accepting a host path here would turn
    // repository checkout into a path-selection capability. Whole-server shares cover
    // all sessions and projects on that server.
    const shareState = this.browserShareStates.get(ws);
    if (shareState) {
      if (shareState.target.kind !== 'server' && projectDir !== FS_SESSION_ROOT_PATH) {
        sendRepoError('unauthorized');
        return false;
      }
      return true;
    }

    if (!this.db) return true;

    const userId = this.browserUserIds.get(ws)?.trim();
    if (!userId) {
      sendRepoError('unauthorized');
      return false;
    }

    try {
      const sessionRow = await this.db.queryOne<Record<string, unknown>>(
        `SELECT 1
           FROM sessions s
           JOIN servers srv ON srv.id = s.server_id
          WHERE s.server_id = $1
            AND s.name = $2
            AND s.project_dir = $3
            AND srv.user_id = $4
          LIMIT 1`,
        [this.serverId, sessionId, projectDir, userId],
      );
      if (sessionRow) return true;

      const subMatch = sessionId.match(/^deck_sub_([a-z0-9]+)$/);
      if (subMatch) {
        const subRow = await this.db.queryOne<Record<string, unknown>>(
          `SELECT 1
             FROM sub_sessions ss
             JOIN servers srv ON srv.id = ss.server_id
            WHERE ss.server_id = $1
              AND ss.id = $2
              AND ss.cwd = $3
              AND ss.closed_at IS NULL
              AND srv.user_id = $4
            LIMIT 1`,
          [this.serverId, subMatch[1], projectDir, userId],
        );
        if (subRow) return true;
      }

      sendRepoError('unauthorized');
      return false;
    } catch (err) {
      logger.warn({ serverId: this.serverId, sessionId, projectDir, err }, 'repo.checkout_branch: authorization check failed');
      sendRepoError('unauthorized');
      return false;
    }
  }

  private registerActiveSubSessionFromSync(msg: Record<string, unknown>): boolean {
    if (isKnownTestSessionLike({
      name: typeof msg.id === 'string' ? `deck_sub_${msg.id}` : undefined,
      cwd: typeof msg.cwd === 'string' ? msg.cwd : undefined,
      parentSession: typeof msg.parentSession === 'string' ? msg.parentSession : undefined,
    })) {
      return false;
    }
    const subSessionName = `deck_sub_${String(msg.id ?? '')}`;
    if (subSessionName !== 'deck_sub_') {
      const label = typeof msg.label === 'string' && msg.label.trim() ? msg.label.trim() : undefined;
      const parentSession = typeof msg.parentSession === 'string' && msg.parentSession ? msg.parentSession : undefined;
      const agentType = typeof msg.sessionType === 'string' && msg.sessionType ? msg.sessionType : undefined;
      const runtimeType = typeof msg.runtimeType === 'string'
        ? msg.runtimeType
        : agentType
          ? getSessionRuntimeType(agentType)
          : undefined;
      const execCloneMeta = msg.executionCloneMetadata && typeof msg.executionCloneMetadata === 'object'
        ? (msg.executionCloneMetadata as Record<string, unknown>)
        : null;
      const pairCreatedMeta = msg.pairCreatedMetadata && typeof msg.pairCreatedMetadata === 'object'
        ? (msg.pairCreatedMetadata as Record<string, unknown>)
        : null;
      this.activeSubSessions.set(subSessionName, {
        name: subSessionName,
        state: typeof msg.state === 'string' ? msg.state : undefined,
        label,
        parentSession,
        agentType,
        runtimeType,
        ...(execCloneMeta?.kind === EXECUTION_CLONE_KIND ? { isExecutionClone: true } : {}),
        ...(pairCreatedMeta?.autoCreated === true ? { isAutoCreatedPairSession: true } : {}),
      });
      const subIdentityProjectKey = sessionIdentityProjectKey({
        contextNamespace: msg.contextNamespace as { projectId?: unknown } | null | undefined,
      });
      if (subIdentityProjectKey) this.subIdentityProjectKeys.set(subSessionName, subIdentityProjectKey);
      this.sessionRuntimeTypes.set(subSessionName, this.normalizeRuntimeType(runtimeType));
      this.setCachedSessionAgentType(subSessionName, agentType ?? null);
      if (typeof msg.state === 'string') this.updateAuthoritativeSessionState(subSessionName, msg.state);
    }
    return true;
  }

  private async resolveSubSessionSyncItem(
    db: Database,
    msg: Record<string, unknown>,
  ): Promise<{
    row: import('../db/queries.js').SubSessionBatchUpsertInput;
    frame: Record<string, unknown>;
    explicitClearFields: { cc_preset_id?: null; requested_model?: null; active_model?: null };
  } | null> {
    if (typeof msg.id !== 'string' || !msg.id) return null;
    const requestedType = typeof msg.sessionType === 'string' && msg.sessionType.trim()
      ? msg.sessionType.trim()
      : null;
    const persisted = requestedType ? null : await getSubSessionById(db, msg.id, this.serverId).catch(() => null);
    const sessionType = requestedType ?? persisted?.type ?? null;
    if (!sessionType) return null;
    const persistedRuntimeType = typeof msg.runtimeType === 'string'
      ? msg.runtimeType
      : sessionType
        ? getSessionRuntimeType(sessionType)
        : null;
    const queueRelay = buildSubsessionQueueRelay(msg);
    const executionCloneMetadata = (msg.executionCloneMetadata && typeof msg.executionCloneMetadata === 'object')
      ? msg.executionCloneMetadata as Record<string, unknown>
      : null;
    const isExecutionClone = executionCloneMetadata?.kind === EXECUTION_CLONE_KIND;
    const executionCloneProjection = isExecutionClone
      ? {
          executionCloneKind: EXECUTION_CLONE_KIND,
          ...(typeof executionCloneMetadata.parentRunId === 'string'
            ? { parentRunId: executionCloneMetadata.parentRunId }
            : {}),
        }
      : {};
    const activeModel = ((msg.activeModel as string) || (msg.modelDisplay as string)) || null;
    const explicitClearFields: { cc_preset_id?: null; requested_model?: null; active_model?: null } = {};
    if ('ccPresetId' in msg && msg.ccPresetId == null) explicitClearFields.cc_preset_id = null;
    if ('requestedModel' in msg && msg.requestedModel == null) explicitClearFields.requested_model = null;
    if ('activeModel' in msg && activeModel == null) explicitClearFields.active_model = null;
    return {
      explicitClearFields,
      row: {
        id: msg.id,
        serverId: this.serverId,
        type: sessionType,
        shellBin: (msg.shellBin as string) || null,
        cwd: (msg.cwd as string) || null,
        label: (msg.label as string) || null,
        ccSessionId: (msg.ccSessionId as string) || null,
        geminiSessionId: (msg.geminiSessionId as string) || null,
        parentSession: (msg.parentSession as string) || null,
        runtimeType: persistedRuntimeType,
        providerId: (msg.providerId as string) || null,
        providerSessionId: (msg.providerSessionId as string) || null,
        description: (msg.description as string) || null,
        ccPresetId: (msg.ccPresetId as string) || null,
        requestedModel: (msg.requestedModel as string) || null,
        activeModel,
        effort: (msg.effort as string) || null,
        transportConfig: (msg.transportConfig as Record<string, unknown>) || null,
        executionCloneMetadata,
      },
      // Transport config and its monotonic version are attached strictly from the DB
      // RETURNING result after commit — never copied unconfirmed from the raw sync msg.
      frame: {
        type: 'subsession.created',
        id: msg.id,
        sessionName: `deck_sub_${msg.id}`,
        sessionInstanceId: msg.sessionInstanceId || null,
        runtimeEpoch: msg.runtimeEpoch || null,
        sessionType,
        cwd: msg.cwd || null,
        label: msg.label || null,
        parentSession: msg.parentSession || null,
        ccPresetId: (msg.ccPresetId as string) || null,
        runtimeType: persistedRuntimeType,
        providerId: msg.providerId || null,
        providerSessionId: msg.providerSessionId || null,
        requestedModel: msg.requestedModel || null,
        activeModel: msg.activeModel || msg.modelDisplay || null,
        effort: msg.effort || null,
        supervisionHeartbeat: msg.supervisionHeartbeat || null,
        ...queueRelay,
        ...executionCloneProjection,
        qwenModel: msg.qwenModel || null,
        qwenAuthType: msg.qwenAuthType || null,
        qwenAvailableModels: msg.qwenAvailableModels || null,
        modelDisplay: msg.modelDisplay || null,
        planLabel: msg.planLabel || null,
        quotaLabel: msg.quotaLabel || null,
        quotaUsageLabel: msg.quotaUsageLabel || null,
        quotaMeta: msg.quotaMeta || null,
        state: (msg.state as string) || 'idle',
      },
    };
  }

  private broadcastSubsessionCreatedBatch(frames: Array<Record<string, unknown>>): void {
    if (frames.length === 0) return;
    const batchJson = JSON.stringify({ type: SUBSESSION_CREATED_BATCH_MSG, items: frames });
    this.controlledBrowserReads.broadcast(batchJson);
    let legacyFrames: Array<{ frame: Record<string, unknown>; json: string }> | null = null;
    const getLegacyFrames = () => {
      if (!legacyFrames) {
        legacyFrames = frames.map((frame) => ({ frame, json: JSON.stringify(frame) }));
      }
      return legacyFrames;
    };
    for (const bs of this.browserSockets) {
      if (this.controlledTargetBrowserSockets.has(bs)) continue;
      try {
        const isShare = this.browserShareStates.has(bs);
        if (!isShare && this.batchCreatedBrowsers.has(bs)) {
          bs.send(batchJson);
          continue;
        }
        for (const { frame, json } of getLegacyFrames()) {
          const outgoing = this.filterShareOutgoingJson(bs, frame, json);
          if (outgoing) bs.send(outgoing);
        }
      } catch {
        this.browserSockets.delete(bs);
      }
    }
  }

  private broadcastToBrowsers(json: string, preParsedMsg?: Record<string, unknown>): void {
    if (this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) return;
    const filterForSocket = this.createShareFilter(json, preParsedMsg);
    this.controlledBrowserReads.broadcast(json);
    for (const bs of this.browserSockets) {
      if (this.controlledTargetBrowserSockets.has(bs)) continue;
      try {
        const outgoing = filterForSocket(bs);
        if (!outgoing) continue;
        bs.send(outgoing);
      } catch {
        this.browserSockets.delete(bs);
      }
    }
  }

  private tryParseJsonRecord(json: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(json) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  /**
   * `msg` is the parsed payload, or null when it did not parse to a JSON
   * object. A non-share socket still gets the original bytes; a share socket
   * gets nothing.
   *
   * The call sites used to read `msg ? filter(...) : json`, which sent the raw
   * bytes to EVERY socket when parsing failed — the one case where the filter
   * cannot make a judgement was also the one case it was skipped. Deciding it
   * here keeps the fallback from being re-introduced at a new call site.
   */
  private filterShareOutgoingJson(ws: WebSocket, msg: Record<string, unknown> | null, originalJson: string): string | null {
    const state = this.browserShareStates.get(ws);
    if (!state) return originalJson;
    if (!msg) return null;
    const filtered = filterShareDaemonMessage(msg, state);
    if (!filtered) return null;
    if (filtered.type === 'subsession.created' || filtered.type === 'subsession.removed') {
      const subId = typeof filtered.id === 'string' ? filtered.id.trim() : '';
      const subName = typeof filtered.sessionName === 'string' && filtered.sessionName.trim()
        ? filtered.sessionName.trim()
        : (subId ? `deck_sub_${subId}` : '');
      if (
        isIncognitoSession(msg)
        || (subName && (this.incognitoSessions.has(subName) || this.rejectedIncognitoSubSessions.has(subName)))
      ) {
        return null;
      }
    }
    if (filtered.type === 'session_list' && Array.isArray(filtered.sessions) && this.incognitoSessions.size > 0) {
      const publicSessions = filtered.sessions.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const name = (item as Record<string, unknown>).name;
        return typeof name === 'string' && !this.incognitoSessions.has(name);
      });
      return JSON.stringify({ ...filtered, sessions: publicSessions });
    }
    return JSON.stringify(filtered);
  }

  // ── Ack reliability helpers ────────────────────────────────────────────

  /**
   * Entry point for `session.send` interception. Registers an inflight entry
   * and dispatches / buffers / fast-fails based on current daemon state.
   */
  private handleOutboundSessionSend(
    ws: WebSocket,
    commandId: string,
    sessionName: string,
    raw: string,
  ): void {
    withSessionPrivacy(undefined, this.incognitoSessions.has(sessionName), () => {
    // Guard: if we already have an inflight for this commandId, the browser is
    // retrying / double-sending. Keep the existing inflight and wait for its
    // ack/timeout instead of forwarding another copy to the daemon.
    if (this.inflightCommands.has(commandId)) {
      return;
    }

    if (this.isDaemonConnected() && this.daemonWs) {
      const entry: InflightCommand = {
        commandId,
        sessionName,
        browser: ws,
        rawPayload: raw,
        state: 'dispatched',
        sentAt: Date.now(),
        dispatchAttempts: 0,
        timeoutTimer: null,
        share: this.inflightShareMetadata(ws),
      };
      this.inflightCommands.set(commandId, entry);
      const expectedConnection = { ws: this.daemonWs, generation: this.daemonGeneration };
      void this.dispatchInflightToDaemon(entry, false, expectedConnection);
      this.startAckHousekeepingIfNeeded();
      return;
    }

    // Buffer if either:
    //   (a) we are inside the post-disconnect grace window (`graceTimer` set)
    //   (b) a daemon WS is open but the auth handshake hasn't completed yet
    //       (`daemonWs` exists, `authenticated` is still false). Without (b),
    //       sends arriving during the brief auth window after a grace-expired
    //       reconnect were INSTANT-FAILED with reason=daemon_offline even
    //       though the daemon is literally about to come back. This was the
    //       "发消息瞬间失败, 连点 retry n 次才成功" symptom: each click only
    //       had a chance to land in the lucky few-ms window after auth
    //       completed but before the user's eyes registered the green badge.
    //       The buffered entries are replayed by `replayInflightToDaemon()`
    //       when the auth `replayInflightToDaemon` call fires (line ~516).
    const daemonHandshakeInProgress = !!this.daemonWs && !this.authenticated;
    if (this.graceTimer || daemonHandshakeInProgress) {
      const entry: InflightCommand = {
        commandId,
        sessionName,
        browser: ws,
        rawPayload: raw,
        state: 'buffered',
        sentAt: Date.now(),
        dispatchAttempts: 0,
        timeoutTimer: null,
        share: this.inflightShareMetadata(ws),
      };
      this.inflightCommands.set(commandId, entry);
      this.startAckHousekeepingIfNeeded();
      return;
    }

    // Fully offline (no daemon WS, no grace window): fail fast.
    if (this.db) {
      daemonPodRebalancer.requestDaemonRebalance(this.serverId, this.db);
    }
    this.emitInflightFailure({
      commandId,
      sessionName,
      browser: ws,
      rawPayload: raw,
      state: 'buffered',
      sentAt: Date.now(),
      dispatchAttempts: 0,
      timeoutTimer: null,
      share: this.inflightShareMetadata(ws),
    }, ACK_FAILURE_DAEMON_OFFLINE);
    });
  }

  /** Replay buffered + dispatched commands to the daemon after reconnect. */
  private async replayInflightToDaemon(expectedWs: WebSocket, expectedGeneration: number): Promise<void> {
    const ordered = [...this.inflightCommands.values()].sort((a, b) => a.sentAt - b.sentAt);
    for (const entry of ordered) {
      if (this.daemonWs !== expectedWs || this.daemonGeneration !== expectedGeneration) return;
      if (entry.state === 'acked') continue;
      try {
        await this.dispatchInflightToDaemon(
          entry,
          entry.dispatchAttempts > 0,
          { ws: expectedWs, generation: expectedGeneration },
        );
      } catch (err) {
        logger.warn({ commandId: entry.commandId, err }, 'replayInflightToDaemon failed for entry');
      }
    }
  }

  private settleAbortedInflightDispatch(entry: InflightCommand): void {
    const active = this.inflightCommands.get(entry.commandId);
    if (active !== entry || entry.state === 'acked') return;
    if (this.isDaemonConnected()) {
      return;
    }
    if (this.graceTimer || this.daemonWs) {
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = null;
      }
      entry.state = 'buffered';
      return;
    }
    this.emitInflightFailure(entry, entry.share ? SHARE_REASONS.TARGET_UNAVAILABLE : ACK_FAILURE_DAEMON_OFFLINE);
    this.removeInflight(entry.commandId);
  }

  private async dispatchInflightToDaemon(
    entry: InflightCommand,
    markBridgeRetry: boolean,
    expectedConnection?: { ws: WebSocket; generation: number },
  ): Promise<void> {
    const boundConnection = expectedConnection ?? (
      this.daemonWs
        ? { ws: this.daemonWs, generation: this.daemonGeneration }
        : null
    );
    const isBoundConnectionAlive = (): boolean => (
      boundConnection !== null
      && this.isDaemonConnected()
      && this.daemonWs === boundConnection.ws
      && this.daemonGeneration === boundConnection.generation
    );
    if (!isBoundConnectionAlive()) {
      this.settleAbortedInflightDispatch(entry);
      return;
    }
    let shareStillValid = false;
    try {
      shareStillValid = await this.revalidateInflightShareCommand(entry);
    } catch (err) {
      logger.warn({ err, serverId: this.serverId, commandId: entry.commandId, sessionName: entry.sessionName }, 'revalidateInflightShareCommand failed');
      if (!isBoundConnectionAlive()) {
        this.settleAbortedInflightDispatch(entry);
        return;
      }
      this.emitInflightFailure(entry, SHARE_REASONS.TARGET_UNAVAILABLE);
      this.removeInflight(entry.commandId);
      return;
    }
    if (!shareStillValid) return;
    // Share revalidation can await DB/coverage work. If auth was replaced or dropped
    // while it was pending, leave the entry for the new generation's replay rather
    // than sending it through a stale or replacement socket.
    if (!isBoundConnectionAlive()) {
      this.settleAbortedInflightDispatch(entry);
      return;
    }
    let effectiveRawPayload = entry.rawPayload;
    const isRetryDispatch = markBridgeRetry || entry.dispatchAttempts > 0;
    const inflightType = this.rawPayloadType(effectiveRawPayload);
    if (this.isTurnAuthorityCommandType(inflightType)) {
      let parsed: Record<string, unknown> | null = null;
      try {
        const candidate = JSON.parse(effectiveRawPayload) as unknown;
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        // Non-JSON payload fallback
      }
      if (!parsed && entry.share) {
        this.emitInflightFailure(entry, SHARE_REASONS.TARGET_UNAVAILABLE);
        this.removeInflight(entry.commandId);
        return;
      }
      if (parsed) {
        if (entry.share) {
          const actor = parsed.sharedActor as SharedActorEnvelope | undefined;
          const existingToken = typeof parsed[SHARED_MACHINE_AUTHORITY_FIELD] === 'string'
            ? String(parsed[SHARED_MACHINE_AUTHORITY_FIELD])
            : null;
          if (isRetryDispatch) {
            // An ACK-timeout retry or post-dispatch replay must NEVER mint or replace
            // the tree's newer turn grant: reuse a still-live grant or strip stale tokens.
            if (existingToken && !isTurnAuthorityGrantActive(existingToken, shareClockNow())) {
              const { [SHARED_MACHINE_AUTHORITY_FIELD]: _stale, ...withoutToken } = parsed;
              effectiveRawPayload = JSON.stringify(withoutToken);
              entry.rawPayload = effectiveRawPayload;
            }
          } else if (!existingToken || !isTurnAuthorityGrantActive(existingToken, shareClockNow())) {
            let minted: string | null = null;
            try {
              minted = actor ? await this.issueShareMachineAuthority(actor, entry.sessionName) : null;
            } catch (err) {
              logger.warn({ err, serverId: this.serverId, commandId: entry.commandId, sessionName: entry.sessionName }, 'issueShareMachineAuthority threw during inflight dispatch');
              minted = null;
            }
            if (!isBoundConnectionAlive()) {
              if (minted) revokeTurnAuthorityGrantByToken(this.serverId, minted);
              this.settleAbortedInflightDispatch(entry);
              return;
            }
            if (!minted) {
              this.emitInflightFailure(entry, SHARE_REASONS.TARGET_UNAVAILABLE);
              this.removeInflight(entry.commandId);
              return;
            }
            effectiveRawPayload = JSON.stringify({ ...parsed, [SHARED_MACHINE_AUTHORITY_FIELD]: minted });
            entry.rawPayload = effectiveRawPayload;
          }
        } else {
          const existingOwnerToken = typeof parsed[OWNER_MACHINE_AUTHORITY_FIELD] === 'string'
            ? String(parsed[OWNER_MACHINE_AUTHORITY_FIELD])
            : null;
          if (isRetryDispatch) {
            if (existingOwnerToken && !isTurnAuthorityGrantActive(existingOwnerToken, shareClockNow())) {
              const { [OWNER_MACHINE_AUTHORITY_FIELD]: _staleOwner, ...withoutOwnerToken } = parsed;
              effectiveRawPayload = JSON.stringify(withoutOwnerToken);
              entry.rawPayload = effectiveRawPayload;
            }
          } else if (!existingOwnerToken || !isTurnAuthorityGrantActive(existingOwnerToken, shareClockNow())) {
            const ownerUserId = this.daemonOwnerUserId;
            if (ownerUserId) {
              const mintedOwner = await this.mintOwnerTurnAuthority(
                ownerUserId,
                entry.sessionName,
                entry.commandId,
                boundConnection,
              );
              if (!isBoundConnectionAlive()) {
                if (mintedOwner) revokeTurnAuthorityGrantByToken(this.serverId, mintedOwner);
                this.settleAbortedInflightDispatch(entry);
                return;
              }
              if (mintedOwner) {
                effectiveRawPayload = JSON.stringify({ ...parsed, [OWNER_MACHINE_AUTHORITY_FIELD]: mintedOwner });
                entry.rawPayload = effectiveRawPayload;
              }
            }
          }
        }
      }
    }
    if (!isBoundConnectionAlive()) {
      this.settleAbortedInflightDispatch(entry);
      return;
    }
    const rawPayload = markBridgeRetry
      ? this.withBridgeRetryMarker(effectiveRawPayload, entry.dispatchAttempts + 1)
      : effectiveRawPayload;
    this.sendToDaemon(rawPayload);
    if (!isRetryDispatch && this.rawPayloadType(entry.rawPayload) === 'session.send') {
      this.activeDispatchIds.set(entry.sessionName, entry.commandId);
    }
    entry.dispatchAttempts += 1;
    entry.state = 'dispatched';
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    entry.timeoutTimer = setTimeout(() => this.onAckTimeout(entry.commandId), ACK_TIMEOUT_MS);
  }

  private inflightShareMetadata(ws: WebSocket): InflightCommand['share'] {
    const state = this.browserShareStates.get(ws);
    if (!state) return undefined;
    return {
      userId: state.userId,
      target: state.target,
      requiredRole: 'participant',
    };
  }

  private async revalidateInflightShareCommand(entry: InflightCommand): Promise<boolean> {
    if (!entry.share) return true;
    const state = this.browserShareStates.get(entry.browser);
    if (!state || state.userId !== entry.share.userId) {
      this.emitInflightFailure(entry, SHARE_REASONS.REVOKED);
      this.removeInflight(entry.commandId);
      return false;
    }
    // The command was just authorized against this socket's coverage (that check
    // re-reads the DB whenever the coverage is older than the TTL or a grant
    // changed), so an entry dispatched straight away needs no second DB round trip:
    // for a Stop that was four more sequential queries between the tap and the
    // daemon.
    let current: ShareScopedSocketState | null;
    // Only the first, immediate dispatch of an entry. One that waited (state
    // `buffered`: replayed after a daemon reconnect) or is being retried
    // (dispatchAttempts > 0) always re-reads the grant.
    const dispatchedImmediately = entry.state === 'dispatched' && entry.dispatchAttempts === 0;
    if (dispatchedImmediately && this.shareCoverageIsFresh(state)) {
      current = state;
    } else {
      current = await this.refreshShareCoverage(entry.browser, state);
      if (!current) {
        this.emitInflightFailure(entry, this.shareStateLooksExpired(state) ? SHARE_REASONS.EXPIRED : SHARE_REASONS.REVOKED);
        this.removeInflight(entry.commandId);
        return false;
      }
    }
    if (!shareStateCoversSession(current, entry.sessionName)) {
      this.emitInflightFailure(entry, SHARE_REASONS.TARGET_UNAVAILABLE);
      this.removeInflight(entry.commandId);
      return false;
    }
    const sameTarget = shareTargetKey(current.target) === shareTargetKey(entry.share.target);
    if (!sameTarget || !shareStateCoversSession(current, entry.sessionName)) {
      this.emitInflightFailure(entry, SHARE_REASONS.TARGET_UNAVAILABLE);
      this.removeInflight(entry.commandId);
      return false;
    }
    if (this.shareStateLooksExpired(current)) {
      this.emitInflightFailure(entry, SHARE_REASONS.EXPIRED);
      this.removeInflight(entry.commandId);
      return false;
    }
    if (entry.share.requiredRole === 'participant' && current.snapshot.effectiveRole !== 'participant') {
      this.emitInflightFailure(entry, SHARE_REASONS.ROLE_DENIED);
      this.removeInflight(entry.commandId);
      return false;
    }
    return true;
  }

  private withBridgeRetryMarker(rawPayload: string, retryAttempt: number): string {
    try {
      const msg = JSON.parse(rawPayload) as Record<string, unknown>;
      return JSON.stringify({
        ...msg,
        __bridgeRetry: true,
        __bridgeRetryAttempt: retryAttempt,
      });
    } catch {
      return rawPayload;
    }
  }

  private isTurnAuthorityCommandType(type: string | null | undefined): boolean {
    return type === 'session.send' || type === ASK_ANSWER_COMMAND;
  }

  private rawPayloadType(rawPayload: string): string | null {
    try {
      const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
      return typeof parsed.type === 'string' ? parsed.type : null;
    } catch {
      return null;
    }
  }

  /** Called when RECONNECT_GRACE_MS elapses without the daemon coming back. */
  private onReconnectGraceExpired(): void {
    if (this.authenticated) {
      this.maybeCleanup();
      return;  // daemon actually came back — nothing to do
    }
    if (!this.daemonOfflineAnnounced) {
      this.daemonOfflineAnnounced = true;
      this.broadcastToBrowsers(JSON.stringify({ type: MSG_DAEMON_OFFLINE }));
    }
    for (const entry of [...this.inflightCommands.values()]) {
      this.emitInflightFailure(entry, ACK_FAILURE_DAEMON_OFFLINE);
      this.removeInflight(entry.commandId);
    }
    this.maybeCleanup();
  }

  /** Per-command ack timeout fired. */
  private onAckTimeout(commandId: string): void {
    const entry = this.inflightCommands.get(commandId);
    if (!entry) return;
    if (entry.state === 'acked') return;
    if (this.isDaemonConnected() && this.daemonWs && entry.dispatchAttempts <= ACK_TIMEOUT_RETRY_LIMIT) {
      logger.warn(
        {
          serverId: this.serverId,
          commandId,
          sessionName: entry.sessionName,
          dispatchAttempts: entry.dispatchAttempts,
          retryLimit: ACK_TIMEOUT_RETRY_LIMIT,
        },
        'command.ack timeout — retrying reliable session command',
      );
      const expectedConnection = { ws: this.daemonWs, generation: this.daemonGeneration };
      void this.dispatchInflightToDaemon(entry, true, expectedConnection);
      return;
    }
    if (!this.isDaemonConnected() && this.graceTimer) {
      entry.state = 'buffered';
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = null;
      }
      return;
    }
    logger.warn({ serverId: this.serverId, commandId, sessionName: entry.sessionName }, 'command.ack timeout');
    this.emitInflightFailure(entry, ACK_FAILURE_ACK_TIMEOUT);
    this.removeInflight(commandId);
  }

  /** Ack arrived — clear timer + mark acked. */
  private clearInflightOnAck(commandId: string): void {
    const entry = this.inflightCommands.get(commandId);
    if (!entry) return;
    entry.state = 'acked';
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    // Leave the entry around briefly for housekeeping GC so duplicate acks
    // still hit dedup via `seenCommandAcks`.
    this.removeInflight(commandId);
  }

  /** A user.message carrying the client command id means the daemon accepted it. */
  private clearInflightOnAuthoritativeEcho(commandId: string): void {
    const entry = this.inflightCommands.get(commandId);
    if (!entry) return;
    this.removeInflight(commandId);
  }

  private removeInflight(commandId: string): void {
    const entry = this.inflightCommands.get(commandId);
    if (!entry) return;
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    this.inflightCommands.delete(commandId);
  }

  private emitCommandFailed(
    browser: WebSocket,
    commandId: string,
    sessionName: string,
    reason: AckFailureReason | ShareReason,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = {
      type: MSG_COMMAND_FAILED,
      commandId,
      session: sessionName,
      reason,
      retryable: true,
      ...extra,
    };
    try {
      if (browser.readyState === WebSocket.OPEN) {
        browser.send(JSON.stringify(payload));
      }
    } catch (err) {
      logger.warn({ commandId, err }, 'failed to deliver command.failed to browser');
    }
  }

  private emitInflightFailure(entry: InflightCommand, reason: AckFailureReason | ShareReason): void {
    const type = this.rawPayloadType(entry.rawPayload);
    if (type === 'session.undo_queued_message') {
      const payload = JSON.stringify({
        type: MSG_COMMAND_ACK,
        commandId: entry.commandId,
        session: entry.sessionName,
        sessionName: entry.sessionName,
        status: 'error',
        error: reason,
      });
      try {
        if (entry.browser.readyState === WebSocket.OPEN) {
          entry.browser.send(payload);
        }
      } catch (err) {
        logger.warn({ commandId: entry.commandId, err }, 'failed to deliver queue mutation error ack to browser');
      }
      // The initiating browser may have reconnected/rotated while the daemon
      // was down. Session subscribers are the authoritative multi-device/user
      // projection, so the terminal failure must reach the replacement socket
      // too instead of leaving it on a permanent optimistic tombstone.
      this.sendJsonToSessionSubscribers(entry.sessionName, payload);
      return;
    }
    this.emitCommandFailed(entry.browser, entry.commandId, entry.sessionName, reason);
  }

  /** Start periodic GC timer (idempotent). */
  private startAckHousekeepingIfNeeded(): void {
    if (this.ackHousekeepingTimer) return;
    this.ackHousekeepingTimer = setInterval(() => this.ackHousekeepingSweep(), 15_000);
    this.ackHousekeepingTimer.unref?.();
  }

  private ackHousekeepingSweep(): void {
    const now = Date.now();
    // GC stale inflight entries (shouldn't happen unless timers misfire)
    for (const [id, entry] of this.inflightCommands) {
      if (now - entry.sentAt > INFLIGHT_GC_TTL_MS) {
        logger.warn({ commandId: id, ageMs: now - entry.sentAt }, 'inflight GC: dropping stale entry');
        this.removeInflight(id);
      }
    }
    // GC dedup LRU
    for (const [id, ts] of this.seenCommandAcks) {
      if (now - ts > ACK_DEDUP_TTL_MS) this.seenCommandAcks.delete(id);
    }
    this.commandAckOrigins.sweep(now);
    if (this.inflightCommands.size === 0 && this.seenCommandAcks.size === 0
      && this.commandAckOrigins.size() === 0 && this.ackHousekeepingTimer) {
      clearInterval(this.ackHousekeepingTimer);
      this.ackHousekeepingTimer = null;
    }
  }

  /** Test-only accessor; prefer narrow APIs in production code. */
  _getInflightCountForTest(): number {
    return this.inflightCommands.size;
  }
  _isDaemonOfflineAnnouncedForTest(): boolean {
    return this.daemonOfflineAnnounced;
  }
  _hasSeenAckForTest(commandId: string): boolean {
    return this.seenCommandAcks.has(commandId);
  }

  private handleDaemonUpgradeBlocked(msg: Record<string, unknown>, ws: WebSocket): boolean {
    const serverVersion = process.env.APP_VERSION;
    const expectedTargetVersion = this.daemonNodeRole === NODE_ROLE.CONTROLLED
      ? (this.controlledNodeArtifactTargetVersion ?? serverVersion)
      : serverVersion;
    const migrationPending = this.isLegacyControlledBridgeMigrationPending();
    const failureId = typeof msg.failureId === 'string' && msg.failureId.length > 0 && msg.failureId.length <= 128
      ? msg.failureId
      : null;
    const failedTargetVersion = typeof msg.targetVersion === 'string' ? msg.targetVersion : null;
    const failureUpgradeId = typeof msg.upgradeId === 'string' && msg.upgradeId.length > 0 && msg.upgradeId.length <= 128
      ? msg.upgradeId
      : null;
    const blockedReason = typeof msg.reason === 'string' ? msg.reason : 'unknown';
    const transitionRequired = evaluateWindowsControlledNodeTransition({
      nodeRole: this.daemonNodeRole,
      os: this.daemonControlledOs,
      daemonVersion: this.daemonVersion,
    }).required;
    if (
      !expectedTargetVersion
      || expectedTargetVersion === '0.0.0'
      || (!this.daemonVersion && !transitionRequired)
      || (this.daemonVersion === expectedTargetVersion && !migrationPending)
    ) {
      if (failureId || (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !isRetryableDaemonUpgradeBlockReason(blockedReason))) {
        this.sendDaemonUpgradeBlockedAck(
          ws,
          failureId,
          DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.OBSOLETE,
        );
      }
      return false;
    }
    if (
      msg.reason === DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED
      && failedTargetVersion
      && failedTargetVersion !== expectedTargetVersion
    ) {
      this.sendDaemonUpgradeBlockedAck(
        ws,
        failureId,
        DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.OBSOLETE,
      );
      return false;
    }

    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      const targetVersion = failedTargetVersion ?? expectedTargetVersion;
      if (!isRetryableDaemonUpgradeBlockReason(blockedReason)) {
        // `install_failed` AND every other node-reported reason (download,
        // checksum, disk space, ...): the node gave up on this attempt. Leaving
        // the lifecycle in `sent` made every later request answer
        // `already_in_progress`, so the node was never offered the target again.
        this.recordAutoUpgradeFailure(targetVersion, blockedReason);
      } else {
        // A node-side safety gate is recoverable, but must not turn into a
        // restart loop. Keep the same coordinator lifecycle pending and retry
        // once after a bounded idle edge/reconnect window.
        this.daemonUpgradeCoordinator.deferAfterTransientBlock();
        this.setAutoUpgradeState(
          CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
          targetVersion,
          blockedReason,
        );
      }
    } else {
      const handled = this.handleFullDaemonUpgradeBlocked(blockedReason, failedTargetVersion ?? expectedTargetVersion, msg);
      if (handled === 'absorbed') {
        // An automatic attempt the daemon held back for its own reasons is
        // server-managed (retry/backoff) and shown on the status card; it is
        // not an operator-facing "failure", so it is not relayed as a toast.
        return false;
      }
    }

    if (msg.reason === DAEMON_UPGRADE_BLOCK_REASON.ALREADY_IN_PROGRESS) {
      if (this.requiresLegacyWindowsUpgradeRescue()
        && this.legacyUpgradeRescuePreparedGeneration === this.daemonGeneration) {
        this.ensureLegacyWindowsUpgradeRestart(ws);
        return true;
      }
      if (!this.requiresLegacyWindowsUpgradeRescue() && this.canPrepareWindowsUpgradeRescue()) {
        if (
          this.controlledUpgradeManualSupersededAt !== null
          && Date.now() - this.controlledUpgradeManualSupersededAt < CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS
        ) {
          logger.info({
            serverId: this.serverId,
            daemonVersion: this.daemonVersion,
          }, 'modern controlled node reported already_in_progress shortly after manual supersede; keeping upgrade deferred without latch rescue');
          return true;
        }
        this.armWindowsUpgradeLatchRescue();
        return true;
      }
    }

    // Receipts that reach this point (manual requests, install failures) are
    // operator-visible: keep the blocker envelope/ack path so the UI can show
    // the existing toast and card state. Automatic gate receipts were absorbed
    // above and are shown on the card from the auto-upgrade status instead.
    const duplicate = failureId ? this.hasSeenUpgradeBlockedFailure(failureId) : false;
    if (failureId) {
      this.rememberUpgradeBlockedFailure(failureId);
    }
    if (failureId || (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !isRetryableDaemonUpgradeBlockReason(blockedReason))) {
      this.sendDaemonUpgradeBlockedAck(
        ws,
        failureId,
        DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.ACCEPTED,
      );
    }
    logger.info({
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      serverVersion,
      reason: blockedReason,
      failedTargetVersion,
      failureUpgradeId,
    }, 'daemon.upgrade blocked');
    return !duplicate;
  }

  /**
   * A FULL daemon answered a delivered daemon.upgrade with a block receipt.
   * The daemon's gates are the only definition of "busy": the server never
   * second-guesses them, it only schedules the next ask.
   *
   * - `auto_upgrade_disabled`: the daemon's own opt-out. Stop asking on this
   *   connection; not a failure, no backoff.
   * - a retryable reason (busy gates, cooldown, already in progress): ask again
   *   at the next session idle edge or after a bounded interval. This is not a
   *   failed attempt, so it is taken back out of the attempt count.
   * - anything else (install_failed, toolchain_unavailable, ...): a failure of
   *   this exact target, retried on the 10m/30m/2h/6h schedule.
   *
   * A manual lifecycle that was blocked (an unforced request, or a daemon that
   * predates `force`) is released instead of retried as manual: the operator
   * can click again, and the automatic path takes over for the same target.
   * Returns 'absorbed' when the receipt belonged to an automatic attempt and
   * must not be relayed to browsers.
   */
  private handleFullDaemonUpgradeBlocked(
    reason: string,
    targetVersion: string,
    msg: Record<string, unknown>,
    now = Date.now(),
  ): 'absorbed' | 'relay' {
    const lifecycle = this.daemonUpgradeCoordinator.snapshot();
    const fromAuto = lifecycle?.status === 'sent' && lifecycle.source === DAEMON_UPGRADE_SOURCE.AUTO;
    const fromManual = lifecycle?.status === 'sent' && lifecycle.source === DAEMON_UPGRADE_SOURCE.MANUAL;
    const countedAttempt = (): void => {
      if (fromAuto && this.autoUpgradeAttempts > 0) this.autoUpgradeAttempts -= 1;
    };
    // Gate receipts answer a command this server delivered. One that matches no
    // delivered lifecycle (already handled, superseded, or not ours) schedules
    // nothing, so a stray or repeated receipt can never arm a retry by itself.
    const isGateReceipt = reason === DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED
      || isRetryableDaemonUpgradeBlockReason(reason);
    if (isGateReceipt && lifecycle?.status !== 'sent') {
      return lifecycle?.source === DAEMON_UPGRADE_SOURCE.AUTO ? 'absorbed' : 'relay';
    }
    if (reason === DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED) {
      this.autoUpgradeDisabledOnDaemon = true;
      countedAttempt();
      this.daemonUpgradeCoordinator.releaseSentLifecycle(now);
      this.clearAutoUpgradeRetryTimer();
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED, targetVersion, reason);
      this.logAutoUpgradeWait(targetVersion, reason);
      return fromAuto ? 'absorbed' : 'relay';
    }
    if (isRetryableDaemonUpgradeBlockReason(reason)) {
      countedAttempt();
      if (fromManual) this.daemonUpgradeCoordinator.releaseSentLifecycle(now);
      else this.daemonUpgradeCoordinator.deferAfterTransientBlock(now);
      // A daemon that is settling or recovering names the precise hold and when it lapses (on the wire it rides a
      // legacy busy reason, so an older server in the same position just uses the busy interval). Only the daemon's
      // own words count: an unknown value is ignored and the plain busy reason stands.
      const deferral = isDaemonUpgradeDeferral(msg[DAEMON_UPGRADE_DEFERRAL_FIELD]) ? msg[DAEMON_UPGRADE_DEFERRAL_FIELD] : null;
      const shownReason = deferral ?? reason;
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED, targetVersion, shownReason);
      const cooldownRemainingMs = typeof msg.cooldownRemainingMs === 'number' && Number.isFinite(msg.cooldownRemainingMs)
        ? msg.cooldownRemainingMs
        : null;
      const retryAfterMs = deferral && typeof msg[DAEMON_UPGRADE_RETRY_AFTER_FIELD] === 'number' && Number.isFinite(msg[DAEMON_UPGRADE_RETRY_AFTER_FIELD])
        ? msg[DAEMON_UPGRADE_RETRY_AFTER_FIELD] as number
        : null;
      this.scheduleAutoUpgradeRetry(
        reason === DAEMON_UPGRADE_BLOCK_REASON.COOLDOWN_ACTIVE && cooldownRemainingMs !== null
          ? Math.min(Math.max(cooldownRemainingMs, DAEMON_UPGRADE_COOLDOWN_RETRY_MIN_MS), DAEMON_UPGRADE_COOLDOWN_RETRY_MAX_MS)
          : retryAfterMs !== null
            // Ask again once the hold has lapsed, never faster than the shared floor (no retry storm) or later than the cap.
            ? Math.min(Math.max(retryAfterMs + DAEMON_UPGRADE_DEFERRAL_RETRY_MARGIN_MS, DAEMON_UPGRADE_COOLDOWN_RETRY_MIN_MS), DAEMON_UPGRADE_COOLDOWN_RETRY_MAX_MS)
            : DAEMON_UPGRADE_BUSY_RETRY_INTERVAL_MS,
      );
      this.logAutoUpgradeWait(targetVersion, shownReason);
      return fromAuto ? 'absorbed' : 'relay';
    }
    this.recordAutoUpgradeFailure(targetVersion, reason, now);
    return 'relay';
  }

  /** Controlled nodes are passive workers: auth + a live socket is the
   * authoritative idle/ready boundary. Full daemons intentionally never use
   * this path and retain the explicit operator-confirmation policy. */
  /**
   * The server-driven automatic upgrade trigger, shared by controlled nodes and
   * full daemons. It decides only WHETHER to ask (version lag, opt-out, failure
   * backoff for this exact target); a full daemon then decides WHEN it can
   * safely act through its own busy gates and answers with a block receipt
   * that handleDaemonUpgradeBlocked turns into a bounded retry.
   */
  private isLegacyControlledBridgeMigrationPending(): boolean {
    return this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.controlledNodeBridgedToEdge
      && this.daemonControlledAbiProfile !== CONTROLLED_NODE_ABI_EDGE;
  }

  private maybeAutoUpgradeDaemon(now = Date.now()): RequestDaemonUpgradeResult | null {
    if (!this.authenticated) return null;
    this.releaseManualUpgradeSentToEarlierConnection();
    // An operator may explicitly hold the server-driven trigger closed while
    // retaining manual upgrades. The published image does not set this value.
    if (isDaemonAutoUpgradeDisabledByEnv()) {
      this.logAutoUpgradeWait(process.env.APP_VERSION ?? null, CONTROLLED_NODE_UPGRADE_WAIT_REASON.DISABLED_BY_ENV);
      return null;
    }
    const targetVersion = this.daemonNodeRole === NODE_ROLE.CONTROLLED
      ? (this.controlledNodeArtifactTargetVersion ?? process.env.APP_VERSION)
      : process.env.APP_VERSION;
    if (!targetVersion || targetVersion === '0.0.0') {
      this.logAutoUpgradeWait(null, CONTROLLED_NODE_UPGRADE_WAIT_REASON.SERVER_VERSION_UNKNOWN);
      return null;
    }
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.controlledNodeTransitionDbWritePendingGeneration === this.daemonGeneration
    ) {
      this.logAutoUpgradeWait(targetVersion, CONTROLLED_NODE_UPGRADE_WAIT_REASON.DAEMON_VERSION_UNKNOWN);
      return null;
    }
    const transitionRequired = evaluateWindowsControlledNodeTransition({
      nodeRole: this.daemonNodeRole,
      os: this.daemonControlledOs,
      daemonVersion: this.daemonVersion,
    }).required;
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !this.controlledNodeArtifactAvailable) {
      this.clearControlledNodeUnavailableUpgradeState();
      this.logAutoUpgradeWait(
        targetVersion,
        this.controlledNodeArtifactUnavailableReason ?? 'executable_not_built',
      );
      return null;
    }
    if (!this.daemonVersion && !transitionRequired) {
      this.logAutoUpgradeWait(targetVersion, CONTROLLED_NODE_UPGRADE_WAIT_REASON.DAEMON_VERSION_UNKNOWN);
      return null;
    }
    this.autoUpgradeTargetVersion = targetVersion;
    if (this.daemonNodeRole === NODE_ROLE.FULL && this.autoUpgradeDisabledOnDaemon
      && isDaemonAutoUpgradeAvailable(this.daemonVersion, targetVersion)) {
      // The daemon's own opt-out refused source:auto on this connection. Do not
      // ask again until it reconnects (config/env are re-read then); a manual
      // upgrade is unaffected.
      this.logAutoUpgradeWait(targetVersion, DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED);
      return null;
    }
    // A full daemon is only moved automatically along its own release channel;
    // a controlled node converges to the verified artifact target version,
    // including equal-version TS -> Rust edge migration when bridged and
    // Step 1 Windows transition when daemonVersion is missing/unparseable/< min.
    const isLegacyControlledBridgeEligible = this.isLegacyControlledBridgeMigrationPending();
    const upgradeApplies = this.daemonNodeRole === NODE_ROLE.FULL
      ? isDaemonAutoUpgradeAvailable(this.daemonVersion, targetVersion)
      : transitionRequired
        || isControlledNodeUpgradeOrBridgeAvailable(this.daemonVersion, targetVersion, isLegacyControlledBridgeEligible);
    if (!upgradeApplies) {
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.CURRENT, null, null);
      this.daemonUpgradeCoordinator.clearIfTargetVersionMatches(this.daemonVersion, {
        migrationPending: isLegacyControlledBridgeEligible,
      });
      this.resetAutoUpgradeAttempts(null);
      return null;
    }
    // Attempt bookkeeping belongs to one target: a new server version is a new
    // lifecycle, whatever happened to the previous one.
    if (this.autoUpgradeAttemptTarget !== targetVersion) {
      this.resetAutoUpgradeAttempts(targetVersion);
    }
    const attempts = this.autoUpgradeAttempts;
    const lastAttemptAt = this.autoUpgradeLastAttemptAt;
    const retryAfterMs = attempts > 0 ? controlledNodeUpgradeRetryDelayMs(attempts) : 0;
    const retryRemainingMs = lastAttemptAt === null ? 0 : lastAttemptAt + retryAfterMs - now;
    if (this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.FAILED) {
      // A persisted failure blocks only this exact target, and only until the
      // bounded retry is due. Loaded from the DB (no in-memory attempt) it is
      // due immediately, so a node can never be stranded by an old failure.
      if (retryRemainingMs > 0) {
        this.scheduleAutoUpgradeRetry(retryRemainingMs);
        this.logAutoUpgradeWait(targetVersion, CONTROLLED_NODE_UPGRADE_WAIT_REASON.RETRY_BACKOFF);
        return null;
      }
      this.daemonUpgradeCoordinator.releaseTerminalBlock(targetVersion, now);
      // A delivered-but-never-completed attempt leaves a `sent` lifecycle
      // instead of a terminal block; its backoff is over too (no-op otherwise).
      this.daemonUpgradeCoordinator.prepareRetryAfterDaemonRestart(now);
    } else if (attempts > 0 && this.daemonUpgradeCoordinator.sentLifecycleFor(targetVersion)) {
      // Delivered earlier, yet the daemon authenticated again still on the old
      // version: the install did not complete. Offer it again, but only after
      // the bounded backoff for this attempt count, so a daemon that restarts
      // without upgrading cannot be asked on every reconnect.
      if (retryRemainingMs > 0) {
        // A controlled node keeps its established behavior (offered again on its
        // next reconnect after the backoff); a full daemon, which may stay
        // connected for days, gets the retry scheduled for it.
        if (this.daemonNodeRole === NODE_ROLE.FULL) {
          this.scheduleAutoUpgradeRetry(retryRemainingMs);
          this.setAutoUpgradeState(
            CONTROLLED_NODE_UPGRADE_STATUS.FAILED,
            targetVersion,
            CONTROLLED_NODE_UPGRADE_WAIT_REASON.VERSION_UNCHANGED_AFTER_UPGRADE,
          );
          this.logAutoUpgradeWait(targetVersion, CONTROLLED_NODE_UPGRADE_WAIT_REASON.VERSION_UNCHANGED_AFTER_UPGRADE);
          return null;
        }
      } else {
        this.daemonUpgradeCoordinator.prepareRetryAfterDaemonRestart(now);
      }
    }
    this.setAutoUpgradeState(
      this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
        ? CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
        : CONTROLLED_NODE_UPGRADE_STATUS.AVAILABLE,
      targetVersion,
      this.autoUpgradeReason,
    );
    const result = this.requestDaemonUpgrade({
      targetVersion,
      source: DAEMON_UPGRADE_SOURCE.AUTO,
    });
    if (result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT) {
      this.lastLoggedAutoUpgradeWait = null;
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING, targetVersion, null);
    } else if (result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE
      || result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.BACKOFF) {
      const failed = result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.BACKOFF;
      const reason = result.reason ?? this.daemonUpgradeNotReadyReason() ?? null;
      this.setAutoUpgradeState(
        failed ? CONTROLLED_NODE_UPGRADE_STATUS.FAILED : CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
        targetVersion,
        reason,
      );
      this.logAutoUpgradeWait(targetVersion, reason);
    } else {
      // already_in_progress / suppressed / anything else: still say why nothing was sent.
      this.logAutoUpgradeWait(targetVersion, result.reason ?? result.deliveryStatus);
    }
    return result;
  }

  /** Log a held-back upgrade once per distinct reason, never per flush. */
  private logAutoUpgradeWait(targetVersion: string | null, reason: string | null): void {
    const key = `${targetVersion ?? 'none'}:${reason ?? 'unknown'}`;
    if (this.lastLoggedAutoUpgradeWait === key) return;
    this.lastLoggedAutoUpgradeWait = key;
    logger.info({
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      targetVersion,
      reason,
    }, 'daemon auto-upgrade is being held back');
  }

  private resetAutoUpgradeAttempts(targetVersion: string | null): void {
    this.autoUpgradeAttemptTarget = targetVersion;
    this.autoUpgradeAttempts = 0;
    this.autoUpgradeLastAttemptAt = null;
    if (targetVersion === null) this.clearAutoUpgradeRetryTimer();
  }

  private clearAutoUpgradeRetryTimer(): void {
    if (this.autoUpgradeRetryTimer) clearTimeout(this.autoUpgradeRetryTimer);
    this.autoUpgradeRetryTimer = null;
    this.autoUpgradeNextRetryAt = null;
  }

  /** Count one delivered upgrade command for the current target. */
  private noteAutoUpgradeSent(message: Record<string, unknown>, now = Date.now()): void {
    this.daemonUpgradeSentGeneration = this.daemonGeneration;
    // A full daemon's manual upgrade is the operator's own action and must not
    // advance the automatic trigger's failure backoff (and vice versa).
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED && message.source === DAEMON_UPGRADE_SOURCE.MANUAL) return;
    const target = typeof message.targetVersion === 'string' ? message.targetVersion : this.autoUpgradeTargetVersion;
    if (!target) return;
    if (this.autoUpgradeAttemptTarget !== target) this.resetAutoUpgradeAttempts(target);
    this.autoUpgradeAttempts += 1;
    this.autoUpgradeLastAttemptAt = now;
  }

  private recordAutoUpgradeFailure(targetVersion: string, reason: string, now = Date.now()): void {
    this.daemonUpgradeCoordinator.blockTargetAfterTerminalFailure(targetVersion, now);
    if (this.autoUpgradeAttemptTarget !== targetVersion) {
      this.resetAutoUpgradeAttempts(targetVersion);
      this.autoUpgradeAttempts = 1;
    }
    this.autoUpgradeLastAttemptAt = now;
    const retryInMs = controlledNodeUpgradeRetryDelayMs(Math.max(this.autoUpgradeAttempts, 1));
    this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.FAILED, targetVersion, reason);
    logger.warn({
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      targetVersion,
      reason,
      attempts: this.autoUpgradeAttempts,
      retryInMs,
    }, 'daemon upgrade failed; the same target is retried after a backoff');
    this.scheduleAutoUpgradeRetry(retryInMs);
  }

  /**
   * Synchronize the server's per-connection auto-upgrade latch with live
   * `autoUpgradeEnabled` telemetry from the daemon so `imcodes config
   * auto-upgrade off|on` takes effect on the same WebSocket without a restart
   * or reconnect. Legacy daemons omit `autoUpgradeEnabled`, preserving the
   * connection-scoped latch until reconnect.
   */
  private syncDaemonAutoUpgradeLiveOptOut(msg: Record<string, unknown>): void {
    if (this.daemonNodeRole !== NODE_ROLE.FULL) return;
    if (typeof msg.autoUpgradeEnabled !== 'boolean') return;

    if (msg.autoUpgradeEnabled === false) {
      const wasLatched = this.autoUpgradeDisabledOnDaemon;
      this.autoUpgradeDisabledOnDaemon = true;
      this.clearAutoUpgradeRetryTimer();
      const targetVersion = process.env.APP_VERSION;
      if (
        !wasLatched
        && !isDaemonAutoUpgradeDisabledByEnv()
        && this.autoUpgradeStatus !== CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
        && this.autoUpgradeStatus !== CONTROLLED_NODE_UPGRADE_STATUS.FAILED
        && targetVersion
        && targetVersion !== '0.0.0'
        && isDaemonAutoUpgradeAvailable(this.daemonVersion, targetVersion)
      ) {
        this.setAutoUpgradeState(
          CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
          targetVersion,
          DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED,
        );
      }
      return;
    }

    if (!this.autoUpgradeDisabledOnDaemon) return;
    this.autoUpgradeDisabledOnDaemon = false;
    this.lastLoggedAutoUpgradeWait = null;
    if (
      this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED
      && this.autoUpgradeReason === DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED
    ) {
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.CURRENT, null, null);
    }
    this.maybeAutoUpgradeDaemon();
    if (this.daemonWs && this.authenticated) {
      this.flushPendingDaemonUpgrade(this.daemonWs);
    }
  }

  private scheduleAutoUpgradeRetry(delayMs: number): void {
    if (this.autoUpgradeRetryTimer || !this.daemonWs) return;
    const ws = this.daemonWs;
    const generation = this.daemonGeneration;
    const waitMs = Math.max(1_000, delayMs);
    this.autoUpgradeNextRetryAt = Date.now() + waitMs;
    this.autoUpgradeRetryTimer = setTimeout(() => {
      this.autoUpgradeRetryTimer = null;
      this.autoUpgradeNextRetryAt = null;
      if (this.daemonWs !== ws || this.daemonGeneration !== generation || !this.authenticated) return;
      this.maybeAutoUpgradeDaemon();
      this.flushPendingDaemonUpgrade(ws);
    }, waitMs);
    (this.autoUpgradeRetryTimer as { unref?: () => void }).unref?.();
  }

  private sendDaemonUpgradeBlockedAck(
    ws: WebSocket,
    failureId: string | null,
    disposition: DaemonUpgradeBlockedAckDisposition,
  ): void {
    if (!failureId && this.daemonNodeRole !== NODE_ROLE.CONTROLLED) return;
    try {
      ws.send(JSON.stringify({
        type: DAEMON_MSG.UPGRADE_BLOCKED_ACK,
        ...(failureId ? { failureId } : {}),
        disposition,
      }));
    } catch {
      // The daemon retains the blocker until it receives this ACK and will
      // replay it after reconnect, rebuilding the coordinator gate.
    }
  }

  private hasSeenUpgradeBlockedFailure(failureId: string, now = Date.now()): boolean {
    const seenAt = this.seenUpgradeBlockedFailures.get(failureId);
    return seenAt !== undefined && now - seenAt <= DAEMON_UPGRADE_BLOCKED_FAILURE_DEDUP_TTL_MS;
  }

  private rememberUpgradeBlockedFailure(failureId: string, now = Date.now()): void {
    for (const [id, seenAt] of this.seenUpgradeBlockedFailures) {
      if (now - seenAt > DAEMON_UPGRADE_BLOCKED_FAILURE_DEDUP_TTL_MS) {
        this.seenUpgradeBlockedFailures.delete(id);
      }
    }
    this.seenUpgradeBlockedFailures.set(failureId, now);
    while (this.seenUpgradeBlockedFailures.size > DAEMON_UPGRADE_BLOCKED_FAILURE_DEDUP_MAX) {
      const oldest = this.seenUpgradeBlockedFailures.keys().next().value as string | undefined;
      if (!oldest) break;
      this.seenUpgradeBlockedFailures.delete(oldest);
    }
  }

  /**
   * A manual command was written to an earlier connection and the daemon is
   * back on this one, still lagging: it did not (or could not) upgrade. Leaving
   * that lifecycle `sent` answered every later request `already_in_progress`
   * forever, so release it; the operator can confirm again and the automatic
   * trigger (with its own attempt/backoff counters) takes over meanwhile.
   */
  private releaseManualUpgradeSentToEarlierConnection(): void {
    if (this.daemonNodeRole !== NODE_ROLE.FULL) return;
    const lifecycle = this.daemonUpgradeCoordinator.snapshot();
    if (lifecycle?.status === 'sent'
      && lifecycle.source === DAEMON_UPGRADE_SOURCE.MANUAL
      && this.daemonUpgradeSentGeneration !== null
      && this.daemonUpgradeSentGeneration !== this.daemonGeneration) {
      this.daemonUpgradeCoordinator.releaseSentLifecycle();
    }
  }

  requestDaemonUpgrade(input: {
    targetVersion?: unknown;
    source?: DaemonUpgradeSource;
    /** Operator-confirmed forced upgrade; only honored for source manual. */
    force?: boolean;
    isStillCurrent?: () => boolean;
  } = {}): RequestDaemonUpgradeResult {
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !this.controlledNodeArtifactAvailable) {
      this.clearControlledNodeUnavailableUpgradeState();
      return {
        ok: false,
        ...(typeof input.targetVersion === 'string' && input.targetVersion ? { targetVersion: input.targetVersion } : {}),
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE,
        reason: this.controlledNodeArtifactUnavailableReason ?? 'executable_not_built',
      };
    }
    const controlledTransition = evaluateWindowsControlledNodeTransition({
      nodeRole: this.daemonNodeRole,
      os: this.daemonControlledOs,
      daemonVersion: this.daemonVersion,
    });
    if (
      controlledTransition.required
      && (
        !this.controlledNodeArtifactTargetVersion
        || (input.targetVersion !== undefined && input.targetVersion !== this.controlledNodeArtifactTargetVersion)
      )
    ) {
      return {
        ok: false,
        ...(typeof input.targetVersion === 'string' && input.targetVersion ? { targetVersion: input.targetVersion } : {}),
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE,
        reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
      };
    }
    this.releaseManualUpgradeSentToEarlierConnection();
    const requestSource = input.source ?? DAEMON_UPGRADE_SOURCE.MANUAL;
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && requestSource === DAEMON_UPGRADE_SOURCE.MANUAL
      && !this.requiresLegacyWindowsUpgradeRescue()
      && (
        this.upgradeLatchRescueRequiredGeneration === this.daemonGeneration
        || this.autoUpgradeReason === CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESTART_FAILED
        || this.autoUpgradeReason === CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESTART_BACKOFF
        || this.autoUpgradeReason === CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESCUE_PENDING
      )
    ) {
      this.resetLegacyUpgradeRescueForGeneration(this.daemonGeneration);
      this.legacyUpgradeRestartThrottle = null;
    }
    const targetVersion = input.targetVersion === undefined && this.daemonNodeRole === NODE_ROLE.CONTROLLED
      ? (this.controlledNodeArtifactTargetVersion ?? undefined)
      : input.targetVersion;
    const preRequestSnapshot = this.daemonUpgradeCoordinator.snapshot();
    const result = this.daemonUpgradeCoordinator.request({
      targetVersion,
      source: requestSource,
      force: input.force === true,
      skipPublicationGate: this.daemonNodeRole === NODE_ROLE.CONTROLLED,
      isDaemonReady: (context) => this.isDaemonReadyForUpgrade(context),
      isStillCurrent: input.isStillCurrent,
      send: (message) => {
        this.noteAutoUpgradeSent(message);
        this.sendDirectToDaemon(message);
      },
    });
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && requestSource === DAEMON_UPGRADE_SOURCE.MANUAL
      && !this.requiresLegacyWindowsUpgradeRescue()
      && result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT
      && preRequestSnapshot?.status === 'sent'
      && preRequestSnapshot.lastSentAt !== null
      && Date.now() - preRequestSnapshot.lastSentAt < CONTROLLED_NODE_UPGRADE_HANDOFF_TIMEOUT_MS
    ) {
      this.controlledUpgradeManualSupersededAt = preRequestSnapshot.lastSentAt;
    } else if (result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT) {
      this.controlledUpgradeManualSupersededAt = null;
    }
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && (input.source ?? DAEMON_UPGRADE_SOURCE.MANUAL) === DAEMON_UPGRADE_SOURCE.MANUAL) {
      this.setAutoUpgradeState(
        result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT
          ? CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
          : result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.BACKOFF
            ? CONTROLLED_NODE_UPGRADE_STATUS.FAILED
            : CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
        result.targetVersion ?? this.autoUpgradeTargetVersion,
        result.reason ?? (
          result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE
            ? this.daemonUpgradeNotReadyReason({ force: input.force === true })
            : null
        ),
      );
    }
    if (
      result.ok
      && result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE
      && this.needsLegacyWindowsUpgradeRescue()
    ) {
      this.ensureLegacyWindowsUpgradeRescue();
      return { ...result, deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PREPARING_RESCUE };
    }
    return result;
  }

  daemonUpgradeStatus() {
    return {
      currentVersion: this.daemonVersion,
      upgrade: this.daemonUpgradeCoordinator.snapshot(),
      autoUpgrade: this.daemonAutoUpgradeView(),
    };
  }

  /**
   * Server-driven upgrade status of a FULL daemon for the status card: what the
   * automatic trigger is doing and why it is waiting. Null while the daemon is
   * current or the role has its own surface (controlled nodes persist theirs).
   */
  private daemonAutoUpgradeView(): DaemonAutoUpgradeView | null {
    if (this.daemonNodeRole !== NODE_ROLE.FULL || !this.authenticated) return null;
    if (this.autoUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.CURRENT
      || !isDaemonAutoUpgradeAvailable(this.daemonVersion, process.env.APP_VERSION)) return null;
    return {
      status: this.autoUpgradeStatus,
      reason: this.autoUpgradeReason,
      targetVersion: this.autoUpgradeTargetVersion,
      nextRetryAt: this.autoUpgradeNextRetryAt,
    };
  }

  private flushPendingDaemonUpgrade(ws: WebSocket): RequestDaemonUpgradeResult | null {
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !this.controlledNodeArtifactAvailable) {
      this.clearControlledNodeUnavailableUpgradeState();
      return null;
    }
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.controlledNodeTransitionDbWritePendingGeneration === this.daemonGeneration
    ) {
      return null;
    }
    const result = this.daemonUpgradeCoordinator.flushPending({
      skipPublicationGate: this.daemonNodeRole === NODE_ROLE.CONTROLLED,
      isDaemonReady: (context) => this.isDaemonReadyForUpgrade(context),
      isStillCurrent: () => this.daemonWs === ws && this.authenticated,
      send: (message) => {
        this.noteAutoUpgradeSent(message);
        this.sendDirectToDaemon(message);
      },
    });
    if (
      result?.ok
      && result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE
      && this.needsLegacyWindowsUpgradeRescue()
    ) {
      this.ensureLegacyWindowsUpgradeRescue();
      return { ...result, deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PREPARING_RESCUE };
    }
    if (result?.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT) {
      if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
        this.setAutoUpgradeState(
          CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING,
          result.targetVersion ?? this.autoUpgradeTargetVersion,
          null,
        );
      }
      logger.info({
        serverId: this.serverId,
        targetVersion: result.targetVersion,
        upgradeId: result.upgradeId,
      }, 'Flushed pending daemon.upgrade after daemon auth');
    } else if (
      result?.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE
      && this.daemonNodeRole === NODE_ROLE.CONTROLLED
    ) {
      const reason = this.daemonUpgradeNotReadyReason();
      const target = result.targetVersion ?? this.autoUpgradeTargetVersion;
      this.setAutoUpgradeState(CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED, target, reason);
      if (target) this.logAutoUpgradeWait(target, reason);
    } else if (result?.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION) {
      logger.info({
        serverId: this.serverId,
        targetVersion: result.targetVersion,
        nextAttemptAt: result.nextAttemptAt,
      }, 'Pending daemon.upgrade is waiting for npm publication');
    }
    return result;
  }

  private isDaemonReadyForUpgrade(options?: { force?: boolean }): boolean {
    return this.daemonUpgradeNotReadyReason(options) === null;
  }

  /**
   * Why an upgrade cannot be sent right now, or null when it can. A controlled
   * node hosts no agent sessions and never publishes a `session_list`, so the
   * absence of a snapshot means "nothing to interrupt", not "unknown": only a
   * dispatch in flight or a session the node itself reports as busy holds the
   * upgrade back. Requiring a snapshot kept every controlled node deferred
   * forever, with no reason shown.
   */
  private daemonUpgradeNotReadyReason(options?: { force?: boolean }): string | null {
    if (!this.daemonWs || !this.authenticated || this.authPromise !== null) {
      return CONTROLLED_NODE_UPGRADE_WAIT_REASON.DAEMON_NOT_READY;
    }
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.controlledNodeTransitionDbWritePendingGeneration === this.daemonGeneration
    ) {
      return CONTROLLED_NODE_UPGRADE_WAIT_REASON.DAEMON_VERSION_UNKNOWN;
    }
    const syncReady = this.upgradeBlockedSyncRequiredGeneration !== this.daemonGeneration
      || this.upgradeBlockedSyncCompleteGeneration === this.daemonGeneration;
    if (!syncReady) return CONTROLLED_NODE_UPGRADE_WAIT_REASON.BLOCKED_SYNC_PENDING;
    if (
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.daemonControlledAbiProfile === CONTROLLED_NODE_ABI_EDGE
      && this.controlledNodeHeartbeatAckedGeneration !== this.daemonGeneration
    ) {
      return CONTROLLED_NODE_UPGRADE_WAIT_REASON.HEARTBEAT_ACK_PENDING;
    }
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && this.hasAuthoritativeBusySession()) {
      return DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY;
    }
    if (
      this.hasActiveRemoteDesktopSessions()
      && !(this.daemonNodeRole === NODE_ROLE.FULL && options?.force === true)
    ) {
      return DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY;
    }
    if (this.needsLegacyWindowsUpgradeRescue()) return CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESCUE_PENDING;
    return null;
  }

  private requiresLegacyWindowsUpgradeRescue(): boolean {
    return this.canPrepareWindowsUpgradeRescue()
      && !this.controlledNodeCapabilities.has(CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY);
  }

  private canPrepareWindowsUpgradeRescue(): boolean {
    return this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && (this.daemonControlledOs === CONTROLLED_NODE_OS_WIN || this.daemonControlledOs === null);
  }

  private needsLegacyWindowsUpgradeRescue(): boolean {
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED && !this.controlledNodeArtifactAvailable) {
      return false;
    }
    if (this.hasActiveRemoteDesktopSessions()) {
      return false;
    }
    return (this.requiresLegacyWindowsUpgradeRescue()
      || this.upgradeLatchRescueRequiredGeneration === this.daemonGeneration)
      && this.legacyUpgradeRescuePreparedGeneration !== this.daemonGeneration;
  }

  private armWindowsUpgradeLatchRescue(): void {
    if (!this.canPrepareWindowsUpgradeRescue()) return;
    const generation = this.daemonGeneration;
    this.upgradeLatchRescueRequiredGeneration = generation;
    if (
      this.legacyUpgradeRescuePreparedGeneration === generation
      && this.legacyUpgradeRescuePreparation?.generation === generation
      && this.legacyUpgradeRescuePreparation.preparedRescueId
    ) {
      if (this.daemonWs && !this.legacyUpgradeRescuePreparation.restartInFlight && !this.legacyUpgradeRescuePreparation.restartTimer) {
        this.ensureLegacyWindowsUpgradeRestart(this.daemonWs);
      }
      return;
    }
    this.legacyUpgradeRescuePreparedGeneration = null;
    if (!this.legacyUpgradeRescuePreparation || this.legacyUpgradeRescuePreparation.generation !== generation) {
      this.legacyUpgradeRescuePreparation = {
        generation,
        attempts: 0,
        inFlight: false,
        timer: null,
        preparedRescueId: null,
        restartAttempts: 0,
        restartInFlight: false,
        restartTimer: null,
      };
    }
    this.ensureLegacyWindowsUpgradeRescue();
  }

  private resetLegacyUpgradeRescueForGeneration(generation: number): void {
    if (this.legacyUpgradeRescuePreparation?.timer) {
      clearTimeout(this.legacyUpgradeRescuePreparation.timer);
    }
    if (this.legacyUpgradeRescuePreparation?.restartTimer) {
      clearTimeout(this.legacyUpgradeRescuePreparation.restartTimer);
    }
    this.upgradeLatchRescueRequiredGeneration = null;
    this.controlledUpgradeManualSupersededAt = null;
    this.legacyUpgradeRescuePreparation = this.requiresLegacyWindowsUpgradeRescue()
      ? {
        generation,
        attempts: 0,
        inFlight: false,
        timer: null,
        preparedRescueId: null,
        restartAttempts: 0,
        restartInFlight: false,
        restartTimer: null,
      }
      : null;
    this.legacyUpgradeRescuePreparedGeneration = this.requiresLegacyWindowsUpgradeRescue()
      ? null
      : generation;
  }

  private async persistLegacyUpgradeRescueAudit(
    action: (typeof CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION)[keyof typeof CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION],
    details: Record<string, unknown>,
  ): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('legacy_upgrade_rescue_audit_database_unavailable');
    const inserted = await db.execute(
      'INSERT INTO audit_log (id, user_id, server_id, action, details, ip, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [
        randomHex(16),
        this.daemonOwnerUserId,
        this.serverId,
        action,
        JSON.stringify(details),
        null,
        Date.now(),
      ],
    );
    if (inserted.changes !== 1) throw new Error('legacy_upgrade_rescue_audit_not_persisted');
  }

  /**
   * Legacy Windows nodes already understand MACHINE_EXEC but run an unsafe
   * first-generation replacement script. Install and verify an independent
   * rescue task on the exact live socket generation before releasing the
   * coordinator's pending daemon.upgrade.
   */
  private ensureLegacyWindowsUpgradeRescue(): void {
    if (!this.needsLegacyWindowsUpgradeRescue()) return;
    const state = this.legacyUpgradeRescuePreparation;
    const ws = this.daemonWs;
    const generation = this.daemonGeneration;
    if (!state || state.generation !== generation || state.inFlight || state.timer || !ws) return;
    state.inFlight = true;
    state.attempts += 1;
    const rescueId = randomUUID();
    const prepared = buildLegacyWindowsUpgradeRescueCommand(rescueId);
    const correlationId = `upgrade-rescue-${rescueId}`;
    const checked = validateMachineExecFrame({
      type: DAEMON_COMMAND_TYPES.MACHINE_EXEC,
      correlationId,
      idempotencyKey: correlationId,
      command: prepared.command,
      shell: 'powershell',
      timeoutMs: LEGACY_WINDOWS_UPGRADE_RESCUE_EXEC_TIMEOUT_MS,
    });
    if (!checked.ok) {
      state.inFlight = false;
      logger.error({ serverId: this.serverId, error: checked.error }, 'Legacy upgrade rescue command failed local validation');
      return;
    }

    void (async () => {
      await this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.INTENT, {
        generation,
        rescueId,
        attempt: state.attempts,
        commandSha256: prepared.commandSha256,
      });
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || !this.needsLegacyWindowsUpgradeRescue()
      ) throw new Error('legacy_upgrade_rescue_generation_changed_before_dispatch');
      const pending = registerPendingExec(
        this.serverId,
        correlationId,
        generation,
        LEGACY_WINDOWS_UPGRADE_RESCUE_EXEC_TIMEOUT_MS + 30_000,
      );
      const sent = this.trySendMachineExec(
        JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC, ...checked.value }),
        generation,
      );
      if (sent !== 'sent') {
        cancelPendingExec(correlationId);
        throw new Error(`legacy_upgrade_rescue_${sent}`);
      }
      const result = await pending;
      if (!result) throw new Error('legacy_upgrade_rescue_result_missing');
      if (
        result.ok !== true
        || result.exitCode !== 0
        || result.timedOut === true
        || result.truncated === true
        || result.error !== undefined
        || result.stderr.trim() !== ''
        || result.stdout.trim() !== prepared.expectedStdout
      ) throw new Error('legacy_upgrade_rescue_verification_failed');
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || !this.needsLegacyWindowsUpgradeRescue()
      ) throw new Error('legacy_upgrade_rescue_generation_changed_after_dispatch');
      this.legacyUpgradeRescuePreparedGeneration = generation;
      state.preparedRescueId = rescueId;
      await this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESULT, {
        generation,
        rescueId,
        attempt: state.attempts,
        outcome: 'prepared',
      });
      state.inFlight = false;
      if (this.upgradeLatchRescueRequiredGeneration === generation) {
        this.ensureLegacyWindowsUpgradeRestart(ws);
      } else {
        this.flushPendingDaemonUpgrade(ws);
      }
    })().catch((error) => {
      state.inFlight = false;
      void this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESULT, {
        generation,
        rescueId,
        attempt: state.attempts,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'legacy_upgrade_rescue_failed',
      }).catch((auditError) => logger.error({ auditError, serverId: this.serverId }, 'Legacy upgrade rescue result audit failed'));
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || !this.needsLegacyWindowsUpgradeRescue()
      ) return;
      const retryMs = Math.min(
        LEGACY_UPGRADE_RESCUE_RETRY_MAX_MS,
        LEGACY_UPGRADE_RESCUE_RETRY_BASE_MS * (2 ** Math.min(4, state.attempts - 1)),
      );
      logger.warn({ error, serverId: this.serverId, retryMs }, 'Legacy Windows upgrade rescue preparation failed; keeping old node online');
      state.timer = setTimeout(() => {
        state.timer = null;
        this.ensureLegacyWindowsUpgradeRescue();
      }, retryMs);
      state.timer.unref?.();
    });
  }

  /**
   * A deployed legacy runtime keeps `upgradeInFlight` true after it successfully
   * schedules a detached task, even when that task later fails before replacing
   * the process. Once the same generation reports `already_in_progress`, use a
   * separately verified SYSTEM task to restart only the node process. The
   * rescue backup remains armed and the replacement generation receives the
   * ordinary signed artifact upgrade again.
   */
  private ensureLegacyWindowsUpgradeRestart(ws: WebSocket): void {
    const state = this.legacyUpgradeRescuePreparation;
    const generation = this.daemonGeneration;
    if (
      !state
      || state.generation !== generation
      || this.daemonWs !== ws
      || !this.authenticated
      || this.legacyUpgradeRescuePreparedGeneration !== generation
      || !state.preparedRescueId
      || state.restartInFlight
      || state.restartTimer
    ) return;

    const targetVersion = process.env.APP_VERSION;
    if (!targetVersion || targetVersion === '0.0.0') return;
    if (this.hasActiveRemoteDesktopSessions()) {
      state.restartDeferredWhileBusy = true;
      this.setAutoUpgradeState(
        CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
        targetVersion,
        DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      );
      this.logAutoUpgradeWait(targetVersion, DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY);
      return;
    }
    state.restartDeferredWhileBusy = false;

    // A node that disconnects every time the restart command runs starts a
    // brand new generation on each reconnect; `state` above was just rebuilt
    // from scratch for that generation, so its own restartAttempts cannot
    // carry a backoff across the disconnect. `legacyUpgradeRestartThrottle`
    // is the persistent, cross-generation source of truth for that backoff.
    const previousRestartThrottle = this.legacyUpgradeRestartThrottle
      ? { ...this.legacyUpgradeRestartThrottle }
      : null;
    const previousStateRestartAttempts = state.restartAttempts;
    const { attempts, waitMs } = resolveLegacyWindowsUpgradeRestartAttempt(
      this.legacyUpgradeRestartThrottle,
      targetVersion,
      Date.now(),
    );
    if (waitMs > 0) {
      state.restartAttempts = attempts;
      // The previous restart did not clear the latch: say why nothing happens until the schedule allows another.
      this.setAutoUpgradeState(
        CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
        targetVersion,
        CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESTART_BACKOFF,
      );
      this.logAutoUpgradeWait(targetVersion, CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESTART_BACKOFF);
      state.restartTimer = setTimeout(() => {
        state.restartTimer = null;
        this.ensureLegacyWindowsUpgradeRestart(ws);
      }, waitMs);
      state.restartTimer.unref?.();
      return;
    }

    state.restartInFlight = true;
    state.restartAttempts = attempts;
    logger.info({
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      targetVersion,
      attempts,
      nextAttemptNotBeforeInMs: controlledNodeUpgradeRetryDelayMs(attempts),
    }, 'restarting a legacy Windows node to clear its stale upgrade-in-progress latch');
    this.legacyUpgradeRestartThrottle = {
      targetVersion,
      attempts,
      notBeforeMs: Date.now() + controlledNodeUpgradeRetryDelayMs(attempts),
    };
    const restartId = randomUUID();
    const correlationId = `upgrade-restart-${restartId}`;

    const scheduleRetry = (): void => {
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || this.legacyUpgradeRescuePreparedGeneration !== generation
      ) return;
      const retryMs = controlledNodeUpgradeRetryDelayMs(state.restartAttempts);
      if (this.legacyUpgradeRestartThrottle?.targetVersion === targetVersion) {
        this.legacyUpgradeRestartThrottle.notBeforeMs = Date.now() + retryMs;
      }
      state.restartTimer = setTimeout(() => {
        state.restartTimer = null;
        this.ensureLegacyWindowsUpgradeRestart(ws);
      }, retryMs);
      state.restartTimer.unref?.();
    };

    void (async () => {
      const expectedSignerSha256 = await resolveLegacyUpgradePublisherSigner(targetVersion);
      const prepared = buildLegacyWindowsUpgradeRestartCommand(
        state.preparedRescueId!,
        restartId,
        expectedSignerSha256,
      );
      const checked = validateMachineExecFrame({
        type: DAEMON_COMMAND_TYPES.MACHINE_EXEC,
        correlationId,
        idempotencyKey: correlationId,
        command: prepared.command,
        shell: 'powershell',
        timeoutMs: LEGACY_WINDOWS_UPGRADE_RESTART_EXEC_TIMEOUT_MS,
      });
      if (!checked.ok) throw new Error(`legacy_upgrade_restart_command_${checked.error}`);
      await this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESTART_INTENT, {
        generation,
        rescueId: state.preparedRescueId,
        restartId,
        attempt: state.restartAttempts,
        commandSha256: prepared.commandSha256,
      });
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || this.legacyUpgradeRescuePreparedGeneration !== generation
      ) throw new Error('legacy_upgrade_restart_generation_changed_before_dispatch');
      if (this.hasActiveRemoteDesktopSessions()) {
        this.legacyUpgradeRestartThrottle = previousRestartThrottle;
        state.restartAttempts = previousStateRestartAttempts;
        state.restartInFlight = false;
        state.restartDeferredWhileBusy = true;
        this.setAutoUpgradeState(
          CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
          targetVersion,
          DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
        );
        this.logAutoUpgradeWait(targetVersion, DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY);
        void this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESTART_RESULT, {
          generation,
          rescueId: state.preparedRescueId,
          restartId,
          attempt: previousStateRestartAttempts,
          outcome: 'deferred',
          reason: 'remote_desktop_busy',
        }).catch((auditError) => logger.error({ auditError, serverId: this.serverId }, 'Legacy upgrade restart result audit failed'));
        return;
      }
      // Idempotent: a retry in the same generation (or a daemon.upgrade re-sent to the still-latched
      // node meanwhile) is put back to `pending_offline` again, never an error.
      if (this.daemonUpgradeCoordinator.prepareForLatchRescueRestart() === 'blocked') {
        throw new Error('legacy_upgrade_restart_target_blocked');
      }
      const pending = registerPendingExec(
        this.serverId,
        correlationId,
        generation,
        LEGACY_WINDOWS_UPGRADE_RESTART_EXEC_TIMEOUT_MS + 30_000,
      );
      const sent = this.trySendMachineExec(
        JSON.stringify({ type: DAEMON_COMMAND_TYPES.MACHINE_EXEC, ...checked.value }),
        generation,
      );
      if (sent !== 'sent') {
        cancelPendingExec(correlationId);
        throw new Error(`legacy_upgrade_restart_${sent}`);
      }
      const result = await pending;
      if (!result) throw new Error('legacy_upgrade_restart_result_missing');
      if (
        result.ok !== true
        || result.exitCode !== 0
        || result.timedOut === true
        || result.truncated === true
        || result.error !== undefined
        || result.stderr.trim() !== ''
        || result.stdout.trim() !== prepared.expectedStdout
      ) throw new Error('legacy_upgrade_restart_verification_failed');
      if (
        this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || this.legacyUpgradeRescuePreparedGeneration !== generation
      ) throw new Error('legacy_upgrade_restart_generation_changed_after_dispatch');
      await this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESTART_RESULT, {
        generation,
        rescueId: state.preparedRescueId,
        restartId,
        attempt: state.restartAttempts,
        outcome: 'scheduled',
      });
      state.restartInFlight = false;
      scheduleRetry();
    })().catch((error) => {
      state.restartInFlight = false;
      void this.persistLegacyUpgradeRescueAudit(CONTROLLED_NODE_UPGRADE_RESCUE_AUDIT_ACTION.RESTART_RESULT, {
        generation,
        rescueId: state.preparedRescueId,
        restartId,
        attempt: state.restartAttempts,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'legacy_upgrade_restart_failed',
      }).catch((auditError) => logger.error({ auditError, serverId: this.serverId }, 'Legacy upgrade restart result audit failed'));
      if (
        this.legacyUpgradeRescuePreparation !== state
        || this.daemonWs !== ws
        || this.daemonGeneration !== generation
        || !this.authenticated
        || this.legacyUpgradeRescuePreparedGeneration !== generation
      ) return;
      const retryInMs = controlledNodeUpgradeRetryDelayMs(state.restartAttempts);
      logger.warn({
        error,
        serverId: this.serverId,
        targetVersion,
        attempts: state.restartAttempts,
        retryInMs,
      }, 'Legacy Windows upgrade restart failed; keeping old node online');
      this.setAutoUpgradeState(
        CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED,
        targetVersion,
        CONTROLLED_NODE_UPGRADE_WAIT_REASON.LEGACY_RESTART_FAILED,
      );
      scheduleRetry();
    });
  }

  private sendDirectToDaemon(message: Record<string, unknown>): void {
    if (!this.daemonWs || !this.authenticated) return;
    try {
      this.daemonWs.send(JSON.stringify(message));
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to send daemon upgrade command');
    }
  }

  /**
   * The users behind this bridge's live connections: every browser socket (member, controlled-target and share-scoped alike) and the
   * daemon's owner. The account watcher (security/account-watch.ts) asks one status question for all of them.
   */
  collectLiveUserIds(into: Set<string>): void {
    for (const userId of this.browserUserIds.values()) into.add(userId);
    for (const session of this.tcpTunnelSessions) into.add(session.userId);
    for (const pending of this.pendingTcpTunnelRegistrations) into.add(pending.userId);
    if (this.daemonWs && this.daemonOwnerUserId) into.add(this.daemonOwnerUserId);
  }

  collectLiveCompanionConnections(): LiveCompanionConnectionEntry[] {
    const out: LiveCompanionConnectionEntry[] = [];
    for (const [ws, record] of this.browserCompanionProvenance) {
      const targetUserId = this.browserUserIds.get(ws);
      if (!targetUserId) continue;
      out.push({
        targetUserId,
        provenance: record.provenance,
        ...(record.targetIssuedAt !== undefined ? { targetIssuedAt: record.targetIssuedAt } : {}),
      });
    }
    for (const pending of this.pendingTcpTunnelRegistrations) {
      if (pending.revoked || !pending.companion) continue;
      out.push({
        targetUserId: pending.userId,
        provenance: pending.companion,
        ...(pending.targetIssuedAt !== undefined ? { targetIssuedAt: pending.targetIssuedAt } : {}),
      });
    }
    for (const session of this.tcpTunnelSessions) {
      if (session.closed || !session.companion) continue;
      out.push({
        targetUserId: session.userId,
        provenance: session.companion,
        ...(session.targetIssuedAt !== undefined ? { targetIssuedAt: session.targetIssuedAt } : {}),
      });
    }
    return out;
  }

  /**
   * Selectively close only live browser, share, pending/active TCP tunnel WS connections that were
   * derived from companion credentials matching `filter`. Never touches the target user's native
   * sessions or daemon connections.
   */
  closeCompanionSockets(filter: CompanionWsFilter, reason = COMPANION_REVOKED_WS_REASON): number {
    this.revokePendingTcpTunnelRegistrations(
      (p) => matchesCompanionFilter(
        p.companion ? { provenance: p.companion, targetIssuedAt: p.targetIssuedAt } : null,
        p.userId,
        filter,
      ),
      '403 Forbidden',
      ACCOUNT_WS_CLOSE_CODE,
      reason,
    );
    let closed = 0;
    for (const [ws, record] of [...this.browserCompanionProvenance]) {
      const userId = this.browserUserIds.get(ws);
      if (!matchesCompanionFilter(record, userId, filter)) continue;
      closed += 1;
      this.cleanupBrowserSocket(ws);
      try { ws.close(ACCOUNT_WS_CLOSE_CODE, reason); } catch { /* already closing */ }
    }
    for (const session of [...this.tcpTunnelSessions]) {
      if (!session.companion) continue;
      if (!matchesCompanionFilter(
        { provenance: session.companion, targetIssuedAt: session.targetIssuedAt },
        session.userId,
        filter,
      )) {
        continue;
      }
      closed += 1;
      this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, reason);
    }
    if (closed > 0) {
      this.maybeCleanup();
    }
    return closed;
  }

  closeTcpTunnelsForUsers(userIds: ReadonlySet<string>, code: number, reason: string): number {
    this.revokePendingTcpTunnelRegistrations(
      (p) => userIds.has(p.userId),
      code === ACCOUNT_WS_CLOSE_CODE && reason === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED ? '403 Forbidden' : '401 Unauthorized',
      code,
      reason,
      reason === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED ? JSON.stringify({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }) : undefined,
    );
    let closed = 0;
    for (const session of [...this.tcpTunnelSessions]) {
      if (!userIds.has(session.userId)) continue;
      closed += 1;
      this.closeTcpTunnelSession(session, code, reason);
    }
    return closed;
  }

  /**
   * End every live connection of users whose account may no longer act: their browser sockets, and the daemon whose owner they are.
   * Close code 4003 with the account's error code as the reason (the same code a revoked credential gets, which clients back off on).
   */
  closeConnectionsOfUsers(userIds: ReadonlySet<string>, reason: string): { browserSockets: number; daemon: boolean } {
    this.revokePendingTcpTunnelRegistrations(
      (p) => userIds.has(p.userId),
      '401 Unauthorized',
      ACCOUNT_WS_CLOSE_CODE,
      reason,
    );
    let browserSockets = 0;
    for (const [ws, userId] of [...this.browserUserIds]) {
      if (!userIds.has(userId)) continue;
      browserSockets += 1;
      this.cleanupBrowserSocket(ws);
      try { ws.close(ACCOUNT_WS_CLOSE_CODE, reason); } catch { /* already closing */ }
    }
    for (const session of [...this.tcpTunnelSessions]) {
      if (!userIds.has(session.userId)) continue;
      browserSockets += 1;
      this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, reason);
    }
    const daemon = Boolean(this.daemonWs && this.daemonOwnerUserId && userIds.has(this.daemonOwnerUserId));
    if (daemon) this.kickDaemon({ code: ACCOUNT_WS_CLOSE_CODE, reason });
    return { browserSockets, daemon };
  }

  /**
   * Close browser sockets whose session epoch precedes `userValidAfter.get(userId)` (e.g. password reset/change),
   * while preserving independent daemon connections.
   */
  closeBrowserSocketsForSessionReset(userValidAfter: ReadonlyMap<string, number>, reason = 'session_revoked'): number {
    let closed = 0;
    for (const [ws, userId] of [...this.browserUserIds]) {
      const minValidAfter = userValidAfter.get(userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      const socketEpoch = this.browserSessionEpochs.get(ws) ?? 0;
      if (socketEpoch >= minValidAfter) continue;
      closed += 1;
      this.cleanupBrowserSocket(ws);
      try { ws.close(ACCOUNT_WS_CLOSE_CODE, reason); } catch { /* already closing */ }
    }
    for (const pending of this.pendingTcpTunnelRegistrations) {
      const minValidAfter = userValidAfter.get(pending.userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      if (pending.sessionEpoch >= minValidAfter) continue;
      if (!pending.revoked) {
        pending.revoked = true;
        pending.revokedHttpStatus = '401 Unauthorized';
        pending.revokedCloseCode = ACCOUNT_WS_CLOSE_CODE;
        pending.revokedReason = reason;
      }
    }
    for (const session of [...this.tcpTunnelSessions]) {
      const minValidAfter = userValidAfter.get(session.userId);
      if (minValidAfter === undefined || minValidAfter <= 0) continue;
      if (session.sessionEpoch >= minValidAfter) continue;
      closed += 1;
      this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, reason);
    }
    return closed;
  }

  /** Force-close the daemon WebSocket. Use after token rotation to evict the stale connection, or `terminate: true` to hard-drop congested/broken sockets without waiting on close handshakes. */
  kickDaemon(close: { code: number; reason: string; terminate?: boolean } = { code: 4001, reason: 'token_rotated' }): void {
    if (this.daemonWs) {
      if (this.db) {
        void remoteDesktopConsentCancellation.daemonDisconnected(
          this.db,
          this.serverId,
          this.daemonGeneration,
        ).catch(() => {});
      }
      if (this.db && this.daemonOwnerUserId) {
        this.failDisconnectedCapabilityOperations(this.db, this.daemonOwnerUserId);
      }
      const closingWs = this.daemonWs;
      const closingGeneration = this.daemonGeneration;
      // Production WebSocket close is asynchronous. Drain request waiters and clear daemon socket identity
      // before closing tunnel sessions so abort paths never re-enter kickDaemon on send errors.
      this.rejectAllPendingFileTransfers('daemon_disconnected');
      for (const pending of this.pendingTerminalReplayRequests.values()) {
        clearTimeout(pending.timer);
      }
      this.pendingTerminalReplayRequests.clear();
      this.daemonWs = null;
      this.authenticated = false;
      this.taskPairEngineEnvDisabled = false;
      this.closeAllTcpTunnels(close.code, close.reason);
      this.clearPendingDaemonTunnelAbortsForGeneration(closingGeneration);
      if (close.terminate && typeof (closingWs as { terminate?: () => void }).terminate === 'function') {
        try { (closingWs as { terminate: () => void }).terminate(); } catch { /* ignore */ }
      } else {
        try { closingWs.close(close.code, close.reason); } catch { /* ignore */ }
      }
      this.clearAutoBootstrapVerifyRetryTimer();
      this.authPromise = null;
      this.credentialPromise = null;
      this.upgradeBlockedSyncRequiredGeneration = null;
      this.upgradeBlockedSyncCompleteGeneration = null;
      this.controlledNodeHeartbeatAckedGeneration = 0;
      this.cliControlRuntimeStatus = null;
      this.persistCliControlRuntimeStatus('unconfirmed');
      this.daemonP2pWorkflowCapabilities = null;
    this.pendingPreAuthDaemonHello = null;
      this.supportedSharedContextRuntimeBackends = null;
      this.controlledNodeCapabilities.clear();
      this.daemonControlledOs = null;
      this.daemonControlledArch = null;
      this.daemonControlledNodeId = null;
      this.daemonOwnerUserId = null;
      this.daemonClaimState = SERVER_CLAIM_STATE.CLAIMED;
      this.pendingClaimTransition = null;
      this.claimUpdatedSentGeneration = null;
      this.controlledNodeArtifactAvailable = true;
      this.controlledNodeArtifactUnavailableReason = null;
      this.resetLegacyUpgradeRescueForGeneration(this.daemonGeneration);
      this.remoteDesktopRouter.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED);
      if (close.code === 1001) {
        this.machineTerminalRouter.suspendDaemonGeneration(closingGeneration);
      } else {
        this.machineTerminalRouter.stopAll(MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED);
      }
    }
  }

  /**
   * Non-queueing, generation-bound send for `MACHINE_EXEC` (10.6). A one-shot
   * SYSTEM/root command MUST NEVER be buffered and replayed on a later connection
   * (that would execute it after the relay already reported an indeterminate
   * outcome). It is written to the socket ONLY when the connection is live and its
   * generation still matches the one the pending-RPC was bound to; otherwise it is
   * dropped and the caller reports `not_dispatched`.
   */
  trySendMachineExec(frameJson: string, expectedGeneration: number): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    try {
      this.daemonWs.send(frameJson);
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to send MACHINE_EXEC');
      return 'send_failed';
    }
  }

  /**
   * Non-queueing, generation- and capability-bound send for conditional FS mutations and their
   * companion stat/cleanup frames so stale frames never replay or hit a replacement daemon socket.
   */
  trySendGenerationBoundToDaemon(
    frameJson: string,
    expectedGeneration: number,
    requiredCapability?: string,
  ): 'sent' | 'offline' | 'generation_changed' | 'unsupported' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    if (requiredCapability && !this.hasDaemonCapability(requiredCapability)) return 'unsupported';
    try {
      this.daemonWs.send(this.adaptOutgoingDaemonMessage(frameJson));
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to send generation-bound daemon FS frame');
      return 'send_failed';
    }
  }

  /**
   * Non-queueing, generation-bound send for the node's sign-in secret. This
   * frame carries the only copy of a password in flight, so it must never be
   * queued for replay on a later connection: if the socket is not live right
   * now the caller reports failure and the operator retries deliberately.
   */
  trySendAutoUnlock(frameJson: string, expectedGeneration: number): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    try {
      this.daemonWs.send(frameJson);
      return 'sent';
    } catch (err) {
      // The frame is never logged: it contains the secret.
      logger.error({ serverId: this.serverId, err }, 'Failed to send CONTROLLED_NODE_AUTO_UNLOCK');
      return 'send_failed';
    }
  }

  /**
   * An install on the daemon's own computer: its remote-desktop worker, or the
   * controlled node, which runs as root there -- silently where its user may
   * sudo without a password. Only the daemon's owner may ask; someone it is
   * shared with could otherwise enrol a node on the owner's machine to their
   * own account. Never queued: an install that starts minutes later, on a
   * machine nobody is watching, is worse than none.
   */
  private forwardDaemonInstallRequest(userId: string, raw: string): void {
    if (!this.daemonOwnerUserId || userId !== this.daemonOwnerUserId) {
      logger.warn({ serverId: this.serverId }, 'Refused a remote-desktop install request from a non-owner');
      return;
    }
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN
      || this.daemonNodeRole === NODE_ROLE.CONTROLLED) return;
    try {
      this.daemonWs.send(raw);
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to forward a remote-desktop install request');
    }
  }

  /** Request same-version worker repair without queueing or replaying it. */
  tryInstallControlledNodeRemoteDesktopWorker(
    expectedGeneration: number,
  ): 'sent' | 'already_configuring' | 'not_installable' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    // Either platform's install offer. Checking only the Windows capability
    // refused the request from a macOS node that had just advertised it could
    // install -- the browser showed the button, the node was ready to act, and
    // the relay in between dropped it.
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED) return 'offline';
    if (!(this.hasDaemonCapability(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY)
      || this.hasDaemonCapability(REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY))) {
      if (this.hasDaemonCapability(REMOTE_DESKTOP_CONFIGURING_CAPABILITY)
        && !this.hasDaemonCapability(REMOTE_DESKTOP_CAPABILITY)
        && resolveRemoteDesktopSessionProfile([...this.controlledNodeCapabilities]) === null) {
        return 'already_configuring';
      }
      return 'not_installable';
    }
    try {
      this.daemonWs.send(JSON.stringify({ type: REMOTE_DESKTOP_INSTALL_MSG.REQUEST }));
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to request remote desktop worker repair');
      return 'send_failed';
    }
  }

  /** Request one independent worker refresh on an online controlled node. */
  tryRefreshControlledNodeRemoteDesktopWorker(expectedGeneration: number): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || !this.hasDaemonCapability(REMOTE_DESKTOP_CAPABILITY)
      || !this.hasDaemonCapability(CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY)) return 'offline';
    try {
      this.daemonWs.send(JSON.stringify({ type: CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST }));
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to request remote desktop worker refresh');
      return 'send_failed';
    }
  }

  /**
   * Ask a node to raise its own permission dialog. Never queued or replayed:
   * a prompt that appears minutes later, on a machine nobody is watching, is
   * worse than none -- the person who asked for it has gone.
   */
  tryRequestControlledNodeRemoteDesktopPermissions(expectedGeneration: number): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    if (this.daemonNodeRole !== NODE_ROLE.CONTROLLED) return 'offline';
    try {
      this.daemonWs.send(JSON.stringify({ type: REMOTE_DESKTOP_PERMISSION_MSG.REQUEST }));
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to request remote desktop permissions');
      return 'send_failed';
    }
  }

  /** Non-queueing, generation-bound send for typed Computer Use calls. */
  trySendComputerUse(frameJson: string, expectedGeneration: number): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    try {
      this.daemonWs.send(frameJson);
      return 'sent';
    } catch (err) {
      logger.error({ serverId: this.serverId, err }, 'Failed to send COMPUTER_USE');
      return 'send_failed';
    }
  }

  /** Direct-transfer signaling is connection-bound and must never enter the replay queue. */
  private trySendDirectFileTransfer(message: Record<string, unknown>, expectedGeneration: number): boolean {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (this.daemonGeneration !== expectedGeneration || this.daemonNodeRole !== NODE_ROLE.FULL) return false;
    try {
      this.daemonWs.send(JSON.stringify(message));
      return true;
    } catch (error) {
      logger.warn({ error, serverId: this.serverId, type: message.type }, 'Direct file transfer signaling send failed');
      return false;
    }
  }

  /** Remote desktop signaling is capability-gated, generation-bound, and never queued. */
  private trySendRemoteDesktop(message: Record<string, unknown>, expectedGeneration: number): boolean {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (this.daemonGeneration !== expectedGeneration
      || !this.daemonAdvertisesRemoteDesktopProfile()) return false;
    try {
      this.daemonWs.send(JSON.stringify(message));
      return true;
    } catch {
      incrementCounter('remote_desktop.signaling_send_failed', { type: String(message.type ?? 'unknown') });
      return false;
    }
  }

  /** Interactive terminal frames are capability-gated, generation-bound, and never queued. */
  private trySendMachineTerminal(message: Record<string, unknown>, expectedGeneration: number): boolean {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (this.daemonGeneration !== expectedGeneration
      || this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || !this.hasDaemonCapability(MACHINE_TERMINAL_CAPABILITY)) {
      return false;
    }
    // Reserve headroom for `machine.terminal.close` so teardown still reaches the daemon
    // even when input/resize/open are blocked under congestion.
    if ((message.type === MACHINE_TERMINAL_MSG.INPUT
      || message.type === MACHINE_TERMINAL_MSG.RESIZE
      || message.type === MACHINE_TERMINAL_MSG.OPEN
      || message.type === MACHINE_TERMINAL_MSG.ATTACH)
      && typeof this.daemonWs.bufferedAmount === 'number'
      && this.daemonWs.bufferedAmount >= MACHINE_TERMINAL_LIMITS.SERVER_DAEMON_BACKPRESSURE_HIGH_WATER_BYTES * 2) {
      return false;
    }
    try {
      this.daemonWs.send(JSON.stringify(message));
      return true;
    } catch {
      incrementCounter('machine_terminal.signaling_send_failed', { type: String(message.type ?? 'unknown') });
      return false;
    }
  }

  /** Port-forward control and encrypted relay frames are live-socket bound and never queued. */
  trySendPortForward(message: Record<string, unknown>, expectedGeneration?: number): boolean {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (expectedGeneration !== undefined && this.daemonGeneration !== expectedGeneration) return false;
    if (message.type === PORT_FORWARD_MSG.RELAY_FRAME
      && typeof this.daemonWs.bufferedAmount === 'number'
      && this.daemonWs.bufferedAmount >= PORT_FORWARD_LIMITS.RELAY_WS_HARD_CAP_BYTES) {
      return false;
    }
    try {
      this.daemonWs.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** Deliver an eligible same-account cross-server collaboration frame to the live FULL daemon socket. */
  trySendCollabDeliver(frame: CollabDeliverFrame, expectedGeneration?: number): boolean {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (expectedGeneration !== undefined && this.daemonGeneration !== expectedGeneration) return false;
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED || this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
      return false;
    }
    try {
      this.daemonWs.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** Non-queueing, generation-bound request RPC for cross-server remote session history. */
  trySendCollabHistoryRequest(
    frame: CollabHistoryRequestFrame,
    expectedGeneration: number,
  ): 'sent' | 'offline' | 'generation_changed' | 'send_failed' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return 'offline';
    if (this.daemonGeneration !== expectedGeneration) return 'generation_changed';
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED || this.daemonClaimState === SERVER_CLAIM_STATE.UNCLAIMED) {
      return 'offline';
    }
    try {
      this.daemonWs.send(JSON.stringify(frame));
      return 'sent';
    } catch {
      return 'send_failed';
    }
  }

  private truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let result = '';
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

  private isControlledLocalPasswordConnectionCurrent(
    ws: WebSocket,
    connectionGeneration: number,
  ): boolean {
    return Boolean(
      this.db
      && this.daemonNodeRole === NODE_ROLE.CONTROLLED
      && this.authenticated
      && this.daemonWs === ws
      && this.daemonGeneration === connectionGeneration
      && ws.readyState === WebSocket.OPEN,
    );
  }

  private async runSerializedLocalPasswordForGeneration(
    ws: WebSocket,
    connectionGeneration: number,
    fn: () => Promise<void>,
  ): Promise<void> {
    const prevTail = this.localPasswordGenerationQueue?.generation === connectionGeneration
      ? this.localPasswordGenerationQueue.tail
      : Promise.resolve();
    let release!: () => void;
    const nextTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.localPasswordGenerationQueue = {
      generation: connectionGeneration,
      tail: nextTail,
    };
    try {
      await prevTail;
      if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
        return;
      }
      await fn();
    } finally {
      release();
    }
  }

  private trySendRemoteDesktopLocalPasswordState(
    ws: WebSocket,
    connectionGeneration: number,
    payload: RemoteDesktopLocalPasswordStateMessage,
  ): void {
    if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Best effort on closing socket.
    }
  }

  private async pushRemoteDesktopLocalPasswordState(
    db: Database,
    ws: WebSocket,
    connectionGeneration: number,
    hostId: string,
    requestId?: string,
  ): Promise<void> {
    if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) return;
    try {
      const state = await queryLocalMachinePasswordState(db, { hostId });
      if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) return;
      this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ...(requestId ? { requestId } : {}),
        ok: true,
        hostId: state.hostId,
        daemonGeneration: connectionGeneration,
        enabled: state.enabled,
        ...(state.policy ? { policy: state.policy } : {}),
        ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
        ...(state.generation !== undefined ? { generation: state.generation } : {}),
        ...(state.claimed !== undefined ? { claimed: state.claimed } : {}),
      });
    } catch {
      if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) return;
      this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ...(requestId ? { requestId } : {}),
        ok: false,
        error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.UNAVAILABLE,
        hostId,
        daemonGeneration: connectionGeneration,
        enabled: false,
      });
    }
  }

  private async handleRemoteDesktopLocalPasswordMessage(
    msg: Record<string, unknown>,
    ws: WebSocket,
    connectionGeneration: number,
  ): Promise<void> {
    if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
      return;
    }
    const rawRequestId = typeof msg.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 128 && !/\s/.test(msg.requestId)
      ? msg.requestId
      : undefined;
    const parsed = validateRemoteDesktopLocalPasswordClientMessage(msg);
    if (!parsed.ok) {
      if (rawRequestId) {
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          requestId: rawRequestId,
          ok: false,
          error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.INVALID_REQUEST,
          daemonGeneration: connectionGeneration,
          enabled: false,
        });
      }
      return;
    }
    const requestId = parsed.value.requestId;
    if (parsed.value.daemonGeneration !== connectionGeneration) {
      this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ...(requestId ? { requestId } : {}),
        ok: false,
        error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.STALE_GENERATION,
        daemonGeneration: connectionGeneration,
        enabled: false,
      });
      return;
    }

    await this.runSerializedLocalPasswordForGeneration(ws, connectionGeneration, async () => {
      const db = this.db;
      if (!db || !this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
        return;
      }
      const endpoint = await db.queryOne<{ host_id: string; endpoint_role: string }>(
        'SELECT host_id, endpoint_role FROM remote_desktop_host_endpoints WHERE server_id = $1',
        [this.serverId],
      ).catch(() => null);
      if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
        return;
      }
      if (!endpoint) {
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          ...(requestId ? { requestId } : {}),
          ok: false,
          error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.UNAVAILABLE,
          daemonGeneration: connectionGeneration,
          enabled: false,
        });
        return;
      }
      if (endpoint.endpoint_role !== HOST_ENDPOINT_ROLE.CONTROLLED) {
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          ...(requestId ? { requestId } : {}),
          ok: false,
          error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.HOST_MISMATCH,
          daemonGeneration: connectionGeneration,
          enabled: false,
        });
        return;
      }
      const hostId = endpoint.host_id;

      if (parsed.value.type === REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY) {
        await this.pushRemoteDesktopLocalPasswordState(db, ws, connectionGeneration, hostId, requestId);
        return;
      }

      if (parsed.value.hostId !== hostId) {
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          requestId,
          ok: false,
          error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.HOST_MISMATCH,
          daemonGeneration: connectionGeneration,
          enabled: false,
        });
        return;
      }

      let peppers: ReturnType<typeof createServerUnattendedPasswordPepperRing> | undefined;
      if (parsed.value.type === REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET) {
        const serverSecret = selectUnattendedPasswordServerSecret({
          botEncryptionKey: this.pushEnv?.BOT_ENCRYPTION_KEY ?? '',
          jwtSigningKey: this.pushEnv?.JWT_SIGNING_KEY ?? '',
        });
        if (Buffer.byteLength(serverSecret, 'utf8') < 32) {
          this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
            type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
            requestId,
            ok: false,
            error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.UNAVAILABLE,
            hostId,
            daemonGeneration: connectionGeneration,
            enabled: false,
          });
          return;
        }
        peppers = createServerUnattendedPasswordPepperRing(serverSecret);
      }

      try {
        const result = await mutateLocalMachinePassword(db, {
          hostId,
          serverId: this.serverId,
          action: parsed.value.type === REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.CLEAR ? 'clear' : 'set',
          ...(parsed.value.type === REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET
            ? {
              password: parsed.value.password,
              policy: parsed.value.policy,
              ...(parsed.value.createIfUnconfigured ? { createIfUnconfigured: true } : {}),
              peppers,
              ...(this.localPasswordKdf ? { kdf: this.localPasswordKdf } : {}),
            }
            : {}),
          assertConnectionCurrent: () => this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration),
        });
        if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
          return;
        }
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          requestId,
          ok: !result.conflictExisting,
          ...(result.conflictExisting ? { error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.ALREADY_CONFIGURED } : {}),
          hostId: result.hostId,
          daemonGeneration: connectionGeneration,
          enabled: result.enabled,
          ...(result.policy ? { policy: result.policy } : {}),
          ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
          ...(result.generation !== undefined ? { generation: result.generation } : {}),
          ...(result.claimed !== undefined ? { claimed: result.claimed } : {}),
        });
      } catch (error) {
        if (!this.isControlledLocalPasswordConnectionCurrent(ws, connectionGeneration)) {
          return;
        }
        const code = error instanceof UnattendedPasswordPolicyDeniedError
          ? error.code
          : error instanceof LocalPasswordMutationError
            ? error.code
            : error instanceof UnattendedPasswordMutationError
              ? error.code
              : REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.UNAVAILABLE;
        this.trySendRemoteDesktopLocalPasswordState(ws, connectionGeneration, {
          type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
          requestId,
          ok: false,
          error: code,
          hostId,
          daemonGeneration: connectionGeneration,
          enabled: false,
        });
      }
    });
  }

  private trySendRemoteDesktopConsent(command: RemoteDesktopConsentDispatchCommand): boolean {
    const parsed = validateRemoteDesktopConsentMessage(command.message);
    if (!parsed.ok || parsed.value.type === REMOTE_DESKTOP_CONSENT_MSG.RESULT) return false;
    if (command.executionServerId !== this.serverId
      || command.daemonGeneration !== this.daemonGeneration
      || !this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN
      || this.remoteDesktopAuthorityReadyGeneration !== this.daemonGeneration
      || !this.hasDaemonCapability(REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY)) return false;
    try {
      this.daemonWs.send(JSON.stringify(parsed.value));
      return true;
    } catch {
      return false;
    }
  }

  private async requestRemoteDesktopAttendedConsent(input: {
    actor: RemoteDesktopActor;
    sessionId: string;
    routeGeneration: number;
    daemonGeneration: number;
    mode: RemoteDesktopAccessMode;
  }): Promise<'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable'> {
    const db = this.db;
    if (!db || input.actor.source !== REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK
      || input.daemonGeneration !== this.daemonGeneration
      || input.actor.endpointGeneration !== input.daemonGeneration) return 'unavailable';
    const now = await readDatabaseClock(db);
    const deadlineAt = now + REMOTE_DESKTOP_LINK_LIMITS.CONSENT_DEADLINE_MS;
    const localWaitUntil = Date.now() + REMOTE_DESKTOP_LINK_LIMITS.CONSENT_DEADLINE_MS;
    let requesterLabel = 'Remote guest';
    if (input.actor.actorUserId) {
      const userRow = await db.queryOne<{ display_name: string | null; username: string }>(
        'SELECT display_name, username FROM users WHERE id = $1',
        [input.actor.actorUserId],
      ).catch(() => null);
      const rawLabel = (userRow?.display_name || userRow?.username || '').trim();
      if (rawLabel.length > 0) {
        requesterLabel = this.truncateUtf8Bytes(rawLabel, REMOTE_DESKTOP_CONSENT_LIMITS.REQUESTER_LABEL_BYTES) || 'Remote guest';
      }
    }
    const consent = await requestAttendedConsent(db, {
      hostId: input.actor.hostId,
      actorAuditId: input.actor.auditId,
      browserKeyHash: hashBrowserKey(input.actor.browserKeyThumbprint),
      executionServerId: this.serverId,
      endpointGeneration: input.actor.endpointGeneration,
      daemonGeneration: input.daemonGeneration,
      mode: input.mode,
      requesterLabel,
      deadlineAt,
    }, { dispatch: (command) => this.trySendRemoteDesktopConsent(command) }).catch(() => null);
    if (!consent) return 'unavailable';

    while (Date.now() < localWaitUntil) {
      const current = await getAttendedConsent(db, consent.approvalId).catch(() => null);
      if (!current) return 'unavailable';
      if (current.state === REMOTE_DESKTOP_CONSENT_STATE.DENIED) return 'denied';
      if (current.state === REMOTE_DESKTOP_CONSENT_STATE.CANCELLED) return 'cancelled';
      if (current.state === REMOTE_DESKTOP_CONSENT_STATE.TIMED_OUT) return 'timeout';
      if (current.state === REMOTE_DESKTOP_CONSENT_STATE.APPROVED) {
        return consumeApprovedAttendedConsent(db, {
          approvalId: current.approvalId,
          hostId: input.actor.hostId,
          actorAuditId: input.actor.auditId,
          browserKeyHash: hashBrowserKey(input.actor.browserKeyThumbprint),
          executionServerId: this.serverId,
          endpointGeneration: input.actor.endpointGeneration,
          daemonGeneration: input.daemonGeneration,
          mode: input.mode,
          sessionId: input.sessionId,
        }).then(() => 'approved' as const, () => 'unavailable' as const);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (this.daemonGeneration !== input.daemonGeneration || !this.authenticated) return 'cancelled';
    }
    return 'timeout';
  }

  private async currentRemoteDesktopShellEndpoint(input: {
    ownerUserId: string;
    hostId: string;
  }): Promise<RemoteDesktopShellEndpointAuthority | null> {
    const db = this.db;
    const socket = this.daemonWs;
    const generation = this.daemonGeneration;
    if (!db || !socket || socket.readyState !== WebSocket.OPEN
      || !this.authenticated
      || this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || this.daemonOwnerUserId !== input.ownerUserId
      || this.remoteDesktopAuthorityReadyGeneration !== generation
      || !this.hasDaemonCapability(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY)) return null;
    const mapping = await db.queryOne<{ server_id: string }>(
      `SELECT server_id
         FROM remote_desktop_host_endpoints
        WHERE server_id = $1 AND host_id = $2 AND owner_user_id = $3
          AND endpoint_role = 'controlled'`,
      [this.serverId, input.hostId, input.ownerUserId],
    );
    if (!mapping
      || this.daemonWs !== socket
      || this.daemonGeneration !== generation
      || !this.authenticated
      || this.remoteDesktopAuthorityReadyGeneration !== generation
      || !this.hasDaemonCapability(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY)) return null;
    return { serverId: this.serverId, endpointGeneration: generation };
  }

  private async trySendRemoteDesktopShellLaunchContext(
    ownerUserId: string,
    hostId: string,
    context: RemoteDesktopShellLaunchContext,
    expectedGeneration: number,
  ): Promise<boolean> {
    const parsed = validateRemoteDesktopShellMessage({
      type: REMOTE_DESKTOP_SHELL_MSG.LAUNCH,
      context,
    });
    if (!parsed.ok || parsed.value.type !== REMOTE_DESKTOP_SHELL_MSG.LAUNCH
      || parsed.value.context.hostId !== hostId
      || parsed.value.context.endpointGeneration !== expectedGeneration) return false;
    const endpoint = await this.currentRemoteDesktopShellEndpoint({ ownerUserId, hostId });
    if (!endpoint || endpoint.endpointGeneration !== expectedGeneration) return false;
    const socket = this.daemonWs;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(parsed.value));
      return this.daemonWs === socket
        && this.daemonGeneration === expectedGeneration
        && this.authenticated;
    } catch {
      incrementCounter('remote_desktop.shell_launch_send_failed');
      return false;
    }
  }

  /** Management privacy uses the authenticated node socket and no secondary
   * nonce. Exact shared validation plus capability/generation checks prevent
   * an account/session secret or a stale command entering the node channel. */
  private trySendRemoteDesktopManagementPrivacy(
    message: RemoteDesktopPrivacyBegin | RemoteDesktopPrivacyEnd,
    expectedGeneration: number,
  ): boolean {
    const parsed = validateRemoteDesktopPrivacyMessage(message);
    if (!parsed.ok || parsed.value.type === REMOTE_DESKTOP_PRIVACY_MSG.ACK) return false;
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (this.daemonGeneration !== expectedGeneration
      || !this.hasDaemonCapability(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)) return false;
    try {
      this.daemonWs.send(JSON.stringify(parsed.value));
      return true;
    } catch {
      incrementCounter('remote_desktop.privacy_send_failed', { type: parsed.value.type });
      return false;
    }
  }

  private async handleRemoteDesktopManagementPrivacyAck(
    message: Record<string, unknown>,
    connectionGeneration: number,
  ): Promise<void> {
    const reject = () => { WsBridge.invalidRemoteDesktopPrivacyFramesDropped += 1; };
    const parsed = validateRemoteDesktopPrivacyMessage(message);
    const db = this.db;
    if (!parsed.ok
      || parsed.value.type !== REMOTE_DESKTOP_PRIVACY_MSG.ACK
      || !db
      || !this.authenticated
      || this.daemonGeneration !== connectionGeneration
      || !this.hasDaemonCapability(REMOTE_DESKTOP_CAPTURE_PRIVACY_CAPABILITY)) {
      reject();
      return;
    }

    try {
      const ack = parsed.value;
      const state = await getPrivacyState(db, ack.hostId);
      if (!state
        || state.epochId !== ack.epochId
        || state.revision !== ack.revision
        || state.executionServerId !== this.serverId
        || state.daemonGeneration !== connectionGeneration) {
        reject();
        return;
      }
      const now = await readDatabaseClock(db);
      if (state.phase === REMOTE_DESKTOP_PRIVACY_PHASE.STARTING) {
        await acknowledgeShield(db, {
          hostId: ack.hostId,
          epochId: ack.epochId,
          revision: ack.revision,
          executionServerId: this.serverId,
          daemonGeneration: connectionGeneration,
          workerGeneration: ack.workerGeneration,
          acknowledgedRoutes: ack.routes,
          now,
        });
        return;
      }
      if (state.phase === REMOTE_DESKTOP_PRIVACY_PHASE.ENDING) {
        await acknowledgeFreshFrame(db, {
          hostId: ack.hostId,
          epochId: ack.epochId,
          revision: ack.revision,
          executionServerId: this.serverId,
          daemonGeneration: connectionGeneration,
          freshFrameGeneration: ack.workerGeneration,
          acknowledgedRoutes: ack.routes,
          now,
        });
        return;
      }
      reject();
    } catch {
      // All mismatches remain fail closed in durable state. ACK payloads are
      // intentionally not logged because route IDs are unnecessary here.
      reject();
    }
  }

  private async handleRemoteDesktopShellRecoveryRequired(
    message: Record<string, unknown>,
    connectionGeneration: number,
  ): Promise<void> {
    const reject = () => { WsBridge.invalidRemoteDesktopShellFramesDropped += 1; };
    const parsed = validateRemoteDesktopShellMessage(message);
    const db = this.db;
    if (!parsed.ok
      || parsed.value.type !== REMOTE_DESKTOP_SHELL_MSG.RECOVERY_REQUIRED
      || !db
      || !this.authenticated
      || this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      || this.daemonGeneration !== connectionGeneration
      || this.remoteDesktopAuthorityReadyGeneration !== connectionGeneration
      || parsed.value.endpointGeneration !== connectionGeneration
      || !this.hasDaemonCapability(REMOTE_DESKTOP_SIGNED_SHELL_CAPABILITY)) {
      reject();
      return;
    }
    try {
      const state = await getPrivacyState(db, parsed.value.hostId);
      if (!state
        || state.epochId !== parsed.value.epochId
        || state.executionServerId !== this.serverId
        || state.daemonGeneration !== connectionGeneration) {
        reject();
        return;
      }
      await markRecoveryRequired(db, {
        hostId: parsed.value.hostId,
        epochId: parsed.value.epochId,
        reason: parsed.value.reason,
        now: await readDatabaseClock(db),
      });
    } catch {
      // Durable state remains closed on every failure. The payload is never
      // logged because it is unnecessary for recovery and may contain IDs.
      reject();
    }
  }

  sendToDaemon(message: string): boolean {
    const parsed = this.parseJsonObject(message);
    const parsedType = parsed?.type;
    if (parsedType === DAEMON_COMMAND_TYPES.DAEMON_UPGRADE) {
      this.requestDaemonUpgrade({
        targetVersion: parsed?.targetVersion,
        source: 'manual',
      });
      return true;
    }
    // MACHINE_EXEC / COMPUTER_USE are dispatched ONLY via generation-bound,
    // non-queueing methods. They must NEVER traverse this generic path (which queues
    // when offline → late replay on a new generation, and is not generation-bound
    // even when connected). Drop it UNCONDITIONALLY so no caller can bypass
    // `trySendMachineExec`, whether the daemon is connected or not.
    if (
      parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC
      || parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST
      || parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP
      || parsedType === DAEMON_COMMAND_TYPES.COMPUTER_USE
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_CANCEL
      || parsedType === FILE_TRANSFER_MSG.UPLOAD_FETCH
      || parsedType === FILE_TRANSFER_MSG.DOWNLOAD
      || parsedType === FILE_TRANSFER_MSG.DOWNLOAD_STREAM
      || parsedType === FILE_TRANSFER_MSG.PATH_HANDLE
      || parsedType === FILE_TRANSFER_MSG.DIRECTORY_LIST
      || parsedType === FILE_TRANSFER_MSG.DELETE
      || parsedType === FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS
      || parsedType === MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST
      || parsedType === MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST
      || parsedType === ENTERPRISE_DELEGATION_MSG.DELEGATION
      || (typeof parsedType === 'string' && parsedType.startsWith('remote_desktop.'))
      || (typeof parsedType === 'string' && parsedType.startsWith('management_privacy.'))
      || (typeof parsedType === 'string' && parsedType.startsWith('capability.'))
      || (typeof parsedType === 'string' && parsedType.startsWith('port_forward.'))
      || ((parsedType === 'fs.write' || parsedType === 'fs.rename') && parsed?.requireExisting === true)
    ) {
      logger.warn({ serverId: this.serverId, type: parsedType }, 'Dropped control command sent via generic sendToDaemon');
      return false;
    }
    if (
      parsedType === 'subsession.start'
      && typeof parsed?.id === 'string'
      && (this.hasQueuedAutoBootstrapStart(parsed.id) || this.hasRecentDeliveredAutoBootstrapStart(parsed.id))
    ) {
      return true;
    }
    if (this.daemonWs && this.authenticated && this.daemonWs.readyState === WebSocket.OPEN) {
      try {
        this.daemonWs.send(this.adaptOutgoingDaemonMessage(message));
        return true;
      } catch (err) {
        logger.error({ serverId: this.serverId, err }, 'Failed to send to daemon');
        return false;
      }
    } else {
      if (parsedType === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED) {
        return false;
      }
      if (this.db) {
        daemonPodRebalancer.requestDaemonRebalance(this.serverId, this.db);
      }
      if (this.queue.length < MAX_QUEUE_SIZE) {
        this.queue.push({ message, queuedAt: Date.now() });
      }
      return false;
    }
  }

  private clearAutoBootstrapVerifyRetryTimer(): void {
    if (this.autoBootstrapVerifyRetryTimer) {
      clearTimeout(this.autoBootstrapVerifyRetryTimer);
      this.autoBootstrapVerifyRetryTimer = null;
    }
  }

  private enqueueDeferredAutoBootstrapStartAndWake(subId: string, message: string, queuedAt: number): void {
    if (
      this.cancelledAutoBootstrapIds.has(subId)
      || this.hasRecentDeliveredAutoBootstrapStart(subId)
    ) {
      return;
    }
    if (Date.now() - queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
      this.pendingExpiredAutoBootstrapCleanupIds.add(subId);
      return;
    }
    if (!this.deferredAutoBootstrapStarts.has(subId)) {
      this.deferredAutoBootstrapStarts.set(subId, { message, queuedAt });
    }
    this.wakeDeferredAutoBootstrapVerification();
  }

  private wakeDeferredAutoBootstrapVerification(): void {
    if (
      this.deferredAutoBootstrapStarts.size > 0
      && this.daemonWs
      && this.authenticated
      && this.daemonWs.readyState === WebSocket.OPEN
      && this.db
    ) {
      this.scheduleAutoBootstrapVerifyRetry(this.daemonWs, this.db);
    }
  }

  private scheduleAutoBootstrapVerifyRetry(ws: WebSocket, db: Database): void {
    if (this.autoBootstrapVerifyRetryTimer || this.deferredAutoBootstrapStarts.size === 0) return;
    if (this.daemonWs !== ws || !this.authenticated || ws.readyState !== WebSocket.OPEN) return;
    const expectedGeneration = this.daemonGeneration;
    this.autoBootstrapVerifyRetryTimer = setTimeout(() => {
      this.autoBootstrapVerifyRetryTimer = null;
      if (this.daemonWs !== ws || !this.authenticated || this.daemonGeneration !== expectedGeneration || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.deferredAutoBootstrapStarts.size === 0) return;
      const entries = [...this.deferredAutoBootstrapStarts.entries()].map(([subId, entry]) => ({
        subId,
        message: entry.message,
        queuedAt: entry.queuedAt,
      }));
      this.deferredAutoBootstrapStarts.clear();
      void this.verifyAndDispatchAutoBootstrapEntries(
        ws,
        db,
        entries,
        new Set<string>(),
        () => this.daemonWs === ws && this.authenticated && this.daemonGeneration === expectedGeneration && ws.readyState === WebSocket.OPEN,
      ).catch((err) => {
        logger.warn({ serverId: this.serverId, err }, 'Failed deferred auto-bootstrap verification retry');
      });
    }, AUTO_BOOTSTRAP_VERIFY_RETRY_MS);
    this.autoBootstrapVerifyRetryTimer.unref?.();
  }

  private async cleanupExpiredAutoBootstrapPlaceholder(db: Database | null, subId: string): Promise<void> {
    if (
      this.cancelledAutoBootstrapIds.has(subId)
      || this.hasRecentDeliveredAutoBootstrapStart(subId)
      || this.hasQueuedAutoBootstrapStart(subId)
    ) {
      this.pendingExpiredAutoBootstrapCleanupIds.delete(subId);
      return;
    }
    this.pendingExpiredAutoBootstrapCleanupIds.add(subId);
    if (!db) return;
    try {
      const row = await getSubSessionById(db, subId, this.serverId);
      if (!row || row.closed_at != null) {
        this.pendingExpiredAutoBootstrapCleanupIds.delete(subId);
        return;
      }
      if (
        this.cancelledAutoBootstrapIds.has(subId)
        || this.hasRecentDeliveredAutoBootstrapStart(subId)
        || this.hasQueuedAutoBootstrapStart(subId)
      ) {
        this.pendingExpiredAutoBootstrapCleanupIds.delete(subId);
        return;
      }
      await deleteSubSession(db, subId, this.serverId);
      this.pendingExpiredAutoBootstrapCleanupIds.delete(subId);
    } catch (err) {
      logger.warn({ serverId: this.serverId, subId, err }, 'Failed cleaning up expired unstarted auto-bootstrap sub-session placeholder');
    }
  }

  isPendingExpiredAutoBootstrapCleanup(subSessionId: string): boolean {
    return this.pendingExpiredAutoBootstrapCleanupIds.has(subSessionId);
  }

  clearPendingExpiredAutoBootstrapCleanup(subSessionId: string): void {
    this.pendingExpiredAutoBootstrapCleanupIds.delete(subSessionId);
    this.maybeCleanup();
  }

  async sweepExpiredAutoBootstrapStarts(now = Date.now()): Promise<number> {
    const expiredSubIds = new Set<string>();
    const keptQueue: typeof this.queue = [];
    for (const item of this.queue) {
      if (!item.cancelled && item.autoBootstrapSubSessionId && now - item.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
        item.cancelled = true;
        expiredSubIds.add(item.autoBootstrapSubSessionId);
        continue;
      }
      keptQueue.push(item);
    }
    if (keptQueue.length !== this.queue.length) {
      this.queue = keptQueue;
    }
    for (const [subId, entry] of this.deferredAutoBootstrapStarts) {
      if (now - entry.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
        this.deferredAutoBootstrapStarts.delete(subId);
        expiredSubIds.add(subId);
      }
    }
    for (const subId of expiredSubIds) {
      this.pendingExpiredAutoBootstrapCleanupIds.add(subId);
    }
    const pendingCleanupIds = [...this.pendingExpiredAutoBootstrapCleanupIds];
    try {
      for (const subId of pendingCleanupIds) {
        await this.cleanupExpiredAutoBootstrapPlaceholder(this.db, subId);
      }
    } finally {
      this.maybeCleanup();
    }
    return pendingCleanupIds.length;
  }

  private async verifyAndDispatchAutoBootstrapEntries(
    ws: WebSocket,
    db: Database,
    entries: Array<{ subId: string; message: string; queuedAt: number }>,
    replayedSubSessionStartIds: Set<string>,
    isCurrentAuthConnection: () => boolean,
  ): Promise<boolean> {
    if (!this.db) {
      this.db = db;
    }
    const unsettledIndexes = new Set<number>();
    const settleVerifyingEntry = (index: number) => {
      if (!unsettledIndexes.delete(index)) return;
      const subId = entries[index]!.subId;
      const nextCount = (this.verifyingAutoBootstrapStarts.get(subId) ?? 0) - 1;
      if (nextCount <= 0) {
        this.verifyingAutoBootstrapStarts.delete(subId);
      } else {
        this.verifyingAutoBootstrapStarts.set(subId, nextCount);
      }
    };
    entries.forEach((entry, index) => {
      unsettledIndexes.add(index);
      this.verifyingAutoBootstrapStarts.set(entry.subId, (this.verifyingAutoBootstrapStarts.get(entry.subId) ?? 0) + 1);
    });
    const handoffRemainderOnDisconnect = async (startIndex: number) => {
      const expiredRemainder: string[] = [];
      for (let j = startIndex; j < entries.length; j += 1) {
        const rem = entries[j]!;
        settleVerifyingEntry(j);
        if (this.cancelledAutoBootstrapIds.has(rem.subId) || this.hasRecentDeliveredAutoBootstrapStart(rem.subId)) continue;
        if (Date.now() - rem.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
          this.pendingExpiredAutoBootstrapCleanupIds.add(rem.subId);
          expiredRemainder.push(rem.subId);
        } else {
          this.enqueueDeferredAutoBootstrapStartAndWake(rem.subId, rem.message, rem.queuedAt);
        }
      }
      for (const subId of expiredRemainder) {
        await this.cleanupExpiredAutoBootstrapPlaceholder(db, subId);
      }
    };
    try {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (!isCurrentAuthConnection()) {
          await handoffRemainderOnDisconnect(i);
          return false;
        }
        if (this.cancelledAutoBootstrapIds.has(entry.subId)) {
          settleVerifyingEntry(i);
          continue;
        }
        if (replayedSubSessionStartIds.has(entry.subId) || this.hasRecentDeliveredAutoBootstrapStart(entry.subId)) {
          settleVerifyingEntry(i);
          continue;
        }
        if (Date.now() - entry.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
          settleVerifyingEntry(i);
          await this.cleanupExpiredAutoBootstrapPlaceholder(db, entry.subId);
          continue;
        }

        let row: Awaited<ReturnType<typeof getSubSessionById>> | undefined;
        try {
          row = await getSubSessionById(db, entry.subId, this.serverId);
        } catch (err) {
          logger.warn({ serverId: this.serverId, subId: entry.subId, err }, 'DB check failed verifying queued auto-bootstrap start; retaining for retry');
          settleVerifyingEntry(i);
          if (!this.cancelledAutoBootstrapIds.has(entry.subId)) {
            if (Date.now() - entry.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
              await this.cleanupExpiredAutoBootstrapPlaceholder(db, entry.subId);
            } else {
              this.enqueueDeferredAutoBootstrapStartAndWake(entry.subId, entry.message, entry.queuedAt);
            }
          }
          continue;
        }

        if (!isCurrentAuthConnection()) {
          await handoffRemainderOnDisconnect(i);
          return false;
        }

        if (this.cancelledAutoBootstrapIds.has(entry.subId)) {
          settleVerifyingEntry(i);
          continue;
        }
        if (!row || row.closed_at != null) {
          // Row was deleted or closed while daemon was offline — do not send start frame.
          settleVerifyingEntry(i);
          continue;
        }
        if (Date.now() - entry.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
          settleVerifyingEntry(i);
          await this.cleanupExpiredAutoBootstrapPlaceholder(db, entry.subId);
          continue;
        }

        try {
          ws.send(this.adaptOutgoingDaemonMessage(entry.message));
          replayedSubSessionStartIds.add(entry.subId);
          this.recordDeliveredAutoBootstrapStart(entry.subId);
          this.pendingExpiredAutoBootstrapCleanupIds.delete(entry.subId);
          settleVerifyingEntry(i);
        } catch (err) {
          logger.warn({ serverId: this.serverId, subId: entry.subId, err }, 'Failed sending verified auto-bootstrap start frame; retaining for retry');
          settleVerifyingEntry(i);
          if (!this.cancelledAutoBootstrapIds.has(entry.subId)) {
            if (Date.now() - entry.queuedAt > DAEMON_QUEUE_REPLAY_MAX_AGE_MS) {
              await this.cleanupExpiredAutoBootstrapPlaceholder(db, entry.subId);
            } else {
              this.enqueueDeferredAutoBootstrapStartAndWake(entry.subId, entry.message, entry.queuedAt);
            }
          }
        }
      }
      if (this.deferredAutoBootstrapStarts.size > 0 && isCurrentAuthConnection()) {
        this.scheduleAutoBootstrapVerifyRetry(ws, db);
      }
      return true;
    } finally {
      for (const index of [...unsettledIndexes]) {
        settleVerifyingEntry(index);
      }
      this.wakeDeferredAutoBootstrapVerification();
      this.maybeCleanup();
    }
  }

  private recordDeliveredAutoBootstrapStart(subSessionId: string): void {
    const now = Date.now();
    if (this.deliveredAutoBootstrapStarts.size >= AUTO_BOOTSTRAP_DELIVERED_MAX) {
      for (const [id, ts] of this.deliveredAutoBootstrapStarts) {
        if (now - ts > AUTO_BOOTSTRAP_DELIVERED_TTL_MS) {
          this.deliveredAutoBootstrapStarts.delete(id);
        }
      }
    }
    this.deliveredAutoBootstrapStarts.set(subSessionId, now);
  }

  private hasRecentDeliveredAutoBootstrapStart(subSessionId: string): boolean {
    const ts = this.deliveredAutoBootstrapStarts.get(subSessionId);
    if (ts === undefined) return false;
    if (Date.now() - ts > AUTO_BOOTSTRAP_DELIVERED_TTL_MS) {
      this.deliveredAutoBootstrapStarts.delete(subSessionId);
      return false;
    }
    return true;
  }

  hasQueuedAutoBootstrapStart(subSessionId: string): boolean {
    return this.queue.some((item) => !item.cancelled && item.autoBootstrapSubSessionId === subSessionId)
      || this.deferredAutoBootstrapStarts.has(subSessionId)
      || this.verifyingAutoBootstrapStarts.has(subSessionId);
  }

  private hasPendingAutoBootstrapWork(): boolean {
    return this.queue.some((item) => !item.cancelled && Boolean(item.autoBootstrapSubSessionId))
      || this.deferredAutoBootstrapStarts.size > 0
      || this.verifyingAutoBootstrapStarts.size > 0
      || this.pendingExpiredAutoBootstrapCleanupIds.size > 0;
  }

  clearAutoBootstrapStartState(subSessionId: string): void {
    this.cancelledAutoBootstrapIds.add(subSessionId);
    if (this.cancelledAutoBootstrapIds.size > 2_000) {
      const oldest = this.cancelledAutoBootstrapIds.values().next().value;
      if (oldest) this.cancelledAutoBootstrapIds.delete(oldest);
    }
    for (const item of this.queue) {
      if (item.autoBootstrapSubSessionId === subSessionId) {
        item.cancelled = true;
      }
    }
    this.queue = this.queue.filter((item) => item.autoBootstrapSubSessionId !== subSessionId);
    this.deferredAutoBootstrapStarts.delete(subSessionId);
    this.pendingExpiredAutoBootstrapCleanupIds.delete(subSessionId);
    this.deliveredAutoBootstrapStarts.delete(subSessionId);
    this.maybeCleanup();
  }

  forceRegisterDeferredAutoBootstrapStart(
    sub: {
      id: string;
      type: string;
      shellBin?: string | null;
      cwd?: string | null;
      ccSessionId?: string | null;
      parentSession?: string | null;
    },
    db?: Database,
  ): void {
    if (db && !this.db) {
      this.db = db;
    }
    this.cancelledAutoBootstrapIds.delete(sub.id);
    this.pendingExpiredAutoBootstrapCleanupIds.delete(sub.id);
    const payload = JSON.stringify({
      type: 'subsession.start',
      id: sub.id,
      sessionType: sub.type,
      ...(sub.shellBin ? { shellBin: sub.shellBin } : {}),
      ...(sub.cwd ? { cwd: sub.cwd } : {}),
      ...(sub.ccSessionId ? { ccSessionId: sub.ccSessionId } : {}),
      ...(sub.parentSession ? { parentSession: sub.parentSession } : {}),
    });
    if (!this.hasQueuedAutoBootstrapStart(sub.id) && !this.hasRecentDeliveredAutoBootstrapStart(sub.id)) {
      this.enqueueDeferredAutoBootstrapStartAndWake(sub.id, payload, Date.now());
    } else {
      this.wakeDeferredAutoBootstrapVerification();
    }
  }

  dispatchAutoBootstrapSubSessionStart(
    sub: {
      id: string;
      type: string;
      shellBin?: string | null;
      cwd?: string | null;
      ccSessionId?: string | null;
      parentSession?: string | null;
    },
    options?: { allowDeferWhenQueueFull?: boolean; db?: Database },
  ): AutoBootstrapStartOutcome {
    if (options?.db && !this.db) {
      this.db = options.db;
    }
    this.cancelledAutoBootstrapIds.delete(sub.id);
    this.pendingExpiredAutoBootstrapCleanupIds.delete(sub.id);
    const payload = JSON.stringify({
      type: 'subsession.start',
      id: sub.id,
      sessionType: sub.type,
      ...(sub.shellBin ? { shellBin: sub.shellBin } : {}),
      ...(sub.cwd ? { cwd: sub.cwd } : {}),
      ...(sub.ccSessionId ? { ccSessionId: sub.ccSessionId } : {}),
      ...(sub.parentSession ? { parentSession: sub.parentSession } : {}),
    });
    if (this.daemonWs && this.authenticated && this.daemonWs.readyState === WebSocket.OPEN) {
      try {
        this.daemonWs.send(this.adaptOutgoingDaemonMessage(payload));
        this.deferredAutoBootstrapStarts.delete(sub.id);
        this.recordDeliveredAutoBootstrapStart(sub.id);
        return 'sent';
      } catch (err) {
        logger.error({ serverId: this.serverId, err }, 'Failed to send auto-bootstrap subsession.start to daemon');
        return 'rejected';
      }
    }
    if (this.db) {
      daemonPodRebalancer.requestDaemonRebalance(this.serverId, this.db);
    }
    if (this.hasQueuedAutoBootstrapStart(sub.id)) {
      return 'queued';
    }
    if (this.queue.length < MAX_QUEUE_SIZE) {
      this.queue.push({ message: payload, queuedAt: Date.now(), autoBootstrapSubSessionId: sub.id });
      return 'queued';
    }
    if (
      options?.allowDeferWhenQueueFull !== false
      && this.deferredAutoBootstrapStarts.size < DAEMON_DEFERRED_AUTO_BOOTSTRAP_MAX_SIZE
    ) {
      this.deferredAutoBootstrapStarts.set(sub.id, { message: payload, queuedAt: Date.now() });
      return 'queued';
    }
    return 'rejected';
  }

  private resolvePendingRestAskAnswersOffline(keepGeneration?: number): void {
    for (const [commandId, entry] of this.pendingRestAskAnswers.entries()) {
      if (keepGeneration !== undefined && entry.generation === keepGeneration) continue;
      if (this.pendingRestAskAnswers.get(commandId)?.token === entry.token) {
        this.pendingRestAskAnswers.delete(commandId);
      }
      const listeners = [...entry.waiters];
      entry.waiters.clear();
      for (const listener of listeners) {
        listener({ status: 'offline' });
      }
    }
  }

  /**
   * Dispatch a REST `ask.answer` strictly on the live daemon connection (never
   * offline-queued) and await its generation-bound `command.ack` up to `timeoutMs`.
   * Rejects daemons missing strict question-binding ack capabilities and
   * serializes/deduplicates concurrent submissions sharing the same `commandId`.
   */
  async dispatchAskAnswerAndAwaitAck(
    payload: Record<string, unknown>,
    opts?: { timeoutMs?: number; actorUserId?: string },
  ): Promise<{
    status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
    error?: string;
    delivery?: string;
  }> {
    const ws = this.daemonWs;
    const generation = this.daemonGeneration;
    if (!ws || !this.authenticated || ws.readyState !== WebSocket.OPEN) {
      return { status: 'offline' };
    }

    if (
      !this.daemonP2pWorkflowCapabilities
      || !this.hasDaemonCapability(ASK_ANSWER_ACK_CAPABILITY_V1)
      || !this.hasDaemonCapability(ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1)
    ) {
      return { status: 'rejected', error: ASK_ANSWER_ACK_ERRORS.CAPABILITY_UNSUPPORTED };
    }

    const sessionName = typeof payload.sessionName === 'string' ? payload.sessionName : '';
    const commandId = typeof payload.commandId === 'string' ? payload.commandId.trim() : '';
    const toolUseId = typeof payload.toolUseId === 'string' ? payload.toolUseId.trim() : '';
    const answer = typeof payload.answer === 'string' ? payload.answer : '';
    const sharedActor = payload.sharedActor as { actorUserId?: unknown } | undefined;
    const actorKey = typeof sharedActor?.actorUserId === 'string' && sharedActor.actorUserId
      ? `share:${sharedActor.actorUserId}`
      : (typeof opts?.actorUserId === 'string' && opts.actorUserId ? `user:${opts.actorUserId}` : 'owner');
    if (!commandId || !sessionName || !toolUseId) {
      return { status: 'rejected', error: 'invalid_ask_answer_command' };
    }

    const boundedMs = Math.max(50, Math.min(opts?.timeoutMs ?? 10_000, 30_000));
    const existing = this.pendingRestAskAnswers.get(commandId);
    if (existing) {
      if (
        existing.generation !== generation
        || existing.sessionName !== sessionName
        || existing.toolUseId !== toolUseId
        || existing.actorKey !== actorKey
        || existing.answer !== answer
      ) {
        return { status: 'rejected', error: ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT };
      }
      // Legitimate concurrent retry for the exact same in-flight submission: join the existing entry.
      return await new Promise((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onResult = (result: {
          status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
          error?: string;
          delivery?: string;
        }) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          existing.waiters.delete(onResult);
          if (existing.waiters.size === 0 && this.pendingRestAskAnswers.get(commandId)?.token === existing.token) {
            this.pendingRestAskAnswers.delete(commandId);
          }
          resolve(result);
        };
        timer = setTimeout(() => onResult({ status: 'timeout' }), boundedMs);
        timer.unref?.();
        existing.waiters.add(onResult);
      });
    }

    const message = JSON.stringify({ type: ASK_ANSWER_COMMAND, ...payload });
    const entryToken = Symbol(`ask-answer-${commandId}`);
    const entry = {
      token: entryToken,
      generation,
      sessionName,
      toolUseId,
      actorKey,
      answer,
      waiters: new Set<(result: {
        status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
        error?: string;
        delivery?: string;
      }) => void>(),
    };
    this.pendingRestAskAnswers.set(commandId, entry);

    const settleEntry = (result: {
      status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
      error?: string;
      delivery?: string;
    }) => {
      if (this.pendingRestAskAnswers.get(commandId)?.token === entryToken) {
        this.pendingRestAskAnswers.delete(commandId);
      }
      const listeners = [...entry.waiters];
      entry.waiters.clear();
      for (const listener of listeners) {
        listener(result);
      }
    };

    return await new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onResult = (result: {
        status: 'accepted' | 'rejected' | 'offline' | 'timeout' | 'send_failed';
        error?: string;
        delivery?: string;
      }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        entry.waiters.delete(onResult);
        if (entry.waiters.size === 0 && this.pendingRestAskAnswers.get(commandId)?.token === entryToken) {
          this.pendingRestAskAnswers.delete(commandId);
        }
        resolve(result);
      };
      timer = setTimeout(() => onResult({ status: 'timeout' }), boundedMs);
      timer.unref?.();
      entry.waiters.add(onResult);

      const adapted = this.adaptOutgoingDaemonMessage(message);
      const started = safeSend(ws, adapted, (err) => {
        if (err) {
          logger.warn({ serverId: this.serverId, commandId, err }, 'ask.answer live WS send failed');
          settleEntry({ status: 'send_failed' });
        } else if (this.daemonWs !== ws || this.daemonGeneration !== generation || ws.readyState !== WebSocket.OPEN) {
          settleEntry({ status: 'offline' });
        }
      });
      if (!started) {
        settleEntry({ status: 'send_failed' });
      }
    });
  }

  /**
   * Non-queueing live-socket send distinguishing definite non-delivery (`'not_sent'`) from
   * in-doubt outcomes (`'uncertain'`) where bytes were already handed to `ws.send` and the
   * write callback timed out or closed without an explicit write error.
   */
  async sendToDaemonLiveWithOutcome(
    message: string,
    timeoutMs = 5_000,
  ): Promise<'sent' | 'not_sent' | 'uncertain'> {
    if (this.sendToDaemon !== WsBridge.prototype.sendToDaemon) {
      try {
        return this.sendToDaemon(message) === true ? 'sent' : 'not_sent';
      } catch (err) {
        logger.error({ serverId: this.serverId, err }, 'Failed live send to daemon');
        return 'not_sent';
      }
    }
    const ws = this.daemonWs;
    const expectedGeneration = this.daemonGeneration;
    if (!ws || !this.authenticated || ws.readyState !== WebSocket.OPEN) {
      return 'not_sent';
    }
    const adapted = this.adaptOutgoingDaemonMessage(message);
    return new Promise<'sent' | 'not_sent' | 'uncertain'>((resolve) => {
      let settled = false;
      const onCloseOrError = () => {
        // Yield a microtask so synchronous/queued write-error callbacks win as definite 'not_sent'.
        queueMicrotask(() => finish('uncertain'));
      };
      const boundedMs = Math.max(10, Math.min(timeoutMs, 30_000));
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (outcome: 'sent' | 'not_sent' | 'uncertain') => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof (ws as { off?: unknown }).off === 'function') {
          (ws as { off: (ev: string, fn: () => void) => void }).off('close', onCloseOrError);
          (ws as { off: (ev: string, fn: () => void) => void }).off('error', onCloseOrError);
        } else if (typeof (ws as { removeListener?: unknown }).removeListener === 'function') {
          (ws as { removeListener: (ev: string, fn: () => void) => void }).removeListener('close', onCloseOrError);
          (ws as { removeListener: (ev: string, fn: () => void) => void }).removeListener('error', onCloseOrError);
        }
        resolve(outcome);
      };
      if (typeof (ws as { once?: unknown }).once === 'function') {
        (ws as { once: (ev: string, fn: () => void) => void }).once('close', onCloseOrError);
        (ws as { once: (ev: string, fn: () => void) => void }).once('error', onCloseOrError);
      }
      timer = setTimeout(() => finish('uncertain'), boundedMs);
      const started = safeSend(ws, adapted, (err) => {
        if (err) {
          logger.error({ serverId: this.serverId, err }, 'Async write failed on daemon WS');
          finish('not_sent');
          return;
        }
        if (this.daemonWs !== ws || this.daemonGeneration !== expectedGeneration || ws.readyState !== WebSocket.OPEN) {
          finish('uncertain');
          return;
        }
        finish('sent');
      });
      if (!started) {
        finish('not_sent');
      }
    });
  }

  /** Boolean convenience wrapper preserving bounded retry semantics for config pushes. */
  async sendToDaemonLiveAsync(message: string, timeoutMs = 5_000): Promise<boolean> {
    return (await this.sendToDaemonLiveWithOutcome(message, timeoutMs)) === 'sent';
  }

  private readonly pendingCronSettlements = new Map<string, Set<{
    executionId: string;
    wsSent: boolean;
    promise: Promise<void>;
    resolve: () => void;
  }>>();
  private readonly lastSentCronExecutionByJob = new Map<string, { generation: number; executionId: string }>();
  private static readonly MAX_LAST_SENT_CRON_JOBS = 1000;

  /**
   * Track an in-flight cron dispatch whose DB settlement (`sending -> dispatched` or rollback)
   * has not finished yet, binding `executionId` when the WS frame actually went out so a fast
   * legacy job-only daemon receipt never falls back onto an older execution on settle failure or cancel.
   */
  beginCronDispatchSettlement(jobId: string, executionId = ''): () => void {
    if (!jobId) return () => {};
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    const entry = { executionId, wsSent: false, promise, resolve };
    let set = this.pendingCronSettlements.get(jobId);
    if (!set) {
      set = new Set();
      this.pendingCronSettlements.set(jobId, set);
    }
    set.add(entry);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = this.pendingCronSettlements.get(jobId);
      if (current) {
        current.delete(entry);
        if (current.size === 0) {
          this.pendingCronSettlements.delete(jobId);
        }
      }
      resolve();
    };
  }

  private setLastSentCronExecution(jobId: string, executionId: string, generation: number): { generation: number; executionId: string } | undefined {
    const prev = this.lastSentCronExecutionByJob.get(jobId);
    this.lastSentCronExecutionByJob.delete(jobId);
    this.lastSentCronExecutionByJob.set(jobId, { generation, executionId });
    while (this.lastSentCronExecutionByJob.size > WsBridge.MAX_LAST_SENT_CRON_JOBS) {
      const oldest = this.lastSentCronExecutionByJob.keys().next().value;
      if (oldest === undefined) break;
      this.lastSentCronExecutionByJob.delete(oldest);
    }
    return prev;
  }

  private restoreLastSentCronExecution(jobId: string, prev: { generation: number; executionId: string } | undefined): void {
    this.lastSentCronExecutionByJob.delete(jobId);
    if (prev) {
      this.lastSentCronExecutionByJob.set(jobId, prev);
    }
  }

  private markCronDispatchWsSent(jobId: string, executionId: string, sent: boolean): void {
    const current = this.pendingCronSettlements.get(jobId);
    if (!current || !executionId) return;
    for (const entry of current) {
      if (entry.executionId === executionId) {
        entry.wsSent = sent;
      }
    }
  }

  private parseCronDispatchMeta(message: string): { jobId: string; executionId: string } | null {
    const parsed = this.parseJsonObject(message);
    if (!parsed || parsed.type !== CRON_MSG.DISPATCH) return null;
    if (typeof parsed.jobId !== 'string' || !parsed.jobId) return null;
    if (typeof parsed.executionId !== 'string' || !parsed.executionId) return null;
    return { jobId: parsed.jobId, executionId: parsed.executionId };
  }

  private dispatchCronReceiptUpdate(input: {
    jobId: string;
    executionId?: string;
    status?: string;
    ledgerState?: 'accepted' | 'delivered' | 'failed';
    supportsRetryableBusy?: boolean;
    detail: string;
  }): void {
    const execId = typeof input.executionId === 'string' && input.executionId ? input.executionId : undefined;
    const executeUpdate = (resolvedExecutionId?: string) => {
      if (!this.db) return;
      void applyCronExecutionResult(this.db, {
        authenticatedServerId: this.serverId,
        jobId: input.jobId,
        ...(resolvedExecutionId ? { executionId: resolvedExecutionId } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.ledgerState ? { ledgerState: input.ledgerState } : {}),
        ...(input.supportsRetryableBusy !== undefined ? { supportsRetryableBusy: input.supportsRetryableBusy } : {}),
        detail: input.detail,
      }).then((outcome) => {
        if (outcome.stateChanged) {
          WsBridge.publishResourceChanged(this.serverId, RESOURCE_TOPICS.cron, { action: 'execution_update' });
        }
      }).catch(() => {});
    };
    if (execId) {
      executeUpdate(execId);
      return;
    }
    const connGen = this.daemonGeneration;
    const arrivalRecord = this.lastSentCronExecutionByJob.get(input.jobId);
    const arrivalExecutionId = arrivalRecord && arrivalRecord.generation === connGen
      ? arrivalRecord.executionId
      : undefined;
    const active = this.pendingCronSettlements.get(input.jobId);
    if (arrivalExecutionId) {
      // Target the latest actually-sent executionId on this connection generation exclusively;
      // wait ONLY if that exact executionId still has an in-flight DB settlement (never an older A).
      const ownPending = active
        ? [...active].filter((entry) => entry.executionId === arrivalExecutionId)
        : [];
      if (ownPending.length > 0) {
        void Promise.allSettled(ownPending.map((entry) => entry.promise)).then(() => {
          executeUpdate(arrivalExecutionId);
        }).catch(() => {});
        return;
      }
      executeUpdate(arrivalExecutionId);
      return;
    }
    if (active && active.size > 0) {
      const snapshot = [...active];
      void Promise.allSettled(snapshot.map((entry) => entry.promise)).then(() => {
        const sentInSnapshot = [...snapshot].reverse().find((entry) => entry.wsSent && entry.executionId)?.executionId;
        executeUpdate(sentInSnapshot);
      }).catch(() => {});
      return;
    }
    executeUpdate(undefined);
  }

  /**
   * Strict non-queueing WS send for durable outbox dispatchers (such as ACL invalidations).
   * Throws immediately when no authenticated open socket is present or `socket.send()` fails,
   * so outbox rows remain unacknowledged for retry instead of silently succeeding.
   */
  sendToDaemonStrict(message: string): void {
    const parsed = this.parseJsonObject(message);
    const parsedType = parsed?.type;
    if (
      parsedType === DAEMON_COMMAND_TYPES.DAEMON_UPGRADE
      || parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC
      || parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST
      || parsedType === DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP
      || parsedType === DAEMON_COMMAND_TYPES.COMPUTER_USE
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_LIST_CANDIDATES
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_QUICK_START
      || parsedType === DAEMON_COMMAND_TYPES.PEER_AUDIT_CANCEL
      || (typeof parsedType === 'string' && parsedType.startsWith('remote_desktop.'))
    ) {
      throw new Error(`disallowed_strict_control_command:${String(parsedType)}`);
    }
    if (this.sendToDaemon !== WsBridge.prototype.sendToDaemon) {
      this.sendToDaemon(message);
      return;
    }
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) {
      throw new Error(`daemon_ws_not_open:${this.serverId}`);
    }
    this.daemonWs.send(this.adaptOutgoingDaemonMessage(message));
  }

  /**
   * Immediate non-queueing cron dispatch helper.
   * Unlike generic `sendToDaemon`, refuses disconnected sockets, generation
   * mismatches, and underlying socket write failures without enqueueing into
   * the reconnect queue, so the PG outbox can roll back to `pending_dispatch`.
   */
  sendCronDispatchNow(message: string, expectedGeneration?: number): boolean {
    const meta = this.parseCronDispatchMeta(message);
    if (this.sendToDaemon !== WsBridge.prototype.sendToDaemon) {
      const prev = meta ? this.setLastSentCronExecution(meta.jobId, meta.executionId, this.daemonGeneration) : undefined;
      if (meta) this.markCronDispatchWsSent(meta.jobId, meta.executionId, true);
      try {
        const res = this.sendToDaemon(message) as unknown;
        if (res === false && meta) {
          this.restoreLastSentCronExecution(meta.jobId, prev);
          this.markCronDispatchWsSent(meta.jobId, meta.executionId, false);
        }
        return res !== false;
      } catch {
        if (meta) {
          this.restoreLastSentCronExecution(meta.jobId, prev);
          this.markCronDispatchWsSent(meta.jobId, meta.executionId, false);
        }
        return false;
      }
    }
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (expectedGeneration !== undefined && this.daemonGeneration !== expectedGeneration) {
      return false;
    }
    const prev = meta ? this.setLastSentCronExecution(meta.jobId, meta.executionId, this.daemonGeneration) : undefined;
    if (meta) this.markCronDispatchWsSent(meta.jobId, meta.executionId, true);
    try {
      this.daemonWs.send(this.adaptOutgoingDaemonMessage(message));
      return true;
    } catch (err) {
      if (meta) {
        this.restoreLastSentCronExecution(meta.jobId, prev);
        this.markCronDispatchWsSent(meta.jobId, meta.executionId, false);
      }
      logger.warn({ serverId: this.serverId, err }, 'Failed to send immediate cron dispatch to daemon');
      return false;
    }
  }

  private adaptOutgoingDaemonMessage(message: string): string {
    const parsed = this.parseJsonObject(message);
    if (!parsed || parsed.type !== SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY) {
      return message;
    }
    const rawConfig = parsed.config;
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
      return message;
    }
    const normalized = normalizeSharedContextRuntimeConfig(rawConfig as SharedContextRuntimeConfigInput);
    const adapted = adaptSharedContextRuntimeConfigForSupportedBackends(
      normalized,
      this.getSupportedSharedContextRuntimeBackends() ?? LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
    );
    return JSON.stringify({ ...parsed, config: adapted });
  }

  private parseJsonObject(message: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(message) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Validate an untrusted daemon exec-result envelope before it can touch the
   * generation-bound pending registry. This keeps malformed, oversized and
   * identity-injecting frames out of the HTTP/audit completion path.
   */
  private resolveValidatedMachineExecResult(message: Record<string, unknown>): boolean {
    const validated = validateMachineExecResultFrame(message);
    if (!validated.ok) {
      WsBridge.invalidMachineExecResultsDropped++;
      return false;
    }
    return resolvePendingExec(this.serverId, this.daemonGeneration, validated.value);
  }

  private resolveValidatedMachineExecListResult(message: Record<string, unknown>): boolean {
    const validated = validateMachineExecListResultFrame(message);
    if (!validated.ok) {
      WsBridge.invalidMachineExecResultsDropped++;
      return false;
    }
    return resolvePendingExecList(this.serverId, this.daemonGeneration, validated.value);
  }

  private resolveValidatedMachineExecStopResult(message: Record<string, unknown>): boolean {
    const validated = validateMachineExecStopResultFrame(message);
    if (!validated.ok) {
      WsBridge.invalidMachineExecResultsDropped++;
      return false;
    }
    return resolvePendingExecStop(this.serverId, this.daemonGeneration, validated.value);
  }

  /** Validate and generation-bind one live stdout/stderr fragment. */
  private resolveValidatedMachineExecChunk(message: Record<string, unknown>): boolean {
    const validated = validateMachineExecChunkFrame(message);
    if (!validated.ok) {
      WsBridge.invalidMachineExecChunksDropped++;
      return false;
    }
    return resolvePendingExecChunk(this.serverId, this.daemonGeneration, validated.value);
  }

  private resolveValidatedComputerUseResult(message: Record<string, unknown>): boolean {
    const validated = validateComputerUseResultFrame(message);
    if (!validated.ok) {
      WsBridge.invalidComputerUseResultsDropped++;
      return false;
    }
    return resolvePendingComputerUse(this.serverId, this.daemonGeneration, validated.value);
  }

  private isBrowserForbiddenDaemonCommandType(type: string): boolean {
    // Agent-skills, agent-MCP, capability, and authoritative server-pushed supervision
    // config commands alter daemon runtime state or policy; they originate only from
    // authenticated server routes/sync, never straight from a browser socket.
    return type === DAEMON_COMMAND_TYPES.SERVER_DELETE
      || type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED
      || type.startsWith('daemon.')
      || type.startsWith('capability.')
      || type.startsWith(AGENT_SKILLS_MESSAGE_PREFIX)
      || type.startsWith(AGENT_MCP_MESSAGE_PREFIX);
  }

  requestTimelineHistory(params: {
    sessionName: string;
    limit?: number;
    beforeTs?: number;
    afterTs?: number;
    budgetBytes?: number;
    includeDetails?: boolean;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    if (!this.isDaemonConnected()) {
      return Promise.reject(new Error('daemon_offline'));
    }
    if (params.abortSignal?.aborted) {
      return Promise.reject(new Error(TIMELINE_REQUEST_ERROR_REASONS.REQUEST_CANCELED));
    }

    const requestId = `watch-hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const timeoutMs = params.timeoutMs ?? HTTP_TIMELINE_TIMEOUT_MS;
    const boundedLimit = clampTimelineHistoryLimit(params.limit);
    const boundedBudgetBytes = clampTimelineHistoryBudget(params.budgetBytes);
    const outbound = boundTimelineHistoryRequest({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: params.sessionName,
      requestId,
      limit: boundedLimit,
      ...(typeof params.beforeTs === 'number' ? { beforeTs: params.beforeTs } : {}),
      ...(typeof params.afterTs === 'number' ? { afterTs: params.afterTs } : {}),
      budgetBytes: boundedBudgetBytes,
      ...(typeof params.includeDetails === 'boolean' ? { includeDetails: params.includeDetails } : {}),
    });

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let pending: PendingHttpTimelineRequest;
      const timer = setTimeout(() => {
        const current = this.pendingHttpTimelineRequests.get(requestId) ?? pending;
        this.settlePendingHttpTimelineRequest(requestId, current, () => reject(new Error('timeout')));
        this.pruneCanceledTimelineDataPlaneJobs();
        const cancelId = this.leaveTimelineRequestGroupMember(requestId);
        if (cancelId) this.cancelDaemonTimelineRequest(cancelId);
      }, timeoutMs);
      timer.unref?.();

      pending = { resolve, reject, timer, abortSignal: params.abortSignal };
      if (params.abortSignal) {
        pending.abortHandler = () => {
          incrementCounter('ws_bridge_timeline_data_plane_http_abort', {
            type: TIMELINE_MESSAGES.HISTORY,
            route: 'http_request',
          });
          this.settlePendingHttpTimelineRequest(requestId, pending, () => reject(new Error(TIMELINE_REQUEST_ERROR_REASONS.REQUEST_CANCELED)));
          this.pruneCanceledTimelineDataPlaneJobs();
          const cancelId = this.leaveTimelineRequestGroupMember(requestId);
          if (cancelId) this.cancelDaemonTimelineRequest(cancelId);
        };
        params.abortSignal.addEventListener('abort', pending.abortHandler, { once: true });
      }
      this.pendingHttpTimelineRequests.set(requestId, pending);

      // Share one daemon history request among identical HTTP/browser callers;
      // each caller still receives its own requestId on the response.
      if (this.registerTimelineHistoryAlias(outbound)) return;

      try {
        this.daemonWs!.send(JSON.stringify(outbound));
      } catch (err) {
        const current = this.pendingHttpTimelineRequests.get(requestId) ?? pending;
        this.settlePendingHttpTimelineRequest(requestId, current, () => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
        this.leaveTimelineRequestGroupMember(requestId);
      }
    });
  }

  getRecentText(sessionName: string): WatchRecentTextRow[] {
    if (this.incognitoSessions.has(sessionName)) return [];
    const rows = this.recentTextBySession.get(sessionName);
    return rows ? rows.map((row) => ({ ...row })) : [];
  }

  async getRecentTextForWatch(sessionName: string, timeoutMs = 1500): Promise<WatchRecentTextRow[]> {
    if (this.incognitoSessions.has(sessionName)) return [];
    const cached = this.getRecentText(sessionName);
    if (cached.length > 0 || !this.isDaemonConnected()) return cached;

    const pending = this.pendingRecentTextBackfills.get(sessionName);
    if (pending) return pending;

    const backfill = this.requestTimelineHistory({
      sessionName,
      limit: WATCH_RECENT_TEXT_CAP * 8,
      timeoutMs,
    }).then((response) => {
      const events = Array.isArray(response.events) ? response.events : [];
      const provenanceUpdates: Array<{ eventId: string; excluded: boolean; ts: number }> = [];
      const rows = mergeRecentTextRows(
        events
          .filter((event): event is Record<string, unknown> => !!event && typeof event === 'object')
          .map((event) => {
            if (isIncognitoSession(event.payload)) return null;
            const row = recentTextRowFromTimelineEvent(event);
            if (!row) return null;
            const payload = event.payload as Record<string, unknown> | undefined;
            const excluded = payload?.streaming === true || payload?.automation === true;
            provenanceUpdates.push({ eventId: row.eventId, excluded, ts: row.ts });
            return row;
          })
          .filter((row): row is WatchRecentTextRow => row !== null),
      );
      if (rows.length > 0) {
        this.recentTextBySession.set(sessionName, rows);
        provenanceUpdates.sort((a, b) => a.ts - b.ts);
        this.syncLiveActivityExcludedRecentIdsForSession(sessionName, provenanceUpdates);
      }
      return rows.map((row) => ({ ...row }));
    }).catch(() => []).finally(() => {
      this.pendingRecentTextBackfills.delete(sessionName);
    });

    this.pendingRecentTextBackfills.set(sessionName, backfill);
    return backfill;
  }

  /** Current daemon connection generation (binds pending MACHINE_EXEC results). */
  daemonConnectionGeneration(): number {
    return this.daemonGeneration;
  }

  // ── L4 TCP Tunnel Multiplexer ──────────────────────────────────────────────

  private getTcpTunnelLimits(): TcpTunnelRuntimeLimits {
    return {
      maxTunnelsPerUser: this.tcpTunnelLimitsOverride?.maxTunnelsPerUser ?? TCP_TUNNEL_LIMITS.MAX_TUNNELS_PER_USER_PER_BRIDGE,
      maxTunnelsPerBridge: this.tcpTunnelLimitsOverride?.maxTunnelsPerBridge ?? TCP_TUNNEL_LIMITS.MAX_TUNNELS_PER_BRIDGE,
      idleTimeoutMs: this.tcpTunnelLimitsOverride?.idleTimeoutMs ?? TCP_TUNNEL_LIMITS.IDLE_TIMEOUT_MS,
      maxLifetimeMs: this.tcpTunnelLimitsOverride?.maxLifetimeMs ?? TCP_TUNNEL_LIMITS.MAX_LIFETIME_MS,
      bridgeWsHighWaterBytes: this.tcpTunnelLimitsOverride?.bridgeWsHighWaterBytes ?? TCP_TUNNEL_LIMITS.MAX_BRIDGE_WS_BUFFERED_BYTES,
      bridgeWsHardCapBytes: this.tcpTunnelLimitsOverride?.bridgeWsHardCapBytes ?? TCP_TUNNEL_LIMITS.MAX_BRIDGE_WS_HARD_CAP_BYTES,
      daemonAbortFlushTimeoutMs: this.tcpTunnelLimitsOverride?.daemonAbortFlushTimeoutMs ?? 150,
    };
  }

  setTcpTunnelLimitsForTests(limits: Partial<TcpTunnelRuntimeLimits> | null): void {
    this.tcpTunnelLimitsOverride = limits ? { ...limits } : null;
  }

  isControlledNode(): boolean {
    return this.daemonNodeRole === NODE_ROLE.CONTROLLED;
  }

  getActiveTcpTunnelCountForUser(userId: string): number {
    let count = 0;
    for (const session of this.tcpTunnelSessions) {
      if (!session.closed && session.userId === userId) count += 1;
    }
    return count;
  }

  hasTcpTunnelCapacity(userId: string): boolean {
    const limits = this.getTcpTunnelLimits();
    if (this.tcpTunnelSessions.size >= limits.maxTunnelsPerBridge) return false;
    return this.getActiveTcpTunnelCountForUser(userId) < limits.maxTunnelsPerUser;
  }

  private allocateTcpTunnelStreamId(): number {
    for (let attempts = 0; attempts < 1024; attempts++) {
      const id = this.nextTcpTunnelStreamId;
      this.nextTcpTunnelStreamId = this.nextTcpTunnelStreamId >= 0xffff_ffff ? 1 : this.nextTcpTunnelStreamId + 1;
      if (id !== 0 && !this.tcpTunnelStreams.has(id)) return id;
    }
    return 0;
  }

  beginPendingTcpTunnelRegistration(
    userId: string,
    sessionEpoch: number,
    companion?: CompanionProvenance,
    targetIssuedAt?: number,
  ): PendingTcpTunnelRegistration {
    const pending: PendingTcpTunnelRegistration = {
      userId,
      sessionEpoch,
      ...(companion ? { companion } : {}),
      ...(targetIssuedAt !== undefined ? { targetIssuedAt } : {}),
      revoked: false,
      revokedHttpStatus: '401 Unauthorized',
      revokedCloseCode: ACCOUNT_WS_CLOSE_CODE,
      revokedReason: 'session_revoked',
    };
    this.pendingTcpTunnelRegistrations.add(pending);
    return pending;
  }

  endPendingTcpTunnelRegistration(pending: PendingTcpTunnelRegistration): void {
    if (this.pendingTcpTunnelRegistrations.delete(pending)) {
      this.maybeCleanup();
    }
  }

  hasPendingTcpTunnelRegistrations(): boolean {
    return this.pendingTcpTunnelRegistrations.size > 0;
  }

  private revokePendingTcpTunnelRegistrations(
    predicate: (pending: PendingTcpTunnelRegistration) => boolean,
    httpStatus: PendingTcpTunnelRegistration['revokedHttpStatus'],
    closeCode: number,
    reason: string,
    body?: string,
  ): void {
    for (const pending of this.pendingTcpTunnelRegistrations) {
      if (pending.revoked || !predicate(pending)) continue;
      pending.revoked = true;
      pending.revokedHttpStatus = httpStatus;
      pending.revokedCloseCode = closeCode;
      pending.revokedReason = reason;
      if (body !== undefined) pending.revokedBody = body;
    }
  }

  private getEffectiveTcpFrameBudget(limits: TcpTunnelRuntimeLimits, priority: TcpTunnelFramePriority): number {
    if (priority === 'close') return limits.bridgeWsHardCapBytes;
    const headroom = Math.min(TCP_TUNNEL_LIMITS.CLOSE_HEADROOM_BYTES, Math.floor(limits.bridgeWsHardCapBytes / 4));
    return Math.max(0, limits.bridgeWsHardCapBytes - headroom);
  }

  private sendClientTcpFrame(
    session: TcpTunnelSessionState,
    frame: Uint8Array,
    priority: TcpTunnelFramePriority = 'normal',
  ): boolean {
    if (session.ws.readyState !== WebSocket.OPEN) return false;
    const limits = this.getTcpTunnelLimits();
    const buffered = typeof session.ws.bufferedAmount === 'number' ? session.ws.bufferedAmount : 0;
    const budget = this.getEffectiveTcpFrameBudget(limits, priority);
    if (buffered + frame.byteLength > budget) {
      if (!session.closed) {
        this.closeTcpTunnelSession(session, 1008, 'backpressure_limit_exceeded');
      }
      return false;
    }
    try {
      session.ws.send(frame);
      return true;
    } catch {
      this.cleanupTcpTunnelSession(session);
      return false;
    }
  }

  private trySendDaemonTcpFrameBudgeted(
    session: TcpTunnelSessionState | null,
    frame: Uint8Array,
    priority: TcpTunnelFramePriority = 'normal',
    expectedGeneration?: number,
  ): 'sent' | 'saturated' | 'send_failed' | 'offline' {
    if (!this.daemonWs || !this.authenticated || this.daemonWs.readyState !== WebSocket.OPEN) {
      return 'offline';
    }
    if (expectedGeneration !== undefined && this.daemonGeneration !== expectedGeneration) {
      return 'offline';
    }
    const limits = this.getTcpTunnelLimits();
    const daemonBuffered = typeof this.daemonWs.bufferedAmount === 'number' ? this.daemonWs.bufferedAmount : 0;
    const budget = this.getEffectiveTcpFrameBudget(limits, priority);
    if (daemonBuffered + frame.byteLength > budget) {
      if (session && !session.closed) {
        this.closeTcpTunnelSession(session, 1008, 'backpressure_limit_exceeded');
      }
      return 'saturated';
    }
    if (
      session
      && !session.closed
      && priority === 'normal'
      && daemonBuffered >= limits.bridgeWsHighWaterBytes
      && !session.pausedUplink
      && typeof (session.ws as { pause?: () => void }).pause === 'function'
    ) {
      session.pausedUplink = true;
      try {
        (session.ws as { pause?: () => void }).pause?.();
      } catch {
        // ignore
      }
      this.scheduleTcpTunnelUplinkResume(session);
    }
    try {
      this.daemonWs.send(frame);
      return 'sent';
    } catch (err) {
      logger.warn({ serverId: this.serverId, err }, 'Failed to send daemon tcp-tunnel frame');
      return 'send_failed';
    }
  }

  private clearPendingDaemonAbortTimer(): void {
    if (this.pendingDaemonAbortTimer) {
      clearTimeout(this.pendingDaemonAbortTimer);
      this.pendingDaemonAbortTimer = null;
    }
  }

  private clearPendingDaemonTunnelAbortsForGeneration(generation?: number): void {
    this.clearPendingDaemonAbortTimer();
    for (const [streamId, stream] of [...this.tcpTunnelStreams]) {
      if (stream.pendingAbort && (generation === undefined || stream.session.daemonGeneration === generation)) {
        this.tcpTunnelStreams.delete(streamId);
      }
    }
    if (!this.disposed) {
      this.maybeCleanup();
    }
  }

  private schedulePendingDaemonAbortFlush(): void {
    if (this.pendingDaemonAbortTimer) return;
    let minDelay = 10;
    const now = Date.now();
    for (const stream of this.tcpTunnelStreams.values()) {
      if (!stream.pendingAbort || stream.pendingAbortDeadlineAt === undefined) continue;
      minDelay = Math.min(minDelay, Math.max(1, stream.pendingAbortDeadlineAt - now));
    }
    const timer = setTimeout(() => {
      this.pendingDaemonAbortTimer = null;
      this.flushPendingDaemonTunnelAborts();
    }, minDelay);
    timer.unref?.();
    this.pendingDaemonAbortTimer = timer;
  }

  private flushPendingDaemonTunnelAborts(): void {
    this.clearPendingDaemonAbortTimer();
    const now = Date.now();
    let hasRemaining = false;
    for (const [streamId, stream] of [...this.tcpTunnelStreams]) {
      if (!stream.pendingAbort) continue;
      const gen = stream.session.daemonGeneration;
      if (!this.isDaemonConnected() || gen !== this.daemonGeneration || this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
        this.tcpTunnelStreams.delete(streamId);
        continue;
      }
      const res = this.trySendDaemonTcpFrameBudgeted(
        null,
        packDaemonTcpTunnelCloseAbortFrame(streamId),
        'close',
        gen,
      );
      if (res === 'sent' || res === 'offline') {
        this.tcpTunnelStreams.delete(streamId);
        continue;
      }
      if (res === 'send_failed' || now >= (stream.pendingAbortDeadlineAt ?? 0)) {
        this.kickDaemon({
          code: 1001,
          reason: res === 'send_failed' ? 'tunnel_abort_send_failed' : 'tunnel_abort_backpressure',
          terminate: true,
        });
        return;
      }
      hasRemaining = true;
    }
    if (hasRemaining) {
      this.schedulePendingDaemonAbortFlush();
    } else {
      this.maybeCleanup();
    }
  }

  private abortOrDeferDaemonStream(stream: TcpTunnelStreamState, session: TcpTunnelSessionState): void {
    if (session.connToStream.get(stream.connId) === stream.streamId) {
      session.connToStream.delete(stream.connId);
    }
    session.drainingStreams.delete(stream.streamId);
    const canNotifyDaemon =
      this.isDaemonConnected()
      && session.daemonGeneration === this.daemonGeneration
      && this.daemonNodeRole !== NODE_ROLE.CONTROLLED;
    if (!canNotifyDaemon) {
      this.tcpTunnelStreams.delete(stream.streamId);
      return;
    }
    const res = this.trySendDaemonTcpFrameBudgeted(
      null,
      packDaemonTcpTunnelCloseAbortFrame(stream.streamId),
      'close',
      session.daemonGeneration,
    );
    if (res === 'sent' || res === 'offline') {
      this.tcpTunnelStreams.delete(stream.streamId);
      return;
    }
    if (res === 'send_failed') {
      this.tcpTunnelStreams.delete(stream.streamId);
      this.kickDaemon({ code: 1001, reason: 'tunnel_abort_send_failed', terminate: true });
      return;
    }
    // Queue saturated: preserve termination ownership on the exact stream until ABORT sends or daemon generation is closed.
    stream.pendingAbort = true;
    stream.finCompleted = true;
    if (stream.pendingAbortDeadlineAt === undefined) {
      stream.pendingAbortDeadlineAt = Date.now() + this.getTcpTunnelLimits().daemonAbortFlushTimeoutMs;
    }
    this.tcpTunnelStreams.set(stream.streamId, stream);
    this.schedulePendingDaemonAbortFlush();
  }

  private moveStreamToDraining(stream: TcpTunnelStreamState): void {
    if (stream.finCompleted) return;
    stream.finCompleted = true;
    if (stream.session.connToStream.get(stream.connId) === stream.streamId) {
      stream.session.connToStream.delete(stream.connId);
    }
    stream.session.drainingStreams.add(stream.streamId);
  }

  private releaseStreamCompletely(stream: TcpTunnelStreamState): void {
    if (stream.session.connToStream.get(stream.connId) === stream.streamId) {
      stream.session.connToStream.delete(stream.connId);
    }
    stream.session.drainingStreams.delete(stream.streamId);
    this.tcpTunnelStreams.delete(stream.streamId);
  }

  private armTcpTunnelSessionExpiryTimer(session: TcpTunnelSessionState): void {
    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (session.closed) return;
    const limits = this.getTcpTunnelLimits();
    const now = Date.now();
    const idleDeadline = session.lastActivityAt + limits.idleTimeoutMs;
    const lifeDeadline = session.createdAt + limits.maxLifetimeMs;
    const nextDeadline = Math.min(idleDeadline, lifeDeadline);
    const delayMs = Math.max(1, nextDeadline - now);
    const reason = lifeDeadline <= idleDeadline ? 'tunnel_max_lifetime' : 'tunnel_idle_timeout';
    const timer = setTimeout(() => {
      session.expiryTimer = null;
      if (session.closed) return;
      const current = Date.now();
      const latestLimits = this.getTcpTunnelLimits();
      if (current - session.createdAt >= latestLimits.maxLifetimeMs) {
        this.closeTcpTunnelSession(session, 1000, 'tunnel_max_lifetime');
        return;
      }
      if (current - session.lastActivityAt >= latestLimits.idleTimeoutMs) {
        this.closeTcpTunnelSession(session, 1000, reason);
        return;
      }
      this.armTcpTunnelSessionExpiryTimer(session);
    }, delayMs);
    timer.unref?.();
    session.expiryTimer = timer;
  }

  private scheduleTcpTunnelUplinkResume(session: TcpTunnelSessionState): void {
    if (session.closed || session.uplinkDrainTimer) return;
    const timer = setTimeout(() => {
      session.uplinkDrainTimer = null;
      if (session.closed) return;
      const limits = this.getTcpTunnelLimits();
      const resumeAt = Math.floor(limits.bridgeWsHighWaterBytes / 2);
      const daemonBuffered = this.daemonWs && typeof this.daemonWs.bufferedAmount === 'number'
        ? this.daemonWs.bufferedAmount
        : 0;
      if (daemonBuffered < resumeAt) {
        session.pausedUplink = false;
        try {
          (session.ws as { resume?: () => void }).resume?.();
        } catch {
          // ignore
        }
        return;
      }
      this.scheduleTcpTunnelUplinkResume(session);
    }, 20);
    timer.unref?.();
    session.uplinkDrainTimer = timer;
  }

  private isSessionActiveForCurrentDaemon(session: TcpTunnelSessionState): boolean {
    return (
      !session.closed
      && this.tcpTunnelSessions.has(session)
      && session.ws.readyState === WebSocket.OPEN
      && this.isDaemonConnected()
      && this.daemonNodeRole !== NODE_ROLE.CONTROLLED
      && session.daemonGeneration === this.daemonGeneration
    );
  }

  registerTcpTunnelSession(
    ws: WebSocket,
    userId: string,
    port: number,
    sessionEpoch: number,
    db?: Database,
    pendingRegistration?: PendingTcpTunnelRegistration,
    companion?: CompanionProvenance,
    targetIssuedAt?: number,
  ): void {
    if (db && !this.db) this.db = db;
    if (pendingRegistration?.revoked) {
      try { ws.close(pendingRegistration.revokedCloseCode, pendingRegistration.revokedReason); } catch { /* ignore */ }
      return;
    }
    if (!this.isDaemonConnected()) {
      try { ws.close(1001, 'daemon_disconnected'); } catch { /* ignore */ }
      return;
    }
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      try { ws.close(1008, 'controlled_node_denied'); } catch { /* ignore */ }
      return;
    }
    if (!this.hasTcpTunnelCapacity(userId)) {
      try { ws.close(1008, 'tunnel_limit_exceeded'); } catch { /* ignore */ }
      return;
    }

    const effectiveCompanion = companion ?? pendingRegistration?.companion;
    const effectiveTargetIssuedAt = targetIssuedAt ?? pendingRegistration?.targetIssuedAt;
    const now = Date.now();
    const session: TcpTunnelSessionState = {
      ws,
      userId,
      port,
      sessionEpoch,
      ...(effectiveCompanion ? { companion: effectiveCompanion } : {}),
      ...(effectiveTargetIssuedAt !== undefined ? { targetIssuedAt: effectiveTargetIssuedAt } : {}),
      daemonGeneration: this.daemonGeneration,
      createdAt: now,
      lastActivityAt: now,
      closed: false,
      pausedUplink: false,
      uplinkDrainTimer: null,
      expiryTimer: null,
      connToStream: new Map(),
      drainingStreams: new Set(),
    };
    this.tcpTunnelSessions.add(session);
    this.armTcpTunnelSessionExpiryTimer(session);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (session.closed || !this.tcpTunnelSessions.has(session) || session.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (!this.isDaemonConnected() || session.daemonGeneration !== this.daemonGeneration) {
        this.closeTcpTunnelSession(session, 1001, 'daemon_disconnected');
        return;
      }
      if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
        this.closeTcpTunnelSession(session, 1008, 'controlled_node_denied');
        return;
      }

      const limits = this.getTcpTunnelLimits();
      const msgNow = Date.now();
      if (msgNow - session.createdAt >= limits.maxLifetimeMs) {
        this.closeTcpTunnelSession(session, 1000, 'tunnel_max_lifetime');
        return;
      }
      session.lastActivityAt = msgNow;
      if (!session.expiryTimer) {
        this.armTcpTunnelSessionExpiryTimer(session);
      }

      if (!isBinary) {
        this.closeTcpTunnelSession(session, 1008, 'binary_required');
        return;
      }
      const raw = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      const parsed = parseClientTcpTunnelFrame(raw);
      if (!parsed) {
        this.closeTcpTunnelSession(session, 1008, 'invalid_tunnel_frame');
        return;
      }

      if (parsed.op === TCP_TUNNEL_OP.PING) {
        this.sendClientTcpFrame(session, packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG), 'normal');
        return;
      }

      if (parsed.op === TCP_TUNNEL_OP.PONG) {
        return;
      }

      if (parsed.op === TCP_TUNNEL_OP.OPENED) {
        this.closeTcpTunnelSession(session, 1008, 'invalid_tunnel_op');
        return;
      }

      if (parsed.op === TCP_TUNNEL_OP.OPEN) {
        if (!this.isSessionActiveForCurrentDaemon(session)) {
          this.closeTcpTunnelSession(session, 1001, 'daemon_disconnected');
          return;
        }
        if (session.connToStream.has(parsed.connId)) {
          return;
        }
        if (
          (session.connToStream.size + session.drainingStreams.size) >= TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_SESSION
          || this.tcpTunnelStreams.size >= TCP_TUNNEL_LIMITS.MAX_STREAMS_PER_BRIDGE
        ) {
          this.sendClientTcpFrame(session, packClientTcpTunnelCloseAbortFrame(parsed.connId), 'close');
          return;
        }
        const streamId = this.allocateTcpTunnelStreamId();
        if (streamId === 0) {
          this.sendClientTcpFrame(session, packClientTcpTunnelCloseAbortFrame(parsed.connId), 'close');
          return;
        }
        session.connToStream.set(parsed.connId, streamId);
        this.tcpTunnelStreams.set(streamId, {
          streamId,
          connId: parsed.connId,
          session,
          clientFin: false,
          daemonFin: false,
          finCompleted: false,
        });
        const openSend = this.trySendDaemonTcpFrameBudgeted(
          session,
          packDaemonTcpTunnelOpenFrame(streamId, session.port),
          'normal',
          session.daemonGeneration,
        );
        if (openSend !== 'sent') {
          if (session.connToStream.get(parsed.connId) === streamId) {
            session.connToStream.delete(parsed.connId);
          }
          this.tcpTunnelStreams.delete(streamId);
          if (openSend === 'send_failed') {
            this.kickDaemon({ code: 1001, reason: 'tunnel_daemon_send_failed', terminate: true });
          } else if (!session.closed) {
            this.closeTcpTunnelSession(session, 1001, 'daemon_disconnected');
          }
        }
        return;
      }

      const streamId = session.connToStream.get(parsed.connId);
      if (streamId === undefined) return;
      const stream = this.tcpTunnelStreams.get(streamId);
      if (!stream || stream.finCompleted || stream.pendingAbort) return;

      if (parsed.op === TCP_TUNNEL_OP.DATA) {
        if (stream.clientFin) return;
        const daemonFrame = packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.DATA, parsed.payload);
        const dataSend = this.trySendDaemonTcpFrameBudgeted(session, daemonFrame, 'normal', session.daemonGeneration);
        if (dataSend === 'send_failed') {
          this.kickDaemon({ code: 1001, reason: 'tunnel_daemon_send_failed', terminate: true });
        }
        return;
      }

      if (parsed.op === TCP_TUNNEL_OP.CLOSE) {
        if (isTcpTunnelAbortClose(parsed.payload)) {
          this.abortOrDeferDaemonStream(stream, session);
          return;
        }
        if (stream.clientFin) return;
        stream.clientFin = true;
        const finSend = this.trySendDaemonTcpFrameBudgeted(
          session,
          packDaemonTcpTunnelFrame(streamId, TCP_TUNNEL_OP.CLOSE),
          'close',
          session.daemonGeneration,
        );
        if (finSend === 'send_failed') {
          this.kickDaemon({ code: 1001, reason: 'tunnel_daemon_send_failed', terminate: true });
          return;
        }
        if (finSend === 'saturated') {
          if (!session.closed) {
            this.closeTcpTunnelSession(session, 1008, 'backpressure_limit_exceeded');
          }
          return;
        }
        if (stream.daemonFin) {
          this.moveStreamToDraining(stream);
        }
      }
    });

    ws.on('close', () => {
      this.cleanupTcpTunnelSession(session);
    });

    ws.on('error', () => {
      this.cleanupTcpTunnelSession(session);
    });
  }

  private handleDaemonTcpTunnelFrame(data: Buffer): void {
    const parsed = parseDaemonTcpTunnelFrame(data);
    if (!parsed) return;
    if (parsed.op === TCP_TUNNEL_OP.PING) {
      const pongSend = this.trySendDaemonTcpFrameBudgeted(null, packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG), 'normal', this.daemonGeneration);
      if (pongSend === 'send_failed') {
        this.kickDaemon({ code: 1001, reason: 'tunnel_daemon_send_failed', terminate: true });
      }
      return;
    }
    if (parsed.op === TCP_TUNNEL_OP.PONG || parsed.op === TCP_TUNNEL_OP.OPEN) {
      return;
    }

    const stream = this.tcpTunnelStreams.get(parsed.streamId);
    if (!stream) return;
    const session = stream.session;
    if (stream.pendingAbort) {
      if (parsed.op === TCP_TUNNEL_OP.CLOSE && (isTcpTunnelAbortClose(parsed.payload) || isTcpTunnelDrainedClose(parsed.payload))) {
        this.releaseStreamCompletely(stream);
        this.maybeCleanup();
      } else {
        this.flushPendingDaemonTunnelAborts();
      }
      return;
    }
    if (!this.isSessionActiveForCurrentDaemon(session)) {
      return;
    }

    const limits = this.getTcpTunnelLimits();
    const now = Date.now();
    if (now - session.createdAt >= limits.maxLifetimeMs) {
      this.closeTcpTunnelSession(session, 1000, 'tunnel_max_lifetime');
      return;
    }
    session.lastActivityAt = now;
    if (!session.expiryTimer) {
      this.armTcpTunnelSessionExpiryTimer(session);
    }

    if (parsed.op === TCP_TUNNEL_OP.OPENED) {
      if (stream.finCompleted) return;
      this.sendClientTcpFrame(session, packClientTcpTunnelFrame(stream.connId, TCP_TUNNEL_OP.OPENED), 'normal');
      return;
    }

    if (parsed.op === TCP_TUNNEL_OP.DATA) {
      if (stream.daemonFin || stream.finCompleted) return;
      const clientFrame = packClientTcpTunnelFrame(stream.connId, TCP_TUNNEL_OP.DATA, parsed.payload);
      this.sendClientTcpFrame(session, clientFrame, 'normal');
      return;
    }

    if (parsed.op === TCP_TUNNEL_OP.CLOSE) {
      const isAbort = isTcpTunnelAbortClose(parsed.payload);
      const isDrained = isTcpTunnelDrainedClose(parsed.payload);
      if (isAbort) {
        const wasFinCompleted = stream.finCompleted;
        this.releaseStreamCompletely(stream);
        if (!wasFinCompleted) {
          this.sendClientTcpFrame(session, packClientTcpTunnelCloseAbortFrame(stream.connId), 'close');
        }
        return;
      }
      if (isDrained) {
        this.releaseStreamCompletely(stream);
        return;
      }
      if (stream.daemonFin || stream.finCompleted) return;
      stream.daemonFin = true;
      if (stream.clientFin) {
        this.moveStreamToDraining(stream);
      }
      this.sendClientTcpFrame(session, packClientTcpTunnelFrame(stream.connId, TCP_TUNNEL_OP.CLOSE), 'close');
    }
  }

  private cleanupTcpTunnelSession(session: TcpTunnelSessionState): void {
    const wasRegistered = this.tcpTunnelSessions.delete(session);
    if (session.closed && !wasRegistered) return;
    session.closed = true;
    if (session.uplinkDrainTimer) {
      clearTimeout(session.uplinkDrainTimer);
      session.uplinkDrainTimer = null;
    }
    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (session.pausedUplink) {
      session.pausedUplink = false;
      try {
        (session.ws as { resume?: () => void }).resume?.();
      } catch {
        // ignore
      }
    }
    const activeAndDraining = new Set<number>([
      ...session.connToStream.values(),
      ...session.drainingStreams,
    ]);
    for (const streamId of activeAndDraining) {
      const stream = this.tcpTunnelStreams.get(streamId);
      if (stream) {
        this.abortOrDeferDaemonStream(stream, session);
      }
    }
    session.connToStream.clear();
    session.drainingStreams.clear();
    this.maybeCleanup();
  }

  private closeTcpTunnelSession(session: TcpTunnelSessionState, code: number, reason: string): void {
    this.cleanupTcpTunnelSession(session);
    try {
      session.ws.close(code, reason);
    } catch {
      // ignore already closed
    }
  }

  private closeAllTcpTunnels(code: number, reason: string): void {
    this.revokePendingTcpTunnelRegistrations(
      () => true,
      code === 1008 ? '403 Forbidden' : '503 Service Unavailable',
      code,
      reason,
    );
    for (const session of [...this.tcpTunnelSessions]) {
      this.closeTcpTunnelSession(session, code, reason);
    }
  }

  async revalidateTcpTunnelSessions(userId?: string, dbOverride?: Database): Promise<number> {
    const activeDb = dbOverride ?? this.db;
    if (!activeDb) return 0;
    const candidates = [...this.tcpTunnelSessions].filter((s) => !s.closed && (!userId || s.userId === userId));
    const pendingCandidates = [...this.pendingTcpTunnelRegistrations].filter((p) => !p.revoked && (!userId || p.userId === userId));
    if (candidates.length === 0 && pendingCandidates.length === 0) return 0;

    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      this.revokePendingTcpTunnelRegistrations(
        (p) => !userId || p.userId === userId,
        '403 Forbidden',
        1008,
        'controlled_node_denied',
      );
      for (const session of candidates) {
        this.closeTcpTunnelSession(session, 1008, 'controlled_node_denied');
      }
      return candidates.length;
    }

    let closedCount = 0;
    const uniqueUsers = [...new Set([...candidates.map((s) => s.userId), ...pendingCandidates.map((p) => p.userId)])];
    for (const uid of uniqueUsers) {
      const survivingPendingCompanions: PendingTcpTunnelRegistration[] = [];
      const survivingSessionCompanions: TcpTunnelSessionState[] = [];
      try {
        const userAccess = await loadUserAccess(activeDb, uid);
        const decision = evaluateUserAccess(userAccess);
        const tunnelAccess = await resolveStandardServerTunnelAccess(activeDb, {
          serverId: this.serverId,
          userId: uid,
        });
        for (const pending of pendingCandidates) {
          if (pending.userId !== uid || pending.revoked) continue;
          if (!decision.ok) {
            pending.revoked = true;
            pending.revokedHttpStatus = '401 Unauthorized';
            pending.revokedCloseCode = ACCOUNT_WS_CLOSE_CODE;
            pending.revokedReason = decision.code;
          } else if (userAccess?.passwordMustChange) {
            pending.revoked = true;
            pending.revokedHttpStatus = '403 Forbidden';
            pending.revokedCloseCode = ACCOUNT_WS_CLOSE_CODE;
            pending.revokedReason = AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED;
            pending.revokedBody = JSON.stringify({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED });
          } else if (userAccess && userAccess.sessionsValidAfter > pending.sessionEpoch) {
            pending.revoked = true;
            pending.revokedHttpStatus = '401 Unauthorized';
            pending.revokedCloseCode = ACCOUNT_WS_CLOSE_CODE;
            pending.revokedReason = 'session_revoked';
          } else if (!tunnelAccess.ok) {
            pending.revoked = true;
            pending.revokedHttpStatus = '403 Forbidden';
            pending.revokedCloseCode = 1008;
            pending.revokedReason = 'access_revoked';
          } else if (pending.companion) {
            survivingPendingCompanions.push(pending);
          }
        }
        for (const session of candidates) {
          if (session.userId !== uid || session.closed) continue;
          if (!decision.ok) {
            closedCount += 1;
            this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, decision.code);
          } else if (userAccess?.passwordMustChange) {
            closedCount += 1;
            this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED);
          } else if (userAccess && userAccess.sessionsValidAfter > session.sessionEpoch) {
            closedCount += 1;
            this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, 'session_revoked');
          } else if (!tunnelAccess.ok) {
            closedCount += 1;
            this.closeTcpTunnelSession(session, 1008, 'access_revoked');
          } else if (session.companion) {
            survivingSessionCompanions.push(session);
          }
        }
      } catch {
        for (const pending of pendingCandidates) {
          if (pending.userId === uid && !pending.revoked) {
            pending.revoked = true;
            pending.revokedHttpStatus = '403 Forbidden';
            pending.revokedCloseCode = 1008;
            pending.revokedReason = 'revalidation_failed';
          }
        }
        for (const session of candidates) {
          if (session.userId === uid && !session.closed) {
            closedCount += 1;
            this.closeTcpTunnelSession(session, 1008, 'revalidation_failed');
          }
        }
        continue;
      }

      if (survivingPendingCompanions.length === 0 && survivingSessionCompanions.length === 0) {
        continue;
      }

      // Companion-specific authorization checks run isolated per credential so an unexpected error on one
      // companion provenance fails closed only for that derived connection and never collateralizes native
      // user tunnels or unrelated companion parents.
      const companionVerdictCache = new Map<string, Promise<boolean>>();
      const checkCompanionAllowed = (companion: CompanionProvenance, targetIssuedAt?: number): Promise<boolean> => {
        const key = [
          companion.parentUserId,
          companion.source,
          companion.slotFamilyHash ?? '',
          companion.parentIat ?? '',
          targetIssuedAt ?? '',
        ].join('\0');
        let cached = companionVerdictCache.get(key);
        if (!cached) {
          cached = tryVerifyCompanionAuthorization(activeDb, {
            targetUserId: uid,
            ...companion,
            ...(targetIssuedAt !== undefined ? { targetIat: targetIssuedAt } : {}),
          }).then((res) => res.ok);
          companionVerdictCache.set(key, cached);
        }
        return cached;
      };

      for (const pending of survivingPendingCompanions) {
        if (pending.revoked || !pending.companion) continue;
        const allowed = await checkCompanionAllowed(pending.companion, pending.targetIssuedAt);
        if (!allowed && !pending.revoked) {
          pending.revoked = true;
          pending.revokedHttpStatus = '403 Forbidden';
          pending.revokedCloseCode = ACCOUNT_WS_CLOSE_CODE;
          pending.revokedReason = COMPANION_REVOKED_WS_REASON;
        }
      }
      for (const session of survivingSessionCompanions) {
        if (session.closed || !session.companion) continue;
        const allowed = await checkCompanionAllowed(session.companion, session.targetIssuedAt);
        if (!allowed && !session.closed) {
          closedCount += 1;
          this.closeTcpTunnelSession(session, ACCOUNT_WS_CLOSE_CODE, COMPANION_REVOKED_WS_REASON);
        }
      }
    }
    return closedCount;
  }

  getActiveTcpTunnelSessionCount(): number {
    return this.tcpTunnelSessions.size;
  }

  getActiveTcpTunnelStreamCount(): number {
    return this.tcpTunnelStreams.size;
  }

  // ── File transfer correlation ──────────────────────────────────────────────

  /** Returns true if the daemon WebSocket is connected and authenticated. */
  isDaemonConnected(): boolean {
    return !!(this.daemonWs && this.authenticated);
  }

  /** Returns true when the connected daemon reported IMCODES_TASK_PAIR_ENGINE=legacy. */
  isTaskPairEngineEnvDisabled(): boolean {
    return this.taskPairEngineEnvDisabled;
  }

  /**
   * Close a live daemon WebSocket cleanly with 1012 (pod_rebalance) so the
   * daemon reconnects through ingress to its current consistent-hash pod.
   * Returns true if a sufficiently aged daemon connection was closed.
   */
  rebalanceDaemonConnection(
    minConnectionAgeMs = 5_000,
    requesterPodId?: string,
    now = Date.now(),
  ): boolean {
    const ws = this.daemonWs;
    if (!ws || !this.authenticated || this.daemonAuthenticatedAt <= 0) {
      return false;
    }
    const ageMs = now - this.daemonAuthenticatedAt;
    if (ageMs < minConnectionAgeMs) {
      return false;
    }
    logger.info(
      {
        serverId: this.serverId,
        podId: getPodIdentity(),
        requesterPodId: requesterPodId ?? null,
        connectionAgeMs: ageMs,
        closeCode: DAEMON_REBALANCE_WS_CLOSE_CODE,
        closeReason: DAEMON_REBALANCE_WS_CLOSE_REASON,
      },
      'Closing daemon WS for pod rebalance',
    );
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        this.rebalanceClosedWs.add(ws);
        ws.close(DAEMON_REBALANCE_WS_CLOSE_CODE, DAEMON_REBALANCE_WS_CLOSE_REASON);
        return true;
      }
    } catch (err) {
      this.rebalanceClosedWs.delete(ws);
      logger.warn({ serverId: this.serverId, err }, 'Failed closing daemon WS during rebalance');
    }
    return false;
  }

  /** Returns latest known heartbeat timestamp for an active daemon connection. */
  getLastHeartbeatAt(): number {
    if (!this.isDaemonConnected()) return 0;
    return Math.max(this.lastHeartbeatReceivedAt, this.lastHeartbeatDbWriteAt);
  }

  private isRemoteDesktopGuestOutboxTargetAvailable(): boolean {
    return this.authenticated
      && this.remoteDesktopAuthorityReadyGeneration === this.daemonGeneration
      && this.daemonWs?.readyState === WebSocket.OPEN
      && this.daemonAdvertisesRemoteDesktopProfile();
  }

  /**
   * Whether the connected daemon advertises a complete remote-desktop session
   * profile of any platform. The Windows v2 token alone was checked before,
   * so signaling for a macOS v3 node was refused after admission had passed.
   */
  private daemonAdvertisesRemoteDesktopProfile(): boolean {
    if (!this.daemonWs || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    return resolveRemoteDesktopSessionProfile(
      this.daemonNodeRole === NODE_ROLE.CONTROLLED
        ? [...this.controlledNodeCapabilities]
        : this.daemonP2pWorkflowCapabilities?.capabilities,
    ) !== null;
  }

  private applyRemoteDesktopGuestOutboxEffect(
    event: RemoteDesktopOutboxEvent,
    routeId: string,
    routeGeneration: number,
    authority: RemoteDesktopGuestOutboxAuthorityMatch,
  ): RemoteDesktopGuestDeliveryResult {
    if (!this.isRemoteDesktopGuestOutboxTargetAvailable()) return { status: 'not_owner' };
    return this.remoteDesktopRouter.applyGuestOutboxEffect(event, routeId, routeGeneration, authority);
  }

  /**
   * Send a file transfer request to daemon and await the correlated response.
   * Rejects if daemon is offline or the request times out.
   */
  sendFileTransferRequest(
    requestId: string,
    message: Record<string, unknown>,
    timeoutMs: number,
    onProgress?: (msg: Record<string, unknown>) => void,
    expectedGeneration?: number,
  ): Promise<Record<string, unknown>> {
    const socket = this.daemonWs;
    const generation = this.daemonGeneration;
    if (!socket || !this.authenticated || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('daemon_offline'));
    }
    if (expectedGeneration !== undefined && generation !== expectedGeneration) {
      return Promise.reject(new Error('daemon_generation_changed'));
    }
    if (this.pendingFileTransfers.has(requestId)) {
      return Promise.reject(new Error('request_id_conflict'));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFileTransfers.delete(requestId);
        reject(new Error('timeout'));
      }, timeoutMs);

      this.pendingFileTransfers.set(requestId, { resolve, reject, timer, onProgress });

      try {
        if (
          this.daemonWs !== socket
          || this.daemonGeneration !== generation
          || (expectedGeneration !== undefined && generation !== expectedGeneration)
          || !this.authenticated
          || socket.readyState !== WebSocket.OPEN
        ) {
          throw new Error('daemon_generation_changed');
        }
        socket.send(JSON.stringify(message));
      } catch (err) {
        this.pendingFileTransfers.delete(requestId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Reject all pending file transfer requests (e.g. when daemon disconnects).
   */
  private rejectAllPendingFileTransfers(reason: string): void {
    for (const [, pending] of this.pendingFileTransfers) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingFileTransfers.clear();
  }

  private rejectAllPendingHttpTimelineRequests(reason: string): void {
    for (const [requestId, pending] of [...this.pendingHttpTimelineRequests]) {
      this.settlePendingHttpTimelineRequest(requestId, pending, () => pending.reject(new Error(reason)));
    }
  }

  /**
   * Try to resolve a pending file transfer request.
   * Returns true if a matching pending request was found and resolved.
   */
  resolveFileTransfer(requestId: string, msg: Record<string, unknown>): boolean {
    const pending = this.pendingFileTransfers.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingFileTransfers.delete(requestId);
    pending.resolve(msg);
    return true;
  }

  notifyFileTransferProgress(requestId: string, msg: Record<string, unknown>): boolean {
    const pending = this.pendingFileTransfers.get(requestId);
    if (!pending) return false;
    pending.onProgress?.(msg);
    return true;
  }

  // ── Memory source resolution correlation ───────────────────────────────
  //
  // Mirrors sendFileTransferRequest — a unicast request/response over the
  // daemon WS gated by requestId. The `/api/memory/sources` HTTP route
  // calls this after the ingress has pod-sticky-routed the request to this
  // pod (the one holding the target daemon's WS).

  /**
   * Send a memory source resolution request to the daemon and await the
   * correlated reply. Rejects with 'daemon_offline' when the WS is not
   * authenticated, 'timeout' on slow daemons.
   */
  sendMemorySourcesRequest(
    requestId: string,
    projectionId: string,
    expectedProjectId: string,
    timeoutMs: number,
    expectedMeta?: {
      expectedScope?: string | null;
      expectedUserId?: string | null;
      expectedEnterpriseId?: string | null;
      expectedWorkspaceId?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    if (!this.isDaemonConnected()) {
      return Promise.reject(new Error('daemon_offline'));
    }
    return this.memorySourcesRequests.request(requestId, timeoutMs, () => {
      this.daemonWs!.send(JSON.stringify({
        type: MEMORY_WS.GET_SOURCES_REQUEST,
        requestId,
        projectionId,
        expectedProjectId,
        // The daemon stamps its own bound serverId on the reply, but we
        // also tell it our expected serverId so its log can flag mis-
        // routing when present.
        expectedServerId: this.serverId,
        ...(expectedMeta?.expectedScope ? { expectedScope: expectedMeta.expectedScope } : {}),
        ...(expectedMeta?.expectedUserId ? { expectedUserId: expectedMeta.expectedUserId } : {}),
        ...(expectedMeta?.expectedEnterpriseId ? { expectedEnterpriseId: expectedMeta.expectedEnterpriseId } : {}),
        ...(expectedMeta?.expectedWorkspaceId ? { expectedWorkspaceId: expectedMeta.expectedWorkspaceId } : {}),
      }));
    });
  }

  /**
   * Ask the daemon to read or change the machine's agent configuration (Agent
   * Skills, MCP servers). Rejects with 'daemon_offline' or 'timeout'.
   */
  sendMachineConfigRequest(frame: Record<string, unknown> & { requestId: string }, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.isDaemonConnected()) {
      return Promise.reject(new Error('daemon_offline'));
    }
    return this.machineConfigRequests.request(frame.requestId, timeoutMs, () => {
      this.daemonWs!.send(JSON.stringify(frame));
    });
  }

  private runSerializedSessionDbMutation<T>(sessionName: string, fn: () => Promise<T>): Promise<T> {
    const key = sessionName || '__global__';
    const prev = this.sessionDbMutationChains.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.sessionDbMutationChains.set(key, tail);
    void tail.finally(() => {
      if (this.sessionDbMutationChains.get(key) === tail) {
        this.sessionDbMutationChains.delete(key);
      }
    });
    return run;
  }

  private runSerializedMultiSessionDbMutation<T>(sessionNames: string[], fn: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(sessionNames.filter(Boolean))].sort();
    if (uniqueSorted.length === 0) return fn();
    const prevs = uniqueSorted.map((key) => this.sessionDbMutationChains.get(key) ?? Promise.resolve());
    const run = Promise.all(prevs.map((prev) => prev.catch(() => undefined))).then(() => fn());
    const tail = run.then(() => undefined, () => undefined);
    for (const key of uniqueSorted) {
      this.sessionDbMutationChains.set(key, tail);
    }
    void tail.finally(() => {
      for (const key of uniqueSorted) {
        if (this.sessionDbMutationChains.get(key) === tail) {
          this.sessionDbMutationChains.delete(key);
        }
      }
    });
    return run;
  }

  private isSupersededSubSessionSync(sessionName: string, msg: Record<string, unknown>): boolean {
    const runtimeEpoch = typeof msg.runtimeEpoch === 'string' ? msg.runtimeEpoch : '';
    if (!runtimeEpoch) {
      // If a modern restart already committed on this session with a known runtimeEpoch,
      // reject any subsequent sync that lacks runtimeEpoch (pre-epoch / deferred snapshot).
      return (this.committedSessionRestartEpochs.get(sessionName) ?? 0) > 0
        && this.lastObservedSubSessionRuntimeEpoch.has(sessionName);
    }
    return this.supersededSubSessionRuntimeEpochs.get(sessionName)?.has(runtimeEpoch) === true;
  }

  private parseAppliedRestartState(raw: unknown): AppliedSessionRestartState | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.agentType !== 'string' || !obj.agentType.trim()) return null;
    const strOrNull = (val: unknown): string | null =>
      (typeof val === 'string' && val.length > 0 ? val : null);
    const recOrNull = (val: unknown): Record<string, unknown> | null =>
      (val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null);
    return {
      agentType: obj.agentType.trim(),
      ccPreset: strOrNull(obj.ccPreset),
      requestedModel: strOrNull(obj.requestedModel),
      activeModel: strOrNull(obj.activeModel),
      modelDisplay: strOrNull(obj.modelDisplay),
      runtimeType: strOrNull(obj.runtimeType),
      providerId: strOrNull(obj.providerId),
      cwd: strOrNull(obj.cwd),
      label: strOrNull(obj.label),
      description: strOrNull(obj.description),
      effort: strOrNull(obj.effort),
      transportConfig: recOrNull(obj.transportConfig),
      runtimeEpoch: strOrNull(obj.runtimeEpoch),
    };
  }

  private markRuntimeEpochSuperseded(sessionName: string, epoch: string | null | undefined, currentEpoch: string | null | undefined): void {
    if (!epoch || epoch === currentEpoch) return;
    let set = this.supersededSubSessionRuntimeEpochs.get(sessionName);
    if (!set) {
      set = new Set<string>();
      this.supersededSubSessionRuntimeEpochs.set(sessionName, set);
    }
    set.add(epoch);
    if (set.size > 20) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private async commitAuthoritativeRestart(
    sessionName: string,
    restartEpoch: number,
    applied: AppliedSessionRestartState | null,
    persistApplied?: (applied: AppliedSessionRestartState) => Promise<void>,
    previousRuntimeEpoch?: string | null,
  ): Promise<'committed' | 'superseded'> {
    return this.runSerializedSessionDbMutation(sessionName, async () => {
      const lastCommittedEpoch = sessionName
        ? (this.committedSessionRestartEpochs.get(sessionName) ?? 0)
        : 0;
      if (sessionName && restartEpoch <= lastCommittedEpoch) {
        return 'superseded';
      }
      if (applied && persistApplied) {
        await persistApplied(applied);
      }
      if (sessionName) {
        this.committedSessionRestartEpochs.set(sessionName, restartEpoch);
        const currentEpoch = applied?.runtimeEpoch ?? null;
        if (previousRuntimeEpoch) {
          this.markRuntimeEpochSuperseded(sessionName, previousRuntimeEpoch, currentEpoch);
        }
        if (currentEpoch) {
          const prevEpoch = this.lastObservedSubSessionRuntimeEpoch.get(sessionName);
          this.markRuntimeEpochSuperseded(sessionName, prevEpoch, currentEpoch);
          this.lastObservedSubSessionRuntimeEpoch.set(sessionName, currentEpoch);
        }
        if (applied) {
          this.setCachedSessionAgentType(sessionName, applied.agentType);
        }
      }
      return 'committed';
    });
  }

  /**
   * Relay `session.restart` or `subsession.restart` and await daemon confirmation
   * when the connected daemon advertises `supportsSessionRestartResponse`.
   * Falls back to fire-and-forget `sendToDaemon` for older daemons (version skew).
   */
  async sendSessionRestartCommand(
    frame: Record<string, unknown>,
    options?: {
      timeoutMs?: number;
      persistApplied?: (applied: AppliedSessionRestartState) => Promise<void>;
    },
  ): Promise<SessionRestartRelayResult> {
    if (!this.daemonSupportsRestartResponse) {
      this.sendToDaemon(JSON.stringify(frame));
      return { status: 'legacy_sent' };
    }
    const sessionName = typeof frame.sessionName === 'string' ? frame.sessionName : '';
    const timeoutMs = options?.timeoutMs ?? DEFAULT_SESSION_RESTART_TIMEOUT_MS;
    const requestId = randomUUID();
    const restartEpoch = (this.sessionRestartEpochs.get(sessionName) ?? 0) + 1;
    if (sessionName) this.sessionRestartEpochs.set(sessionName, restartEpoch);
    const deadlineAt = Date.now() + timeoutMs;
    const cleanupTimer = setTimeout(() => {
      this.pendingRestartEntries.delete(requestId);
    }, Math.max(timeoutMs + 120_000, 120_000));
    cleanupTimer.unref?.();
    this.pendingRestartEntries.set(requestId, {
      sessionName,
      epoch: restartEpoch,
      timedOut: false,
      persistApplied: options?.persistApplied,
      cleanupTimer,
    });

    let reply: Record<string, unknown>;
    try {
      reply = await this.sendMachineConfigRequest(
        { ...frame, requestId, deadlineAt, restartEpoch },
        timeoutMs,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const pending = this.pendingRestartEntries.get(requestId);
      if (message === 'timeout' && pending && this.isDaemonConnected()) {
        pending.timedOut = true;
        return { status: 'pending', requestId, restartEpoch };
      }
      if (pending) {
        clearTimeout(pending.cleanupTimer);
        this.pendingRestartEntries.delete(requestId);
      }
      throw err;
    }

    const pending = this.pendingRestartEntries.get(requestId);
    if (pending) {
      clearTimeout(pending.cleanupTimer);
      this.pendingRestartEntries.delete(requestId);
    }
    if (reply.ok !== true) {
      const error = typeof reply.error === 'string' && reply.error.trim()
        ? reply.error.trim()
        : 'relaunch_rejected';
      const errorCode = typeof reply.errorCode === 'string' && reply.errorCode.trim()
        ? reply.errorCode.trim()
        : undefined;
      return { status: 'rejected', error, ...(errorCode ? { errorCode } : {}) };
    }
    const applied = this.parseAppliedRestartState(reply.applied);
    const previousRuntimeEpoch = typeof reply.previousRuntimeEpoch === 'string' && reply.previousRuntimeEpoch
      ? reply.previousRuntimeEpoch
      : null;
    const outcome = await this.commitAuthoritativeRestart(
      sessionName,
      restartEpoch,
      applied,
      options?.persistApplied,
      previousRuntimeEpoch,
    );
    if (outcome === 'superseded') {
      return { status: 'superseded' };
    }
    return { status: 'committed', applied };
  }

  /**
   * Try to resolve a pending memory.get_sources request.
   * Returns true if a matching pending request was found and resolved.
   */
  resolveMemorySources(requestId: string, msg: Record<string, unknown>): boolean {
    return this.memorySourcesRequests.resolve(requestId, msg);
  }

  /**
   * Reject all pending memory.get_sources requests (e.g. on daemon disconnect).
   */
  private rejectAllPendingMemorySourcesRequests(reason: string): void {
    this.memorySourcesRequests.rejectAll(reason);
    this.machineConfigRequests.rejectAll(reason);
    this.cloudDocSummaryAckRequests.rejectAll(reason);
    this.sessionIdentityRequests.rejectAll(reason);
    for (const [, pending] of this.pendingRestartEntries) {
      clearTimeout(pending.cleanupTimer);
    }
    this.pendingRestartEntries.clear();
  }

  // ── PROJECT/SESSION identity: daemon is the sole content owner ─────────
  //
  // The server never stores PROJECT/SESSION identity content (owner rule,
  // tsk_cd_identity_daemon_storage). A get/set/delete for those scopes is a
  // unicast RPC over the daemon WS, gated by requestId, exactly like
  // sendMemorySourcesRequest above -- never HTTP daemon<->server in either
  // direction, so a flaky proxy link can never make a save/apply time out.

  /** Rejects with 'daemon_offline' or 'timeout'; never HTTP. */
  sendSessionIdentityLocalRequest(
    requestId: string,
    payload: { op: 'get' | 'set' | 'delete'; scope: 'project' | 'session' | 'pair'; scopeKey: string; content?: string; source?: 'web' | 'mcp'; sourceFile?: string },
    timeoutMs: number = SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (!this.isDaemonConnected()) {
      return Promise.reject(new Error('daemon_offline'));
    }
    return this.sessionIdentityRequests.request(requestId, timeoutMs, () => {
      this.daemonWs!.send(JSON.stringify({
        type: SESSION_IDENTITY_WS.LOCAL_REQUEST,
        requestId,
        ...payload,
      }));
    });
  }

  private resolveSessionIdentityLocal(requestId: string, msg: Record<string, unknown>): boolean {
    return this.sessionIdentityRequests.resolve(requestId, msg);
  }

  /** USER-scope content lives on the server; push it to this daemon over WS (never HTTP-polled). */
  private sendSessionIdentityUserPush(profile: EffectiveUserIdentityPayload): void {
    this.sendToDaemon(JSON.stringify({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: profile.content,
      contentHash: profile.contentHash,
      revision: profile.revision,
      updatedAt: profile.updatedAt,
      ...(Array.isArray(profile.authorizedSessionNames) ? { authorizedSessionNames: profile.authorizedSessionNames } : {}),
      ...(typeof profile.aclEpoch === 'number' ? { aclEpoch: profile.aclEpoch } : {}),
      ...(typeof profile.protectedCloudDocsOverlay === 'string'
        ? { protectedCloudDocsOverlay: profile.protectedCloudDocsOverlay }
        : {}),
      ...(Array.isArray(profile.protectedCloudDocEntries)
        ? { protectedCloudDocEntries: profile.protectedCloudDocEntries }
        : {}),
    }));
  }

  /**
   * Deliver USER-scope content (or its removal) to every online daemon of an
   * account, over each one's own WS -- never a daemon-initiated HTTP poll
   * (owner rule, tsk_cd_identity_daemon_storage). Static + account-scoped
   * (not tied to one bridge instance) so an HTTP route with no daemon
   * connection of its own can call it after a USER-scope save/delete.
   * Mirrors pushUserMemoryFeatureConfigToOnlineDaemons. A daemon offline
   * right now gets the current content on its next connect instead (see
   * handleDaemonConnection).
   */
  private static userIdentityStates = new Map<string, {
    nextOpSeq: number;
    latestValidOpSeq: number;
    committedStateSeq: number;
    publishAttemptSeq: number;
    latestSucceededPublishAttemptSeq: number;
    dbQueue: Promise<void>;
  }>();

  private static getUserIdentityState(userId: string) {
    let state = WsBridge.userIdentityStates.get(userId);
    if (!state) {
      state = {
        nextOpSeq: 0,
        latestValidOpSeq: 0,
        committedStateSeq: 0,
        publishAttemptSeq: 0,
        latestSucceededPublishAttemptSeq: 0,
        dbQueue: Promise.resolve(),
      };
      WsBridge.userIdentityStates.set(userId, state);
    }
    return state;
  }

  /** Allocate a monotonic arrival sequence for an incoming user-identity mutation/report. */
  static nextUserIdentityOpSeq(userId: string): number {
    const state = WsBridge.getUserIdentityState(userId);
    state.nextOpSeq += 1;
    return state.nextOpSeq;
  }

  /** True only when a newer-arriving valid operation (larger opSeq) has already succeeded. */
  static isUserIdentityOpSuperseded(userId: string, opSeq: number): boolean {
    return WsBridge.getUserIdentityState(userId).latestValidOpSeq > opSeq;
  }

  static getUserIdentityCommittedSeq(userId: string): number {
    return WsBridge.getUserIdentityState(userId).committedStateSeq;
  }

  /** Record a valid completed operation (e.g. no-op clear) without invalidating already-committed publishes. */
  static markUserIdentityValidOp(userId: string, opSeq: number): void {
    const state = WsBridge.getUserIdentityState(userId);
    if (opSeq > state.latestValidOpSeq) {
      state.latestValidOpSeq = opSeq;
    }
  }

  /** Advance both valid-operation watermark and committed-state sequence ONLY after a real DB mutation succeeded. */
  static commitUserIdentityMutation(userId: string, opSeq: number): number {
    const state = WsBridge.getUserIdentityState(userId);
    if (opSeq > state.latestValidOpSeq) {
      state.latestValidOpSeq = opSeq;
    }
    state.committedStateSeq += 1;
    return state.committedStateSeq;
  }

  /** Serialize fast DB mutations for one user without holding the queue across slow plugin hooks. */
  static async withUserIdentityDbMutation<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const state = WsBridge.getUserIdentityState(userId);
    const prev = state.dbQueue;
    let release!: () => void;
    state.dbQueue = new Promise<void>((resolve) => { release = resolve; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  static async resolveEffectiveUserIdentity(
    db: Database,
    userId: string,
    preloadedPersonal?: EffectiveUserIdentityPayload | null,
  ): Promise<EffectiveUserIdentityPayload | null> {
    const personal = preloadedPersonal !== undefined
      ? preloadedPersonal
      : await getServerSessionIdentityProfile(db, userId, 'user', '');
    const personalPayload: EffectiveUserIdentityPayload | null = personal && personal.content
      ? {
          content: personal.content,
          contentHash: personal.contentHash,
          revision: personal.revision,
          updatedAt: personal.updatedAt,
        }
      : null;
    const plugin = getLoadedEnterpriseServerPlugin();
    if (typeof plugin?.composeEffectiveUserIdentity === 'function') {
      const composed = await plugin.composeEffectiveUserIdentity(db, userId, personalPayload);
      return composed && composed.content ? composed : null;
    }
    return personalPayload;
  }

  static async pushEffectiveUserIdentityToOnlineDaemons(
    db: Database,
    userId: string,
    opts?: {
      preloadedPersonal?: EffectiveUserIdentityPayload | null;
      excludeServerId?: string;
      expectedCommittedSeq?: number;
      resolveExcludeServerId?: (effective: EffectiveUserIdentityPayload | null) => string | undefined;
    },
  ): Promise<void> {
    const state = WsBridge.getUserIdentityState(userId);
    if (opts?.expectedCommittedSeq !== undefined && state.committedStateSeq !== opts.expectedCommittedSeq) {
      return;
    }
    const targetCommittedSeq = opts?.expectedCommittedSeq ?? state.committedStateSeq;
    const myAttemptSeq = ++state.publishAttemptSeq;
    const effective = await WsBridge.resolveEffectiveUserIdentity(db, userId, opts?.preloadedPersonal);
    if (state.committedStateSeq !== targetCommittedSeq) {
      return;
    }
    if (myAttemptSeq < state.latestSucceededPublishAttemptSeq) {
      return;
    }
    state.latestSucceededPublishAttemptSeq = myAttemptSeq;
    const excludeServerId = opts?.resolveExcludeServerId
      ? opts.resolveExcludeServerId(effective)
      : opts?.excludeServerId;
    await WsBridge.broadcastEffectiveUserIdentity(userId, effective, myAttemptSeq, excludeServerId);
  }

  static async pushSessionIdentityUserToOnlineDaemonsForUser(
    userId: string,
    profile: { content: string; contentHash: string; revision: number; updatedAt: number },
    excludeServerId?: string,
  ): Promise<void> {
    const state = WsBridge.getUserIdentityState(userId);
    const myAttemptSeq = ++state.publishAttemptSeq;
    state.latestSucceededPublishAttemptSeq = myAttemptSeq;
    await WsBridge.broadcastEffectiveUserIdentity(userId, profile, myAttemptSeq, excludeServerId);
  }

  static async pushSessionIdentityUserDeleteToOnlineDaemonsForUser(userId: string, excludeServerId?: string): Promise<void> {
    const state = WsBridge.getUserIdentityState(userId);
    const myAttemptSeq = ++state.publishAttemptSeq;
    state.latestSucceededPublishAttemptSeq = myAttemptSeq;
    await WsBridge.broadcastEffectiveUserIdentity(userId, null, myAttemptSeq, excludeServerId);
  }

  private static async broadcastEffectiveUserIdentity(
    userId: string,
    effective: EffectiveUserIdentityPayload | null,
    publishAttemptSeq: number,
    excludeServerId?: string,
  ): Promise<void> {
    const send = (bridge: WsBridge) => {
      if (effective && effective.content) {
        bridge.sendSessionIdentityUserPush(effective);
      } else {
        bridge.sendToDaemon(JSON.stringify({
          type: SESSION_IDENTITY_WS.PUSH,
          scope: 'user',
          deleted: true,
        }));
      }
    };
    await WsBridge.broadcastSessionIdentityUserPush(userId, (bridge) => {
      if (publishAttemptSeq > 0) {
        if (bridge.lastUserIdentityPublishAttemptPushed > publishAttemptSeq) return;
        bridge.lastUserIdentityPublishAttemptPushed = publishAttemptSeq;
      }
      send(bridge);
    }, excludeServerId);
  }

  static async broadcastToUserDaemonsStrict(
    userId: string,
    event: string,
    data: unknown,
  ): Promise<number> {
    const body = data && typeof data === 'object' && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), type: event }
      : { type: event, data };
    const serialized = JSON.stringify(body);
    let sent = 0;
    let firstError: unknown = null;
    for (const bridge of WsBridge.getAll().values()) {
      if (!bridge.authenticated || !bridge.daemonWs || !bridge.db) continue;
      if (bridge.daemonNodeRole !== NODE_ROLE.FULL) continue;
      if (bridge.daemonOwnerUserId !== userId) continue;
      try {
        if (typeof bridge.sendToDaemonStrict === 'function') {
          bridge.sendToDaemonStrict(serialized);
        } else {
          bridge.sendToDaemon(serialized);
        }
        sent += 1;
      } catch (error) {
        logger.warn({ err: error, serverId: bridge.serverId }, 'Strict ACL broadcast to user daemon failed');
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) throw firstError;
    return sent;
  }

  static async deliverEnterpriseDelegationToDaemon(
    _db: Database,
    params: {
      serverId: string;
      sessionName: string;
      delegation: EnterpriseDelegationPayload;
    },
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const serverId = typeof params.serverId === 'string' ? params.serverId.trim() : '';
    const sessionName = typeof params.sessionName === 'string' ? params.sessionName.trim() : '';
    const dispatchId = typeof params.delegation?.dispatchId === 'string' ? params.delegation.dispatchId.trim() : '';
    if (!serverId || !sessionName || !dispatchId) {
      return { ok: false, reason: 'invalid_delegation_target' };
    }
    const bridge = WsBridge.instances.get(serverId);
    if (!bridge || !bridge.authenticated || !bridge.daemonWs || bridge.daemonWs.readyState !== WebSocket.OPEN) {
      return { ok: false, reason: 'daemon_offline' };
    }
    if (bridge.daemonNodeRole !== NODE_ROLE.FULL) {
      return { ok: false, reason: 'daemon_not_full' };
    }
    try {
      bridge.sendToDaemonStrict(JSON.stringify({
        type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
        sessionName,
        delegation: params.delegation,
      }));
      return { ok: true };
    } catch (err) {
      logger.warn({ err, serverId, sessionName, dispatchId }, 'Failed to deliver enterprise delegation to daemon');
      return { ok: false, reason: 'send_failed' };
    }
  }

  static broadcastToServerDaemonsStrict(
    serverIds: Iterable<string>,
    event: string,
    data: unknown,
  ): number {
    const body = data && typeof data === 'object' && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), type: event }
      : { type: event, data };
    const serialized = JSON.stringify(body);
    let sent = 0;
    let firstError: unknown = null;
    const seen = new Set<string>();
    const allBridges = WsBridge.getAll();
    for (const serverId of serverIds) {
      if (!serverId || seen.has(serverId)) continue;
      seen.add(serverId);
      const bridge = allBridges.get(serverId);
      if (!bridge || !bridge.authenticated || !bridge.daemonWs) continue;
      if (bridge.daemonNodeRole !== NODE_ROLE.FULL) continue;
      try {
        if (typeof bridge.sendToDaemonStrict === 'function') {
          bridge.sendToDaemonStrict(serialized);
        } else {
          bridge.sendToDaemon(serialized);
        }
        sent += 1;
      } catch (error) {
        logger.warn({ err: error, serverId }, 'Strict ACL broadcast to server daemon failed');
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) throw firstError;
    return sent;
  }

  static async broadcastToUserDaemons(
    userId: string,
    event: string,
    data: unknown,
  ): Promise<void> {
    const body = data && typeof data === 'object' && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), type: event }
      : { type: event, data };
    const serialized = JSON.stringify(body);
    await WsBridge.broadcastSessionIdentityUserPush(userId, (bridge) => {
      bridge.sendToDaemon(serialized);
    });
  }

  /**
   * Broadcast an account-scoped frame ONLY to open browser sockets authenticated
   * as `userId` (including owner, shared-session participant, and controlled sockets).
   * Strictly checks `browserUserIds.get(ws) === userId` to prevent cross-user leakage.
   */
  static broadcastToUserBrowsers(
    userId: string,
    payload: Record<string, unknown>,
    bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  ): number {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return 0;
    const serialized = JSON.stringify(payload);
    let sent = 0;
    for (const bridge of bridges) {
      for (const ws of bridge.browserSockets) {
        if (bridge.browserUserIds.get(ws) !== cleanUserId) continue;
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (safeSend(ws, serialized)) sent += 1;
      }
    }
    return sent;
  }

  static broadcastToServerDaemons(
    serverIds: Iterable<string>,
    event: string,
    data: unknown,
  ): number {
    const body = data && typeof data === 'object' && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), type: event }
      : { type: event, data };
    const serialized = JSON.stringify(body);
    let sent = 0;
    const seen = new Set<string>();
    for (const serverId of serverIds) {
      if (!serverId || seen.has(serverId)) continue;
      seen.add(serverId);
      const bridge = WsBridge.instances.get(serverId);
      if (!bridge || !bridge.authenticated || !bridge.daemonWs) continue;
      if (bridge.daemonNodeRole !== NODE_ROLE.FULL) continue;
      try {
        bridge.sendToDaemon(serialized);
        sent += 1;
      } catch (error) {
        logger.warn({ err: error, serverId }, 'failed to broadcast event to server daemon');
      }
    }
    return sent;
  }

  supportsCloudDocSummaryAck(): boolean {
    return this.isFullDaemonConnected() && this.daemonSupportsCloudDocSummaryAck;
  }

  async sendCloudDocSummaryWithOutcome(
    serializedFrame: string,
    requestId: string,
    timeoutMs = 5_000,
  ): Promise<'sent' | 'not_sent' | 'uncertain' | 'queue_full' | 'rejected'> {
    if (!this.isFullDaemonConnected()) return 'not_sent';
    let ackSettled = false;
    const ackPromise = this.cloudDocSummaryAckRequests
      .request(requestId, timeoutMs, () => {})
      .then((msg) => {
        ackSettled = true;
        return msg;
      })
      .catch(() => null);

    const writeOutcome = await this.sendToDaemonLiveWithOutcome(serializedFrame, timeoutMs);
    if (writeOutcome !== 'sent') {
      if (!ackSettled) {
        this.cloudDocSummaryAckRequests.resolve(requestId, { __aborted: true });
      }
      const maybeAck = await ackPromise;
      if (maybeAck && maybeAck.__aborted !== true) {
        if (maybeAck.accepted === true) return 'sent';
        return maybeAck.reason === 'queue_full' ? 'queue_full' : 'rejected';
      }
      return writeOutcome;
    }

    const ack = await ackPromise;
    if (!ack || ack.__aborted === true) {
      return 'uncertain';
    }
    if (ack.accepted === true) return 'sent';
    return ack.reason === 'queue_full' ? 'queue_full' : 'rejected';
  }

  static async sendToOneOnlineUserDaemon(
    serverIds: Iterable<string>,
    event: string,
    dataOrBuilder: Record<string, unknown> | ((serverId: string) => Record<string, unknown>),
    options?: {
      findBridge?: (serverId: string) => {
        isFullDaemonConnected?: () => boolean;
        supportsCloudDocSummaryAck?: () => boolean;
        authenticated?: boolean;
        daemonWs?: { readyState?: number } | unknown;
        daemonNodeRole?: string;
        sendCloudDocSummaryWithOutcome?: (
          serializedFrame: string,
          requestId: string,
          timeoutMs?: number,
        ) => Promise<'sent' | 'not_sent' | 'uncertain' | 'queue_full' | 'rejected'>;
        sendToDaemonLiveWithOutcome?: (message: string, timeoutMs?: number) => Promise<'sent' | 'not_sent' | 'uncertain'>;
        sendToDaemonLiveAsync?: (message: string, timeoutMs?: number) => Promise<boolean>;
        sendToDaemon?: (message: string) => boolean;
      } | undefined;
      onAttemptFailed?: (serverId: string, reason?: 'not_sent' | 'queue_full' | 'rejected') => void;
      onOutcome?: (outcome: { status: 'sent' | 'not_sent' | 'uncertain' | 'queue_full'; serverId?: string }) => void;
      timeoutMs?: number;
      awaitSummaryAck?: boolean;
      requireSummaryAck?: boolean;
    },
  ): Promise<string | null> {
    const lookup = options?.findBridge ?? ((id: string) => WsBridge.instances.get(id));
    const seen = new Set<string>();
    let sawQueueFull = false;
    for (const serverId of serverIds) {
      if (!serverId || seen.has(serverId)) continue;
      seen.add(serverId);
      const bridge = lookup(serverId);
      if (!bridge) continue;
      const br = bridge as {
        isFullDaemonConnected?: () => boolean;
        supportsCloudDocSummaryAck?: () => boolean;
        authenticated?: boolean;
        daemonWs?: { readyState?: number } | null;
        daemonNodeRole?: string;
        sendCloudDocSummaryWithOutcome?: (
          serializedFrame: string,
          requestId: string,
          timeoutMs?: number,
        ) => Promise<'sent' | 'not_sent' | 'uncertain' | 'queue_full' | 'rejected'>;
        sendToDaemonLiveWithOutcome?: (message: string, timeoutMs?: number) => Promise<'sent' | 'not_sent' | 'uncertain'>;
        sendToDaemonLiveAsync?: (message: string, timeoutMs?: number) => Promise<boolean>;
        sendToDaemon?: (message: string) => boolean;
      };
      const isOnlineFull = typeof br.isFullDaemonConnected === 'function'
        ? br.isFullDaemonConnected()
        : Boolean(
          br.authenticated
          && br.daemonWs
          && br.daemonWs.readyState === WebSocket.OPEN
          && br.daemonNodeRole === NODE_ROLE.FULL,
        );
      if (!isOnlineFull) continue;
      if (
        event === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST
        && options?.requireSummaryAck === true
        && (br.supportsCloudDocSummaryAck?.() !== true || typeof br.sendCloudDocSummaryWithOutcome !== 'function')
      ) {
        options?.onAttemptFailed?.(serverId, 'not_sent');
        continue;
      }
      const useSummaryAck = event === CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST
        && options?.awaitSummaryAck !== false
        && typeof br.sendCloudDocSummaryWithOutcome === 'function'
        && br.supportsCloudDocSummaryAck?.() === true;
      const sendOutcomeFn = typeof br.sendToDaemonLiveWithOutcome === 'function'
        ? (msg: string) => br.sendToDaemonLiveWithOutcome!(msg, options?.timeoutMs)
        : (typeof br.sendToDaemonLiveAsync === 'function'
          ? async (msg: string) => ((await br.sendToDaemonLiveAsync!(msg, options?.timeoutMs)) ? 'sent' as const : 'not_sent' as const)
          : (typeof br.sendToDaemon === 'function'
            ? async (msg: string) => (br.sendToDaemon!(msg) === true ? 'sent' as const : 'not_sent' as const)
            : null));
      if (!useSummaryAck && !sendOutcomeFn) continue;
      try {
        const data = typeof dataOrBuilder === 'function' ? dataOrBuilder(serverId) : dataOrBuilder;
        if (useSummaryAck) {
          const requestId = typeof data.requestId === 'string' && data.requestId ? data.requestId : randomUUID();
          const serialized = JSON.stringify({ ...data, requestId, type: event });
          const outcome = await br.sendCloudDocSummaryWithOutcome!(serialized, requestId, options?.timeoutMs);
          if (outcome === 'sent') {
            options?.onOutcome?.({ status: 'sent', serverId });
            return serverId;
          }
          if (outcome === 'uncertain') {
            options?.onOutcome?.({ status: 'uncertain', serverId });
            return null;
          }
          if (outcome === 'queue_full') {
            sawQueueFull = true;
          }
          options?.onAttemptFailed?.(serverId, outcome === 'queue_full' ? 'queue_full' : outcome === 'rejected' ? 'rejected' : 'not_sent');
          continue;
        }
        const serialized = JSON.stringify({ ...data, type: event });
        const outcome = await sendOutcomeFn!(serialized);
        if (outcome === 'sent') {
          options?.onOutcome?.({ status: 'sent', serverId });
          return serverId;
        }
        if (outcome === 'uncertain') {
          // Bytes were already handed to the socket and might still arrive: stop candidate traversal.
          options?.onOutcome?.({ status: 'uncertain', serverId });
          return null;
        }
        options?.onAttemptFailed?.(serverId, 'not_sent');
      } catch (error) {
        options?.onAttemptFailed?.(serverId, 'not_sent');
        logger.warn({ err: error, serverId, event }, 'failed to send event to online user daemon');
      }
    }
    options?.onOutcome?.({ status: sawQueueFull ? 'queue_full' : 'not_sent' });
    return null;
  }

  private static async broadcastSessionIdentityUserPush(
    userId: string,
    send: (bridge: WsBridge) => void,
    excludeServerId?: string,
  ): Promise<void> {
    const entries = [...WsBridge.instances.values()];
    await Promise.all(entries.map(async (bridge) => {
      if (bridge.serverId === excludeServerId) return;
      if (!bridge.authenticated || !bridge.daemonWs || !bridge.db) return;
      if (bridge.daemonNodeRole !== NODE_ROLE.FULL) return;
      if (bridge.daemonOwnerUserId !== userId) return;
      try {
        send(bridge);
      } catch (error) {
        logger.warn({ err: error, serverId: bridge.serverId }, 'failed to push user identity to daemon');
      }
    }));
  }

  private async syncEffectiveUserIdentityOnConnect(
    db: Database,
    userId: string,
    ws: WebSocket,
    connectionGeneration: number,
  ): Promise<void> {
    const isStillActive = () =>
      this.daemonWs === ws
      && this.daemonGeneration === connectionGeneration
      && this.authenticated
      && this.daemonNodeRole === NODE_ROLE.FULL
      && this.db === db;

    if (!isStillActive()) return;
    const state = WsBridge.getUserIdentityState(userId);
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (this.lastUserIdentityPublishAttemptPushed > 0) {
          return;
        }
        const startCommittedSeq = state.committedStateSeq;
        const startSucceededPublishSeq = state.latestSucceededPublishAttemptSeq;
        const effective = await WsBridge.resolveEffectiveUserIdentity(db, userId);
        if (!isStillActive()) return;

        // End waiting only when THIS connection actually received a live broadcast push.
        if (this.lastUserIdentityPublishAttemptPushed > 0) {
          return;
        }

        // If committed DB state or latest succeeded broadcast changed while we awaited without hitting this socket, retry cleanly.
        if (
          state.committedStateSeq !== startCommittedSeq
          || state.latestSucceededPublishAttemptSeq !== startSucceededPublishSeq
        ) {
          continue;
        }

        if (effective && effective.content) {
          this.sendSessionIdentityUserPush(effective);
        } else if (typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity === 'function') {
          this.sendToDaemon(JSON.stringify({
            type: SESSION_IDENTITY_WS.PUSH,
            scope: 'user',
            deleted: true,
          }));
        }
        return;
      }
    } catch (err) {
      logger.warn({ err, serverId: this.serverId }, 'failed to push user identity on daemon auth');
    }
  }

  /**
   * Daemon -> server, fire-and-forget: an MCP-driven local write/delete of a
   * PROJECT/SESSION profile. Keep the server's metadata row (hash/length/
   * revision only, never content) in step.
   */
  private async handleSessionIdentityLocalReport(msg: Record<string, unknown>): Promise<void> {
    const userId = this.daemonOwnerUserId;
    if (!userId || !this.db) return;
    const scope = msg.scope === 'project' || msg.scope === 'session' ? msg.scope : undefined;
    const scopeKey = typeof msg.scopeKey === 'string' ? msg.scopeKey : undefined;
    if (!scope || !scopeKey) return;
    try {
      if (msg.deleted === true) {
        await deleteSessionIdentityMetadata(this.db, userId, scope, scopeKey);
        return;
      }
      const contentHash = typeof msg.contentHash === 'string' ? msg.contentHash : undefined;
      const contentLength = typeof msg.contentLength === 'number' ? msg.contentLength : undefined;
      if (!contentHash || contentLength === undefined) return;
      await upsertSessionIdentityMetadata(this.db, {
        userId, scope, scopeKey, contentHash, contentLength,
        source: msg.source === 'web' ? 'web' : 'mcp',
        sourceFile: typeof msg.sourceFile === 'string' ? msg.sourceFile : undefined,
      });
    } catch (error) {
      logger.warn({ err: error, serverId: this.serverId, scope, scopeKey }, 'session identity local report failed');
    }
  }

  /**
   * Daemon -> server, fire-and-forget: an MCP-driven write/delete of the
   * USER-scope profile. This scope's content still lives on the server, so
   * this carries the full content and gets persisted, then re-pushed to the
   * account's other online daemons.
   */
  private async handleSessionIdentityUserReport(msg: Record<string, unknown>): Promise<void> {
    const userId = this.daemonOwnerUserId;
    if (!userId || !this.db) return;
    try {
      const plugin = getLoadedEnterpriseServerPlugin();
      const hasCompose = typeof plugin?.composeEffectiveUserIdentity === 'function';
      const hasNormalize = typeof plugin?.normalizeReportedUserIdentity === 'function';
      if (msg.deleted === true) {
        const myOpSeq = WsBridge.nextUserIdentityOpSeq(userId);
        const { superseded, committedSeq, seqAfterLock } = await WsBridge.withUserIdentityDbMutation(userId, async () => {
          if (WsBridge.isUserIdentityOpSuperseded(userId, myOpSeq)) {
            return { superseded: true as const, committedSeq: null as number | null, seqAfterLock: 0 };
          }
          const outcome = await deleteServerSessionIdentityProfile(this.db!, userId, 'user', '');
          if (outcome === 'deleted') {
            const seq = WsBridge.commitUserIdentityMutation(userId, myOpSeq);
            return { superseded: false as const, committedSeq: seq, seqAfterLock: seq };
          }
          WsBridge.markUserIdentityValidOp(userId, myOpSeq);
          return {
            superseded: false as const,
            committedSeq: null as number | null,
            seqAfterLock: WsBridge.getUserIdentityCommittedSeq(userId),
          };
        });
        if (superseded) return;
        if (hasCompose) {
          await WsBridge.pushEffectiveUserIdentityToOnlineDaemons(this.db, userId, {
            preloadedPersonal: null,
            expectedCommittedSeq: committedSeq ?? seqAfterLock,
            // Do not exclude the reporting daemon so remaining org identity is restored immediately.
            resolveExcludeServerId: (effective) => (effective && effective.content ? undefined : this.serverId),
          });
          return;
        }
        if (committedSeq !== null) {
          await WsBridge.pushEffectiveUserIdentityToOnlineDaemons(this.db, userId, {
            preloadedPersonal: null,
            expectedCommittedSeq: committedSeq,
            excludeServerId: this.serverId,
          });
          return;
        }
        // No-plugin MCP clear when DB row is already absent: restore open-source broadcast
        // (excluding sender) so siblings drop local cache, without displacing any newer commit.
        if (WsBridge.getUserIdentityCommittedSeq(userId) === seqAfterLock) {
          await WsBridge.broadcastSessionIdentityUserPush(userId, (bridge) => bridge.sendToDaemon(JSON.stringify({
            type: SESSION_IDENTITY_WS.PUSH,
            scope: 'user',
            deleted: true,
          })), this.serverId);
        }
        return;
      }
      if (typeof msg.content !== 'string') return;
      const myOpSeq = WsBridge.nextUserIdentityOpSeq(userId);
      const rawContent = msg.content;
      const rawHash = createHash('sha256').update(rawContent, 'utf8').digest('hex');
      const normalizedInput = hasNormalize
        ? await plugin!.normalizeReportedUserIdentity!(this.db, userId, rawContent)
        : rawContent;
      if (WsBridge.isUserIdentityOpSuperseded(userId, myOpSeq)) return;
      const content = normalizeSessionIdentityContent(normalizedInput);
      const sourceFile = typeof msg.sourceFile === 'string' ? msg.sourceFile : undefined;
      const source = msg.source === 'web' ? 'web' : 'mcp';

      if (hasCompose || hasNormalize) {
        const dbResult = await WsBridge.withUserIdentityDbMutation(userId, async () => {
          if (WsBridge.isUserIdentityOpSuperseded(userId, myOpSeq)) {
            return { aborted: true as const };
          }
          if (content.length === 0) {
            const outcome = await deleteServerSessionIdentityProfile(this.db!, userId, 'user', '');
            if (outcome === 'deleted') {
              const committedSeq = WsBridge.commitUserIdentityMutation(userId, myOpSeq);
              return { aborted: false as const, personalPayload: null as EffectiveUserIdentityPayload | null, committedSeq };
            }
            WsBridge.markUserIdentityValidOp(userId, myOpSeq);
            return {
              aborted: false as const,
              personalPayload: null as EffectiveUserIdentityPayload | null,
              committedSeq: WsBridge.getUserIdentityCommittedSeq(userId),
            };
          }
          const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
          const result = await upsertServerSessionIdentityProfile(this.db!, {
            userId, scope: 'user', scopeKey: '', content, contentHash, source, sourceFile,
          });
          if (result === 'revision_conflict') {
            return { aborted: true as const };
          }
          const committedSeq = WsBridge.commitUserIdentityMutation(userId, myOpSeq);
          return { aborted: false as const, personalPayload: result as EffectiveUserIdentityPayload, committedSeq };
        });
        if (dbResult.aborted) return;
        await WsBridge.pushEffectiveUserIdentityToOnlineDaemons(this.db, userId, {
          preloadedPersonal: dbResult.personalPayload,
          expectedCommittedSeq: dbResult.committedSeq,
          resolveExcludeServerId: (effective) => {
            if (effective && effective.content) {
              const senderMatches = effective.content === rawContent && effective.contentHash === rawHash;
              return senderMatches ? this.serverId : undefined;
            }
            return rawContent.length === 0 ? this.serverId : undefined;
          },
        });
        return;
      }

      const dbResult = await WsBridge.withUserIdentityDbMutation(userId, async () => {
        if (WsBridge.isUserIdentityOpSuperseded(userId, myOpSeq)) return null;
        const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
        const result = await upsertServerSessionIdentityProfile(this.db!, {
          userId, scope: 'user', scopeKey: '', content, contentHash, source, sourceFile,
        });
        if (result === 'revision_conflict') return null;
        const committedSeq = WsBridge.commitUserIdentityMutation(userId, myOpSeq);
        return { row: result, committedSeq };
      });
      if (!dbResult || WsBridge.getUserIdentityCommittedSeq(userId) !== dbResult.committedSeq) return;
      await WsBridge.pushSessionIdentityUserToOnlineDaemonsForUser(userId, dbResult.row, this.serverId);
    } catch (error) {
      logger.warn({ err: error, serverId: this.serverId }, 'session identity user report failed');
    }
  }

  /**
   * Daemon -> server: on (re)connect, the daemon asks for any content the
   * server still holds for the PROJECT/SESSION scope keys it recognizes as
   * its own (its live sessions' project/session keys) -- the one-time,
   * daemon-initiated migration off server storage. Zero data loss: the
   * server clears a row's content only once MIGRATE_CONFIRM proves the
   * daemon persisted and hash-verified it (see handleSessionIdentityMigrateConfirm).
   */
  private async handleSessionIdentityMigrateRequest(msg: Record<string, unknown>): Promise<void> {
    const userId = this.daemonOwnerUserId;
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
    if (!userId || !this.db || !requestId) return;
    const candidates = Array.isArray(msg.candidates) ? msg.candidates : [];
    const rows: Array<{ scope: string; scopeKey: string; content: string; contentHash: string; revision: number; updatedAt: number }> = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const scope = (candidate as Record<string, unknown>).scope;
      const scopeKey = (candidate as Record<string, unknown>).scopeKey;
      if ((scope !== 'project' && scope !== 'session') || typeof scopeKey !== 'string' || !scopeKey) continue;
      const profile = await getServerSessionIdentityProfile(this.db, userId, scope, scopeKey).catch(() => null);
      if (profile && profile.content) {
        rows.push({
          scope, scopeKey: profile.scopeKey, content: profile.content, contentHash: profile.contentHash,
          revision: profile.revision, updatedAt: profile.updatedAt,
        });
      }
    }
    this.sendToDaemon(JSON.stringify({ type: SESSION_IDENTITY_WS.MIGRATE_RESPONSE, requestId, rows }));
  }

  private async handleSessionIdentityMigrateConfirm(msg: Record<string, unknown>): Promise<void> {
    const userId = this.daemonOwnerUserId;
    if (!userId || !this.db) return;
    const confirmed = Array.isArray(msg.confirmed) ? msg.confirmed : [];
    for (const entry of confirmed) {
      if (!entry || typeof entry !== 'object') continue;
      const scope = (entry as Record<string, unknown>).scope;
      const scopeKey = (entry as Record<string, unknown>).scopeKey;
      const contentHash = (entry as Record<string, unknown>).contentHash;
      if ((scope !== 'project' && scope !== 'session') || typeof scopeKey !== 'string' || typeof contentHash !== 'string') continue;
      try {
        const current = await getServerSessionIdentityProfile(this.db, userId, scope, scopeKey);
        // Only clear when the daemon's confirmed hash still matches what the
        // server has -- a concurrent edit after the migrate snapshot was
        // read must never be silently discarded.
        if (!current || current.contentHash !== contentHash) continue;
        await upsertSessionIdentityMetadata(this.db, {
          userId, scope, scopeKey, contentHash,
          contentLength: sessionIdentityContentLength(current.content),
          source: current.source,
          sourceFile: current.sourceFile,
        });
        // Only a SESSION key names one daemon (it embeds the serverId). A
        // PROJECT key is shared by every daemon of the user that runs that
        // project, so clearing it on the first confirm would strand the
        // others: keep the server copy for PROJECT rows so each daemon can
        // still migrate its own copy.
        if (scope === 'session') {
          await this.db.execute(
            `UPDATE session_identity_profiles SET content = NULL WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND content_hash = $4`,
            [userId, scope, scopeKey, contentHash],
          );
        }
      } catch (error) {
        logger.warn({ err: error, serverId: this.serverId, scope, scopeKey }, 'session identity migrate confirm failed');
      }
    }
  }

  sweepStaleTunnels(now = Date.now()): void {
    const limits = this.getTcpTunnelLimits();
    for (const session of [...this.tcpTunnelSessions]) {
      if (session.ws.readyState !== WebSocket.OPEN) {
        this.cleanupTcpTunnelSession(session);
        continue;
      }
      if (now - session.createdAt >= limits.maxLifetimeMs) {
        this.closeTcpTunnelSession(session, 1000, 'tunnel_max_lifetime');
        continue;
      }
      if (now - session.lastActivityAt >= limits.idleTimeoutMs) {
        this.closeTcpTunnelSession(session, 1000, 'tunnel_idle_timeout');
      }
    }
    void this.sweepExpiredAutoBootstrapStarts().catch((err) => {
      logger.warn({ serverId: this.serverId, err }, 'Failed sweeping expired auto-bootstrap starts');
    });
  }

  // ── Push notifications ──────────────────────────────────────────────────────

  /**
   * Completion/event identities already handed to dispatchPush.  Unlike the
   * legacy time window this survives reconnects and hook/timeline replay while
   * still allowing two turns with identical text (their assistant event ids
   * differ) to notify independently.
   */
  private deliveredPushKeys = new Map<string, number>();
  private inFlightPushKeys = new Set<string>();
  private static readonly PUSH_KEY_TTL_MS = 24 * 60 * 60 * 1_000;

  private async resolveReadablePushDisplay(
    db: Database,
    sessionName: string,
    daemonLabel: string | undefined,
    daemonParentLabel: string | undefined,
    daemonProject: string | undefined,
  ): Promise<{
    displayName: string;
    agentType?: string;
  }> {
    const visited = new Set<string>();
    const activeMainSession = this.activeMainSessions.get(sessionName);
    let effectiveAgentType = pickReadableSessionDisplay([activeMainSession?.agentType], sessionName);
    let currentSessionName: string | undefined = sessionName;
    let displayName = pickReadableSessionDisplay([daemonLabel], sessionName);

    while (currentSessionName && !visited.has(currentSessionName)) {
      visited.add(currentSessionName);

      const active = this.activeMainSessions.get(currentSessionName);
      const activeSubSession = this.activeSubSessions.get(currentSessionName);

      let parentSession: string | undefined;
      let subType: string | undefined;
      if (activeSubSession) {
        subType = activeSubSession.agentType;
        parentSession = activeSubSession.parentSession;
        const activeSubDisplay = pickReadableSessionDisplay([activeSubSession.label], currentSessionName);
        if (!displayName && activeSubDisplay) displayName = activeSubDisplay;
      }

      effectiveAgentType = effectiveAgentType
        || subType
        || active?.agentType
        || undefined;

      if (!displayName && active) {
        const activeDisplay = pickReadableSessionDisplay([active.label, active.project], currentSessionName);
        if (activeDisplay) displayName = activeDisplay;
      }

      let sessionRow: { project_name: string; agent_type: string; label: string | null } | null = null;
      if (!displayName || !effectiveAgentType) {
        sessionRow = await db.queryOne<{ project_name: string; agent_type: string; label: string | null }>(
          'SELECT project_name, agent_type, label FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
          [this.serverId, currentSessionName],
        ).catch(() => null);
        if (!sessionRow && currentSessionName.startsWith('deck_sub_')) {
          const subRow: { type: string; label: string | null; parent_session: string | null } | null = await db
            .queryOne<{ type: string; label: string | null; parent_session: string | null }>(
              'SELECT type, label, parent_session FROM sub_sessions WHERE server_id = $1 AND id = $2 LIMIT 1',
              [this.serverId, currentSessionName.replace(/^deck_sub_/, '')],
            )
            .catch(() => null);
          if (subRow) {
            subType = subRow.type;
            parentSession = subRow.parent_session ?? undefined;
            const subDisplay = pickReadableSessionDisplay([subRow.label], currentSessionName);
            if (!displayName && subDisplay) displayName = subDisplay;
          }
        }
      }

      effectiveAgentType = effectiveAgentType
        || subType
        || active?.agentType
        || sessionRow?.agent_type
        || undefined;

      if (!displayName) {
        const candidate = pickReadableSessionDisplay(
          [
            active?.label,
            sessionRow?.label,
            active?.project,
            sessionRow?.project_name,
          ],
          currentSessionName,
        );
        if (candidate) displayName = candidate;
      }

      if (displayName) break;
      currentSessionName = parentSession;
    }

    displayName = displayName
      || pickReadableSessionDisplay([activeMainSession?.label, activeMainSession?.project, daemonParentLabel, daemonProject], sessionName)
      || sessionName;

    return {
      displayName,
      ...(effectiveAgentType ? { agentType: effectiveAgentType } : {}),
    };
  }

  private clearPendingIdlePushes(): void {
    for (const pending of this.pendingIdlePushes.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingIdlePushes.clear();
  }

  private mergeIdlePushMessage(previous: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
    const merged = { ...previous, ...next };
    if (typeof next.lastText !== 'string' || !next.lastText.trim()) {
      if (typeof previous.lastText === 'string' && previous.lastText.trim()) merged.lastText = previous.lastText;
    }
    if (typeof next.label !== 'string' || !next.label.trim()) {
      if (typeof previous.label === 'string' && previous.label.trim()) merged.label = previous.label;
    }
    if (typeof next.parentLabel !== 'string' || !next.parentLabel.trim()) {
      if (typeof previous.parentLabel === 'string' && previous.parentLabel.trim()) merged.parentLabel = previous.parentLabel;
    }
    if (typeof next.project !== 'string' || !next.project.trim()) {
      if (typeof previous.project === 'string' && previous.project.trim()) merged.project = previous.project;
    }
    if (typeof next.agentType !== 'string' || !next.agentType.trim()) {
      if (typeof previous.agentType === 'string' && previous.agentType.trim()) merged.agentType = previous.agentType;
    }
    return merged;
  }

  private isSuppressedIdlePushSession(sessionName: string): boolean {
    if (!sessionName) return false;
    if (isAutoCreatedSubSessionName(sessionName)) return true;
    const activeSub = this.activeSubSessions.get(sessionName);
    return activeSub?.isExecutionClone === true || activeSub?.isAutoCreatedPairSession === true;
  }

  private scheduleIdleEventPush(db: Database, env: Env, msg: Record<string, unknown>): void {
    const sessionName = String(msg.session ?? msg.sessionId ?? '');
    if (!sessionName) return;
    if (msg[TIMELINE_SUPPRESS_PUSH_FIELD] === true) return;
    if (this.isSuppressedIdlePushSession(sessionName)) return;
    const key = `session.idle:${sessionName}`;
    const existing = this.pendingIdlePushes.get(key);
    if (existing?.timer) clearTimeout(existing.timer);
    const mergedMsg = existing ? this.mergeIdlePushMessage(existing.msg, msg) : msg;

    const flush = () => {
      const pending = this.pendingIdlePushes.get(key);
      if (!pending) return;
      this.pendingIdlePushes.delete(key);
      this.dispatchEventPush(pending.db, pending.env, pending.msg).catch((err) =>
        logger.error({ err }, 'Push dispatch failed'),
      );
    };

    if (idlePushSettleMs <= 0) {
      this.pendingIdlePushes.set(key, { timer: null, db, env, msg: mergedMsg });
      queueMicrotask(flush);
      return;
    }

    const timer = setTimeout(flush, idlePushSettleMs);
    this.pendingIdlePushes.set(key, { timer, db, env, msg: mergedMsg });
  }

  private resolveLatestAssistantForPush(sessionName: string, daemonLastText: string): { text: string; eventId?: string } {
    const rows = this.recentTextBySession.get(sessionName) ?? [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row.type === 'assistant.text') return { text: row.text.slice(0, 200), eventId: row.eventId };
      if (row.type === 'user.message') return { text: '' };
    }
    return { text: daemonLastText };
  }

  private pushIdentity(msg: Record<string, unknown>, eventType: string, sessionName: string, body: string, assistantEventId?: string): string {
    const markerKeys = ['eventId', 'turnId', 'turn_id', 'completionId', 'completion_id', 'runId', 'run_id', 'requestId'];
    for (const key of markerKeys) {
      const marker = msg[key];
      if (typeof marker === 'string' && marker.trim()) {
        const rawMarker = marker.trim();
        const candidate = `${eventType}:${sessionName}:marker:${rawMarker}`;
        return Buffer.byteLength(candidate, 'utf8') <= 128
          ? candidate
          : `${eventType}:${sessionName}:marker:${sha256Hex(rawMarker).slice(0, 32)}`;
      }
    }
    if (assistantEventId) return `${eventType}:${sessionName}:assistant:${assistantEventId}`;
    const eventTs = msg.eventTs ?? msg.ts;
    const bodyDigest = sha256Hex(body).slice(0, 24);
    if (typeof eventTs === 'number' && Number.isFinite(eventTs)) {
      return `${eventType}:${sessionName}:ts:${eventTs}:${bodyDigest}`;
    }
    return `${eventType}:${sessionName}:body:${bodyDigest}`;
  }

  private wasPushDelivered(key: string, now: number): boolean {
    for (const [knownKey, at] of this.deliveredPushKeys) {
      if (now - at > WsBridge.PUSH_KEY_TTL_MS) this.deliveredPushKeys.delete(knownKey);
    }
    return this.deliveredPushKeys.has(key) || this.inFlightPushKeys.has(key);
  }

  private getUserPushSocketPresence(userId: string): { hasMobileSocket: boolean; hasDesktopSocket: boolean } {
    let hasMobileSocket = false;
    for (const mobileWs of this.mobileSockets) {
      if (mobileWs.readyState !== WebSocket.OPEN) continue;
      if (this.browserUserIds.get(mobileWs) !== userId) continue;
      hasMobileSocket = true;
      break;
    }
    let hasDesktopSocket = globalTaskHub.hasLiveUserSocket(userId);
    if (!hasDesktopSocket) {
      for (const browserWs of this.browserSockets) {
        if (browserWs.readyState !== WebSocket.OPEN) continue;
        if (this.mobileSockets.has(browserWs)) continue;
        if (this.browserUserIds.get(browserWs) !== userId) continue;
        hasDesktopSocket = true;
        break;
      }
    }
    return { hasMobileSocket, hasDesktopSocket };
  }

  private buildSocketPushSuppressionFlags(
    userId: string,
    presence?: { hasMobileSocket: boolean; hasDesktopSocket: boolean },
    eventType?: string,
  ): {
    suppressTokenPush?: boolean;
    suppressDesktopPush?: boolean;
    suppressStreamPush: false;
  } {
    const { hasMobileSocket, hasDesktopSocket } = presence ?? this.getUserPushSocketPresence(userId);
    // Critical ask.question prompts must still reach APNs even while a mobile WS
    // is connected (in-app foreground HUD or lingering socket during screen lock).
    const allowMobileTokenPush = eventType === 'ask.question';
    return {
      ...(hasMobileSocket && !allowMobileTokenPush ? { suppressTokenPush: true } : {}),
      ...(hasMobileSocket && !hasDesktopSocket ? { suppressDesktopPush: true } : {}),
      suppressStreamPush: false,
    };
  }

  private async dispatchEventPush(db: Database, env: Env, msg: Record<string, unknown>): Promise<void> {
    if (msg[TIMELINE_SUPPRESS_PUSH_FIELD] === true) return;
    const server = this.daemonOwnerUserId && this.serverName
      ? { user_id: this.daemonOwnerUserId, name: this.serverName }
      : await db.queryOne<{ user_id: string; name: string }>('SELECT user_id, name FROM servers WHERE id = $1', [this.serverId]);
    if (!server) return;

    const sessionName = String(msg.session ?? msg.sessionId ?? '');
    const eventType = String(msg.type ?? '');
    const { hasMobileSocket, hasDesktopSocket } = this.getUserPushSocketPresence(server.user_id);
    if (
      eventType !== 'ask.question'
      && hasMobileSocket
      && !hasDesktopSocket
      && !pushStreamHub.hasSubscribers(server.user_id)
      && !globalTaskHub.isPgListening()
    ) {
      return;
    }

    const suppressionFlags = this.buildSocketPushSuppressionFlags(
      server.user_id,
      { hasMobileSocket, hasDesktopSocket },
      eventType,
    );

    const { dispatchPush } = await import('../routes/push.js').catch((err) => {
      logger.error({ err }, 'Failed to import push module — push notifications disabled');
      return { dispatchPush: null };
    });
    if (!dispatchPush) return;

    if (this.isSuppressedIdlePushSession(sessionName)) return;
    if (sessionName.startsWith(SUBSESSION_NAME_PREFIX)) {
      const subId = sessionName.slice(SUBSESSION_NAME_PREFIX.length);
      const subRow = subId ? await getSubSessionById(db, subId, this.serverId).catch(() => null) : null;
      if (subRow && isExecutionCloneRow(subRow)) return;
    }
    const isNonPrefixedSubSession =
      !isSubSessionName(sessionName)
      && this.activeSubSessions.has(sessionName)
      && !this.activeMainSessions.has(sessionName);
    const daemonLabel = msg.label ? String(msg.label) : undefined;
    const daemonParentLabel = msg.parentLabel ? String(msg.parentLabel) : undefined;
    const daemonProject = msg.project ? String(msg.project) : undefined;
    const resolved = await this.resolveReadablePushDisplay(db, sessionName, daemonLabel, daemonParentLabel, daemonProject);
    const displayName = resolved.displayName;
    const agentType = resolved.agentType || String(msg.agentType ?? '');
    const titleParts = [server.name, displayName];
    if (agentType) titleParts.push(agentType);
    const daemonLastText = String(msg.lastText ?? '').slice(0, 200);

    let title: string;
    let body: string;
    let assistantEventId: string | undefined;
    let pushType: PushNotificationType;
    const extraPushData: Record<string, string> = {
      ...(isNonPrefixedSubSession ? { isSubSession: '1' } : {}),
    };
    switch (eventType) {
      case 'session.idle': {
        title = titleParts.join(' · ');
        ({ text: body, eventId: assistantEventId } = this.resolveLatestAssistantForPush(sessionName, daemonLastText));
        body = body || 'Task complete — ready for input';
        pushType = PUSH_NOTIFICATION_TYPE_TASK_COMPLETE;
        break;
      }
      case 'session.error':
        title = titleParts.join(' · ');
        body = `Error: ${String(msg.error ?? 'unknown')}`;
        pushType = PUSH_NOTIFICATION_TYPE_SESSION_ERROR;
        break;
      case 'ask.question': {
        title = titleParts.join(' · ');
        const baseQuestionBody = this.extractAskQuestionBody(msg) || 'Waiting for your answer';
        const rawToolUseId = typeof msg.toolUseId === 'string' ? msg.toolUseId.trim() : '';
        const hasValidToolUseId = rawToolUseId.length > 0 && rawToolUseId.length <= ASK_QUESTION_PUSH_TOOL_USE_ID_MAX_CHARS;
        const normalizedQuestions = normalizeAskQuestionsPayload(
          Array.isArray(msg.questions)
            ? msg.questions
            : (typeof msg.question === 'string' ? [msg] : []),
        );
        const defaultRec = hasValidToolUseId ? buildDefaultAskQuestionAnswer(normalizedQuestions) : null;
        extraPushData.userId = server.user_id;
        if (typeof env.SERVER_URL === 'string' && env.SERVER_URL.trim()) {
          try {
            extraPushData.serverOrigin = new URL(env.SERVER_URL.trim()).origin;
          } catch { /* ignore invalid SERVER_URL */ }
        }
        if (hasValidToolUseId) {
          extraPushData.interactive = '1';
          extraPushData.toolUseId = rawToolUseId;
        }
        const askTs = typeof msg.eventTs === 'number' && Number.isFinite(msg.eventTs)
          ? msg.eventTs
          : (typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : undefined);
        if (askTs !== undefined) {
          extraPushData[PUSH_DATA_ASK_TS_FIELD] = String(askTs);
        }
        if (msg.nonBlocking === true || isCodexAsyncQuestionId(rawToolUseId)) {
          extraPushData[PUSH_DATA_NON_BLOCKING_FIELD] = '1';
        }
        if (defaultRec) {
          const recLabel = defaultRec.summaryLabel.slice(0, ASK_QUESTION_PUSH_RECOMMENDED_LABEL_MAX_CHARS);
          body = recLabel && !baseQuestionBody.includes(recLabel)
            ? `${baseQuestionBody}\n推荐: ${recLabel}`
            : baseQuestionBody;
          if (Buffer.byteLength(defaultRec.answer, 'utf8') <= ASK_QUESTION_PUSH_RECOMMENDED_ANSWER_MAX_BYTES) {
            extraPushData.recommendedAnswer = defaultRec.answer;
            if (recLabel) extraPushData.recommendedLabel = recLabel;
          }
        } else {
          body = baseQuestionBody;
        }
        pushType = PUSH_NOTIFICATION_TYPE_WAITING_INPUT;
        break;
      }
      default:
        return;
    }

    const pushKey = this.pushIdentity(msg, eventType, sessionName, body, assistantEventId);
    const now = Date.now();
    if (this.wasPushDelivered(pushKey, now)) return;
    // Mark before awaiting the provider so concurrent hook/timeline events
    // cannot both increment badge_count. A dispatch attempt is intentionally
    // retained as delivered even when a provider later rejects it: dispatchPush
    // owns token cleanup and badge semantics for that attempt.
    const rawServerName = typeof server.name === 'string' ? server.name.replace(/\s+/g, ' ').trim() : '';
    const boundedServerName = rawServerName ? sliceUtf16Safe(rawServerName, 64).trim() : '';

    this.inFlightPushKeys.add(pushKey);
    try {
      await dispatchPush({
        userId: server.user_id,
        serverId: this.serverId,
        title,
        body,
        type: pushType,
        eventId: pushKey,
        ...suppressionFlags,
        ...(eventType === 'ask.question' && hasMobileSocket ? { preserveIosTokenPushOnMobileForeground: true } : {}),
        ...(eventType === 'ask.question' && msg.liveActivityBridgeOrigin === true
          ? {
              liveActivityBridgeOrigin: true,
              ...(typeof msg.liveActivityWaitToken === 'string' && msg.liveActivityWaitToken
                ? { liveActivityWaitToken: msg.liveActivityWaitToken }
                : {}),
            }
          : {}),
        data: {
          serverId: this.serverId,
          ...(boundedServerName ? { serverName: boundedServerName } : {}),
          session: sessionName,
          type: eventType,
          ...extraPushData,
        },
      }, env);
      this.deliveredPushKeys.set(pushKey, now);
    } finally {
      this.inFlightPushKeys.delete(pushKey);
    }
  }

  private async dispatchTaskPairPush(
    db: Database,
    env: Env,
    sessionName: string,
    payload: Record<string, unknown>,
    eventId?: string,
    eventTs?: number,
  ): Promise<void> {
    const server = this.daemonOwnerUserId && this.serverName
      ? { user_id: this.daemonOwnerUserId, name: this.serverName }
      : await db.queryOne<{ user_id: string; name: string }>('SELECT user_id, name FROM servers WHERE id = $1', [this.serverId]);
    if (!server) return;

    const taskId = String(payload.taskId ?? '');
    if (!taskId) return;

    const unusual = Boolean(payload.unusual);
    const verb = typeof payload.verb === 'string' ? payload.verb : undefined;
    const effect = typeof payload.effect === 'string' ? payload.effect : undefined;
    const fromStatus = typeof payload.fromStatus === 'string' ? payload.fromStatus : undefined;
    const toStatus = typeof payload.toStatus === 'string' ? payload.toStatus : undefined;
    const scheduling = (payload.scheduling && typeof payload.scheduling === 'object')
      ? (payload.scheduling as { manual?: boolean; epoch?: number; dependsOn?: string[] })
      : undefined;

    const notifType = classifyTaskPairNotificationType({
      verb,
      toStatus,
      fromStatus,
      effect,
      unusual,
      scheduling,
    });
    if (!notifType) {
      const v = (verb ?? '').toUpperCase();
      const s = (toStatus ?? '').toLowerCase();
      if (v === 'REWORK' || s === 'rework') {
        // Keep Live Activity synchronized silently when REWORK suppresses alert push notifications.
        this.maybeScheduleLiveActivityUpdate();
      }
      return;
    }

    const { hasMobileSocket, hasDesktopSocket } = this.getUserPushSocketPresence(server.user_id);
    if (hasMobileSocket && !hasDesktopSocket && !pushStreamHub.hasSubscribers(server.user_id) && !globalTaskHub.isPgListening()) {
      return;
    }

    const suppressionFlags = this.buildSocketPushSuppressionFlags(server.user_id, { hasMobileSocket, hasDesktopSocket });

    const { dispatchPush } = await import('../routes/push.js').catch((err) => {
      logger.error({ err }, 'Failed to import push module — push notifications disabled');
      return { dispatchPush: null };
    });
    if (!dispatchPush) return;

    const taskTitle = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : taskId;
    const titleParts = [server.name, taskTitle];
    const title = titleParts.join(' · ');

    let body = '';
    if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE) {
      body = `任务完成 (DONE) · ${taskTitle}`;
    } else if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED) {
      body = `任务暂停 (PAUSED) · ${taskTitle}`;
    } else if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT) {
      const v = (verb ?? '').toUpperCase();
      const s = (toStatus ?? '').toLowerCase();
      if (v === 'PASS' || s === 'passed') {
        body = `任务审计通过 (PASS) · ${taskTitle}`;
      } else {
        body = `任务审计中 (READY_FOR_AUDIT) · ${taskTitle}`;
      }
    }

    const round = typeof payload.round === 'number' ? payload.round : 0;
    let transitionIdentity = '';
    if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE) {
      transitionIdentity = `done:${round}`;
    } else if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_PAUSED) {
      const epoch = typeof scheduling?.epoch === 'number' ? scheduling.epoch : round;
      transitionIdentity = `paused:${epoch}`;
    } else if (notifType === PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT) {
      const v = (verb ?? '').toUpperCase();
      const s = (toStatus ?? '').toLowerCase();
      const stage = (v === 'PASS' || s === 'passed') ? 'pass' : 'ready';
      transitionIdentity = `audit_${stage}:${round}`;
    }

    // Stable transition identity deduplication across executor / auditor / Brain copies.
    // Claim inFlightPushKeys synchronously BEFORE any async parent_session lookup so
    // concurrent participant copies arriving during the lookup cannot double-dispatch.
    const pushKey = `task_pair:${taskId}:${notifType}:${transitionIdentity}`;
    const now = Date.now();
    if (this.wasPushDelivered(pushKey, now)) return;

    this.inFlightPushKeys.add(pushKey);
    try {
      const rawServerName = typeof server.name === 'string' ? server.name.replace(/\s+/g, ' ').trim() : '';
      const boundedServerName = rawServerName ? sliceUtf16Safe(rawServerName, 64).trim() : '';

      // Never route task-pair notifications into an executor/auditor `deck_sub_*` sub-session
      // window: prefer Brain session, fall back to parent_session, or omit `data.session`.
      const payloadBrain = typeof payload.brain === 'string' ? payload.brain.trim() : '';
      const payloadBrainAlt = typeof payload.brainSession === 'string' ? payload.brainSession.trim() : '';
      let targetSession: string | undefined =
        [payloadBrain, payloadBrainAlt].find((candidate) => candidate && !isSubSessionName(candidate));
      if (!targetSession && sessionName) {
        if (!isSubSessionName(sessionName)) {
          targetSession = sessionName;
        } else {
          const activeParent = this.activeSubSessions.get(sessionName)?.parentSession?.trim();
          if (activeParent && !isSubSessionName(activeParent)) {
            targetSession = activeParent;
          } else {
            const subId = sessionName.slice(SUBSESSION_NAME_PREFIX.length);
            const subRow = subId ? await getSubSessionById(db, subId, this.serverId).catch(() => null) : null;
            const dbParent = typeof subRow?.parent_session === 'string' ? subRow.parent_session.trim() : '';
            if (dbParent && !isSubSessionName(dbParent)) {
              targetSession = dbParent;
            }
          }
        }
      }

      await dispatchPush({
        userId: server.user_id,
        serverId: this.serverId,
        title,
        body,
        type: notifType,
        eventId: pushKey,
        ...suppressionFlags,
        data: {
          serverId: this.serverId,
          ...(boundedServerName ? { serverName: boundedServerName } : {}),
          ...(targetSession ? { session: targetSession } : {}),
          taskId,
          type: notifType,
        },
      }, env);
      this.deliveredPushKeys.set(pushKey, now);
    } finally {
      this.inFlightPushKeys.delete(pushKey);
    }
  }

  private extractAskQuestionBody(msg: Record<string, unknown>): string {
    const directQuestion = typeof msg.question === 'string' ? msg.question.trim() : '';
    if (directQuestion) return directQuestion.slice(0, 200);

    const questions = Array.isArray(msg.questions) ? msg.questions : [];
    for (const item of questions) {
      if (!item || typeof item !== 'object') continue;
      const question = (item as Record<string, unknown>).question;
      if (typeof question === 'string' && question.trim()) return question.trim().slice(0, 200);
    }

    return '';
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  private getBrowserId(ws: WebSocket): string {
    const id = (ws as WebSocket & { _bridgeId?: string })._bridgeId
      ?? ((ws as WebSocket & { _bridgeId?: string })._bridgeId = Math.random().toString(36).slice(2));
    return id;
  }

  private maybeCleanup(): void {
    if (this.disposed) return;
    if (
      !this.daemonWs
      && !this.graceTimer
      && this.browserSockets.size === 0
      && this.tcpTunnelSessions.size === 0
      && this.pendingTcpTunnelRegistrations.size === 0
      && this.tcpTunnelStreams.size === 0
      && !this.hasPendingAutoBootstrapWork()
    ) {
      this.dispose();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.browserRateLimiter.stop();
    this.browserDataReadRateLimiter.stop();
    if (this.ackHousekeepingTimer) {
      clearInterval(this.ackHousekeepingTimer);
      this.ackHousekeepingTimer = null;
    }
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
    this.clearAutoBootstrapVerifyRetryTimer();
    this.verifyingAutoBootstrapStarts.clear();
    this.pendingExpiredAutoBootstrapCleanupIds.clear();
    this.clearAutoUpgradeRetryTimer();
    this.clearPendingIdlePushes();
    this.closeAllTcpTunnels(1001, 'bridge_disposed');
    this.clearPendingDaemonTunnelAbortsForGeneration();
    for (const pending of this.pendingTerminalReplayRequests.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingTerminalReplayRequests.clear();
    this.tcpTunnelLimitsOverride = null;
    this.resetHeartbeatDbPersistenceState(null);
    this.lastCapabilityHeartbeatRefreshAt = 0;
    this.activeCapabilityOperations.clear();
    this.remoteDesktopNodeContextCache = null;
    this.remoteDesktopNodeContextLastUnavailableGeneration = null;
    this.remoteDesktopNodeContextInFlight = null;
    this.disposed = true;
    this.invalidateSessionOwnershipCache();
    WsBridge.instances.delete(this.serverId);
    WsBridge.shareSweepBridges.delete(this);
    WsBridge.syncShareExpirySweepTimer();
    if (WsBridge.instances.size === 0) {
      cancelPendingLiveActivityTimers();
      if (cleanupSweepHandle) {
        clearInterval(cleanupSweepHandle);
        cleanupSweepHandle = null;
      }
    }
  }

  static disposeAll(): void {
    for (const bridge of [...WsBridge.instances.values()]) {
      bridge.dispose();
    }
    WsBridge.instances.clear();
    WsBridge.shareSweepBridges.clear();
    WsBridge.stopShareExpirySweepTimer();
    WsBridge.liveActivityProviderRegistered = false;
    cancelPendingLiveActivityTimers();
    if (cleanupSweepHandle) {
      clearInterval(cleanupSweepHandle);
      cleanupSweepHandle = null;
    }
  }

  get browserCount(): number {
    return this.browserSockets.size;
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  isFullDaemonConnected(): boolean {
    return Boolean(
      this.daemonWs
      && this.authenticated
      && this.daemonNodeRole === NODE_ROLE.FULL
      && this.daemonWs.readyState === WebSocket.OPEN,
    );
  }

  getSupportedSharedContextRuntimeBackends(): readonly string[] | null {
    if (!this.authenticated || !this.daemonWs) return null;
    return this.supportedSharedContextRuntimeBackends
      ? [...this.supportedSharedContextRuntimeBackends]
      : [...LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS];
  }

  getDaemonP2pWorkflowCapabilities(now = Date.now()): DaemonP2pWorkflowCapabilities | null {
    if (!this.daemonP2pWorkflowCapabilities) return null;
    if (now - this.daemonP2pWorkflowCapabilities.receivedAt > P2P_CAPABILITY_FRESHNESS_TTL_MS) {
      return null;
    }
    return {
      ...this.daemonP2pWorkflowCapabilities,
      capabilities: [...this.daemonP2pWorkflowCapabilities.capabilities],
    };
  }

  /**
   * The project-identity scope key the daemon uses for this session, or null
   * when this pod has not seen the session reported yet. A sub-session without
   * its own context namespace shares its parent's project.
   */
  resolveSessionIdentityProjectKey(sessionName: string): string | null {
    const main = this.mainIdentityProjectKeys.get(sessionName);
    if (main) return main;
    const sub = this.subIdentityProjectKeys.get(sessionName);
    if (sub) return sub;
    const parent = this.activeSubSessions.get(sessionName)?.parentSession;
    return (parent && this.mainIdentityProjectKeys.get(parent)) || null;
  }

  hasDaemonCapability(capability: string, _now = Date.now()): boolean {
    // Static feature gates (for example session-group clone) should remain
    // true while the daemon socket that sent the hello is still connected.
    // P2P workflow launch freshness continues to use
    // getDaemonP2pWorkflowCapabilities(now).
    if (!this.daemonWs || this.daemonWs.readyState !== WebSocket.OPEN) return false;
    if (this.daemonNodeRole === NODE_ROLE.CONTROLLED) {
      return this.controlledNodeCapabilities.has(capability as ControlledNodeCapability);
    }
    return this.daemonP2pWorkflowCapabilities?.capabilities.includes(capability) ?? false;
  }

  private async authorizeOpenSpecAutoDeliverBrowserRequest(
    ws: WebSocket,
    sessionName: string,
    messageType: string,
  ): Promise<{ ok: true } | { ok: false }> {
    if (!sessionName) {
      if (messageType !== OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST) {
        return { ok: false };
      }
      const shareState = this.browserShareStates.get(ws);
      return !shareState || shareState.snapshot.target.kind === 'server'
        ? { ok: true }
        : { ok: false };
    }

    const terminalSessions = this.browserSubscriptions.get(ws);
    const transportSessions = this.transportSubscriptions.get(ws);
    const directlySubscribed = terminalSessions?.has(sessionName) === true || transportSessions?.has(sessionName) === true;
    const shareState = this.browserShareStates.get(ws);
    if (shareState) {
      if (!shareStateCoversSession(shareState, sessionName)) return { ok: false };
      // Shared viewers can inspect/recover state scoped to the shared session.
      // Participants may control Auto Deliver within that same covered scope.
      if (messageType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH || messageType === OPENSPEC_AUTO_DELIVER_MSG.STOP) {
        return shareState.snapshot.effectiveRole === 'participant' ? { ok: true } : { ok: false };
      }
      return { ok: true };
    }
    if (directlySubscribed) return { ok: true };

    // For launcher/list/runbar surfaces that may render before the
    // chat/terminal subscription is established, fall back to the existing
    // server ownership check. Shared viewers are rejected above, so STOP still
    // remains owner-scoped while avoiding a false "no-op" when the runbar is
    // mounted outside the actively subscribed chat socket.
    return (await this.verifySessionOwnershipWithSubSessionRetry(sessionName)) ? { ok: true } : { ok: false };
  }

  private sendOpenSpecAutoDeliverUnauthorized(ws: WebSocket, messageType: string, requestId: unknown): void {
    if (messageType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH) {
      safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH_ERROR, requestId, error: 'unauthorized_session' }));
      return;
    }
    if (messageType === OPENSPEC_AUTO_DELIVER_MSG.STOP) {
      safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.STOP_ACK, requestId, ok: false, error: 'unauthorized_session' }));
      return;
    }
    if (messageType === OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST) {
      safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE, requestId, rows: [] }));
      return;
    }
    safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION, requestId, projection: null, error: 'unauthorized_session' }));
  }

  private sendOpenSpecAutoDeliverDuplicateRequest(ws: WebSocket, messageType: string, requestId: unknown): void {
    if (messageType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH) {
      safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH_ERROR, requestId, error: 'duplicate_request_id' }));
      return;
    }
    if (messageType === OPENSPEC_AUTO_DELIVER_MSG.STOP) {
      safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.STOP_ACK, requestId, ok: false, error: 'duplicate_request_id' }));
      return;
    }
    safeSend(ws, JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION, requestId, projection: null, error: 'duplicate_request_id' }));
  }

  private registerPendingOpenSpecAutoDeliverRequest(ws: WebSocket, msg: Record<string, unknown>): boolean {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (!requestId) return true;
    for (const pending of this.pendingOpenSpecAutoDeliverRequests.values()) {
      if (pending.requestId === requestId) return false;
    }
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName : undefined;
    const messageType = typeof msg.type === 'string' ? msg.type : '';
    const key = `${this.serverId}\0${sessionName ?? ''}\0${requestId}`;
    const timer = setTimeout(() => {
      this.pendingOpenSpecAutoDeliverRequests.delete(key);
    }, 30_000);
    this.pendingOpenSpecAutoDeliverRequests.set(key, { socket: ws, timer, requestId, sessionName, messageType });
    return true;
  }

  private completePendingOpenSpecAutoDeliverRequest(msg: Record<string, unknown>): boolean {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (!requestId) return false;
    const matches = [...this.pendingOpenSpecAutoDeliverRequests.entries()]
      .filter(([, pending]) => pending.requestId === requestId);
    if (matches.length === 0) return false;
    for (const [key, pending] of matches) {
      clearTimeout(pending.timer);
      this.pendingOpenSpecAutoDeliverRequests.delete(key);
      if (pending.socket.readyState !== WebSocket.OPEN) continue;
      const projection = msg.projection as OpenSpecAutoDeliverSanitizedProjection | null | undefined;
      const participating = !projection || (pending.sessionName === projection.owningMainSessionName
        || pending.sessionName === projection.launchedFromSessionName
        || pending.sessionName === projection.targetImplementationSessionName);
      if (projection && !participating) {
        const conflict = this.openspecAutoDeliverProjectionCache.getConflictSummaryForOwningMainSession(projection.owningMainSessionName);
        pending.socket.send(JSON.stringify({
          ...msg,
          type: OPENSPEC_AUTO_DELIVER_MSG.CONFLICT_SUMMARY,
          projection: conflict,
        }));
      } else {
        pending.socket.send(JSON.stringify(msg));
      }
    }
    return true;
  }

  private rejectAllPendingOpenSpecAutoDeliverRequests(error: string): void {
    for (const [key, pending] of [...this.pendingOpenSpecAutoDeliverRequests.entries()]) {
      clearTimeout(pending.timer);
      this.pendingOpenSpecAutoDeliverRequests.delete(key);
      if (pending.socket.readyState !== WebSocket.OPEN) continue;
      if (pending.messageType === OPENSPEC_AUTO_DELIVER_MSG.LAUNCH) {
        safeSend(pending.socket, JSON.stringify({
          type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH_ERROR,
          requestId: pending.requestId,
          error,
        }));
      } else if (pending.messageType === OPENSPEC_AUTO_DELIVER_MSG.STOP) {
        safeSend(pending.socket, JSON.stringify({
          type: OPENSPEC_AUTO_DELIVER_MSG.STOP_ACK,
          requestId: pending.requestId,
          ok: false,
          error,
        }));
      } else if (pending.messageType === OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST) {
        safeSend(pending.socket, JSON.stringify({
          type: OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE,
          requestId: pending.requestId,
          rows: [],
        }));
      } else {
        safeSend(pending.socket, JSON.stringify({
          type: OPENSPEC_AUTO_DELIVER_MSG.STATUS_PROJECTION,
          requestId: pending.requestId,
          projection: null,
          error,
        }));
      }
    }
  }

  private broadcastOpenSpecAutoDeliverProjection(
    type: string,
    projection: OpenSpecAutoDeliverSanitizedProjection,
    extra: Record<string, unknown> = {},
  ): void {
    const message = JSON.stringify({ type, projection, ...extra });
    const aliases = new Set<string>([projection.owningMainSessionName]);
    if (projection.launchedFromSessionName) aliases.add(projection.launchedFromSessionName);
    if (projection.targetImplementationSessionName) aliases.add(projection.targetImplementationSessionName);
    for (const sessionName of aliases) {
      this.sendJsonToSessionSubscribers(sessionName, message);
    }
    if (projection.terminal === true || isOpenSpecAutoDeliverTerminalStage(projection.status)) return;
    const conflict = this.openspecAutoDeliverProjectionCache.getConflictSummaryForOwningMainSession(projection.owningMainSessionName);
    if (!conflict) return;
    const conflictMessage = JSON.stringify({ type: OPENSPEC_AUTO_DELIVER_MSG.CONFLICT_SUMMARY, projection: conflict });
    for (const sessionName of this.getOpenSpecAutoDeliverSubscribedSiblingSessions(projection)) {
      this.sendJsonToSessionSubscribers(sessionName, conflictMessage);
    }
  }

  private getOpenSpecAutoDeliverSubscribedSiblingSessions(
    projection: OpenSpecAutoDeliverSanitizedProjection,
  ): Set<string> {
    const sessions = new Set<string>();
    const addSessions = (subscribed: Iterable<string>) => {
      for (const sessionName of subscribed) {
        if (this.isOpenSpecAutoDeliverParticipant(sessionName, projection)) continue;
        if (!this.isSessionUnderOpenSpecOwner(sessionName, projection.owningMainSessionName)) continue;
        sessions.add(sessionName);
      }
    };
    for (const [, subscribed] of this.browserSubscriptions) addSessions(subscribed.keys());
    for (const [, subscribed] of this.transportSubscriptions) addSessions(subscribed.values());
    return sessions;
  }

  private isOpenSpecAutoDeliverParticipant(
    sessionName: string,
    projection: OpenSpecAutoDeliverSanitizedProjection,
  ): boolean {
    return sessionName === projection.owningMainSessionName
      || sessionName === projection.launchedFromSessionName
      || sessionName === projection.targetImplementationSessionName;
  }

  private isSessionUnderOpenSpecOwner(sessionName: string, owningMainSessionName: string): boolean {
    if (sessionName === owningMainSessionName) return true;
    let current: string | undefined = sessionName;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const parent: string | undefined = this.activeSubSessions.get(current)?.parentSession;
      if (!parent) return false;
      if (parent === owningMainSessionName) return true;
      current = parent;
    }
    return false;
  }

  rememberOpenSpecAutoDeliverProjectionForTests(raw: unknown): OpenSpecAutoDeliverSanitizedProjection | null {
    return this.openspecAutoDeliverProjectionCache.remember(raw);
  }

  getOpenSpecAutoDeliverProjectionForSessionForTests(
    sessionName: string,
  ): OpenSpecAutoDeliverSanitizedProjection | null {
    return this.openspecAutoDeliverProjectionCache.getFullProjectionForSession(sessionName);
  }

  getOpenSpecAutoDeliverConflictSummaryForTests(
    owningMainSessionName: string,
  ): OpenSpecAutoDeliverConflictSummary | null {
    return this.openspecAutoDeliverProjectionCache.getConflictSummaryForOwningMainSession(owningMainSessionName);
  }

  getOpenSpecAutoDeliverListRowsForTests(sessionName: string): OpenSpecAutoDeliverListRow[] {
    return this.openspecAutoDeliverProjectionCache.getListRowsForSession(sessionName);
  }

  private enqueueEnterpriseNotification(fn: () => Promise<void>, label: string): void {
    const next = this.enterpriseNotificationQueue
      .catch(() => undefined)
      .then(fn)
      .catch((err) => {
        logger.warn({ err, serverId: this.serverId }, label);
      });
    this.enterpriseNotificationQueue = next;
  }

  private async handleEnterpriseDelegationReceipt(
    db: Database,
    receiptSnapshot: EnterpriseDelegationReceipt,
  ): Promise<void> {
    const plugin = getLoadedEnterpriseServerPlugin();
    if (!plugin?.onDelegationReceipt) return;
    await plugin.onDelegationReceipt(db, receiptSnapshot);
  }

  private async publishUpdatedSummaryRows(db: Database, rows: GlobalTaskSummaryRow[]): Promise<void> {
    for (const row of rows) {
      await globalTaskHub.notifyTaskUpdated(db, this.serverId, row.taskId, row);
      if (getLoadedEnterpriseServerPlugin()?.onTaskPairSummaryUpdated) {
        this.enqueueEnterpriseNotification(
          () => notifyEnterpriseTaskPairSummaryUpdated(db, row),
          'Enterprise task pair summary notification failed',
        );
      }
    }
    if (rows.length > 0) {
      this.maybeScheduleLiveActivityUpdate();
    }
  }

  private enqueueGlobalTaskIngest(fn: () => Promise<void>): Promise<void> {
    const next = this.globalTaskIngestQueue
      .catch(() => undefined)
      .then(fn);
    this.globalTaskIngestQueue = next.catch(() => undefined);
    return next;
  }

  private parseAuthoritativeChecklist(raw: unknown): { total: number; implemented: number; audited: number } | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.total !== 'number' || !Number.isFinite(obj.total)
      || typeof obj.implemented !== 'number' || !Number.isFinite(obj.implemented)
      || typeof obj.audited !== 'number' || !Number.isFinite(obj.audited)
    ) {
      return undefined;
    }
    const total = Math.max(0, Math.floor(obj.total));
    const implemented = Math.min(total, Math.max(0, Math.floor(obj.implemented)));
    const audited = Math.min(total, Math.max(0, Math.floor(obj.audited)));
    return { total, implemented, audited };
  }

  private async ingestGlobalTaskFleetSnapshot(db: Database, msg: Record<string, unknown>): Promise<void> {
    return this.enqueueGlobalTaskIngest(async () => {
      const rawPairs = Array.isArray(msg.pairs) ? msg.pairs : [];
      const inputs: GlobalTaskSummaryUpsertInput[] = [];
      for (const raw of rawPairs) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        const taskId = typeof item.taskId === 'string' ? item.taskId.trim() : '';
        const status = typeof item.status === 'string' ? item.status.trim() : '';
        if (!taskId || !status) continue;
        const checklist = this.parseAuthoritativeChecklist(item.checklist);
        inputs.push({
          serverId: this.serverId,
          taskId,
          projectName: typeof item.projectName === 'string' ? item.projectName : '',
          brainSession: typeof item.brain === 'string' ? item.brain : '',
          title: typeof item.title === 'string' ? item.title : '',
          status,
          flags: Array.isArray(item.flags) ? item.flags.filter((f): f is string => typeof f === 'string') : [],
          round: typeof item.round === 'number' ? item.round : 0,
          ...(checklist ? { checklist, hasChecklist: true } : {}),
          executorLabel: typeof item.executorLabel === 'string' ? item.executorLabel : undefined,
          auditorLabel: typeof item.auditorLabel === 'string' ? item.auditorLabel : undefined,
          executorModel: typeof item.executorModel === 'string' ? item.executorModel : undefined,
          auditorModel: typeof item.auditorModel === 'string' ? item.auditorModel : undefined,
          auditor: typeof item.auditor === 'string' ? item.auditor : undefined,
          liveSummary: typeof item.liveSummary === 'string' && item.liveSummary.trim() ? item.liveSummary.trim() : null,
          lastAudit: normalizeGlobalTaskAuditSummary(item.lastAudit) ?? null,
          scheduling: normalizeGlobalTaskSchedulingSummary(item.scheduling) ?? null,
          startedAt: typeof item.startedAt === 'number' ? item.startedAt : undefined,
          endedAt: typeof item.endedAt === 'number' ? item.endedAt : undefined,
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : undefined,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : undefined,
        });
      }
      if (inputs.length === 0) return;
      const { changed } = await upsertGlobalTaskSummariesBatchChanges(db, this.serverId, inputs);
      await this.publishUpdatedSummaryRows(db, changed);
    });
  }

  private extractSummaryInputFromConsoleTask(
    task: Record<string, unknown>,
    scope: Record<string, unknown> | undefined,
  ): GlobalTaskSummaryUpsertInput | null {
    const taskId = typeof task.taskId === 'string' ? task.taskId.trim() : '';
    const pair = task.pair && typeof task.pair === 'object' ? (task.pair as Record<string, unknown>) : null;
    if (!taskId || !pair) return null;
    const status = typeof pair.status === 'string' ? pair.status.trim() : '';
    if (!status) return null;
    const checklist = this.parseAuthoritativeChecklist(pair.checklist);
    const projectName = typeof scope?.projectName === 'string' ? scope.projectName : '';
    const brainSession = typeof pair.brain === 'string' && pair.brain.trim()
      ? pair.brain.trim()
      : (typeof scope?.coordinatorSessionName === 'string' ? scope.coordinatorSessionName : '');
    const liveSummary = typeof task.currentAction === 'string' && task.currentAction.trim()
      ? task.currentAction.trim()
      : (typeof pair.blockedNote === 'string' && pair.blockedNote.trim() ? pair.blockedNote.trim() : undefined);
    const hasLastAuditField = Object.prototype.hasOwnProperty.call(pair, 'lastAudit');
    const consoleAudit = hasLastAuditField
      ? (pair.lastAudit === null ? null : (normalizeGlobalTaskAuditSummary(pair.lastAudit) ?? null))
      : undefined;
    const hasSchedulingField = Object.prototype.hasOwnProperty.call(pair, 'scheduling');
    const consoleScheduling = hasSchedulingField
      ? (normalizeGlobalTaskSchedulingSummary(pair.scheduling) ?? null)
      : (isGlobalTaskTerminalStatus(status) ? null : undefined);
    const resolvedLiveSummary = liveSummary ?? (hasLastAuditField && consoleAudit === null ? null : undefined);
    return {
      serverId: this.serverId,
      taskId,
      projectName,
      brainSession,
      title: typeof task.title === 'string' ? task.title : '',
      status,
      flags: Array.isArray(pair.flags) ? pair.flags.filter((f): f is string => typeof f === 'string') : [],
      round: typeof pair.round === 'number' ? pair.round : 0,
      ...(checklist ? { checklist, hasChecklist: true } : {}),
      executorLabel: typeof pair.executorLabel === 'string' ? pair.executorLabel : undefined,
      auditorLabel: typeof pair.auditorLabel === 'string' ? pair.auditorLabel : undefined,
      executorModel: typeof pair.executorModel === 'string' ? pair.executorModel : undefined,
      auditorModel: typeof pair.auditorModel === 'string' ? pair.auditorModel : undefined,
      auditor: typeof pair.auditor === 'string' ? pair.auditor : undefined,
      liveSummary: resolvedLiveSummary,
      ...(consoleAudit !== undefined ? { lastAudit: consoleAudit } : {}),
      ...(consoleScheduling !== undefined ? { scheduling: consoleScheduling } : {}),
      startedAt: typeof pair.startedAt === 'number'
        ? pair.startedAt
        : (typeof task.startedAt === 'number' ? task.startedAt : undefined),
      endedAt: typeof pair.endedAt === 'number'
        ? pair.endedAt
        : (typeof task.endedAt === 'number' ? task.endedAt : undefined),
      createdAt: typeof pair.createdAt === 'number' ? pair.createdAt : undefined,
      updatedAt: typeof pair.updatedAt === 'number'
        ? pair.updatedAt
        : (typeof task.updatedAt === 'number' ? task.updatedAt : undefined),
    };
  }

  private async ingestGlobalTaskFrame(db: Database, msg: Record<string, unknown>): Promise<void> {
    return this.enqueueGlobalTaskIngest(async () => {
    const type = msg.type;
    if (type === TIMELINE_MESSAGES.EVENT) {
      const event = msg.event && typeof msg.event === 'object' ? (msg.event as Record<string, unknown>) : null;
      if (!event) return;
      const eventType = event.type;
      const sessionId = typeof event.sessionId === 'string' ? event.sessionId.trim() : '';
      const payload = event.payload && typeof event.payload === 'object'
        ? (event.payload as Record<string, unknown>)
        : {};
      const eventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now();

      if (eventType === TASK_PAIR_TIMELINE_EVENT || eventType === 'task_pair.event') {
        const taskId = typeof payload.taskId === 'string' ? payload.taskId.trim() : '';
        const statusRaw = typeof payload.toStatus === 'string'
          ? payload.toStatus
          : (typeof payload.status === 'string' ? payload.status : payload.fromStatus);
        const status = typeof statusRaw === 'string' ? statusRaw.trim() : '';
        if (!taskId || !status) return;
        const brainSession = typeof payload.brain === 'string' && payload.brain.trim()
          ? payload.brain.trim()
          : (typeof payload.brainSession === 'string' && payload.brainSession.trim()
            ? payload.brainSession.trim()
            : (sessionId && !sessionId.startsWith(SUBSESSION_NAME_PREFIX) ? sessionId : ''));
        const checklist = this.parseAuthoritativeChecklist(payload.checklist);
        const verbUpper = typeof payload.verb === 'string' ? payload.verb.trim().toUpperCase() : '';
        const effectStr = typeof payload.effect === 'string' ? payload.effect.trim() : '';
        const judgementRaw = typeof payload.verdictJudgement === 'string'
          ? payload.verdictJudgement.trim() as TaskPairVerdictJudgement
          : undefined;
        const isVerdictVerb = verbUpper === 'PASS' || verbUpper === 'REWORK';
        const verdictRejectedOrHeld = isVerdictVerb && (
          effectStr === 'recorded'
          || effectStr === 'verdict_held'
          || (judgementRaw !== undefined && !isAppliedVerdict(judgementRaw))
        );
        const hasExplicitLastAuditKey = Object.prototype.hasOwnProperty.call(payload, 'lastAudit');
        const normalizedEventAudit = normalizeGlobalTaskAuditSummary(payload.lastAudit);
        const appliedAuditClear = (hasExplicitLastAuditKey && payload.lastAudit === null && (effectStr === 'next_round' || effectStr === 'reopened'))
          || (verbUpper === 'NEXT_ROUND' && effectStr === 'next_round')
          || effectStr === 'reopened';
        const eventLastAudit = !verdictRejectedOrHeld && normalizedEventAudit
          ? normalizedEventAudit
          : undefined;
        const hasExplicitSchedulingKey = Object.prototype.hasOwnProperty.call(payload, 'scheduling');
        const isExecutionWithoutPause = verbUpper === 'STARTED'
          || verbUpper === 'WORKING'
          || verbUpper === 'READY_FOR_AUDIT'
          || verbUpper === 'PASS'
          || verbUpper === 'REWORK'
          || verbUpper === 'NEXT_ROUND';
        const eventScheduling = hasExplicitSchedulingKey
          ? (normalizeGlobalTaskSchedulingSummary(payload.scheduling) ?? null)
          : ((verbUpper === 'RESUME' || isExecutionWithoutPause || isGlobalTaskTerminalStatus(status)) ? null : undefined);
        const liveSummary = typeof payload.blockedNote === 'string' && payload.blockedNote.trim()
          ? payload.blockedNote.trim()
          : (appliedAuditClear
            ? null
            : (eventLastAudit?.summary
              || (!verdictRejectedOrHeld && typeof payload.noticeText === 'string' && payload.noticeText.trim()
                ? payload.noticeText.trim().slice(0, 240)
                : undefined)));
        const { row: saved, changed } = await upsertGlobalTaskSummaryWithChange(db, {
          serverId: this.serverId,
          taskId,
          projectName: typeof payload.projectName === 'string' ? payload.projectName : undefined,
          brainSession: brainSession || undefined,
          title: typeof payload.title === 'string' ? payload.title : undefined,
          status,
          flags: Array.isArray(payload.flags)
            ? payload.flags.filter((f): f is string => typeof f === 'string')
            : undefined,
          round: typeof payload.round === 'number' ? payload.round : undefined,
          ...(checklist ? { checklist, hasChecklist: true } : {}),
          executorLabel: typeof payload.executorLabel === 'string' ? payload.executorLabel : undefined,
          auditorLabel: typeof payload.auditorLabel === 'string' ? payload.auditorLabel : undefined,
          executorModel: typeof payload.executorModel === 'string' ? payload.executorModel : undefined,
          auditorModel: typeof payload.auditorModel === 'string' ? payload.auditorModel : undefined,
          auditor: typeof payload.auditor === 'string' ? payload.auditor : undefined,
          liveSummary,
          ...(appliedAuditClear
            ? { lastAudit: null }
            : (eventLastAudit ? { lastAudit: eventLastAudit } : {})),
          ...(eventScheduling !== undefined ? { scheduling: eventScheduling } : {}),
          startedAt: typeof payload.startedAt === 'number'
            ? payload.startedAt
            : (status === 'working' && payload.fromStatus === 'queued' ? eventTs : undefined),
          endedAt: typeof payload.endedAt === 'number'
            ? payload.endedAt
            : (typeof payload.finishedAt === 'number'
              ? payload.finishedAt
              : (isGlobalTaskTerminalStatus(status) ? eventTs : undefined)),
          updatedAt: eventTs,
        });
        if (saved && changed) {
          await globalTaskHub.notifyTaskUpdated(db, this.serverId, saved.taskId, saved);
          this.maybeScheduleLiveActivityUpdate();
        }
        if (saved && getLoadedEnterpriseServerPlugin()?.onTaskPairSummaryUpdated) {
          const isAppliedVerdictEvent = isVerdictVerb
            && judgementRaw !== undefined
            && isAppliedVerdict(judgementRaw)
            && effectStr !== 'recorded'
            && effectStr !== 'verdict_held';
          const executorSession = typeof payload.executor === 'string' && payload.executor.trim()
            ? payload.executor.trim()
            : null;
          const auditorSession = typeof payload.auditor === 'string' && payload.auditor.trim()
            ? payload.auditor.trim()
            : null;
          const deliveryRound = typeof payload.deliveryRound === 'number'
            && Number.isInteger(payload.deliveryRound)
            && payload.deliveryRound > 0
            ? payload.deliveryRound
            : undefined;
          const eventContext: TaskPairAuditEventContext = {
            isAppliedVerdictEvent,
            ...(verbUpper ? { verb: verbUpper } : {}),
            ...(effectStr ? { effect: effectStr } : {}),
            executorSession,
            auditorSession,
            ...(judgementRaw !== undefined ? { verdictJudgement: judgementRaw } : {}),
            lastAudit: appliedAuditClear ? null : (eventLastAudit ?? saved.lastAudit ?? null),
            ...(deliveryRound !== undefined ? { deliveryRound } : {}),
            ...(Number.isFinite(eventTs) ? { eventUpdatedAt: eventTs } : {}),
            eventStatus: status,
            ...(typeof payload.round === 'number' && Number.isInteger(payload.round) && payload.round >= 0
              ? { eventRound: payload.round }
              : {}),
            summaryChanged: changed,
          };
          this.enqueueEnterpriseNotification(
            () => notifyEnterpriseTaskPairSummaryUpdated(db, saved, eventContext),
            'Enterprise task pair summary notification failed',
          );
        }
        return;
      }

      if (eventType === 'assistant.text') {
        if (!sessionId || sessionId.startsWith(SUBSESSION_NAME_PREFIX)) return;
        if (payload.streaming === true || payload.automation === true) return;
        // Skip historical timeline replay/backfill events so reconnecting daemons do not trigger live Brain-text TTS.
        if (Date.now() - eventTs > 5 * 60 * 1000) return;
        const rawText = typeof payload.text === 'string' ? payload.text : '';
        if (!rawText.trim()) return;
        const eventId = typeof event.eventId === 'string' && event.eventId.trim()
          ? event.eventId.trim()
          : `${sessionId}:${eventTs}`;
        const projectName = typeof payload.projectName === 'string' && payload.projectName.trim()
          ? payload.projectName.trim()
          : undefined;
        await globalTaskHub.notifyBrainText(db, {
          serverId: this.serverId,
          ...(this.serverName ? { serverName: this.serverName } : {}),
          sessionName: sessionId,
          ...(projectName ? { projectName } : {}),
          eventId,
          text: rawText,
          ts: eventTs,
        });
      }
      return;
    }

    if (type === SUPERVISION_TASK_CONSOLE_MSG.SNAPSHOT) {
      const scope = msg.scope && typeof msg.scope === 'object' ? (msg.scope as Record<string, unknown>) : undefined;
      const tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
      const inputs: GlobalTaskSummaryUpsertInput[] = [];
      for (const task of tasks) {
        if (!task || typeof task !== 'object') continue;
        const input = this.extractSummaryInputFromConsoleTask(task as Record<string, unknown>, scope);
        if (input) inputs.push(input);
      }
      if (inputs.length === 0) return;
      const { changed } = await upsertGlobalTaskSummariesBatchChanges(db, this.serverId, inputs);
      await this.publishUpdatedSummaryRows(db, changed);
      return;
    }

    if (type === SUPERVISION_TASK_CONSOLE_MSG.PAIR_DELTA) {
      const scope = msg.scope && typeof msg.scope === 'object' ? (msg.scope as Record<string, unknown>) : undefined;
      const upserts = Array.isArray(msg.upserts) ? msg.upserts : [];
      const inputs: GlobalTaskSummaryUpsertInput[] = [];
      for (const item of upserts) {
        if (!item || typeof item !== 'object') continue;
        const task = (item as Record<string, unknown>).task;
        if (!task || typeof task !== 'object') continue;
        const input = this.extractSummaryInputFromConsoleTask(task as Record<string, unknown>, scope);
        if (input) inputs.push(input);
      }
      if (inputs.length === 0) return;
      const { changed } = await upsertGlobalTaskSummariesBatchChanges(db, this.serverId, inputs);
      await this.publishUpdatedSummaryRows(db, changed);
    }
    });
  }
}

setDefaultClaimStatePushHandler(async (_db, notification, findBridge) => {
  const bridge = findBridge(notification.serverId);
  if (bridge instanceof WsBridge) {
    bridge.applyClaimTransition({
      userId: notification.userId,
      teamId: notification.teamId,
      nodeId: notification.nodeId,
      serverName: notification.serverName,
    });
  }
});
